from pathlib import Path

import pytest
from PIL import Image

from recollectd.rotate import detect_rotation, face_sums, pick
from recollectd.stage0 import crop_to_print

ORIG = Path.home() / "recollect-calibration" / "enhance-trial" / "orig"
SCANS = sorted(ORIG.glob("*.png"))


def cropped(path):
    with Image.open(path) as im:
        im.load()
        return crop_to_print(im.convert("RGB"), 300)


def test_real_scans_chosen_rotations(capsys):
    if not SCANS:
        pytest.skip("no calibration scans")
    with capsys.disabled():
        print()
        for p in SCANS:
            s = face_sums(cropped(p))
            print(f"rotation {p.name}: {pick(s)} deg  " +
                  " ".join(f"{r}:{v[1]}f/{v[0]:.2f}" for r, v in s.items()))


def test_inverse_rotation_detected():
    base = None
    for p in SCANS:
        im = cropped(p)
        sums = face_sums(im)
        r = pick(sums)
        if sums[r][0] >= 0.9:  # confident (a pick of 0 with no faces is not)
            base = im.rotate(-r, expand=True)  # upright version
            break
    if base is None:
        pytest.skip("no confident rotation on any scan")
    for r in (0, 90, 180, 270):
        turned = base.rotate(r, expand=True)  # turned ccw by r; clockwise r makes it upright again
        assert detect_rotation(turned) == r


def test_blank_is_zero():
    assert detect_rotation(Image.new("RGB", (800, 600), (240, 240, 240))) == 0


def test_failure_falls_back_to_zero(monkeypatch):
    import recollectd.rotate as rot
    monkeypatch.setattr(rot, "MODEL", Path("/nonexistent.onnx"))
    monkeypatch.setattr(rot, "_detector", None)
    assert detect_rotation(Image.new("RGB", (100, 100))) == 0
