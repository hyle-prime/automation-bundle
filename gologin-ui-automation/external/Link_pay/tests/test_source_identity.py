from pathlib import Path
import os
import sqlite3

import pytest

from pay_learning import Engine


def test_unused_copied_state_rebinds_to_current_source(tmp_path):
    old = tmp_path / "moved" / "link_result.txt"
    source = tmp_path / "link_result.txt"
    source.write_text("oaics_00000200000040008000000000000001 X\n", encoding="utf-8")
    state = tmp_path / "state"
    Engine(old, state).close()
    engine = Engine(source, state, stable_seconds=0)
    try:
        engine.poll()
        engine.poll()
        assert engine.status()["model"]["trained_count"] == 1
        assert engine.status()["sync"]["state"] == "ready"
    finally:
        engine.close()
    with sqlite3.connect(state / "state.sqlite3") as db:
        assert db.execute("SELECT value FROM meta WHERE key='source_path'").fetchone()[0] == os.path.normcase(str(source.resolve()))


def test_populated_state_keeps_original_ownership(tmp_path):
    source = tmp_path / "original.txt"
    source.write_text("oaics_00000200000040008000000000000001 X\n", encoding="utf-8")
    state = tmp_path / "state"
    engine = Engine(source, state, stable_seconds=0)
    engine.poll()
    engine.poll()
    before = engine.status()["model"]
    engine.close()
    with pytest.raises(ValueError, match="file dữ liệu khác"):
        Engine(tmp_path / "other.txt", state)
    original = Engine(source, state)
    assert original.status()["model"] == before
    original.close()


def test_equivalent_path_spelling_accepts_populated_state(tmp_path):
    source = tmp_path / "original.txt"
    source.write_text("oaics_00000200000040008000000000000001 X\n", encoding="utf-8")
    state = tmp_path / "state"
    engine = Engine(source, state, stable_seconds=0)
    engine.poll()
    engine.poll()
    before = engine.status()["model"]
    engine.close()
    with sqlite3.connect(state / "state.sqlite3") as db:
        equivalent = source.parent / "unused" / ".." / source.name
        db.execute("UPDATE meta SET value=? WHERE key='source_path'", (str(equivalent),))
    engine = Engine(source, state)
    assert engine.status()["model"] == before
    engine.close()


def test_failed_empty_state_rebind_rolls_back_source_metadata(tmp_path):
    old, source, state = tmp_path / "old.txt", tmp_path / "current.txt", tmp_path / "state"
    Engine(old, state).close()
    with sqlite3.connect(state / "state.sqlite3") as db:
        original = db.execute("SELECT value FROM meta WHERE key='source_path'").fetchone()[0]
        db.execute("CREATE TRIGGER fail_rebind BEFORE UPDATE ON meta BEGIN SELECT RAISE(ABORT,'rebind failure'); END")
    with pytest.raises(sqlite3.IntegrityError):
        Engine(source, state)
    with sqlite3.connect(state / "state.sqlite3") as db:
        assert db.execute("SELECT value FROM meta WHERE key='source_path'").fetchone()[0] == original
