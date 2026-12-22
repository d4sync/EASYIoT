"""Node configuration: validation (spec §3.3, §7.2), config blob (§7.1), entity/metric sync (§7.6).

A node config as edited by the UI / API:
{
  "rep_s": 1, "sys_every": 10, "drain_fps": 20, "failsafe_s": 300,
  "channels": [
    {"ch_id": 1, "type": "digital_out", "pins": [16], "options": {"al": 0},
     "entity": {"name": "Đèn trần", "kind": "light", "aliases": ["đèn chính"],
                "voice_enabled": true, "confirm_required": false}}
  ]
}
"""

from __future__ import annotations

import json
import re
import time
import unicodedata
import zlib
from dataclasses import dataclass
from typing import Any

from ..defs import ChannelType, Defs
from ..radio.frame import pack_body
from ..storage.db import ConfigDB


def slugify(text: str) -> str:
    t = text.replace("đ", "d").replace("Đ", "D")
    t = unicodedata.normalize("NFD", t)
    t = "".join(c for c in t if unicodedata.category(c) != "Mn")
    t = re.sub(r"[^a-zA-Z0-9]+", "_", t).strip("_").lower()
    return t or "x"


class ConfigError(ValueError):
    def __init__(self, errors: list[str]) -> None:
        super().__init__("; ".join(errors))
        self.errors = errors


@dataclass
class NodeSettings:
    rep_s: int = 1
    sys_every: int = 10
    drain_fps: int = 20
    failsafe_s: int = 300


def resolve_type(defs: Defs, t: Any) -> ChannelType | None:
    if isinstance(t, int):
        return defs.types.get(t)
    return defs.types_by_name.get(str(t))


def validate(defs: Defs, cfg: dict[str, Any], reserved_pins: list[int]) -> list[dict[str, Any]]:
    """Validate and normalize a node config. Returns normalized channel list or raises ConfigError."""
    errs: list[str] = []
    gpio = defs.gpio
    allowed = set(gpio["allowed"]) - set(reserved_pins)
    adc1 = set(gpio["adc1"])
    limits = gpio["limits"]
    s = cfg.get("rep_s", 1)
    if not isinstance(s, int) or not 1 <= s <= 3600:
        errs.append("rep_s phải trong 1..3600")
    chans = cfg.get("channels", [])
    if len(chans) > limits["channels"]:
        errs.append(f"tối đa {limits['channels']} channel")
    seen_ids: set[int] = set()
    used_pins: dict[int, int] = {}
    res = {"ledc": 0, "i2c": 0, "uart": 0}
    i2c_buses: set[int] = set()
    out: list[dict[str, Any]] = []
    for idx, ch in enumerate(chans):
        where = f"channel #{idx + 1}"
        cid = ch.get("ch_id")
        if not isinstance(cid, int) or not 1 <= cid <= 250:
            errs.append(f"{where}: ch_id phải trong 1..250")
            continue
        where = f"channel {cid}"
        if cid in seen_ids:
            errs.append(f"{where}: trùng ch_id")
        seen_ids.add(cid)
        ct = resolve_type(defs, ch.get("type"))
        if ct is None:
            errs.append(f"{where}: loại '{ch.get('type')}' không tồn tại")
            continue
        if ct.disabled:
            errs.append(f"{where}: loại {ct.name} chưa được hỗ trợ")
            continue
        pins = ch.get("pins", [])
        if len(pins) != len(ct.pins):
            errs.append(f"{where}: {ct.name} cần {len(ct.pins)} chân ({', '.join(ct.pins)})")
            continue
        for role, p in zip(ct.pins, pins, strict=True):
            if not isinstance(p, int):
                errs.append(f"{where}: chân {role} không hợp lệ")
                continue
            if p in reserved_pins:
                errs.append(f"{where}: GPIO{p} đang được node dùng (LED/nút hệ thống)")
            elif p not in allowed:
                errs.append(f"{where}: GPIO{p} bị cấm hoặc không tồn tại trên ESP32-S3 N16R8")
            if role == "adc" and p not in adc1:
                errs.append(f"{where}: GPIO{p} không thuộc ADC1 (chỉ dùng {sorted(adc1)})")
            if p in used_pins:
                errs.append(f"{where}: GPIO{p} đã dùng ở channel {used_pins[p]}")
            used_pins[p] = cid
        opts_in = ch.get("options", {}) or {}
        opts: dict[str, int] = {}
        for k, spec in ct.options.items():
            v = opts_in.get(k, spec["default"])
            if isinstance(v, bool):
                v = int(v)
            if not isinstance(v, int) or not spec["min"] <= v <= spec["max"]:
                errs.append(f"{where}: tuỳ chọn {k}={v!r} ngoài miền {spec['min']}..{spec['max']}")
                v = spec["default"]
            opts[k] = v
        unknown = set(opts_in) - set(ct.options)
        if unknown:
            errs.append(f"{where}: tuỳ chọn không hỗ trợ {sorted(unknown)}")
        for r, n in ct.uses.items():
            res[r] = res.get(r, 0) + n
        if ct.name == "dht20":
            b = opts.get("b", 0)
            if b in i2c_buses:
                errs.append(f"{where}: I2C bus {b} đã có DHT20 khác (địa chỉ 0x38 cố định)")
            i2c_buses.add(b)
        if ct.name == "soil_cap" and opts["dr"] == opts["wt"]:
            errs.append(f"{where}: giá trị khô và ướt phải khác nhau")
        ent = ch.get("entity") or {}
        name = (ent.get("name") or "").strip()
        if not name:
            errs.append(f"{where}: thiếu tên thiết bị")
        kind = ent.get("kind") or ct.kinds[0]
        if kind not in ct.kinds:
            errs.append(f"{where}: kind '{kind}' không hợp với {ct.name} ({ct.kinds})")
        out.append({
            "ch_id": cid, "type": ct.t, "pins": list(pins), "options": opts,
            "entity": {
                "name": name or f"Channel {cid}", "kind": kind,
                "aliases": [a for a in ent.get("aliases", []) if isinstance(a, str) and a.strip()],
                "voice_enabled": bool(ent.get("voice_enabled", True)),
                "confirm_required": bool(ent.get("confirm_required", kind == "pump")),
            },
        })
    for r, n in res.items():
        if n > limits.get(r, 99):
            errs.append(f"vượt tài nguyên {r}: {n} > {limits[r]}")
    # switch target must be an output channel
    types_by_id = {c["ch_id"]: defs.types[c["type"]].name for c in out}
    for c in out:
        if defs.types[c["type"]].name == "switch_in":
            tg = c["options"].get("tg", 0)
            if tg and types_by_id.get(tg) not in ("digital_out", "pwm"):
                errs.append(f"channel {c['ch_id']}: tg={tg} phải là channel digital_out/pwm")
    if errs:
        raise ConfigError(errs)
    return out


def build_blob(cfg_ver: int, settings: NodeSettings, channels: list[dict[str, Any]],
               max_bytes: int = 4096) -> bytes:
    body: dict[str, Any] = {
        "cv": cfg_ver,
        "rep": settings.rep_s,
        "se": settings.sys_every,
        "df": settings.drain_fps,
        "fo": settings.failsafe_s,
        "ch": [{"i": c["ch_id"], "t": c["type"], "p": c["pins"], "o": c["options"]}
               for c in sorted(channels, key=lambda c: c["ch_id"])],
    }
    blob = pack_body(body)
    # Compatibility with node firmware 0.1.0: it parsed CFG_BEGIN.crc as a signed int, so a
    # CRC32 >= 2^31 was read as 0 and the config rejected (CRC). Add an ignored padding key
    # until the CRC fits. Harmless for fixed firmware (>= 0.1.1), which ignores unknown keys.
    pad = 0
    while zlib.crc32(blob) >= 0x80000000:
        pad += 1
        blob = pack_body({**body, "_": pad})
    if len(blob) > max_bytes:
        raise ConfigError([f"config quá lớn ({len(blob)} > {max_bytes} byte)"])
    return blob


# ---------------------------------------------------------------------- persistence
def load_node_config(db: ConfigDB, defs: Defs, node_id: int) -> dict[str, Any]:
    node = db.one("SELECT * FROM nodes WHERE id=?", (node_id,))
    if node is None:
        raise KeyError(node_id)
    chans = db.q("SELECT * FROM channels WHERE node_id=? ORDER BY ch_id", (node_id,))
    ents = {e["ch_id"]: e for e in db.q("SELECT * FROM entities WHERE node_id=?", (node_id,))}
    out = []
    for c in chans:
        e = ents.get(c["ch_id"], {})
        out.append({
            "ch_id": c["ch_id"], "type": defs.types[c["type"]].name,
            "pins": json.loads(c["pins"]), "options": json.loads(c["options"]),
            "entity": {
                "entity_id": e.get("entity_id"), "name": e.get("name", ""),
                "kind": e.get("kind", ""), "aliases": json.loads(e.get("aliases") or "[]"),
                "voice_enabled": bool(e.get("voice_enabled", 1)),
                "confirm_required": bool(e.get("confirm_required", 0)),
            },
        })
    return {"rep_s": node["rep_s"], "sys_every": node["sys_every"], "drain_fps": node["drain_fps"],
            "failsafe_s": node["failsafe_s"], "channels": out}


def node_settings(node: dict[str, Any]) -> NodeSettings:
    return NodeSettings(node["rep_s"], node["sys_every"], node["drain_fps"], node["failsafe_s"])


def node_channels(db: ConfigDB, node_id: int) -> list[dict[str, Any]]:
    return [{"ch_id": c["ch_id"], "type": c["type"], "pins": json.loads(c["pins"]),
             "options": json.loads(c["options"])}
            for c in db.q("SELECT * FROM channels WHERE node_id=? ORDER BY ch_id", (node_id,))]


def _unique_entity_id(db: ConfigDB, base: str, node_id: int, ch_id: int) -> str:
    cand, n = base, 2
    while True:
        row = db.one("SELECT node_id, ch_id FROM entities WHERE entity_id=?", (cand,))
        if row is None or (row["node_id"] == node_id and row["ch_id"] == ch_id):
            return cand
        cand = f"{base}_{n}"
        n += 1


def ensure_metric(db: ConfigDB, node_id: int, ch_id: int, ch_type: int, sub: int,
                  name: str, unit: str, kind: str, key_base: str) -> int:
    """Reuse the metric for (node, ch, type, sub) if it exists, else create one (ids never reused)."""
    row = db.one("SELECT id FROM metrics WHERE node_id=? AND ch_id=? AND ch_type=? AND sub=?",
                 (node_id, ch_id, ch_type, sub))
    if row:
        db.x("UPDATE metrics SET active=1, unit=?, kind=? WHERE id=?", (unit, kind, row["id"]))
        return row["id"]
    key, n = f"{key_base}.{name}", 2
    while db.one("SELECT 1 FROM metrics WHERE key=?", (key,)):
        key = f"{key_base}.{name}#{n}"
        n += 1
    return db.x("INSERT INTO metrics(key,node_id,ch_id,ch_type,sub,name,unit,kind,active,created_at) "
                "VALUES (?,?,?,?,?,?,?,?,1,?)",
                (key, node_id, ch_id, ch_type, sub, name, unit, kind, int(time.time() * 1000)))


def ensure_system_metrics(db: ConfigDB, defs: Defs, node_id: int, mac: str) -> None:
    base = "sys." + mac.replace(":", "").lower()
    for m in defs.system_metrics:
        ensure_metric(db, node_id, 0, 0, m["sub"], m["name"], m["unit"], m["kind"], base)
    ensure_metric(db, node_id, 0, 0, 100, "rssi_gw", "dBm", "gauge", base)


def save_node_config(db: ConfigDB, defs: Defs, node_id: int, cfg: dict[str, Any]) -> int:
    """Validate + persist. Returns the new cfg_ver. Raises ConfigError."""
    node = db.one("SELECT * FROM nodes WHERE id=?", (node_id,))
    if node is None:
        raise KeyError(node_id)
    rsv = json.loads(node["rsv"] or "[]")
    chans = validate(defs, cfg, rsv)
    settings = NodeSettings(
        int(cfg.get("rep_s", node["rep_s"])), int(cfg.get("sys_every", node["sys_every"])),
        int(cfg.get("drain_fps", node["drain_fps"])), int(cfg.get("failsafe_s", node["failsafe_s"])))
    build_blob(node["cfg_ver"] + 1, settings, chans)  # size check before touching the DB
    zone_slug = slugify(node["zone"])
    with db.lock:
        old = {c["ch_id"]: c for c in db.q("SELECT * FROM channels WHERE node_id=?", (node_id,))}
        new_ids = {c["ch_id"] for c in chans}
        for cid, oc in old.items():
            if cid not in new_ids:
                db.x("DELETE FROM channels WHERE id=?", (oc["id"],))
                db.x("DELETE FROM entities WHERE node_id=? AND ch_id=?", (node_id, cid))
                db.x("UPDATE metrics SET active=0 WHERE node_id=? AND ch_id=?", (node_id, cid))
        for c in chans:
            ct = defs.types[c["type"]]
            oc = old.get(c["ch_id"])
            if oc and oc["type"] != c["type"]:
                db.x("UPDATE metrics SET active=0 WHERE node_id=? AND ch_id=?", (node_id, c["ch_id"]))
            db.x("INSERT INTO channels(node_id,ch_id,type,pins,options) VALUES (?,?,?,?,?) "
                 "ON CONFLICT(node_id,ch_id) DO UPDATE SET type=excluded.type, pins=excluded.pins, "
                 "options=excluded.options",
                 (node_id, c["ch_id"], c["type"], json.dumps(c["pins"]), json.dumps(c["options"])))
            e = c["entity"]
            eid = _unique_entity_id(db, f"{zone_slug}.{slugify(e['name'])}", node_id, c["ch_id"])
            db.x("INSERT INTO entities(entity_id,node_id,ch_id,name,kind,aliases,voice_enabled,confirm_required) "
                 "VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(node_id,ch_id) DO UPDATE SET "
                 "entity_id=excluded.entity_id, name=excluded.name, kind=excluded.kind, "
                 "aliases=excluded.aliases, voice_enabled=excluded.voice_enabled, "
                 "confirm_required=excluded.confirm_required",
                 (eid, node_id, c["ch_id"], e["name"], e["kind"],
                  json.dumps(e["aliases"], ensure_ascii=False), int(e["voice_enabled"]),
                  int(e["confirm_required"])))
            for m in ct.metrics:
                ensure_metric(db, node_id, c["ch_id"], c["type"], m["sub"], m["name"], m["unit"],
                              m["kind"], eid)
        new_ver = node["cfg_ver"] + 1
        db.x("UPDATE nodes SET cfg_ver=?, cfg_status='pending', cfg_error=NULL, rep_s=?, sys_every=?, "
             "drain_fps=?, failsafe_s=? WHERE id=?",
             (new_ver, settings.rep_s, settings.sys_every, settings.drain_fps, settings.failsafe_s,
              node_id))
    return new_ver
