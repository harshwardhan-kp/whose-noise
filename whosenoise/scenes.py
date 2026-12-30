"""Deterministic synthetic scene generator for testing and demoing split().

Synthesizes realistic club music (pitch-drop kick, bassline, chords, snare/hats),
separate club/home acoustic paths (delays, wall low-pass, ~0.3 s room IR),
pink-ish traffic with swells/events, phone clock offsets and drift, and exact
ground-truth component energies in the 50-3000 Hz analysis band.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

import numpy as np
from scipy.ndimage import map_coordinates
from scipy.signal import butter, fftconvolve, sosfilt

from whosenoise.split import DB_OFFSET, FS, bandpass, energy_to_db

SCENES = {"a_louder", "b_louder", "same_song", "one_off"}

_SCENE_DEFAULTS: dict[str, tuple[float, float]] = {
    "a_louder": (80.0, 60.0),
    "b_louder": (60.0, 80.0),
    "same_song": (75.0, 75.0),
    "one_off": (80.0, 0.0),
}

# Volume 0..100 maps monotonically to ~40 dB span at home (0 = truly off).
_VOL_MIN_DB = 32.0
_VOL_SPAN_DB = 40.0
_DEFAULT_OTHER_DB = 55.5


@dataclass
class Scene:
    home: np.ndarray
    club_a: np.ndarray
    club_b: np.ndarray
    truth: dict[str, Any]


def _vol_to_target_db(vol: float) -> float | None:
    if vol <= 0.0:
        return None
    v = float(np.clip(vol, 0.0, 100.0))
    return _VOL_MIN_DB + _VOL_SPAN_DB * (v / 100.0)


def _db_to_rms(db: float) -> float:
    return float(10.0 ** ((db - DB_OFFSET) / 20.0))


def _pinkish_noise(rng: np.random.Generator, n: int, fs: int) -> np.ndarray:
    """Generate band-shaped pink-ish noise via 1/f^0.65 frequency shaping."""
    white = rng.standard_normal(n)
    spec = np.fft.rfft(white)
    freqs = np.fft.rfftfreq(n, d=1.0 / fs)
    scale = 1.0 / np.maximum(freqs, 25.0) ** 0.65
    scale[0] = 0.0
    out = np.fft.irfft(spec * scale, n=n)
    rms = float(np.sqrt(np.mean(out ** 2))) + 1e-12
    return out / rms


def _make_song(
    rng: np.random.Generator,
    total_s: float,
    fs: int,
    bpm: float,
    root_midi: int,
    is_minor: bool,
) -> np.ndarray:
    """Synthesize a balanced electronic/club track: kick, bassline, chords, hats/clap."""
    n = int(round(total_s * fs))
    out = np.zeros(n, dtype=np.float64)

    beat_s = 60.0 / bpm
    step_s = beat_s / 4.0  # 16th-note grid
    phase_offset_s = rng.uniform(0.0, beat_s)

    scale = [0, 2, 3, 5, 7, 8, 10] if is_minor else [0, 2, 4, 5, 7, 9, 11]

    def midi_hz(m: float) -> float:
        return 440.0 * (2.0 ** ((m - 69.0) / 12.0))

    # --- 1. Pitch-drop kick drum ---
    kick_len = int(0.22 * fs)
    tk = np.arange(kick_len, dtype=np.float64) / fs
    f_start = rng.uniform(130.0, 195.0)
    f_end = rng.uniform(45.0, 65.0)
    tau_f = rng.uniform(0.020, 0.042)
    tau_a = rng.uniform(0.065, 0.120)
    kick_phase = 2.0 * np.pi * (
        f_end * tk + (f_start - f_end) * tau_f * (1.0 - np.exp(-tk / tau_f))
    )
    kick_env = np.exp(-tk / tau_a) * (1.0 - np.exp(-tk / 0.002))
    kick = np.sin(kick_phase) * kick_env + 0.22 * np.sin(2.0 * kick_phase) * np.exp(-tk / 0.03)
    kick_steps = [0, 4, 8, 12]
    if rng.random() < 0.5:
        kick_steps.append(int(rng.choice([6, 10, 14])))

    # --- 2. 2-bar (32-step) bassline pattern ---
    bass_pattern = np.full(32, -1, dtype=int)
    for st in range(32):
        if st % 16 in (0, 2, 3, 6, 8, 10, 11, 14) and rng.random() < 0.65:
            bass_pattern[st] = int(rng.choice([0, 0, 2, 3, 4, 5, 6]))
    if np.all(bass_pattern < 0):
        bass_pattern[[0, 6, 10, 14, 16, 22, 26, 30]] = [0, 3, 4, 2, 0, 5, 4, 3]
    bass_detune = rng.uniform(0.995, 1.005)
    bass_octave = int(rng.choice([0, 12]))

    # --- 3. 4-bar chord progression + melodic synth motif ---
    prog = [
        0,
        int(rng.choice([2, 3, 4, 5])),
        int(rng.choice([1, 3, 5, 6])),
        int(rng.choice([3, 4, 6])),
    ]
    chord_rhythm = sorted(rng.choice([0, 3, 4, 6, 8, 10, 12, 14], size=4, replace=False).tolist())
    lead_pattern = np.full(32, -1, dtype=int)
    for st in range(32):
        if rng.random() < 0.35:
            lead_pattern[st] = int(rng.integers(0, len(scale)))

    # --- 4. Hi-hats and clap/snare ---
    hat_sos = butter(3, [1400.0, 3200.0], btype="bandpass", fs=fs, output="sos")
    clap_sos = butter(2, [450.0, 2400.0], btype="bandpass", fs=fs, output="sos")
    hat_len = int(0.065 * fs)
    hat_open_len = int(0.14 * fs)
    clap_len = int(0.11 * fs)
    th = np.arange(hat_len, dtype=np.float64) / fs
    tho = np.arange(hat_open_len, dtype=np.float64) / fs
    tcl = np.arange(clap_len, dtype=np.float64) / fs
    hat_decay = rng.uniform(0.012, 0.022)
    hat_open_decay = rng.uniform(0.040, 0.065)
    clap_decay = rng.uniform(0.028, 0.048)
    hat_offbeat = int(rng.choice([2, 3]))

    n_steps = int(total_s / step_s) + 2
    for step_idx in range(n_steps):
        t0 = phase_offset_s + step_idx * step_s
        i0 = int(round(t0 * fs))
        if i0 >= n:
            break
        step_in_bar = step_idx % 16
        step_in_2bar = step_idx % 32
        bar_idx = (step_idx // 16) % len(prog)

        # Kick with subtle musical velocity accents
        if step_in_bar in kick_steps:
            end = min(n, i0 + kick_len)
            vel = 1.0 if step_in_bar == 0 else rng.uniform(0.78, 0.96)
            out[i0:end] += 0.62 * vel * kick[: end - i0]

        # Clap/snare on beats 2 & 4 (fresh noise per hit like real percussion)
        if step_in_bar in (4, 12):
            end = min(n, i0 + clap_len)
            clap_raw = sosfilt(clap_sos, rng.standard_normal(clap_len))
            clap_raw /= float(np.sqrt(np.mean(clap_raw ** 2))) + 1e-12
            clap = clap_raw * np.exp(-tcl / clap_decay)
            out[i0:end] += 0.28 * clap[: end - i0]

        # Bass note (rich harmonics spanning 70-450 Hz)
        deg = bass_pattern[step_in_2bar]
        if deg >= 0:
            note_midi = root_midi - 12 + bass_octave + scale[deg % len(scale)]
            f0 = midi_hz(note_midi)
            dur = int(min(1.8 * step_s, 0.30) * fs)
            end = min(n, i0 + dur)
            tb = np.arange(end - i0, dtype=np.float64) / fs
            env = np.exp(-tb / rng.uniform(0.10, 0.19)) * (1.0 - np.exp(-tb / 0.004))
            ph = 2.0 * np.pi * f0 * tb
            sig = (
                0.55 * np.sin(ph)
                + 0.42 * np.sin(2.0 * ph * bass_detune + 0.3)
                + 0.26 * np.sin(3.0 * ph)
                + 0.14 * np.sin(4.0 * ph)
            )
            out[i0:end] += 0.50 * sig * env

        # Chord stab (midrange 200-1500 Hz)
        if step_in_bar in chord_rhythm:
            c_deg = prog[bar_idx]
            triad = [
                root_midi + 12 + scale[c_deg % len(scale)],
                root_midi + 12 + scale[(c_deg + 2) % len(scale)] + (12 if c_deg + 2 >= len(scale) else 0),
                root_midi + 12 + scale[(c_deg + 4) % len(scale)] + (12 if c_deg + 4 >= len(scale) else 0),
            ]
            dur = int(min(3.5 * step_s, 0.55) * fs)
            end = min(n, i0 + dur)
            tc = np.arange(end - i0, dtype=np.float64) / fs
            env = np.exp(-tc / rng.uniform(0.18, 0.32)) * (1.0 - np.exp(-tc / 0.012))
            chord_sig = np.zeros(end - i0, dtype=np.float64)
            for nm in triad:
                f0 = midi_hz(nm)
                ph = 2.0 * np.pi * f0 * tc
                chord_sig += 0.52 * np.sin(ph) + 0.30 * np.sin(2.0 * ph) + 0.15 * np.sin(3.0 * ph)
            out[i0:end] += 0.32 * chord_sig * env

        # Melodic synth lead
        ldeg = lead_pattern[step_in_2bar]
        if ldeg >= 0:
            nm = root_midi + 24 + scale[ldeg % len(scale)]
            f0 = midi_hz(nm)
            if f0 < 2800.0:
                dur = int(min(2.0 * step_s, 0.32) * fs)
                end = min(n, i0 + dur)
                tl = np.arange(end - i0, dtype=np.float64) / fs
                env = np.exp(-tl / rng.uniform(0.08, 0.16)) * (1.0 - np.exp(-tl / 0.005))
                ph = 2.0 * np.pi * f0 * tl
                lsig = 0.65 * np.sin(ph) + 0.25 * np.sin(2.0 * ph)
                out[i0:end] += 0.24 * lsig * env

        # Hats (fresh noise per hit)
        if step_in_bar % 4 == hat_offbeat:
            end = min(n, i0 + hat_open_len)
            ho = sosfilt(hat_sos, rng.standard_normal(hat_open_len))
            ho /= float(np.sqrt(np.mean(ho ** 2))) + 1e-12
            out[i0:end] += 0.26 * (ho * np.exp(-tho / hat_open_decay))[: end - i0]
        elif step_in_bar % 2 == 1 and rng.random() < 0.7:
            end = min(n, i0 + hat_len)
            hc = sosfilt(hat_sos, rng.standard_normal(hat_len))
            hc /= float(np.sqrt(np.mean(hc ** 2))) + 1e-12
            out[i0:end] += 0.18 * (hc * np.exp(-th / hat_decay))[: end - i0]

    # Normalize song to unit RMS
    rms = float(np.sqrt(np.mean(out ** 2))) + 1e-12
    return out / rms


def _make_room_ir(
    rng: np.random.Generator, length_s: float, decay_s: float, drr_db: float, fs: int
) -> np.ndarray:
    """Create a realistic room impulse response with controlled direct-to-reverb ratio."""
    n = max(16, int(round(length_s * fs)))
    t = np.arange(n, dtype=np.float64) / fs
    tail = rng.standard_normal(n) * np.exp(-t / decay_s)
    tail[0] = 0.0
    # Add a few sparse early reflections within the first 25% of the IR
    for _ in range(4):
        idx = int(rng.integers(max(2, n // 40), max(5, n // 4)))
        tail[idx] += rng.uniform(-1.5, 1.5) * np.exp(-t[idx] / decay_s)
    tail_norm = float(np.sqrt(np.sum(tail ** 2))) + 1e-12
    tail /= tail_norm

    # Direct energy / reverberant tail energy = 10^(drr_db / 10)
    ir = tail.copy()
    ir[0] = float(10.0 ** (drr_db / 20.0))
    ir /= float(np.sqrt(np.sum(ir ** 2))) + 1e-12
    return ir


def _apply_delay_and_drift(
    x: np.ndarray,
    pad_samples: int,
    n_out: int,
    delay_s: float,
    drift_ppm: float,
    fs: int,
) -> np.ndarray:
    """Sample x at t - delay_s with linear clock drift (in ppm) using cubic spline."""
    k = np.arange(n_out, dtype=np.float64)
    center = 0.5 * n_out
    rate = 1.0 + drift_ppm * 1e-6
    coords = pad_samples + center + (k - center) * rate - delay_s * fs
    coords = np.clip(coords, 0.0, x.size - 1.001)
    return map_coordinates(x, [coords], order=3, mode="nearest")


def _make_other_noise(
    rng: np.random.Generator, n: int, fs: int, target_db: float
) -> np.ndarray:
    """Synthesize pink-ish traffic noise with slow swells and irregular passing events."""
    base = _pinkish_noise(rng, n, fs)
    t = np.arange(n, dtype=np.float64) / fs

    # Slow traffic swells (0.12 - 0.45 Hz)
    f1 = rng.uniform(0.12, 0.28)
    f2 = rng.uniform(0.28, 0.50)
    p1 = rng.uniform(0.0, 2.0 * np.pi)
    p2 = rng.uniform(0.0, 2.0 * np.pi)
    swell = (
        0.75
        + 0.25 * np.sin(2.0 * np.pi * f1 * t + p1)
        + 0.15 * np.sin(2.0 * np.pi * f2 * t + p2)
    )
    other = base * swell

    # Irregular events (passing vehicles / thuds / brief distant horn)
    n_events = int(rng.integers(2, 5))
    for _ in range(n_events):
        center_s = rng.uniform(0.4, max(0.8, n / fs - 0.4))
        width_s = rng.uniform(0.18, 0.65)
        env = np.exp(-0.5 * ((t - center_s) / width_s) ** 2)
        ev_noise = _pinkish_noise(rng, n, fs)
        lo = rng.uniform(80.0, 350.0)
        hi = rng.uniform(max(lo + 250.0, 500.0), 1800.0)
        sos = butter(2, [lo, hi], btype="bandpass", fs=fs, output="sos")
        ev = sosfilt(sos, ev_noise) * env
        ev /= float(np.sqrt(np.mean(ev ** 2))) + 1e-12
        other += rng.uniform(0.35, 0.9) * ev

    # Scale to target_db inside the 50-3000 Hz analysis band
    bp = bandpass(other, fs=fs)
    cur_rms = float(np.sqrt(np.mean(bp ** 2))) + 1e-12
    other *= _db_to_rms(target_db) / cur_rms
    return other


def make_scene(
    scene: str,
    vol_a: float | None = None,
    vol_b: float | None = None,
    seed: int = 0,
    seconds: float = 8.0,
    **options: Any,
) -> Scene:
    """Generate a deterministic synthetic home + club A + club B scene with exact truth.

    Options:
      - drift_ppm (or clock_drift_ppm): phone clock drift magnitude in ppm (default 20.0)
      - other_db: ambient traffic/other level at home in est. dB (default ~55.5)
      - same_bpm: bool, force both songs to share the exact same BPM (default False)
      - bleed: False/0.0 (none), True (default -28 dB bleed), float < 0 (dB), or 0<val<=1 (gain)
      - snr: club reference SNR over crowd noise in dB (default 18.0)
    """
    if scene not in SCENES:
        raise ValueError(f"Unknown scene {scene!r}; expected one of {sorted(SCENES)}")

    default_a, default_b = _SCENE_DEFAULTS[scene]
    va = default_a if vol_a is None else float(vol_a)
    vb = default_b if vol_b is None else float(vol_b)

    rng = np.random.default_rng(int(seed))
    fs = FS
    n_out = int(round(seconds * fs))
    pad_s = 2.0
    pad_samples = int(round(pad_s * fs))
    total_s = seconds + 2.0 * pad_s

    drift_ppm = float(options.get("drift_ppm", options.get("clock_drift_ppm", 20.0)))
    other_db = options.get("other_db", None)
    if other_db is None:
        other_db = _DEFAULT_OTHER_DB + float(rng.uniform(-1.5, 1.5))
    else:
        other_db = float(other_db)
    same_bpm = bool(options.get("same_bpm", False))
    bleed_opt = options.get("bleed", False)
    ref_snr_db = float(options.get("snr", 18.0))

    # Resolve bleed linear gain (relative to the bleeding club's reference)
    if isinstance(bleed_opt, bool):
        bleed_gain = 10.0 ** (-28.0 / 20.0) if bleed_opt else 0.0
    else:
        bval = float(bleed_opt)
        if bval == 0.0:
            bleed_gain = 0.0
        elif bval < 0.0:
            bleed_gain = 10.0 ** (bval / 20.0)
        else:
            bleed_gain = bval

    # --- 1. Generate songs ---
    bpm_a = float(rng.uniform(116.0, 134.0))
    root_a = int(rng.integers(45, 57))
    minor_a = bool(rng.integers(0, 2))
    song_a = _make_song(rng, total_s, fs, bpm=bpm_a, root_midi=root_a, is_minor=minor_a)

    if scene == "same_song":
        # Same track played at club B with a small time offset (20..250 ms)
        offset_s = float(rng.choice([-1.0, 1.0]) * rng.uniform(0.02, 0.25))
        song_b = _apply_delay_and_drift(song_a, 0, song_a.size, delay_s=offset_s, drift_ppm=0.0, fs=fs)
    else:
        if same_bpm:
            bpm_b = bpm_a
        else:
            bpm_b = bpm_a + float(rng.choice([-1.0, 1.0]) * rng.uniform(5.0, 14.0))
            bpm_b = float(np.clip(bpm_b, 106.0, 142.0))
        shift = int(rng.choice([-5, -4, -3, 3, 4, 5, 6]))
        root_b = int(np.clip(root_a + shift, 44, 58))
        minor_b = not minor_a
        song_b = _make_song(rng, total_s, fs, bpm=bpm_b, root_midi=root_b, is_minor=minor_b)

    # --- 2. Club references (short room IR + crowd noise + clock offset/drift + unknown gain) ---
    club_ir_a = _make_room_ir(
        rng, length_s=rng.uniform(0.06, 0.12), decay_s=rng.uniform(0.018, 0.032),
        drr_db=rng.uniform(2.5, 5.5), fs=fs,
    )
    club_ir_b = _make_room_ir(
        rng, length_s=rng.uniform(0.06, 0.12), decay_s=rng.uniform(0.018, 0.032),
        drr_db=rng.uniform(2.5, 5.5), fs=fs,
    )

    clk_off_a = float(rng.uniform(-0.15, 0.15))
    clk_off_b = float(rng.uniform(-0.15, 0.15))
    sign_a = float(rng.choice([-1.0, 1.0]))
    drift_a = sign_a * drift_ppm
    drift_b = -sign_a * drift_ppm

    def _build_club_ref(
        song: np.ndarray, ir: np.ndarray, vol: float, clk_off: float, drift: float
    ) -> tuple[np.ndarray, float]:
        gain = float(rng.uniform(0.12, 0.26))
        if vol <= 0.0:
            amb = _pinkish_noise(rng, n_out, fs) * 0.006
            return amb, gain
        wet = fftconvolve(song, ir, mode="full")[: song.size]
        wet /= float(np.sqrt(np.mean(wet ** 2))) + 1e-12
        recorded = _apply_delay_and_drift(wet, pad_samples, n_out, delay_s=clk_off, drift_ppm=drift, fs=fs)
        crowd = _pinkish_noise(rng, n_out, fs)
        csos = butter(2, [120.0, 2600.0], btype="bandpass", fs=fs, output="sos")
        crowd = sosfilt(csos, crowd)
        crowd /= float(np.sqrt(np.mean(crowd ** 2))) + 1e-12
        noise_scale = 10.0 ** (-ref_snr_db / 20.0)
        sig = gain * (recorded + noise_scale * crowd)
        peak = float(np.max(np.abs(sig)))
        if peak > 0.92:
            sig *= 0.92 / peak
        return sig, gain

    ref_a, gain_a = _build_club_ref(song_a, club_ir_a, va, clk_off_a, drift_a)
    ref_b, gain_b = _build_club_ref(song_b, club_ir_b, vb, clk_off_b, drift_b)

    # Apply bleed after ref_a/ref_b are peak-safe so the dB gap stays exact.
    if bleed_gain > 0.0:
        bleed_lp = butter(2, float(rng.uniform(700.0, 1400.0)), btype="lowpass", fs=fs, output="sos")
        bleed_delay_s = float(rng.uniform(0.08, 0.25))
        if va > 0.0 and vb <= 0.0:
            b_from_a = sosfilt(bleed_lp, song_a)
            b_from_a /= float(np.sqrt(np.mean(b_from_a ** 2))) + 1e-12
            b_sig = _apply_delay_and_drift(
                b_from_a, pad_samples, n_out, delay_s=clk_off_b + bleed_delay_s, drift_ppm=drift_b, fs=fs
            )
            a_rms = float(np.sqrt(np.mean(bandpass(ref_a, fs=fs) ** 2))) + 1e-12
            b_sig_rms = float(np.sqrt(np.mean(bandpass(b_sig, fs=fs) ** 2))) + 1e-12
            quiet_floor = _pinkish_noise(rng, n_out, fs) * (a_rms * bleed_gain * 0.12)
            ref_b = (a_rms * bleed_gain / b_sig_rms) * b_sig + quiet_floor
        elif vb > 0.0 and va <= 0.0:
            a_from_b = sosfilt(bleed_lp, song_b)
            a_from_b /= float(np.sqrt(np.mean(a_from_b ** 2))) + 1e-12
            a_sig = _apply_delay_and_drift(
                a_from_b, pad_samples, n_out, delay_s=clk_off_a + bleed_delay_s, drift_ppm=drift_a, fs=fs
            )
            b_rms = float(np.sqrt(np.mean(bandpass(ref_b, fs=fs) ** 2))) + 1e-12
            a_sig_rms = float(np.sqrt(np.mean(bandpass(a_sig, fs=fs) ** 2))) + 1e-12
            quiet_floor = _pinkish_noise(rng, n_out, fs) * (b_rms * bleed_gain * 0.12)
            ref_a = (b_rms * bleed_gain / a_sig_rms) * a_sig + quiet_floor
        elif va > 0.0 and vb > 0.0:
            b_from_a = sosfilt(bleed_lp, song_a)
            b_from_a /= float(np.sqrt(np.mean(b_from_a ** 2))) + 1e-12
            b_sig = _apply_delay_and_drift(
                b_from_a, pad_samples, n_out, delay_s=clk_off_b + bleed_delay_s, drift_ppm=drift_b, fs=fs
            )
            ref_b = ref_b + gain_b * bleed_gain * b_sig

    # --- 3. Home propagation paths (travel delay + wall low-pass + ~0.3 s room IR) ---
    dist_a_m = float(rng.uniform(200.0, 280.0))  # ~240 m (~700 ms)
    dist_b_m = float(rng.uniform(115.0, 185.0))  # ~150 m (~440 ms)
    delay_a_s = dist_a_m / 343.0
    delay_b_s = dist_b_m / 343.0

    def _home_component(song: np.ndarray, vol: float, travel_s: float) -> np.ndarray:
        target_db = _vol_to_target_db(vol)
        if target_db is None:
            return np.zeros(n_out, dtype=np.float64)
        wall_fc = float(rng.uniform(380.0, 850.0))
        wall_sos = butter(2, wall_fc, btype="lowpass", fs=fs, output="sos")
        muffled = sosfilt(wall_sos, song)
        home_ir = _make_room_ir(
            rng, length_s=0.30, decay_s=rng.uniform(0.055, 0.085),
            drr_db=rng.uniform(0.5, 3.0), fs=fs,
        )
        wet = fftconvolve(muffled, home_ir, mode="full")[: song.size]
        comp = _apply_delay_and_drift(wet, pad_samples, n_out, delay_s=travel_s, drift_ppm=0.0, fs=fs)
        bp = bandpass(comp, fs=fs)
        cur_rms = float(np.sqrt(np.mean(bp ** 2))) + 1e-12
        comp *= _db_to_rms(target_db) / cur_rms
        return comp

    comp_a = _home_component(song_a, va, delay_a_s)
    comp_b = _home_component(song_b, vb, delay_b_s)
    comp_other = _make_other_noise(rng, n_out, fs, target_db=other_db)

    home = comp_a + comp_b + comp_other

    # Final safety guard so peaks never clip while keeping truth exact.
    for arr in (ref_a, ref_b):
        peak = float(np.max(np.abs(arr)))
        if peak > 0.95:
            arr *= 0.95 / peak
    home_peak = float(np.max(np.abs(home)))
    if home_peak > 0.95:
        scale = 0.95 / home_peak
        comp_a *= scale
        comp_b *= scale
        comp_other *= scale
        home *= scale

    # --- 4. Compute ground truth from components in the exact 50-3000 Hz band ---
    ea = float(np.mean(bandpass(comp_a, fs=fs) ** 2)) if va > 0.0 else 0.0
    eb = float(np.mean(bandpass(comp_b, fs=fs) ** 2)) if vb > 0.0 else 0.0
    eo = float(np.mean(bandpass(comp_other, fs=fs) ** 2))
    e_home = float(np.mean(bandpass(home, fs=fs) ** 2))

    total_comp = ea + eb + eo
    if total_comp > 0.0:
        sa = ea / total_comp
        sb = eb / total_comp
        so = eo / total_comp
    else:
        sa, sb, so = 0.0, 0.0, 1.0

    truth = {
        "club_a": {"db": round(energy_to_db(ea), 2) if ea > 0.0 else None, "share": round(sa, 4)},
        "club_b": {"db": round(energy_to_db(eb), 2) if eb > 0.0 else None, "share": round(sb, 4)},
        "other": {"db": round(energy_to_db(eo), 2) if eo > 0.0 else None, "share": round(so, 4)},
        "home_db": round(energy_to_db(e_home), 2),
    }

    return Scene(
        home=np.ascontiguousarray(home, dtype=np.float64),
        club_a=np.ascontiguousarray(ref_a, dtype=np.float64),
        club_b=np.ascontiguousarray(ref_b, dtype=np.float64),
        truth=truth,
    )
