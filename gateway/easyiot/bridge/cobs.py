"""COBS framing + CRC-16/CCITT-FALSE used on the USB serial link (spec §5.2).

Must stay byte-identical with firmware_bridge/src/cobs.h.
"""

from __future__ import annotations


def crc16_ccitt(data: bytes, crc: int = 0xFFFF) -> int:
    for b in data:
        crc ^= b << 8
        for _ in range(8):
            crc = ((crc << 1) ^ 0x1021) & 0xFFFF if crc & 0x8000 else (crc << 1) & 0xFFFF
    return crc


def cobs_encode(data: bytes) -> bytes:
    out = bytearray()
    idx = 0
    n = len(data)
    while True:
        block = bytearray()
        while idx < n and data[idx] != 0 and len(block) < 254:
            block.append(data[idx])
            idx += 1
        if idx < n and data[idx] == 0:
            out.append(len(block) + 1)
            out += block
            idx += 1
            if idx == n:  # trailing zero -> need a final empty block
                out.append(1)
                break
        elif len(block) == 254:
            out.append(255)
            out += block
            if idx == n:
                break
        else:  # end of data
            out.append(len(block) + 1)
            out += block
            break
    return bytes(out)


def cobs_decode(data: bytes) -> bytes:
    out = bytearray()
    idx = 0
    n = len(data)
    while idx < n:
        code = data[idx]
        if code == 0:
            raise ValueError("zero byte inside COBS data")
        idx += 1
        end = idx + code - 1
        if end > n:
            raise ValueError("truncated COBS block")
        out += data[idx:end]
        idx = end
        if code < 255 and idx < n:
            out.append(0)
    return bytes(out)


def pack_frame(ftype: int, seq: int, body: bytes = b"") -> bytes:
    """Return the wire bytes: COBS(type|seq|body|crc16 LE) + 0x00."""
    raw = bytes([ftype & 0xFF, seq & 0xFF]) + body
    crc = crc16_ccitt(raw)
    raw += bytes([crc & 0xFF, crc >> 8])
    return cobs_encode(raw) + b"\x00"


def unpack_frame(encoded: bytes) -> tuple[int, int, bytes]:
    """Decode one COBS frame (without the 0x00 delimiter). Raises ValueError."""
    raw = cobs_decode(encoded)
    if len(raw) < 4:
        raise ValueError("frame too short")
    crc = raw[-2] | (raw[-1] << 8)
    if crc16_ccitt(raw[:-2]) != crc:
        raise ValueError("bad crc")
    return raw[0], raw[1], raw[2:-2]
