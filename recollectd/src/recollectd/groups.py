"""Unknown-face groups (issue #9): unnamed faces that look alike, so one answer names them all.
Pure: faces + embeddings in, groups of face ids out. Embeddings stay on the homelab; only ids are posted."""
import numpy as np

BLOCK = 1024
NEVER = -1e9  # two faces in one photo are never one person


def _average_linkage(sims: np.ndarray, photos: np.ndarray, t: float) -> list[list[int]]:
    """Joins the two groups with the highest mean similarity while it is at least t (ties: lowest index first).
    Keeps each row's best partner, so a merge costs O(m) plus a rescan of the rows whose best partner was merged."""
    m = len(sims)
    sums = sims.astype(np.float64)
    sums[photos[:, None] == photos[None, :]] = NEVER
    np.fill_diagonal(sums, -np.inf)
    sizes = np.ones(m)
    avg = sums.copy()
    best, arg = avg.max(axis=1), avg.argmax(axis=1)
    members = [[i] for i in range(m)]
    while True:
        a = int(np.argmax(best))
        if best[a] < t:
            break
        b = int(arg[a])
        sums[a, :] += sums[b, :]
        sums[:, a] = sums[a, :]
        sums[a, a] = sums[b, :] = sums[:, b] = -np.inf
        sizes[a] += sizes[b]
        avg[a, :] = avg[:, a] = sums[a, :] / (sizes[a] * sizes)
        avg[b, :] = avg[:, b] = -np.inf
        best[b] = -np.inf
        members[a] += members[b]
        members[b] = []
        for k in np.nonzero((arg == a) | (arg == b))[0]:
            if k != b:
                best[k], arg[k] = avg[k].max(), avg[k].argmax()
        col = avg[:, a]
        better = (col > best) | ((col == best) & (a < arg))
        better[a] = better[b] = False
        best[better], arg[better] = col[better], a
    return [g for g in members if g]


def group_faces(faces: list[dict], emb: dict, t: float = 0.40, min_size: int = 2) -> list[list[str]]:
    """faces: [{face_id, photo_id}] (the unknown faces); emb: face_id -> normalised embedding.
    Average linkage on cosine similarity: two groups join while their mean similarity is at least t, and never when
    they share a photo. Groups can only join through a pair at or above t, so each connected part of that graph is
    clustered on its own. Returns groups of min_size or more, largest first, each sorted by face id."""
    fs = sorted((f for f in faces if f["face_id"] in emb), key=lambda f: f["face_id"])
    if len(fs) < min_size:
        return []
    ids = [f["face_id"] for f in fs]
    photos = np.array([f["photo_id"] for f in fs])
    e = np.stack([np.asarray(emb[i], dtype=np.float32) for i in ids])
    n = len(ids)
    parent = list(range(n))

    def root(i: int) -> int:
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    for s in range(0, n, BLOCK):
        rows, cols = np.nonzero(e[s:s + BLOCK] @ e.T >= t)
        for i, j in zip(rows + s, cols):
            if i < j:
                parent[root(i)] = root(j)
    parts: dict[int, list[int]] = {}
    for i in range(n):
        parts.setdefault(root(i), []).append(i)
    out = []
    for idx in parts.values():
        if len(idx) < min_size:
            continue
        sub = e[idx]
        for g in _average_linkage(sub @ sub.T, photos[idx], t):
            if len(g) >= min_size:
                out.append(sorted(ids[idx[k]] for k in g))
    return sorted(out, key=lambda g: (-len(g), g[0]))
