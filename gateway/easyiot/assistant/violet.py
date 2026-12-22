"""Violet — the EASYIoT assistant (spec §13.1).

Flow of one turn (optimised for latency, measured on the Pi 2026-12-01):
  browser (mic -> 16 kHz WAV, or typed text) -> POST /api/assistant/turn
  -> Gemini (Interactions API; audio understood directly; tools = home devices;
             current home state is in the system prompt so most questions need no tool call)
  -> function calls executed through ControlService(source="voice")
  -> FAST PATH: if the turn only controlled devices and all succeeded, the reply is generated
     locally right away ("Đã tắt Đèn nhà ăn.") and the follow-up Gemini call (function results)
     runs in the background to keep the conversation chain intact
  -> text returned at once; the browser then asks /api/assistant/speak for the Gemini TTS audio.

Model selection: `model` (default gemini-3.5-flash-lite, the fastest) then `fallback_model`.
A model answering 429/500/503 is skipped for MODEL_COOLDOWN_S instead of being retried while the
user waits. Network drops are retried once on the same model. One HTTP connection pool is kept
open between calls (TLS handshakes are slow on a Pi Zero).

Conversation memory: each browser session chains its interactions with previous_interaction_id
(Google keeps them 1 day on the free tier). Idle sessions (> SESSION_IDLE_S) start fresh.

Safety: entities with confirm_required (e.g. pump) are never switched on the model's word
alone. The first call returns needs_confirmation and the UI shows Confirm/Cancel; a later call
with confirmed=true is honoured only if this session already has that pending action.
"""

from __future__ import annotations

import asyncio
import base64
import datetime as dt
import json
import logging
import struct
import time
import uuid
from dataclasses import asdict, dataclass, field
from typing import Any
from zoneinfo import ZoneInfo

import httpx

from .. import llm
from ..core.control import ControlService
from ..core.entities import EntityRegistry
from ..core.state import StateCache
from ..storage.db import ConfigDB
from .gemini import (
    STATUS_NETWORK,
    STATUS_TIMEOUT,
    GeminiClient,
    GeminiError,
    function_calls,
    response_audio,
    response_text,
)

log = logging.getLogger(__name__)

SETTINGS_KEY = "assistant"
SESSION_IDLE_S = 15 * 60
MAX_TOOL_ROUNDS = 5
MAX_TTS_CHARS = 700
MODEL_COOLDOWN_S = 300
OVERLOAD = {429, 500, 503}
ACTION_VI = {"turn_on": "bật", "turn_off": "tắt", "toggle": "đảo", "set_level": "chỉnh mức",
             "on_for": "bật hẹn giờ", "press": "bấm", "read": "đọc"}


@dataclass
class AssistantConfig:
    api_key: str = ""
    model: str = "gemini-3.5-flash-lite"  # fastest model with audio input + function calling
    tts_model: str = "gemini-3.8-flash-lite-tts"
    voice: str = "Kore"
    tts_enabled: bool = True
    fallback_model: str = "gemini-3.8-flash"
    fallback_tts_model: str = "gemini-3.8-flash-tts"
    thinking_level: str = "low"

    @classmethod
    def load(cls, db: ConfigDB) -> AssistantConfig:
        cfg = cls()
        for k, v in (db.setting(SETTINGS_KEY, {}) or {}).items():
            if hasattr(cfg, k):
                setattr(cfg, k, v)
        return cfg

    def save(self, db: ConfigDB) -> None:
        db.set_setting(SETTINGS_KEY, asdict(self))

    def public(self) -> dict[str, Any]:
        d = asdict(self)
        k = self.api_key
        d["api_key"] = ("***" + k[-4:]) if len(k) > 4 else ("***" if k else "")
        d["api_key_set"] = bool(k)
        return d


@dataclass
class Session:
    id: str
    last_interaction: str | None = None
    updated: float = field(default_factory=time.monotonic)
    pending: dict[str, dict[str, Any]] = field(default_factory=dict)  # pending_id -> action
    followup: asyncio.Task | None = None  # background function_result call (fast path)


def pcm16_to_wav(pcm: bytes, rate: int = 24000, channels: int = 1) -> bytes:
    hdr = b"RIFF" + struct.pack("<I", 36 + len(pcm)) + b"WAVEfmt " + struct.pack(
        "<IHHIIHH", 16, 1, channels, rate, rate * channels * 2, channels * 2, 16) + b"data" + struct.pack("<I", len(pcm))
    return hdr + pcm


def local_reply(actions: list[dict[str, Any]]) -> str:
    parts = []
    for a in actions:
        verb = ACTION_VI.get(a["action"], a["action"])
        v = a.get("value")
        if a["action"] == "set_level" and v is not None:
            parts.append(f"chỉnh {a['name']} lên {round(float(v))} phần trăm")
        elif a["action"] == "toggle":
            parts.append(f"{'bật' if v else 'tắt'} {a['name']}")
        else:
            parts.append(f"{verb} {a['name']}")
    return "Đã " + ", ".join(parts) + "."


class Violet:
    def __init__(self, db: ConfigDB, registry: EntityRegistry, state: StateCache,
                 control: ControlService, tz: str = "Asia/Ho_Chi_Minh",
                 transport: httpx.AsyncBaseTransport | None = None) -> None:
        self.db = db
        self.registry = registry
        self.state = state
        self.control = control
        self.tz = tz
        self.sessions: dict[str, Session] = {}
        self.cfg = AssistantConfig.load(db)
        self._transport = transport
        self._client: GeminiClient | None = None
        self._down: dict[str, float] = {}  # model -> monotonic time until which it is skipped

    @property
    def transport(self) -> httpx.AsyncBaseTransport | None:
        return self._transport

    @transport.setter
    def transport(self, t: httpx.AsyncBaseTransport | None) -> None:  # tests inject a mock
        self._transport = t
        self._client = None

    def client(self) -> GeminiClient:
        if self._client is None or self._client.api_key != self.cfg.api_key:
            self._client = GeminiClient(self.cfg.api_key, transport=self._transport)
        return self._client

    def reconfigure(self, new: dict[str, Any]) -> None:
        cfg = AssistantConfig.load(self.db)
        for k in ("model", "tts_model", "voice", "tts_enabled", "thinking_level", "fallback_model",
                  "fallback_tts_model"):
            if new.get(k) is not None:
                setattr(cfg, k, new[k].strip() if isinstance(new[k], str) else new[k])
        if new.get("api_key"):
            cfg.api_key = new["api_key"].strip()
        cfg.save(self.db)
        self.cfg = cfg
        self.sessions.clear()
        self._down.clear()
        self._client = None

    # ------------------------------------------------------------------ prompt + tools
    def system_prompt(self) -> str:
        try:
            now_dt = dt.datetime.now(ZoneInfo(self.tz))
        except Exception:  # noqa: BLE001  (no tz database, e.g. Windows without tzdata)
            now_dt = dt.datetime.now().astimezone()
        now = now_dt.strftime("%H:%M, %A %d/%m/%Y")
        devices = []
        ents = list(self.registry.by_id.values())
        multi = llm.is_multi_storey(ents)
        for e in sorted(ents, key=lambda e: (llm.floor_of(e.zone), e.node_name, e.name)):
            if not e.voice_enabled:
                continue
            extra = f"; tên gọi khác: {', '.join(e.aliases)}" if e.aliases else ""
            btn = f"; nút IR: {', '.join(sorted(e.ir_buttons))}" if e.ir_buttons else ""
            conf = "; CẦN XÁC NHẬN trước khi điều khiển" if e.confirm_required else ""
            # room = node name (+ storey): the zone alone may be just "floor1"
            devices.append(f"- {e.entity_id}: {e.name} ({llm.place(e, multi)}), loại {e.kind}, "
                           f"hành động: {', '.join(e.actions)}{extra}{btn}{conf}")
        state = llm.context_text(self.registry, self.state) or "(chưa có dữ liệu)"
        storeys = (
            "Nhà có nhiều tầng. Mỗi thiết bị ghi kèm (phòng, tầng): 'tầng trệt' là tầng dưới cùng "
            "(tầng 1 theo cách gọi miền Bắc), 'lầu 1' là tầng ngay trên tầng trệt (tầng 2 miền Bắc), "
            "'lầu 2' tiếp theo… Chọn thiết bị theo đúng phòng và tầng người dùng nói. Nếu người dùng "
            "nói cả một tầng (vd 'tắt hết đèn lầu 1') thì điều khiển mọi thiết bị khớp của tầng đó; "
            "nếu yêu cầu khớp nhiều phòng mà người dùng không nói phòng nào, hãy hỏi lại ngắn gọn.\n"
            if multi else
            "Mỗi thiết bị ghi kèm phòng của nó trong ngoặc. Chọn thiết bị theo đúng phòng người dùng nói; "
            "nếu khớp nhiều phòng mà người dùng không nói phòng nào, hãy hỏi lại ngắn gọn.\n")
        return (
            "Bạn là Violet, trợ lý giọng nói của ngôi nhà thông minh EASYIoT. "
            "Trả lời bằng tiếng Việt (hoặc theo ngôn ngữ người dùng nói), thật ngắn gọn (1-2 câu), tự nhiên, "
            "phù hợp để đọc thành tiếng: không dùng markdown, ký hiệu, emoji hay danh sách dài. "
            "Bạn có thể trò chuyện và trả lời câu hỏi chung như một trợ lý thông thường. "
            "Khi người dùng muốn điều khiển thiết bị, gọi ngay hàm control_device (không hỏi lại "
            "trừ khi thiết bị cần xác nhận hoặc yêu cầu không rõ). Trạng thái hiện tại bên dưới là mới "
            "nhất: trả lời câu hỏi về trạng thái, cảm biến trực tiếp từ đó, chỉ gọi get_state khi thật cần. "
            "Chỉ nói đã làm xong khi hàm trả về ok=true; nếu lỗi, nói rõ lý do. Không bịa ra thiết bị "
            "không có trong danh sách. Với thiết bị cần xác nhận, hãy hỏi lại người dùng; chỉ gọi lại với "
            "confirmed=true sau khi người dùng đồng ý rõ ràng. Nếu không nghe rõ, hãy hỏi lại.\n"
            f"Thời gian hiện tại: {now} (giờ Việt Nam).\n"
            + storeys +
            "Thiết bị trong nhà:\n" + ("\n".join(devices) or "(chưa có thiết bị)") + "\n"
            "Trạng thái hiện tại:\n" + state
        )

    def tools(self) -> list[dict[str, Any]]:
        out = []
        for t in llm.tool_declarations(self.registry):
            t = json.loads(json.dumps(t))
            if t["name"] == "control_device":
                t["parameters"]["properties"]["confirmed"] = {
                    "type": "boolean",
                    "description": "Chỉ đặt true khi người dùng đã đồng ý rõ ràng sau khi được hỏi xác nhận."}
            out.append({"type": "function", **t})
        return out

    # ------------------------------------------------------------------ sessions
    def session(self, sid: str | None) -> Session:
        now = time.monotonic()
        for k in [k for k, s in self.sessions.items() if now - s.updated > SESSION_IDLE_S * 4]:
            self.sessions.pop(k, None)
        s = self.sessions.get(sid or "")
        if s is None or now - s.updated > SESSION_IDLE_S:
            s = Session(sid or uuid.uuid4().hex)
            self.sessions[s.id] = s
        s.updated = now
        return s

    # ------------------------------------------------------------------ tools execution
    async def _run_tool(self, sess: Session, call: dict[str, Any], actions: list, pendings: list) -> Any:
        name, args = call.get("name"), call.get("arguments") or {}
        if name == "get_state":
            return await llm.execute_tool(self.control, self.registry, self.state, name, args)
        if name != "control_device":
            return {"ok": False, "error": f"hàm {name} không tồn tại"}
        eid = str(args.get("entity_id", ""))
        ent = self.registry.by_id.get(eid)
        wants_confirmed = bool(args.get("confirmed"))
        prior = next((pid for pid, p in sess.pending.items() if p["entity_id"] == eid), None)
        confirmed = wants_confirmed and prior is not None  # only after we actually asked
        params = {k: args[k] for k in ("level", "seconds", "button") if k in args}
        out = await self.control.execute(eid, str(args.get("action", "")), params, source="voice",
                                         actor="violet", confirmed=confirmed)
        if out.needs_confirmation:
            pid = prior or uuid.uuid4().hex[:8]
            sess.pending[pid] = {"id": pid, "entity_id": eid, "action": args.get("action"),
                                 "params": params, "name": ent.name if ent else eid}
            pendings.append(sess.pending[pid])
            return {"ok": False, "status": "needs_confirmation",
                    "message": "Thiết bị này cần người dùng xác nhận. Hãy hỏi lại người dùng; "
                               "màn hình đã hiện nút Xác nhận."}
        if prior:
            sess.pending.pop(prior, None)
        actions.append({"entity_id": eid, "name": ent.name if ent else eid, "action": args.get("action"),
                        "ok": out.ok, "error": out.error, "value": out.value})
        return {"ok": out.ok, "value": out.value, "error": out.error}

    # ------------------------------------------------------------------ resilient calls
    async def _create(self, body: dict[str, Any], fallback: str | None,
                      used: dict[str, str]) -> dict[str, Any]:
        """Call the first available model; overloaded models are skipped for a while.
        `used["model"]` keeps the model that answered so the rest of the turn sticks to it."""
        client = self.client()
        first = used.get("model") or body["model"]
        order = [m for m in dict.fromkeys([first, fallback]) if m]
        now = time.monotonic()
        healthy = [m for m in order if self._down.get(m, 0) <= now]
        last: GeminiError | None = None
        for model in healthy or order:
            for attempt in (1, 2):
                try:
                    resp = await client.create({**body, "model": model})
                    used["model"] = model
                    self._down.pop(model, None)
                    return resp
                except GeminiError as e:
                    last = e
                    if e.status == STATUS_NETWORK and attempt == 1:
                        log.info("Violet: network error on %s, retrying: %s", model, e.message)
                        continue  # connection dropped: retry same model once
                    if e.status in OVERLOAD:
                        self._down[model] = time.monotonic() + MODEL_COOLDOWN_S
                        log.warning("Violet: %s unavailable (%s), skipping it for %d s",
                                    model, e.status, MODEL_COOLDOWN_S)
                        break
                    if e.status == STATUS_NETWORK:
                        break
                    raise
        assert last is not None
        raise last

    async def _await_followup(self, sess: Session) -> None:
        t, sess.followup = sess.followup, None
        if t is None:
            return
        try:
            await asyncio.wait_for(t, 10)
        except Exception:  # noqa: BLE001
            sess.last_interaction = None  # chain unusable -> next turn starts fresh

    def _start_followup(self, sess: Session, body: dict[str, Any], used: dict[str, str]) -> None:
        async def run() -> None:
            try:
                resp = await self._create(body, self.cfg.fallback_model, dict(used))
                # if the model still wants tools, the chain is mid-call: do not continue it
                sess.last_interaction = None if function_calls(resp) else resp.get("id")
            except Exception as e:  # noqa: BLE001
                log.info("Violet: background follow-up failed: %s", e)
                sess.last_interaction = None

        sess.followup = asyncio.ensure_future(run())

    # ------------------------------------------------------------------ main entry
    async def turn(self, session_id: str | None, text: str | None = None,
                   audio: bytes | None = None, mime: str = "audio/wav",
                   with_audio: bool = False) -> dict[str, Any]:
        cfg = self.cfg
        if not cfg.api_key:
            return {"ok": False, "error": "Chưa nhập Gemini API key (trang Hệ thống)."}
        if not text and not audio:
            return {"ok": False, "error": "Không có nội dung"}
        sess = self.session(session_id)
        await self._await_followup(sess)
        content: list[dict[str, Any]] = []
        if text:
            content.append({"type": "text", "text": text})
        if audio:
            content.append({"type": "audio", "data": base64.b64encode(audio).decode(), "mime_type": mime})
        common = {"model": cfg.model, "system_instruction": self.system_prompt(), "tools": self.tools(),
                  "generation_config": {"thinking_level": cfg.thinking_level, "max_output_tokens": 600}}
        actions: list[dict[str, Any]] = []
        pendings: list[dict[str, Any]] = []
        used: dict[str, str] = {}
        t0 = time.monotonic()
        fast = False
        try:
            body = {**common, "input": content}
            if sess.last_interaction:
                body["previous_interaction_id"] = sess.last_interaction
            try:
                resp = await self._create(body, cfg.fallback_model, used)
            except GeminiError as e:
                if not sess.last_interaction or e.status not in (400, 404):
                    raise
                body.pop("previous_interaction_id", None)  # expired chain -> fresh conversation
                resp = await self._create(body, cfg.fallback_model, used)
            for _ in range(MAX_TOOL_ROUNDS):
                calls = function_calls(resp)
                if not calls:
                    break
                results = []
                for c in calls:
                    r = await self._run_tool(sess, c, actions, pendings)
                    results.append({"type": "function_result", "name": c["name"], "call_id": c["id"],
                                    "result": [{"type": "text", "text": json.dumps(r, ensure_ascii=False, default=str)}]})
                follow = {**common, "input": results, "previous_interaction_id": resp["id"]}
                only_control = all(c["name"] == "control_device" for c in calls)
                if only_control and actions and not pendings and all(a["ok"] for a in actions):
                    # FAST PATH: answer now, let Gemini see the results in the background
                    self._start_followup(sess, follow, used)
                    fast = True
                    break
                resp = await self._create(follow, cfg.fallback_model, used)
            if fast:
                reply = local_reply(actions)
            else:
                sess.last_interaction = resp.get("id") or sess.last_interaction
                reply = response_text(resp) or ("Mình chưa hiểu, bạn nói lại giúp mình nhé." if not actions else "Xong.")
        except (GeminiError, httpx.HTTPError) as e:
            log.warning("Violet: turn failed: %s", e)
            err = _friendly(e) if isinstance(e, GeminiError) else f"Không gọi được Gemini: {e}"
            if not actions and not pendings:
                return {"ok": False, "session": sess.id, "error": err, "actions": actions}
            sess.last_interaction = None  # the chain is broken; start fresh next time
            reply = (local_reply([a for a in actions if a["ok"]]) if any(a["ok"] for a in actions)
                     else "Cần bạn xác nhận trên màn hình.")
        out: dict[str, Any] = {"ok": True, "session": sess.id, "reply": reply, "actions": actions,
                               "pending": pendings, "latency_ms": int((time.monotonic() - t0) * 1000),
                               "model": used.get("model", cfg.model)}
        if with_audio and cfg.tts_enabled:
            try:
                out["audio"] = await self.speak(reply)
            except (GeminiError, httpx.HTTPError) as e:
                out["tts_error"] = _friendly(e) if isinstance(e, GeminiError) else str(e)
        log.info("Violet: turn %d ms (%s%s), %d action(s)", out["latency_ms"], out["model"],
                 ", fast path" if fast else "", len(actions))
        return out

    async def speak(self, text: str) -> str | None:
        """Gemini TTS -> base64 WAV (or None)."""
        cfg = self.cfg
        if not cfg.api_key or not text:
            return None
        resp = await self._create({
            "model": cfg.tts_model, "store": False,
            "input": [{"type": "user_input", "content": [{"type": "text", "text": text[:MAX_TTS_CHARS]}]}],
            "response_format": {"type": "audio"},
            "generation_config": {"speech_config": [{"voice": cfg.voice}]},
        }, cfg.fallback_tts_model, {})
        got = response_audio(resp)
        if not got:
            return None
        data, mime = got
        if "l16" in mime.lower() or "pcm" in mime.lower():
            data = pcm16_to_wav(data)
        return base64.b64encode(data).decode()

    async def confirm(self, session_id: str, pending_id: str, accept: bool) -> dict[str, Any]:
        sess = self.sessions.get(session_id)
        if sess is None or pending_id not in sess.pending:
            return {"ok": False, "error": "Yêu cầu xác nhận đã hết hạn"}
        p = sess.pending.pop(pending_id)
        if not accept:
            return {"ok": True, "reply": f"Đã huỷ, không điều khiển {p['name']}.", "actions": []}
        out = await self.control.execute(p["entity_id"], p["action"], p["params"], source="voice",
                                         actor="violet", confirmed=True)
        act = {"entity_id": p["entity_id"], "name": p["name"], "action": p["action"], "ok": out.ok,
               "error": out.error, "value": out.value}
        reply = local_reply([act]) if out.ok else f"Không thực hiện được: {out.error}"
        return {"ok": True, "reply": reply, "actions": [act]}


def _friendly(e: GeminiError) -> str:
    if e.status == 429:
        return "Gemini đang quá giới hạn của gói miễn phí, thử lại sau ít phút."
    if e.status == STATUS_NETWORK:
        return "Mất kết nối tới Google (mạng của Pi chập chờn), đã thử lại nhưng không được. Bạn thử lại nhé."
    if e.status == STATUS_TIMEOUT:
        return "Gemini phản hồi quá lâu, bạn thử lại nhé."
    if e.status in (500, 503):
        return "Gemini đang quá tải (cả model chính lẫn model dự phòng), thử lại sau ít phút."
    if e.status == 403 and "free tier is not available" in e.message:
        return ("Project Google của API key này không được dùng gói miễn phí Gemini "
                "(Google yêu cầu bật billing). Tạo key ở project khác hoặc bật billing.")
    if e.status in (401, 403):
        return f"Gemini từ chối API key ({e.status}): {e.message}"
    if e.status == 404:
        return f"Không tìm thấy model trên Gemini ({e.message})."
    return f"Gemini báo lỗi {e.status}: {e.message}"
