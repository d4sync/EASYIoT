"""Entity registry (spec §7.6): user-facing view of channels, used by UI, LLM and MQTT."""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from typing import Any

from ..defs import Defs
from ..storage.db import ConfigDB

ACTIONS_BY_TYPE = {
    "digital_out": ["turn_on", "turn_off", "toggle", "on_for"],
    "pwm": ["turn_on", "turn_off", "toggle", "set_level", "on_for"],
    "switch_in": ["read"],
    "dht20": ["read"],
    "soil_cap": ["read"],
    "ir_tx": ["press"],
}


@dataclass
class Entity:
    entity_id: str
    name: str
    kind: str
    aliases: list[str]
    voice_enabled: bool
    confirm_required: bool
    node_id: int
    node_name: str
    zone: str
    mac: str
    ch_id: int
    ch_type: int
    type_name: str
    options: dict[str, int]
    metrics: dict[str, int] = field(default_factory=dict)  # metric name -> metric_id
    units: dict[str, str] = field(default_factory=dict)
    ir_buttons: dict[str, dict[str, Any]] = field(default_factory=dict)

    @property
    def actions(self) -> list[str]:
        return ACTIONS_BY_TYPE.get(self.type_name, [])

    @property
    def primary_metric(self) -> str | None:
        return next(iter(self.metrics), None)

    def to_dict(self) -> dict[str, Any]:
        return {
            "entity_id": self.entity_id, "name": self.name, "kind": self.kind,
            "aliases": self.aliases, "voice_enabled": self.voice_enabled,
            "confirm_required": self.confirm_required, "node_id": self.node_id,
            "node_name": self.node_name, "zone": self.zone, "mac": self.mac, "ch_id": self.ch_id,
            "type": self.type_name, "options": self.options, "actions": self.actions,
            "metrics": self.metrics, "units": self.units,
            "ir_buttons": sorted(self.ir_buttons),
        }


class EntityRegistry:
    def __init__(self, db: ConfigDB, defs: Defs) -> None:
        self.db = db
        self.defs = defs
        self.by_id: dict[str, Entity] = {}
        self.by_channel: dict[tuple[int, int], Entity] = {}
        self.metric_map: dict[tuple[int, int, int], int] = {}
        self.metric_info: dict[int, dict[str, Any]] = {}
        self.reload()

    def reload(self) -> None:
        db, defs = self.db, self.defs
        nodes = {n["id"]: n for n in db.q("SELECT * FROM nodes WHERE status='active'")}
        chans = {(c["node_id"], c["ch_id"]): c for c in db.q("SELECT * FROM channels")}
        metrics = db.q("SELECT * FROM metrics WHERE active=1")
        ir = db.q("SELECT * FROM ir_buttons")
        by_id: dict[str, Entity] = {}
        by_ch: dict[tuple[int, int], Entity] = {}
        for e in db.q("SELECT * FROM entities"):
            n = nodes.get(e["node_id"])
            c = chans.get((e["node_id"], e["ch_id"]))
            if n is None or c is None:
                continue
            ent = Entity(
                entity_id=e["entity_id"], name=e["name"], kind=e["kind"],
                aliases=json.loads(e["aliases"] or "[]"), voice_enabled=bool(e["voice_enabled"]),
                confirm_required=bool(e["confirm_required"]), node_id=n["id"], node_name=n["name"],
                zone=n["zone"], mac=n["mac"], ch_id=c["ch_id"], ch_type=c["type"],
                type_name=defs.types[c["type"]].name, options=json.loads(c["options"]),
            )
            by_id[ent.entity_id] = ent
            by_ch[(ent.node_id, ent.ch_id)] = ent
        mmap: dict[tuple[int, int, int], int] = {}
        minfo: dict[int, dict[str, Any]] = {}
        for m in metrics:
            if m["node_id"] not in nodes:
                continue
            c = chans.get((m["node_id"], m["ch_id"]))
            if m["ch_id"] != 0 and (c is None or c["type"] != m["ch_type"]):
                continue
            mmap[(m["node_id"], m["ch_id"], m["sub"])] = m["id"]
            ent = by_ch.get((m["node_id"], m["ch_id"]))
            minfo[m["id"]] = {"id": m["id"], "key": m["key"], "name": m["name"], "unit": m["unit"],
                              "kind": m["kind"], "node_id": m["node_id"], "ch_id": m["ch_id"],
                              "entity_id": ent.entity_id if ent else None}
            if ent:
                ent.metrics[m["name"]] = m["id"]
                ent.units[m["name"]] = m["unit"] or ""
        for b in ir:
            ent = by_id.get(b["entity_id"])
            if ent:
                ent.ir_buttons[b["button"]] = b
        # keep metric order consistent with channel_types.json (primary metric first)
        for ent in by_id.values():
            order = [m["name"] for m in defs.types[ent.ch_type].metrics]
            ent.metrics = {k: ent.metrics[k] for k in order if k in ent.metrics}
        self.by_id, self.by_channel, self.metric_map, self.metric_info = by_id, by_ch, mmap, minfo

    def for_node(self, node_id: int) -> list[Entity]:
        return [e for e in self.by_id.values() if e.node_id == node_id]
