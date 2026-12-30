from __future__ import annotations

import hashlib
import json
from pathlib import Path
import sqlite3

import pytest

from pay_learning import Engine


def identifier(number: int, sixth: str = "2") -> str:
    value = list(f"{number:032x}")
    value[5] = sixth
    return "".join(value)


def line(number: int, actual: bool, sixth: str = "2") -> str:
    return "oaics_" + identifier(number, sixth) + (" X" if actual else "") + "\n"


def settle(engine: Engine) -> None:
    engine.poll()
    engine.poll()


def table_rows(state: Path, table: str):
    assert table in ("models", "outcomes", "predictions", "batches", "outcome_revisions", "outcome_membership", "dataset_events")
    with sqlite3.connect(state / "state.sqlite3") as db:
        db.row_factory = sqlite3.Row
        return [dict(row) for row in db.execute("SELECT * FROM " + table + " ORDER BY rowid")]


def populated_engine(tmp_path):
    source, state = tmp_path / "results.txt", tmp_path / "state"
    bootstrap = line(1, True) + line(2, True) + line(5, False, "5")
    source.write_text(bootstrap, encoding="utf-8")
    engine = Engine(source, state, stable_seconds=0)
    settle(engine)
    source.write_text(bootstrap + line(3, False), encoding="utf-8")
    settle(engine)
    return source, state, engine, bootstrap


def test_remove_one_retrains_active_only_and_preserves_all_history(tmp_path):
    source, state, engine, bootstrap = populated_engine(tmp_path)
    try:
        before = {table: table_rows(state, table) for table in ("models", "outcomes", "predictions", "batches", "outcome_revisions")}
        source.write_text(bootstrap, encoding="utf-8")
        settle(engine)
        status = engine.status()
        assert status["schema_version"] == 4
        assert status["sync"]["state"] == "ready"
        assert status["sync"]["last_removals"] == 1
        assert status["model"]["version"] == 3
        assert status["model"]["trained_count"] == 3
        assert status["model"]["success_count"] == 2
        assert status["model"]["fail_count"] == 1
        assert status["evaluation"]["count"] == status["evaluation"]["batches"] == 1
        assert status["evaluation"]["excluded_training_count"] == 1
        assert status["evaluation"]["excluded_evaluation_count"] == 1
        assert status["evaluation"]["current_label_models"]["adaptive_v4"]["n"] == 1
        assert status["evaluation"]["current_label_models"]["adaptive_v4"]["brier"] == pytest.approx(0.5625)
        assert status["evaluation"]["models"]["adaptive_v4"]["brier"] == pytest.approx(0.5625)
        for table, rows in before.items():
            assert table_rows(state, table)[:len(rows)] == rows
        removed = engine.predict(identifier(3))["rows"][0]
        assert removed["known_outcome"] is None and removed["excluded_history"]
        assert removed["probability"] == pytest.approx(0.75)
        assert engine.predict(identifier(1))["rows"][0]["known_outcome"] is True
        event = table_rows(state, "dataset_events")[0]
        assert event["id"] == identifier(3) and event["action"] == "removed"
        assert (event["version_before"], event["version_after"]) == (2, 3)
        assert event["source_sha256"] == hashlib.sha256(source.read_bytes()).hexdigest()
        assert "id" not in status["evaluation"]["recent_dataset_events"][0]
        for _ in range(3):
            engine.poll()
        assert engine.status()["model"]["version"] == 3
        assert len(table_rows(state, "dataset_events")) == 1
    finally:
        engine.close()
    restarted = Engine(source, state, stable_seconds=0)
    try:
        settle(restarted)
        assert restarted.status()["model"] == status["model"]
        assert restarted.status()["evaluation"] == status["evaluation"]
        assert restarted.status()["sync"]["last_removals"] == 1
    finally:
        restarted.close()


@pytest.mark.parametrize("restored_label", [False, True])
def test_restore_existing_id_never_creates_a_new_validation_sample(tmp_path, restored_label):
    source, state, engine, bootstrap = populated_engine(tmp_path)
    try:
        original_predictions = table_rows(state, "predictions")
        source.write_text(bootstrap, encoding="utf-8")
        settle(engine)
        source.write_text(bootstrap + line(3, restored_label), encoding="utf-8")
        settle(engine)
        result = engine.status()
        assert result["model"]["version"] == 4
        assert result["model"]["trained_count"] == 4
        assert result["evaluation"]["count"] == result["evaluation"]["batches"] == 1
        assert result["evaluation"]["excluded_training_count"] == result["evaluation"]["excluded_evaluation_count"] == 0
        assert result["sync"]["last_restorations"] == 1
        assert result["evaluation"]["removed_event_count"] == result["evaluation"]["restored_event_count"] == 1
        assert result["evaluation"]["label_revision_count"] == int(restored_label)
        assert table_rows(state, "predictions") == original_predictions
        assert result["evaluation"]["current_label_models"]["adaptive_v4"]["brier"] == pytest.approx(0.0625 if restored_label else 0.5625)
        restored = engine.predict(identifier(3))["rows"][0]
        assert restored["known_outcome"] is restored_label and not restored["excluded_history"]
        settle(engine)
        assert engine.status()["model"]["version"] == 4
        assert [row["action"] for row in table_rows(state, "dataset_events")] == ["removed", "restored"]
    finally:
        engine.close()


def test_mixed_new_and_removed_records_are_scored_with_the_whole_old_model(tmp_path):
    source, state, engine, bootstrap = populated_engine(tmp_path)
    try:
        expected = engine.predict(identifier(4))["rows"][0]["probability"]
        assert expected == pytest.approx(0.6)
        source.write_text(line(2, True) + line(5, False, "5") + line(3, False) + line(4, True), encoding="utf-8")
        settle(engine)
        result = engine.status()
        assert result["model"]["trained_count"] == 4
        assert result["evaluation"]["count"] == result["evaluation"]["batches"] == 2
        fresh = [p for p in table_rows(state, "predictions") if p["id"] == identifier(4) and p["model_key"] == "adaptive_v4"]
        assert len(fresh) == 1 and fresh[0]["model_version"] == 2
        assert fresh[0]["probability"] == expected
        assert result["sync"]["last_removals"] == 1
    finally:
        engine.close()


@pytest.mark.parametrize("empty_text", ["", "\n\t \n"])
def test_empty_snapshot_does_not_remove_the_entire_training_set(tmp_path, empty_text):
    source, state, engine, _ = populated_engine(tmp_path)
    try:
        original = engine.status()["model"]
        source.write_text(empty_text, encoding="utf-8")
        settle(engine)
        status = engine.status()
        assert status["sync"]["state"] == "waiting"
        assert "tránh xóa nhầm toàn bộ" in status["sync"]["message"]
        assert status["model"] == original
        assert table_rows(state, "dataset_events") == []
        assert engine.predict(identifier(1))["rows"][0]["known_outcome"] is True
    finally:
        engine.close()


def test_incomplete_tail_defers_all_changes_when_it_would_remove_or_restore(tmp_path):
    source, state, engine, bootstrap = populated_engine(tmp_path)
    try:
        before = engine.status()["model"]
        source.write_text(bootstrap + line(4, True) + line(3, False).rstrip("\n"), encoding="utf-8")
        settle(engine)
        assert engine.status()["sync"]["state"] == "waiting"
        assert engine.status()["model"] == before
        assert engine.predict(identifier(4))["rows"][0]["known_outcome"] is None
        assert table_rows(state, "dataset_events") == []
        source.write_text(bootstrap, encoding="utf-8")
        settle(engine)
        after_delete = engine.status()["model"]
        source.write_text(bootstrap + line(3, False) + line(4, True).rstrip("\n"), encoding="utf-8")
        settle(engine)
        assert engine.status()["model"] == after_delete
        assert engine.status()["sync"]["pending_tail"]
        assert engine.predict(identifier(3))["rows"][0]["excluded_history"]
        assert len(table_rows(state, "dataset_events")) == 1
    finally:
        engine.close()


def test_failed_remove_and_append_rolls_back_membership_audit_and_model(tmp_path):
    source, state, engine, bootstrap = populated_engine(tmp_path)
    try:
        before = {name: table_rows(state, name) for name in ("models", "outcomes", "predictions", "batches", "outcome_membership", "dataset_events")}
        with sqlite3.connect(state / "state.sqlite3") as db:
            db.execute("CREATE TRIGGER fail_delete BEFORE INSERT ON models WHEN NEW.version > 2 BEGIN SELECT RAISE(ABORT,'injected deletion failure'); END")
        source.write_text(bootstrap + line(4, True), encoding="utf-8")
        settle(engine)
        assert engine.status()["sync"]["state"] == "error"
        for name, rows in before.items():
            assert table_rows(state, name) == rows
        with sqlite3.connect(state / "state.sqlite3") as db:
            db.execute("DROP TRIGGER fail_delete")
        settle(engine)
        assert engine.status()["model"]["version"] == 3
        assert len(table_rows(state, "dataset_events")) == 1
        assert engine.status()["evaluation"]["count"] == 2
    finally:
        engine.close()


def test_schema_two_migration_backup_captures_wal_and_preserves_historical_rows(tmp_path):
    source, state, engine, _ = populated_engine(tmp_path)
    before = {name: table_rows(state, name) for name in ("models", "outcomes", "predictions", "batches", "outcome_revisions")}
    engine.close()
    with sqlite3.connect(state / "state.sqlite3") as db:
        db.execute("DROP TABLE ui_forecasts")
        db.execute("DROP TABLE dataset_events")
        db.execute("DROP TABLE outcome_membership")
        db.execute("UPDATE meta SET value='2' WHERE key='schema_version'")
    writer = sqlite3.connect(state / "state.sqlite3")
    try:
        writer.execute("PRAGMA wal_autocheckpoint=0")
        writer.execute("INSERT INTO meta(key,value) VALUES('wal3_marker','committed')")
        writer.commit()
        migrated = Engine(source, state, stable_seconds=0)
        try:
            assert migrated.status()["schema_version"] == 4
            for name, rows in before.items():
                assert table_rows(state, name) == rows
            backups = list((state / "backups").glob("schema2-*.sqlite3"))
            assert len(backups) == 1
            with sqlite3.connect(backups[0]) as backup:
                assert backup.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
                assert backup.execute("SELECT value FROM meta WHERE key='schema_version'").fetchone()[0] == "2"
                assert backup.execute("SELECT value FROM meta WHERE key='wal3_marker'").fetchone()[0] == "committed"
                assert backup.execute("SELECT 1 FROM sqlite_master WHERE name='outcome_membership'").fetchone() is None
            assert len(table_rows(state, "outcome_membership")) == 4
        finally:
            migrated.close()
    finally:
        writer.close()
    reopened = Engine(source, state, stable_seconds=0)
    reopened.close()
    assert len(list((state / "backups").glob("schema2-*.sqlite3"))) == 1


@pytest.mark.parametrize("change", ["membership", "count", "hash"])
def test_restart_rejects_inconsistent_active_dataset_and_model(tmp_path, change):
    source, state, engine, _ = populated_engine(tmp_path)
    engine.close()
    with sqlite3.connect(state / "state.sqlite3") as db:
        if change == "membership":
            db.execute("UPDATE outcome_membership SET active=0 WHERE id=?", (identifier(3),))
        else:
            version, raw = db.execute("SELECT version,snapshot_json FROM models ORDER BY version DESC LIMIT 1").fetchone()
            snapshot = json.loads(raw)
            snapshot["trained_count" if change == "count" else "data_sha256"] = 999 if change == "count" else "corrupt"
            db.execute("UPDATE models SET snapshot_json=? WHERE version=?", (json.dumps(snapshot), version))
    with pytest.raises(ValueError, match="không nhất quán"):
        Engine(source, state, stable_seconds=0)
