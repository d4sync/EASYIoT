"""Background maintenance: rollup, hourly archive, hot cleanup, quota, backup (spec §11.4)."""

from __future__ import annotations

import asyncio
import datetime as dt
import json
import logging
import os
import shutil
import sqlite3
import sys
import time
from pathlib import Path

from .db import ConfigDB
from .writer import HOUR, MINUTE, TelemetryStore

log = logging.getLogger(__name__)

ARCHIVE_DELAY_MS = 70 * MINUTE  # archive hour H once now >= H + 1h10m (room for backlog)


def _rollup(conn: sqlite3.Connection, minutes: set[int], hours: set[int]) -> None:
    for m in sorted(minutes):
        conn.execute("DELETE FROM samples_1m WHERE ts=?", (m,))
        conn.execute(
            "INSERT INTO samples_1m(metric_id,ts,avg,min,max,count) "
            "SELECT metric_id, ?, avg(value), min(value), max(value), count(value) "
            "FROM samples WHERE ts>=? AND ts<? GROUP BY metric_id",
            (m, m, m + MINUTE),
        )
    for h in sorted(hours):
        conn.execute("DELETE FROM samples_1h WHERE ts=?", (h,))
        conn.execute(
            "INSERT INTO samples_1h(metric_id,ts,avg,min,max,count) "
            "SELECT metric_id, ?, sum(avg*count)/NULLIF(sum(count),0), min(min), max(max), sum(count) "
            "FROM samples_1m WHERE ts>=? AND ts<? GROUP BY metric_id",
            (h, h, h + HOUR),
        )


class Maintenance:
    def __init__(self, data_dir: Path, cdb: ConfigDB, store: TelemetryStore,
                 hot_raw_hours: int, archive_quota_gb: float) -> None:
        self.data_dir = data_dir
        self.archive_dir = data_dir / "archive"
        self.backup_dir = data_dir / "backup"
        self.cdb = cdb
        self.store = store
        self.hot_ms = hot_raw_hours * HOUR
        self.quota_bytes = int(archive_quota_gb * 1024**3)
        self.last_status: dict = {}
        self._task: asyncio.Task | None = None

    async def start(self) -> None:
        self._task = asyncio.create_task(self._loop(), name="maintenance")

    async def stop(self) -> None:
        if self._task:
            self._task.cancel()

    async def _loop(self) -> None:
        last_daily = None
        while True:
            try:
                await self.tick()
                today = dt.datetime.now(dt.UTC).date()
                if last_daily != today and dt.datetime.now().hour >= 2:
                    await self.daily()
                    last_daily = today
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001
                log.exception("maintenance tick failed")
            await asyncio.sleep(20)

    # ---------------------------------------------------------------- periodic
    async def tick(self) -> None:
        minutes, hours = self.store.pop_dirty()
        if minutes or hours:
            await asyncio.wrap_future(self.store.submit(lambda c: _rollup(c, minutes, hours)))
        await self.archive_pending(reexport=hours)
        await self.cleanup_hot()

    def _archived(self) -> dict[str, int]:
        rows = self.store.query("SELECT period, ok FROM archive_log WHERE kind='samples'")
        return {r["period"]: r["ok"] for r in rows}

    async def archive_pending(self, reexport: set[int] | None = None) -> None:
        now = int(time.time() * 1000)
        done = self._archived()
        oldest = self.store.query("SELECT MIN(ts) AS t FROM samples")[0]["t"]
        if oldest is None:
            return
        h = (oldest // HOUR) * HOUR
        todo = []
        while h + ARCHIVE_DELAY_MS <= now:
            key = str(h)
            if done.get(key) != 1 or (reexport and h in reexport):
                todo.append(h)
            h += HOUR
        for h in todo:
            await self._export("samples", "--hour", h)

    async def _export(self, mode: str, flag: str, t: int) -> dict:
        args = [sys.executable, "-m", "easyiot.storage.archive", mode,
                "--telemetry-db", str(self.store.path), "--config-db", str(self.cdb.path),
                "--out", str(self.archive_dir), flag, str(t)]
        env = dict(os.environ)
        pkg_root = str(Path(__file__).resolve().parents[2])
        env["PYTHONPATH"] = pkg_root + os.pathsep + env.get("PYTHONPATH", "")
        proc = await asyncio.create_subprocess_exec(
            *args, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE, env=env)
        out, err = await proc.communicate()
        try:
            res = json.loads(out.decode().strip().splitlines()[-1])
        except Exception:  # noqa: BLE001
            res = {"ok": False, "error": err.decode(errors="replace")[-500:]}
        kind = "samples" if mode == "samples" else "daily"
        ok = 1 if res.get("ok") else 0
        self.store.submit(lambda c: c.execute(
            "INSERT OR REPLACE INTO archive_log(kind,period,path,rows,ok,created_at) VALUES (?,?,?,?,?,?)",
            (kind, str(t), res.get("path"), res.get("rows", 0), ok, int(time.time() * 1000))))
        if ok:
            log.info("archived %s %s: %s rows -> %s", kind, t, res.get("rows"), res.get("path"))
        else:
            log.error("archive %s %s failed: %s", kind, t, res.get("error"))
        self.last_status[kind] = {"period": t, **res}
        return res

    async def cleanup_hot(self) -> None:
        cutoff = int(time.time() * 1000) - self.hot_ms
        done = self._archived()
        hours = self.store.query(
            "SELECT DISTINCT (ts/3600000)*3600000 AS h FROM samples WHERE ts < ? LIMIT 48", (cutoff,))
        for row in hours:
            h = row["h"]
            if h + HOUR > cutoff:
                continue
            if done.get(str(h)) != 1:
                continue  # never delete data that is not archived yet
            await asyncio.wrap_future(self.store.submit(
                lambda c, h=h: c.execute("DELETE FROM samples WHERE ts>=? AND ts<?", (h, h + HOUR))))
            log.info("hot cleanup: removed hour %s", h)

    # ---------------------------------------------------------------- daily
    async def daily(self) -> None:
        y = dt.datetime.now(dt.UTC).replace(hour=0, minute=0, second=0, microsecond=0) - dt.timedelta(days=1)
        await self._export("daily", "--day", int(y.timestamp() * 1000))
        self.backup()
        self.enforce_quota()

    def backup(self) -> Path:
        dest = self.backup_dir / f"config-{dt.datetime.now():%Y%m%d}.db"
        self.cdb.backup_to(dest)
        backups = sorted(self.backup_dir.glob("config-*.db"))
        for old in backups[:-14]:
            old.unlink(missing_ok=True)
        log.info("config backup -> %s", dest)
        return dest

    def enforce_quota(self) -> None:
        if self.quota_bytes <= 0 or not self.archive_dir.exists():
            return
        files = sorted(p for p in self.archive_dir.rglob("*") if p.is_file())
        total = sum(p.stat().st_size for p in files)
        while files and total > self.quota_bytes:
            p = files.pop(0)
            total -= p.stat().st_size
            log.warning("archive quota exceeded: deleting %s", p)
            p.unlink(missing_ok=True)

    def disk_usage(self) -> dict:
        def size(p: Path) -> int:
            if not p.exists():
                return 0
            return sum(f.stat().st_size for f in p.rglob("*") if f.is_file())

        du = shutil.disk_usage(self.data_dir)
        return {
            "telemetry_db": sum(Path(str(self.store.path) + s).stat().st_size
                                for s in ("", "-wal") if Path(str(self.store.path) + s).exists()),
            "archive": size(self.archive_dir),
            "backup": size(self.backup_dir),
            "disk_total": du.total, "disk_free": du.free,
        }
