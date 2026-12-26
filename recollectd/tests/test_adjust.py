import numpy as np

from recollectd.adjust import adjust, clean

COLORS = [[0, 0, 0], [255, 255, 255], [40, 30, 25], [128, 128, 128], [200, 150, 100], [30, 90, 200], [250, 240, 10]]
# computed with web/src/adjust.ts (adjustPixel), the browser preview: the saved copy must match it
EXPECTED = [
    ({}, COLORS),
    ({"brightness": 50}, [[0, 0, 0], [255, 255, 255], [47, 35, 29], [150, 150, 150], [234, 176, 117], [35, 105, 234], [255, 255, 12]]),
    ({"warmth": 80}, [[0, 0, 0], [255, 255, 230], [43, 30, 23], [139, 128, 116], [217, 150, 90], [33, 90, 181], [255, 240, 9]]),
    ({"warmth": -60, "saturation": 40}, [[0, 0, 0], [231, 255, 255], [40, 29, 25], [116, 129, 140], [198, 148, 87], [5, 92, 255], [236, 247, 0]]),
    ({"shadows": 70, "highlights": -60}, [[0, 0, 0], [255, 255, 255], [57, 47, 42], [128, 128, 128], [191, 141, 91], [42, 102, 212], [234, 224, 0]]),
    ({"contrast": 60, "saturation": -100}, [[0, 0, 0], [255, 255, 255], [19, 19, 19], [128, 128, 128], [165, 165, 165], [74, 74, 74], [238, 238, 238]]),
    ({"contrast": -50, "shadows": -40, "highlights": 50, "brightness": -30},
     [[0, 0, 0], [234, 234, 234], [37, 28, 23], [118, 118, 118], [182, 136, 91], [31, 85, 185], [228, 219, 10]]),
    ({"tint": 60}, [[0, 0, 0], [255, 211, 255], [40, 25, 25], [128, 106, 128], [200, 124, 100], [30, 74, 200], [250, 199, 10]]),
    ({"tint": -80, "warmth": 30, "brightness": -20},
     [[0, 0, 0], [247, 255, 231], [39, 36, 23], [124, 155, 116], [194, 181, 91], [29, 109, 181], [243, 255, 9]]),
    ({k: 100 for k in ("brightness", "warmth", "contrast", "saturation", "shadows", "highlights")},
     [[0, 0, 0], [255, 255, 255], [131, 92, 70], [255, 244, 201], [255, 245, 74], [86, 242, 255], [255, 255, 0]]),
]


def test_adjust_matches_the_browser_preview_on_known_colors():
    a = np.array([COLORS], dtype=np.uint8)
    for p, want in EXPECTED:
        assert adjust(a, p)[0].tolist() == want, p


def test_only_moved_sliders_in_range_are_kept():
    assert clean({"brightness": 0, "warmth": 250, "contrast": -12.4, "saturation": True, "x": 5, "shadows": "9"}) == \
        {"warmth": 100, "contrast": -12}
