"""Archive exporter, run as a short-lived subprocess so pyarrow's memory is released
right after (the daemon itself never imports pyarrow). Spec §11.4.

  python -m easyiot.storage.archive samples --hour <epoch_ms> ...
  python -m easyiot.storage.archive daily --day <epoch_ms of 00:00 UTC> ...

Output layout (UTC partitions, denormalized, ML-ready):
  <out>/samples/date=YYYY-MM-DD/hour=HH.parquet
  <out>/events/date=YYYY-MM-DD.parquet   (+ commands/, data_gaps/)
Falls back to .csv.gz when pyarrow is not installed.
Prints one JSON line: {"ok": true, "rows": N, "path": "..."}.
"""

from __future__ import annotations

import argparse
import csv
import datetime as dt
import gzip
import json
import os
import sqlite3
import sys
from pathlib import Path

SAMPLE_SQL = """
SELECT s.ts, n.mac AS node_mac, n.name AS node_name, n.zone AS zone,
       COALESCE(e.entity_id, 'sys.' || REPLACE(n.mac, ':', '')) AS entity_id,
       COALESCE(e.kind, 'system') AS entity_kind,
       m.name AS metric, m.unit AS unit, s.value AS value, s.q AS q
FROM samples s
JOIN c.metrics m ON m.id = s.metric_id
JOIN c.nodes n ON n.id = m.node_id
LEFT JOIN c.entities e ON e.node_id = m.node_id AND e.ch_id = m.ch_id
WHERE s.ts >= ? AND s.ts < ?
ORDER BY entity_id, metric, s.ts
"""

DAILY = {
    "events": "SELECT ev.ts, n.zone, ev.entity_id, ev.kind, ev.old_value, ev.new_value, ev.source, "
              "ev.command_id, ev.data FROM events ev LEFT JOIN c.nodes n ON n.id = ev.node_id "
              "WHERE ev.ts >= ? AND ev.ts < ? ORDER BY ev.ts",
    "commands": "SELECT ts, entity_id, action, params, source, actor, status, error, latency_ms, "
                "attempts FROM commands WHERE ts >= ? AND ts < ? ORDER BY ts",
    "data_gaps": "SELECT g.ts, n.mac AS node_mac, n.name AS node_name, g.ep, g.rid_from, g.rid_to, "
                 "g.count, g.reason FROM data_gaps g LEFT JOIN c.nodes n ON n.id = g.node_id "
                 "WHERE g.ts >= ? AND g.ts < ? ORDER BY g.ts",
}


def _open(tdb: str, cdb: str) -> sqlite3.Connection:
    conn = sqlite3.connect(f"file:{tdb}?mode=ro", uri=True, timeout=30)
    conn.execute(f"ATTACH DATABASE 'file:{cdb}?mode=ro' AS c")
    return conn


def _write(rows: list[tuple], cols: list[str], dest_base: Path, ts_cols: set[str]) -> str:
    dest_base.parent.mkdir(parents=True, exist_ok=True)
    try:
        import pyarrow as pa
        import pyarrow.parquet as pq
    except ImportError:
        pa = None
    if pa is not None:
        data = {c: [r[i] for r in rows] for i, c in enumerate(cols)}
        arrays = {}
        for c, v in data.items():
            if c in ts_cols:
                arrays[c] = pa.array(v, type=pa.timestamp("ms", tz="UTC"))
            elif c == "value":
                arrays[c] = pa.array(v, type=pa.float32())
            elif c == "q":
                arrays[c] = pa.array(v, type=pa.uint8())
            else:
                arrays[c] = pa.array(v)
        table = pa.table(arrays)
        path = dest_base.with_suffix(".parquet")
        tmp = path.with_suffix(".parquet.tmp")
        pq.write_table(table, tmp, compression="zstd")
        os.replace(tmp, path)
        return str(path)
    path = dest_base.with_suffix(".csv.gz")
    tmp = Path(str(path) + ".tmp")
    with gzip.open(tmp, "wt", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(cols)
        for r in rows:
            out = list(r)
            for i, c in enumerate(cols):
                if c in ts_cols and out[i] is not None:
                    out[i] = dt.datetime.fromtimestamp(out[i] / 1000, dt.UTC).isoformat()
            w.writerow(out)
    os.replace(tmp, path)
    return str(path)


def export_samples(tdb: str, cdb: str, out: Path, hour_ms: int) -> dict:
    conn = _open(tdb, cdb)
    cur = conn.execute(SAMPLE_SQL, (hour_ms, hour_ms + 3_600_000))
    cols = [d[0] for d in cur.description]
    rows = cur.fetchall()
    conn.close()
    t = dt.datetime.fromtimestamp(hour_ms / 1000, dt.UTC)
    base = out / "samples" / f"date={t:%Y-%m-%d}" / f"hour={t:%H}"
    if not rows:
        return {"ok": True, "rows": 0, "path": None}
    path = _write(rows, cols, base, {"ts"})
    return {"ok": True, "rows": len(rows), "path": path}


def export_daily(tdb: str, cdb: str, out: Path, day_ms: int) -> dict:
    conn = _open(tdb, cdb)
    t = dt.datetime.fromtimestamp(day_ms / 1000, dt.UTC)
    total, paths = 0, []
    for name, sql in DAILY.items():
        cur = conn.execute(sql, (day_ms, day_ms + 86_400_000))
        cols = [d[0] for d in cur.description]
        rows = cur.fetchall()
        if rows:
            paths.append(_write(rows, cols, out / name / f"date={t:%Y-%m-%d}", {"ts"}))
            total += len(rows)
    conn.close()
    return {"ok": True, "rows": total, "path": ";".join(paths) or None}


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("mode", choices=["samples", "daily"])
    ap.add_argument("--telemetry-db", required=True)
    ap.add_argument("--config-db", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--hour", type=int)
    ap.add_argument("--day", type=int)
    a = ap.parse_args(argv)
    try:
        if a.mode == "samples":
            res = export_samples(a.telemetry_db, a.config_db, Path(a.out), a.hour)
        else:
            res = export_daily(a.telemetry_db, a.config_db, Path(a.out), a.day)
    except Exception as e:  # noqa: BLE001
        res = {"ok": False, "error": str(e)}
    print(json.dumps(res))
    return 0 if res.get("ok") else 1


if __name__ == "__main__":
    sys.exit(main())
