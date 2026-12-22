"""NodeManager: everything between the bridge(s) and the rest of the gateway.

Responsibilities (spec §6.6): pairing, session crypto + replay guard, DATA store-and-forward
with ACK + gap detection, command dispatch with retries, config sync, liveness.
"""

from __future__ import annotations

import asyncio
import json
import logging
import random
import time
import zlib
from dataclasses import dataclass, field
from typing import Any

from cryptography.exceptions import InvalidTag

from ..bridge.base import BridgeLink
from ..channels import model as chmodel
from ..config import Config
from ..core import bus as B
from ..core.entities import EntityRegistry
from ..core.state import StateCache
from ..defs import Defs
from ..radio import crypto
from ..radio.frame import (
    DIR_GW_TO_NODE,
    DIR_NODE_TO_GW,
    FrameError,
    build_plain,
    open_frame,
    parse,
    seal,
    unpack_body,
)
from ..storage.db import ConfigDB, now_ms
from ..storage.writer import TelemetryStore
from .session import IntervalSet, NodeSession

log = logging.getLogger(__name__)

CHUNK = 180
RSSI_SUB = 100  # gateway-measured RSSI metric (channel 0)


@dataclass
class PairCtx:
    mac: bytes
    node_pub: bytes
    gw_pub: bytes
    key: bytes
    nid: int
    bridge: BridgeLink
    info: dict[str, Any]
    created: float = field(default_factory=time.monotonic)


def compress_ranges(rids: list[int]) -> list[list[int]]:
    out: list[list[int]] = []
    for r in sorted(set(rids)):
        if out and r == out[-1][0] + out[-1][1]:
            out[-1][1] += 1
        else:
            out.append([r, 1])
    return out


class NodeManager:
    def __init__(self, cfg: Config, defs: Defs, db: ConfigDB, store: TelemetryStore,
                 bus: B.EventBus, state: StateCache, registry: EntityRegistry,
                 bridges: list[BridgeLink]) -> None:
        self.cfg = cfg
        self.defs = defs
        self.db = db
        self.store = store
        self.bus = bus
        self.state = state
        self.registry = registry
        self.bridges = bridges
        self.T = defs.air_types
        self.sessions: dict[int, NodeSession] = {}
        self.by_mac: dict[bytes, NodeSession] = {}
        self.pairing: dict[bytes, PairCtx] = {}
        self.seen: dict[str, dict[str, Any]] = {}
        self._waiters: dict[tuple, asyncio.Future] = {}
        self._cid = random.randint(1, 60000)
        self._tasks: list[asyncio.Task] = []
        self._bg: set[asyncio.Task] = set()
        self.unknown_frames = 0

    # ================================================================== lifecycle
    async def start(self) -> None:
        for row in self.db.q("SELECT * FROM nodes WHERE status='active' AND key IS NOT NULL"):
            ep = row["gw_tx_epoch"] + 1  # new gateway run => new epoch (spec §6.3)
            self.db.x("UPDATE nodes SET gw_tx_epoch=? WHERE id=?", (ep, row["id"]))
            s = NodeSession(row["id"], bytes.fromhex(row["mac"].replace(":", "")), row["name"],
                            row["key"], ep, row["rx_epoch"], row["rx_seq"], row["bridge_id"])
            s.fw, s.cfg_applied = row["fw"], row["cfg_applied_ver"]
            self._add_session(s)
            ns = self.state.node(s.node_id)
            ns.cfg_status = row["cfg_status"]
        for b in self.bridges:
            b.on_rx = self._on_rx
            b.on_status = self._on_bridge_status
            await b.start()
        self._tasks = [
            asyncio.create_task(self._liveness_loop(), name="liveness"),
            asyncio.create_task(self._persist_loop(), name="persist"),
        ]

    async def stop(self) -> None:
        for t in self._tasks:
            t.cancel()
        self._persist_counters()
        for b in self.bridges:
            await b.stop()

    def _add_session(self, s: NodeSession) -> None:
        self.sessions[s.node_id] = s
        self.by_mac[s.mac] = s

    def _spawn(self, coro: Any) -> None:
        t = asyncio.create_task(coro)
        self._bg.add(t)
        t.add_done_callback(self._bg.discard)

    def _on_bridge_status(self, b: BridgeLink) -> None:
        self.bus.publish(B.BRIDGE_STATUS, bridge_id=b.id, connected=b.connected)

    def bridge_for(self, s: NodeSession) -> BridgeLink | None:
        for b in self.bridges:
            if b.id == s.bridge_id and b.connected:
                return b
        return next((b for b in self.bridges if b.connected), None)

    # ================================================================== tx
    async def send(self, s: NodeSession, ftype: int, body: dict, ack_req: bool = False) -> int:
        b = self.bridge_for(s)
        if b is None:
            return 3
        ep, seq = s.next_tx()
        data = seal(s.key, ftype, ep, seq, DIR_GW_TO_NODE, body, ack_req)
        return await b.tx(s.mac, data)

    def _waiter(self, key: tuple) -> asyncio.Future:
        fut = asyncio.get_running_loop().create_future()
        self._waiters[key] = fut
        return fut

    def _resolve(self, key: tuple, value: Any) -> bool:
        fut = self._waiters.pop(key, None)
        if fut and not fut.done():
            fut.set_result(value)
            return True
        return False

    async def request(self, s: NodeSession, ftype: int, body: dict, key: tuple,
                      timeout: float = 0.3, tries: int = 3) -> tuple[Any, int]:
        """Send + wait for the response identified by `key`, retrying. Returns (resp|None, attempts)."""
        fut = self._waiter(key)
        try:
            for attempt in range(1, tries + 1):
                await self.send(s, ftype, body, ack_req=True)
                try:
                    return await asyncio.wait_for(asyncio.shield(fut), timeout), attempt
                except TimeoutError:
                    continue
            return None, tries
        finally:
            self._waiters.pop(key, None)
            if not fut.done():
                fut.cancel()

    # ================================================================== rx
    def _on_rx(self, bridge: BridgeLink, src: bytes, rssi: int, data: bytes) -> None:
        try:
            fr = parse(data)
        except FrameError:
            self.unknown_frames += 1
            return
        try:
            if not fr.encrypted:
                if fr.type == self.T["ANNOUNCE"]:
                    self._on_announce(bridge, src, rssi, unpack_body(fr.payload))
                return  # all other plaintext frames are invalid (spec §6.2)
            s = self.by_mac.get(src)
            if s is None:
                ctx = self.pairing.get(src)
                if ctx and fr.type == self.T["PAIR_CONFIRM"]:
                    self._on_pair_confirm(ctx, fr, rssi)
                else:
                    self.unknown_frames += 1
                return
            try:
                body = open_frame(s.key, fr, DIR_NODE_TO_GW)
            except InvalidTag:
                s.auth_fail += 1
                return
            if not (fr.epoch > s.rx_epoch or (fr.epoch == s.rx_epoch and fr.seq > s.rx_seq)):
                log.debug("replay/old frame from %s dropped", s.name)
                return
            s.rx_epoch, s.rx_seq = fr.epoch, fr.seq
            s.touch(rssi)
            s.bridge_id = bridge.id
            s.polls_sent = 0
            self._set_status(s, "online")
            self._dispatch(s, fr, body)
        except Exception:  # noqa: BLE001
            log.exception("error handling frame type %s from %s", fr.type, crypto.mac_str(src))

    def _dispatch(self, s: NodeSession, fr: Any, body: Any) -> None:
        T = self.T
        t = fr.type
        if t == T["DATA"]:
            self._on_data(s, fr, body)
        elif t == T["HELLO"]:
            self._on_hello(s, body)
        elif t == T["CMD_RESULT"]:
            self._resolve(("cmd", s.node_id, body.get("cid")), body)
        elif t == T["CFG_ACK"]:
            self._resolve(("cfg", s.node_id), body)
        elif t == T["ACK"]:
            self._resolve(("ack", s.node_id), body)
        elif t == T["PAIR_CONFIRM"]:
            self._spawn(self.send(s, T["PAIR_DONE"], {}))  # our PAIR_DONE was lost
        else:
            log.debug("unhandled type %s from %s", t, s.name)

    # ================================================================== pairing
    def add_pending(self, mac_text: str, name: str, zone: str) -> str:
        mac = crypto.mac_str(crypto.parse_mac(mac_text))
        name, zone = name.strip(), zone.strip()
        if not name or not zone:
            raise ValueError("Cần nhập tên và khu vực (zone)")
        row = self.db.one("SELECT status FROM nodes WHERE mac=?", (mac,))
        if row and row["status"] == "active":
            raise ValueError(f"{mac} đã được pair. Gỡ node trước nếu muốn pair lại.")
        t = now_ms()
        self.db.x("INSERT OR REPLACE INTO pairing_pending(mac,name,zone,created_at,expires_at) "
                  "VALUES (?,?,?,?,?)", (mac, name, zone, t, t + self.cfg.pairing_window_s * 1000))
        self.bus.publish(B.PAIRING_PROGRESS, mac=mac, step="waiting")
        return mac

    def remove_pending(self, mac_text: str) -> None:
        mac = crypto.mac_str(crypto.parse_mac(mac_text))
        self.db.x("DELETE FROM pairing_pending WHERE mac=?", (mac,))
        self.pairing.pop(crypto.parse_mac(mac), None)

    def list_pending(self) -> list[dict]:
        self.db.x("DELETE FROM pairing_pending WHERE expires_at < ?", (now_ms(),))
        return self.db.q("SELECT * FROM pairing_pending ORDER BY created_at")

    def _on_announce(self, bridge: BridgeLink, src: bytes, rssi: int, body: Any) -> None:
        mac = crypto.mac_str(src)
        prev = self.seen.get(mac)
        paired = src in self.by_mac
        self.seen[mac] = {"mac": mac, "rssi": rssi, "last_seen": now_ms(), "fw": body.get("fw"),
                          "hw": body.get("hw"), "bridge_id": bridge.id, "paired_before": paired}
        if prev is None or now_ms() - prev["last_seen"] > 5000:
            self.bus.publish(B.PAIRING_SEEN, **self.seen[mac])
        pend = self.db.one("SELECT * FROM pairing_pending WHERE mac=? AND expires_at>=?", (mac, now_ms()))
        if pend is None or paired:
            return
        pub = bytes(body.get("pub", b""))
        if len(pub) != 32 or bridge.mac is None:
            return
        ctx = self.pairing.get(src)
        if ctx is None or ctx.node_pub != pub:
            priv, gw_pub = crypto.gen_keypair()
            key = crypto.derive_node_key(priv, pub, src, bridge.mac)
            row = self.db.one("SELECT nid FROM nodes WHERE mac=?", (mac,))
            if row and row["nid"]:
                nid = row["nid"]
            else:  # also skip nids reserved by other in-progress pairings
                db_max = (self.db.one("SELECT COALESCE(MAX(nid),0) AS n FROM nodes") or {"n": 0})["n"]
                nid = max([db_max] + [c.nid for c in self.pairing.values()]) + 1
            ctx = PairCtx(src, pub, gw_pub, key, nid, bridge,
                          {"fw": body.get("fw"), "hw": body.get("hw"), "rsv": body.get("rsv", []),
                           "name": pend["name"], "zone": pend["zone"]})
            self.pairing[src] = ctx
            log.info("pairing %s (%s): sending PAIR_OFFER", mac, pend["name"])
        self.bus.publish(B.PAIRING_PROGRESS, mac=mac, step="offer")
        offer = build_plain(self.T["PAIR_OFFER"], {"pub": ctx.gw_pub, "nid": ctx.nid,
                                                   "ch": bridge.rf_channel, "t": int(time.time())})
        self._spawn(bridge.tx(src, offer))

    def _on_pair_confirm(self, ctx: PairCtx, fr: Any, rssi: int) -> None:
        try:
            body = open_frame(ctx.key, fr, DIR_NODE_TO_GW)
        except InvalidTag:
            log.warning("PAIR_CONFIRM from %s failed authentication", crypto.mac_str(ctx.mac))
            return
        mac = crypto.mac_str(ctx.mac)
        info = ctx.info
        fw = body.get("fw", info.get("fw"))
        hw = body.get("hw", info.get("hw"))
        rsv = json.dumps(body.get("rsv", info.get("rsv", [])))
        t = now_ms()
        existing = self.db.one("SELECT id FROM nodes WHERE mac=?", (mac,))
        if existing:
            node_id = existing["id"]
            self.db.x("UPDATE nodes SET status='active', name=?, zone=?, nid=?, key=?, gw_tx_epoch=1, "
                      "rx_epoch=?, rx_seq=?, bridge_id=?, fw=?, hw=?, rsv=?, paired_at=?, removed_at=NULL, "
                      "cfg_applied_ver=0 WHERE id=?",
                      (info["name"], info["zone"], ctx.nid, ctx.key, fr.epoch, fr.seq, ctx.bridge.id,
                       fw, hw, rsv, t, node_id))
        else:
            node_id = self.db.x(
                "INSERT INTO nodes(mac,nid,name,zone,status,fw,hw,rsv,key,gw_tx_epoch,rx_epoch,rx_seq,"
                "bridge_id,paired_at) VALUES (?,?,?,?, 'active',?,?,?,?,1,?,?,?,?)",
                (mac, ctx.nid, info["name"], info["zone"], fw, hw, rsv, ctx.key, fr.epoch, fr.seq,
                 ctx.bridge.id, t))
        chmodel.ensure_system_metrics(self.db, self.defs, node_id, mac)
        self.db.x("DELETE FROM pairing_pending WHERE mac=?", (mac,))
        self.pairing.pop(ctx.mac, None)
        s = NodeSession(node_id, ctx.mac, info["name"], ctx.key, 1, fr.epoch, fr.seq, ctx.bridge.id)
        s.touch(rssi)
        s.fw = fw
        self._add_session(s)
        self.registry.reload()
        self.store.add_event(t, "pair", node_id=node_id, data={"mac": mac, "name": info["name"]})
        log.info("node %s (%s) paired as id %d", mac, info["name"], node_id)
        self._set_status(s, "online")
        self.bus.publish(B.NODE_PAIRED, node_id=node_id, mac=mac, name=info["name"])
        self.bus.publish(B.PAIRING_PROGRESS, mac=mac, step="done", node_id=node_id)
        self._spawn(self.send(s, self.T["PAIR_DONE"], {}))

    # ================================================================== hello
    def _on_hello(self, s: NodeSession, body: dict) -> None:
        s.gw_tx_epoch += 1  # spec §6.3: new epoch on every HELLO
        s.gw_tx_seq = 0
        cv = int(body.get("cv", 0))
        s.fw = body.get("fw", s.fw)
        s.cfg_applied = cv
        node = self.db.one("SELECT * FROM nodes WHERE id=?", (s.node_id,))
        if node is None:
            return
        updates: dict[str, Any] = {"gw_tx_epoch": s.gw_tx_epoch, "fw": s.fw, "cfg_applied_ver": cv}
        if "rsv" in body:
            updates["rsv"] = json.dumps(body["rsv"])
        if "hw" in body:
            updates["hw"] = body["hw"]
        if cv == node["cfg_ver"]:
            updates["cfg_status"] = "synced"
            updates["cfg_error"] = None
        elif node["cfg_status"] == "synced":
            updates["cfg_status"] = "pending"
        sets = ", ".join(f"{k}=?" for k in updates)
        self.db.x(f"UPDATE nodes SET {sets} WHERE id=?", (*updates.values(), s.node_id))
        self._set_cfg_status(s, updates.get("cfg_status", node["cfg_status"]), updates.get("cfg_error"))
        self.store.add_event(now_ms(), "node_boot", node_id=s.node_id,
                             data={"rst": body.get("rst"), "fw": s.fw, "cv": cv, "up": body.get("up")})
        self.bus.publish(B.NODE_BOOT, node_id=s.node_id, rst=body.get("rst"), fw=s.fw)
        log.info("HELLO from %s fw=%s cv=%s (want %s)", s.name, s.fw, cv, node["cfg_ver"])

        async def reply() -> None:
            await self.send(s, self.T["HELLO_ACK"], {"t": int(time.time()), "cv": node["cfg_ver"]})
            if cv != node["cfg_ver"]:
                await asyncio.sleep(0.2)
                await self.sync_config(s.node_id)

        self._spawn(reply())

    # ================================================================== data
    def _on_data(self, s: NodeSession, fr: Any, body: dict) -> None:
        ep = fr.epoch
        lo = int(body.get("lo", 1))
        if ep != s.data_ep:
            if s.data_ep and s.last_bl > 0:
                base = s.received.max + 1
                self.store.add_gap(s.node_id, s.data_ep, base, base + s.last_bl - 1, "node_reboot")
            s.data_ep = ep
            s.received = IntervalSet()
            s.last_bl = 0
            s.last_dr = int(body.get("dr", 0))
            if lo > 1:  # older records were handled before (e.g. by a previous gateway run)
                s.received.add_range(1, lo - 1)
        now = now_ms()
        rows: list[tuple[int, int, float | None, int]] = []
        rids: list[int] = []
        mmap = self.registry.metric_map
        nid = s.node_id
        for rec in body.get("r", []):
            try:
                rid, age, kind, data = rec
            except (TypeError, ValueError):
                continue
            rids.append(rid)
            if not s.received.add(rid):
                s.dup_records += 1
                continue
            ts = now - int(age)
            q = 2 if age > 5000 else 0
            if kind == 0:
                for item in data:
                    ch, sub, val = item[0], item[1], item[2]
                    mid = mmap.get((nid, ch, sub))
                    if mid is not None:
                        rows.append((mid, ts, val, q))
                        self._update_state(mid, val, ts, None)
            elif kind == 1:
                for item in data:
                    ch, sub, val, src = item[0], item[1], item[2], item[3]
                    mid = mmap.get((nid, ch, sub))
                    source = self.defs.event_source_name(src)
                    ent = self.registry.by_channel.get((nid, ch))
                    prev = self.state.get(mid) if mid is not None else None
                    self.store.add_event(ts, "state_change", node_id=nid,
                                         entity_id=ent.entity_id if ent else None,
                                         old=prev.value if prev else None, new=val, source=source)
                    if mid is not None:
                        rows.append((mid, ts, val, q))
                        self._update_state(mid, val, ts, source)
        rssi_mid = mmap.get((nid, 0, RSSI_SUB))
        if rssi_mid is not None and s.rssi is not None:
            rows.append((rssi_mid, now, float(s.rssi), 0))
        self.store.add_samples(rows)  # queued => ACK (spec §11.3)
        if rids:
            s.acks_sent += 1
            self._spawn(self.send(s, self.T["DATA_ACK"],
                                  {"ep": ep, "a": compress_ranges(rids), "t": int(time.time())}))
        bl, dr = int(body.get("bl", 0)), int(body.get("dr", 0))
        ns = self.state.node(nid)
        ns.backlog, ns.dropped, ns.last_rx, ns.rssi = bl, dr, now, s.rssi
        if bl == 0:
            reason = "buffer_overflow" if dr > s.last_dr else "missing"
            for a, b in s.received.holes(1):
                self.store.add_gap(nid, ep, a, b, reason)
                s.received.add_range(a, b)
                log.warning("data gap node=%s ep=%d rid %d..%d (%s)", s.name, ep, a, b, reason)
        s.last_bl, s.last_dr = bl, dr
        if rows:
            self.bus.publish(B.TELEMETRY, node_id=nid, count=len(rows), backlog=bl)

    def _update_state(self, mid: int, val: Any, ts: int, source: str | None) -> None:
        prev = self.state.update(mid, val, ts)
        if prev is not None:
            info = self.registry.metric_info.get(mid, {})
            self.bus.publish(B.STATE_CHANGED, metric_id=mid, entity_id=info.get("entity_id"),
                             metric=info.get("name"), value=val, old=prev.value, ts_value=ts,
                             source=source)

    # ================================================================== commands
    def _next_cid(self) -> int:
        self._cid = self._cid % 65535 + 1
        return self._cid

    async def command(self, node_id: int, ops: list[list[Any]]) -> tuple[dict | None, int]:
        s = self.sessions.get(node_id)
        if s is None:
            return None, 0
        cid = self._next_cid()
        return await self.request(s, self.T["CMD"], {"cid": cid, "o": ops}, ("cmd", node_id, cid),
                                  timeout=0.3, tries=3)

    async def admin(self, node_id: int, what: str, body: dict | None = None) -> bool:
        s = self.sessions.get(node_id)
        if s is None:
            return False
        if what == "poll":
            await self.send(s, self.T["POLL"], {})
            return True
        ftype = {"identify": self.T["IDENTIFY"], "reboot": self.T["REBOOT"],
                 "unpair": self.T["UNPAIR"]}[what]
        resp, _ = await self.request(s, ftype, body or ({"s": 10} if what == "identify" else {}),
                                     ("ack", node_id), timeout=0.5, tries=3)
        return resp is not None

    # ================================================================== config sync
    def _set_cfg_status(self, s: NodeSession, status: str, error: str | None = None) -> None:
        ns = self.state.node(s.node_id)
        if ns.cfg_status != status or error:
            ns.cfg_status = status
            self.db.x("UPDATE nodes SET cfg_status=?, cfg_error=? WHERE id=?", (status, error, s.node_id))
            self.bus.publish(B.NODE_CONFIG, node_id=s.node_id, status=status, error=error)

    async def sync_config(self, node_id: int) -> bool:
        """Push the current config to the node. If a sync is already running, a re-sync is
        queued (the running one may carry an older version) and True is returned."""
        s = self.sessions.get(node_id)
        if s is None:
            return False
        if s.cfg_task_running:
            s.cfg_resync = True
            return True
        s.cfg_task_running = True
        try:
            ok = await self._sync_config_once(s, node_id)
            while s.cfg_resync:
                s.cfg_resync = False
                await asyncio.sleep(0.5)
                ok = await self._sync_config_once(s, node_id)
            return ok
        finally:
            s.cfg_task_running = False

    async def _sync_config_once(self, s: NodeSession, node_id: int) -> bool:
        node = self.db.one("SELECT * FROM nodes WHERE id=?", (node_id,))
        assert node is not None
        if s.cfg_applied == node["cfg_ver"]:
            # already running this version (e.g. a queued resync after duplicate HELLOs):
            # sending again would only make the node reboot once more
            self._set_cfg_status(s, "synced")
            return True
        blob = chmodel.build_blob(node["cfg_ver"], chmodel.node_settings(node),
                                  chmodel.node_channels(self.db, node_id))
        cv = node["cfg_ver"]
        self._set_cfg_status(s, "sending")
        T = self.T
        key = ("cfg", node_id)

        async def step(ftype: int, body: dict, expect_off: int | None) -> dict | None:
            resp, _ = await self.request(s, ftype, body, key, timeout=0.5, tries=4)
            if resp is None:
                return None
            if not resp.get("ok", False):
                return resp
            if expect_off is not None and resp.get("off") != expect_off:
                return {"ok": False, "err": self.defs.cfg_errors["SEQUENCE"], "ech": 0}
            return resp

        r = await step(T["CFG_BEGIN"], {"cv": cv, "sz": len(blob), "crc": zlib.crc32(blob)}, 0)
        off = 0
        while r and r.get("ok") and off < len(blob):
            part = blob[off:off + CHUNK]
            r = await step(T["CFG_CHUNK"], {"off": off, "d": part}, off + len(part))
            off += len(part)
        if r and r.get("ok"):
            r = await step(T["CFG_COMMIT"], {"cv": cv}, None)
        if r is None:
            self._set_cfg_status(s, "error", "timeout")
            return False
        if not r.get("ok"):
            err = f"{self.defs.cfg_error_name(r.get('err', 0))} (channel {r.get('ech', 0)})"
            self._set_cfg_status(s, "error", err)
            log.warning("config for %s rejected: %s", s.name, err)
            return False
        if s.cfg_applied != cv:
            self._set_cfg_status(s, "applying")  # node reboots, HELLO with cv => synced
        log.info("config v%d sent to %s (%d bytes)", cv, s.name, len(blob))
        return True

    # ================================================================== node admin
    def update_node(self, node_id: int, name: str | None, zone: str | None) -> None:
        if name:
            self.db.x("UPDATE nodes SET name=? WHERE id=?", (name.strip(), node_id))
            if node_id in self.sessions:
                self.sessions[node_id].name = name.strip()
        if zone:
            self.db.x("UPDATE nodes SET zone=? WHERE id=?", (zone.strip(), node_id))
        self.registry.reload()
        self.bus.publish(B.NODE_UPDATED, node_id=node_id)

    async def unpair(self, node_id: int) -> bool:
        acked = False
        if node_id in self.sessions:
            acked = await self.admin(node_id, "unpair")
        s = self.sessions.pop(node_id, None)
        if s:
            self.by_mac.pop(s.mac, None)
        self.db.x("UPDATE nodes SET status='removed', key=NULL, removed_at=? WHERE id=?", (now_ms(), node_id))
        self.store.add_event(now_ms(), "unpair", node_id=node_id, data={"acked": acked})
        self.registry.reload()
        self.state.nodes.pop(node_id, None)
        self.bus.publish(B.NODE_REMOVED, node_id=node_id, acked=acked)
        return acked

    async def set_rf_channel(self, bridge_id: int, ch: int) -> dict:
        b = next((x for x in self.bridges if x.id == bridge_id), None)
        if b is None or not 1 <= ch <= 13:
            raise ValueError("bridge hoặc kênh không hợp lệ")
        results = {}
        for s in list(self.sessions.values()):
            if s.bridge_id == bridge_id and s.status != "offline":
                resp, _ = await self.request(s, self.T["CH_SWITCH"], {"ch": ch, "at": 2000},
                                             ("ack", s.node_id), timeout=0.5, tries=3)
                results[s.name] = resp is not None
        await asyncio.sleep(2.0)
        await b.set_channel(ch)
        self.db.x("INSERT INTO bridges(id, rf_channel) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET "
                  "rf_channel=excluded.rf_channel", (bridge_id, ch))
        return results

    # ================================================================== liveness / persistence
    def _set_status(self, s: NodeSession, status: str) -> None:
        if s.status == status:
            return
        old, s.status = s.status, status
        ns = self.state.node(s.node_id)
        ns.status = status
        topic = {"online": B.NODE_ONLINE, "stale": B.NODE_STALE, "offline": B.NODE_OFFLINE}[status]
        self.bus.publish(topic, node_id=s.node_id, name=s.name, old=old)
        if status == "offline" or (status == "online" and old == "offline"):
            self.store.add_event(now_ms(), f"node_{status}", node_id=s.node_id)

    async def _liveness_loop(self) -> None:
        while True:
            await asyncio.sleep(0.5)
            now = time.monotonic()
            reps = {r["id"]: r["rep_s"] for r in self.db.q("SELECT id, rep_s FROM nodes WHERE status='active'")}
            for s in list(self.sessions.values()):
                rep = reps.get(s.node_id, 1)
                age = now - s.last_rx if s.last_rx else 1e9
                stale_t, off_t = max(3 * rep, 3), max(5 * rep, 5)
                if age < stale_t:
                    continue
                if age < off_t:
                    self._set_status(s, "stale")
                elif s.polls_sent < 2 and s.status != "offline":
                    s.polls_sent += 1
                    s.last_rx = now - off_t + 1.0  # retry POLL in ~1 s
                    self._spawn(self.send(s, self.T["POLL"], {}))
                else:
                    self._set_status(s, "offline")

    def _persist_counters(self) -> None:
        stats = []
        t = now_ms()
        for s in self.sessions.values():
            self.db.x("UPDATE nodes SET rx_epoch=?, rx_seq=?, gw_tx_epoch=?, bridge_id=? WHERE id=?",
                      (s.rx_epoch, s.rx_seq, s.gw_tx_epoch, s.bridge_id, s.node_id))
            stats.append((t, s.node_id, s.rssi, s.frames, s.acks_sent, s.dup_records, s.auth_fail,
                          s.last_bl))
            s.frames = s.acks_sent = s.dup_records = 0
        self.store.add_link_stats(stats)

    async def _persist_loop(self) -> None:
        while True:
            await asyncio.sleep(60)
            try:
                self._persist_counters()
                exp = [m for m, c in self.pairing.items() if time.monotonic() - c.created > 900]
                for m in exp:
                    self.pairing.pop(m, None)
            except Exception:  # noqa: BLE001
                log.exception("persist loop")
