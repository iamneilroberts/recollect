import json

import pytest

from recollectd.memories import InvalidMemories, memories
from test_priors import wrap


class Up:
    def __init__(self, n):
        self.ctx = {"photos": [{"id": f"ID{i}", "date_earliest": "1990-01-01", "place": None, "tags": []}
                               for i in range(1, n + 1)],
                    "people": [], "existing": ["Old title"], "dismissed": []}

    def get_json(self, path):
        assert path == "/agent/memories/context"
        return self.ctx


def theme(refs, title="Summers"):
    return {"title": title, "intro": "Warm days.", "photos": refs}


def test_refs_map_back_to_ids_and_nulls_are_dropped(fake_claude):
    fake_claude.set(wrap({"themes": [theme(["m3", "m1", "m2", "m5"])]}))
    out = memories(Up(10))
    assert out == {"themes": [{"title": "Summers", "intro": "Warm days.", "photo_ids": ["ID3", "ID1", "ID2", "ID5"]}]}
    stdin = fake_claude.stdin()
    assert "ID1" not in stdin and "place" not in stdin and "Old title" in stdin


def test_invalid_twice_raises_after_one_repair(fake_claude):
    bad = wrap({"themes": [theme(["m1", "m2", "m3", "m99"])]})
    fake_claude.set(bad, bad)
    with pytest.raises(InvalidMemories):
        memories(Up(10))
    assert fake_claude.calls() == 2


def test_repair_turn_can_fix_size(fake_claude):
    fake_claude.set(wrap({"themes": [theme(["m1", "m2"])]}), wrap({"themes": [theme(["m1", "m2", "m3", "m4"])]}))
    assert len(memories(Up(10))["themes"]) == 1 and fake_claude.calls() == 2


def test_few_photos_skip_claude(fake_claude):
    assert memories(Up(7)) == {"themes": []}
    assert fake_claude.calls() == 0
