"""Shared 3D house layout API (spec §12.1, §12.3): stored in config.db, last write wins, every save
is announced on the bus (and so on the WebSocket) so other browsers can reload it."""

from fastapi.testclient import TestClient

from easyiot.api.app import create_app
from easyiot.core import bus as B

from .test_system import make_gateway

LAYOUT = {
    "land": {"w": 28, "d": 20},
    "rooms": {
        "28:84:85:83:b2:1c": {"x": -3.5, "z": 1.25, "w": 6, "d": 5, "f": 0},
        "10:20:BA:06:18:18": {"x": 3, "z": 1.25, "w": 5, "d": 4.5, "f": 1},
    },
}


def _client(tmp_path, host="127.0.0.1"):
    gw = make_gateway(tmp_path)  # not started: these endpoints need no running gateway loop
    return gw, TestClient(create_app(gw), client=(host, 5000))


def _close(gw):
    gw.store.close()
    gw.db.close()


def test_layout_roundtrip_and_event(tmp_path):
    gw, c = _client(tmp_path)
    try:
        assert c.get("/api/house/layout").json() == {"layout": None, "updated_at": None}
        sub = gw.bus.subscribe({B.HOUSE_LAYOUT})
        r = c.put("/api/house/layout", json={**LAYOUT, "client": "tab-1"})
        assert r.status_code == 200 and r.json()["ok"]
        got = c.get("/api/house/layout").json()
        assert got["updated_at"] == r.json()["updated_at"]
        rooms = got["layout"]["rooms"]
        assert set(rooms) == {"28:84:85:83:B2:1C", "10:20:BA:06:18:18"}  # MAC keys upper-cased
        assert rooms["10:20:BA:06:18:18"] == {"x": 3, "z": 1.25, "w": 5, "d": 4.5, "f": 1}
        assert "client" not in got["layout"]
        evt = sub.queue.get_nowait()
        assert evt["topic"] == B.HOUSE_LAYOUT and evt["client"] == "tab-1"
        assert evt["updated_at"] == got["updated_at"]

        # last write wins: a second save replaces the whole layout
        c.put("/api/house/layout", json={"land": {"w": 40, "d": 30}, "rooms": {}})
        assert c.get("/api/house/layout").json()["layout"] == {"land": {"w": 40, "d": 30}, "rooms": {}}
    finally:
        _close(gw)


def test_layout_survives_restart(tmp_path):
    gw, c = _client(tmp_path)
    try:
        c.put("/api/house/layout", json=LAYOUT)
    finally:
        _close(gw)
    gw, c = _client(tmp_path)  # same data dir: config.db keeps it
    try:
        assert len(c.get("/api/house/layout").json()["layout"]["rooms"]) == 2
    finally:
        _close(gw)


def test_layout_rejects_bad_input(tmp_path):
    gw, c = _client(tmp_path)
    try:
        bad = [
            {"land": {"w": 28, "d": 20}, "rooms": {"phong-khach": {"x": 0, "z": 0, "w": 5, "d": 4}}},
            {"land": {"w": 1, "d": 20}, "rooms": {}},
            {"land": {"w": 28, "d": 20}, "rooms": {"28:84:85:83:B2:1C": {"x": 0, "z": 0, "w": 0, "d": 4}}},
            {"rooms": {}},
        ]
        for body in bad:
            assert c.put("/api/house/layout", json=body).status_code == 422, body
        assert c.get("/api/house/layout").json()["layout"] is None  # nothing stored
    finally:
        _close(gw)


def test_layout_needs_login_from_the_network(tmp_path):
    gw, c = _client(tmp_path, host="192.168.1.50")
    try:
        assert c.get("/api/house/layout").status_code == 401
        assert c.put("/api/house/layout", json=LAYOUT).status_code == 401
    finally:
        _close(gw)
