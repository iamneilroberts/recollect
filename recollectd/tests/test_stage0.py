import shutil

import pytest
import numpy as np
from PIL import Image

from conftest import REAL_SCAN
from recollectd.stage0 import find_box, prepare


@pytest.mark.skipif(not REAL_SCAN.exists(), reason="real scan not on this machine")
def test_crop_real_scan(tmp_path):
    src = tmp_path / "scan.png"
    shutil.copy(REAL_SCAN, src)
    with Image.open(src) as im:
        full, dpi_in = im.size, round(im.info["dpi"][0])
        x0, y0, x1, y1 = find_box(im)
    p = prepare(src, tmp_path / "work")
    print("print width px:", full[0], "->", p.print_w_in * dpi_in)
    assert full[0] == 2550 and (x1 - x0) < 0.8 * full[0] and (y0, y1) == (0, full[1])
    assert (p.width, p.height) == full  # original is the whole scan
    assert p.dpi == dpi_in
    assert p.print_w_in * dpi_in > (x1 - x0) + 20  # margin present
    assert p.print_w_in * dpi_in < 0.8 * full[0]
    assert p.bytes == src.stat().st_size


def test_dark_print_keeps_content():
    a = np.zeros((600, 2550, 3), np.uint8)
    a[:, 800:1700] = 5  # near-black print area
    a[::10, 800:1700] = 120  # 10% of rows clearly brighter in every column
    box = find_box(Image.fromarray(a))
    assert box == (800, 0, 1700, 600)


def test_uniform_image_keeps_full_frame(tmp_path):
    src = tmp_path / "blank.png"
    Image.new("RGB", (600, 400), (240, 240, 240)).save(src, dpi=(300, 300))
    p = prepare(src, tmp_path / "work")
    assert (p.print_w_in, p.print_h_in) == (2.0, 1.333)


def test_derivatives(tmp_path):
    big, small = tmp_path / "big.png", tmp_path / "small.png"
    Image.new("RGB", (3000, 2000), (200, 30, 30)).save(big)
    Image.new("RGB", (300, 200), (200, 30, 30)).save(small)
    p = prepare(big, tmp_path / "work")
    with Image.open(p.web) as w, Image.open(p.thumb) as t:
        assert w.format == t.format == "WEBP"
        assert max(w.size) == 2048 and max(t.size) == 400
    q = prepare(small, tmp_path / "work")
    with Image.open(q.web) as w, Image.open(q.thumb) as t:
        assert max(w.size) == 300 and max(t.size) == 300
