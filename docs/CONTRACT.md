# Contract between the split, the server and the pages

One algorithm (`whosenoise/split.py`) serves the demo, the live server and the tests.
Sample rate is 8000 Hz mono everywhere after capture (`FS = 8000`).

## Python
```python
# whosenoise/split.py
FS = 8000
DB_OFFSET = 110.0   # est. dB = dBFS + 110. Nominal, phones are not calibrated.
def split(home, club_a, club_b, fs=FS, max_lag_s=1.5) -> dict   # SplitResult
#   club_a / club_b may be None (that phone is not connected)
# whosenoise/scenes.py
SCENES = {"a_louder", "b_louder", "same_song", "one_off"}       # one_off: club B is off
def make_scene(scene, vol_a=None, vol_b=None, seed=0, seconds=8.0, **options) -> Scene
#   Scene: .home .club_a .club_b (float64, full scale 1.0) and .truth
#   truth = {"club_a": {"db","share"}, "club_b": {...}, "other": {...}, "home_db"}
#   vol_* is 0..100. 0 = off. None = the scene's default.
```

## SplitResult (JSON-safe, no NaN or inf)
```json
{
  "verdict": "club_a | club_b | both | other | cant_tell | quiet",
  "reason": "short plain sentence or null",
  "home_db": 63.1,
  "similarity": 0.04,
  "clubs_together": {"db": 62.0, "share": 0.78},
  "sources": {
    "club_a": {"db": 61.2, "share": 0.65, "heard": true, "delay_ms": 712.0},
    "club_b": {"db": 54.0, "share": 0.13, "heard": true, "delay_ms": 440.0},
    "other":  {"db": 56.5, "share": 0.22, "heard": true}
  },
  "window_s": 8.0
}
```
- `share` is a share of sound ENERGY, 0..1. The three shares sum to 1. dB values never sum.
- `db` is null when `heard` is false or when the clubs can't be told apart.
- `has_ref` (clubs only): false when no phone was listening at that club. Its sound is then inside `other`, so pages say "no phone", never "not heard".
- `cant_tell`: club_a and club_b have null db and null share; `clubs_together` and `other` are still filled.
- `both`: the clubs are within 1.5 dB of each other and together the main source.

## HTTP
- `GET /api/health` -> `{"ok": true, "live": false}` (`live` is true only on the laptop server)
- `GET /api/demo?scene=a_louder&a=80&b=50&t=0` -> 
  `{"scene","a","b","t","truth", "result": SplitResult, "waves": {"home":[..120 floats 0..1],"club_a":[..],"club_b":[..]}, "compute_ms": 80}`
  `t` is an integer tick; each tick is freshly generated audio. Deterministic for the same query.
- Live, laptop only:
  - `GET /api/time` -> `{"t": <server ms, float>}`
  - `WS /ws/record?role=club_a|club_b|home`
    - client text `{"type":"ping","t0":ms}` -> server `{"type":"pong","t0":ms,"t":<server ms>}`
    - client binary, 200 ms chunk: float64 LE = server-clock ms of the FIRST sample, uint32 LE = sequence number, then 1600 int16 LE samples at 8 kHz
    - server text `{"type":"ack","seq":n}` for each chunk; `{"type":"replaced"}` then close if another phone takes the role
  - `POST /api/live/chunk?role=..` same binary body -> `{"ok":true,"seq":n}`. Fallback when WebSocket is refused.
  - `POST /api/live/stop?role=..&client=..` wipes that role's audio (ignored if another phone has since taken the role)
  - `POST /api/live/reset` clears history and audio
  - `GET /api/live/info` -> `{"urls": ["https://192.168.1.5:8443"]}`
  - `GET /api/live/state` (pages poll once a second) ->
    `{"t": ms, "roles": {"club_a": {"connected": true, "level_db": 80.1}, ...}, "waiting": "short sentence or null", "result": SplitResult|null, "history": [{"t": ms, "verdict": "club_a", "home_db": 63.1, "club_a": {"db","share"}, "club_b": {...}, "other": {...}}]}`
- Raw audio lives in memory only, in a short rolling buffer. It is never written to disk. History holds levels only.
