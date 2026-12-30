"""Tests for the laptop live server (server/live.py and server/certs.py)."""

from __future__ import annotations

import asyncio
import datetime as dt
import json
import math
import os
import stat
import struct
import time
from pathlib import Path

import numpy as np
import pytest
from cryptography import x509
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from server.certs import ensure_self_signed_cert
from server.live import (
    CHUNK_BYTES,
    CHUNK_MS,
    CHUNK_SAMPLES,
    FS,
    HEADER_STRUCT,
    MAX_POST_BODY_BYTES,
    RoleBuffer,
    create_live_app,
)
from whosenoise.scenes import make_scene

ROOT = Path(__file__).resolve().parent.parent


class FakeClock:
    """Deterministic injectable millisecond clock."""

    def __init__(self, start_ms: float = 1_700_000_000_000.0) -> None:
        self.t_ms = float(start_ms)

    def __call__(self) -> float:
        return self.t_ms

    def advance(self, delta_ms: float) -> float:
        self.t_ms += float(delta_ms)
        return self.t_ms


def encode_chunk(t_ms: float, seq: int, samples: np.ndarray) -> bytes:
    """Encode 1600 float64 [-1, 1] samples into the 3212-byte wire format."""
    assert len(samples) == CHUNK_SAMPLES
    pcm = np.clip(np.round(samples * 32767.0), -32768, 32767).astype("<i2")
    return HEADER_STRUCT.pack(float(t_ms), int(seq)) + pcm.tobytes()


def slice_chunks(signal: np.ndarray) -> list[np.ndarray]:
    n_chunks = len(signal) // CHUNK_SAMPLES
    return [signal[i * CHUNK_SAMPLES : (i + 1) * CHUNK_SAMPLES] for i in range(n_chunks)]


def strict_json_loads(raw_text: str):
    def _reject(token: str):
        raise ValueError(f"Invalid JSON constant: {token}")

    return json.loads(raw_text, parse_constant=_reject)


def snapshot_project_files(root: Path) -> dict[str, tuple[int, int]]:
    """Capture (size, mtime_ns) of all non-cache project files to prove zero disk writes."""
    ignore_dirs = {".git", ".venv", ".pytest_cache", "__pycache__", "node_modules", ".gemini"}
    snap: dict[str, tuple[int, int]] = {}
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in ignore_dirs]
        for fname in filenames:
            if fname.endswith(".pyc"):
                continue
            p = Path(dirpath) / fname
            try:
                st = p.stat()
                snap[str(p)] = (st.st_size, st.st_mtime_ns)
            except OSError:
                continue
    return snap


def test_live_health_time_info_and_initial_state() -> None:
    clock = FakeClock(1_700_000_010_000.0)
    app = create_live_app(
        urls=["https://192.168.1.5:8443"],
        clock=clock,
        enable_background_loop=False,
    )
    with TestClient(app) as client:
        assert client.get("/api/health").json() == {"ok": True, "live": True}
        assert client.get("/api/time").json() == {"t": clock.t_ms}
        assert client.get("/api/live/info").json() == {"urls": ["https://192.168.1.5:8443"]}

        state = client.get("/api/live/state").json()
        assert state["result"] is None
        assert state["history"] == []
        assert isinstance(state["waiting"], str) and len(state["waiting"]) > 0
        for role in ("home", "club_a", "club_b"):
            assert state["roles"][role] == {"connected": False, "level_db": None}


def test_ws_ping_pong_and_origin_enforcement() -> None:
    clock = FakeClock(1_700_000_000_000.0)
    app = create_live_app(clock=clock, enable_background_loop=False)
    with TestClient(app) as client:
        # Same-host origin is allowed.
        with client.websocket_connect(
            "/ws/record?role=home&client=c1",
            headers={"Origin": "http://testserver"},
        ) as ws:
            ws.send_json({"type": "ping", "t0": 1234.5})
            pong = ws.receive_json()
            assert pong == {"type": "pong", "t0": 1234.5, "t": clock.t_ms}

        # Different-host origin is rejected.
        with pytest.raises(WebSocketDisconnect):
            with client.websocket_connect(
                "/ws/record?role=home&client=c2",
                headers={"Origin": "https://evil.example"},
            ):
                pass

        # Unknown role is rejected.
        with pytest.raises(WebSocketDisconnect):
            with client.websocket_connect("/ws/record?role=dj&client=c3"):
                pass


def test_ws_streaming_make_scene_staleness_silence_and_no_disk_writes() -> None:
    before_files = snapshot_project_files(ROOT)

    clock = FakeClock(1_700_000_000_000.0)
    app = create_live_app(clock=clock, enable_background_loop=False)
    scene = make_scene("a_louder", vol_a=85, vol_b=40, seed=7, seconds=8.0)

    home_chunks = slice_chunks(scene.home)
    a_chunks = slice_chunks(scene.club_a)
    b_chunks = slice_chunks(scene.club_b)
    assert len(home_chunks) == 40

    t0 = clock.t_ms
    with TestClient(app) as client:
        with (
            client.websocket_connect("/ws/record?role=home&client=h1") as ws_h,
            client.websocket_connect("/ws/record?role=club_a&client=a1") as ws_a,
            client.websocket_connect("/ws/record?role=club_b&client=b1") as ws_b,
        ):
            for seq in range(40):
                chunk_t = t0 + seq * CHUNK_MS
                clock.t_ms = chunk_t + CHUNK_MS

                ws_h.send_bytes(encode_chunk(chunk_t, seq, home_chunks[seq]))
                assert ws_h.receive_json() == {"type": "ack", "seq": seq}

                ws_a.send_bytes(encode_chunk(chunk_t, seq, a_chunks[seq]))
                assert ws_a.receive_json() == {"type": "ack", "seq": seq}

                ws_b.send_bytes(encode_chunk(chunk_t, seq, b_chunks[seq]))
                assert ws_b.receive_json() == {"type": "ack", "seq": seq}

                if seq == 14:
                    # 3 s buffered -> 5 s remaining
                    mid = client.get("/api/live/state").json()
                    assert mid["result"] is None
                    assert mid["waiting"] == "Listening. First result in 5 s."

            # Run split step directly without waiting in real time.
            res = asyncio.run(app.state.engine.step())
            assert res is not None
            assert res["verdict"] == "club_a"

            resp = client.get("/api/live/state")
            assert resp.status_code == 200
            state = strict_json_loads(resp.text)
            assert state["waiting"] is None
            assert state["result"]["verdict"] == "club_a"
            assert len(state["history"]) == 1
            hist = state["history"][0]
            assert hist["verdict"] == "club_a"
            assert set(hist.keys()) == {"t", "verdict", "home_db", "club_a", "club_b", "other"}
            for role in ("home", "club_a", "club_b"):
                assert state["roles"][role]["connected"] is True
                assert isinstance(state["roles"][role]["level_db"], (int, float))

        # After 10.5 s without a new split, result becomes null.
        clock.advance(10_500.0)
        stale_state = client.get("/api/live/state").json()
        assert stale_state["result"] is None

        # After > 15 s silence on the network, all buffers are wiped.
        clock.advance(5_000.0)
        silent_state = client.get("/api/live/state").json()
        for role in ("home", "club_a", "club_b"):
            assert silent_state["roles"][role]["connected"] is False
            buf = app.state.engine.roles[role].buffer
            assert not buf.has_audio
            assert np.all(buf.buf == 0.0)

    after_files = snapshot_project_files(ROOT)
    assert after_files == before_files


def test_post_streaming_make_scene_and_reset() -> None:
    clock = FakeClock(1_700_000_100_000.0)
    app = create_live_app(clock=clock, enable_background_loop=False)
    scene = make_scene("b_louder", vol_a=40, vol_b=85, seed=11, seconds=8.0)

    home_chunks = slice_chunks(scene.home)
    a_chunks = slice_chunks(scene.club_a)
    b_chunks = slice_chunks(scene.club_b)
    t0 = clock.t_ms

    with TestClient(app) as client:
        for seq in range(40):
            chunk_t = t0 + seq * CHUNK_MS
            clock.t_ms = chunk_t + CHUNK_MS
            for role, cid, samples in (
                ("home", "post-h", home_chunks[seq]),
                ("club_a", "post-a", a_chunks[seq]),
                ("club_b", "post-b", b_chunks[seq]),
            ):
                r = client.post(
                    f"/api/live/chunk?role={role}&client={cid}",
                    content=encode_chunk(chunk_t, seq, samples),
                )
                assert r.status_code == 200
                assert r.json() == {"ok": True, "seq": seq}

        res = asyncio.run(app.state.engine.step())
        assert res is not None
        assert res["verdict"] == "club_b"

        state = strict_json_loads(client.get("/api/live/state").text)
        assert state["result"]["verdict"] == "club_b"
        assert len(state["history"]) == 1

        # Reset wipes audio and history.
        assert client.post("/api/live/reset").json() == {"ok": True}
        after = client.get("/api/live/state").json()
        assert after["result"] is None
        assert after["history"] == []
        for role in ("home", "club_a", "club_b"):
            buf = app.state.engine.roles[role].buffer
            assert not buf.has_audio
            assert np.all(buf.buf == 0.0)


def test_out_of_order_missing_duplicate_jitter_and_drift() -> None:
    # Unit-level verification of RoleBuffer placement rules.
    buf = RoleBuffer()
    t0 = 10_000.0

    c0 = np.full(CHUNK_SAMPLES, 0.1, dtype=np.float64)
    c1 = np.full(CHUNK_SAMPLES, 0.2, dtype=np.float64)
    c2 = np.full(CHUNK_SAMPLES, 0.3, dtype=np.float64)
    c4 = np.full(CHUNK_SAMPLES, 0.5, dtype=np.float64)

    # seq 0 establishes anchor at sample 80,000.
    assert buf.push(t0, 0, c0, t0) is True
    # seq 1 with +25 ms jitter (<= 60 ms) must stay at seq position, not shifted.
    assert buf.push(t0 + 225.0, 1, c1, t0 + 225.0) is True
    # Duplicate seq 1 with different samples is ignored.
    assert buf.push(t0 + 200.0, 1, np.full(CHUNK_SAMPLES, 0.9), t0 + 250.0) is False
    # Out-of-order: seq 4 arrives before seq 2, and seq 3 is missing forever (leaves zeros).
    assert buf.push(t0 + 800.0, 4, c4, t0 + 800.0) is True
    assert buf.push(t0 + 400.0, 2, c2, t0 + 400.0) is True

    start = int(round(t0 * FS / 1000.0))
    window = buf.read_window(start, start + 5 * CHUNK_SAMPLES)
    np.testing.assert_allclose(window[0:CHUNK_SAMPLES], 0.1)
    np.testing.assert_allclose(window[CHUNK_SAMPLES : 2 * CHUNK_SAMPLES], 0.2)
    np.testing.assert_allclose(window[2 * CHUNK_SAMPLES : 3 * CHUNK_SAMPLES], 0.3)
    np.testing.assert_allclose(window[3 * CHUNK_SAMPLES : 4 * CHUNK_SAMPLES], 0.0)
    np.testing.assert_allclose(window[4 * CHUNK_SAMPLES : 5 * CHUNK_SAMPLES], 0.5)

    # Drift > 60 ms re-anchors: seq 5 arrives with timestamp +100 ms ahead of expected.
    c5 = np.full(CHUNK_SAMPLES, 0.7, dtype=np.float64)
    assert buf.push(t0 + 1100.0, 5, c5, t0 + 1100.0) is True
    assert buf.anchor_seq == 5
    reanchored_start = int(round((t0 + 1100.0) * FS / 1000.0))
    assert buf.anchor_sample == reanchored_start
    gap = buf.read_window(start + 5 * CHUNK_SAMPLES, reanchored_start)
    np.testing.assert_allclose(gap, 0.0)
    placed = buf.read_window(reanchored_start, reanchored_start + CHUNK_SAMPLES)
    np.testing.assert_allclose(placed, 0.7)

    # End-to-end live run with out-of-order and missing chunks still splits accurately.
    clock = FakeClock(1_700_000_200_000.0)
    app = create_live_app(clock=clock, enable_background_loop=False)
    scene = make_scene("a_louder", vol_a=85, vol_b=35, seed=19, seconds=8.0)
    home_chunks = slice_chunks(scene.home)
    a_chunks = slice_chunks(scene.club_a)
    b_chunks = slice_chunks(scene.club_b)
    base_t = clock.t_ms

    # Swap every adjacent pair (out-of-order) and drop seq 10 and seq 25 on home.
    order = []
    for i in range(0, 40, 2):
        order.extend([i + 1, i])

    with TestClient(app) as client:
        for seq in order:
            chunk_t = base_t + seq * CHUNK_MS
            clock.t_ms = max(clock.t_ms, chunk_t + CHUNK_MS)
            if seq not in (10, 25):
                r = client.post(
                    "/api/live/chunk?role=home&client=h",
                    content=encode_chunk(chunk_t, seq, home_chunks[seq]),
                )
                assert r.status_code == 200
            for role, cid, arr in (("club_a", "a", a_chunks), ("club_b", "b", b_chunks)):
                r = client.post(
                    f"/api/live/chunk?role={role}&client={cid}",
                    content=encode_chunk(chunk_t, seq, arr[seq]),
                )
                assert r.status_code == 200

        res = asyncio.run(app.state.engine.step())
        assert res is not None
        assert res["verdict"] == "club_a"


def test_malformed_bodies_ws_and_post() -> None:
    clock = FakeClock(1_700_000_300_000.0)
    app = create_live_app(clock=clock, enable_background_loop=False)
    zeros = np.zeros(CHUNK_SAMPLES, dtype=np.float64)

    nan_chunk = struct.pack("<dI", math.nan, 0) + b"\x00" * (CHUNK_SAMPLES * 2)
    inf_chunk = struct.pack("<dI", math.inf, 0) + b"\x00" * (CHUNK_SAMPLES * 2)
    old_chunk = encode_chunk(clock.t_ms - 35_000.0, 0, zeros)
    future_chunk = encode_chunk(clock.t_ms + 35_000.0, 0, zeros)
    valid_chunk = encode_chunk(clock.t_ms, 0, zeros)

    with TestClient(app) as client:
        # POST malformed cases
        assert client.post("/api/live/chunk?role=bad", content=valid_chunk).status_code == 422
        assert client.post("/api/live/chunk?role=home", content=b"short").status_code == 400
        assert client.post("/api/live/chunk?role=home", content=b"\x00" * (CHUNK_BYTES + 2)).status_code == 400
        assert client.post("/api/live/chunk?role=home", content=nan_chunk).status_code == 400
        assert client.post("/api/live/chunk?role=home", content=inf_chunk).status_code == 400
        assert client.post("/api/live/chunk?role=home", content=old_chunk).status_code == 400
        assert client.post("/api/live/chunk?role=home", content=future_chunk).status_code == 400
        assert (
            client.post(
                "/api/live/chunk?role=home",
                content=b"\x00" * (MAX_POST_BODY_BYTES + 1),
            ).status_code
            == 413
        )

        # Valid chunk still succeeds after malformed attempts.
        ok = client.post("/api/live/chunk?role=home&client=h1", content=valid_chunk)
        assert ok.status_code == 200 and ok.json() == {"ok": True, "seq": 0}

        # WebSocket malformed cases return error replies without crashing.
        with client.websocket_connect("/ws/record?role=club_a&client=a1") as ws:
            ws.send_bytes(b"too-short")
            assert ws.receive_json()["type"] == "error"

            ws.send_bytes(nan_chunk)
            assert ws.receive_json()["type"] == "error"

            ws.send_bytes(old_chunk)
            assert ws.receive_json()["type"] == "error"

            ws.send_text("not-json{")
            assert ws.receive_json()["type"] == "error"

            # Valid chunk still works on the same live WebSocket.
            ws.send_bytes(valid_chunk)
            assert ws.receive_json() == {"type": "ack", "seq": 0}


def test_role_replacement_and_same_client_ws_to_post_fallback() -> None:
    clock = FakeClock(1_700_000_400_000.0)
    app = create_live_app(clock=clock, enable_background_loop=False)
    chunk0 = encode_chunk(clock.t_ms, 0, np.full(CHUNK_SAMPLES, 0.25))
    chunk1 = encode_chunk(clock.t_ms + 200.0, 1, np.full(CHUNK_SAMPLES, 0.25))
    chunk2 = encode_chunk(clock.t_ms + 400.0, 2, np.full(CHUNK_SAMPLES, 0.25))

    with TestClient(app) as client:
        # 1) Same client switching from WS to POST is NOT replaced and keeps its buffer.
        with client.websocket_connect("/ws/record?role=club_a&client=phone-1") as ws1:
            ws1.send_bytes(chunk0)
            assert ws1.receive_json() == {"type": "ack", "seq": 0}

            r_same = client.post("/api/live/chunk?role=club_a&client=phone-1", content=chunk1)
            assert r_same.status_code == 200
            buf = app.state.engine.roles["club_a"].buffer
            assert buf.end_sample - buf.start_sample == 2 * CHUNK_SAMPLES

            # 2) Different client posting replaces WS1.
            r_other = client.post("/api/live/chunk?role=club_a&client=phone-2", content=chunk2)
            assert r_other.status_code == 200
            assert ws1.receive_json() == {"type": "replaced"}

        # 3) Newer WebSocket replaces older WebSocket.
        with client.websocket_connect("/ws/record?role=club_a&client=phone-3") as ws2:
            ws2.send_bytes(chunk0)
            assert ws2.receive_json() == {"type": "ack", "seq": 0}

            with client.websocket_connect("/ws/record?role=club_a&client=phone-4") as ws3:
                assert ws2.receive_json() == {"type": "replaced"}
                ws3.send_bytes(chunk1)
                assert ws3.receive_json() == {"type": "ack", "seq": 1}


def test_buffers_empty_after_stop() -> None:
    clock = FakeClock(1_700_000_500_000.0)
    app = create_live_app(clock=clock, enable_background_loop=False)
    samples = np.full(CHUNK_SAMPLES, 0.2, dtype=np.float64)

    with TestClient(app) as client:
        for role in ("home", "club_a"):
            r = client.post(
                f"/api/live/chunk?role={role}&client={role}-1",
                content=encode_chunk(clock.t_ms, 0, samples),
            )
            assert r.status_code == 200

        assert app.state.engine.roles["home"].buffer.has_audio
        assert app.state.engine.roles["club_a"].buffer.has_audio

        stop_resp = client.post("/api/live/stop?role=home")
        assert stop_resp.status_code == 200

        home_buf = app.state.engine.roles["home"].buffer
        assert not home_buf.has_audio
        assert np.all(home_buf.buf == 0.0)
        assert app.state.engine.roles["club_a"].buffer.has_audio

        state = client.get("/api/live/state").json()
        assert state["roles"]["home"] == {"connected": False, "level_db": None}
        assert state["roles"]["club_a"]["connected"] is True
        assert state["waiting"] == "Waiting for the home phone."


def test_spa_serving_missing_dist_and_path_traversal(tmp_path: Path) -> None:
    missing_dir = tmp_path / "does-not-exist"
    app_missing = create_live_app(dist_dir=missing_dir, enable_background_loop=False)
    with TestClient(app_missing) as client:
        r = client.get("/")
        assert r.status_code == 503
        assert "web/dist" in r.text

    dist = tmp_path / "dist"
    dist.mkdir()
    (dist / "index.html").write_text("<html><body>SPA</body></html>", encoding="utf-8")
    (dist / "app.js").write_text("console.log('ok');", encoding="utf-8")
    secret = tmp_path / "secret.txt"
    secret.write_text("TOP_SECRET", encoding="utf-8")

    app = create_live_app(dist_dir=dist, enable_background_loop=False)
    with TestClient(app) as client:
        assert "SPA" in client.get("/").text
        assert "SPA" in client.get("/live/record").text
        assert "console.log" in client.get("/app.js").text
        assert client.get("/missing.js").status_code == 404
        assert client.get("/api/nonexistent").status_code == 404

        for bad_url in ("/%2e%2e/secret.txt", "/..%2fsecret.txt", "/..%5csecret.txt"):
            resp = client.get(bad_url)
            assert resp.status_code in (400, 403, 404)
            assert "TOP_SECRET" not in resp.text


def test_self_signed_cert_permissions_and_regeneration(tmp_path: Path) -> None:
    cert_dir = tmp_path / "certs"
    now = dt.datetime(2026, 1, 1, 12, 0, tzinfo=dt.timezone.utc)

    cert1, key1 = ensure_self_signed_cert(cert_dir, lan_ips=["192.168.1.10"], now=now)
    assert cert1.is_file() and key1.is_file()
    assert stat.S_IMODE(key1.stat().st_mode) == 0o600

    parsed1 = x509.load_pem_x509_certificate(cert1.read_bytes())
    san1 = parsed1.extensions.get_extension_for_class(x509.SubjectAlternativeName).value
    assert "localhost" in san1.get_values_for_type(x509.DNSName)
    ips1 = {str(ip) for ip in san1.get_values_for_type(x509.IPAddress)}
    assert ips1 == {"127.0.0.1", "192.168.1.10"}

    # Same IP + valid date -> reused without regeneration.
    serial1 = parsed1.serial_number
    cert2, _ = ensure_self_signed_cert(cert_dir, lan_ips=["192.168.1.10"], now=now + dt.timedelta(days=1))
    assert x509.load_pem_x509_certificate(cert2.read_bytes()).serial_number == serial1

    # Different LAN IP -> regenerated with new SAN.
    cert3, _ = ensure_self_signed_cert(cert_dir, lan_ips=["10.0.0.42"], now=now + dt.timedelta(days=1))
    parsed3 = x509.load_pem_x509_certificate(cert3.read_bytes())
    assert parsed3.serial_number != serial1
    san3 = parsed3.extensions.get_extension_for_class(x509.SubjectAlternativeName).value
    ips3 = {str(ip) for ip in san3.get_values_for_type(x509.IPAddress)}
    assert ips3 == {"127.0.0.1", "10.0.0.42"}

    # Expired cert -> regenerated.
    cert4, _ = ensure_self_signed_cert(
        cert_dir,
        lan_ips=["10.0.0.42"],
        now=now + dt.timedelta(days=400),
    )
    assert x509.load_pem_x509_certificate(cert4.read_bytes()).serial_number != parsed3.serial_number


def test_background_split_loop_executes_in_worker_thread() -> None:
    clock = FakeClock(1_700_000_600_000.0)
    app = create_live_app(clock=clock, split_interval_s=0.05, enable_background_loop=True)
    scene = make_scene("one_off", vol_a=80, vol_b=0, seed=5, seconds=8.0)

    home_chunks = slice_chunks(scene.home)
    a_chunks = slice_chunks(scene.club_a)
    t0 = clock.t_ms

    with TestClient(app) as client:
        for seq in range(40):
            chunk_t = t0 + seq * CHUNK_MS
            clock.t_ms = chunk_t + CHUNK_MS
            client.post("/api/live/chunk?role=home&client=h", content=encode_chunk(chunk_t, seq, home_chunks[seq]))
            client.post("/api/live/chunk?role=club_a&client=a", content=encode_chunk(chunk_t, seq, a_chunks[seq]))

        deadline = time.monotonic() + 3.0
        result = None
        while time.monotonic() < deadline:
            state = client.get("/api/live/state").json()
            if state["result"] is not None:
                result = state["result"]
                break
            time.sleep(0.05)

        assert result is not None
        assert result["verdict"] == "club_a"


def test_never_two_splits_at_once() -> None:
    clock = FakeClock(1_700_000_700_000.0)
    active = 0
    max_concurrent = 0
    calls = 0

    def slow_split(home, club_a, club_b, fs=FS):
        nonlocal active, max_concurrent, calls
        active += 1
        calls += 1
        max_concurrent = max(max_concurrent, active)
        time.sleep(0.08)
        active -= 1
        return {
            "verdict": "quiet",
            "reason": None,
            "home_db": 20.0,
            "similarity": 0.0,
            "clubs_together": {"db": None, "share": 0.0},
            "sources": {
                "club_a": {"db": None, "share": 0.0, "heard": False},
                "club_b": {"db": None, "share": 0.0, "heard": False},
                "other": {"db": 20.0, "share": 1.0, "heard": True},
            },
            "window_s": 8.0,
        }

    app = create_live_app(clock=clock, split_fn=slow_split, enable_background_loop=False)
    zeros = np.zeros(CHUNK_SAMPLES, dtype=np.float64)
    t0 = clock.t_ms
    with TestClient(app) as client:
        for seq in range(40):
            chunk_t = t0 + seq * CHUNK_MS
            clock.t_ms = chunk_t + CHUNK_MS
            client.post("/api/live/chunk?role=home&client=h", content=encode_chunk(chunk_t, seq, zeros))
            client.post("/api/live/chunk?role=club_a&client=a", content=encode_chunk(chunk_t, seq, zeros))

    async def _run_two():
        return await asyncio.gather(app.state.engine.step(), app.state.engine.step())

    r1, r2 = asyncio.run(_run_two())
    assert calls == 1
    assert max_concurrent == 1
    assert (r1 is not None) ^ (r2 is not None)



def test_replaced_phone_cannot_stop_its_successor() -> None:
    import asyncio

    from server.live import LiveEngine

    engine = LiveEngine()
    engine.roles["home"].active_client_id = "new-phone"
    engine.roles["home"].buffer.last_rx_ms = engine.now_ms()
    asyncio.run(engine.stop_role("home", "old-phone"))
    assert engine.roles["home"].active_client_id == "new-phone"
    asyncio.run(engine.stop_role("home", "new-phone"))
    assert engine.roles["home"].active_client_id is None
