"""Vercel serverless entrypoint for the demo-only API."""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from fastapi import FastAPI  # noqa: E402
from server.demo import create_demo_router  # noqa: E402

app = FastAPI(title="Whose noise")
app.include_router(create_demo_router(live=False))
