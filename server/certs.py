"""Self-signed TLS certificate management and LAN IP discovery for the laptop live server."""

from __future__ import annotations

import datetime as dt
import ipaddress
import os
import socket
from pathlib import Path

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID

CERT_VALIDITY_DAYS = 365
RENEW_BEFORE_DAYS = 1


def _is_usable_lan_ipv4(ip_str: str) -> bool:
    try:
        addr = ipaddress.IPv4Address(ip_str)
    except ValueError:
        return False
    return not (addr.is_loopback or addr.is_link_local or addr.is_unspecified or addr.is_multicast)


def get_lan_ips() -> list[str]:
    """Return current non-loopback IPv4 LAN addresses, primary interface first."""
    ips: list[str] = []

    def _add(candidate: str) -> None:
        if _is_usable_lan_ipv4(candidate) and candidate not in ips:
            ips.append(candidate)

    for probe in (("8.8.8.8", 80), ("10.255.255.255", 1)):
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            sock.connect(probe)
            _add(sock.getsockname()[0])
        except OSError:
            pass
        finally:
            sock.close()

    hostname = socket.gethostname()
    for name in (hostname, f"{hostname}.local"):
        try:
            for info in socket.getaddrinfo(name, None, socket.AF_INET):
                _add(info[4][0])
        except OSError:
            pass

    return ips


def _desired_ip_set(lan_ips: list[str]) -> set[ipaddress.IPv4Address | ipaddress.IPv6Address]:
    out: set[ipaddress.IPv4Address | ipaddress.IPv6Address] = {ipaddress.ip_address("127.0.0.1")}
    for ip_str in lan_ips:
        try:
            out.add(ipaddress.ip_address(ip_str))
        except ValueError:
            continue
    return out


def _cert_matches(
    cert_path: Path,
    key_path: Path,
    desired_ips: set[ipaddress.IPv4Address | ipaddress.IPv6Address],
    now: dt.datetime,
) -> bool:
    if not (cert_path.is_file() and key_path.is_file()):
        return False
    try:
        cert = x509.load_pem_x509_certificate(cert_path.read_bytes())
        # Verify key is readable PEM
        serialization.load_pem_private_key(key_path.read_bytes(), password=None)
    except Exception:
        return False

    not_before = cert.not_valid_before_utc
    not_after = cert.not_valid_after_utc
    if not_before > now or not_after <= now + dt.timedelta(days=RENEW_BEFORE_DAYS):
        return False

    try:
        san = cert.extensions.get_extension_for_class(x509.SubjectAlternativeName).value
    except x509.ExtensionNotFound:
        return False

    dns_names = set(san.get_values_for_type(x509.DNSName))
    ip_addrs = set(san.get_values_for_type(x509.IPAddress))
    return "localhost" in dns_names and ip_addrs == desired_ips


def ensure_self_signed_cert(
    cert_dir: Path,
    lan_ips: list[str] | None = None,
    *,
    now: dt.datetime | None = None,
) -> tuple[Path, Path]:
    """Ensure a valid self-signed cert/key pair exists in cert_dir for localhost + LAN IPs.

    Regenerates automatically if the LAN IP set changes or the certificate is expired/near expiry.
    Key file permissions are strictly set to 0600.
    """
    if lan_ips is None:
        lan_ips = get_lan_ips()
    if now is None:
        now = dt.datetime.now(dt.timezone.utc)

    cert_dir.mkdir(parents=True, exist_ok=True)
    cert_path = cert_dir / "server.crt"
    key_path = cert_dir / "server.key"
    desired_ips = _desired_ip_set(lan_ips)

    if _cert_matches(cert_path, key_path, desired_ips, now):
        os.chmod(key_path, 0o600)
        return cert_path, key_path

    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)

    subject = issuer = x509.Name(
        [
            x509.NameAttribute(NameOID.COMMON_NAME, "whose-noise.local"),
        ]
    )

    san_entries: list[x509.GeneralName] = [x509.DNSName("localhost")]
    for addr in sorted(desired_ips, key=str):
        san_entries.append(x509.IPAddress(addr))

    cert = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(issuer)
        .public_key(private_key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - dt.timedelta(minutes=5))
        .not_valid_after(now + dt.timedelta(days=CERT_VALIDITY_DAYS))
        .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
        .add_extension(
            x509.KeyUsage(
                digital_signature=True,
                content_commitment=False,
                key_encipherment=True,
                data_encipherment=False,
                key_agreement=False,
                key_cert_sign=False,
                crl_sign=False,
                encipher_only=False,
                decipher_only=False,
            ),
            critical=True,
        )
        .add_extension(
            x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]),
            critical=False,
        )
        .add_extension(x509.SubjectAlternativeName(san_entries), critical=False)
        .sign(private_key=private_key, algorithm=hashes.SHA256())
    )

    key_pem = private_key.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.TraditionalOpenSSL,
        encryption_algorithm=serialization.NoEncryption(),
    )
    cert_pem = cert.public_bytes(serialization.Encoding.PEM)

    # Create/truncate key file with mode 0600 atomically so it is never world-readable.
    fd = os.open(str(key_path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.write(fd, key_pem)
    finally:
        os.close(fd)
    os.chmod(key_path, 0o600)

    cert_path.write_bytes(cert_pem)
    return cert_path, key_path
