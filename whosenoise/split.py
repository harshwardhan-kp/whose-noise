"""Signal-processing core for separating club noise energy at a home mic.

Uses zero-phase bandpassing, GCC-PHAT lag alignment, and cross-fitted joint
multi-reference least squares in the STFT domain so unrelated references have
zero expected energy bias.
"""

from __future__ import annotations

from functools import lru_cache
import math
from typing import Any

import numpy as np
from scipy.fft import irfft, next_fast_len, rfft, rfftfreq
from scipy.signal import butter, sosfiltfilt, stft

FS = 8000
DB_OFFSET = 110.0  # est. dB = dBFS + 110. Nominal, phones are not calibrated.

BAND_LOW_HZ = 50.0
BAND_HIGH_HZ = 3000.0
QUIET_DB = 25.0
SILENT_ENERGY = 1e-18  # ~ -70 est. dB; essentially all-zero reference

# Alignment and STFT parameters
# 8192 Hann (1.024 s) fits the ~0.3 s room IR with minimal window-edge leakage
# and 0.98 Hz bin spacing resolves room transfer functions cleanly.
PHAT_BETA = 0.7
STFT_NPERSEG = 8192
STFT_HOP = 2048
RIDGE_REL = 1e-3

# Decision thresholds (verified against multi-seed false-alarm & coherence sweeps)
HEARD_SHARE_THRESH = 0.015
SIMILARITY_THRESH = 0.45
BLEED_DB_GAP = 20.0
BOTH_DB_TOL = 1.5

# Coherence STFT parameters (50% Hann overlap -> Welch overlap factor ~1.055)
COH_NPERSEG = 2048
COH_HOP = 1024
COH_OVERLAP_KAPPA = 1.0556


@lru_cache(maxsize=8)
def _bandpass_sos(fs: int, low_hz: float = BAND_LOW_HZ, high_hz: float = BAND_HIGH_HZ) -> np.ndarray:
    """Cache 4th-order Butterworth SOS bandpass coefficients per sample rate."""
    nyq = 0.5 * fs
    hi = min(high_hz, 0.95 * nyq)
    lo = min(low_hz, 0.5 * hi)
    return butter(4, [lo, hi], btype="bandpass", fs=fs, output="sos")


def bandpass(x: np.ndarray, fs: int = FS) -> np.ndarray:
    """Apply zero-phase 50-3000 Hz bandpass filter matching split() and truth."""
    arr = np.asarray(x, dtype=np.float64).ravel()
    if arr.size == 0:
        return arr
    sos = _bandpass_sos(int(fs))
    # sosfiltfilt requires len > padlen (default 3 * (2*sections + 1) = 27)
    if arr.size <= 30:
        return arr.copy()
    return sosfiltfilt(sos, arr)


def energy_to_db(energy: float) -> float:
    """Convert mean-square signal energy to nominal estimated dB."""
    if not math.isfinite(energy) or energy <= 1e-20:
        return 0.0
    return float(10.0 * math.log10(energy) + DB_OFFSET)


def _best_lag_gcc_phat(
    target_fft: np.ndarray,
    ref_fft: np.ndarray,
    n_fft: int,
    band_mask: np.ndarray,
    max_lag_samples: int,
    beta: float = PHAT_BETA,
    exclude_center: int | None = None,
    exclude_radius: int = 0,
) -> int:
    """Find integer lag L in [-max_lag, +max_lag] maximizing target(n) vs ref(n - L)."""
    cross = target_fft * np.conj(ref_fft)
    mag = np.abs(cross)
    band_mag = mag[band_mask]
    if band_mag.size == 0:
        return 0
    mean_mag = float(np.mean(band_mag))
    if mean_mag <= 1e-30:
        return 0

    # Floor prevents low-SNR attenuated bins from dominating after whitening.
    floor = 0.02 * mean_mag
    weighted = np.zeros_like(cross)
    weighted[band_mask] = cross[band_mask] / (np.power(band_mag, beta) + np.power(floor, beta))

    corr = irfft(weighted, n=n_fft)
    max_lag = min(max_lag_samples, n_fft // 2 - 1)
    if max_lag <= 0:
        return 0

    # Assemble contiguous lags [-max_lag .. +max_lag]
    lags_corr = np.concatenate([corr[n_fft - max_lag :], corr[: max_lag + 1]])
    if exclude_center is not None and exclude_radius > 0:
        lo = max(0, exclude_center - exclude_radius + max_lag)
        hi = min(lags_corr.size, exclude_center + exclude_radius + max_lag + 1)
        if lo < hi and (lo > 0 or hi < lags_corr.size):
            lags_corr[lo:hi] = -np.inf

    best_idx = int(np.argmax(lags_corr))
    return best_idx - max_lag


def _shift_signal(x: np.ndarray, lag: int) -> np.ndarray:
    """Shift signal so out[n] = x[n - lag], zero-padding outside bounds."""
    n = x.size
    out = np.zeros(n, dtype=np.float64)
    if lag == 0:
        out[:] = x
    elif lag > 0:
        if lag < n:
            out[lag:] = x[: n - lag]
    else:
        shift = -lag
        if shift < n:
            out[: n - shift] = x[shift:]
    return out


def _mutual_similarity(
    ref_a: np.ndarray,
    ref_b: np.ndarray,
    fs: int,
    max_lag_samples: int,
    fft_a: np.ndarray,
    fft_b: np.ndarray,
    n_fft: int,
    band_mask: np.ndarray,
) -> tuple[float, int]:
    """Energy-weighted, finite-frame bias-corrected coherence at best mutual lag."""
    lag_ab = _best_lag_gcc_phat(fft_a, fft_b, n_fft, band_mask, max_lag_samples)
    b_aligned = _shift_signal(ref_b, lag_ab)

    n = ref_a.size
    start = max(0, lag_ab)
    end = min(n, n + lag_ab)
    if end - start < COH_NPERSEG * 2:
        start, end = 0, n

    a_seg = ref_a[start:end]
    b_seg = b_aligned[start:end]
    if a_seg.size < COH_NPERSEG:
        return 0.0, lag_ab

    freqs, _, Za = stft(
        a_seg, fs=fs, window="hann", nperseg=COH_NPERSEG, noverlap=COH_NPERSEG - COH_HOP,
        boundary=None, padded=False,
    )
    _, _, Zb = stft(
        b_seg, fs=fs, window="hann", nperseg=COH_NPERSEG, noverlap=COH_NPERSEG - COH_HOP,
        boundary=None, padded=False,
    )
    if Za.shape[1] < 3:
        return 0.0, lag_ab

    fmask = (freqs >= BAND_LOW_HZ) & (freqs <= BAND_HIGH_HZ)
    Za = Za[fmask]
    Zb = Zb[fmask]

    pa_fk = np.abs(Za) ** 2
    pb_fk = np.abs(Zb) ** 2
    pa = np.sum(pa_fk, axis=1)
    pb = np.sum(pb_fk, axis=1)
    sum_pa = float(np.sum(pa))
    sum_pb = float(np.sum(pb))
    if sum_pa <= 1e-30 or sum_pb <= 1e-30:
        return 0.0, lag_ab

    # Weight bins by average normalized spectrum so unknown phone gain cancels.
    weights = 0.5 * (pa / sum_pa + pb / sum_pb)

    denom = pa * pb
    valid = denom > 1e-30
    cross = np.sum(np.conj(Za) * Zb, axis=1)

    coh = np.zeros_like(pa)
    coh[valid] = (np.abs(cross[valid]) ** 2) / denom[valid]

    # Exact null coherence per bin accounts for both frame count and non-stationary bursts.
    null_coh = np.zeros_like(pa)
    null_coh[valid] = np.minimum(
        0.95,
        COH_OVERLAP_KAPPA * np.sum(pa_fk[valid] * pb_fk[valid], axis=1) / denom[valid],
    )

    weighted_coh = float(np.sum(weights * coh))
    weighted_null = float(np.sum(weights * null_coh))
    if weighted_null >= 0.99:
        return 0.0, lag_ab

    corrected = (weighted_coh - weighted_null) / (1.0 - weighted_null)
    return float(np.clip(corrected, 0.0, 1.0)), lag_ab


def _make_crossfit_folds(n_frames: int, guard: int = 3) -> tuple[np.ndarray, np.ndarray]:
    """Split frames into two interleaved non-overlapping block groups.

    Uses a balanced 4-block pattern (1, 2, 1, 2) with guard frames dropped at each
    boundary so fold 1 and fold 2 share zero time samples and span the same window
    to stay aligned under small clock drift.
    """
    n_blocks = 4 if n_frames >= 24 else 2
    n_bounds = n_blocks - 1
    usable = n_frames - n_bounds * guard
    if usable < 4:
        # Fallback for very short windows
        mid = n_frames // 2
        return np.arange(0, mid), np.arange(mid, n_frames)

    base = usable // n_blocks
    rem = usable % n_blocks
    fold1: list[int] = []
    fold2: list[int] = []
    cursor = 0
    for b in range(n_blocks):
        size = base + (1 if b < rem else 0)
        idx = list(range(cursor, cursor + size))
        if b % 2 == 0:
            fold1.extend(idx)
        else:
            fold2.extend(idx)
        cursor += size + guard
    return np.asarray(fold1, dtype=np.intp), np.asarray(fold2, dtype=np.intp)


def _fit_single_ref(
    Y: np.ndarray, X: np.ndarray, fold: np.ndarray, ridge_rel: float = RIDGE_REL
) -> np.ndarray:
    """Per-bin complex least squares H(f) for a single reference on selected frames."""
    Yf = Y[:, fold]
    Xf = X[:, fold]
    sxx = np.sum(np.abs(Xf) ** 2, axis=1)
    sxy = np.sum(np.conj(Xf) * Yf, axis=1)
    eps = 1e-12 * float(np.mean(sxx)) + 1e-30
    return sxy / (sxx * (1.0 + ridge_rel) + eps)


def _fit_joint_refs(
    Y: np.ndarray,
    A: np.ndarray,
    B: np.ndarray,
    fold: np.ndarray,
    ridge_rel: float = RIDGE_REL,
) -> tuple[np.ndarray, np.ndarray]:
    """Per-bin joint 2x2 Hermitian least squares for (Ha(f), Hb(f)) on selected frames."""
    Yf = Y[:, fold]
    Af = A[:, fold]
    Bf = B[:, fold]

    saa = np.sum(np.abs(Af) ** 2, axis=1)
    sbb = np.sum(np.abs(Bf) ** 2, axis=1)
    sab = np.sum(np.conj(Af) * Bf, axis=1)
    say = np.sum(np.conj(Af) * Yf, axis=1)
    sby = np.sum(np.conj(Bf) * Yf, axis=1)

    eps_a = 1e-12 * float(np.mean(saa)) + 1e-30
    eps_b = 1e-12 * float(np.mean(sbb)) + 1e-30
    raa = saa * (1.0 + ridge_rel) + eps_a
    rbb = sbb * (1.0 + ridge_rel) + eps_b

    det = raa * rbb - (np.abs(sab) ** 2)
    # Cauchy-Schwarz + positive ridge guarantees det > 0, guard against underflow.
    det = np.maximum(det, 1e-60)
    ha = (rbb * say - sab * sby) / det
    hb = (raa * sby - np.conj(sab) * say) / det
    return ha, hb


def _crossfit_energies_single(
    Y: np.ndarray, X: np.ndarray, fold1: np.ndarray, fold2: np.ndarray
) -> tuple[float, float]:
    """Unbiased cross-fitted source energy and total home energy for one reference."""
    h1 = _fit_single_ref(Y, X, fold1)
    h2 = _fit_single_ref(Y, X, fold2)
    pred1 = h1[:, None] * X
    pred2 = h2[:, None] * X
    e_src = float(np.sum(np.real(np.conj(pred1) * pred2)))
    e_home = float(np.sum(np.abs(Y) ** 2))
    return e_src, e_home


def _crossfit_energies_joint(
    Y: np.ndarray, A: np.ndarray, B: np.ndarray, fold1: np.ndarray, fold2: np.ndarray
) -> tuple[float, float, float, float]:
    """Unbiased cross-fitted energies (E_a, E_b, E_joint, E_home) for two references."""
    ha1, hb1 = _fit_joint_refs(Y, A, B, fold1)
    ha2, hb2 = _fit_joint_refs(Y, A, B, fold2)

    pa1 = ha1[:, None] * A
    pa2 = ha2[:, None] * A
    pb1 = hb1[:, None] * B
    pb2 = hb2[:, None] * B

    e_a = float(np.sum(np.real(np.conj(pa1) * pa2)))
    e_b = float(np.sum(np.real(np.conj(pb1) * pb2)))
    e_joint = float(np.sum(np.real(np.conj(pa1 + pb1) * (pa2 + pb2))))
    e_home = float(np.sum(np.abs(Y) ** 2))
    return e_a, e_b, e_joint, e_home


def _prepare_ref(ref: Any, target_len: int, fs: int) -> tuple[np.ndarray | None, float, str | None]:
    """Validate, align length, bandpass, and check silence for one club reference."""
    if ref is None:
        return None, 0.0, "not connected"
    arr = np.asarray(ref, dtype=np.float64).ravel()
    if arr.size == 0:
        return None, 0.0, "silent"
    if arr.size < target_len:
        padded = np.zeros(target_len, dtype=np.float64)
        padded[: arr.size] = arr
        arr = padded
    elif arr.size > target_len:
        arr = arr[:target_len]
    bp = bandpass(arr, fs=fs)
    energy = float(np.mean(bp ** 2))
    if not math.isfinite(energy) or energy <= SILENT_ENERGY:
        return None, 0.0, "silent"
    return bp, energy, None


def _round_opt(val: float | None, digits: int = 1) -> float | None:
    if val is None or not math.isfinite(val):
        return None
    return round(float(val), digits)


def _source_db(home_db: float, share: float) -> float | None:
    if share <= 0.0 or not math.isfinite(share):
        return None
    return round(float(home_db + 10.0 * math.log10(share)), 1)


def _estimate(
    home: Any,
    club_a: Any,
    club_b: Any,
    fs: int = FS,
    max_lag_s: float = 1.5,
) -> dict[str, Any]:
    """Estimate how much sound energy at home came from club A, club B, and other."""
    home_raw = np.asarray(home, dtype=np.float64).ravel()
    n = home_raw.size
    window_s = round(float(n / fs), 3) if fs > 0 else 0.0

    home_bp = bandpass(home_raw, fs=fs) if n > 0 else np.zeros(0, dtype=np.float64)
    home_energy = float(np.mean(home_bp ** 2)) if n > 0 else 0.0
    home_db = round(energy_to_db(home_energy), 1)

    if n < STFT_NPERSEG or home_db < QUIET_DB:
        return {
            "verdict": "quiet",
            "reason": "Home recording is too quiet to separate sources.",
            "home_db": home_db,
            "similarity": 0.0,
            "clubs_together": {"db": None, "share": 0.0},
            "sources": {
                "club_a": {"db": None, "share": 0.0, "heard": False, "delay_ms": None},
                "club_b": {"db": None, "share": 0.0, "heard": False, "delay_ms": None},
                "other": {"db": None, "share": 1.0, "heard": False},
            },
            "window_s": window_s,
        }

    ref_a, energy_a, missing_a = _prepare_ref(club_a, n, fs)
    ref_b, energy_b, missing_b = _prepare_ref(club_b, n, fs)

    if ref_a is None and ref_b is None:
        return {
            "verdict": "other",
            "reason": "Neither club reference is available.",
            "home_db": home_db,
            "similarity": 0.0,
            "clubs_together": {"db": None, "share": 0.0},
            "sources": {
                "club_a": {"db": None, "share": 0.0, "heard": False, "delay_ms": None},
                "club_b": {"db": None, "share": 0.0, "heard": False, "delay_ms": None},
                "other": {"db": home_db, "share": 1.0, "heard": True},
            },
            "window_s": window_s,
        }

    max_lag_samples = int(round(max_lag_s * fs))
    # Pad enough for mutual lag search up to 2 * max_lag_s without circular wrap.
    n_fft = next_fast_len(n + 2 * max(1, 2 * max_lag_samples))
    fft_freqs = rfftfreq(n_fft, d=1.0 / fs)
    band_mask = (fft_freqs >= BAND_LOW_HZ) & (fft_freqs <= BAND_HIGH_HZ)

    fft_home = rfft(home_bp, n=n_fft)
    fft_a = rfft(ref_a, n=n_fft) if ref_a is not None else None
    fft_b = rfft(ref_b, n=n_fft) if ref_b is not None else None

    similarity = 0.0
    lag_ab = 0
    reason: str | None = None
    cant_tell = False

    if ref_a is not None and ref_b is not None and fft_a is not None and fft_b is not None:
        similarity, lag_ab = _mutual_similarity(
            ref_a, ref_b, fs, 2 * max_lag_samples, fft_a, fft_b, n_fft, band_mask
        )
        if similarity >= SIMILARITY_THRESH:
            db_a_ref = energy_to_db(energy_a)
            db_b_ref = energy_to_db(energy_b)
            if db_a_ref - db_b_ref > BLEED_DB_GAP:
                # Club B is overhearing Club A in a silent club: drop B and carry on.
                ref_b = None
                fft_b = None
                reason = "Club B phone appears to be overhearing Club A; analyzed using Club A only."
            elif db_b_ref - db_a_ref > BLEED_DB_GAP:
                ref_a = None
                fft_a = None
                reason = "Club A phone appears to be overhearing Club B; analyzed using Club B only."
            else:
                cant_tell = True
                reason = "Both clubs sound too similar to separate."
    elif ref_a is None:
        reason = f"Club A reference is {missing_a}; analyzed using Club B only."
    elif ref_b is None:
        reason = f"Club B reference is {missing_b}; analyzed using Club A only."

    # Align each active club reference to home.
    lag_a: int | None = None
    lag_b: int | None = None
    a_aligned: np.ndarray | None = None
    b_aligned: np.ndarray | None = None

    if ref_a is not None and fft_a is not None:
        lag_a = _best_lag_gcc_phat(fft_home, fft_a, n_fft, band_mask, max_lag_samples)
        a_aligned = _shift_signal(ref_a, lag_a)
    if ref_b is not None and fft_b is not None:
        lag_b = _best_lag_gcc_phat(fft_home, fft_b, n_fft, band_mask, max_lag_samples)
        # In cant_tell (same song), both refs can lock onto the same club's arrival at
        # home, leaving the second club's delayed arrival unaligned and leaking into
        # "other". If they locked to the same arrival, steer ref_b to the next peak.
        if cant_tell and lag_a is not None:
            same_arrival_lag = lag_a + lag_ab
            dup_radius = int(round(0.05 * fs))
            if abs(lag_b - same_arrival_lag) <= dup_radius:
                lag_b = _best_lag_gcc_phat(
                    fft_home,
                    fft_b,
                    n_fft,
                    band_mask,
                    max_lag_samples,
                    exclude_center=same_arrival_lag,
                    exclude_radius=dup_radius,
                )
        b_aligned = _shift_signal(ref_b, lag_b)

    # Restrict STFT to the overlap where all active aligned references have real audio
    # (avoids zero-padding edges leaking club energy into "other").
    valid_start = 0
    valid_end = n
    if lag_a is not None:
        valid_start = max(valid_start, lag_a)
        valid_end = min(valid_end, n + lag_a)
    if lag_b is not None:
        valid_start = max(valid_start, lag_b)
        valid_end = min(valid_end, n + lag_b)

    if valid_end - valid_start < STFT_NPERSEG + 8 * STFT_HOP:
        # Very short overlap fallback: evaluate full window.
        valid_start, valid_end = 0, n

    stft_kw = dict(
        fs=fs,
        window="hann",
        nperseg=STFT_NPERSEG,
        noverlap=STFT_NPERSEG - STFT_HOP,
        boundary=None,
        padded=False,
    )
    freqs, _, Y_full = stft(home_bp[valid_start:valid_end], **stft_kw)
    fmask = (freqs >= BAND_LOW_HZ) & (freqs <= BAND_HIGH_HZ)
    Y = Y_full[fmask]
    n_frames = Y.shape[1]
    guard = max(1, STFT_NPERSEG // STFT_HOP - 1)
    fold1, fold2 = _make_crossfit_folds(n_frames, guard=guard)

    delay_a_ms = _round_opt(lag_a * 1000.0 / fs, 1) if lag_a is not None else None
    delay_b_ms = _round_opt(lag_b * 1000.0 / fs, 1) if lag_b is not None else None

    if a_aligned is not None and b_aligned is not None:
        _, _, A_full = stft(a_aligned[valid_start:valid_end], **stft_kw)
        _, _, B_full = stft(b_aligned[valid_start:valid_end], **stft_kw)
        A = A_full[fmask]
        B = B_full[fmask]
        e_a_raw, e_b_raw, e_joint_raw, e_home = _crossfit_energies_joint(Y, A, B, fold1, fold2)
    elif a_aligned is not None:
        _, _, A_full = stft(a_aligned[valid_start:valid_end], **stft_kw)
        A = A_full[fmask]
        e_a_raw, e_home = _crossfit_energies_single(Y, A, fold1, fold2)
        e_b_raw = 0.0
        e_joint_raw = e_a_raw
    else:
        assert b_aligned is not None
        _, _, B_full = stft(b_aligned[valid_start:valid_end], **stft_kw)
        B = B_full[fmask]
        e_b_raw, e_home = _crossfit_energies_single(Y, B, fold1, fold2)
        e_a_raw = 0.0
        e_joint_raw = e_b_raw

    if cant_tell:
        e_joint = max(0.0, min(e_home, e_joint_raw))
        e_other = max(0.0, e_home - e_joint)
        denom = e_joint + e_other
        if denom > 0.0:
            clubs_share = e_joint / denom
            other_share = e_other / denom
        else:
            clubs_share, other_share = 0.0, 1.0

        clubs_heard = clubs_share >= HEARD_SHARE_THRESH
        other_heard = other_share >= HEARD_SHARE_THRESH
        if not clubs_heard:
            clubs_share = 0.0
        if not other_heard:
            other_share = 0.0
        total_s = clubs_share + other_share
        if total_s > 0.0:
            clubs_share /= total_s
            other_share /= total_s
        else:
            clubs_share, other_share = 0.0, 1.0
            other_heard = True

        clubs_share_r = round(clubs_share, 4)
        other_share_r = round(1.0 - clubs_share_r, 4)
        return {
            "verdict": "cant_tell",
            "reason": reason,
            "home_db": home_db,
            "similarity": round(similarity, 4),
            "clubs_together": {
                "db": _source_db(home_db, clubs_share_r) if clubs_heard else None,
                "share": clubs_share_r,
            },
            "sources": {
                "club_a": {
                    "db": None,
                    "share": None,
                    "heard": bool(clubs_heard),
                    "delay_ms": delay_a_ms if clubs_heard else None,
                },
                "club_b": {
                    "db": None,
                    "share": None,
                    "heard": bool(clubs_heard),
                    "delay_ms": delay_b_ms if clubs_heard else None,
                },
                "other": {
                    "db": _source_db(home_db, other_share_r) if other_heard else None,
                    "share": other_share_r,
                    "heard": bool(other_heard),
                },
            },
            "window_s": window_s,
        }

    # Normal separation mode: clamp negatives to 0, normalize, threshold, renormalize.
    e_a = max(0.0, e_a_raw)
    e_b = max(0.0, e_b_raw)
    e_joint = max(0.0, min(e_home, e_joint_raw))
    e_other = max(0.0, e_home - e_joint)

    denom = e_a + e_b + e_other
    if denom > 0.0:
        share_a = e_a / denom
        share_b = e_b / denom
        share_other = e_other / denom
    else:
        share_a, share_b, share_other = 0.0, 0.0, 1.0

    heard_a = (ref_a is not None) and (share_a >= HEARD_SHARE_THRESH)
    heard_b = (ref_b is not None) and (share_b >= HEARD_SHARE_THRESH)
    heard_other = share_other >= HEARD_SHARE_THRESH

    if not heard_a:
        share_a = 0.0
    if not heard_b:
        share_b = 0.0
    if not heard_other:
        share_other = 0.0

    renorm = share_a + share_b + share_other
    if renorm > 0.0:
        share_a /= renorm
        share_b /= renorm
        share_other /= renorm
    else:
        share_a, share_b, share_other = 0.0, 0.0, 1.0
        heard_other = True

    # Round shares so they sum cleanly to 1.0
    sa_r = round(share_a, 4)
    sb_r = round(share_b, 4)
    so_r = round(max(0.0, 1.0 - sa_r - sb_r), 4)
    # Fix any tiny rounding overshoot if sa_r + sb_r > 1.0
    if sa_r + sb_r > 1.0:
        if sa_r >= sb_r:
            sa_r = round(1.0 - sb_r, 4)
        else:
            sb_r = round(1.0 - sa_r, 4)
        so_r = 0.0

    db_a = _source_db(home_db, sa_r) if heard_a else None
    db_b = _source_db(home_db, sb_r) if heard_b else None
    db_other = _source_db(home_db, so_r) if heard_other else None

    clubs_share = round(min(1.0, sa_r + sb_r), 4)
    clubs_db = _source_db(home_db, clubs_share) if clubs_share > 0.0 else None

    # Verdict: "both" when clubs are within 1.5 dB AND together exceed other; else largest.
    if (
        heard_a
        and heard_b
        and share_a > 0.0
        and share_b > 0.0
        and abs(10.0 * math.log10(share_a / share_b)) <= BOTH_DB_TOL
        and (share_a + share_b) > share_other
    ):
        verdict = "both"
    elif heard_a and share_a >= share_b and share_a >= share_other:
        verdict = "club_a"
    elif heard_b and share_b > share_a and share_b >= share_other:
        verdict = "club_b"
    else:
        verdict = "other"

    return {
        "verdict": verdict,
        "reason": reason,
        "home_db": home_db,
        "similarity": round(similarity, 4),
        "clubs_together": {"db": clubs_db, "share": clubs_share},
        "sources": {
            "club_a": {
                "db": db_a,
                "share": sa_r,
                "heard": bool(heard_a),
                "delay_ms": delay_a_ms if heard_a else None,
            },
            "club_b": {
                "db": db_b,
                "share": sb_r,
                "heard": bool(heard_b),
                "delay_ms": delay_b_ms if heard_b else None,
            },
            "other": {
                "db": db_other,
                "share": so_r,
                "heard": bool(heard_other),
            },
        },
        "window_s": window_s,
    }


def split(
    home: Any,
    club_a: Any,
    club_b: Any,
    fs: int = FS,
    max_lag_s: float = 1.5,
) -> dict[str, Any]:
    """Estimate how much of the sound at home came from club A, club B and other.

    `has_ref` marks clubs we actually listened to. Without a reference a club's
    sound lands in "other", so it must be shown as unknown, not as silent.
    """
    result = _estimate(home, club_a, club_b, fs=fs, max_lag_s=max_lag_s)
    for name, ref in (("club_a", club_a), ("club_b", club_b)):
        result["sources"][name]["has_ref"] = ref is not None and bool(np.any(np.asarray(ref)))
    return result
