"""In-process pub/sub (spec §10.3). Slow subscribers drop events instead of blocking."""

from __future__ import annotations

import asyncio
import logging
import time
from typing import Any

log = logging.getLogger(__name__)

# Standard topics
NODE_ONLINE = "node.online"
NODE_STALE = "node.stale"
NODE_OFFLINE = "node.offline"
NODE_BOOT = "node.boot"
NODE_PAIRED = "node.paired"
NODE_REMOVED = "node.removed"
NODE_CONFIG = "node.config_status"
NODE_UPDATED = "node.updated"
TELEMETRY = "telemetry"
STATE_CHANGED = "state.changed"
COMMAND_RESULT = "command.result"
BRIDGE_STATUS = "bridge.status"
PAIRING_SEEN = "pairing.seen"
PAIRING_PROGRESS = "pairing.progress"
HOUSE_LAYOUT = "house.layout"  # the shared 3D house layout was saved (web UI)


class Subscription:
    def __init__(self, bus: EventBus, topics: set[str] | None, maxsize: int) -> None:
        self.bus = bus
        self.topics = topics
        self.queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize)
        self.dropped = 0

    async def get(self) -> dict[str, Any]:
        return await self.queue.get()

    def close(self) -> None:
        self.bus._subs.discard(self)


class EventBus:
    def __init__(self) -> None:
        self._subs: set[Subscription] = set()

    def subscribe(self, topics: set[str] | None = None, maxsize: int = 1000) -> Subscription:
        s = Subscription(self, topics, maxsize)
        self._subs.add(s)
        return s

    def publish(self, topic: str, **data: Any) -> None:
        evt = {"topic": topic, "ts": int(time.time() * 1000), **data}
        for s in list(self._subs):
            if s.topics is not None and topic not in s.topics:
                continue
            try:
                s.queue.put_nowait(evt)
            except asyncio.QueueFull:
                s.dropped += 1
