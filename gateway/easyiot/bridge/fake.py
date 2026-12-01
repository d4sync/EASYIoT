"""In-process fake radio medium + fake bridge, used by the simulator and tests.

``FakeAir`` models an ESP-NOW channel: frames are delivered only to radios on the
same RF channel, unicast gets a MAC-layer ACK only if the receiver exists and the
frame was not "lost". ``FakeBridge`` implements BridgeLink on top of it.
"""

from __future__ import annotations

import asyncio
import random
from typing import Protocol

from .base import BROADCAST, TX_NO_ACK, TX_OK, BridgeLink, BridgeStats


class Radio(Protocol):
    mac: bytes
    channel: int

    def air_receive(self, src: bytes, rssi: int, data: bytes) -> None: ...


class FakeAir:
    def __init__(self, loss: float = 0.0, latency: float = 0.002, seed: int | None = None) -> None:
        self.loss = loss
        self.latency = latency
        self.rng = random.Random(seed)
        self.radios: dict[bytes, Radio] = {}
        self.frames = 0

    def register(self, radio: Radio) -> None:
        self.radios[radio.mac] = radio

    def unregister(self, mac: bytes) -> None:
        self.radios.pop(mac, None)

    def send(self, src: bytes, channel: int, dst: bytes, data: bytes) -> bool:
        self.frames += 1
        loop = asyncio.get_running_loop()
        if dst == BROADCAST:
            for mac, r in list(self.radios.items()):
                if mac != src and r.channel == channel and self.rng.random() >= self.loss:
                    loop.call_later(self.latency, r.air_receive, src, -55, bytes(data))
            return True
        r = self.radios.get(dst)
        if r is None or r.channel != channel or self.rng.random() < self.loss:
            return False
        loop.call_later(self.latency, r.air_receive, src, -55, bytes(data))
        # The MAC-layer ACK itself can also be lost (sender thinks it failed, receiver got it).
        return self.rng.random() >= self.loss / 2


class FakeBridge(BridgeLink):
    def __init__(self, bridge_id: int, air: FakeAir, rf_channel: int, mac: bytes | None = None):
        super().__init__(bridge_id, rf_channel)
        self.air = air
        self.mac = mac or bytes([0x02, 0xEA, 0x51, 0x00, 0x00, bridge_id & 0xFF])
        self._online = False
        self._st = BridgeStats(port="fake")

    # Radio protocol
    @property
    def channel(self) -> int:  # type: ignore[override]
        return self.rf_channel

    def air_receive(self, src: bytes, rssi: int, data: bytes) -> None:
        if self._online:
            self._st.rx += 1
            self._deliver(src, rssi, data)

    @property
    def connected(self) -> bool:
        return self._online

    def set_online(self, online: bool) -> None:
        """Simulate plugging/unplugging the bridge."""
        self._online = online
        self._st.connected = online
        if self.on_status:
            self.on_status(self)

    async def start(self) -> None:
        self.air.register(self)
        self._st.mac = ":".join(f"{b:02X}" for b in self.mac)
        self._st.rf_channel = self.rf_channel
        self.set_online(True)

    async def stop(self) -> None:
        self.set_online(False)
        self.air.unregister(self.mac)

    async def tx(self, dst: bytes, data: bytes) -> int:
        if not self._online:
            return 3
        await asyncio.sleep(0)
        self._st.tx += 1
        ok = self.air.send(self.mac, self.rf_channel, dst, data)
        if not ok:
            self._st.tx_fail += 1
        return TX_OK if ok else TX_NO_ACK

    async def set_channel(self, ch: int) -> bool:
        self.rf_channel = ch
        self._st.rf_channel = ch
        return True

    def stats(self) -> BridgeStats:
        return self._st
