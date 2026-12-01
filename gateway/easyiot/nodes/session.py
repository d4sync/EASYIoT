"""Per-node runtime state on the gateway."""

from __future__ import annotations

import time
from dataclasses import dataclass, field


class IntervalSet:
    """Sorted, merged closed intervals of received record ids (rid)."""

    def __init__(self) -> None:
        self.iv: list[list[int]] = []

    def __contains__(self, x: int) -> bool:
        lo, hi = 0, len(self.iv) - 1
        while lo <= hi:
            mid = (lo + hi) // 2
            a, b = self.iv[mid]
            if x < a:
                hi = mid - 1
            elif x > b:
                lo = mid + 1
            else:
                return True
        return False

    def add(self, x: int) -> bool:
        """Add x; return False if it was already present."""
        if x in self:
            return False
        self.add_range(x, x)
        return True

    def add_range(self, a: int, b: int) -> None:
        new: list[list[int]] = []
        placed = False
        for s, e in self.iv:
            if e < a - 1:
                new.append([s, e])
            elif s > b + 1:
                if not placed:
                    new.append([a, b])
                    placed = True
                new.append([s, e])
            else:
                a, b = min(a, s), max(b, e)
        if not placed:
            new.append([a, b])
        new.sort()
        self.iv = new

    @property
    def max(self) -> int:
        return self.iv[-1][1] if self.iv else 0

    def holes(self, start: int = 1) -> list[tuple[int, int]]:
        """Missing ranges between `start` and the max received rid."""
        out = []
        prev = start - 1
        for s, e in self.iv:
            if s > prev + 1:
                out.append((prev + 1, s - 1))
            prev = max(prev, e)
        return out

    def count(self) -> int:
        return sum(e - s + 1 for s, e in self.iv)


@dataclass
class NodeSession:
    node_id: int
    mac: bytes
    name: str
    key: bytes
    gw_tx_epoch: int
    rx_epoch: int
    rx_seq: int
    bridge_id: int | None
    gw_tx_seq: int = 0
    last_rx: float = 0.0  # monotonic
    last_rx_wall: int = 0
    rssi: int | None = None
    status: str = "offline"
    fw: int | None = None
    cfg_applied: int | None = None
    polls_sent: int = 0
    # data stream (current node epoch)
    data_ep: int = 0
    received: IntervalSet = field(default_factory=IntervalSet)
    last_bl: int = 0
    last_dr: int = 0
    gaps_reported_upto: int = 0
    # counters for link_stats
    frames: int = 0
    acks_sent: int = 0
    dup_records: int = 0
    auth_fail: int = 0
    cfg_task_running: bool = False
    cfg_resync: bool = False

    def next_tx(self) -> tuple[int, int]:
        self.gw_tx_seq += 1
        return self.gw_tx_epoch, self.gw_tx_seq

    def touch(self, rssi: int) -> None:
        self.last_rx = time.monotonic()
        self.last_rx_wall = int(time.time() * 1000)
        self.rssi = rssi
        self.frames += 1
