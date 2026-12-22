"""Hooks for a future voice/LLM service (spec §13.1).

The LLM never touches the radio: it gets tool declarations generated from the entity
registry and every call goes through ControlService.execute(source="voice").
Declarations follow the JSON-schema subset accepted by Gemini function calling.
"""

from __future__ import annotations

import re
import unicodedata
from typing import Any

from .core.control import ControlService
from .core.entities import Entity, EntityRegistry
from .core.state import StateCache

# ---------------------------------------------------------------------------------------------
# Where a device is, in words the user says: room (node name) + storey.
# The storey is written in the node's zone, same convention as the 3D view (web/house3d.js
# floorOf/isGarden, decided with the owner 2026-12-03): "floor" or no "floor" word = ground floor,
# "floor1" = first floor above the ground ("lầu 1"), "floor2" = "lầu 2"…; "garden"/"vườn" = garden.
# Case, spaces and accents are ignored. Keep both implementations in sync.
_FLOOR = re.compile(r"\bfloor\s*(\d{1,2})?", re.I)
_GARDEN = re.compile(r"\b(garden|vuon)\b")


def _fold(s: str) -> str:
    s = unicodedata.normalize("NFD", s or "").replace("đ", "d").replace("Đ", "D")
    return "".join(c for c in s if unicodedata.category(c) != "Mn").lower()


def floor_of(zone: str) -> int:
    m = _FLOOR.search(_fold(zone))
    return int(m.group(1)) if m and m.group(1) else 0


def floor_name(f: int) -> str:
    return f"lầu {f}" if f else "tầng trệt"


def is_multi_storey(entities: list[Entity]) -> bool:
    return any(floor_of(e.zone) > 0 for e in entities)


def place(e: Entity, multi: bool) -> str:
    """'Phòng ngủ, lầu 1': the room (node name), the rest of the zone if it adds something, and the
    storey when the house has several. The zone alone can be just "floor1" and say nothing about
    which room it is, so the node name always comes first."""
    parts = [e.node_name or e.zone]
    rest = _FLOOR.sub("", e.zone or "")
    rest = re.sub(r"(?i)\bgarden\b", "", rest).strip(" ,·-")
    if _GARDEN.search(_fold(e.zone)) and not _GARDEN.search(_fold(e.node_name)):
        parts.append("khu vườn")
    if rest and _fold(rest) != _fold(e.node_name) and not _GARDEN.search(_fold(rest)):
        parts.append(rest)
    if multi:
        parts.append(floor_name(floor_of(e.zone)))
    return ", ".join(p for p in parts if p)


def tool_declarations(registry: EntityRegistry) -> list[dict[str, Any]]:
    ents = [e for e in registry.by_id.values() if e.voice_enabled]
    controllable = [e for e in ents if set(e.actions) - {"read"}]
    multi = is_multi_storey(list(registry.by_id.values()))
    desc = "; ".join(
        f"{e.entity_id} = {e.name} ({place(e, multi)}{', ' + ', '.join(e.aliases) if e.aliases else ''}) "
        f"[{e.kind}; actions: {', '.join(e.actions)}"
        f"{'; buttons: ' + ', '.join(sorted(e.ir_buttons)) if e.ir_buttons else ''}]"
        for e in controllable)
    tools = [
        {
            "name": "control_device",
            "description": "Điều khiển một thiết bị trong nhà. Thiết bị: " + desc,
            "parameters": {
                "type": "object",
                "properties": {
                    "entity_id": {"type": "string", "enum": [e.entity_id for e in controllable]},
                    "action": {"type": "string",
                               "enum": ["turn_on", "turn_off", "toggle", "set_level", "on_for", "press"]},
                    "level": {"type": "integer", "description": "0..100 cho set_level"},
                    "seconds": {"type": "integer", "description": "số giây cho on_for"},
                    "button": {"type": "string", "description": "tên nút IR cho press"},
                },
                "required": ["entity_id", "action"],
            },
        },
        {
            "name": "get_state",
            "description": "Đọc trạng thái/giá trị hiện tại của thiết bị hoặc cảm biến.",
            "parameters": {
                "type": "object",
                "properties": {"entity_id": {"type": "string", "enum": [e.entity_id for e in ents]}},
                "required": ["entity_id"],
            },
        },
    ]
    # an empty enum is not a valid schema: drop tools that have no target entity
    return [t for t in tools if t["parameters"]["properties"]["entity_id"]["enum"]]


def context_text(registry: EntityRegistry, state: StateCache) -> str:
    """Current state grouped per room (node), lower storeys first: two rooms of the same storey
    (same zone "floor1") stay apart."""
    ents = list(registry.by_id.values())
    multi = is_multi_storey(ents)
    rooms: dict[int, tuple[tuple[int, str], str, list[str]]] = {}
    for e in ents:
        parts = []
        for m, mid in e.metrics.items():
            st = state.get(mid)
            if st is None or st.value is None:
                continue
            v = st.value
            if m == "state":
                parts.append("BẬT" if v else "TẮT")
            else:
                parts.append(f"{m}={v}{e.units.get(m, '')}")
        ns = state.nodes.get(e.node_id)
        if ns and ns.status != "online":
            parts.append(f"(node {ns.status})")
        key = (floor_of(e.zone), e.node_name)
        room = rooms.setdefault(e.node_id, (key, place(e, multi), []))
        room[2].append(f"{e.name}: {' '.join(parts) or 'chưa có dữ liệu'}")
    return "\n".join(f"{label}: " + "; ".join(items) for _, label, items in sorted(rooms.values()))


async def execute_tool(control: ControlService, registry: EntityRegistry, state: StateCache,
                       tool: str, args: dict[str, Any], confirmed: bool = False) -> dict[str, Any]:
    if tool == "get_state":
        e = registry.by_id.get(args.get("entity_id", ""))
        if e is None:
            return {"ok": False, "error": "entity không tồn tại"}
        vals = {m: (state.get(mid).value if state.get(mid) else None) for m, mid in e.metrics.items()}
        return {"ok": True, "entity_id": e.entity_id, "name": e.name, "values": vals}
    if tool == "control_device":
        params = {k: args[k] for k in ("level", "seconds", "button") if k in args}
        out = await control.execute(args.get("entity_id", ""), args.get("action", ""), params,
                                    source="voice", confirmed=confirmed)
        return out.to_dict()
    return {"ok": False, "error": f"tool {tool} không tồn tại"}
