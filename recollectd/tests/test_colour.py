import numpy as np
from PIL import Image, ImageOps

from recollectd.colour import profile
from test_dhash import on_bed, photo


def solid(rgb, w=600, h=800) -> Image.Image:
    return Image.new("RGB", (w, h), rgb)


def names(im: Image.Image) -> list[str]:
    return [c["name"] for c in profile(im)]


def test_solid_colours():
    for rgb, name in [((200, 40, 40), "red"), ((230, 130, 30), "orange"), ((230, 200, 40), "yellow"), ((60, 150, 60), "green"),
                      ((40, 90, 200), "blue"), ((120, 60, 160), "purple"), ((230, 120, 170), "pink"), ((110, 70, 40), "brown")]:
        assert profile(solid(rgb)) == [{"name": name, "share": 1.0}], name


def test_greyscale_gradient_is_black_and_white():
    g = np.tile(np.linspace(0, 255, 600, dtype=np.uint8), (800, 1))
    assert profile(Image.fromarray(g).convert("RGB")) == [{"name": "bw", "share": 1}]
    assert names(photo(1).convert("L").convert("RGB")) == ["bw"]  # a black and white print


def test_sepia_toned_print():
    toned = ImageOps.colorize(photo(1).convert("L"), black=(40, 26, 13), white=(240, 225, 200))
    assert profile(toned) == [{"name": "sepia", "share": 1}]
    assert names(on_bed(toned, border=0.06)) == ["sepia"]


def test_mostly_blue_sky():
    r = np.random.default_rng(0)
    a = np.zeros((800, 600, 3), np.float32)
    a[:560] = np.linspace([110, 160, 220], [170, 200, 240], 560)[:, None, :]  # sky, darker at the top
    a[560:] = (70, 120, 50) + r.normal(0, 30, (240, 600, 1))  # grass, with texture
    a += r.normal(0, 6, a.shape)
    p = profile(Image.fromarray(a.clip(0, 255).astype(np.uint8)))
    # an even sky at the edge is trimmed like a border (up to 30% of the height), so blue counts a little less than it shows
    assert [c["name"] for c in p] == ["blue", "green"] and 0.5 <= p[0]["share"] <= 0.8


def test_border_and_bed_do_not_count():
    blue = solid((40, 90, 200))
    yellowed = Image.new("RGB", (720, 960), (240, 228, 190))  # an old print's yellowed border
    yellowed.paste(blue, (60, 80))
    assert profile(on_bed(yellowed)) == [{"name": "blue", "share": 1.0}]


def test_few_colours_and_blank():
    assert len(profile(photo(3))) <= 3 and all(c["share"] >= 0.12 for c in profile(photo(3)))
    assert profile(solid((5, 5, 5))) == [] and profile(solid((250, 250, 248))) == []


def _cast(im, gain, lift) -> Image.Image:
    return Image.fromarray((np.asarray(im, np.float32) * gain + lift).clip(0, 255).astype(np.uint8))


def test_red_cast_of_a_faded_print_is_taken_out():
    r = np.random.default_rng(1)
    a = np.zeros((800, 600, 3), np.float32)
    a[:] = np.linspace(90, 210, 600)[None, :, None] + r.normal(0, 6, (800, 600, 1))  # a grey wall, lit from one side
    a[150:500, 100:300] = (40, 90, 200)  # a blue shirt
    a[540:720] = (60, 150, 60) + r.normal(0, 15, (180, 600, 1))  # grass
    faded = _cast(a, (1.12, 0.96, 0.9), (14, 0, 0))  # the print gone red as its cyan dye faded
    assert names(faded) == names(Image.fromarray(a.clip(0, 255).astype(np.uint8))) == ["green", "blue"]


def test_faded_monochrome_print_with_a_cast_is_black_and_white():
    magenta = _cast(photo(1).convert("L").convert("RGB"), (1.06, 0.93, 1.03), (8, 0, 6))
    assert profile(magenta) == [{"name": "bw", "share": 1}]
