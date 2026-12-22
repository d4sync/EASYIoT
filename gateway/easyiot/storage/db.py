"""SQLite schemas + a tiny helper for config.db (spec §11.2).

config.db is small and only touched from the asyncio thread, through ``ConfigDB``.
telemetry.db is written exclusively by ``writer.TelemetryStore``'s thread.
"""

from __future__ import annotations

import json
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any

CONFIG_SCHEMA_VERSION = 1
TELEMETRY_SCHEMA_VERSION = 1

CONFIG_SCHEMA = """
CREATE TABLE IF NOT EXISTS schema_version(version INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS bridges(
  id INTEGER PRIMARY KEY, mac TEXT, port TEXT, rf_channel INTEGER NOT NULL DEFAULT 1,
  long_range INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS nodes(
  id INTEGER PRIMARY KEY,
  mac TEXT UNIQUE NOT NULL,
  nid INTEGER UNIQUE,
  name TEXT NOT NULL,
  zone TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',           -- active | removed
  fw INTEGER, hw TEXT, rsv TEXT NOT NULL DEFAULT '[]',
  cfg_ver INTEGER NOT NULL DEFAULT 0,               -- version the gateway wants
  cfg_applied_ver INTEGER,                          -- version the node reported
  cfg_status TEXT NOT NULL DEFAULT 'synced',        -- synced | pending | sending | error
  cfg_error TEXT,
  rep_s INTEGER NOT NULL DEFAULT 1,
  sys_every INTEGER NOT NULL DEFAULT 10,
  drain_fps INTEGER NOT NULL DEFAULT 20,
  failsafe_s INTEGER NOT NULL DEFAULT 300,
  key BLOB,
  gw_tx_epoch INTEGER NOT NULL DEFAULT 0,
  rx_epoch INTEGER NOT NULL DEFAULT 0,
  rx_seq INTEGER NOT NULL DEFAULT 0,
  bridge_id INTEGER,
  paired_at INTEGER, removed_at INTEGER);
CREATE TABLE IF NOT EXISTS channels(
  id INTEGER PRIMARY KEY, node_id INTEGER NOT NULL, ch_id INTEGER NOT NULL,
  type INTEGER NOT NULL, pins TEXT NOT NULL, options TEXT NOT NULL,
  UNIQUE(node_id, ch_id));
CREATE TABLE IF NOT EXISTS entities(
  id INTEGER PRIMARY KEY, entity_id TEXT UNIQUE NOT NULL, node_id INTEGER NOT NULL,
  ch_id INTEGER NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL,
  aliases TEXT NOT NULL DEFAULT '[]', icon TEXT,
  voice_enabled INTEGER NOT NULL DEFAULT 1, confirm_required INTEGER NOT NULL DEFAULT 0,
  UNIQUE(node_id, ch_id));
CREATE TABLE IF NOT EXISTS metrics(
  id INTEGER PRIMARY KEY,                           -- never reused
  key TEXT UNIQUE NOT NULL,
  node_id INTEGER NOT NULL, ch_id INTEGER NOT NULL, ch_type INTEGER NOT NULL,
  sub INTEGER NOT NULL, name TEXT NOT NULL, unit TEXT, kind TEXT,
  active INTEGER NOT NULL DEFAULT 1, created_at INTEGER);
CREATE INDEX IF NOT EXISTS metrics_lookup ON metrics(node_id, ch_id, ch_type, sub);
CREATE TABLE IF NOT EXISTS ir_buttons(
  id INTEGER PRIMARY KEY, entity_id TEXT NOT NULL, button TEXT NOT NULL,
  proto TEXT NOT NULL, code TEXT NOT NULL, bits INTEGER NOT NULL, repeat INTEGER NOT NULL DEFAULT 0,
  source TEXT, UNIQUE(entity_id, button));
CREATE TABLE IF NOT EXISTS pairing_pending(
  mac TEXT PRIMARY KEY, name TEXT NOT NULL, zone TEXT NOT NULL,
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, username TEXT UNIQUE NOT NULL, pw_hash TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT);
"""

TELEMETRY_SCHEMA = """
CREATE TABLE IF NOT EXISTS schema_version(version INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS samples(
  metric_id INTEGER NOT NULL, ts INTEGER NOT NULL, value REAL, q INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(metric_id, ts)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS samples_ts ON samples(ts);
CREATE TABLE IF NOT EXISTS samples_1m(
  metric_id INTEGER NOT NULL, ts INTEGER NOT NULL, avg REAL, min REAL, max REAL, count INTEGER,
  PRIMARY KEY(metric_id, ts)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS samples_1h(
  metric_id INTEGER NOT NULL, ts INTEGER NOT NULL, avg REAL, min REAL, max REAL, count INTEGER,
  PRIMARY KEY(metric_id, ts)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS events(
  id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, node_id INTEGER, entity_id TEXT, kind TEXT NOT NULL,
  old_value REAL, new_value REAL, source TEXT, command_id INTEGER, data TEXT);
CREATE INDEX IF NOT EXISTS events_ts ON events(ts);
CREATE TABLE IF NOT EXISTS commands(
  id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, entity_id TEXT, action TEXT, params TEXT,
  source TEXT, actor TEXT, status TEXT, error TEXT, latency_ms INTEGER, attempts INTEGER);
CREATE INDEX IF NOT EXISTS commands_ts ON commands(ts);
CREATE TABLE IF NOT EXISTS data_gaps(
  id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, node_id INTEGER NOT NULL, ep INTEGER,
  rid_from INTEGER, rid_to INTEGER, count INTEGER, reason TEXT);
CREATE TABLE IF NOT EXISTS link_stats(
  ts INTEGER NOT NULL, node_id INTEGER NOT NULL, rssi_gw INTEGER, frames INTEGER,
  acks_sent INTEGER, dup_records INTEGER, auth_fail INTEGER, backlog INTEGER);
CREATE TABLE IF NOT EXISTS archive_log(
  kind TEXT NOT NULL, period TEXT NOT NULL, path TEXT, rows INTEGER, ok INTEGER NOT NULL,
  created_at INTEGER, PRIMARY KEY(kind, period));
"""


def now_ms() -> int:
    return int(time.time() * 1000)


def connect(path: Path, check_same_thread: bool = True) -> sqlite3.Connection:
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(path), check_same_thread=check_same_thread, timeout=30)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA synchronous=NORMAL")
    conn.execute("PRAGMA foreign_keys=OFF")
    conn.execute("PRAGMA busy_timeout=30000")
    return conn


def init_schema(conn: sqlite3.Connection, schema: str, version: int) -> None:
    conn.executescript(schema)
    row = conn.execute("SELECT version FROM schema_version").fetchone()
    if row is None:
        conn.execute("INSERT INTO schema_version(version) VALUES (?)", (version,))
    conn.commit()


class ConfigDB:
    """Thin wrapper over config.db. Thread-safe via a lock (the API may call from threads)."""

    def __init__(self, path: Path) -> None:
        self.path = path
        self.conn = connect(path, check_same_thread=False)
        init_schema(self.conn, CONFIG_SCHEMA, CONFIG_SCHEMA_VERSION)
        self.lock = threading.RLock()

    def q(self, sql: str, args: tuple | dict = ()) -> list[dict[str, Any]]:
        with self.lock:
            return [dict(r) for r in self.conn.execute(sql, args).fetchall()]

    def one(self, sql: str, args: tuple | dict = ()) -> dict[str, Any] | None:
        rows = self.q(sql, args)
        return rows[0] if rows else None

    def x(self, sql: str, args: tuple | dict = ()) -> int:
        with self.lock:
            cur = self.conn.execute(sql, args)
            self.conn.commit()
            return cur.lastrowid or 0

    def setting(self, key: str, default: Any = None) -> Any:
        row = self.one("SELECT value FROM settings WHERE key=?", (key,))
        return json.loads(row["value"]) if row else default

    def set_setting(self, key: str, value: Any) -> None:
        self.x(
            "INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            (key, json.dumps(value)),
        )

    def backup_to(self, dest: Path) -> None:
        dest.parent.mkdir(parents=True, exist_ok=True)
        with self.lock:
            out = sqlite3.connect(str(dest))
            self.conn.backup(out)
            out.close()

    def close(self) -> None:
        with self.lock:
            self.conn.close()
