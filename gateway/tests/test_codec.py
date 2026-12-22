import os
import random

import pytest
from cryptography.exceptions import InvalidTag

from easyiot.bridge.cobs import cobs_decode, cobs_encode, crc16_ccitt, pack_frame, unpack_frame
from easyiot.radio import crypto
from easyiot.radio.frame import (
    DIR_GW_TO_NODE,
    DIR_NODE_TO_GW,
    FrameError,
    build_plain,
    open_frame,
    parse,
    seal,
    unpack_body,
)


def test_crc16_ccitt_false_check_value():
    assert crc16_ccitt(b"123456789") == 0x29B1


@pytest.mark.parametrize("data", [b"", b"\x00", b"\x00\x00", b"a\x00", b"\x11" * 254, b"\x11" * 255,
                                  b"\x11" * 253 + b"\x00", bytes(range(256)) * 2])
def test_cobs_edge_cases(data):
    enc = cobs_encode(data)
    assert 0 not in enc
    assert cobs_decode(enc) == data


def test_cobs_random_roundtrip():
    rng = random.Random(1)
    for _ in range(500):
        data = bytes(rng.choice([0, 0, 1, 255, rng.randrange(256)]) for _ in range(rng.randrange(0, 600)))
        assert cobs_decode(cobs_encode(data)) == data


def test_serial_frame_roundtrip_and_crc_check():
    wire = pack_frame(0x83, 7, b"\x01\x02\x00\x03")
    assert wire.endswith(b"\x00") and wire.count(0) == 1
    assert unpack_frame(wire[:-1]) == (0x83, 7, b"\x01\x02\x00\x03")
    bad = bytearray(cobs_decode(wire[:-1]))
    bad[2] ^= 0xFF
    with pytest.raises(ValueError):
        unpack_frame(cobs_encode(bytes(bad)))


def test_seal_open_and_tamper():
    key = os.urandom(16)
    data = seal(key, 33, 5, 9, DIR_NODE_TO_GW, {"r": [[1, 0, 0, [[1, 0, 1.5]]]]}, ack_req=True)
    assert len(data) <= 250
    fr = parse(data)
    assert fr.encrypted and fr.ack_req and fr.epoch == 5 and fr.seq == 9
    assert open_frame(key, fr, DIR_NODE_TO_GW) == {"r": [[1, 0, 0, [[1, 0, 1.5]]]]}
    with pytest.raises(InvalidTag):  # wrong direction => different nonce
        open_frame(key, fr, DIR_GW_TO_NODE)
    tampered = bytearray(data)
    tampered[4] ^= 1  # epoch is authenticated as AAD
    with pytest.raises(InvalidTag):
        open_frame(key, parse(bytes(tampered)), DIR_NODE_TO_GW)


def test_body_limit():
    with pytest.raises(FrameError):
        seal(os.urandom(16), 33, 1, 1, DIR_NODE_TO_GW, {"x": b"\x00" * 230})


def test_plain_frame():
    fr = parse(build_plain(1, {"pub": b"\x01" * 32}))
    assert not fr.encrypted and unpack_body(fr.payload)["pub"] == b"\x01" * 32


def test_ecdh_both_sides_agree():
    node_priv, node_pub = crypto.gen_keypair()
    gw_priv, gw_pub = crypto.gen_keypair()
    nm, bm = os.urandom(6), os.urandom(6)
    assert crypto.derive_node_key(node_priv, gw_pub, nm, bm) == crypto.derive_node_key(gw_priv, node_pub, nm, bm)


def test_parse_mac():
    assert crypto.parse_mac("aa-bb-cc-dd-ee-ff") == bytes.fromhex("aabbccddeeff")
    assert crypto.mac_str(crypto.parse_mac("AABBCCDDEEFF")) == "AA:BB:CC:DD:EE:FF"
    with pytest.raises(ValueError):
        crypto.parse_mac("12:34")
