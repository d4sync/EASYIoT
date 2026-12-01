"""ESP-NOW frame format + AES-128-GCM sealing (spec §6.2, §6.3).

Layout: ver u8 | type u8 | flags u8 | rsv u8 | epoch u32 | seq u32 | body | tag(16 if ENC)
Nonce:  epoch(4) | seq(4) | dir(1) | 000000
AAD:    the 12 header bytes
Must stay byte-identical with firmware_node/src/frame.cpp.
"""

from __future__ import annotations

import struct
from dataclasses import dataclass

import msgpack
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

PROTO_VER = 1
HDR = struct.Struct("<BBBBII")
HDR_LEN = HDR.size  # 12
TAG_LEN = 16
MAX_FRAME = 250
MAX_BODY = MAX_FRAME - HDR_LEN - TAG_LEN  # 222

FLAG_ENC = 0x01
FLAG_ACK_REQ = 0x02
DIR_GW_TO_NODE = 0x01
DIR_NODE_TO_GW = 0x02


class FrameError(Exception):
    pass


@dataclass
class Frame:
    ver: int
    type: int
    flags: int
    epoch: int
    seq: int
    payload: bytes  # plaintext body, or ciphertext||tag when ENC
    header: bytes

    @property
    def encrypted(self) -> bool:
        return bool(self.flags & FLAG_ENC)

    @property
    def ack_req(self) -> bool:
        return bool(self.flags & FLAG_ACK_REQ)


def parse(data: bytes) -> Frame:
    if len(data) < HDR_LEN:
        raise FrameError("short frame")
    ver, ftype, flags, _rsv, epoch, seq = HDR.unpack_from(data)
    if ver != PROTO_VER:
        raise FrameError(f"bad version {ver}")
    if flags & FLAG_ENC and len(data) < HDR_LEN + TAG_LEN:
        raise FrameError("short encrypted frame")
    return Frame(ver, ftype, flags, epoch, seq, bytes(data[HDR_LEN:]), bytes(data[:HDR_LEN]))


def nonce(epoch: int, seq: int, direction: int) -> bytes:
    return struct.pack("<IIB", epoch, seq, direction) + b"\x00\x00\x00"


def pack_body(obj: object) -> bytes:
    return msgpack.packb(obj, use_bin_type=True)


def unpack_body(data: bytes) -> object:
    return msgpack.unpackb(data, raw=False, strict_map_key=False)


def build_plain(ftype: int, body: object) -> bytes:
    payload = pack_body(body)
    if len(payload) > MAX_FRAME - HDR_LEN:
        raise FrameError("body too large")
    return HDR.pack(PROTO_VER, ftype, 0, 0, 0, 0) + payload


def seal(
    key: bytes,
    ftype: int,
    epoch: int,
    seq: int,
    direction: int,
    body: object,
    ack_req: bool = False,
) -> bytes:
    payload = pack_body(body)
    if len(payload) > MAX_BODY:
        raise FrameError(f"body too large ({len(payload)} > {MAX_BODY})")
    flags = FLAG_ENC | (FLAG_ACK_REQ if ack_req else 0)
    header = HDR.pack(PROTO_VER, ftype, flags, 0, epoch, seq)
    ct = AESGCM(key).encrypt(nonce(epoch, seq, direction), payload, header)
    return header + ct


def open_frame(key: bytes, frame: Frame, direction: int) -> object:
    """Decrypt + decode. Raises cryptography.exceptions.InvalidTag on auth failure."""
    pt = AESGCM(key).decrypt(nonce(frame.epoch, frame.seq, direction), frame.payload, frame.header)
    return unpack_body(pt)
