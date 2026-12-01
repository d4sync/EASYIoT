"""End-to-end tests: gateway + fake bridge + virtual nodes (spec §14.1)."""

import asyncio
import time

from easyiot.channels import model as chmodel
from easyiot.config import Config
from easyiot.gateway import SIM_DEMO_CONFIG, Gateway
from easyiot.radio.crypto import mac_str
from easyiot.sim.node import VirtualNode

MAC = bytes([0x02, 0x51, 0x4D, 0x00, 0x01, 0x01])


async def wait_until(cond, timeout=10.0, step=0.05):
    t0 = time.monotonic()
    while time.monotonic() - t0 < timeout:
        if cond():
            return True
        await asyncio.sleep(step)
    return False


def make_gateway(tmp_path, loss=0.0) -> Gateway:
    cfg = Config(data_dir=str(tmp_path))
    cfg.sim.enabled = True
    cfg.sim.nodes = 0
    cfg.sim.loss = loss
    cfg.flush_interval_s = 0.2
    return Gateway(cfg)


async def pair_and_configure(gw: Gateway, node: VirtualNode) -> int:
    gw.nodes.add_pending(mac_str(node.mac), "Phòng test", "Phòng test")
    await node.power_on()
    assert await wait_until(lambda: node.mac in gw.nodes.by_mac, 10), "pairing failed"
    nid = gw.nodes.by_mac[node.mac].node_id
    assert await wait_until(lambda: node.state == "ONLINE", 10)
    chmodel.save_node_config(gw.db, gw.defs, nid, SIM_DEMO_CONFIG)
    gw.registry.reload()
    assert await gw.nodes.sync_config(nid)
    assert await wait_until(lambda: gw.state.node(nid).cfg_status == "synced", 10), "config not applied"
    assert node.cfg_ver == gw.db.one("SELECT cfg_ver FROM nodes WHERE id=?", (nid,))["cfg_ver"]
    return nid


def test_pairing_config_command_and_data(tmp_path):
    async def run():
        gw = make_gateway(tmp_path)
        await gw.start()
        node = VirtualNode(gw.air, MAC, gw.defs, rep_override=0.2)
        try:
            nid = await pair_and_configure(gw, node)
            assert "phong_test.den" in gw.registry.by_id
            # command round-trip, state from CMD_RESULT only
            out = await gw.control.execute("phong_test.den", "turn_on", source="ui")
            assert out.ok, out.error
            assert node.channels[1].value == 1
            mid = gw.registry.by_id["phong_test.den"].metrics["state"]
            assert gw.state.get(mid).value == 1
            # invalid action rejected before reaching the node
            bad = await gw.control.execute("phong_test.khi_hau", "turn_on")
            assert not bad.ok
            # confirm_required for the pump
            p = await gw.control.execute("phong_test.may_bom", "turn_on", confirmed=False)
            assert p.needs_confirmation
            # manual switch -> event record -> state + event row
            node.press_switch(2)
            assert await wait_until(lambda: gw.state.get(mid).value == 0, 5)
            gw.store.flush_sync()
            ev = gw.store.query("SELECT * FROM events WHERE kind='state_change' AND source='manual'")
            assert ev, "manual event not stored"
            # samples are being stored
            temp = gw.registry.by_id["phong_test.khi_hau"].metrics["temperature"]
            assert await wait_until(lambda: gw.store.query(
                "SELECT COUNT(*) n FROM samples WHERE metric_id=?", (temp,))[0]["n"] >= 5, 10)
            # bad config is rejected by validation, never sent
            try:
                chmodel.save_node_config(gw.db, gw.defs, nid, {"channels": [
                    {"ch_id": 1, "type": "digital_out", "pins": [26], "entity": {"name": "x"}}]})
                raise AssertionError("should fail")
            except chmodel.ConfigError:
                pass
        finally:
            await node.power_off()
            await gw.stop()

    asyncio.run(run())


def test_no_data_loss_with_packet_loss_and_bridge_outage(tmp_path):
    async def run():
        gw = make_gateway(tmp_path)
        await gw.start()
        node = VirtualNode(gw.air, MAC, gw.defs, rep_override=0.1)
        try:
            nid = await pair_and_configure(gw, node)
            temp = gw.registry.by_id["phong_test.khi_hau"].metrics["temperature"]
            start_ep = node.tx_ep
            # 1) heavy random loss
            gw.air.loss = 0.25
            await asyncio.sleep(4)
            gw.air.loss = 0.0
            # 2) bridge unplugged for 7 s (node goes OFFLINE and buffers)
            gw.bridges[0].set_online(False)
            await asyncio.sleep(7)
            assert node.state in ("OFFLINE", "SEARCHING"), node.state
            gw.bridges[0].set_online(True)
            # backlog must drain completely
            assert await wait_until(lambda: node.state == "ONLINE" and
                                    not any(not r.acked for r in node.buf), 30), "backlog not drained"
            await asyncio.sleep(0.5)
            gw.store.flush_sync()
            # every sample record of this epoch must be stored exactly once
            n_records = sum(1 for (ep, _rid) in node.created_rids if ep == start_ep)
            s = gw.nodes.sessions[nid]
            assert s.received.holes(1) == []
            assert s.received.max >= n_records - 1
            rows = gw.store.query("SELECT COUNT(*) n FROM samples WHERE metric_id=?", (temp,))[0]["n"]
            gaps = gw.store.query("SELECT * FROM data_gaps")
            assert not gaps, f"unexpected gaps {gaps}"
            assert rows > 50
        finally:
            await node.power_off()
            await gw.stop()

    asyncio.run(run())


def test_replay_is_rejected(tmp_path):
    async def run():
        gw = make_gateway(tmp_path)
        await gw.start()
        node = VirtualNode(gw.air, MAC, gw.defs, rep_override=0.2)
        captured = []
        orig = gw.air.send

        def spy(src, ch, dst, data):
            if dst == node.mac:
                captured.append(data)
            return orig(src, ch, dst, data)

        gw.air.send = spy
        try:
            await pair_and_configure(gw, node)
            out = await gw.control.execute("phong_test.den", "turn_on")
            assert out.ok
            cmd_frames = [d for d in captured if d[1] == gw.defs.air_types["CMD"]]
            await gw.control.execute("phong_test.den", "turn_off")
            assert node.channels[1].value == 0
            # replay the old "turn_on" frame: the node must ignore it
            for f in cmd_frames:
                node.air_receive(gw.bridges[0].mac, -50, f)
            await asyncio.sleep(0.5)
            assert node.channels[1].value == 0
            # after a node reboot old frames are still rejected (epoch rule)
            await node.reboot()
            assert await wait_until(lambda: node.state == "ONLINE", 10)
            for f in cmd_frames:
                node.air_receive(gw.bridges[0].mac, -50, f)
            await asyncio.sleep(0.5)
            assert node.channels[1].value == 0
        finally:
            await node.power_off()
            await gw.stop()

    asyncio.run(run())


def test_gateway_restart_keeps_pairing(tmp_path):
    async def run():
        gw = make_gateway(tmp_path)
        await gw.start()
        node = VirtualNode(gw.air, MAC, gw.defs, rep_override=0.2)
        await pair_and_configure(gw, node)
        nvs = dict(node.nvs)
        await node.power_off()
        await gw.stop()
        # new gateway process, same data dir
        gw2 = make_gateway(tmp_path)
        await gw2.start()
        node2 = VirtualNode(gw2.air, MAC, gw2.defs, rep_override=0.2)
        node2.nvs = nvs
        try:
            await node2.power_on()
            assert await wait_until(lambda: node2.state == "ONLINE", 10)
            out = await gw2.control.execute("phong_test.den", "toggle")
            assert out.ok, out.error
        finally:
            await node2.power_off()
            await gw2.stop()

    asyncio.run(run())
