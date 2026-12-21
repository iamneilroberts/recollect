import numpy as np
from PIL import Image

import recollectd.stage0 as stage0
from recollectd.enhance import enhance


def sat(a):
    a = a.astype(float)
    return float(np.median((a.max(2) - a.min(2)) / np.maximum(a.max(2), 1)))


def dark_warm_photo():
    """A dark flash photo: mostly warm near-black, a lit face-coloured patch, a white tablecloth."""
    rng = np.random.default_rng(0)
    a = np.zeros((400, 300, 3), np.float32)
    a[:] = (14, 8, 6)
    a[100:200, 100:200] = (90, 55, 40)    # skin in shadow
    a[300:340, 50:250] = (235, 235, 230)  # white highlight
    return Image.fromarray(np.clip(a + rng.normal(0, 2, a.shape), 0, 255).astype(np.uint8))


def test_dark_photo_brightened_without_turning_orange():
    im = dark_warm_photo()
    out, p = enhance(im)
    before, after = np.asarray(im)[110:190, 110:190], np.asarray(out)[110:190, 110:190]
    assert p["gamma"] < 1 and not p["bw"]
    assert after.mean() > before.mean() * 1.3  # brighter
    # v1 kept ~96% of the saturation and made photo 01 orange (2026-12-20); v2 keeps ~76%
    assert sat(after) < 0.85 * sat(before)


def test_black_and_white_print_stays_neutral():
    # a slightly warm-toned grey print, as this scanner reads it (green ~6% high)
    a = np.tile(np.linspace(20, 230, 300, dtype=np.float32), (200, 1))[..., None] * [1.0, 0.99, 0.97] * [1.0, 1.061, 1.008]
    out, p = enhance(Image.fromarray(np.clip(a, 0, 255).astype(np.uint8)))
    o = np.asarray(out).astype(int)
    assert p["bw"] and np.abs(o[..., 0] - o[..., 1]).max() <= 1 and np.abs(o[..., 1] - o[..., 2]).max() <= 1


def test_dark_colour_photo_is_not_called_black_and_white():
    _, p = enhance(dark_warm_photo())
    assert not p["bw"]


def test_enhancement_failure_still_makes_plain_copies(tmp_path, monkeypatch):
    def boom(im):
        raise ValueError("bad")
    monkeypatch.setattr(stage0, "enhance", boom)
    src = tmp_path / "a.png"
    Image.new("RGB", (600, 400), (120, 60, 40)).save(src)
    p = stage0.prepare(src, tmp_path / "work")
    assert p.enhance is None and p.web.exists() and p.thumb.exists()


def test_prepare_records_settings(tmp_path):
    src = tmp_path / "a.png"
    dark_warm_photo().save(src)
    p = stage0.prepare(src, tmp_path / "work")
    assert p.enhance["v"] == 1 and set(p.enhance) >= {"bw", "lo", "hi", "gamma"}
