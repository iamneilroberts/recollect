import numpy as np

from recollectd.match import suggest


def unit(*v):
    a = np.array(v, dtype=np.float32)
    return a / np.linalg.norm(a)


def lab(confirmed, people=None, rejected=()):
    return {"people": people or [{"id": "P", "birth_year": 1990, "death_year": None}],
            "confirmed": confirmed, "rejected": [{"face_id": f, "person_id": p} for f, p in rejected], "open": []}


def c(fid, pid, y):
    return {"face_id": fid, "person_id": pid, "year_lo": y, "year_hi": y}


def of(fid, y, locked=False):
    return {"face_id": fid, "year_lo": y, "year_hi": y, "date_locked": locked}


def test_nearest_in_time_sample_wins_for_child_chain():
    # infant sample is a bit closer in raw cosine, but the toddler's age-2 sample is nearer in time
    emb = {"infant": unit(1, 0.0), "adult": unit(0.0, 1), "new": unit(0.8, 0.6), "age1": unit(1, 0.05), "age3": unit(0.8, 0.55)}
    labels = lab([c("age1", "P", 1991), c("age3", "P", 1993), c("adult", "P", 2020)])
    [u] = suggest([of("new", 1992)], labels, emb)
    assert u["person_id"] == "P"
    assert u["match_basis"]["sample_face_id"] == "age3"  # cosine ~1.0 and gap ln(4/3) beats age1
    assert u["match_basis"]["age_then"] == 3 and u["match_basis"]["sample_year"] == 1993  # age in the sample photo
    assert u["match_score"] < u["match_basis"]["similarity"]  # time penalty applied


def test_time_gap_changes_winner():
    emb = {"near": unit(1, 0.4), "far": unit(1, 0.1), "new": unit(1, 0)}
    labels = lab([c("near", "P", 1993), c("far", "P", 2020)])
    # far has the higher cosine (0.995 vs 0.928) but is 27 years of age away from a 2-year-old
    [u] = suggest([of("new", 1992)], labels, emb)
    assert u["match_basis"]["sample_face_id"] == "near"


def test_not_born_penalty_and_locked_exclusion():
    emb = {"s": unit(1, 0), "new": unit(1, 0.01)}
    labels = lab([c("s", "P", 2000)], people=[{"id": "P", "birth_year": 1990, "death_year": None}])
    [u] = suggest([of("new", 1980)], labels, emb)   # unlocked: -0.15 but still >= 0.40
    assert u["person_id"] == "P" and u["match_score"] < 0.9
    [u] = suggest([of("new", 1980, locked=True)], labels, emb)
    assert u["person_id"] is None
    [u] = suggest([of("new", 1989)], labels, emb)   # within a year of birth: no penalty
    assert u["match_score"] > 0.85


def test_death_year_excludes_when_locked():
    emb = {"s": unit(1, 0), "new": unit(1, 0)}
    labels = lab([c("s", "P", 1970)], people=[{"id": "P", "birth_year": None, "death_year": 1980}])
    assert suggest([of("new", 1990, locked=True)], labels, emb)[0]["person_id"] is None
    assert suggest([of("new", 1990)], labels, emb)[0]["person_id"] == "P"


def test_rejected_pair_skipped():
    emb = {"s": unit(1, 0), "new": unit(1, 0)}
    labels = lab([c("s", "P", 1995)], rejected=[("new", "P")])
    assert suggest([of("new", 1995)], labels, emb)[0]["person_id"] is None


def test_below_threshold_is_null_and_unknown_dates_neutral():
    emb = {"s": unit(1, 0), "new": unit(0.3, 1)}
    assert suggest([of("new", 1995)], lab([c("s", "P", 1995)]), emb)[0]["match_score"] is None
    emb = {"s": unit(1, 0), "new": unit(1, 0)}
    u = suggest([{"face_id": "new", "year_lo": None, "year_hi": None, "date_locked": False}],
                lab([c("s", "P", 1995)]), emb)[0]
    assert abs(u["match_score"] - (1 - 0.05 * 0.5)) < 1e-3
    assert u["match_basis"]["age_then"] == 5  # age in the 1995 sample; the new photo has no date


def test_face_without_embedding_is_skipped():
    assert suggest([of("nope", 1995)], lab([c("s", "P", 1995)]), {"s": unit(1, 0)}) == []


def test_margin_is_lead_over_the_next_person():
    people = [{"id": "A", "birth_year": 1990, "death_year": None}, {"id": "B", "birth_year": 1990, "death_year": None}]
    emb = {"a": unit(1, 0.0), "b": unit(1, 0.3), "new": unit(1, 0.05)}
    [u] = suggest([of("new", 1992)], lab([c("a", "A", 1992), c("b", "B", 1992)], people), emb)
    assert u["person_id"] == "A"
    lead = float(np.dot(emb["new"], emb["a"]) - np.dot(emb["new"], emb["b"]))  # same year: no time penalty either way
    assert abs(u["match_basis"]["margin"] - lead) < 1e-3 and lead < 0.1  # lookalikes: small margin
    [solo] = suggest([of("new", 1992)], lab([c("a", "P", 1992)]), {"a": emb["a"], "new": emb["new"]})
    assert solo["match_basis"]["margin"] == solo["match_score"]  # nobody else to beat
