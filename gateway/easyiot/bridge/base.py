"""Abstract bridge link. Real implementation: serial_link.SerialBridge; test/sim: fake.FakeBridge."""

from __future__ import annotations

import abc
from collections.abc import Callable
from dataclasses import dataclass, field

BROADCAST = b"\xff" * 6

TX_OK = 0
TX_NO_ACK = 1
TX_QUEUE_FULL = 2
TX_ERROR = 3
TX_TOO_LONG = 4

RxCallback = Callable[["BridgeLink", bytes, int, bytes], None]
"""on_rx(bridge, src_mac, rssi, data)"""


@dataclass
class BridgeStats:
    connected: bool = False
    mac: str | None = None
    fw: int | None = None
    rf_channel: int | None = None
    uptime_s: int = 0
    rx: int = 0
    tx: int = 0
    tx_fail: int = 0
    rx_drop: int = 0
    queue_free: int = 0
    serial_errors: int = 0
    port: str | None = None
    extra: dict = field(default_factory=dict)


class BridgeLink(abc.ABC):
    def __init__(self, bridge_id: int, rf_channel: int) -> None:
        self.id = bridge_id
        self.rf_channel = rf_channel
        self.mac: bytes | None = None
        self.on_rx: RxCallback | None = None
        self.on_status: Callable[[BridgeLink], None] | None = None

    @property
    @abc.abstractmethod
    def connected(self) -> bool: ...

    @abc.abstractmethod
    async def start(self) -> None: ...

    @abc.abstractmethod
    async def stop(self) -> None: ...

    @abc.abstractmethod
    async def tx(self, dst: bytes, data: bytes) -> int:
        """Send one ESP-NOW frame. Returns TX_* status (TX_OK = MAC-layer ACK received)."""

    @abc.abstractmethod
    async def set_channel(self, ch: int) -> bool: ...

    @abc.abstractmethod
    def stats(self) -> BridgeStats: ...

    def _deliver(self, src: bytes, rssi: int, data: bytes) -> None:
        if self.on_rx:
            self.on_rx(self, src, rssi, data)
