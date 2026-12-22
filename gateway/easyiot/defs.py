"""Loads the shared protocol definitions from ``<repo>/protocol/*.json``.

These JSON files are the single source of truth shared with the firmware
(the firmware generates C headers from them). Never hard-code their values here.
"""

from __future__ import annotations

import json
import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any


def find_protocol_dir(explicit: str | None = None) -> Path:
    candidates: list[Path] = []
    if explicit:
        candidates.append(Path(explicit))
    if os.environ.get("EASYIOT_PROTOCOL_DIR"):
        candidates.append(Path(os.environ["EASYIOT_PROTOCOL_DIR"]))
    here = Path(__file__).resolve()
    for parent in here.parents:
        candidates.append(parent / "protocol")
    for c in candidates:
        if (c / "channel_types.json").is_file():
            return c
    raise FileNotFoundError("protocol/ directory not found (set EASYIOT_PROTOCOL_DIR)")


@dataclass
class ChannelType:
    t: int
    name: str
    label: str
    pins: list[str]
    options: dict[str, dict[str, Any]]
    metrics: list[dict[str, Any]]
    ops: list[int]
    kinds: list[str]
    min_interval_ms: int
    uses: dict[str, int]
    disabled: bool = False

    def defaults(self) -> dict[str, int]:
        return {k: v["default"] for k, v in self.options.items()}


@dataclass
class Defs:
    proto_ver: int
    air_types: dict[str, int]
    serial_types: dict[str, int]
    tx_status: dict[str, int]
    flags: dict[str, int]
    cfg_errors: dict[str, int]
    ops: dict[str, int]
    result_codes: dict[str, int]
    event_sources: dict[str, int]
    system_metrics: list[dict[str, Any]]
    types: dict[int, ChannelType]
    gpio: dict[str, Any]
    raw: dict[str, Any] = field(default_factory=dict)

    @property
    def types_by_name(self) -> dict[str, ChannelType]:
        return {ct.name: ct for ct in self.types.values()}

    def event_source_name(self, code: int) -> str:
        for k, v in self.event_sources.items():
            if v == code:
                return k
        return f"src{code}"

    def cfg_error_name(self, code: int) -> str:
        for k, v in self.cfg_errors.items():
            if v == code:
                return k
        return f"err{code}"


_cache: dict[str, Defs] = {}


def load_defs(protocol_dir: str | None = None) -> Defs:
    d = find_protocol_dir(protocol_dir)
    key = str(d)
    if key in _cache:
        return _cache[key]
    msgs = json.loads((d / "messages.json").read_text(encoding="utf-8"))
    cts = json.loads((d / "channel_types.json").read_text(encoding="utf-8"))
    gpio = json.loads((d / "gpio_rules.json").read_text(encoding="utf-8"))
    types = {
        t["t"]: ChannelType(
            t=t["t"],
            name=t["name"],
            label=t.get("label", t["name"]),
            pins=t["pins"],
            options=t["options"],
            metrics=t["metrics"],
            ops=t["ops"],
            kinds=t["kinds"],
            min_interval_ms=t.get("min_interval_ms", 0),
            uses=t.get("uses", {}),
            disabled=t.get("disabled", False),
        )
        for t in cts["types"]
    }
    defs = Defs(
        proto_ver=msgs["proto_ver"],
        air_types=msgs["air"]["types"],
        serial_types=msgs["serial"]["types"],
        tx_status=msgs["serial"]["tx_status"],
        flags=msgs["air"]["flags"],
        cfg_errors=msgs["air"]["cfg_errors"],
        ops=cts["ops"],
        result_codes=cts["result_codes"],
        event_sources=cts["event_sources"],
        system_metrics=cts["system_metrics"],
        types=types,
        gpio=gpio,
        raw={"messages": msgs, "channel_types": cts},
    )
    _cache[key] = defs
    return defs
