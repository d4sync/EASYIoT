"""ControlService: the ONLY entry point for controlling devices (spec §10.4).

UI, voice/LLM, MQTT and automation must all call ``execute``. It validates the
request against the entity registry, logs it to ``commands``, sends CMD with retries,
and updates state only from the node's CMD_RESULT (never optimistic).
"""

from __future__ import annotations

import logging
import time
from dataclasses import asdict, dataclass
from typing import Any

from ..defs import Defs
from ..storage.db import now_ms
from ..storage.writer import TelemetryStore
from . import bus as B
from .entities import EntityRegistry
from .state import StateCache

log = logging.getLogger(__name__)

SOURCES = {"ui", "voice", "mqtt", "automation", "system", "api"}


@dataclass
class CommandOutcome:
    ok: bool
    entity_id: str
    action: str
    error: str | None = None
    value: Any = None
    latency_ms: int | None = None
    command_id: int | None = None
    needs_confirmation: bool = False

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


class ControlService:
    def __init__(self, defs: Defs, registry: EntityRegistry, nodes: Any, store: TelemetryStore,
                 state: StateCache, bus: B.EventBus) -> None:
        self.defs = defs
        self.registry = registry
        self.nodes = nodes
        self.store = store
        self.state = state
        self.bus = bus

    def _build_op(self, ent: Any, action: str, params: dict[str, Any]) -> list[Any]:
        ops = self.defs.ops
        if action == "turn_on":
            return [ent.ch_id, ops["SET"], 1 if ent.type_name == "digital_out" else
                    int(params.get("level", 100))]
        if action == "turn_off":
            return [ent.ch_id, ops["SET"], 0]
        if action == "toggle":
            return [ent.ch_id, ops["TOGGLE"], 0]
        if action == "set_level":
            lvl = params.get("level")
            if not isinstance(lvl, (int, float)) or not 0 <= lvl <= 100:
                raise ValueError("level phải trong 0..100")
            return [ent.ch_id, ops["SET"], int(lvl)]
        if action == "on_for":
            sec = params.get("seconds")
            if not isinstance(sec, (int, float)) or not 1 <= sec <= 86400:
                raise ValueError("seconds phải trong 1..86400")
            return [ent.ch_id, ops["ON_FOR"], int(sec)]
        if action == "press":
            btn = ent.ir_buttons.get(str(params.get("button", "")))
            if btn is None:
                raise ValueError(f"nút IR '{params.get('button')}' chưa được khai báo")
            return [ent.ch_id, ops["IR_SEND"],
                    [btn["proto"], int(btn["code"], 16), int(btn["bits"]), int(btn["repeat"])]]
        if action == "read":
            return [ent.ch_id, ops["READ_NOW"], 0]
        raise ValueError(f"action {action} không hỗ trợ")

    async def execute(self, entity_id: str, action: str, params: dict[str, Any] | None = None,
                      source: str = "ui", actor: str | None = None,
                      confirmed: bool = True) -> CommandOutcome:
        params = params or {}
        if source not in SOURCES:
            source = "api"
        ent = self.registry.by_id.get(entity_id)
        if ent is None:
            return CommandOutcome(False, entity_id, action, "entity không tồn tại")
        if action not in ent.actions:
            return CommandOutcome(False, entity_id, action,
                                  f"{ent.type_name} không hỗ trợ {action} (cho phép: {ent.actions})")
        if ent.confirm_required and not confirmed:
            return CommandOutcome(False, entity_id, action, "cần xác nhận", needs_confirmation=True)
        try:
            op = self._build_op(ent, action, params)
        except ValueError as e:
            return CommandOutcome(False, entity_id, action, str(e))
        ns = self.state.nodes.get(ent.node_id)
        if ns is None or ns.status == "offline":
            cid = self.store.add_command(now_ms(), entity_id, action, params, source, actor)
            self.store.finish_command(cid, "rejected", "node offline", 0, 0)
            return CommandOutcome(False, entity_id, action, "node đang mất kết nối", command_id=cid)
        cid = self.store.add_command(now_ms(), entity_id, action, params, source, actor)
        t0 = time.monotonic()
        resp, attempts = await self.nodes.command(ent.node_id, [op])
        latency = int((time.monotonic() - t0) * 1000)
        if resp is None:
            self.store.finish_command(cid, "timeout", "no CMD_RESULT", latency, attempts)
            out = CommandOutcome(False, entity_id, action, "node không phản hồi", latency_ms=latency,
                                 command_id=cid)
            self.bus.publish(B.COMMAND_RESULT, **out.to_dict(), source=source)
            return out
        results = resp.get("r", [])
        res = next((r for r in results if r and r[0] == ent.ch_id), None)
        code = res[1] if res else self.defs.result_codes["NO_CHANNEL"]
        value = res[2] if res and len(res) > 2 else None
        if code != self.defs.result_codes["OK"]:
            name = next((k for k, v in self.defs.result_codes.items() if v == code), str(code))
            self.store.finish_command(cid, "error", name, latency, attempts)
            out = CommandOutcome(False, entity_id, action, f"node từ chối: {name}",
                                 latency_ms=latency, command_id=cid)
        else:
            self.store.finish_command(cid, "ok", None, latency, attempts)
            out = CommandOutcome(True, entity_id, action, value=value, latency_ms=latency,
                                 command_id=cid)
            mname = ent.primary_metric
            if mname and value is not None and action != "press":
                mid = ent.metrics[mname]
                ts = now_ms()
                prev = self.state.get(mid)
                self.store.add_samples([(mid, ts, value, 0)])
                if prev is None or prev.value != value:
                    self.store.add_event(ts, "state_change", node_id=ent.node_id,
                                         entity_id=entity_id, old=prev.value if prev else None,
                                         new=value, source=source, command_id=cid)
                self.nodes._update_state(mid, value, ts, source)
            elif action == "press":
                self.store.add_event(now_ms(), "ir_send", node_id=ent.node_id, entity_id=entity_id,
                                     source=source, command_id=cid,
                                     data={"button": params.get("button")})
        self.bus.publish(B.COMMAND_RESULT, **out.to_dict(), source=source)
        return out
