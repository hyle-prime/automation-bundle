from __future__ import annotations

import hashlib
import json
from pathlib import Path
import sqlite3

import pytest

from pay_learning import Engine, _metrics


def test_probability_diagnostics_use_strictly_over_sixty_percent():
    empty = _metrics([])
    assert empty["mean_probability"] is None and empty["success_rate"] is None
    assert empty["over_60"] == {"n": 0, "success": 0, "precision": None, "coverage": None}
    result = _metrics([(True, 0.6), (False, 0.61), (True, 0.9), (False, 0.2)])
    assert result["mean_probability"] == pytest.approx(0.5775)
    assert result["success_rate"] == 0.5
    assert result["over_60"] == {"n": 2, "success": 1, "precision": 0.5, "coverage": 0.5}


def identifier(n: int, sixth: str = "2") -> str:
    value = list(f"{n:032x}")
    value[5] = sixth
    return "".join(value)


def line(n: int, actual: bool, sixth: str = "2") -> str:
    return "oaics_" + identifier(n, sixth) + (" X" if actual else "") + "\n"


def settle(engine: Engine) -> None:
    engine.poll()
    engine.poll()


def rows(state: Path, table: str):
    assert table in ("models", "predictions", "batches", "outcomes", "outcome_revisions")
    with sqlite3.connect(state / "state.sqlite3") as db:
        db.row_factory = sqlite3.Row
        return [dict(item) for item in db.execute(f"SELECT * FROM {table} ORDER BY rowid")]


def downgraded_schema_one(state: Path) -> None:
    with sqlite3.connect(state / "state.sqlite3") as db:
        db.execute("DROP TABLE ui_forecasts")
        db.execute("DROP TABLE dataset_events")
        db.execute("DROP TABLE outcome_membership")
        db.execute("DROP TABLE outcome_revisions")
        db.execute("UPDATE meta SET value='1' WHERE key='schema_version'")


def test_correction_only_preserves_original_history_and_rescores_current_labels(tmp_path):
    source, state = tmp_path / "results.txt", tmp_path / "state"
    initial = line(1, True) + line(2, False, "5")
    source.write_text(initial, encoding="utf-8")
    engine = Engine(source, state, stable_seconds=0)
    try:
        settle(engine)
        source.write_text(initial + line(3, False), encoding="utf-8")
        settle(engine)
        original = {name: rows(state, name) for name in ("predictions", "batches", "models")}
        source.write_text(initial + line(3, True), encoding="utf-8")
        settle(engine)
        result = engine.status()
        assert result["sync"]["state"] == "ready"
        assert result["sync"]["last_corrections"] == 1
        assert "lịch sử" in result["sync"]["message"]
        assert result["model"]["version"] == 3
        assert result["model"]["trained_count"] == 3
        assert result["model"]["success_count"] == 2
        assert result["model"]["fail_count"] == 1
        evaluation = result["evaluation"]
        assert evaluation["count"] == evaluation["batches"] == 1
        assert evaluation["models"]["adaptive_v4"]["brier"] == pytest.approx(4 / 9)
        assert evaluation["current_label_models"]["adaptive_v4"]["brier"] == pytest.approx(1 / 9)
        assert evaluation["revised_evaluation_count"] == evaluation["corrected_ids_count"] == 1
        assert evaluation["label_revision_count"] == 1
        assert evaluation["recent_batches"][0]["metrics"]["adaptive_v4"]["brier"] == pytest.approx(4 / 9)
        assert evaluation["recent_batches"][0]["current_label_metrics"]["adaptive_v4"]["brier"] == pytest.approx(1 / 9)
        assert rows(state, "predictions") == original["predictions"]
        assert rows(state, "batches") == original["batches"]
        assert rows(state, "models")[:2] == original["models"]
        revision = rows(state, "outcome_revisions")[0]
        assert revision["id"] == identifier(3)
        assert revision["old_actual"] == 0 and revision["new_actual"] == 1
        assert revision["version_before"] == 2 and revision["version_after"] == 3
        assert revision["source_sha256"] == hashlib.sha256(source.read_bytes()).hexdigest()
        assert revision["detected_at"]
        prediction = engine.predict(identifier(3))["rows"][0]
        assert prediction["known_outcome"] is True
        assert prediction["probability"] == pytest.approx(0.75)
        assert "id" not in evaluation["recent_revisions"][0]
        assert evaluation["recent_revisions"][0]["masked_id"] == "…" + identifier(3)[-8:]
        for _ in range(3):
            engine.poll()
        assert engine.status()["model"]["version"] == 3
        assert len(rows(state, "outcome_revisions")) == 1
    finally:
        engine.close()
    restarted = Engine(source, state, stable_seconds=0)
    try:
        settle(restarted)
        assert restarted.status()["model"] == result["model"]
        assert restarted.status()["evaluation"] == evaluation
        assert len(rows(state, "outcome_revisions")) == 1
    finally:
        restarted.close()


def test_bootstrap_label_can_toggle_with_audit_without_validation_rows(tmp_path):
    source, state = tmp_path / "results.txt", tmp_path / "state"
    source.write_text(line(1, True) + line(2, False), encoding="utf-8")
    engine = Engine(source, state, stable_seconds=0)
    try:
        settle(engine)
        source.write_text(line(1, False) + line(2, False), encoding="utf-8")
        settle(engine)
        assert engine.status()["model"]["success_count"] == 0
        assert not engine.status()["weights"]["available"]
        source.write_text(line(1, True) + line(2, False), encoding="utf-8")
        settle(engine)
        result = engine.status()
        assert result["model"]["version"] == 3
        assert result["model"]["success_count"] == 1
        assert result["evaluation"]["count"] == result["evaluation"]["batches"] == 0
        assert result["evaluation"]["label_revision_count"] == 2
        assert result["evaluation"]["corrected_ids_count"] == 1
        assert result["evaluation"]["revised_evaluation_count"] == 0
        assert rows(state, "predictions") == rows(state, "batches") == []
        revisions = rows(state, "outcome_revisions")
        assert [(r["old_actual"], r["new_actual"]) for r in revisions] == [(1, 0), (0, 1)]
    finally:
        engine.close()


def test_mixed_corrections_and_new_outcomes_use_whole_previous_snapshot(tmp_path):
    source, state = tmp_path / "results.txt", tmp_path / "state"
    source.write_text(line(1, True) + line(2, False, "5"), encoding="utf-8")
    engine = Engine(source, state, stable_seconds=0)
    try:
        settle(engine)
        old_prediction = engine.predict(identifier(3))["rows"][0]
        assert old_prediction["probability"] == pytest.approx(2 / 3)
        source.write_text(line(1, False) + line(2, False, "5") + line(3, True), encoding="utf-8")
        settle(engine)
        status = engine.status()
        assert status["model"]["trained_count"] == 3
        assert status["model"]["success_count"] == 1
        assert status["model"]["fail_count"] == 2
        assert status["evaluation"]["count"] == 1
        predicted = [r for r in rows(state, "predictions") if r["model_key"] == "adaptive_v4"]
        assert len(predicted) == 1
        assert predicted[0]["model_version"] == 1
        assert predicted[0]["probability"] == old_prediction["probability"]
        assert status["evaluation"]["revised_evaluation_count"] == 0
        assert status["evaluation"]["label_revision_count"] == 1
    finally:
        engine.close()


def test_failed_mixed_correction_transaction_rolls_back_then_retries(tmp_path):
    source, state = tmp_path / "results.txt", tmp_path / "state"
    initial = line(1, True) + line(2, False, "5")
    source.write_text(initial, encoding="utf-8")
    engine = Engine(source, state, stable_seconds=0)
    try:
        settle(engine)
        source.write_text(initial + line(3, False), encoding="utf-8")
        settle(engine)
        before = {name: rows(state, name) for name in ("models", "outcomes", "predictions", "batches", "outcome_revisions")}
        old_model = engine.status()["model"]
        with sqlite3.connect(state / "state.sqlite3") as db:
            db.execute("CREATE TRIGGER fail_reconcile BEFORE INSERT ON models WHEN NEW.version > 2 BEGIN SELECT RAISE(ABORT,'injected correction failure'); END")
        source.write_text(initial + line(3, True) + line(4, True), encoding="utf-8")
        settle(engine)
        assert engine.status()["sync"]["state"] == "error"
        assert engine.status()["model"] == old_model
        for name, expected in before.items():
            assert rows(state, name) == expected
        with sqlite3.connect(state / "state.sqlite3") as db:
            db.execute("DROP TRIGGER fail_reconcile")
        engine.close()
        engine = Engine(source, state, stable_seconds=0)
        settle(engine)
        assert engine.status()["model"]["version"] == 3
        assert engine.status()["model"]["trained_count"] == 4
        assert engine.status()["model"]["success_count"] == 3
        assert engine.status()["evaluation"]["count"] == 2
        assert len(rows(state, "outcome_revisions")) == 1
        assert rows(state, "predictions")[:len(before["predictions"])] == before["predictions"]
    finally:
        engine.close()


def test_schema_one_migration_backs_up_committed_wal_and_is_idempotent(tmp_path):
    source, state = tmp_path / "results.txt", tmp_path / "state"
    source.write_text(line(1, True) + line(2, False), encoding="utf-8")
    engine = Engine(source, state, stable_seconds=0)
    settle(engine)
    source.write_text(line(1, True) + line(2, False) + line(3, False), encoding="utf-8")
    settle(engine)
    before_model = engine.status()["model"]
    before = {name: rows(state, name) for name in ("models", "outcomes", "predictions", "batches")}
    engine.close()
    downgraded_schema_one(state)
    writer = sqlite3.connect(state / "state.sqlite3")
    try:
        writer.execute("PRAGMA wal_autocheckpoint=0")
        writer.execute("INSERT INTO meta(key,value) VALUES('wal_marker','committed-in-wal')")
        writer.commit()
        assert (state / "state.sqlite3-wal").stat().st_size > 0
        migrated = Engine(source, state, stable_seconds=0)
        try:
            assert migrated.status()["model"] == before_model
            for name, expected in before.items():
                assert rows(state, name) == expected
            backups = list((state / "backups").glob("schema1-*.sqlite3"))
            assert len(backups) == 1
            with sqlite3.connect(backups[0]) as backup:
                assert backup.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
                assert backup.execute("SELECT value FROM meta WHERE key='schema_version'").fetchone()[0] == "1"
                assert backup.execute("SELECT value FROM meta WHERE key='wal_marker'").fetchone()[0] == "committed-in-wal"
                assert backup.execute("SELECT COUNT(*) FROM predictions").fetchone()[0] == len(before["predictions"])
                assert backup.execute("SELECT 1 FROM sqlite_master WHERE name='outcome_revisions'").fetchone() is None
            with sqlite3.connect(state / "state.sqlite3") as current:
                assert current.execute("SELECT value FROM meta WHERE key='schema_version'").fetchone()[0] == "4"
        finally:
            migrated.close()
    finally:
        writer.close()
    reopened = Engine(source, state, stable_seconds=0)
    reopened.close()
    assert len(list((state / "backups").glob("schema1-*.sqlite3"))) == 1


def test_wrong_source_cannot_migrate_existing_state(tmp_path):
    source, other, state = tmp_path / "results.txt", tmp_path / "other.txt", tmp_path / "state"
    source.write_text(line(1, True), encoding="utf-8")
    other.write_text(line(2, False), encoding="utf-8")
    engine = Engine(source, state, stable_seconds=0)
    settle(engine)
    engine.close()
    downgraded_schema_one(state)
    with pytest.raises(ValueError, match="file dữ liệu khác"):
        Engine(other, state)
    with sqlite3.connect(state / "state.sqlite3") as db:
        assert db.execute("SELECT value FROM meta WHERE key='schema_version'").fetchone()[0] == "1"
        assert db.execute("SELECT 1 FROM sqlite_master WHERE name='outcome_revisions'").fetchone() is None
    assert not (state / "backups").exists()


def test_future_schema_is_rejected_without_downgrade(tmp_path):
    source, state = tmp_path / "results.txt", tmp_path / "state"
    source.write_text(line(1, True), encoding="utf-8")
    engine = Engine(source, state, stable_seconds=0)
    settle(engine)
    engine.close()
    with sqlite3.connect(state / "state.sqlite3") as db:
        db.execute("UPDATE meta SET value='99' WHERE key='schema_version'")
    with pytest.raises(ValueError, match="chưa được ứng dụng"):
        Engine(source, state)
    with sqlite3.connect(state / "state.sqlite3") as db:
        assert db.execute("SELECT value FROM meta WHERE key='schema_version'").fetchone()[0] == "99"


def test_schema_upgrade_failure_rolls_back_ddl_and_meta(tmp_path):
    source, state = tmp_path / "results.txt", tmp_path / "state"
    source.write_text(line(1, True), encoding="utf-8")
    engine = Engine(source, state, stable_seconds=0)
    settle(engine)
    engine.close()
    downgraded_schema_one(state)
    with sqlite3.connect(state / "state.sqlite3") as db:
        db.execute("CREATE TRIGGER fail_schema BEFORE INSERT ON meta WHEN NEW.key='schema_version' AND NEW.value='4' BEGIN SELECT RAISE(ABORT,'injected schema failure'); END")
    with pytest.raises(sqlite3.IntegrityError, match="injected schema failure"):
        Engine(source, state)
    with sqlite3.connect(state / "state.sqlite3") as db:
        assert db.execute("SELECT value FROM meta WHERE key='schema_version'").fetchone()[0] == "1"
        assert db.execute("SELECT 1 FROM sqlite_master WHERE name='outcome_revisions'").fetchone() is None
        db.execute("DROP TRIGGER fail_schema")
    recovered = Engine(source, state, stable_seconds=0)
    recovered.close()
    assert rows(state, "outcome_revisions") == []
