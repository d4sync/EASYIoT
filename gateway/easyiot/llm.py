"""Hooks for a future voice/LLM service (spec §13.1).

The LLM never touches the radio: it gets tool declarations generated from the entity
registry and every call goes through ControlService.execute(source="voice").
Declarations follow the JSON-schema subset accepted by Gemini function calling.
"""

from __future__ import annotations

from typing import Any

from .core.control import ControlService
from .core.entities import EntityRegistry
from .core.state import StateCache


def tool_declarations(registry: EntityRegistry) -> list[dict[str, Any]]:
    ents = [e for e in registry.by_id.values() if e.voice_enabled]
    controllable = [e for e in ents if set(e.actions) - {"read"}]
    desc = "; ".join(
        f"{e.entity_id} = {e.name} ({e.zone}{', ' + ', '.join(e.aliases) if e.aliases else ''}) "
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
    by_zone: dict[str, list[str]] = {}
    for e in registry.by_id.values():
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
        by_zone.setdefault(e.zone, []).append(f"{e.name}: {' '.join(parts) or 'chưa có dữ liệu'}")
    return "\n".join(f"{z}: " + "; ".join(items) for z, items in sorted(by_zone.items()))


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
