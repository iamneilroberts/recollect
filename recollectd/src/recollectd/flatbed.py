"""Split one flatbed scan into one box per print (#3). Work on a small copy: the background is the median colour of a
thin ring round the edge (white lid, or dark film holder). A pixel is content when its colour differs from the
background. Closing then opening fills print interiors and drops dust; each remaining blob is a print. Boxes are
axis-aligned only, so the original pixels are never resampled. With film=True a blob much longer than wide is a
negative strip and is cut into frames at the even film-base gaps between them."""
import cv2
import numpy as np
from PIL import Image

MARGIN_IN = 0.05     # inches of margin added round each box
DEFAULT_DPI = 300    # assumed scan resolution when none is known
WORK_SIDE = 1000     # long side of the copy used for detection
RING = 0.02          # share of the short side sampled as background ring
DIFF = 30            # a pixel is content when a channel differs from the background by more than this (0..255)
KERNEL = 0.01        # morphology kernel, share of the short side
MIN_AREA = 0.01      # a blob smaller than this share of the image is not a print
MIN_SIDE_IN = 0.5    # a blob with a shorter side than this many inches is a scrap (only when dpi is known)
STRIP_ASPECT = 2.0   # film: a blob longer than this many times its width is a negative strip
GAP_LEVEL = 0.8      # film: a profile value this far up from its median toward its maximum counts as film base
GAP_MAX = 0.06       # film: a gap run is at most this share of the strip length
FRAME_MIN = 0.25     # film: a frame is at least this share of the strip's short side long


def _blobs(a: np.ndarray, dpi: int | None) -> list[list[int]]:
    h, w = a.shape[:2]
    s = min(h, w)
    r = max(int(s * RING), 1)
    ring = np.concatenate([a[:r].reshape(-1, 3), a[-r:].reshape(-1, 3), a[:, :r].reshape(-1, 3), a[:, -r:].reshape(-1, 3)])
    bg = np.median(ring, axis=0)
    m = (np.abs(a.astype(np.int16) - bg).max(axis=2) > DIFF).astype(np.uint8)
    k = cv2.getStructuringElement(cv2.MORPH_RECT, (max(int(s * KERNEL), 1),) * 2)
    m = cv2.morphologyEx(cv2.morphologyEx(m, cv2.MORPH_CLOSE, k), cv2.MORPH_OPEN, k)
    cs, _ = cv2.findContours(m, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    out = []
    for c in cs:
        x, y, bw, bh = cv2.boundingRect(c)
        if bw * bh < MIN_AREA * h * w:
            continue
        if dpi and min(bw, bh) < MIN_SIDE_IN * dpi:
            continue
        out.append([x, y, x + bw, y + bh])
    return out


def _merge(bs: list[list[int]]) -> list[list[int]]:
    bs = [b[:] for b in bs]
    again = True
    while again:
        again = False
        for i in range(len(bs)):
            for j in range(i + 1, len(bs)):
                a, b = bs[i], bs[j]
                if a[0] < b[2] and b[0] < a[2] and a[1] < b[3] and b[1] < a[3]:
                    bs[i] = [min(a[0], b[0]), min(a[1], b[1]), max(a[2], b[2]), max(a[3], b[3])]
                    del bs[j]
                    again = True
                    break
            if again:
                break
    return bs


def _frames(a: np.ndarray, b: list[int]) -> list[list[int]]:
    """Cut one strip box into frames at the bright, even gaps along its long axis."""
    x0, y0, x1, y1 = b
    horiz = (x1 - x0) >= (y1 - y0)
    g = a[y0:y1, x0:x1].astype(np.float32).mean(axis=2)
    p = g.mean(axis=0 if horiz else 1)
    n, short = len(p), min(x1 - x0, y1 - y0)
    med = np.median(p)
    hi = p >= med + GAP_LEVEL * (p.max() - med)
    cuts, i = [], 0
    while i < n:
        if hi[i]:
            j = i
            while j < n and hi[j]:
                j += 1
            if i > 0 and j < n and j - i <= GAP_MAX * n:
                cuts.append((i + j) // 2)
            i = j
        else:
            i += 1
    edges = [0] + cuts + [n]
    out = []
    for s, e in zip(edges, edges[1:]):
        if e - s >= FRAME_MIN * short:
            out.append([x0 + s, y0, x0 + e, y1] if horiz else [x0, y0 + s, x1, y0 + e])
    return out or [b]


def split_prints(im: Image.Image, dpi: int | None = None, film: bool = False) -> list[tuple[int, int, int, int]]:
    """Boxes (x0, y0, x1, y1) in full-resolution pixels, one per print (or film frame), in reading order."""
    W, H = im.size
    f = min(1.0, WORK_SIDE / max(W, H))
    small = im.convert("RGB").resize((max(int(W * f), 1), max(int(H * f), 1)), Image.BILINEAR) if f < 1 else im.convert("RGB")
    a = np.asarray(small)
    bs = _blobs(a, round(dpi * f) if dpi else None)
    bs = _merge(bs)
    if film:
        out = []
        for b in bs:
            w, h = b[2] - b[0], b[3] - b[1]
            out += _frames(a, b) if max(w, h) > STRIP_ASPECT * min(w, h) else [b]
        bs = out
    if not bs:
        return []
    mg = round(MARGIN_IN * (dpi or DEFAULT_DPI))
    boxes = [(max(int(b[0] / f) - mg, 0), max(int(b[1] / f) - mg, 0), min(int(b[2] / f) + mg, W), min(int(b[3] / f) + mg, H)) for b in bs]
    row = float(np.median([b[3] - b[1] for b in boxes])) / 2
    boxes.sort(key=lambda b: (b[1] + b[3]) / 2)
    rows: list[list] = []
    for b in boxes:
        if rows and abs((b[1] + b[3]) / 2 - np.mean([(r[1] + r[3]) / 2 for r in rows[-1]])) <= row:
            rows[-1].append(b)
        else:
            rows.append([b])
    return [b for r in rows for b in sorted(r, key=lambda b: b[0])]


def crop_all(im: Image.Image, boxes) -> list[Image.Image]:
    """One crop per box, no resampling."""
    return [im.crop(tuple(b)) for b in boxes]
