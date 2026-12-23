"""Unknown-face groups (issue #9): unnamed faces that look alike, so one answer names them all.
Pure: faces + embeddings in, groups of face ids out. Embeddings stay on the homelab; only ids are posted."""
import numpy as np

BLOCK = 1024
NEVER = -1e9  # two faces in one photo are never one person


def _average_linkage(sims: np.ndarray, photos: np.ndarray, t: float) -> list[list[int]]:
    """Joins the two groups with the highest mean similarity while it is at least t."""
    m = len(sims)
    sums = sims.astype(np.float64)
    sums[photos[:, None] == photos[None, :]] = NEVER
    np.fill_diagonal(sums, -np.inf)
    sizes = np.ones(m)
    members = [[i] for i in range(m)]
    while True:
        avg = sums / np.outer(sizes, sizes)
        a, b = np.unravel_index(int(np.argmax(avg)), avg.shape)
        if avg[a, b] < t:
            break
        sums[a, :] += sums[b, :]
        sums[:, a] += sums[:, b]
        sums[b, :] = sums[:, b] = sums[a, a] = -np.inf
        sizes[a] += sizes[b]
        members[a] += members[b]
        members[b] = []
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
