"""Gateway: wires every component together (one asyncio process, spec §10)."""

from __future__ import annotations

import asyncio
import logging
from typing import Any

from .assistant.violet import Violet
from .bridge.base import BridgeLink
from .bridge.fake import FakeAir, FakeBridge
from .bridge.serial_link import SerialBridge
from .channels import model as chmodel
from .config import Config
from .core import bus as B
from .core.control import ControlService
from .core.entities import EntityRegistry
from .core.state import StateCache
from .defs import load_defs
from .nodes.manager import NodeManager
from .storage.db import ConfigDB
from .storage.jobs import Maintenance
from .storage.writer import TelemetryStore
from .uplink.mqtt import MqttUplink

log = logging.getLogger(__name__)

# Demo configuration applied to simulated nodes right after they pair.
SIM_DEMO_CONFIG = {
    "rep_s": 1,
    "channels": [
        {"ch_id": 1, "type": "digital_out", "pins": [16], "options": {},
         "entity": {"name": "Đèn", "kind": "light", "aliases": ["đèn chính"]}},
        {"ch_id": 2, "type": "switch_in", "pins": [17], "options": {"m": 0, "tg": 1},
         "entity": {"name": "Công tắc đèn", "kind": "switch"}},
        {"ch_id": 3, "type": "dht20", "pins": [8, 9], "options": {},
         "entity": {"name": "Khí hậu", "kind": "sensor_climate"}},
        {"ch_id": 4, "type": "pwm", "pins": [15], "options": {"f": 25000},
         "entity": {"name": "Quạt", "kind": "fan"}},
        {"ch_id": 5, "type": "soil_cap", "pins": [4], "options": {},
         "entity": {"name": "Ẩm đất", "kind": "sensor_soil"}},
        {"ch_id": 6, "type": "digital_out", "pins": [18], "options": {"mx": 1800, "oo": 1},
         "entity": {"name": "Máy bơm", "kind": "pump", "confirm_required": True}},
    ],
}


class Gateway:
    def __init__(self, cfg: Config) -> None:
        self.cfg = cfg
        self.defs = load_defs(cfg.protocol_dir)
        data = cfg.data_path
        data.mkdir(parents=True, exist_ok=True)
        self.db = ConfigDB(data / "config.db")
        self.store = TelemetryStore(data / "telemetry.db", cfg.flush_interval_s)
        self.bus = B.EventBus()
        self.state = StateCache()
        self.registry = EntityRegistry(self.db, self.defs)
        self.air: FakeAir | None = None
        self.sim_nodes: list[Any] = []
        self.bridges: list[BridgeLink] = self._make_bridges()
        self.nodes = NodeManager(cfg, self.defs, self.db, self.store, self.bus, self.state,
                                 self.registry, self.bridges)
        self.control = ControlService(self.defs, self.registry, self.nodes, self.store, self.state,
                                      self.bus)
        self.maint = Maintenance(data, self.db, self.store, cfg.hot_raw_hours, cfg.archive_quota_gb)
        self.uplink = MqttUplink(self.db, self.registry, self.state, self.control, self.bus)
        self.violet = Violet(self.db, self.registry, self.state, self.control, cfg.display_tz)
        self._tasks: list[asyncio.Task] = []

    def _make_bridges(self) -> list[BridgeLink]:
        overrides = {r["id"]: r for r in self.db.q("SELECT * FROM bridges")}
        out: list[BridgeLink] = []
        if self.cfg.sim.enabled:
            self.air = FakeAir(loss=self.cfg.sim.loss)
        for i, bc in enumerate(self.cfg.bridges, start=1):
            ch = overrides.get(i, {}).get("rf_channel") or bc.rf_channel
            if self.cfg.sim.enabled:
                assert self.air is not None
                out.append(FakeBridge(i, self.air, ch))
            else:
                out.append(SerialBridge(i, bc.port, ch))
        return out

    async def start(self) -> None:
        await self.nodes.start()
        await self.maint.start()
        await self.uplink.start()
        if self.cfg.sim.enabled:
            await self._start_sim()
        log.info("gateway started (%d bridge(s), %d node(s), sim=%s)", len(self.bridges),
                 len(self.nodes.sessions), self.cfg.sim.enabled)

    async def stop(self) -> None:
        for t in self._tasks:
            t.cancel()
        for n in self.sim_nodes:
            await n.power_off()
        await self.uplink.stop()
        await self.maint.stop()
        await self.nodes.stop()
        self.store.close()
        self.db.close()

    # ------------------------------------------------------------------ simulator
    async def _start_sim(self) -> None:
        from .radio.crypto import mac_str
        from .sim.node import VirtualNode

        assert self.air is not None
        sim_state = self.db.setting("sim_nvs", {})
        for i in range(1, self.cfg.sim.nodes + 1):
            mac = bytes([0x02, 0x51, 0x4D, 0x00, 0x00, i])
            n = VirtualNode(self.air, mac, self.defs, manual_press_prob=0.01, seed=i)
            saved = sim_state.get(mac_str(mac))
            if saved and self.db.one("SELECT 1 FROM nodes WHERE mac=? AND status='active'", (mac_str(mac),)):
                n.nvs = _nvs_from_json(saved)
            self.sim_nodes.append(n)
            if self.cfg.sim.autopair and not n.nvs.get("paired"):
                try:
                    self.nodes.add_pending(mac_str(mac), f"Phòng ảo {i}", f"Phòng ảo {i}")
                except ValueError:
                    pass
            await n.power_on()
        self._tasks.append(asyncio.create_task(self._sim_autoconfig()))
        self._tasks.append(asyncio.create_task(self._sim_persist()))

    async def _sim_autoconfig(self) -> None:
        from .radio.crypto import mac_str

        sub = self.bus.subscribe({B.NODE_PAIRED})
        own = {mac_str(n.mac) for n in self.sim_nodes}
        while True:
            evt = await sub.get()
            nid = evt["node_id"]
            if evt.get("mac") in own and not self.db.q("SELECT 1 FROM channels WHERE node_id=?", (nid,)):
                chmodel.save_node_config(self.db, self.defs, nid, SIM_DEMO_CONFIG)
                self.registry.reload()
                await asyncio.sleep(1.0)
                await self.nodes.sync_config(nid)

    async def _sim_persist(self) -> None:
        from .radio.crypto import mac_str
        while True:
            await asyncio.sleep(10)
            self.db.set_setting("sim_nvs", {mac_str(n.mac): _nvs_to_json(n.nvs) for n in self.sim_nodes})


def _nvs_to_json(nv: dict) -> dict:
    out = {}
    for k, v in nv.items():
        out[k] = {"__b": v.hex()} if isinstance(v, bytes) else v
    return out


def _nvs_from_json(d: dict) -> dict:
    out: dict[str, Any] = {}
    for k, v in d.items():
        if isinstance(v, dict) and "__b" in v:
            out[k] = bytes.fromhex(v["__b"])
        elif k == "last_st" and isinstance(v, dict):
            out[k] = {int(a): b for a, b in v.items()}
        else:
            out[k] = v
    return out
