"""Time-aware face matching (docs/summaries/m2-plan.md). Pure: labels + embeddings in, updates out."""
import math

import numpy as np

AGE_PENALTY = 0.05
G_CAP = 2.0
G_UNKNOWN = 0.5
OUT_OF_LIFE = 0.15


def _t(f: dict) -> float | None:
    lo, hi = f.get("year_lo"), f.get("year_hi")
    if lo is None or hi is None:
        return None
    return (lo + hi) / 2


def _gap(t_f, t_s, birth) -> float:
    if t_f is None or t_s is None:
        return G_UNKNOWN
    if birth is not None:
        return abs(math.log((max(0, t_f - birth) + 1) / (max(0, t_s - birth) + 1)))
    return abs(t_f - t_s) / 10


def suggest(open_faces: list[dict], labels: dict, emb: dict, suggest_t: float = 0.40) -> list[dict]:
    """open_faces: [{face_id, year_lo, year_hi, date_locked}]; labels: the /agent/faces/labels body;
    emb: face_id -> normalised embedding. Returns one update per open face that has an embedding."""
    people = {p["id"]: p for p in labels["people"]}
    rejected = {(r["face_id"], r["person_id"]) for r in labels.get("rejected", [])}
    samples: dict[str, list[tuple[str, np.ndarray, float | None]]] = {}
    for c in labels["confirmed"]:
        e = emb.get(c["face_id"])
        if e is not None and c["person_id"] in people:
            samples.setdefault(c["person_id"], []).append((c["face_id"], e, _t(c)))
    updates = []
    for f in open_faces:
        fe = emb.get(f["face_id"])
        if fe is None:
            continue
        t_f, lo, hi = _t(f), f.get("year_lo"), f.get("year_hi")
        best = None  # (adjusted, sample_id, sample_t, sim, birth)
        per_person: dict[str, float] = {}  # best adjusted score per person, for the margin
        for pid, ss in samples.items():
            if (f["face_id"], pid) in rejected:
                continue
            p = people[pid]
            b, d = p.get("birth_year"), p.get("death_year")
            penalty = 0.0
            if lo is not None and hi is not None and (
                    (b is not None and hi < b - 1) or (d is not None and lo > d + 1)):
                if f.get("date_locked"):
                    continue
                penalty = OUT_OF_LIFE
            for sid, se, st in ss:
                sim = float(np.dot(fe, se))
                adj = sim - AGE_PENALTY * min(_gap(t_f, st, b), G_CAP) - penalty
                per_person[pid] = max(adj, per_person.get(pid, adj))
                if best is None or adj > best[0]:
                    best = (adj, sid, st, sim, b, pid)
        if best is not None and best[0] >= suggest_t:
            adj, sid, st, sim, b, pid = best
            age = round(st - b) if (st is not None and b is not None) else None  # age in the sample photo
            # how far it beats the next person (lookalike siblings score close); auto-tags need a clear margin
            others = [v for k, v in per_person.items() if k != pid]
            margin = adj - max(others) if others else adj
            basis = {"sample_face_id": sid, "sample_year": None if st is None else round(st),
                     "age_then": age, "similarity": round(sim, 4), "margin": round(margin, 4)}
            updates.append({"face_id": f["face_id"], "person_id": pid,
                            "match_score": round(adj, 4), "match_basis": basis})
        else:
            updates.append({"face_id": f["face_id"], "person_id": None, "match_score": None, "match_basis": None})
    return updates
