"""Laptop live server: in-memory rolling audio buffers, WS/POST ingest, split loop, and SPA serving."""

from __future__ import annotations

import asyncio
import logging
import math
import struct
import time
import uuid
from collections import deque
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable
from urllib.parse import urlparse

import numpy as np
from fastapi import FastAPI, HTTPException, Query, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse, PlainTextResponse

from server.demo import create_demo_router, sanitize_json

log = logging.getLogger("whosenoise.live")

FS = 8000
DB_OFFSET = 110.0

CHUNK_SAMPLES = 1600  # 200 ms at 8 kHz
CHUNK_MS = 200.0
HEADER_STRUCT = struct.Struct("<dI")  # float64 LE ms + uint32 LE seq
CHUNK_BYTES = HEADER_STRUCT.size + CHUNK_SAMPLES * 2  # 3212 bytes

WINDOW_S = 8.0
ALIGN_MARGIN_S = 2.0
SLACK_S = 2.0
WINDOW_SAMPLES = int(WINDOW_S * FS)  # 64,000
BUFFER_CAPACITY_SAMPLES = int((WINDOW_S + ALIGN_MARGIN_S + SLACK_S) * FS)  # 96,000

DRIFT_REANCHOR_MS = 60.0
MAX_CLOCK_SKEW_MS = 30_000.0
SILENCE_TIMEOUT_MS = 15_000.0
RESULT_STALE_MS = 10_000.0
SPLIT_INTERVAL_S = 2.0
HISTORY_MAXLEN = 300

MAX_WS_MESSAGE_BYTES = 16_384
MAX_POST_BODY_BYTES = 16_384
MAX_SEEN_SEQS = 1024

VALID_ROLES = ("home", "club_a", "club_b")
ANON_POST_CLIENT = "__anon_post__"
DEFAULT_DIST_DIR = Path(__file__).resolve().parent.parent / "web" / "dist"


def _default_clock_ms() -> float:
    return time.time() * 1000.0


def _default_split(
    home: np.ndarray,
    club_a: np.ndarray | None,
    club_b: np.ndarray | None,
    fs: int = FS,
) -> dict[str, Any]:
    from whosenoise.split import split

    return split(home, club_a, club_b, fs=fs)


def parse_chunk(raw: bytes, now_ms: float) -> tuple[float, int, np.ndarray]:
    """Validate and decode a 200 ms binary audio chunk."""
    if len(raw) != CHUNK_BYTES:
        raise ValueError(f"Invalid chunk size: expected {CHUNK_BYTES} bytes, got {len(raw)}.")
    t_ms, seq = HEADER_STRUCT.unpack_from(raw, 0)
    if not math.isfinite(t_ms):
        raise ValueError("Timestamp must be a finite number.")
    if abs(t_ms - now_ms) > MAX_CLOCK_SKEW_MS:
        raise ValueError("Timestamp is more than 30 s off the server clock.")
    samples = np.frombuffer(raw, dtype="<i2", offset=HEADER_STRUCT.size).astype(np.float64)
    samples /= 32768.0
    return t_ms, seq, samples


def is_same_host_origin(origin: str | None, host: str | None) -> bool:
    """Return True if Origin matches Host (or Origin is absent for non-browser clients)."""
    if origin is None:
        return True
    origin = origin.strip()
    if not origin or origin.lower() == "null" or not host:
        return False
    parsed_origin = urlparse(origin)
    if parsed_origin.scheme not in ("http", "https") or not parsed_origin.netloc:
        return False
    orig_host = (parsed_origin.hostname or "").lower()
    orig_port = parsed_origin.port or (443 if parsed_origin.scheme == "https" else 80)

    parsed_host = urlparse(f"{parsed_origin.scheme}://{host}")
    req_host = (parsed_host.hostname or "").lower()
    req_port = parsed_host.port or (443 if parsed_origin.scheme == "https" else 80)
    return bool(orig_host) and orig_host == req_host and orig_port == req_port


class RoleBuffer:
    """In-memory rolling sample-indexed circular buffer for one recording role."""

    def __init__(self, capacity_samples: int = BUFFER_CAPACITY_SAMPLES) -> None:
        self.capacity_samples = capacity_samples
        self.buf = np.zeros(capacity_samples, dtype=np.float64)
        self.start_sample: int | None = None
        self.end_sample: int | None = None
        self.anchor_seq: int | None = None
        self.anchor_sample: int | None = None
        self.seen_seqs: set[int] = set()
        self.seen_order: deque[int] = deque()
        self.last_rx_ms: float | None = None
        self.level_db: float | None = None

    @property
    def has_audio(self) -> bool:
        return (
            self.start_sample is not None
            and self.end_sample is not None
            and self.end_sample > self.start_sample
        )

    def _ring_write(self, start: int, data: np.ndarray) -> None:
        n = data.size
        if n <= 0:
            return
        if n >= self.capacity_samples:
            data = data[-self.capacity_samples :]
            start = start + n - self.capacity_samples
            n = self.capacity_samples
        s = start % self.capacity_samples
        first = min(n, self.capacity_samples - s)
        self.buf[s : s + first] = data[:first]
        if first < n:
            self.buf[: n - first] = data[first:]

    def _ring_zero(self, start: int, end: int) -> None:
        n = end - start
        if n <= 0:
            return
        if n >= self.capacity_samples:
            self.buf.fill(0.0)
            return
        s = start % self.capacity_samples
        first = min(n, self.capacity_samples - s)
        self.buf[s : s + first] = 0.0
        if first < n:
            self.buf[: n - first] = 0.0

    def _ring_read(self, start: int, end: int) -> np.ndarray:
        n = end - start
        out = np.empty(n, dtype=np.float64)
        if n <= 0:
            return out
        s = start % self.capacity_samples
        first = min(n, self.capacity_samples - s)
        out[:first] = self.buf[s : s + first]
        if first < n:
            out[first:] = self.buf[: n - first]
        return out

    def _remember_seq(self, seq: int) -> None:
        self.seen_seqs.add(seq)
        self.seen_order.append(seq)
        while len(self.seen_order) > MAX_SEEN_SEQS:
            old = self.seen_order.popleft()
            self.seen_seqs.discard(old)

    def _update_level_db(self) -> None:
        if not self.has_audio or self.start_sample is None or self.end_sample is None:
            self.level_db = None
            return
        recent_start = max(self.start_sample, self.end_sample - FS)
        recent = self._ring_read(recent_start, self.end_sample)
        rms = float(np.sqrt(np.mean(recent * recent)))
        if rms <= 1e-10:
            self.level_db = 0.0
        else:
            self.level_db = round(max(0.0, 20.0 * math.log10(rms) + DB_OFFSET), 1)

    def push(self, t_ms: float, seq: int, samples: np.ndarray, now_ms: float) -> bool:
        """Insert a validated 200 ms chunk. Returns False if seq was a duplicate."""
        if seq in self.seen_seqs:
            return False

        ts_sample = int(round(t_ms * FS / 1000.0))

        if self.anchor_seq is None or self.anchor_sample is None:
            self.anchor_seq = seq
            self.anchor_sample = ts_sample
            pos = ts_sample
        else:
            expected = self.anchor_sample + (seq - self.anchor_seq) * CHUNK_SAMPLES
            drift_ms = abs(ts_sample - expected) * 1000.0 / FS
            if drift_ms > DRIFT_REANCHOR_MS:
                self.anchor_seq = seq
                self.anchor_sample = ts_sample
                pos = ts_sample
            else:
                pos = expected

        chunk_end = pos + samples.size

        if self.start_sample is None or self.end_sample is None:
            self.buf.fill(0.0)
            self.start_sample = pos
            self.end_sample = chunk_end
            self._ring_write(pos, samples)
        else:
            oldest_keepable = self.end_sample - self.capacity_samples
            if chunk_end <= oldest_keepable:
                # Older than the rolling window; ignore audio but record seq.
                self._remember_seq(seq)
                self.last_rx_ms = now_ms
                return True

            if pos >= self.end_sample + self.capacity_samples:
                # Jump larger than buffer capacity; start fresh at new position.
                self.buf.fill(0.0)
                self.start_sample = pos
                self.end_sample = chunk_end
                self._ring_write(pos, samples)
            else:
                if pos > self.end_sample:
                    # Gap ahead: leave zeros in [end_sample, pos).
                    self._ring_zero(self.end_sample, pos)

                if pos < self.start_sample:
                    new_start = max(pos, oldest_keepable)
                    if new_start < self.start_sample:
                        self._ring_zero(new_start, self.start_sample)
                        self.start_sample = new_start

                if chunk_end > self.end_sample:
                    self.end_sample = chunk_end
                    if self.end_sample - self.start_sample > self.capacity_samples:
                        self.start_sample = self.end_sample - self.capacity_samples

                write_start = max(pos, self.start_sample)
                write_end = min(chunk_end, self.end_sample)
                if write_end > write_start:
                    self._ring_write(
                        write_start,
                        samples[write_start - pos : write_end - pos],
                    )

        self._remember_seq(seq)
        self.last_rx_ms = now_ms
        self._update_level_db()
        return True

    def read_window(self, win_start: int, win_end: int) -> np.ndarray:
        if (
            self.start_sample is None
            or self.end_sample is None
            or win_start < self.start_sample
            or win_end > self.end_sample
        ):
            raise ValueError("Requested window is outside available buffer bounds.")
        return self._ring_read(win_start, win_end)

    def drop_before(self, sample_idx: int) -> None:
        if self.start_sample is None or self.end_sample is None:
            return
        if sample_idx <= self.start_sample:
            return
        if sample_idx >= self.end_sample:
            self._ring_zero(self.start_sample, self.end_sample)
            self.start_sample = None
            self.end_sample = None
            return
        self._ring_zero(self.start_sample, sample_idx)
        self.start_sample = sample_idx

    def wipe(self) -> None:
        self.buf.fill(0.0)
        self.start_sample = None
        self.end_sample = None
        self.anchor_seq = None
        self.anchor_sample = None
        self.seen_seqs.clear()
        self.seen_order.clear()
        self.last_rx_ms = None
        self.level_db = None


@dataclass
class RoleState:
    buffer: RoleBuffer = field(default_factory=RoleBuffer)
    active_client_id: str | None = None
    active_ws: WebSocket | None = None


class LiveEngine:
    """In-memory state, role ownership, and periodic split orchestrator."""

    def __init__(
        self,
        *,
        clock: Callable[[], float] | None = None,
        urls: list[str] | None = None,
        split_fn: Callable[..., dict[str, Any]] | None = None,
        split_interval_s: float = SPLIT_INTERVAL_S,
    ) -> None:
        self._clock = clock or _default_clock_ms
        self._split_fn = split_fn or _default_split
        self.urls: list[str] = list(urls) if urls is not None else []
        self.split_interval_s = split_interval_s

        self.roles: dict[str, RoleState] = {r: RoleState() for r in VALID_ROLES}
        self.history: deque[dict[str, Any]] = deque(maxlen=HISTORY_MAXLEN)
        self.last_result: dict[str, Any] | None = None
        self.last_result_ms: float | None = None
        self._last_split_key: tuple[int, tuple[str, ...]] | None = None
        self._splitting: bool = False
        self._generation: int = 0

    def now_ms(self) -> float:
        return float(self._clock())

    def _is_role_connected(self, role: str, now_ms: float) -> bool:
        rs = self.roles[role]
        if rs.active_ws is not None:
            return True
        return (
            rs.buffer.last_rx_ms is not None
            and (now_ms - rs.buffer.last_rx_ms) <= SILENCE_TIMEOUT_MS
        )

    def expire_silent_roles(self, now_ms: float | None = None) -> None:
        if now_ms is None:
            now_ms = self.now_ms()
        for rs in self.roles.values():
            if rs.buffer.last_rx_ms is not None and (now_ms - rs.buffer.last_rx_ms) > SILENCE_TIMEOUT_MS:
                rs.buffer.wipe()
                if rs.active_ws is None:
                    rs.active_client_id = None

    async def _close_replaced_ws(self, ws: WebSocket) -> None:
        try:
            await ws.send_json({"type": "replaced"})
        except Exception:
            pass
        try:
            await ws.close(code=1000)
        except Exception:
            pass

    async def claim_role_ws(self, role: str, client_id: str, ws: WebSocket) -> None:
        rs = self.roles[role]
        old_ws = rs.active_ws
        different_client = rs.active_client_id is not None and rs.active_client_id != client_id

        rs.active_ws = ws
        rs.active_client_id = client_id

        if different_client:
            rs.buffer.wipe()

        if old_ws is not None and old_ws is not ws:
            if different_client:
                await self._close_replaced_ws(old_ws)
            else:
                try:
                    await old_ws.close(code=1000)
                except Exception:
                    pass

    def release_role_ws(self, role: str, ws: WebSocket) -> None:
        rs = self.roles[role]
        if rs.active_ws is ws:
            rs.active_ws = None

    async def ingest_post_chunk(
        self,
        role: str,
        raw: bytes,
        client_id: str | None,
    ) -> int:
        now_ms = self.now_ms()
        t_ms, seq, samples = parse_chunk(raw, now_ms)

        rs = self.roles[role]
        eff_client = client_id if client_id else ANON_POST_CLIENT

        old_ws: WebSocket | None = None
        if rs.active_client_id is not None and rs.active_client_id != eff_client:
            old_ws = rs.active_ws
            rs.active_ws = None
            rs.buffer.wipe()
            rs.active_client_id = eff_client
        elif rs.active_client_id is None:
            rs.active_client_id = eff_client
        # Same client_id switching from WS to POST: do not replace or wipe!

        if old_ws is not None:
            await self._close_replaced_ws(old_ws)

        rs.buffer.push(t_ms, seq, samples, now_ms)
        return seq

    def ingest_ws_chunk(self, role: str, raw: bytes) -> int:
        now_ms = self.now_ms()
        t_ms, seq, samples = parse_chunk(raw, now_ms)
        self.roles[role].buffer.push(t_ms, seq, samples, now_ms)
        return seq

    async def stop_role(self, role: str, client_id: str | None = None) -> None:
        rs = self.roles[role]
        if client_id and rs.active_client_id not in (None, client_id):
            return  # a replaced phone must not wipe its successor's audio
        old_ws = rs.active_ws
        rs.active_ws = None
        rs.active_client_id = None
        rs.buffer.wipe()
        self._last_split_key = None
        if old_ws is not None:
            try:
                await old_ws.close(code=1000)
            except Exception:
                pass

    def reset(self) -> None:
        self._generation += 1
        for rs in self.roles.values():
            rs.buffer.wipe()
        self.history.clear()
        self.last_result = None
        self.last_result_ms = None
        self._last_split_key = None

    def _select_window(
        self,
    ) -> tuple[int, int, np.ndarray, np.ndarray | None, np.ndarray | None, tuple[str, ...]] | None:
        home_buf = self.roles["home"].buffer
        a_buf = self.roles["club_a"].buffer
        b_buf = self.roles["club_b"].buffer

        if not home_buf.has_audio or home_buf.start_sample is None or home_buf.end_sample is None:
            return None

        def _overlap(bufs: list[RoleBuffer]) -> tuple[int, int] | None:
            if any(not b.has_audio or b.start_sample is None or b.end_sample is None for b in bufs):
                return None
            lo = max(b.start_sample for b in bufs if b.start_sample is not None)
            hi = min(b.end_sample for b in bufs if b.end_sample is not None)
            if hi - lo >= WINDOW_SAMPLES:
                return hi - WINDOW_SAMPLES, hi
            return None

        # Prefer 3-way overlap when both clubs have a full window with home.
        win3 = _overlap([home_buf, a_buf, b_buf])
        if win3 is not None:
            ws, we = win3
            return (
                ws,
                we,
                home_buf.read_window(ws, we),
                a_buf.read_window(ws, we),
                b_buf.read_window(ws, we),
                ("club_a", "club_b"),
            )

        # Otherwise fall back to whichever single club has a full window with home.
        win_a = _overlap([home_buf, a_buf])
        win_b = _overlap([home_buf, b_buf])
        if win_a is not None and (win_b is None or win_a[1] >= win_b[1]):
            ws, we = win_a
            return (ws, we, home_buf.read_window(ws, we), a_buf.read_window(ws, we), None, ("club_a",))
        if win_b is not None:
            ws, we = win_b
            return (ws, we, home_buf.read_window(ws, we), None, b_buf.read_window(ws, we), ("club_b",))
        return None

    def _best_overlap_samples(self) -> int:
        home_buf = self.roles["home"].buffer
        if not home_buf.has_audio or home_buf.start_sample is None or home_buf.end_sample is None:
            return 0
        best = 0
        for club in ("club_a", "club_b"):
            cb = self.roles[club].buffer
            if not cb.has_audio or cb.start_sample is None or cb.end_sample is None:
                continue
            ov = min(home_buf.end_sample, cb.end_sample) - max(home_buf.start_sample, cb.start_sample)
            if ov > best:
                best = ov
        return best

    async def step(self) -> dict[str, Any] | None:
        """Run one split cycle if a new full common window is available."""
        now_ms = self.now_ms()
        self.expire_silent_roles(now_ms)

        if self._splitting:
            return None

        selected = self._select_window()
        if selected is None:
            return None

        win_start, win_end, home_arr, club_a_arr, club_b_arr, active_clubs = selected
        split_key = (win_end, active_clubs)
        if split_key == self._last_split_key:
            return None

        self._splitting = True
        gen = self._generation
        try:
            raw_result = await asyncio.to_thread(
                self._split_fn,
                home_arr,
                club_a_arr,
                club_b_arr,
                FS,
            )
        finally:
            self._splitting = False

        if gen != self._generation:
            # Reset occurred while split() was executing; discard stale result.
            return None

        result = sanitize_json(raw_result)
        result_ms = self.now_ms()
        self.last_result = result
        self.last_result_ms = result_ms
        self._last_split_key = split_key

        sources = result.get("sources", {})
        point = sanitize_json(
            {
                "t": round(result_ms, 1),
                "verdict": result.get("verdict"),
                "home_db": result.get("home_db"),
                "club_a": {
                    "db": sources.get("club_a", {}).get("db"),
                    "share": sources.get("club_a", {}).get("share"),
                },
                "club_b": {
                    "db": sources.get("club_b", {}).get("db"),
                    "share": sources.get("club_b", {}).get("share"),
                },
                "other": {
                    "db": sources.get("other", {}).get("db"),
                    "share": sources.get("other", {}).get("share"),
                },
            }
        )
        self.history.append(point)

        # Drop audio older than what the next window needs.
        self.roles["home"].buffer.drop_before(win_start)
        for club in active_clubs:
            self.roles[club].buffer.drop_before(win_start)

        return result

    def _waiting_message(self, now_ms: float, has_fresh_result: bool) -> str | None:
        home_conn = self._is_role_connected("home", now_ms)
        a_conn = self._is_role_connected("club_a", now_ms)
        b_conn = self._is_role_connected("club_b", now_ms)
        club_conn = a_conn or b_conn

        if not home_conn and not club_conn:
            return "Waiting for the home phone and a club phone."
        if not home_conn:
            return "Waiting for the home phone."
        if not club_conn:
            return "Waiting for a club phone."
        if has_fresh_result:
            return None

        overlap_samples = self._best_overlap_samples()
        rem_samples = max(0, WINDOW_SAMPLES - overlap_samples)
        rem_s = max(1, math.ceil(rem_samples / FS))
        return f"Listening. First result in {rem_s} s."

    def get_state(self) -> dict[str, Any]:
        now_ms = self.now_ms()
        self.expire_silent_roles(now_ms)

        result: dict[str, Any] | None = None
        if (
            self.last_result is not None
            and self.last_result_ms is not None
            and (now_ms - self.last_result_ms) <= RESULT_STALE_MS
        ):
            result = self.last_result

        roles_payload: dict[str, dict[str, Any]] = {}
        for role in ("club_a", "club_b", "home"):
            connected = self._is_role_connected(role, now_ms)
            level_db = self.roles[role].buffer.level_db if connected else None
            roles_payload[role] = {
                "connected": connected,
                "level_db": level_db,
            }

        waiting = self._waiting_message(now_ms, has_fresh_result=result is not None)

        return sanitize_json(
            {
                "t": round(now_ms, 1),
                "roles": roles_payload,
                "waiting": waiting,
                "result": result,
                "history": list(self.history),
            }
        )


def _validate_role(role: str) -> str:
    if role not in VALID_ROLES:
        raise HTTPException(
            status_code=422,
            detail=f"Unknown role '{role}'. Expected one of: {list(VALID_ROLES)}",
        )
    return role


def _is_traversal_path(raw_path: str) -> bool:
    if "\x00" in raw_path or "\\" in raw_path:
        return True
    parts = raw_path.split("/")
    return any(part == ".." for part in parts)


def create_live_app(
    *,
    urls: list[str] | None = None,
    dist_dir: Path | None = None,
    clock: Callable[[], float] | None = None,
    split_fn: Callable[..., dict[str, Any]] | None = None,
    split_interval_s: float = SPLIT_INTERVAL_S,
    enable_background_loop: bool = True,
) -> FastAPI:
    """Create the FastAPI application for the laptop live server."""
    engine = LiveEngine(
        clock=clock,
        urls=urls,
        split_fn=split_fn,
        split_interval_s=split_interval_s,
    )
    resolved_dist = dist_dir if dist_dir is not None else DEFAULT_DIST_DIR

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        task: asyncio.Task[None] | None = None
        if enable_background_loop:
            async def _loop() -> None:
                while True:
                    await asyncio.sleep(engine.split_interval_s)
                    try:
                        await engine.step()
                    except Exception:
                        # Keep listening, but never hide a failed split.
                        log.exception("Split failed; will retry on the next window.")

            task = asyncio.create_task(_loop())
        try:
            yield
        finally:
            if task is not None:
                task.cancel()
                try:
                    await task
                except asyncio.CancelledError:
                    pass

    app = FastAPI(title="Whose noise (Live)", lifespan=lifespan)
    app.state.engine = engine
    app.include_router(create_demo_router(live=True))

    @app.get("/api/time")
    def get_time() -> dict[str, float]:
        return {"t": engine.now_ms()}

    @app.get("/api/live/info")
    def get_live_info() -> dict[str, list[str]]:
        return {"urls": list(engine.urls)}

    @app.get("/api/live/state")
    def get_live_state() -> JSONResponse:
        return JSONResponse(content=engine.get_state())

    @app.post("/api/live/chunk")
    async def post_live_chunk(
        request: Request,
        role: str = Query(...),
        client: str | None = Query(default=None),
    ) -> JSONResponse:
        _validate_role(role)

        content_length = request.headers.get("content-length")
        if content_length is not None:
            try:
                if int(content_length) > MAX_POST_BODY_BYTES:
                    return JSONResponse(
                        {"ok": False, "error": "Payload too large."},
                        status_code=413,
                    )
            except ValueError:
                return JSONResponse(
                    {"ok": False, "error": "Invalid Content-Length header."},
                    status_code=400,
                )

        chunks: list[bytes] = []
        total = 0
        async for part in request.stream():
            total += len(part)
            if total > MAX_POST_BODY_BYTES:
                return JSONResponse(
                    {"ok": False, "error": "Payload too large."},
                    status_code=413,
                )
            chunks.append(part)
        body = b"".join(chunks)

        try:
            seq = await engine.ingest_post_chunk(role, body, client)
        except ValueError as exc:
            return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)

        return JSONResponse({"ok": True, "seq": seq})

    @app.post("/api/live/stop")
    async def post_live_stop(
        role: str = Query(...), client: str | None = Query(default=None)
    ) -> dict[str, Any]:
        _validate_role(role)
        await engine.stop_role(role, client)
        return {"ok": True, "role": role}

    @app.post("/api/live/reset")
    def post_live_reset() -> dict[str, bool]:
        engine.reset()
        return {"ok": True}

    @app.websocket("/ws/record")
    async def ws_record(
        websocket: WebSocket,
        role: str = Query(...),
        client: str | None = Query(default=None),
    ) -> None:
        if role not in VALID_ROLES:
            await websocket.close(code=1008)
            return

        origin = websocket.headers.get("origin")
        host = websocket.headers.get("host")
        if not is_same_host_origin(origin, host):
            await websocket.close(code=1008)
            return

        await websocket.accept()
        client_id = client if client else uuid.uuid4().hex
        await engine.claim_role_ws(role, client_id, websocket)

        try:
            while True:
                msg = await websocket.receive()
                if msg["type"] == "websocket.disconnect":
                    break

                if engine.roles[role].active_ws is not websocket:
                    break

                text_data = msg.get("text")
                bytes_data = msg.get("bytes")

                if text_data is not None:
                    if len(text_data.encode("utf-8")) > MAX_WS_MESSAGE_BYTES:
                        await websocket.send_json({"type": "error", "error": "Message too large."})
                        await websocket.close(code=1009)
                        break
                    try:
                        import json

                        payload = json.loads(text_data)
                    except Exception:
                        await websocket.send_json({"type": "error", "error": "Invalid JSON."})
                        continue

                    if isinstance(payload, dict) and payload.get("type") == "ping":
                        await websocket.send_json(
                            {"type": "pong", "t0": payload.get("t0"), "t": engine.now_ms()}
                        )
                    else:
                        await websocket.send_json({"type": "error", "error": "Unknown message type."})

                elif bytes_data is not None:
                    if len(bytes_data) > MAX_WS_MESSAGE_BYTES:
                        await websocket.send_json({"type": "error", "error": "Message too large."})
                        await websocket.close(code=1009)
                        break
                    try:
                        seq = engine.ingest_ws_chunk(role, bytes_data)
                    except ValueError as exc:
                        await websocket.send_json({"type": "error", "error": str(exc)})
                        continue
                    await websocket.send_json({"type": "ack", "seq": seq})
        except WebSocketDisconnect:
            pass
        finally:
            engine.release_role_ws(role, websocket)

    @app.get("/{full_path:path}", include_in_schema=False)
    def serve_spa(full_path: str, request: Request):
        raw_path = request.scope.get("raw_path", b"").decode("latin-1", errors="ignore")
        if _is_traversal_path(full_path) or _is_traversal_path(raw_path):
            return PlainTextResponse("Forbidden", status_code=403)

        if full_path == "api" or full_path.startswith("api/") or full_path.startswith("ws/"):
            return JSONResponse({"detail": "Not Found"}, status_code=404)

        index_file = resolved_dist / "index.html"
        if not resolved_dist.is_dir() or not index_file.is_file():
            return PlainTextResponse(
                "Frontend build missing: web/dist/index.html was not found. "
                "Run `npm --prefix web run build` first.",
                status_code=503,
            )

        dist_root = resolved_dist.resolve()
        rel = full_path.lstrip("/")
        if not rel:
            return FileResponse(dist_root / "index.html")

        candidate = (dist_root / rel).resolve()
        if not candidate.is_relative_to(dist_root):
            return PlainTextResponse("Forbidden", status_code=403)

        if candidate.is_file():
            return FileResponse(candidate)

        if "." in Path(rel).name:
            return PlainTextResponse("Not Found", status_code=404)

        return FileResponse(dist_root / "index.html")

    return app
