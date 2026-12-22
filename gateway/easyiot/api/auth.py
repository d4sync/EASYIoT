"""Single-admin auth with signed session cookies (stdlib only: scrypt + HMAC)."""

from __future__ import annotations

import base64
import hashlib
import hmac
import os
import secrets
import time

from ..storage.db import ConfigDB

COOKIE = "easyiot_session"
SESSION_TTL = 30 * 24 * 3600


def hash_password(pw: str) -> str:
    salt = os.urandom(16)
    h = hashlib.scrypt(pw.encode(), salt=salt, n=2**14, r=8, p=1, dklen=32)
    return "scrypt$" + salt.hex() + "$" + h.hex()


def verify_password(pw: str, stored: str) -> bool:
    try:
        _, salt, h = stored.split("$")
    except ValueError:
        return False
    calc = hashlib.scrypt(pw.encode(), salt=bytes.fromhex(salt), n=2**14, r=8, p=1, dklen=32)
    return hmac.compare_digest(calc.hex(), h)


class Auth:
    def __init__(self, db: ConfigDB, trust_localhost: bool) -> None:
        self.db = db
        self.trust_localhost = trust_localhost
        secret = db.setting("session_secret")
        if not secret:
            secret = secrets.token_hex(32)
            db.set_setting("session_secret", secret)
        self.secret = bytes.fromhex(secret)

    def has_users(self) -> bool:
        return self.db.one("SELECT 1 FROM users") is not None

    def create_user(self, username: str, password: str) -> None:
        if len(password) < 6:
            raise ValueError("mật khẩu tối thiểu 6 ký tự")
        self.db.x("INSERT OR REPLACE INTO users(username, pw_hash) VALUES (?,?)",
                  (username, hash_password(password)))

    def login(self, username: str, password: str) -> str | None:
        row = self.db.one("SELECT pw_hash FROM users WHERE username=?", (username,))
        if row and verify_password(password, row["pw_hash"]):
            return self.make_token(username)
        return None

    def make_token(self, username: str) -> str:
        exp = int(time.time()) + SESSION_TTL
        msg = f"{username}|{exp}".encode()
        sig = hmac.new(self.secret, msg, hashlib.sha256).hexdigest()
        return base64.urlsafe_b64encode(msg).decode() + "." + sig

    def check_token(self, token: str | None) -> str | None:
        if not token or "." not in token:
            return None
        b64, sig = token.rsplit(".", 1)
        try:
            msg = base64.urlsafe_b64decode(b64.encode())
        except Exception:  # noqa: BLE001
            return None
        if not hmac.compare_digest(hmac.new(self.secret, msg, hashlib.sha256).hexdigest(), sig):
            return None
        username, exp = msg.decode().split("|")
        if int(exp) < time.time():
            return None
        return username

    def is_local(self, host: str | None) -> bool:
        return self.trust_localhost and host in ("127.0.0.1", "::1", "localhost")
