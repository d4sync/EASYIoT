"""Violet assistant against a scripted fake Gemini (httpx.MockTransport) + simulator."""

import asyncio
import base64
import json

import httpx

from easyiot.assistant.violet import local_reply, pcm16_to_wav

from .test_system import MAC, make_gateway, pair_and_configure

WAV = pcm16_to_wav(b"\x00\x00" * 240)
MAIN, FALLBACK = "gemini-3.5-flash-lite", "gemini-3.8-flash"


class FakeGemini:
    """Replies from a script; records every request body."""

    def __init__(self, script):
        self.script = list(script)
        self.requests = []

    def handler(self, request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        self.requests.append(body)
        assert request.headers["x-goog-api-key"] == "TESTKEY"
        assert request.url.path.endswith("/v1beta/interactions")
        if body["model"].endswith("-tts"):
            return httpx.Response(200, json={"id": "tts", "status": "completed", "steps": [
                {"type": "model_output", "content": [
                    {"type": "audio", "mime_type": "audio/wav", "data": base64.b64encode(WAV).decode()}]}]})
        nxt = self.script.pop(0)
        if nxt == "DROP":  # server closes the connection without a response
            raise httpx.RemoteProtocolError("Server disconnected without sending a response.", request=request)
        if isinstance(nxt, int):
            msg = ("The Gemini API free tier is not available for this project." if nxt == 403
                   else f"status {nxt}")
            return httpx.Response(nxt, json={"error": {"message": msg}})
        return httpx.Response(200, json=nxt)

    def chat(self):
        return [r for r in self.requests if not r["model"].endswith("-tts")]


def fcall(cid, name, args, iid="i1"):
    return {"id": iid, "status": "requires_action",
            "steps": [{"type": "function_call", "id": cid, "name": name, "arguments": args}]}


def text(t, iid="i2"):
    return {"id": iid, "status": "completed",
            "steps": [{"type": "model_output", "content": [{"type": "text", "text": t}]}]}


async def setup(tmp_path, script):
    from easyiot.sim.node import VirtualNode

    gw = make_gateway(tmp_path)
    await gw.start()
    node = VirtualNode(gw.air, MAC, gw.defs, rep_override=0.2)
    await pair_and_configure(gw, node)
    fake = FakeGemini(script)
    gw.violet.reconfigure({"api_key": "TESTKEY"})
    gw.violet.transport = httpx.MockTransport(fake.handler)
    return gw, node, fake


def test_control_fast_path_and_conversation(tmp_path):
    async def run():
        gw, node, fake = await setup(tmp_path, [
            fcall("c1", "control_device", {"entity_id": "phong_test.den", "action": "turn_on"}),
            text("Đã bật đèn phòng test."),   # consumed by the background follow-up
            text("Đèn đang bật nhé.", iid="i3"),
        ])
        try:
            out = await gw.violet.turn(None, audio=b"RIFFfake", mime="audio/wav")
            assert out["ok"], out
            # fast path: reply generated locally right after the node confirmed
            assert out["reply"] == "Đã bật Đèn." and node.channels[1].value == 1
            assert out["actions"][0]["ok"] and "audio" not in out  # voice is fetched separately
            first = fake.chat()[0]
            assert first["model"] == MAIN
            assert first["input"][0] == {"type": "audio", "data": base64.b64encode(b"RIFFfake").decode(),
                                         "mime_type": "audio/wav"}
            assert {t["name"] for t in first["tools"]} == {"control_device", "get_state"}
            assert "phong_test.den" in first["system_instruction"]
            # the next turn waits for the background follow-up and continues the chain
            out2 = await gw.violet.turn(out["session"], text="đèn còn bật không?")
            follow, second = fake.chat()[1], fake.chat()[2]
            assert follow["previous_interaction_id"] == "i1" and follow["input"][0]["call_id"] == "c1"
            assert second["previous_interaction_id"] == "i2"
            assert out2["reply"] == "Đèn đang bật nhé."
            # TTS is a separate call
            audio = await gw.violet.speak(out2["reply"])
            assert base64.b64decode(audio)[:4] == b"RIFF"
            gw.store.flush_sync()
            assert {r["source"] for r in gw.store.query("SELECT source FROM commands")} == {"voice"}
        finally:
            await node.power_off()
            await gw.stop()

    asyncio.run(run())


def test_state_question_uses_model_answer(tmp_path):
    async def run():
        gw, node, fake = await setup(tmp_path, [
            fcall("c1", "get_state", {"entity_id": "phong_test.khi_hau"}),
            text("Phòng test đang 27 độ."),
        ])
        try:
            out = await gw.violet.turn(None, text="phòng test bao nhiêu độ?")
            assert out["ok"] and out["reply"] == "Phòng test đang 27 độ."  # no fast path for reads
            assert len(fake.chat()) == 2
        finally:
            await node.power_off()
            await gw.stop()

    asyncio.run(run())


def test_pump_needs_confirmation(tmp_path):
    async def run():
        gw, node, fake = await setup(tmp_path, [
            # model tries to skip the question: confirmed=true must NOT be honoured yet
            fcall("c1", "control_device", {"entity_id": "phong_test.may_bom", "action": "turn_on", "confirmed": True}),
            text("Bạn có chắc muốn bật máy bơm không?"),
        ])
        try:
            out = await gw.violet.turn(None, text="bật máy bơm")
            assert out["ok"] and node.channels[6].value == 0
            assert out["reply"] == "Bạn có chắc muốn bật máy bơm không?"
            assert len(out["pending"]) == 1 and out["pending"][0]["name"] == "Máy bơm"
            r = json.loads(fake.chat()[1]["input"][0]["result"][0]["text"])
            assert r["status"] == "needs_confirmation"
            c = await gw.violet.confirm(out["session"], out["pending"][0]["id"], True)
            assert c["ok"] and node.channels[6].value == 1 and c["reply"] == "Đã bật Máy bơm."
            again = await gw.violet.confirm(out["session"], out["pending"][0]["id"], True)
            assert not again["ok"]
        finally:
            await node.power_off()
            await gw.stop()

    asyncio.run(run())


def test_voice_confirmation_after_question(tmp_path):
    async def run():
        gw, node, fake = await setup(tmp_path, [
            fcall("c1", "control_device", {"entity_id": "phong_test.may_bom", "action": "on_for", "seconds": 60}),
            text("Bạn có chắc không?"),
            fcall("c2", "control_device", {"entity_id": "phong_test.may_bom", "action": "on_for",
                                           "seconds": 60, "confirmed": True}, iid="i3"),
            text("Đã bật máy bơm 1 phút.", iid="i4"),
        ])
        try:
            out = await gw.violet.turn(None, text="tưới cây 1 phút")
            assert node.channels[6].value == 0
            out = await gw.violet.turn(out["session"], text="có")
            assert out["ok"] and node.channels[6].value == 1
            assert out["reply"] == "Đã bật hẹn giờ Máy bơm."
        finally:
            await node.power_off()
            await gw.stop()

    asyncio.run(run())


def test_overloaded_model_is_skipped(tmp_path):
    async def run():
        gw, node, fake = await setup(tmp_path, [
            503,                                   # main model overloaded -> fallback immediately
            fcall("c1", "control_device", {"entity_id": "phong_test.den", "action": "turn_on"}),
            text("ok"),                            # background follow-up (fallback model)
            text("Chào bạn!", iid="i9"),           # next turn goes straight to the fallback
        ])
        try:
            out = await gw.violet.turn(None, text="bật đèn")
            assert out["ok"] and node.channels[1].value == 1 and out["model"] == FALLBACK
            out = await gw.violet.turn(out["session"], text="chào")
            assert out["reply"] == "Chào bạn!"
            assert [r["model"] for r in fake.chat()] == [MAIN, FALLBACK, FALLBACK, FALLBACK]
        finally:
            await node.power_off()
            await gw.stop()

    asyncio.run(run())


def test_dropped_connection_is_retried(tmp_path):
    async def run():
        gw, node, fake = await setup(tmp_path, [
            "DROP",
            fcall("c1", "control_device", {"entity_id": "phong_test.den", "action": "turn_on"}),
            text("ok"),
        ])
        try:
            out = await gw.violet.turn(None, text="bật đèn")
            assert out["ok"] and out["reply"] == "Đã bật Đèn." and node.channels[1].value == 1
            assert [r["model"] for r in fake.chat()[:2]] == [MAIN, MAIN]  # same model retried
        finally:
            await node.power_off()
            await gw.stop()

    asyncio.run(run())


def test_network_down_and_followup_failure(tmp_path):
    async def run():
        gw, node, fake = await setup(tmp_path, [
            fcall("c1", "control_device", {"entity_id": "phong_test.den", "action": "turn_on"}),
            "DROP", "DROP", "DROP", "DROP",        # background follow-up fails on both models
        ])
        try:
            out = await gw.violet.turn(None, text="bật đèn")
            assert out["ok"] and out["reply"] == "Đã bật Đèn." and node.channels[1].value == 1
            fake.script += ["DROP"] * 4
            out = await gw.violet.turn(out["session"], text="chào")
            assert not out["ok"] and "Mất kết nối tới Google" in out["error"]
            # the broken chain was dropped: the failed turn started a fresh conversation
            assert "previous_interaction_id" not in fake.chat()[-1]
        finally:
            await node.power_off()
            await gw.stop()

    asyncio.run(run())


def test_errors_are_friendly(tmp_path):
    async def run():
        gw, node, fake = await setup(tmp_path, [503, 503, 404, text("Xin chào!", iid="i9")])
        try:
            out = await gw.violet.turn(None, text="chào")
            assert not out["ok"] and "quá tải" in out["error"]
            # both models in cooldown -> still tried in order; expired chain (404) retried fresh
            s = gw.violet.session(out["session"])
            s.last_interaction = "gone"
            out = await gw.violet.turn(out["session"], text="chào")
            assert out["ok"] and out["reply"] == "Xin chào!"
            assert "previous_interaction_id" not in fake.chat()[3]
            fake.script.insert(0, 403)
            out = await gw.violet.turn(None, text="chào")
            assert not out["ok"] and "billing" in out["error"]
            gw.violet.cfg.api_key = ""
            n = len(fake.requests)
            out = await gw.violet.turn(None, text="chào")
            assert not out["ok"] and "API key" in out["error"] and len(fake.requests) == n
        finally:
            await node.power_off()
            await gw.stop()

    asyncio.run(run())


def test_local_reply_wording():
    assert local_reply([{"action": "turn_off", "name": "Đèn nhà ăn", "value": 0}]) == "Đã tắt Đèn nhà ăn."
    assert local_reply([{"action": "set_level", "name": "Quạt", "value": 40.0},
                        {"action": "toggle", "name": "Đèn", "value": 1}]) == "Đã chỉnh Quạt lên 40 phần trăm, bật Đèn."


def test_config_api_accepts_fallback_fields(tmp_path):
    from fastapi.testclient import TestClient

    from easyiot.api.app import create_app

    gw = make_gateway(tmp_path)  # not started: the config endpoint needs no running loop
    try:
        c = TestClient(create_app(gw), client=("127.0.0.1", 5000))
        r = c.put("/api/assistant/config", json={"api_key": "K-1234", "fallback_model": "m-fb",
                                                 "fallback_tts_model": "t-fb"})
        cfg = r.json()["config"]
        assert cfg["fallback_model"] == "m-fb" and cfg["fallback_tts_model"] == "t-fb"
        assert cfg["api_key"] == "***1234"
    finally:
        gw.store.close()
        gw.db.close()


def test_static_ui_is_revalidated(tmp_path):
    """A new deployment must show up at once: UI files carry Cache-Control: no-cache (304 if same)."""
    from fastapi.testclient import TestClient

    from easyiot.api.app import create_app

    gw = make_gateway(tmp_path)  # not started: static files need no running loop
    try:
        c = TestClient(create_app(gw), client=("127.0.0.1", 5000))
        r = c.get("/static/house3d.js")
        assert r.status_code == 200 and r.headers["cache-control"] == "no-cache"
        assert "spotlight(items)" in r.text  # the Violet 3D spotlight entry point app.js calls
        again = c.get("/static/house3d.js", headers={"If-None-Match": r.headers["etag"]})
        assert again.status_code == 304 and again.headers["cache-control"] == "no-cache"
        assert c.get("/").headers["cache-control"] == "no-cache"
    finally:
        gw.store.close()
        gw.db.close()
