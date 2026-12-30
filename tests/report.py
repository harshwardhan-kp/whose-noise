"""Accuracy table for the README. Seeds differ from the ones used in the tests.

Run: uv run --python 3.12 python tests/report.py
"""

import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from whosenoise.scenes import make_scene  # noqa: E402
from whosenoise.split import split  # noqa: E402

CASES = [
    ("A louder", "a_louder", 80, 55, {}, {"club_a"}),
    ("B louder", "b_louder", 55, 80, {}, {"club_b"}),
    ("A slightly louder", "a_louder", 72, 64, {}, {"club_a"}),
    ("Same song in both", "same_song", 75, 75, {}, {"cant_tell"}),
    ("Club B off", "one_off", 80, 0, {}, {"club_a"}),
    ("Both clubs off", "one_off", 0, 0, {}, {"other"}),
    ("Different songs, same tempo", "a_louder", 80, 60, {"same_bpm": True}, {"club_a"}),
    ("Silent club's phone overhears A", "one_off", 80, 0, {"bleed": True}, {"club_a"}),
    ("Fast clock drift (50 ppm)", "a_louder", 80, 60, {"drift_ppm": 50}, {"club_a"}),
]


def cell(errors):
    if not errors:
        return "-"
    return f"{np.median(errors):.1f} / {np.percentile(errors, 95):.1f} / {max(errors):.1f}"


def main(runs=100):
    print(f"{runs} generated scenes per row. dB error is median / 95th percentile / worst.\n")
    print("| Scene | Right answer | Clubs, dB error | Other, dB error |\n|---|---|---|---|")
    for name, scene, a, b, options, right in CASES:
        hits, clubs, other = 0, [], []
        for seed in range(1000, 1000 + runs):
            x = make_scene(scene, a, b, seed=seed, **options)
            r = split(x.home, x.club_a, x.club_b)
            hits += r["verdict"] in right
            for k in ("club_a", "club_b", "other"):
                est = r["sources"][k]["db"]
                if x.truth[k]["share"] >= 0.10 and r["verdict"] != "cant_tell":
                    # A source that was missed entirely counts as a 40 dB error.
                    err = 40.0 if est is None else abs(est - x.truth[k]["db"])
                    (other if k == "other" else clubs).append(err)
        print(f"| {name} | {hits}/{runs} | {cell(clubs)} | {cell(other)} |")


if __name__ == "__main__":
    main()
