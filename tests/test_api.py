"""Tests for the shared demo API (server/demo.py) and Vercel entrypoint (api/index.py)."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from api.index import app as vercel_app
from whosenoise.scenes import SCENES

ROOT = Path(__file__).resolve().parent.parent
VALID_VERDICTS = {"club_a", "club_b", "both", "other", "cant_tell", "quiet"}


def _strict_json_loads(raw_text: str):
    """Parse JSON while forbidding NaN, Infinity, and -Infinity."""

    def _reject_constant(token: str):
        raise ValueError(f"Non-standard JSON constant encountered: {token}")

    return json.loads(raw_text, parse_constant=_reject_constant)


@pytest.fixture(scope="module")
def client() -> TestClient:
    return TestClient(vercel_app)


def test_health_vercel_is_demo_only(client: TestClient) -> None:
    resp = client.get("/api/health")
    assert resp.status_code == 200
    assert resp.json() == {"ok": True, "live": False}

    # Live endpoints must never be mounted on the Vercel demo app.
    assert client.get("/api/live/state").status_code == 404
    assert client.get("/api/time").status_code == 404
    assert client.post("/api/live/chunk?role=home", content=b"x").status_code == 404


@pytest.mark.parametrize("scene", sorted(SCENES))
def test_demo_contract_all_scenes(client: TestClient, scene: str) -> None:
    resp = client.get("/api/demo", params={"scene": scene, "t": 0})
    assert resp.status_code == 200
    assert "public" in resp.headers.get("cache-control", "")
    assert "max-age=3600" in resp.headers.get("cache-control", "")

    data = _strict_json_loads(resp.text)
    assert data["scene"] == scene
    assert isinstance(data["a"], int) and 0 <= data["a"] <= 100
    assert isinstance(data["b"], int) and 0 <= data["b"] <= 100
    assert data["t"] == 0
    assert isinstance(data["compute_ms"], (int, float)) and data["compute_ms"] >= 0

    # Truth structure
    truth = data["truth"]
    assert "home_db" in truth
    for key in ("club_a", "club_b", "other"):
        assert key in truth
        assert "db" in truth[key] and "share" in truth[key]

    # SplitResult contract
    result = data["result"]
    assert result["verdict"] in VALID_VERDICTS
    assert result["reason"] is None or isinstance(result["reason"], str)
    assert isinstance(result["home_db"], (int, float))
    assert isinstance(result["similarity"], (int, float))
    assert result["window_s"] == 8.0
    assert "db" in result["clubs_together"] and "share" in result["clubs_together"]

    sources = result["sources"]
    for name in ("club_a", "club_b", "other"):
        assert name in sources
        assert "db" in sources[name]
        assert "share" in sources[name]
        assert isinstance(sources[name]["heard"], bool)

    if result["verdict"] == "cant_tell":
        assert sources["club_a"]["db"] is None
        assert sources["club_a"]["share"] is None
        assert sources["club_b"]["db"] is None
        assert sources["club_b"]["share"] is None
    else:
        shares = [
            sources["club_a"]["share"],
            sources["club_b"]["share"],
            sources["other"]["share"],
        ]
        assert all(isinstance(s, (int, float)) and 0.0 <= s <= 1.0 for s in shares)
        assert sum(shares) == pytest.approx(1.0, abs=0.02)

    # Waves contract: 120 plain floats in [0, 1] per channel
    waves = data["waves"]
    for ch in ("home", "club_a", "club_b"):
        arr = waves[ch]
        assert isinstance(arr, list)
        assert len(arr) == 120
        assert all(type(v) is float and 0.0 <= v <= 1.0 for v in arr)

    # Expected high-level verdicts for default scene configs
    if scene == "a_louder":
        assert result["verdict"] == "club_a"
    elif scene == "b_louder":
        assert result["verdict"] == "club_b"
    elif scene == "same_song":
        assert result["verdict"] == "cant_tell"
    elif scene == "one_off":
        assert result["verdict"] == "club_a"
        assert sources["club_b"]["heard"] is False
        assert truth["club_b"]["db"] is None


def test_demo_determinism_and_seed_independent_of_sliders(client: TestClient) -> None:
    r1 = client.get("/api/demo", params={"scene": "a_louder", "a": 80, "b": 50, "t": 42})
    r2 = client.get("/api/demo", params={"scene": "a_louder", "a": 80, "b": 50, "t": 42})
    assert r1.status_code == 200 and r2.status_code == 200
    d1, d2 = r1.json(), r2.json()
    assert d1["truth"] == d2["truth"]
    assert d1["result"] == d2["result"]
    assert d1["waves"] == d2["waves"]

    # Moving slider a/b with same scene and t keeps the same underlying club songs
    # (normalised per-channel club envelopes stay identical).
    r3 = client.get("/api/demo", params={"scene": "a_louder", "a": 45, "b": 85, "t": 42})
    assert r3.status_code == 200
    d3 = r3.json()
    assert d3["waves"]["club_a"] == d1["waves"]["club_a"]
    assert d3["waves"]["club_b"] == d1["waves"]["club_b"]

    # Different tick t produces different songs.
    r4 = client.get("/api/demo", params={"scene": "a_louder", "a": 80, "b": 50, "t": 43})
    assert r4.status_code == 200
    assert r4.json()["waves"]["club_a"] != d1["waves"]["club_a"]


@pytest.mark.parametrize(
    "params",
    [
        {"scene": "unknown_scene"},
        {"scene": ""},
        {"scene": "a_louder", "a": -1},
        {"scene": "a_louder", "a": 101},
        {"scene": "a_louder", "a": "loud"},
        {"scene": "a_louder", "a": 50.5},
        {"scene": "a_louder", "b": -5},
        {"scene": "a_louder", "b": 101},
        {"scene": "a_louder", "t": -1},
        {"scene": "a_louder", "t": 1_000_001},
        {"scene": "a_louder", "t": 1.5},
    ],
)
def test_demo_bad_inputs_return_422(client: TestClient, params: dict) -> None:
    resp = client.get("/api/demo", params=params)
    assert resp.status_code == 422


def test_vercel_deployment_files() -> None:
    reqs = [
        line.strip().split(">=")[0].split("==")[0].lower()
        for line in (ROOT / "requirements.txt").read_text().splitlines()
        if line.strip() and not line.strip().startswith("#")
    ]
    assert set(reqs) == {"numpy", "scipy", "fastapi"}

    cfg = json.loads((ROOT / "vercel.json").read_text())
    assert cfg["installCommand"] == "npm --prefix web ci"
    assert cfg["buildCommand"] == "npm --prefix web run build"
    assert cfg["outputDirectory"] == "web/dist"
    assert cfg["regions"] == ["bom1"]
    fn_cfg = cfg["functions"]["api/index.py"]
    assert cfg["framework"] is None  # the FastAPI preset skips the Python install and breaks the API
    assert 5 <= fn_cfg["maxDuration"] <= 60
    assert "web" in fn_cfg["excludeFiles"]
    assert "tests" in fn_cfg["excludeFiles"]
    assert "docs" in fn_cfg["excludeFiles"]

    rewrites = cfg["rewrites"]
    assert any(r["source"] == "/api/(.*)" and r["destination"] == "/api/index.py" for r in rewrites)
    assert any(r["destination"] == "/index.html" for r in rewrites)
