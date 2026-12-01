"""Pairing key agreement: X25519 + HKDF-SHA256 (spec §6.3)."""

from __future__ import annotations

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey, X25519PublicKey
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

HKDF_INFO = b"easyiot-v1-node-key"


def gen_keypair() -> tuple[X25519PrivateKey, bytes]:
    priv = X25519PrivateKey.generate()
    pub = priv.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)
    return priv, pub


def derive_node_key(
    priv: X25519PrivateKey, peer_pub: bytes, node_mac: bytes, bridge_mac: bytes
) -> bytes:
    shared = priv.exchange(X25519PublicKey.from_public_bytes(peer_pub))
    return HKDF(
        algorithm=hashes.SHA256(), length=16, salt=node_mac + bridge_mac, info=HKDF_INFO
    ).derive(shared)


def mac_str(mac: bytes) -> str:
    return ":".join(f"{b:02X}" for b in mac)


def parse_mac(text: str) -> bytes:
    hexchars = "".join(c for c in text if c.lower() in "0123456789abcdef")
    if len(hexchars) != 12:
        raise ValueError(f"MAC không hợp lệ: {text!r}")
    return bytes.fromhex(hexchars)
