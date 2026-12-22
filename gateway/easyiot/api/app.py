"""FastAPI application: REST + WebSocket + static UI (spec §12.3)."""

from __future__ import annotations

import asyncio
import base64
import csv
import io
import json
import re
import time
from dataclasses import asdict
from pathlib import Path
from typing import Any

from fastapi import (
    Depends,
    FastAPI,
    HTTPException,
    Request,
    Response,
    WebSocket,
    WebSocketDisconnect,
)
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, field_validator

from .. import __version__, llm
from ..assistant.gemini import GeminiError
from ..assistant.violet import _friendly
from ..channels import model as chmodel
from ..core import bus as B
from ..core.entities import ACTIONS_BY_TYPE
from ..gateway import Gateway
from ..radio.crypto import parse_mac
from ..storage.db import now_ms
from ..uplink.mqtt import entity_key, rpc_methods
from .auth import COOKIE, SESSION_TTL, Auth

WEB_DIR = Path(__file__).resolve().parent.parent / "web"


class RevalidatedStatic(StaticFiles):
    """UI files are revalidated on every load (ETag/Last-Modified -> 304, cheap for the Pi), so a
    new deployment shows up at once. Without Cache-Control browsers guess a freshness lifetime and
    may keep running an old app.js / house3d.js for days."""

    def file_response(self, *args: Any, **kwargs: Any) -> Response:
        resp = super().file_response(*args, **kwargs)
        resp.headers["Cache-Control"] = "no-cache"
        return resp


class LoginIn(BaseModel):
    username: str
    password: str


class PairIn(BaseModel):
    mac: str
    name: str
    zone: str


class NodePatch(BaseModel):
    name: str | None = None
    zone: str | None = None


class CommandIn(BaseModel):
    action: str
    params: dict[str, Any] = Field(default_factory=dict)
    confirmed: bool = True


class IrButton(BaseModel):
    button: str
    proto: str
    code: str  # hex
    bits: int
    repeat: int = 0
    source: str | None = None


class RadioIn(BaseModel):
    rf_channel: int


class LlmExec(BaseModel):
    tool: str
    args: dict[str, Any] = Field(default_factory=dict)
    confirmed: bool = False


class UplinkIn(BaseModel):
    enabled: bool | None = None
    host: str | None = None
    port: int | None = Field(default=None, ge=1, le=65535)
    token: str | None = None  # empty / missing = keep the stored token
    interval_s: int | None = Field(default=None, ge=1, le=3600)
    client_id: str | None = None


# 3D house layout shared by every browser (spec §12.1): the land and each node's room, keyed by MAC.
# View preferences (walls, quality, storey shown…) stay in each browser.
HOUSE_KEY = "house_layout"
MAC_RE = re.compile(r"^[0-9A-F]{2}(:[0-9A-F]{2}){5}$")


class RoomLayIn(BaseModel):
    x: float = Field(ge=-500, le=500)
    z: float = Field(ge=-500, le=500)
    w: float = Field(gt=0, le=200)
    d: float = Field(gt=0, le=200)
    f: int = Field(default=0, ge=0, le=50)  # storey (0 = ground), read from the node's zone


class LandIn(BaseModel):
    w: float = Field(ge=5, le=500)
    d: float = Field(ge=5, le=500)


class HouseLayoutIn(BaseModel):
    land: LandIn
    rooms: dict[str, RoomLayIn] = Field(default_factory=dict, max_length=512)
    client: str | None = Field(default=None, max_length=64)  # sender id: it ignores its own echo

    @field_validator("rooms")
    @classmethod
    def _mac_keys(cls, v: dict[str, RoomLayIn]) -> dict[str, RoomLayIn]:
        out = {k.strip().upper(): r for k, r in v.items()}
        bad = [k for k in out if not MAC_RE.match(k)]
        if bad:
            raise ValueError(f"khoá phòng phải là MAC node: {bad[:3]}")
        return out


class AssistantCfgIn(BaseModel):
    api_key: str | None = None  # empty / missing = keep the stored key
    model: str | None = None
    tts_model: str | None = None
    voice: str | None = None
    tts_enabled: bool | None = None
    thinking_level: str | None = None
    fallback_model: str | None = None
    fallback_tts_model: str | None = None


class AssistantTurnIn(BaseModel):
    session: str | None = None
    text: str | None = Field(default=None, max_length=2000)
    audio_b64: str | None = Field(default=None, max_length=4_000_000)  # ~ 90 s of 16 kHz WAV
    mime: str = "audio/wav"


class AssistantConfirmIn(BaseModel):
    session: str
    pending_id: str
    accept: bool


class AssistantSpeakIn(BaseModel):
    text: str = Field(max_length=2000)


def fmt_fw(v: int | None) -> str | None:
    if v is None:
        return None
    return f"{(v >> 16) & 0xFF}.{(v >> 8) & 0xFF}.{v & 0xFF}"


def create_app(gw: Gateway) -> FastAPI:
    app = FastAPI(title="EASYIoT Gateway", version=__version__)
    auth = Auth(gw.db, gw.cfg.trust_localhost)
    app.state.gw = gw
    app.state.auth = auth

    def current_user(request: Request) -> str:
        host = request.client.host if request.client else None
        if auth.is_local(host):
            return "local"
        user = auth.check_token(request.cookies.get(COOKIE))
        if user is None:
            raise HTTPException(401, "chưa đăng nhập")
        return user

    U = Depends(current_user)

    # ------------------------------------------------------------------ auth
    @app.get("/api/auth/status")
    def auth_status(request: Request) -> dict:
        host = request.client.host if request.client else None
        user = "local" if auth.is_local(host) else auth.check_token(request.cookies.get(COOKIE))
        return {"user": user, "has_users": auth.has_users(), "local": auth.is_local(host)}

    def _set_cookie(resp: Response, token: str) -> None:
        resp.set_cookie(COOKIE, token, max_age=SESSION_TTL, httponly=True, samesite="lax")

    @app.post("/api/auth/setup")
    def auth_setup(body: LoginIn, response: Response) -> dict:
        if auth.has_users():
            raise HTTPException(403, "đã có tài khoản admin")
        try:
            auth.create_user(body.username.strip(), body.password)
        except ValueError as e:
            raise HTTPException(400, str(e)) from e
        _set_cookie(response, auth.make_token(body.username.strip()))
        return {"ok": True}

    @app.post("/api/auth/login")
    def auth_login(body: LoginIn, response: Response) -> dict:
        tok = auth.login(body.username.strip(), body.password)
        if tok is None:
            raise HTTPException(401, "sai tài khoản hoặc mật khẩu")
        _set_cookie(response, tok)
        return {"ok": True}

    @app.post("/api/auth/logout")
    def auth_logout(response: Response) -> dict:
        response.delete_cookie(COOKIE)
        return {"ok": True}

    # ------------------------------------------------------------------ helpers
    def node_dict(row: dict) -> dict:
        ns = gw.state.nodes.get(row["id"])
        return {
            "id": row["id"], "mac": row["mac"], "nid": row["nid"], "name": row["name"],
            "zone": row["zone"], "status": ns.status if ns else "offline",
            "last_rx": ns.last_rx if ns else None, "rssi": ns.rssi if ns else None,
            "backlog": ns.backlog if ns else 0, "dropped": ns.dropped if ns else 0,
            "fw": fmt_fw(row["fw"]), "hw": row["hw"], "rsv": json.loads(row["rsv"] or "[]"),
            "cfg_ver": row["cfg_ver"], "cfg_applied_ver": row["cfg_applied_ver"],
            "cfg_status": row["cfg_status"], "cfg_error": row["cfg_error"],
            "rep_s": row["rep_s"], "bridge_id": row["bridge_id"], "paired_at": row["paired_at"],
        }

    def entity_dict(e: Any) -> dict:
        d = e.to_dict()
        vals = {}
        for m, mid in e.metrics.items():
            st = gw.state.get(mid)
            vals[m] = {"value": st.value, "ts": st.ts} if st else None
        d["values"] = vals
        return d

    def get_node(node_id: int) -> dict:
        row = gw.db.one("SELECT * FROM nodes WHERE id=? AND status='active'", (node_id,))
        if row is None:
            raise HTTPException(404, "node không tồn tại")
        return row

    # ------------------------------------------------------------------ overview / meta
    @app.get("/api/overview")
    def overview(user: str = U) -> dict:
        nodes = [node_dict(r) for r in gw.db.q("SELECT * FROM nodes WHERE status='active' ORDER BY zone, name")]
        ents = [entity_dict(e) for e in sorted(gw.registry.by_id.values(), key=lambda e: (e.zone, e.node_id, e.ch_id))]
        return {"nodes": nodes, "entities": ents, "now": now_ms(),
                "bridges": [{"id": b.id, "connected": b.connected} for b in gw.bridges],
                "sim": gw.cfg.sim.enabled}

    @app.get("/api/meta")
    def meta(user: str = U) -> dict:
        d = gw.defs
        return {
            "gpio": d.gpio,
            "channel_types": [
                {"t": t.t, "name": t.name, "label": t.label, "pins": t.pins, "options": t.options,
                 "metrics": t.metrics, "kinds": t.kinds, "disabled": t.disabled,
                 "actions": ACTIONS_BY_TYPE.get(t.name, [])}
                for t in d.types.values()],
            "version": __version__,
        }

    # ------------------------------------------------------------------ nodes
    @app.get("/api/nodes")
    def nodes_list(user: str = U) -> list[dict]:
        return [node_dict(r) for r in gw.db.q("SELECT * FROM nodes WHERE status='active' ORDER BY zone, name")]

    @app.get("/api/nodes/{node_id}")
    def node_get(node_id: int, user: str = U) -> dict:
        return node_dict(get_node(node_id))

    @app.patch("/api/nodes/{node_id}")
    def node_patch(node_id: int, body: NodePatch, user: str = U) -> dict:
        get_node(node_id)
        gw.nodes.update_node(node_id, body.name, body.zone)
        return node_dict(get_node(node_id))

    @app.delete("/api/nodes/{node_id}")
    async def node_delete(node_id: int, user: str = U) -> dict:
        get_node(node_id)
        acked = await gw.nodes.unpair(node_id)
        return {"ok": True, "node_acked": acked}

    @app.post("/api/nodes/{node_id}/actions/{action}")
    async def node_action(node_id: int, action: str, user: str = U) -> dict:
        get_node(node_id)
        if action not in ("identify", "reboot", "poll", "sync_config"):
            raise HTTPException(400, "action không hợp lệ")
        if action == "sync_config":
            return {"ok": await gw.nodes.sync_config(node_id)}
        return {"ok": await gw.nodes.admin(node_id, action)}

    @app.get("/api/nodes/{node_id}/config")
    def node_config_get(node_id: int, user: str = U) -> dict:
        get_node(node_id)
        return chmodel.load_node_config(gw.db, gw.defs, node_id)

    @app.put("/api/nodes/{node_id}/config")
    async def node_config_put(node_id: int, body: dict, user: str = U) -> dict:
        get_node(node_id)
        try:
            ver = chmodel.save_node_config(gw.db, gw.defs, node_id, body)
        except chmodel.ConfigError as e:
            return JSONResponse({"ok": False, "errors": e.errors}, status_code=422)
        gw.registry.reload()
        asyncio.create_task(gw.nodes.sync_config(node_id))
        return {"ok": True, "cfg_ver": ver}

    # ------------------------------------------------------------------ pairing
    @app.get("/api/pairing")
    def pairing_list(user: str = U) -> dict:
        return {"pending": gw.nodes.list_pending(),
                "seen": sorted(gw.nodes.seen.values(), key=lambda s: -s["last_seen"])}

    @app.post("/api/pairing")
    def pairing_add(body: PairIn, user: str = U) -> dict:
        try:
            mac = gw.nodes.add_pending(body.mac, body.name, body.zone)
        except ValueError as e:
            raise HTTPException(400, str(e)) from e
        return {"ok": True, "mac": mac}

    @app.delete("/api/pairing/{mac}")
    def pairing_del(mac: str, user: str = U) -> dict:
        try:
            parse_mac(mac)
        except ValueError as e:
            raise HTTPException(400, str(e)) from e
        gw.nodes.remove_pending(mac)
        return {"ok": True}

    # ------------------------------------------------------------------ entities / control
    @app.get("/api/entities")
    def entities(user: str = U) -> list[dict]:
        return [entity_dict(e) for e in gw.registry.by_id.values()]

    @app.get("/api/entities/{entity_id}")
    def entity_get(entity_id: str, user: str = U) -> dict:
        e = gw.registry.by_id.get(entity_id)
        if e is None:
            raise HTTPException(404, "entity không tồn tại")
        return entity_dict(e)

    @app.post("/api/entities/{entity_id}/command")
    async def entity_command(entity_id: str, body: CommandIn, user: str = U) -> dict:
        out = await gw.control.execute(entity_id, body.action, body.params, source="ui", actor=user,
                                       confirmed=body.confirmed)
        return out.to_dict()

    @app.get("/api/entities/{entity_id}/ir-buttons")
    def ir_list(entity_id: str, user: str = U) -> list[dict]:
        return gw.db.q("SELECT * FROM ir_buttons WHERE entity_id=? ORDER BY button", (entity_id,))

    @app.put("/api/entities/{entity_id}/ir-buttons")
    def ir_put(entity_id: str, buttons: list[IrButton], user: str = U) -> dict:
        e = gw.registry.by_id.get(entity_id)
        if e is None or e.type_name != "ir_tx":
            raise HTTPException(400, "entity không phải ir_tx")
        for b in buttons:
            try:
                int(b.code, 16)
            except ValueError as ex:
                raise HTTPException(400, f"mã hex không hợp lệ: {b.code}") from ex
        gw.db.x("DELETE FROM ir_buttons WHERE entity_id=?", (entity_id,))
        for b in buttons:
            gw.db.x("INSERT INTO ir_buttons(entity_id,button,proto,code,bits,repeat,source) VALUES (?,?,?,?,?,?,?)",
                    (entity_id, b.button.strip(), b.proto.strip().upper(), b.code.strip(), b.bits, b.repeat, b.source))
        gw.registry.reload()
        return {"ok": True}

    # ------------------------------------------------------------------ data
    @app.get("/api/metrics")
    def metrics(user: str = U) -> list[dict]:
        return list(gw.registry.metric_info.values())

    def _resolve_metric(metric: str) -> int:
        if metric.isdigit():
            return int(metric)
        row = gw.db.one("SELECT id FROM metrics WHERE key=?", (metric,))
        if row is None:
            raise HTTPException(404, "metric không tồn tại")
        return row["id"]

    @app.get("/api/history")
    async def history(metric: str, frm: int | None = None, to: int | None = None,
                      agg: str = "auto", user: str = U) -> dict:
        mid = _resolve_metric(metric)
        to = to or now_ms()
        frm = frm or to - 3_600_000
        span = to - frm
        if agg == "auto":
            agg = "raw" if span <= 6 * 3_600_000 else ("1m" if span <= 7 * 86_400_000 else "1h")
        if agg == "raw":
            sql = "SELECT ts, value AS v FROM samples WHERE metric_id=? AND ts>=? AND ts<? ORDER BY ts"
        else:
            table = "samples_1m" if agg == "1m" else "samples_1h"
            sql = f"SELECT ts, avg AS v, min AS lo, max AS hi FROM {table} WHERE metric_id=? AND ts>=? AND ts<? ORDER BY ts"
        rows = await asyncio.to_thread(gw.store.query, sql, (mid, frm, to))
        if len(rows) > 4000:
            step = len(rows) // 4000 + 1
            rows = rows[::step]
        info = gw.registry.metric_info.get(mid, {})
        gaps = await asyncio.to_thread(
            gw.store.query, "SELECT * FROM data_gaps WHERE node_id=? AND ts>=? AND ts<?",
            (info.get("node_id", -1), frm, to))
        return {"metric": info, "agg": agg, "points": rows, "gaps": gaps}

    @app.get("/api/gaps")
    async def gaps(node: int | None = None, user: str = U) -> list[dict]:
        if node:
            return await asyncio.to_thread(gw.store.query,
                                           "SELECT * FROM data_gaps WHERE node_id=? ORDER BY ts DESC LIMIT 200", (node,))
        return await asyncio.to_thread(gw.store.query, "SELECT * FROM data_gaps ORDER BY ts DESC LIMIT 200")

    @app.get("/api/events")
    async def events(limit: int = 100, user: str = U) -> list[dict]:
        return await asyncio.to_thread(gw.store.query, "SELECT * FROM events ORDER BY id DESC LIMIT ?",
                                       (min(limit, 1000),))

    @app.get("/api/export/csv")
    async def export_csv(metric: str, frm: int, to: int, user: str = U) -> StreamingResponse:
        mid = _resolve_metric(metric)
        rows = await asyncio.to_thread(
            gw.store.query, "SELECT ts, value, q FROM samples WHERE metric_id=? AND ts>=? AND ts<? ORDER BY ts",
            (mid, frm, to))
        buf = io.StringIO()
        w = csv.writer(buf)
        w.writerow(["ts_ms", "iso_utc", "value", "q"])
        for r in rows:
            w.writerow([r["ts"], time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(r["ts"] / 1000)), r["value"], r["q"]])
        key = gw.registry.metric_info.get(mid, {}).get("key", str(mid))
        return StreamingResponse(iter([buf.getvalue()]), media_type="text/csv",
                                 headers={"Content-Disposition": f'attachment; filename="{key}.csv"'})

    # ------------------------------------------------------------------ system
    @app.get("/api/system")
    async def system(user: str = U) -> dict:
        du = await asyncio.to_thread(gw.maint.disk_usage)
        return {
            "version": __version__, "sim": gw.cfg.sim.enabled,
            "bridges": [{"id": b.id, "connected": b.connected, "rf_channel": b.rf_channel,
                         **b.stats().__dict__} for b in gw.bridges],
            "storage": du, "rows_written": gw.store.rows_written,
            "archive": gw.maint.last_status, "unknown_frames": gw.nodes.unknown_frames,
            "archived_hours": (await asyncio.to_thread(
                gw.store.query, "SELECT COUNT(*) AS n FROM archive_log WHERE kind='samples' AND ok=1"))[0]["n"],
        }

    @app.put("/api/system/bridges/{bridge_id}")
    async def set_radio(bridge_id: int, body: RadioIn, user: str = U) -> dict:
        try:
            res = await gw.nodes.set_rf_channel(bridge_id, body.rf_channel)
        except ValueError as e:
            raise HTTPException(400, str(e)) from e
        return {"ok": True, "nodes": res}

    # ------------------------------------------------------------------ cloud uplink (spec §13.2)
    @app.get("/api/uplink")
    def uplink_get(user: str = U) -> dict:
        up = gw.uplink
        names = up.device_names()
        mapping = []
        for nid, dev in names.items():
            for e in gw.registry.for_node(nid):
                mapping.append({"device": dev, "zone": e.zone, "name": e.name, "kind": e.kind,
                                "keys": [f"{entity_key(e)}_{m}" for m in e.metrics],
                                "rpc": rpc_methods(e)})
        return {"config": up.cfg.public(), "status": asdict(up.status), "mapping": mapping}

    @app.put("/api/uplink")
    async def uplink_put(body: UplinkIn, user: str = U) -> dict:
        await gw.uplink.reconfigure(body.model_dump())
        return {"ok": True, "config": gw.uplink.cfg.public()}

    # ------------------------------------------------------------------ 3D house layout (shared)
    @app.get("/api/house/layout")
    def house_get(user: str = U) -> dict:
        v = gw.db.setting(HOUSE_KEY)
        return {"layout": v["layout"] if v else None, "updated_at": v["updated_at"] if v else None}

    @app.put("/api/house/layout")
    async def house_put(body: HouseLayoutIn, user: str = U) -> dict:
        # async: runs on the event loop, where the bus may be published to. Last write wins.
        t = now_ms()
        gw.db.set_setting(HOUSE_KEY, {"layout": body.model_dump(exclude={"client"}), "updated_at": t})
        gw.bus.publish(B.HOUSE_LAYOUT, updated_at=t, client=body.client)
        return {"ok": True, "updated_at": t}

    # ------------------------------------------------------------------ Violet assistant (Gemini)
    @app.get("/api/assistant/config")
    def assistant_cfg_get(user: str = U) -> dict:
        return {"config": gw.violet.cfg.public(), "https_port": gw.cfg.https_port}

    @app.put("/api/assistant/config")
    def assistant_cfg_put(body: AssistantCfgIn, user: str = U) -> dict:
        if body.thinking_level and body.thinking_level not in ("low", "medium", "high", "xhigh"):
            raise HTTPException(400, "thinking_level phải là low/medium/high/xhigh")
        gw.violet.reconfigure(body.model_dump())
        return {"ok": True, "config": gw.violet.cfg.public()}

    @app.post("/api/assistant/turn")
    async def assistant_turn(body: AssistantTurnIn, user: str = U) -> dict:
        audio = None
        if body.audio_b64:
            try:
                audio = base64.b64decode(body.audio_b64)
            except ValueError as e:
                raise HTTPException(400, "audio_b64 không hợp lệ") from e
        return await gw.violet.turn(body.session, (body.text or "").strip() or None, audio, body.mime)

    @app.post("/api/assistant/confirm")
    async def assistant_confirm(body: AssistantConfirmIn, user: str = U) -> dict:
        return await gw.violet.confirm(body.session, body.pending_id, body.accept)

    @app.post("/api/assistant/speak")
    async def assistant_speak(body: AssistantSpeakIn, user: str = U) -> dict:
        """Gemini TTS for a reply, fetched separately so the text shows up without waiting."""
        if not gw.violet.cfg.tts_enabled:
            return {"ok": False, "error": "giọng đọc đang tắt"}
        try:
            return {"ok": True, "audio": await gw.violet.speak(body.text)}
        except Exception as e:  # noqa: BLE001
            return {"ok": False, "error": _friendly(e) if isinstance(e, GeminiError) else str(e)}

    # ------------------------------------------------------------------ LLM hooks (spec §13.1)
    @app.get("/api/llm/tools")
    def llm_tools(user: str = U) -> list[dict]:
        return llm.tool_declarations(gw.registry)

    @app.get("/api/llm/context")
    def llm_context(user: str = U) -> dict:
        return {"text": llm.context_text(gw.registry, gw.state)}

    @app.post("/api/llm/execute")
    async def llm_execute(body: LlmExec, user: str = U) -> dict:
        return await llm.execute_tool(gw.control, gw.registry, gw.state, body.tool, body.args, body.confirmed)

    # ------------------------------------------------------------------ websocket
    @app.websocket("/api/ws")
    async def ws(websocket: WebSocket) -> None:
        host = websocket.client.host if websocket.client else None
        if not auth.is_local(host) and auth.check_token(websocket.cookies.get(COOKIE)) is None:
            await websocket.close(code=4401)
            return
        await websocket.accept()
        sub = gw.bus.subscribe(maxsize=2000)
        try:
            while True:
                evt = await sub.get()
                await websocket.send_text(json.dumps(evt, ensure_ascii=False, default=str))
        except (WebSocketDisconnect, RuntimeError):
            pass
        finally:
            sub.close()

    # ------------------------------------------------------------------ static UI
    app.mount("/static", RevalidatedStatic(directory=WEB_DIR), name="static")

    @app.get("/")
    def index() -> FileResponse:
        return FileResponse(WEB_DIR / "index.html", headers={"Cache-Control": "no-cache"})

    return app
