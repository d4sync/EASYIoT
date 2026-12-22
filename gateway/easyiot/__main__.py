"""CLI entry point.

  python -m easyiot run [--config gateway.toml] [--sim N]
  python -m easyiot create-admin --config gateway.toml <username>
  python -m easyiot ports            # list serial ports that look like a bridge
"""

from __future__ import annotations

import argparse
import asyncio
import getpass
import logging
import signal
import sys

from .config import load_config


def _setup_logging(level: str) -> None:
    logging.basicConfig(level=getattr(logging, level.upper(), logging.INFO),
                        format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    logging.getLogger("uvicorn.access").setLevel(logging.WARNING)


async def _run(cfg) -> None:  # noqa: ANN001
    import uvicorn

    from .api.app import create_app
    from .gateway import Gateway

    gw = Gateway(cfg)
    await gw.start()
    app = create_app(gw)
    servers = [uvicorn.Server(uvicorn.Config(app, host=cfg.http_host, port=cfg.http_port,
                                             log_level="warning", ws_ping_interval=20))]
    log = logging.getLogger("easyiot")
    log.info("web UI: http://%s:%d", cfg.http_host, cfg.http_port)
    if cfg.https_port:
        # HTTPS (self-signed) so phones/laptops may use the microphone for Violet
        from .tlscert import ensure_self_signed

        cert, key = ensure_self_signed(cfg.data_path)
        servers.append(uvicorn.Server(uvicorn.Config(
            app, host=cfg.http_host, port=cfg.https_port, log_level="warning", ws_ping_interval=20,
            ssl_certfile=str(cert), ssl_keyfile=str(key))))
        log.info("web UI (HTTPS, needed for the mic): https://%s:%d", cfg.http_host, cfg.https_port)
    loop = asyncio.get_running_loop()
    stop = asyncio.Event()
    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, stop.set)
        except (NotImplementedError, RuntimeError):
            pass  # Windows
    tasks = [asyncio.create_task(s.serve()) for s in servers]
    try:
        await asyncio.wait([*tasks, asyncio.create_task(stop.wait())],
                           return_when=asyncio.FIRST_COMPLETED)
    finally:
        for s in servers:
            s.should_exit = True
        await gw.stop()


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="easyiot")
    sub = ap.add_subparsers(dest="cmd")
    r = sub.add_parser("run", help="run the gateway daemon")
    r.add_argument("--config", "-c")
    r.add_argument("--sim", type=int, help="simulate N virtual nodes (no hardware)")
    r.add_argument("--port", type=int)
    r.add_argument("--data-dir")
    a = sub.add_parser("create-admin", help="create/replace the web admin account")
    a.add_argument("--config", "-c")
    a.add_argument("username")
    sub.add_parser("ports", help="list serial ports that look like an ESP32-S3 bridge")
    args = ap.parse_args(argv)

    if args.cmd in (None, "run"):
        cfg = load_config(getattr(args, "config", None))
        if getattr(args, "sim", None):
            cfg.sim.enabled = True
            cfg.sim.nodes = args.sim
        if getattr(args, "port", None):
            cfg.http_port = args.port
        if getattr(args, "data_dir", None):
            cfg.data_dir = args.data_dir
        _setup_logging(cfg.log_level)
        try:
            asyncio.run(_run(cfg))
        except KeyboardInterrupt:
            pass
        return 0
    if args.cmd == "create-admin":
        from .api.auth import Auth
        from .storage.db import ConfigDB

        cfg = load_config(args.config)
        cfg.data_path.mkdir(parents=True, exist_ok=True)
        pw = getpass.getpass("Mật khẩu mới: ")
        Auth(ConfigDB(cfg.data_path / "config.db"), cfg.trust_localhost).create_user(args.username, pw)
        print("OK")
        return 0
    if args.cmd == "ports":
        from serial.tools import list_ports

        for p in list_ports.comports():
            tag = " <- bridge?" if (p.vid, p.pid) == (0x303A, 0x1001) else ""
            print(f"{p.device}\t{p.vid and hex(p.vid)}:{p.pid and hex(p.pid)}\t{p.description}{tag}")
        return 0
    return 1


if __name__ == "__main__":
    sys.exit(main())
