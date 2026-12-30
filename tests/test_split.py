"""Generated scenes with known answers. Truth comes from the scene's parts, never from split()."""

import json

import numpy as np
import pytest

from whosenoise.scenes import make_scene
from whosenoise.split import FS, split

SEEDS = range(10)
VOLUMES = [(80, 55), (55, 80), (75, 65), (60, 75), (90, 40), (70, 70)]
MIX = [(a, b, s) for a, b in VOLUMES for s in SEEDS]


def run(scene, a=None, b=None, seed=0, **options):
    x = make_scene(scene, a, b, seed=seed, **options)
    return x, split(x.home, x.club_a, x.club_b)


@pytest.fixture(scope="module")
def mixes():
    return [run("a_louder", a, b, seed=s) for a, b, s in MIX]


def test_names_the_louder_club(mixes):
    checked = 0
    for x, r in mixes:
        a, b, other = (x.truth[k] for k in ("club_a", "club_b", "other"))
        lead = a["db"] - b["db"]
        if abs(lead) >= 3 and max(a["share"], b["share"]) > other["share"]:
            assert r["verdict"] == ("club_a" if lead > 0 else "club_b")
            checked += 1
    assert checked >= 40


def _errors(results, names):
    return np.array([
        abs(r["sources"][k]["db"] - x.truth[k]["db"])
        for x, r in results for k in names if x.truth[k]["share"] >= 0.10
    ])


def test_club_levels_within_1_db_typically_and_3_db_at_worst(mixes):
    e = _errors(mixes, ("club_a", "club_b"))
    assert np.median(e) <= 1.0 and e.max() <= 3.0


def test_other_is_close_but_reads_high(mixes):
    # Known bias: crowd noise in the club phones and echo tails count as "other".
    # The limits are wider than for clubs on purpose; the README states the real error.
    e = _errors(mixes, ("other",))
    assert np.median(e) <= 3.0 and e.max() <= 5.0


def test_shares_sum_to_one_and_json_is_strict(mixes):
    for _, r in mixes:
        assert sum(s["share"] for s in r["sources"].values()) == pytest.approx(1, abs=1e-3)
        json.dumps(r, allow_nan=False)


@pytest.mark.parametrize("seed", SEEDS)
def test_club_that_is_off_is_not_blamed(seed):
    _, r = run("one_off", 80, 0, seed)
    assert r["verdict"] == "club_a" and r["sources"]["club_b"]["share"] <= 0.03
    _, r = run("one_off", 0, 80, seed)
    assert r["verdict"] == "club_b" and r["sources"]["club_a"]["share"] <= 0.03


@pytest.mark.parametrize("seed", SEEDS)
def test_both_clubs_off_is_other(seed):
    _, r = run("one_off", 0, 0, seed)
    assert r["verdict"] == "other"
    assert max(r["sources"][k]["share"] for k in ("club_a", "club_b")) <= 0.05


@pytest.mark.parametrize("seed", SEEDS)
def test_same_song_is_cant_tell(seed):
    x, r = run("same_song", 80, 70, seed)
    assert r["verdict"] == "cant_tell"
    assert r["sources"]["club_a"]["db"] is None and r["sources"]["club_b"]["share"] is None
    truth = x.truth["club_a"]["share"] + x.truth["club_b"]["share"]
    assert r["clubs_together"]["share"] == pytest.approx(truth, abs=0.2)


@pytest.mark.parametrize("seed", SEEDS)
def test_same_tempo_different_songs_can_be_told_apart(seed):
    _, r = run("a_louder", 80, 60, seed, same_bpm=True)
    assert r["verdict"] == "club_a"


@pytest.mark.parametrize("seed", SEEDS)
def test_phone_in_a_silent_club_overhearing_the_other(seed):
    _, r = run("one_off", 80, 0, seed, bleed=True)
    assert r["verdict"] == "club_a"


@pytest.mark.parametrize("seed", SEEDS)
def test_clock_drift(seed):
    _, r = run("a_louder", 80, 60, seed, drift_ppm=50)
    assert r["verdict"] == "club_a"


def test_missing_silent_and_quiet_inputs():
    x = make_scene("a_louder", seed=3)
    r = split(x.home, x.club_a, None)
    assert r["verdict"] == "club_a" and r["reason"] and not r["sources"]["club_b"]["heard"]
    assert r["sources"]["club_a"]["has_ref"] and not r["sources"]["club_b"]["has_ref"]
    r = split(x.home, np.zeros_like(x.home), x.club_b)
    assert not r["sources"]["club_a"]["heard"] and r["reason"]
    assert split(x.home, None, None)["verdict"] == "other"
    assert split(np.zeros(8 * FS), x.club_a, x.club_b)["verdict"] == "quiet"


def test_scenes_repeat_exactly():
    a, b = make_scene("a_louder", seed=4), make_scene("a_louder", seed=4)
    assert np.array_equal(a.home, b.home) and a.truth == b.truth
