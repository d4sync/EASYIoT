"""Gateway configuration file (TOML), spec §10.5.

Device configuration (nodes, channels, entities) is NOT here: it lives in config.db
and is edited through the web UI.
"""

from __future__ import annotations

import tomllib
from dataclasses import dataclass, field
from pathlib import Path


@dataclass
class BridgeCfg:
    port: str = "auto"  # "auto" = first device with VID 303a / PID 1001
    rf_channel: int = 1
    long_range: bool = False


@dataclass
class SimCfg:
    enabled: bool = False  # use FakeBridge + virtual nodes instead of real hardware
    nodes: int = 3
    loss: float = 0.02
    autopair: bool = True  # sim only: queue the virtual nodes' MACs for pairing at start


@dataclass
class Config:
    bridges: list[BridgeCfg] = field(default_factory=lambda: [BridgeCfg()])
    pairing_window_s: int = 600
    data_dir: str = "./data"
    hot_raw_hours: int = 48
    archive_quota_gb: float = 0.0
    flush_interval_s: float = 2.0
    http_host: str = "0.0.0.0"
    http_port: int = 8080
    https_port: int = 8443  # 0 = disabled; HTTPS is required for the microphone
    trust_localhost: bool = True
    display_tz: str = "Asia/Ho_Chi_Minh"
    protocol_dir: str | None = None
    log_level: str = "INFO"
    sim: SimCfg = field(default_factory=SimCfg)

    @property
    def data_path(self) -> Path:
        return Path(self.data_dir)


def load_config(path: str | None) -> Config:
    cfg = Config()
    if not path:
        return cfg
    raw = tomllib.loads(Path(path).read_text(encoding="utf-8"))
    if "bridges" in raw:
        cfg.bridges = [BridgeCfg(**b) for b in raw["bridges"]]
    cfg.pairing_window_s = raw.get("pairing", {}).get("window_s", cfg.pairing_window_s)
    st = raw.get("storage", {})
    cfg.data_dir = st.get("data_dir", cfg.data_dir)
    cfg.hot_raw_hours = st.get("hot_raw_hours", cfg.hot_raw_hours)
    cfg.archive_quota_gb = st.get("archive_quota_gb", cfg.archive_quota_gb)
    cfg.flush_interval_s = st.get("flush_interval_s", cfg.flush_interval_s)
    http = raw.get("http", {})
    cfg.http_host = http.get("host", cfg.http_host)
    cfg.http_port = http.get("port", cfg.http_port)
    cfg.https_port = http.get("https_port", cfg.https_port)
    cfg.trust_localhost = http.get("trust_localhost", cfg.trust_localhost)
    cfg.display_tz = raw.get("time", {}).get("display_tz", cfg.display_tz)
    cfg.protocol_dir = raw.get("protocol_dir", cfg.protocol_dir)
    cfg.log_level = raw.get("log_level", cfg.log_level)
    if "sim" in raw:
        cfg.sim = SimCfg(**raw["sim"])
    return cfg
