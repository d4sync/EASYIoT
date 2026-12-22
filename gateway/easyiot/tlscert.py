"""Self-signed TLS certificate for the HTTPS port.

Browsers only allow the microphone (getUserMedia) on secure origins, so the web UI is
also served over HTTPS (default port 8443) with a self-signed certificate. The user
accepts the browser warning once per device. The certificate is regenerated when the
Pi's LAN IP is no longer listed in it.
"""

from __future__ import annotations

import datetime as dt
import ipaddress
import logging
import socket
from pathlib import Path

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID

log = logging.getLogger(__name__)


def local_ips() -> list[str]:
    ips = {"127.0.0.1"}
    try:  # IP of the default route; UDP connect sends no packet
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("10.255.255.255", 1))
        ips.add(s.getsockname()[0])
        s.close()
    except OSError:
        pass
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ips.add(info[4][0])
    except OSError:
        pass
    return sorted(ips)


def _cert_ips(path: Path) -> set[str]:
    try:
        cert = x509.load_pem_x509_certificate(path.read_bytes())
        san = cert.extensions.get_extension_for_class(x509.SubjectAlternativeName).value
        return {str(ip) for ip in san.get_values_for_type(x509.IPAddress)}
    except Exception:  # noqa: BLE001
        return set()


def ensure_self_signed(data_dir: Path) -> tuple[Path, Path]:
    tls = data_dir / "tls"
    tls.mkdir(parents=True, exist_ok=True)
    cert_p, key_p = tls / "cert.pem", tls / "key.pem"
    ips = local_ips()
    if cert_p.exists() and key_p.exists() and set(ips) <= _cert_ips(cert_p):
        return cert_p, key_p
    host = socket.gethostname()
    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, f"EASYIoT gateway {host}")])
    san = [x509.DNSName("localhost"), x509.DNSName(host), x509.DNSName(f"{host}.local")]
    san += [x509.IPAddress(ipaddress.ip_address(ip)) for ip in ips]
    now = dt.datetime.now(dt.UTC)
    cert = (
        x509.CertificateBuilder()
        .subject_name(name).issuer_name(name).public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - dt.timedelta(days=1))
        .not_valid_after(now + dt.timedelta(days=3650))
        .add_extension(x509.SubjectAlternativeName(san), critical=False)
        .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
        .sign(key, hashes.SHA256())
    )
    key_p.write_bytes(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                        serialization.NoEncryption()))
    key_p.chmod(0o600)
    cert_p.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    log.info("generated self-signed TLS certificate for %s", ", ".join(ips))
    return cert_p, key_p
