"""MQTT uplink to CoreIOT (ThingsBoard) using the ThingsBoard **Gateway API** (spec §13.2).

One device created on CoreIOT with "Is gateway" ticked; its access token is the MQTT
username (no password). Every EASYIoT node appears as a child device named after the node.

Topics (ThingsBoard gateway API):
  v1/gateway/connect     {"device": "<node>", "type": "EASYIoT node"}
  v1/gateway/disconnect  {"device": "<node>"}
  v1/gateway/attributes  {"<node>": {"zone": ..., "mac": ..., "status": ..., ...}}
  v1/gateway/telemetry   {"<node>": [{"ts": <ms>, "values": {"den_tran_state": 1, ...}}]}
  v1/gateway/rpc         server -> gw: {"device": "<node>", "data": {"id": 1, "method": "...", "params": ...}}
                         gw -> server: {"device": "<node>", "id": 1, "data": <result>}
  v1/devices/me/telemetry  gateway's own stats

Telemetry key = "<entity key>_<metric>", entity key = part of entity_id after the zone
(e.g. entity "phong_khach.den_tran" -> keys "den_tran_state").

RPC methods (KEY = entity key, case-insensitive), compatible with the Single Switch widget:
  getState<KEY>            -> true/false (output on?)
  setState<KEY>  true|false -> new state (bool)
  getValue<KEY>            -> primary value (number)
  setLevel<KEY>  0..100     -> new level (PWM)
  onFor<KEY>     seconds    -> true
  press<KEY>     "button"   -> true (IR)
  control  {"entity": KEY, "action": "turn_on|turn_off|toggle|set_level|on_for|press|read", ...}
Every command goes through ControlService (source="mqtt"); the reply is sent only after the node
confirmed (CMD_RESULT), so the dashboard never shows a phantom state.

Policy (decided with the project owner): state changes are sent immediately, sensor values every
`interval_s` (default 5 s), realtime only (no backfill after an outage), plain TCP 1883.
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
from dataclasses import asdict, dataclass, field
from typing import Any

from ..core import bus as B
from ..core.control import ControlService
from ..core.entities import Entity, EntityRegistry
from ..core.state import StateCache
from ..storage.db import ConfigDB

log = logging.getLogger(__name__)

SETTINGS_KEY = "uplink_mqtt"
STATE_KINDS = {"state"}  # metric kinds pushed immediately on change


@dataclass
class UplinkConfig:
    enabled: bool = False
    host: str = "app.coreiot.io"
    port: int = 1883
    token: str = ""
    interval_s: int = 5
    client_id: str = "easyiot-gateway"

    @classmethod
    def load(cls, db: ConfigDB) -> UplinkConfig:
        raw = db.setting(SETTINGS_KEY, {}) or {}
        cfg = cls()
        for k, v in raw.items():
            if hasattr(cfg, k):
                setattr(cfg, k, v)
        return cfg

    def save(self, db: ConfigDB) -> None:
        db.set_setting(SETTINGS_KEY, asdict(self))

    def public(self) -> dict[str, Any]:
        d = asdict(self)
        d["token"] = ("***" + self.token[-4:]) if len(self.token) > 4 else ("***" if self.token else "")
        d["token_set"] = bool(self.token)
        return d


@dataclass
class UplinkStatus:
    connected: bool = False
    last_error: str | None = None
    connected_since: int | None = None
    published: int = 0
    rpc_received: int = 0
    last_publish: int | None = None
    devices: list[str] = field(default_factory=list)


def entity_key(ent: Entity) -> str:
    return ent.entity_id.split(".", 1)[-1]


class MqttUplink:
    def __init__(self, db: ConfigDB, registry: EntityRegistry, state: StateCache,
                 control: ControlService, bus: B.EventBus) -> None:
        self.db = db
        self.registry = registry
        self.state = state
        self.control = control
        self.bus = bus
        self.cfg = UplinkConfig.load(db)
        self.status = UplinkStatus()
        self._client: Any = None
        self._loop: asyncio.AbstractEventLoop | None = None
        self._tasks: list[asyncio.Task] = []
        self._last_sent_ts: dict[int, int] = {}  # metric_id -> ts already published
        self._connected_devices: dict[int, str] = {}  # node_id -> device name on server
        self._bg: set[asyncio.Task] = set()

    # ================================================================== lifecycle
    async def start(self) -> None:
        self._loop = asyncio.get_running_loop()
        self._tasks = [asyncio.create_task(self._events(), name="uplink-events"),
                       asyncio.create_task(self._periodic(), name="uplink-periodic")]
        self._connect_client()

    async def stop(self) -> None:
        for t in self._tasks:
            t.cancel()
        self._disconnect_client()

    async def reconfigure(self, new: dict[str, Any]) -> None:
        cfg = UplinkConfig.load(self.db)
        for k in ("enabled", "host", "port", "interval_s", "client_id"):
            if k in new and new[k] is not None:
                setattr(cfg, k, new[k])
        if new.get("token"):  # empty / missing token keeps the stored one
            cfg.token = new["token"].strip()
        cfg.host = cfg.host.strip()
        cfg.port = int(cfg.port)
        cfg.interval_s = max(1, int(cfg.interval_s))
        cfg.save(self.db)
        self.cfg = cfg
        self._disconnect_client()
        self._connect_client()

    # ================================================================== paho client
    def _connect_client(self) -> None:
        self.status = UplinkStatus()
        if not self.cfg.enabled:
            return
        if not self.cfg.token:
            self.status.last_error = "chưa nhập access token"
            return
        import paho.mqtt.client as mqtt

        c = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=self.cfg.client_id)
        c.username_pw_set(self.cfg.token)  # token = username, no password (ThingsBoard)
        c.reconnect_delay_set(min_delay=2, max_delay=60)
        c.on_connect = self._on_connect
        c.on_disconnect = self._on_disconnect
        c.on_message = self._on_message
        c.max_queued_messages_set(1000)
        self._client = c
        try:
            c.connect_async(self.cfg.host, self.cfg.port, keepalive=60)
            c.loop_start()
            log.info("uplink: connecting to %s:%d", self.cfg.host, self.cfg.port)
        except Exception as e:  # noqa: BLE001
            self.status.last_error = str(e)
            log.warning("uplink: connect failed: %s", e)

    def _disconnect_client(self) -> None:
        c, self._client = self._client, None
        if c is not None:
            try:
                for dev in self._connected_devices.values():
                    c.publish("v1/gateway/disconnect", json.dumps({"device": dev}))
                c.disconnect()
                c.loop_stop()
            except Exception:  # noqa: BLE001
                pass
        self._connected_devices.clear()
        self.status.connected = False

    # paho thread -> asyncio thread
    def _on_connect(self, client: Any, userdata: Any, flags: Any, reason_code: Any, props: Any) -> None:
        ok = not getattr(reason_code, "is_failure", reason_code != 0)
        assert self._loop is not None
        self._loop.call_soon_threadsafe(self._after_connect, ok, str(reason_code))

    def _on_disconnect(self, client: Any, userdata: Any, flags: Any, reason_code: Any, props: Any) -> None:
        assert self._loop is not None
        self._loop.call_soon_threadsafe(self._after_disconnect, str(reason_code))

    def _on_message(self, client: Any, userdata: Any, msg: Any) -> None:
        assert self._loop is not None
        self._loop.call_soon_threadsafe(self._spawn, self.handle_rpc(msg.payload))

    def _after_connect(self, ok: bool, reason: str) -> None:
        if not ok:
            self.status.connected = False
            self.status.last_error = f"server từ chối kết nối: {reason} (kiểm tra token, device phải là gateway)"
            log.warning("uplink: %s", self.status.last_error)
            return
        log.info("uplink: connected")
        self.status.connected = True
        self.status.last_error = None
        self.status.connected_since = int(time.time() * 1000)
        if self._client is not None:
            self._client.subscribe("v1/gateway/rpc", qos=1)
        self._connected_devices.clear()
        self.sync_devices()
        self._last_sent_ts.clear()  # resend current values
        self.send_periodic(force=True)

    def _after_disconnect(self, reason: str) -> None:
        if self.status.connected:
            log.warning("uplink: disconnected (%s)", reason)
        self.status.connected = False
        self.status.last_error = f"mất kết nối: {reason}"
        self._connected_devices.clear()

    def _spawn(self, coro: Any) -> None:
        t = asyncio.ensure_future(coro)
        self._bg.add(t)
        t.add_done_callback(self._bg.discard)

    def publish(self, topic: str, payload: Any, qos: int = 1) -> None:
        if self._client is None or not self.status.connected:
            return
        self._client.publish(topic, json.dumps(payload, ensure_ascii=False), qos=qos)
        self.status.published += 1
        self.status.last_publish = int(time.time() * 1000)

    # ================================================================== devices
    def device_names(self) -> dict[int, str]:
        """node_id -> unique device name on the server (node name, + MAC suffix on collision)."""
        nodes = self.db.q("SELECT id, name, mac FROM nodes WHERE status='active' ORDER BY id")
        names: dict[int, str] = {}
        used: set[str] = set()
        for n in nodes:
            name = n["name"].strip() or n["mac"]
            if name in used:
                name = f"{name} ({n['mac'][-5:]})"
            used.add(name)
            names[n["id"]] = name
        return names

    def node_attributes(self, node_id: int) -> dict[str, Any]:
        n = self.db.one("SELECT * FROM nodes WHERE id=?", (node_id,))
        if n is None:
            return {}
        ns = self.state.nodes.get(node_id)
        fw = n["fw"]
        ents = self.registry.for_node(node_id)
        return {
            "zone": n["zone"], "mac": n["mac"], "node_name": n["name"],
            "fw": f"{(fw >> 16) & 255}.{(fw >> 8) & 255}.{fw & 255}" if fw is not None else None,
            "status": ns.status if ns else "offline",
            "rssi": ns.rssi if ns else None,
            "devices": {entity_key(e): {"name": e.name, "kind": e.kind, "type": e.type_name,
                                        "keys": [f"{entity_key(e)}_{m}" for m in e.metrics],
                                        "rpc": rpc_methods(e)}
                        for e in ents},
        }

    def sync_devices(self) -> None:
        """Connect every active node as a child device; disconnect removed/renamed ones."""
        if not self.status.connected:
            return
        names = self.device_names()
        for nid, old in list(self._connected_devices.items()):
            if names.get(nid) != old:
                self.publish("v1/gateway/disconnect", {"device": old})
                del self._connected_devices[nid]
        for nid, name in names.items():
            if nid not in self._connected_devices:
                self.publish("v1/gateway/connect", {"device": name, "type": "EASYIoT node"})
                self._connected_devices[nid] = name
            self.publish("v1/gateway/attributes", {name: self.node_attributes(nid)})
        self.status.devices = sorted(names.values())

    # ================================================================== telemetry
    def _values_for_node(self, node_id: int, only_new: bool) -> tuple[dict[str, Any], int]:
        values: dict[str, Any] = {}
        ts_max = 0
        for e in self.registry.for_node(node_id):
            for m, mid in e.metrics.items():
                st = self.state.get(mid)
                if st is None or st.value is None:
                    continue
                if only_new and self._last_sent_ts.get(mid, -1) >= st.ts:
                    continue
                values[f"{entity_key(e)}_{m}"] = st.value
                self._last_sent_ts[mid] = st.ts
                ts_max = max(ts_max, st.ts)
        return values, ts_max

    def send_periodic(self, force: bool = False) -> None:
        if not self.status.connected:
            return
        names = self.device_names()
        payload: dict[str, list] = {}
        for nid, name in names.items():
            ns = self.state.nodes.get(nid)
            if ns is None or ns.status == "offline":
                continue  # realtime only: do not repeat stale values
            values, ts = self._values_for_node(nid, only_new=not force)
            if values:
                payload[name] = [{"ts": ts or int(time.time() * 1000), "values": values}]
        if payload:
            self.publish("v1/gateway/telemetry", payload)
        online = sum(1 for nid in names if (self.state.nodes.get(nid) or None) and
                     self.state.nodes[nid].status == "online")
        self.publish("v1/devices/me/telemetry", {"nodes_total": len(names), "nodes_online": online})

    def send_state_change(self, metric_id: int, value: Any, ts: int) -> None:
        info = self.registry.metric_info.get(metric_id)
        if not info or info.get("kind") not in STATE_KINDS or not info.get("entity_id"):
            return
        ent = self.registry.by_id.get(info["entity_id"])
        name = self.device_names().get(info["node_id"])
        if ent is None or name is None:
            return
        self._last_sent_ts[metric_id] = ts
        self.publish("v1/gateway/telemetry",
                     {name: [{"ts": ts, "values": {f"{entity_key(ent)}_{info['name']}": value}}]})

    async def _events(self) -> None:
        sub = self.bus.subscribe({B.STATE_CHANGED, B.NODE_ONLINE, B.NODE_OFFLINE, B.NODE_STALE,
                                  B.NODE_PAIRED, B.NODE_REMOVED, B.NODE_UPDATED, B.NODE_CONFIG,
                                  B.NODE_BOOT})
        while True:
            evt = await sub.get()
            try:
                if not self.status.connected:
                    continue
                if evt["topic"] == B.STATE_CHANGED:
                    self.send_state_change(evt["metric_id"], evt["value"], evt.get("ts_value") or evt["ts"])
                elif evt["topic"] in (B.NODE_PAIRED, B.NODE_REMOVED, B.NODE_UPDATED, B.NODE_CONFIG):
                    self.sync_devices()
                else:  # online / offline / stale / boot: refresh attributes
                    name = self.device_names().get(evt.get("node_id"))
                    if name:
                        self.publish("v1/gateway/attributes", {name: self.node_attributes(evt["node_id"])})
            except Exception:  # noqa: BLE001
                log.exception("uplink event handling failed")

    async def _periodic(self) -> None:
        while True:
            await asyncio.sleep(max(1, self.cfg.interval_s))
            try:
                self.send_periodic()
            except Exception:  # noqa: BLE001
                log.exception("uplink periodic send failed")

    # ================================================================== RPC
    def _find_entity(self, device: str, key: str) -> Entity | None:
        nid = next((i for i, n in self.device_names().items() if n == device), None)
        if nid is None:
            return None
        key = key.lower()
        return next((e for e in self.registry.for_node(nid) if entity_key(e).lower() == key), None)

    async def handle_rpc(self, raw: bytes | str) -> dict[str, Any] | None:
        """Handle one v1/gateway/rpc message; publishes and returns the reply."""
        self.status.rpc_received += 1
        try:
            msg = json.loads(raw)
            device = msg["device"]
            data = msg["data"]
            rid, method, params = data["id"], str(data.get("method", "")), data.get("params")
        except (ValueError, KeyError, TypeError):
            log.warning("uplink: invalid RPC payload %r", raw)
            return None
        result = await self._execute_rpc(device, method, params)
        reply = {"device": device, "id": rid, "data": result}
        self.publish("v1/gateway/rpc", reply)
        return reply

    async def _execute_rpc(self, device: str, method: str, params: Any) -> Any:
        def err(text: str) -> dict[str, Any]:
            return {"error": text}

        if method == "control":
            if not isinstance(params, dict):
                return err("params phải là object")
            ent = self._find_entity(device, str(params.get("entity", "")))
            if ent is None:
                return err("không tìm thấy thiết bị")
            action = str(params.get("action", ""))
            extra = {k: params[k] for k in ("level", "seconds", "button") if k in params}
            out = await self.control.execute(ent.entity_id, action, extra, source="mqtt", actor="coreiot")
            return {"ok": out.ok, "value": out.value, "error": out.error}

        for prefix in ("getState", "setState", "getValue", "setLevel", "onFor", "press"):
            if method.startswith(prefix) and len(method) > len(prefix):
                key = method[len(prefix):]
                break
        else:
            return err(f"method {method} không hỗ trợ")
        ent = self._find_entity(device, key)
        if ent is None:
            return err(f"không tìm thấy thiết bị {key} trên {device}")
        primary = ent.primary_metric
        cur = self.state.get(ent.metrics[primary]) if primary else None
        cur_val = cur.value if cur else None

        if prefix == "getState":
            return bool(cur_val) if cur_val is not None else False
        if prefix == "getValue":
            return cur_val
        if prefix == "setState":
            on = params if isinstance(params, bool) else str(params).lower() in ("1", "true", "on")
            out = await self.control.execute(ent.entity_id, "turn_on" if on else "turn_off", {},
                                             source="mqtt", actor="coreiot")
            if not out.ok:
                return err(out.error or "lỗi")
            return bool(out.value)
        if prefix == "setLevel":
            try:
                lvl = float(params)
            except (TypeError, ValueError):
                return err("params phải là số 0..100")
            out = await self.control.execute(ent.entity_id, "set_level", {"level": lvl},
                                             source="mqtt", actor="coreiot")
            return out.value if out.ok else err(out.error or "lỗi")
        if prefix == "onFor":
            try:
                sec = int(float(params))
            except (TypeError, ValueError):
                return err("params phải là số giây")
            out = await self.control.execute(ent.entity_id, "on_for", {"seconds": sec},
                                             source="mqtt", actor="coreiot")
            return True if out.ok else err(out.error or "lỗi")
        # press
        out = await self.control.execute(ent.entity_id, "press", {"button": str(params)},
                                         source="mqtt", actor="coreiot")
        return True if out.ok else err(out.error or "lỗi")


def rpc_methods(e: Entity) -> list[str]:
    k = entity_key(e).upper()
    acts = set(e.actions)
    out = []
    if {"turn_on", "turn_off"} <= acts:
        out += [f"getState{k}", f"setState{k}"]
    if "set_level" in acts:
        out.append(f"setLevel{k}")
    if "on_for" in acts:
        out.append(f"onFor{k}")
    if "press" in acts:
        out.append(f"press{k}")
    out.append(f"getValue{k}")
    return out
