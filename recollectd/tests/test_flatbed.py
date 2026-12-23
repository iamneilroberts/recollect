import numpy as np
from PIL import Image

from recollectd.flatbed import crop_all, split_prints

W, H, DPI = 2550, 3500, 300
RNG = np.random.default_rng(1)


def _canvas(bg):
    a = np.full((H, W, 3), bg, np.float32)
    return a + RNG.normal(0, 2, a.shape)


def _content(a, r, lo=70, hi=170):
    x0, y0, x1, y1 = r
    a[y0:y1, x0:x1] = RNG.uniform(lo, hi, (y1 - y0, x1 - x0, 1)) + RNG.uniform(-15, 15, (y1 - y0, x1 - x0, 3))


def _img(a):
    return Image.fromarray(np.clip(a, 0, 255).astype(np.uint8))


def _dust(a):
    for x, y in [(100, 100), (1200, 1700), (2400, 3300), (600, 2800)]:
        a[y, x] = 0
    a[3300:3310, 300:310] = 30


PRINTS = [(200, 200, 1100, 1000), (1400, 250, 2300, 1100), (300, 1500, 1400, 2500)]


def _inside(box, r, slack):
    return (box[0] <= r[0] and box[1] <= r[1] and box[2] >= r[2] and box[3] >= r[3]
            and r[0] - box[0] <= slack and r[1] - box[1] <= slack and box[2] - r[2] <= slack and box[3] - r[3] <= slack)


def test_three_prints_in_reading_order():
    a = _canvas(245)
    for r in PRINTS:
        _content(a, r)
    a[1560:1570, 310:1390] = 250  # near-white border inside the third print
    a[1560:2490, 310:320] = 250
    _dust(a)
    boxes = split_prints(_img(a), dpi=DPI)
    assert len(boxes) == 3
    for b, r in zip(boxes, PRINTS):
        assert _inside(b, r, 15 + 8)


def test_dust_and_tiny_scrap_ignored():
    a = _canvas(245)
    _content(a, PRINTS[0])
    _content(a, (2000, 3000, 2090, 3090))  # 0.3 inch scrap
    _dust(a)
    assert len(split_prints(_img(a), dpi=DPI)) == 1


def test_dark_holder_with_bright_windows():
    a = _canvas(20)
    wins = [(300, 300, 1000, 1000), (1400, 300, 2100, 1000)]
    for r in wins:
        _content(a, r, 150, 230)
    _dust(a)
    for film in (False, True):
        boxes = split_prints(_img(a), dpi=DPI, film=film)
        assert len(boxes) == 2 and boxes[0][0] < boxes[1][0]


def test_negative_strip_split_into_frames():
    a = _canvas(0)
    a[:] = (230, 150, 90)
    a += RNG.normal(0, 2, a.shape)
    x = 200
    frames = []
    for _ in range(4):
        a[400:1000, x:x + 450] = (90, 60, 40) + RNG.uniform(-25, 25, (600, 450, 3))
        frames.append(x)
        x += 450 + 40
    a[:300] = 20
    a[1100:] = 20
    a[:, :100] = 20
    a[:, x + 100:] = 20
    boxes = split_prints(_img(a), dpi=DPI, film=True)
    assert len(boxes) == 4
    assert [b[0] for b in boxes] == sorted(b[0] for b in boxes)


def test_empty_lid_gives_nothing():
    assert split_prints(_img(_canvas(245)), dpi=DPI) == []


def test_clamped_to_image_and_crop_all():
    a = _canvas(245)
    _content(a, (0, 0, 800, 800))
    im = _img(a)
    boxes = split_prints(im, dpi=DPI)
    assert len(boxes) == 1 and boxes[0][0] == 0 and boxes[0][1] == 0
    crops = crop_all(im, boxes)
    assert crops[0].size == (boxes[0][2] - boxes[0][0], boxes[0][3] - boxes[0][1])
