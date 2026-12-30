"""CLI entrypoint for `python -m server` (laptop live server)."""

from __future__ import annotations

import argparse
from pathlib import Path

import uvicorn

from server.certs import ensure_self_signed_cert, get_lan_ips
from server.live import create_live_app

ROOT = Path(__file__).resolve().parent.parent
CERT_DIR = ROOT / "certs"


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python -m server",
        description="Run the Whose noise laptop live server (HTTPS by default).",
    )
    parser.add_argument(
        "--http",
        action="store_true",
        help="Serve plain HTTP on 127.0.0.1:8000 (for local dev or behind a tunnel).",
    )
    parser.add_argument(
        "--port",
        type=int,
        default=None,
        help="Port to listen on (defaults to 8443 for HTTPS, 8000 for --http).",
    )
    return parser


def main(argv: list[str] | None = None) -> None:
    args = build_parser().parse_args(argv)

    if args.http:
        host = "127.0.0.1"
        port = args.port if args.port is not None else 8000
        urls = [f"http://{host}:{port}"]
        ssl_certfile: str | None = None
        ssl_keyfile: str | None = None
    else:
        host = "0.0.0.0"
        port = args.port if args.port is not None else 8443
        lan_ips = get_lan_ips()
        cert_path, key_path = ensure_self_signed_cert(CERT_DIR, lan_ips=lan_ips)
        ssl_certfile = str(cert_path)
        ssl_keyfile = str(key_path)
        urls = [f"https://{ip}:{port}" for ip in lan_ips] or [f"https://127.0.0.1:{port}"]

    app = create_live_app(urls=urls)

    print("Whose noise live server")
    print("Open on your laptop and phones:")
    for url in urls:
        print(f"  {url}")
    if not args.http:
        print("  (First visit on each phone: accept the self-signed certificate warning.)")

    uvicorn.run(
        app,
        host=host,
        port=port,
        ssl_certfile=ssl_certfile,
        ssl_keyfile=ssl_keyfile,
        access_log=False,
        log_level="warning",
    )


if __name__ == "__main__":
    main()
