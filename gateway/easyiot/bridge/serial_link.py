"""Real bridge over USB CDC (spec §5).

A reader thread does blocking pyserial reads and hands complete frames to the
asyncio loop; writes happen from the loop (they are small and fast).
The link reconnects forever; while disconnected ``tx`` returns TX_ERROR.
"""

from __future__ import annotations

import asyncio
import logging
import struct
import threading
import time

import serial
from serial.tools import list_ports

from .base import TX_ERROR, BridgeLink, BridgeStats
from .cobs import pack_frame, unpack_frame

log = logging.getLogger(__name__)

T_HOST_HELLO = 0x01
T_TX = 0x02
T_SET_CHANNEL = 0x04
T_PING = 0x05
T_REBOOT = 0x07
T_BRIDGE_INFO = 0x81
T_TX_RESULT = 0x82
T_RX = 0x83
T_ACK = 0x84
T_PONG = 0x85
T_LOG = 0x86

ESPRESSIF_VID = 0x303A
ESPRESSIF_USB_JTAG_PID = 0x1001


def find_bridge_ports() -> list[str]:
    """Ports that look like an ESP32-S3 native USB (VID 303a, PID 1001)."""
    out = []
    for p in list_ports.comports():
        if p.vid == ESPRESSIF_VID and p.pid == ESPRESSIF_USB_JTAG_PID:
            out.append(p.device)
    return sorted(out)


class SerialBridge(BridgeLink):
    def __init__(self, bridge_id: int, port: str, rf_channel: int, baud: int = 921600) -> None:
        super().__init__(bridge_id, rf_channel)
        self.port_cfg = port
        self.baud = baud
        self._ser: serial.Serial | None = None
        self._loop: asyncio.AbstractEventLoop | None = None
        self._seq = 0
        self._pending: dict[tuple[int, int], asyncio.Future] = {}
        self._tx_lock = asyncio.Lock()
        self._stop = threading.Event()
        self._reader: threading.Thread | None = None
        self._task: asyncio.Task | None = None
        self._connected = False
        self._st = BridgeStats()
        self._last_pong = 0.0

    @property
    def connected(self) -> bool:
        return self._connected

    # ------------------------------------------------------------------ lifecycle
    async def start(self) -> None:
        self._loop = asyncio.get_running_loop()
        self._task = asyncio.create_task(self._supervise(), name=f"bridge{self.id}")

    async def stop(self) -> None:
        self._stop.set()
        if self._task:
            self._task.cancel()
        self._close()

    def _resolve_port(self) -> str | None:
        if self.port_cfg and self.port_cfg != "auto":
            return self.port_cfg
        ports = find_bridge_ports()
        return ports[0] if ports else None

    async def _supervise(self) -> None:
        warned = False
        fails = 0  # consecutive handshake failures on a port that opens fine
        while not self._stop.is_set():
            port = self._resolve_port()
            if not port:
                if not warned:
                    log.warning("bridge %d: no ESP32-S3 bridge found (VID 303a PID 1001)", self.id)
                    warned = True
                await asyncio.sleep(3)
                continue
            try:
                self._open(port)
            except (OSError, serial.SerialException) as e:
                if not warned:
                    log.warning("bridge %d: cannot open %s: %s", self.id, port, e)
                    warned = True
                await asyncio.sleep(3)
                continue
            warned = False
            handshaken = False
            try:
                await self._handshake()
                handshaken = True
                fails = 0
                self._set_connected(True)
                while not self._stop.is_set() and self._ser is not None:
                    await asyncio.sleep(2)
                    ok = await self._ping()
                    if not ok and time.monotonic() - self._last_pong > 6:
                        raise TimeoutError("no PONG for 6 s")
            except asyncio.CancelledError:
                raise
            except Exception as e:  # noqa: BLE001
                if handshaken:
                    log.warning("bridge %d: link lost on %s: %r", self.id, port, e)
                else:
                    fails += 1
                    if fails in (1, 10) or fails % 100 == 0:
                        log.warning(
                            "bridge %d: %s does not answer the bridge protocol (%d tries) - "
                            "is firmware_bridge flashed on this ESP32-S3?", self.id, port, fails)
            self._close()
            self._set_connected(False)
            # back off on a device that never answers (do not spam a foreign firmware)
            await asyncio.sleep(1 if handshaken or fails < 3 else min(30, 3 * fails))

    def _set_connected(self, v: bool) -> None:
        if self._connected != v:
            self._connected = v
            self._st.connected = v
            log.info("bridge %d %s", self.id, "connected" if v else "disconnected")
            if self.on_status:
                self.on_status(self)

    def _open(self, port: str) -> None:
        ser = serial.Serial()
        ser.port = port
        ser.baudrate = self.baud
        ser.timeout = 0.2
        ser.write_timeout = 0.5
        # Keep DTR/RTS asserted (pyserial default). Never leave RTS=1 with DTR=0:
        # on ESP32-S3 USB-Serial/JTAG that combination resets the chip.
        ser.dtr = True
        ser.rts = True
        ser.open()
        self._ser = ser
        self._st.port = port
        self._reader = threading.Thread(target=self._read_loop, args=(ser,), daemon=True)
        self._reader.start()
        log.info("bridge %d: opened %s", self.id, port)

    def _close(self) -> None:
        ser, self._ser = self._ser, None
        if ser:
            try:
                ser.close()
            except Exception:  # noqa: BLE001
                pass
        for fut in self._pending.values():
            if not fut.done():
                fut.set_exception(ConnectionError("bridge closed"))
        self._pending.clear()

    # ------------------------------------------------------------------ reader
    def _read_loop(self, ser: serial.Serial) -> None:
        buf = bytearray()
        while not self._stop.is_set() and self._ser is ser:
            try:
                chunk = ser.read(512)
            except Exception:  # noqa: BLE001
                break
            if not chunk:
                continue
            buf += chunk
            while True:
                i = buf.find(0)
                if i < 0:
                    if len(buf) > 2048:
                        buf.clear()
                    break
                enc = bytes(buf[:i])
                del buf[: i + 1]
                if not enc:
                    continue
                try:
                    ftype, seq, body = unpack_frame(enc)
                except ValueError:
                    self._st.serial_errors += 1
                    continue
                assert self._loop is not None
                self._loop.call_soon_threadsafe(self._on_frame, ftype, seq, body)
        if self._ser is ser and self._loop:
            self._loop.call_soon_threadsafe(self._close)

    def _on_frame(self, ftype: int, seq: int, body: bytes) -> None:
        if ftype == T_RX:
            if len(body) >= 7:
                src = body[:6]
                rssi = struct.unpack("<b", body[6:7])[0]
                self._st.rx += 1
                self._deliver(src, rssi, body[7:])
            return
        if ftype == T_LOG:
            if body:
                log.info("bridge %d log[%d]: %s", self.id, body[0], body[1:].decode(errors="replace"))
            return
        key = (seq, ftype)
        fut = self._pending.pop(key, None)
        if fut and not fut.done():
            fut.set_result(body)

    # ------------------------------------------------------------------ requests
    def _next_seq(self) -> int:
        self._seq = (self._seq + 1) & 0xFF
        if self._seq == 0:
            self._seq = 1
        return self._seq

    async def _request(self, ftype: int, body: bytes, resp_type: int, timeout: float) -> bytes:
        ser = self._ser
        if ser is None:
            raise ConnectionError("bridge not connected")
        seq = self._next_seq()
        assert self._loop is not None
        fut = self._loop.create_future()
        self._pending[(seq, resp_type)] = fut
        try:
            ser.write(pack_frame(ftype, seq, body))
        except Exception as e:  # noqa: BLE001
            self._pending.pop((seq, resp_type), None)
            raise ConnectionError(str(e)) from e
        try:
            return await asyncio.wait_for(fut, timeout)
        finally:
            self._pending.pop((seq, resp_type), None)

    async def _handshake(self) -> None:
        body = await self._request(T_HOST_HELLO, bytes([1]), T_BRIDGE_INFO, 2.0)
        if len(body) < 13:
            raise ValueError("short BRIDGE_INFO")
        _ver, mac, fw, ch, maxp = body[0], body[1:7], *struct.unpack("<IBB", body[7:13])
        self.mac = bytes(mac)
        self._st.mac = ":".join(f"{b:02X}" for b in mac)
        self._st.fw = fw
        self._st.extra["max_payload"] = maxp
        if ch != self.rf_channel:
            await self.set_channel(self.rf_channel)
        self._st.rf_channel = self.rf_channel
        self._last_pong = time.monotonic()

    async def _ping(self) -> bool:
        try:
            body = await self._request(T_PING, b"", T_PONG, 1.0)
        except (TimeoutError, ConnectionError):
            return False
        if len(body) >= 21:
            up, rx, tx, txf, rxd, qf = struct.unpack("<IIIIIB", body[:21])
            st = self._st
            st.uptime_s, st.tx, st.tx_fail, st.rx_drop, st.queue_free = up, tx, txf, rxd, qf
            st.extra["bridge_rx"] = rx
        self._last_pong = time.monotonic()
        return True

    async def tx(self, dst: bytes, data: bytes) -> int:
        if self._ser is None:
            return TX_ERROR
        try:
            body = await self._request(T_TX, bytes(dst) + data, T_TX_RESULT, 1.0)
        except (TimeoutError, ConnectionError):
            return TX_ERROR
        return body[0] if body else TX_ERROR

    async def set_channel(self, ch: int) -> bool:
        self.rf_channel = ch
        if self._ser is None:
            return False
        try:
            body = await self._request(T_SET_CHANNEL, bytes([ch]), T_ACK, 1.0)
        except (TimeoutError, ConnectionError):
            return False
        self._st.rf_channel = ch
        return bool(body) and body[0] == 0

    def stats(self) -> BridgeStats:
        return self._st
