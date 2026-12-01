"""Virtual node: a Python implementation of the node side of the air protocol.

This mirrors firmware_node/ behaviour (state machine, pairing ECDH, epochs/replay,
PSRAM store-and-forward buffer, DATA/ACK, CMD, CFG, failsafe). It is used by the
simulator and by tests, and doubles as an executable reference for the firmware.
"""

from __future__ import annotations

import asyncio
import logging
import math
import random
import time
import zlib
from collections import deque
from dataclasses import dataclass, field
from typing import Any

from cryptography.exceptions import InvalidTag

from ..bridge.base import BROADCAST
from ..bridge.fake import FakeAir
from ..defs import Defs, load_defs
from ..radio import crypto
from ..radio.frame import (
    DIR_GW_TO_NODE,
    DIR_NODE_TO_GW,
    MAX_BODY,
    FrameError,
    build_plain,
    open_frame,
    pack_body,
    parse,
    seal,
    unpack_body,
)

log = logging.getLogger(__name__)

FW_VERSION = 0x000100  # 0.1.0


@dataclass
class Rec:
    rid: int
    created: float  # monotonic seconds
    kind: int
    data: list
    acked: bool = False
    inflight: bool = False
    sent: bool = False


@dataclass
class SimChannel:
    ch_id: int
    type_name: str
    pins: list[int]
    opts: dict[str, int]
    value: float = 0.0
    last_nonzero: float = 100.0
    on_since: float | None = None
    off_at: float | None = None
    input_level: int = 0
    raw: int = 2000
    phase: float = field(default_factory=lambda: random.random() * 6.28)


class VirtualNode:
    def __init__(self, air: FakeAir, mac: bytes, defs: Defs | None = None, *, rep_scan: float = 0.3,
                 search_after_s: float = 600.0, buffer_records: int = 20000,
                 manual_press_prob: float = 0.0, seed: int | None = None,
                 rep_override: float | None = None) -> None:
        self.rep_override = rep_override
        self.air = air
        self.mac = mac
        self.channel = 1
        self.defs = defs or load_defs()
        self.T = self.defs.air_types
        self.dwell = rep_scan
        self.search_after_s = search_after_s
        self.buffer_records = buffer_records
        self.manual_press_prob = manual_press_prob
        self.rng = random.Random(seed)
        self.nvs: dict[str, Any] = {}  # survives reboot / power loss
        self.powered = False
        self._tasks: list[asyncio.Task] = []
        self._rx: asyncio.Queue = asyncio.Queue()
        self.created_rids: list[tuple[int, int]] = []  # (epoch, rid) for tests
        air.register(self)

    # ================================================================== power
    async def power_on(self) -> None:
        if self.powered:
            return
        self.powered = True
        self._boot()
        self._tasks = [asyncio.create_task(self._main()), asyncio.create_task(self._io_loop())]

    async def power_off(self) -> None:
        self.powered = False
        for t in self._tasks:
            t.cancel()
        for t in self._tasks:
            try:
                await t
            except (asyncio.CancelledError, Exception):  # noqa: BLE001
                pass
        self._tasks = []

    async def reboot(self) -> None:
        await self.power_off()
        await self.power_on()

    def factory_reset(self) -> None:
        self.nvs.clear()

    def air_receive(self, src: bytes, rssi: int, data: bytes) -> None:
        if self.powered:
            self._rx.put_nowait((src, data))

    # ================================================================== boot
    def _boot(self) -> None:
        nv = self.nvs
        nv["tx_ep"] = nv.get("tx_ep", 0) + 1
        self.tx_ep, self.tx_seq = nv["tx_ep"], 0
        self.rx_ep, self.rx_seq = nv.get("rx_ep", 0), 0xFFFFFFFF  # require strictly newer epoch
        self.next_rid = 1
        self.buf: deque[Rec] = deque()
        self.dropped = 0
        self.inflight = False
        self.ack_miss = 0
        self.tx_fail = 0
        self.cid_cache: deque[tuple[int, dict]] = deque(maxlen=8)
        self.cfg_rx: bytearray | None = None
        self.cfg_meta: dict[str, int] = {}
        self.boot_t = time.monotonic()
        self.offline_since: float | None = None
        self.failsafe_done = False
        self.state = "CONNECTING" if nv.get("paired") else "UNPAIRED"
        self.channel = nv.get("rf_ch", 1)
        self.rep, self.se, self.df, self.fo = 1, 10, 20, 300
        self.channels: dict[int, SimChannel] = {}
        self.cfg_ver = 0
        self.records_since_sys = 0
        self._apply_cfg(nv.get("cfg"))
        if self.rep_override:
            self.rep = self.rep_override

    def _apply_cfg(self, blob: bytes | None) -> None:
        if not blob:
            return
        cfg = unpack_body(blob)
        self.cfg_ver = cfg.get("cv", 0)
        self.rep, self.se = cfg.get("rep", 1), cfg.get("se", 10)
        self.df, self.fo = cfg.get("df", 20), cfg.get("fo", 300)
        last = self.nvs.get("last_st", {})
        boot_events = []
        for c in cfg.get("ch", []):
            ct = self.defs.types[c["t"]]
            sc = SimChannel(c["i"], ct.name, c["p"], c["o"])
            if ct.name in ("digital_out", "pwm"):
                d = sc.opts.get("def", 0)
                if ct.name == "digital_out":
                    sc.value = float(last.get(sc.ch_id, 0)) if d == 2 else float(d)
                else:
                    sc.value = float(last.get(sc.ch_id, 0)) if d == 101 else float(d)
                if sc.value:
                    sc.on_since = time.monotonic()
                    boot_events.append([sc.ch_id, 0, sc.value, self.defs.event_sources["boot_restore"]])
            self.channels[sc.ch_id] = sc
        if boot_events:
            self._push(1, boot_events)

    # ================================================================== tx helpers
    async def _send_raw(self, dst: bytes, data: bytes) -> bool:
        ok = self.air.send(self.mac, self.channel, dst, data)
        if not ok:
            self.tx_fail += 1
        await asyncio.sleep(0)
        return ok

    async def _send(self, ftype: int, body: dict, ack_req: bool = False,
                    key: bytes | None = None, dst: bytes | None = None) -> bool:
        self.tx_seq += 1
        data = seal(key or self.nvs["key"], ftype, self.tx_ep, self.tx_seq, DIR_NODE_TO_GW, body, ack_req)
        return await self._send_raw(dst or self.nvs.get("gw_mac", BROADCAST), data)

    def _decrypt(self, data: bytes, key: bytes) -> tuple[Any, Any] | None:
        try:
            fr = parse(data)
        except FrameError:
            return None
        if not fr.encrypted:
            return fr, unpack_body(fr.payload)
        try:
            body = open_frame(key, fr, DIR_GW_TO_NODE)
        except InvalidTag:
            return None
        if not (fr.epoch > self.rx_ep or (fr.epoch == self.rx_ep and fr.seq > self.rx_seq)):
            return None  # replay
        if fr.epoch > self.rx_ep:
            self.nvs["rx_ep"] = fr.epoch
        self.rx_ep, self.rx_seq = fr.epoch, fr.seq
        return fr, body

    async def _recv(self, timeout: float) -> tuple[bytes, bytes] | None:
        try:
            return await asyncio.wait_for(self._rx.get(), timeout)
        except TimeoutError:
            return None

    # ================================================================== main state machine
    async def _main(self) -> None:
        while self.powered:
            if self.state == "UNPAIRED":
                await self._pairing()
            elif self.state in ("CONNECTING", "OFFLINE", "SEARCHING"):
                await self._connect()
            elif self.state == "ONLINE":
                await self._online()

    async def _pairing(self) -> None:
        priv, pub = crypto.gen_keypair()
        for ch in [1] + [c for c in range(1, 14) if c != 1]:
            if not self.powered or self.state != "UNPAIRED":
                return
            self.channel = ch
            ann = build_plain(self.T["ANNOUNCE"], {"fw": FW_VERSION, "hw": "sim-s3", "pub": pub,
                                                   "ch": ch, "rsv": []})
            await self._send_raw(BROADCAST, ann)
            deadline = time.monotonic() + self.dwell
            while time.monotonic() < deadline:
                got = await self._recv(deadline - time.monotonic())
                if not got:
                    break
                src, data = got
                try:
                    fr = parse(data)
                except FrameError:
                    continue
                if fr.encrypted or fr.type != self.T["PAIR_OFFER"]:
                    continue
                offer = unpack_body(fr.payload)
                key = crypto.derive_node_key(priv, bytes(offer["pub"]), self.mac, src)
                if await self._finish_pairing(src, key, offer):
                    return

    async def _finish_pairing(self, gw: bytes, key: bytes, offer: dict) -> bool:
        for _ in range(3):
            await self._send(self.T["PAIR_CONFIRM"], {"fw": FW_VERSION, "hw": "sim-s3", "rsv": []},
                             key=key, dst=gw)
            deadline = time.monotonic() + 1.0
            while time.monotonic() < deadline:
                got = await self._recv(deadline - time.monotonic())
                if not got:
                    break
                src, data = got
                r = self._decrypt(data, key)
                if r and r[0].encrypted and r[0].type == self.T["PAIR_DONE"]:
                    self.nvs.update(paired=True, gw_mac=src, rf_ch=offer.get("ch", self.channel),
                                    key=key, nid=offer.get("nid"))
                    self.state = "CONNECTING"
                    log.info("sim node %s paired", crypto.mac_str(self.mac))
                    return True
        self.rx_ep, self.rx_seq = self.nvs.get("rx_ep", 0), 0xFFFFFFFF
        return False

    async def _connect(self) -> None:
        backoff = 0.5
        while self.powered and self.state in ("CONNECTING", "OFFLINE", "SEARCHING"):
            if self.state == "OFFLINE" and self.offline_since and \
                    time.monotonic() - self.offline_since > self.search_after_s:
                self.state = "SEARCHING"
            chans = range(1, 14) if self.state == "SEARCHING" else [self.channel]
            for ch in chans:
                self.channel = ch
                dst = BROADCAST if self.state == "SEARCHING" else self.nvs["gw_mac"]
                await self._send(self.T["HELLO"], {"fw": FW_VERSION, "cv": self.cfg_ver, "rst": 1,
                                                   "up": int(time.monotonic() - self.boot_t),
                                                   "rsv": [], "hw": "sim-s3"}, dst=dst)
                deadline = time.monotonic() + (self.dwell if self.state == "SEARCHING" else 0.5)
                while time.monotonic() < deadline:
                    got = await self._recv(deadline - time.monotonic())
                    if not got:
                        break
                    src, data = got
                    r = self._decrypt(data, self.nvs["key"])
                    if not r or not r[0].encrypted:
                        continue
                    fr, body = r
                    if fr.type == self.T["HELLO_ACK"]:
                        self.nvs["gw_mac"], self.nvs["rf_ch"] = src, ch
                        self.state = "ONLINE"
                        self.ack_miss = 0
                        self.offline_since = None
                        self.failsafe_done = False
                        return
                    await self._handle(fr, body)
            await asyncio.sleep(backoff)
            backoff = min(backoff * 2, 30 if self.state != "SEARCHING" else 2)

    async def _online(self) -> None:
        last_backlog_send = 0.0
        while self.powered and self.state == "ONLINE":
            got = await self._recv(0.02)
            if got:
                src, data = got
                r = self._decrypt(data, self.nvs["key"])
                if r and r[0].encrypted:
                    await self._handle(*r)
                continue
            if self.inflight:
                continue
            fresh = any(not r.acked and not r.inflight and not r.sent for r in self.buf)
            backlog = any(not r.acked for r in self.buf)
            if fresh or (backlog and time.monotonic() - last_backlog_send >= 1.0 / max(1, self.df)):
                last_backlog_send = time.monotonic()
                await self._send_data()

    def _going_offline(self) -> None:
        self.state = "OFFLINE"
        self.offline_since = time.monotonic()

    # ================================================================== data path
    def _push(self, kind: int, data: list) -> None:
        if len(self.buf) >= self.buffer_records:
            # drop oldest record (spec §6.6.3)
            old = self.buf.popleft()
            if not old.acked:
                self.dropped += 1
        rec = Rec(self.next_rid, time.monotonic(), kind, data)
        self.created_rids.append((self.tx_ep, rec.rid))
        self.next_rid += 1
        self.buf.append(rec)
        while self.buf and self.buf[0].acked:
            self.buf.popleft()

    async def _send_data(self) -> None:
        unacked = [r for r in self.buf if not r.acked and not r.inflight]
        if not unacked:
            return
        chosen: list[Rec] = [unacked[-1]]  # newest first (live data has priority)
        for r in unacked[:-1]:
            trial = chosen + [r]
            if len(self._data_body(trial, 0)) > MAX_BODY - 8:
                break
            chosen = trial
        rest = sum(1 for r in self.buf if not r.acked) - len(chosen)
        body = unpack_body(self._data_body(chosen, rest))
        for r in chosen:
            r.inflight = True
            r.sent = True
        self.inflight = True
        await self._send(self.T["DATA"], body, ack_req=True)
        deadline = time.monotonic() + 0.15
        acked = False
        while time.monotonic() < deadline and self.powered:
            got = await self._recv(deadline - time.monotonic())
            if not got:
                break
            src, data = got
            rr = self._decrypt(data, self.nvs["key"])
            if not rr or not rr[0].encrypted:
                continue
            fr, b = rr
            if fr.type == self.T["DATA_ACK"]:
                self._on_data_ack(b)
                acked = True
                break
            await self._handle(fr, b)
        for r in chosen:
            r.inflight = False
        self.inflight = False
        if acked:
            self.ack_miss = 0
        else:
            self.ack_miss += 1
            if self.ack_miss >= 5:
                self._going_offline()

    def _data_body(self, recs: list[Rec], bl: int) -> bytes:
        now = time.monotonic()
        lo = next((r.rid for r in self.buf if not r.acked), self.next_rid)
        return pack_body({"cv": self.cfg_ver, "ep": self.tx_ep, "lo": lo, "bl": bl, "dr": self.dropped,
                          "r": [[r.rid, int((now - r.created) * 1000), r.kind, r.data] for r in recs]})

    def _on_data_ack(self, body: dict) -> None:
        if body.get("ep") != self.tx_ep:
            return
        acked = set()
        for start, n in body.get("a", []):
            acked.update(range(start, start + n))
        for r in self.buf:
            if r.rid in acked:
                r.acked = True
        while self.buf and self.buf[0].acked:
            self.buf.popleft()

    # ================================================================== io / sensors
    async def _io_loop(self) -> None:
        next_rec = time.monotonic()
        while self.powered:
            await asyncio.sleep(0.05)
            now = time.monotonic()
            self._timers(now)
            if self.state in ("OFFLINE", "SEARCHING") and self.fo and not self.failsafe_done and \
                    self.offline_since and now - self.offline_since > self.fo:
                self._failsafe()
            if now >= next_rec:
                next_rec += self.rep
                if self.nvs.get("paired"):
                    self._sample_record()

    def _sample_record(self) -> None:
        if self.manual_press_prob and self.rng.random() < self.manual_press_prob:
            self._manual_press()
        data: list[list[Any]] = []
        t = time.monotonic()
        for c in self.channels.values():
            if c.type_name in ("digital_out", "pwm"):
                data.append([c.ch_id, 0, c.value])
            elif c.type_name == "switch_in":
                data.append([c.ch_id, 0, c.input_level])
            elif c.type_name == "dht20":
                data.append([c.ch_id, 0, round(27 + 3 * math.sin(t / 300 + c.phase) + self.rng.gauss(0, 0.05), 2)])
                data.append([c.ch_id, 1, round(65 + 10 * math.sin(t / 500 + c.phase) + self.rng.gauss(0, 0.2), 1)])
            elif c.type_name == "soil_cap":
                c.raw = int(min(4095, max(0, c.raw + self.rng.randint(-5, 5))))
                dr, wt = c.opts.get("dr", 3000), c.opts.get("wt", 1300)
                pct = max(0.0, min(100.0, (dr - c.raw) * 100.0 / (dr - wt))) if dr != wt else 0.0
                data.append([c.ch_id, 0, round(pct, 1)])
                data.append([c.ch_id, 1, c.raw])
        self.records_since_sys += 1
        if self.records_since_sys >= self.se or not data:  # no channels: heartbeat every period
            self.records_since_sys = 0
            data += [[0, 0, int(t - self.boot_t)], [0, 1, 200000], [0, 2, -55], [0, 3, self.tx_fail],
                     [0, 4, len(self.buf)]]
        self._push(0, data)

    def _set_output(self, c: SimChannel, value: float, src: int | None) -> None:
        if value == c.value:
            return
        c.value = value
        if value:
            c.last_nonzero = value
            c.on_since = c.on_since or time.monotonic()
        else:
            c.on_since = None
            c.off_at = None
        st = self.nvs.setdefault("last_st", {})
        st[c.ch_id] = value
        if src is not None:
            self._push(1, [[c.ch_id, 0, value, src]])

    def _timers(self, now: float) -> None:
        for c in self.channels.values():
            if c.type_name not in ("digital_out", "pwm"):
                continue
            mx = c.opts.get("mx", 0)
            if c.value and mx and c.on_since and now - c.on_since >= mx:
                self._set_output(c, 0, self.defs.event_sources["max_on"])
            elif c.value and c.off_at and now >= c.off_at:
                self._set_output(c, 0, self.defs.event_sources["on_for_done"])

    def _failsafe(self) -> None:
        self.failsafe_done = True
        for c in self.channels.values():
            if c.type_name in ("digital_out", "pwm") and c.opts.get("oo") and c.value:
                self._set_output(c, 0, self.defs.event_sources["failsafe_offline"])

    def _manual_press(self) -> None:
        sw = [c for c in self.channels.values() if c.type_name == "switch_in"]
        if not sw:
            return
        s = self.rng.choice(sw)
        s.input_level ^= 1
        self._push(1, [[s.ch_id, 0, s.input_level, self.defs.event_sources["manual"]]])
        tg = self.channels.get(s.opts.get("tg", 0))
        if tg:
            nv = 0 if tg.value else (1 if tg.type_name == "digital_out" else tg.last_nonzero)
            self._set_output(tg, nv, self.defs.event_sources["manual"])

    def press_switch(self, ch_id: int) -> None:
        """Test helper: simulate a manual press on a switch_in channel."""
        s = self.channels[ch_id]
        s.input_level ^= 1
        self._push(1, [[s.ch_id, 0, s.input_level, self.defs.event_sources["manual"]]])
        tg = self.channels.get(s.opts.get("tg", 0))
        if tg:
            nv = 0 if tg.value else (1 if tg.type_name == "digital_out" else tg.last_nonzero)
            self._set_output(tg, nv, self.defs.event_sources["manual"])

    # ================================================================== command handling
    async def _handle(self, fr: Any, body: Any) -> None:
        T = self.T
        t = fr.type
        if t == T["CMD"]:
            cid = body.get("cid")
            cached = next((r for c, r in self.cid_cache if c == cid), None)
            if cached is None:
                cached = {"cid": cid, "r": [self._exec(op) for op in body.get("o", [])]}
                self.cid_cache.append((cid, cached))
            await self._send(T["CMD_RESULT"], cached)
        elif t == T["POLL"]:
            self._sample_record()
        elif t == T["DATA_ACK"]:
            self._on_data_ack(body)
        elif t == T["HELLO_ACK"]:
            pass
        elif t in (T["CFG_BEGIN"], T["CFG_CHUNK"], T["CFG_COMMIT"]):
            await self._cfg(t, body)
        elif t == T["IDENTIFY"]:
            await self._send(T["ACK"], {})
        elif t == T["REBOOT"]:
            await self._send(T["ACK"], {})
            asyncio.get_running_loop().call_later(0.2, lambda: asyncio.ensure_future(self.reboot()))
        elif t == T["UNPAIR"]:
            await self._send(T["ACK"], {})
            self.factory_reset()
            asyncio.get_running_loop().call_later(0.2, lambda: asyncio.ensure_future(self.reboot()))
        elif t == T["CH_SWITCH"]:
            await self._send(T["ACK"], {})
            ch = body.get("ch", self.channel)

            def switch() -> None:
                self.channel = ch
                self.nvs["rf_ch"] = ch

            asyncio.get_running_loop().call_later(body.get("at", 2000) / 1000, switch)

    def _exec(self, op: list) -> list:
        ops, rc = self.defs.ops, self.defs.result_codes
        ch, code, val = op[0], op[1], op[2] if len(op) > 2 else None
        c = self.channels.get(ch)
        if c is None:
            return [ch, rc["NO_CHANNEL"], None]
        if c.type_name in ("digital_out", "pwm"):
            if code == ops["SET"]:
                v = float(val)
                if c.type_name == "digital_out":
                    if v not in (0, 1):
                        return [ch, rc["OUT_OF_RANGE"], c.value]
                elif not 0 <= v <= 100:
                    return [ch, rc["OUT_OF_RANGE"], c.value]
                self._set_output(c, v, None)
                c.off_at = None
            elif code == ops["TOGGLE"]:
                self._set_output(c, 0 if c.value else (1 if c.type_name == "digital_out" else c.last_nonzero), None)
            elif code == ops["ON_FOR"]:
                self._set_output(c, 1 if c.type_name == "digital_out" else c.last_nonzero, None)
                c.off_at = time.monotonic() + float(val)
            else:
                return [ch, rc["BAD_OP"], c.value]
            return [ch, rc["OK"], c.value]
        if c.type_name == "ir_tx" and code == ops["IR_SEND"]:
            return [ch, rc["OK"], None]
        if code == ops["READ_NOW"]:
            return [ch, rc["OK"], c.value if c.type_name != "switch_in" else c.input_level]
        return [ch, rc["BAD_OP"], None]

    async def _cfg(self, t: int, body: dict) -> None:
        T, E = self.T, self.defs.cfg_errors
        if t == T["CFG_BEGIN"]:
            sz = body.get("sz", 0)
            if sz > self.defs.gpio["limits"]["config_bytes"]:
                await self._send(T["CFG_ACK"], {"cv": body.get("cv"), "off": 0, "ok": False,
                                                "err": E["TOO_LARGE"], "ech": 0})
                return
            self.cfg_rx = bytearray(sz)
            self.cfg_meta = {"cv": body["cv"], "sz": sz, "crc": body["crc"]}
            await self._send(T["CFG_ACK"], {"cv": body["cv"], "off": 0, "ok": True, "err": 0, "ech": 0})
        elif t == T["CFG_CHUNK"]:
            if self.cfg_rx is None:
                await self._send(T["CFG_ACK"], {"cv": 0, "off": 0, "ok": False, "err": E["SEQUENCE"], "ech": 0})
                return
            off, d = body["off"], bytes(body["d"])
            self.cfg_rx[off:off + len(d)] = d
            await self._send(T["CFG_ACK"], {"cv": self.cfg_meta["cv"], "off": off + len(d), "ok": True,
                                            "err": 0, "ech": 0})
        elif t == T["CFG_COMMIT"]:
            blob = bytes(self.cfg_rx or b"")
            ok = self.cfg_rx is not None and zlib.crc32(blob) == self.cfg_meta.get("crc")
            err, ech = (0, 0) if ok else (E["CRC"], 0)
            if ok:
                err, ech = self._validate_cfg(blob)
                ok = err == 0
            await self._send(T["CFG_ACK"], {"cv": self.cfg_meta.get("cv", 0), "off": len(blob), "ok": ok,
                                            "err": err, "ech": ech})
            if ok:
                self.nvs["cfg"] = blob
                # flush the buffer before rebooting so no data is lost (up to 3 s)
                async def later() -> None:
                    t0 = time.monotonic()
                    while any(not r.acked for r in self.buf) and time.monotonic() - t0 < 3:
                        await asyncio.sleep(0.05)
                    await self.reboot()
                asyncio.ensure_future(later())
            self.cfg_rx = None

    def _validate_cfg(self, blob: bytes) -> tuple[int, int]:
        E = self.defs.cfg_errors
        try:
            cfg = unpack_body(blob)
        except Exception:  # noqa: BLE001
            return E["DECODE"], 0
        allowed = set(self.defs.gpio["allowed"])
        used: set[int] = set()
        for c in cfg.get("ch", []):
            ct = self.defs.types.get(c.get("t"))
            if ct is None or ct.disabled:
                return E["BAD_TYPE"], c.get("i", 0)
            for p in c.get("p", []):
                if p not in allowed:
                    return E["PIN_FORBIDDEN"], c["i"]
                if p in used:
                    return E["PIN_DUP"], c["i"]
                used.add(p)
        return 0, 0
