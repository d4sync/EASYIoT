"""Single-writer thread for telemetry.db (spec §11.3).

Everything that writes telemetry.db goes through ``TelemetryStore``'s queue so there
is exactly one writer connection. Samples are batched (flush every N seconds or
2000 rows); events/commands/gaps are committed right away. Maintenance jobs are
submitted as callables and run on the same thread.
"""

from __future__ import annotations

import json
import logging
import queue
import sqlite3
import threading
import time
from collections.abc import Callable
from concurrent.futures import Future
from pathlib import Path
from typing import Any

from .db import TELEMETRY_SCHEMA, TELEMETRY_SCHEMA_VERSION, connect, init_schema

log = logging.getLogger(__name__)

MINUTE = 60_000
HOUR = 3_600_000


class TelemetryStore:
    def __init__(self, path: Path, flush_interval_s: float = 2.0, max_batch: int = 2000) -> None:
        self.path = path
        self.flush_interval_s = flush_interval_s
        self.max_batch = max_batch
        self._q: queue.Queue = queue.Queue()
        self._samples: list[tuple[int, int, float | None, int]] = []
        self._dirty_lock = threading.Lock()
        self.dirty_minutes: set[int] = set()
        self.dirty_hours: set[int] = set()
        self.rows_written = 0
        self._stop = threading.Event()
        # read connection for API queries (WAL => concurrent with the writer)
        init = connect(path)
        init_schema(init, TELEMETRY_SCHEMA, TELEMETRY_SCHEMA_VERSION)
        self._next_ids = {
            "commands": (init.execute("SELECT COALESCE(MAX(id),0) FROM commands").fetchone()[0]) + 1,
            "events": (init.execute("SELECT COALESCE(MAX(id),0) FROM events").fetchone()[0]) + 1,
        }
        init.close()
        self._id_lock = threading.Lock()
        self._read = connect(path, check_same_thread=False)
        self._read_lock = threading.Lock()
        self._thread = threading.Thread(target=self._run, name="telemetry-writer", daemon=True)
        self._thread.start()

    # ------------------------------------------------------------------ public API (any thread)
    def _new_id(self, table: str) -> int:
        with self._id_lock:
            i = self._next_ids[table]
            self._next_ids[table] = i + 1
            return i

    def add_samples(self, rows: list[tuple[int, int, float | None, int]]) -> None:
        """rows: (metric_id, ts_ms, value, q). Considered durable once queued (spec §11.3)."""
        if rows:
            self._q.put(("samples", rows))

    def add_event(
        self,
        ts: int,
        kind: str,
        node_id: int | None = None,
        entity_id: str | None = None,
        old: float | None = None,
        new: float | None = None,
        source: str | None = None,
        command_id: int | None = None,
        data: dict | None = None,
    ) -> int:
        eid = self._new_id("events")
        row = (eid, ts, node_id, entity_id, kind, old, new, source, command_id,
               json.dumps(data, ensure_ascii=False) if data else None)
        self._q.put(("sql", "INSERT INTO events VALUES (?,?,?,?,?,?,?,?,?,?)", row))
        return eid

    def add_command(self, ts: int, entity_id: str, action: str, params: dict | None,
                    source: str, actor: str | None) -> int:
        cid = self._new_id("commands")
        row = (cid, ts, entity_id, action, json.dumps(params or {}, ensure_ascii=False), source,
               actor, "sent", None, None, 0)
        self._q.put(("sql", "INSERT INTO commands VALUES (?,?,?,?,?,?,?,?,?,?,?)", row))
        return cid

    def finish_command(self, cid: int, status: str, error: str | None, latency_ms: int,
                       attempts: int) -> None:
        self._q.put(("sql", "UPDATE commands SET status=?, error=?, latency_ms=?, attempts=? WHERE id=?",
                     (status, error, latency_ms, attempts, cid)))

    def add_gap(self, node_id: int, ep: int, rid_from: int, rid_to: int, reason: str) -> None:
        self._q.put(("sql", "INSERT INTO data_gaps(ts,node_id,ep,rid_from,rid_to,count,reason) VALUES (?,?,?,?,?,?,?)",
                     (int(time.time() * 1000), node_id, ep, rid_from, rid_to, rid_to - rid_from + 1, reason)))

    def add_link_stats(self, rows: list[tuple]) -> None:
        for r in rows:
            self._q.put(("sql", "INSERT INTO link_stats VALUES (?,?,?,?,?,?,?,?)", r))

    def submit(self, fn: Callable[[sqlite3.Connection], Any]) -> Future:
        """Run fn(conn) on the writer thread (after flushing pending samples)."""
        fut: Future = Future()
        self._q.put(("job", fn, fut))
        return fut

    def query(self, sql: str, args: tuple | dict = ()) -> list[dict[str, Any]]:
        with self._read_lock:
            return [dict(r) for r in self._read.execute(sql, args).fetchall()]

    def pop_dirty(self) -> tuple[set[int], set[int]]:
        """Return (minutes, hours) buckets that received rows and are already closed."""
        now = int(time.time() * 1000)
        cur_min, cur_hour = (now // MINUTE) * MINUTE, (now // HOUR) * HOUR
        with self._dirty_lock:
            m = {x for x in self.dirty_minutes if x < cur_min}
            h = {x for x in self.dirty_hours if x < cur_hour}
            self.dirty_minutes -= m
            self.dirty_hours -= h
            return m, h

    def flush_sync(self, timeout: float = 10) -> None:
        self.submit(lambda c: None).result(timeout)

    def close(self) -> None:
        self._stop.set()
        self._q.put(("stop",))
        self._thread.join(10)
        with self._read_lock:
            self._read.close()

    # ------------------------------------------------------------------ writer thread
    def _run(self) -> None:
        conn = connect(self.path)
        last_flush = time.monotonic()
        while True:
            timeout = max(0.05, self.flush_interval_s - (time.monotonic() - last_flush))
            try:
                item = self._q.get(timeout=timeout)
            except queue.Empty:
                item = None
            try:
                if item is not None:
                    kind = item[0]
                    if kind == "samples":
                        self._samples.extend(item[1])
                    elif kind == "sql":
                        conn.execute(item[1], item[2])
                        conn.commit()
                    elif kind == "job":
                        self._flush(conn)
                        last_flush = time.monotonic()
                        try:
                            item[2].set_result(item[1](conn))
                            conn.commit()
                        except Exception as e:  # noqa: BLE001
                            conn.rollback()
                            item[2].set_exception(e)
                    elif kind == "stop":
                        self._flush(conn)
                        conn.close()
                        return
                if len(self._samples) >= self.max_batch or (
                    time.monotonic() - last_flush >= self.flush_interval_s
                ):
                    self._flush(conn)
                    last_flush = time.monotonic()
            except Exception:  # noqa: BLE001
                log.exception("telemetry writer error")

    def _flush(self, conn: sqlite3.Connection) -> None:
        if not self._samples:
            return
        rows, self._samples = self._samples, []
        conn.executemany("INSERT OR IGNORE INTO samples(metric_id,ts,value,q) VALUES (?,?,?,?)", rows)
        conn.commit()
        self.rows_written += len(rows)
        mins = {(r[1] // MINUTE) * MINUTE for r in rows}
        with self._dirty_lock:
            self.dirty_minutes |= mins
            self.dirty_hours |= {(m // HOUR) * HOUR for m in mins}
