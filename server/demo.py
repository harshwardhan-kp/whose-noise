"""Shared demo API router used by both Vercel (live=False) and the laptop server (live=True)."""

from __future__ import annotations

import hashlib
import math
import time
from typing import Any

import numpy as np
from fastapi import APIRouter, HTTPException, Query
from fastapi.responses import JSONResponse

WAVE_POINTS = 120
DEMO_SECONDS = 8.0

_DEFAULT_VOLS: dict[str, tuple[int, int]] = {
    "a_louder": (80, 60),
    "b_louder": (60, 80),
    "same_song": (75, 75),
    "one_off": (80, 0),
}


def derive_seed(scene: str, t: int) -> int:
    """Derive a deterministic 31-bit non-negative seed from scene and tick t only."""
    digest = hashlib.blake2b(f"{scene}:{t}".encode("utf-8"), digest_size=4).digest()
    return int.from_bytes(digest, "little") & 0x7FFFFFFF


def peak_envelope(signal: np.ndarray | None, n_points: int = WAVE_POINTS) -> list[float]:
    """Compute an n_points peak envelope normalised per channel into plain floats in [0, 1]."""
    if signal is None:
        return [0.0] * n_points
    x = np.asarray(signal, dtype=np.float64).ravel()
    if x.size == 0:
        return [0.0] * n_points

    x = np.nan_to_num(x, nan=0.0, posinf=0.0, neginf=0.0)
    abs_x = np.abs(x)

    edges = np.linspace(0, abs_x.size, n_points + 1, dtype=int)
    peaks = np.zeros(n_points, dtype=np.float64)
    for i in range(n_points):
        lo = edges[i]
        hi = edges[i + 1]
        if hi > lo:
            peaks[i] = float(abs_x[lo:hi].max())

    peak_max = float(peaks.max()) if peaks.size else 0.0
    if peak_max > 1e-12:
        peaks = np.clip(peaks / peak_max, 0.0, 1.0)
    else:
        peaks.fill(0.0)

    return [round(float(v), 4) for v in peaks]


def sanitize_json(obj: Any) -> Any:
    """Recursively convert numpy types and eliminate NaN/Inf for strict JSON serialization."""
    if obj is None or isinstance(obj, (bool, str, int)):
        return obj
    if isinstance(obj, np.bool_):
        return bool(obj)
    if isinstance(obj, np.integer):
        return int(obj)
    if isinstance(obj, (float, np.floating)):
        val = float(obj)
        return val if math.isfinite(val) else None
    if isinstance(obj, dict):
        return {str(k): sanitize_json(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple)):
        return [sanitize_json(v) for v in obj]
    if isinstance(obj, np.ndarray):
        return [sanitize_json(v) for v in obj.tolist()]
    return obj


def create_demo_router(*, live: bool = False) -> APIRouter:
    """Build the shared demo APIRouter with /api/health and /api/demo."""
    router = APIRouter()

    @router.get("/api/health")
    def get_health() -> dict[str, bool]:
        return {"ok": True, "live": live}

    @router.get("/api/demo")
    def get_demo(
        scene: str = Query(default="a_louder"),
        a: int | None = Query(default=None, ge=0, le=100),
        b: int | None = Query(default=None, ge=0, le=100),
        t: int = Query(default=0, ge=0, le=1_000_000),
    ) -> JSONResponse:
        from whosenoise.scenes import SCENES, make_scene
        from whosenoise.split import FS, split

        if scene not in SCENES:
            raise HTTPException(
                status_code=422,
                detail=f"Unknown scene '{scene}'. Expected one of: {sorted(SCENES)}",
            )

        t0 = time.perf_counter()
        seed = derive_seed(scene, t)
        sc = make_scene(scene, vol_a=a, vol_b=b, seed=seed, seconds=DEMO_SECONDS)
        result = split(sc.home, sc.club_a, sc.club_b, fs=FS)
        waves = {
            "home": peak_envelope(sc.home, WAVE_POINTS),
            "club_a": peak_envelope(sc.club_a, WAVE_POINTS),
            "club_b": peak_envelope(sc.club_b, WAVE_POINTS),
        }
        compute_ms = max(0, int(round((time.perf_counter() - t0) * 1000.0)))

        default_a, default_b = _DEFAULT_VOLS.get(scene, (80, 50))
        eff_a = a if a is not None else int(getattr(sc, "vol_a", default_a))
        eff_b = b if b is not None else int(getattr(sc, "vol_b", default_b))

        payload = sanitize_json(
            {
                "scene": scene,
                "a": eff_a,
                "b": eff_b,
                "t": t,
                "truth": sc.truth,
                "result": result,
                "waves": waves,
                "compute_ms": compute_ms,
            }
        )
        return JSONResponse(
            content=payload,
            headers={"Cache-Control": "public, max-age=3600"},
        )

    return router


router = create_demo_router(live=False)
