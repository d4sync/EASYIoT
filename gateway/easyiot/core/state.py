"""Current state of every entity metric and node, as confirmed by nodes (spec §12.1).

Values only come from node frames (DATA records, CMD_RESULT): never optimistic.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any


@dataclass
class MetricState:
    value: float | None
    ts: int


@dataclass
class NodeState:
    node_id: int
    status: str = "offline"  # online | stale | offline
    last_rx: int = 0
    rssi: int | None = None
    backlog: int = 0
    dropped: int = 0
    cfg_status: str = "synced"
    extra: dict[str, Any] = field(default_factory=dict)


class StateCache:
    def __init__(self) -> None:
        self.metrics: dict[int, MetricState] = {}
        self.nodes: dict[int, NodeState] = {}

    def update(self, metric_id: int, value: float | None, ts: int) -> MetricState | None:
        """Store if newer than what we have. Returns the previous state when the value changed."""
        cur = self.metrics.get(metric_id)
        if cur is not None and ts < cur.ts:
            return None  # backlog record older than the live value: DB only
        self.metrics[metric_id] = MetricState(value, ts)
        if cur is None or cur.value != value:
            return cur or MetricState(None, 0)
        return None

    def get(self, metric_id: int) -> MetricState | None:
        return self.metrics.get(metric_id)

    def node(self, node_id: int) -> NodeState:
        ns = self.nodes.get(node_id)
        if ns is None:
            ns = self.nodes[node_id] = NodeState(node_id)
        return ns
