"""MQTT uplink (ThingsBoard gateway API) against the simulator, with a fake MQTT client."""

import asyncio
import json

from easyiot.core import bus as B
from easyiot.uplink.mqtt import UplinkConfig, rpc_methods

from .test_system import MAC, make_gateway, pair_and_configure, wait_until


class FakeClient:
    def __init__(self) -> None:
        self.sent: list[tuple[str, dict]] = []

    def publish(self, topic, payload, qos=0):
        self.sent.append((topic, json.loads(payload)))

    def topics(self, t):
        return [p for (tp, p) in self.sent if tp == t]


def attach_fake(gw) -> FakeClient:
    fc = FakeClient()
    gw.uplink._client = fc
    gw.uplink.status.connected = True
    return fc


def test_uplink_devices_telemetry_and_rpc(tmp_path):
    async def run():
        from easyiot.sim.node import VirtualNode

        gw = make_gateway(tmp_path)
        await gw.start()
        node = VirtualNode(gw.air, MAC, gw.defs, rep_override=0.2)
        try:
            await pair_and_configure(gw, node)
            up = gw.uplink
            fc = attach_fake(gw)

            # child devices are connected under the node name, with zone attributes
            up.sync_devices()
            assert fc.topics("v1/gateway/connect") == [{"device": "Phòng test", "type": "EASYIoT node"}]
            attrs = fc.topics("v1/gateway/attributes")[0]["Phòng test"]
            assert attrs["zone"] == "Phòng test" and "den" in attrs["devices"]
            assert "setStateDEN" in attrs["devices"]["den"]["rpc"]

            # periodic telemetry uses "<entity key>_<metric>" keys, only new values
            await asyncio.sleep(0.6)
            up.send_periodic()
            tel = fc.topics("v1/gateway/telemetry")[-1]["Phòng test"][0]
            assert "khi_hau_temperature" in tel["values"] and "den_state" in tel["values"]
            n_before = len(fc.topics("v1/gateway/telemetry"))
            up.send_periodic()  # nothing new within the same instant -> maybe no device payload
            assert len(fc.topics("v1/gateway/telemetry")) <= n_before + 1

            # RPC setState goes through ControlService and returns the confirmed state
            reply = await up.handle_rpc(json.dumps({"device": "Phòng test",
                                                    "data": {"id": 7, "method": "setStateDEN", "params": True}}))
            assert reply == {"device": "Phòng test", "id": 7, "data": True}
            assert node.channels[1].value == 1
            r = await up.handle_rpc(json.dumps({"device": "Phòng test",
                                                "data": {"id": 8, "method": "getStateDEN", "params": None}}))
            assert r["data"] is True
            r = await up.handle_rpc(json.dumps({"device": "Phòng test",
                                                "data": {"id": 9, "method": "setLevelQUAT", "params": 40}}))
            assert r["data"] == 40 and node.channels[4].value == 40
            # pump needs confirmation in the UI, but a dashboard action is explicit -> allowed
            r = await up.handle_rpc(json.dumps({"device": "Phòng test",
                                                "data": {"id": 10, "method": "onForMAY_BOM", "params": 5}}))
            assert r["data"] is True and node.channels[6].value == 1
            # errors are reported, not raised
            r = await up.handle_rpc(json.dumps({"device": "Phòng test",
                                                "data": {"id": 11, "method": "setStateKHONG_CO", "params": True}}))
            assert "error" in r["data"]
            r = await up.handle_rpc(json.dumps({"device": "Phòng test",
                                                "data": {"id": 12, "method": "setLevelKHI_HAU", "params": 3}}))
            assert "error" in r["data"]
            # generic control method
            r = await up.handle_rpc(json.dumps({"device": "Phòng test", "data": {
                "id": 13, "method": "control", "params": {"entity": "den", "action": "turn_off"}}}))
            assert r["data"]["ok"] is True and node.channels[1].value == 0
            # commands are logged with source=mqtt
            gw.store.flush_sync()
            src = {r["source"] for r in gw.store.query("SELECT source FROM commands")}
            assert src == {"mqtt"}

            # a manual switch press is pushed immediately (state change)
            fc.sent.clear()
            node.press_switch(2)
            assert await wait_until(lambda: any(
                "den_state" in p["Phòng test"][0]["values"]
                for p in fc.topics("v1/gateway/telemetry") if "Phòng test" in p), 5)

            # renaming the node re-registers the device under the new name
            fc.sent.clear()
            gw.nodes.update_node(gw.nodes.by_mac[MAC].node_id, "Phòng mới", None)
            assert await wait_until(lambda: fc.topics("v1/gateway/connect"), 3)
            assert {"device": "Phòng test"} in fc.topics("v1/gateway/disconnect")
            assert fc.topics("v1/gateway/connect")[-1]["device"] == "Phòng mới"
        finally:
            await node.power_off()
            await gw.stop()

    asyncio.run(run())


def test_uplink_config_masks_token_and_keeps_it(tmp_path):
    async def run():
        gw = make_gateway(tmp_path)
        await gw.start()
        try:
            await gw.uplink.reconfigure({"enabled": False, "token": "SECRET-TOKEN-1234", "interval_s": 5})
            pub = gw.uplink.cfg.public()
            assert pub["token"] == "***1234" and pub["token_set"]
            await gw.uplink.reconfigure({"enabled": False, "token": "", "host": "example.org"})
            cfg = UplinkConfig.load(gw.db)
            assert cfg.token == "SECRET-TOKEN-1234" and cfg.host == "example.org"
            # enabled without a token -> clear error, no crash (and no network access)
            gw.db.set_setting("uplink_mqtt", {"enabled": True, "token": ""})
            gw.uplink.cfg = UplinkConfig.load(gw.db)
            gw.uplink._connect_client()
            assert gw.uplink.status.last_error == "chưa nhập access token"
        finally:
            gw.uplink._client = None
            await gw.stop()

    asyncio.run(run())


def test_rpc_method_names():
    class E:
        entity_id = "phong_khach.den_tran"
        actions = ["turn_on", "turn_off", "toggle", "on_for"]

    assert rpc_methods(E()) == ["getStateDEN_TRAN", "setStateDEN_TRAN", "onForDEN_TRAN", "getValueDEN_TRAN"]
    assert B.STATE_CHANGED == "state.changed"
