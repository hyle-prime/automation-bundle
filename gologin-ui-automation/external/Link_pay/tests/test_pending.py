from __future__ import annotations

import json
from pathlib import Path
import sqlite3

import pytest

from pay_learning import CURRENT_POLICY_ID, Engine, PRIMARY_MODEL_KEY, parse_line


def identifier(number: int, sixth: str = "2") -> str:
    characters = list(f"{number:032x}")
    characters[5] = sixth
    return "".join(characters)


def line(number: int, label: str = "", sixth: str = "2") -> str:
    return "oaics_" + identifier(number, sixth) + (" " + label if label else "") + "\n"


def settle(engine: Engine) -> None:
    engine.poll()
    engine.poll()


def rows(state: Path, table: str):
    assert table in ("models", "outcomes", "predictions", "batches", "outcome_membership", "outcome_revisions", "dataset_events")
    with sqlite3.connect(state / "state.sqlite3") as db:
        return db.execute("SELECT * FROM " + table + " ORDER BY rowid").fetchall()


@pytest.mark.parametrize("marker, expected", [("PENDING", None), ("pending", None), ("?", None),
                                              ("X", True), ("SUCCESS", True), ("FAIL", False), ("", False)])
def test_explicit_pending_is_distinct_from_legacy_unmarked_failure(marker, expected):
    parsed_id, actual = parse_line(line(1, marker))
    assert parsed_id == identifier(1)
    assert actual is expected


def test_only_pending_outcomes_never_create_a_model_or_false_failures(tmp_path):
    source, state = tmp_path / "results.txt", tmp_path / "state"
    source.write_text(line(1, "PENDING") + line(2, "?"), encoding="utf-8")
    engine = Engine(source, state, stable_seconds=0)
    try:
        settle(engine)
        status = engine.status()
        assert status["model"] is None
        assert status["sync"]["state"] == "waiting"
        assert status["sync"]["pending_results"] == 2
        assert "chờ 2 link" in status["sync"]["message"]
        for table in ("models", "outcomes", "predictions", "batches", "outcome_membership", "outcome_revisions", "dataset_events"):
            assert rows(state, table) == []
        predicted = engine.predict(identifier(1))["rows"][0]
        assert predicted["known_outcome"] is None
        assert predicted["primary_probability"] is None
    finally:
        engine.close()


def test_bootstrap_mixed_pending_and_final_outcomes_uses_only_final_labels(tmp_path):
    source, state = tmp_path / "results.txt", tmp_path / "state"
    source.write_text(line(1, "X") + line(2, "FAIL", "5") + line(3, "PENDING"), encoding="utf-8")
    engine = Engine(source, state, stable_seconds=0)
    try:
        settle(engine)
        status = engine.status()
        assert status["model"]["trained_count"] == 2
        assert status["model"]["success_count"] == status["model"]["fail_count"] == 1
        assert status["model"]["policy_id"] == CURRENT_POLICY_ID
        assert status["sync"]["state"] == "waiting"
        assert status["sync"]["pending_results"] == 1
        assert len(rows(state, "outcomes")) == 2
        assert status["evaluation"]["count"] == 0
        assert engine.predict(identifier(3))["rows"][0]["known_outcome"] is None
    finally:
        engine.close()


@pytest.mark.parametrize("final_marker, final_actual", [("X", True), ("FAIL", False)])
def test_new_pending_then_final_is_ingested_exactly_once_as_new_validation(tmp_path, final_marker, final_actual):
    source, state = tmp_path / "results.txt", tmp_path / "state"
    initial = line(1, "X") + line(2, "FAIL", "5")
    source.write_text(initial, encoding="utf-8")
    engine = Engine(source, state, stable_seconds=0)
    try:
        settle(engine)
        before = engine.status()["model"]
        expected_probability = engine.predict(identifier(3))["rows"][0]["primary_probability"]
        source.write_text(initial + line(3, "PENDING"), encoding="utf-8")
        settle(engine)
        assert engine.status()["model"] == before
        assert engine.status()["evaluation"]["count"] == 0
        assert len(rows(state, "outcomes")) == 2
        source.write_text(initial + line(3, final_marker), encoding="utf-8")
        settle(engine)
        final = engine.status()
        assert final["sync"]["state"] == "ready"
        assert final["sync"]["pending_results"] == 0
        assert final["model"]["trained_count"] == 3
        assert final["evaluation"]["count"] == final["evaluation"]["batches"] == 1
        assert final["evaluation"]["label_revision_count"] == 0
        assert engine.predict(identifier(3))["rows"][0]["known_outcome"] is final_actual
        with sqlite3.connect(state / "state.sqlite3") as db:
            probability, actual = db.execute("SELECT probability,actual FROM predictions WHERE model_key=?", (PRIMARY_MODEL_KEY,)).fetchone()
        assert probability == expected_probability
        assert actual == int(final_actual)
        settle(engine)
        assert engine.status()["model"] == final["model"]
        assert len(rows(state, "predictions")) == 4
    finally:
        engine.close()


@pytest.mark.parametrize("inactive", [False, True])
def test_known_pending_defers_entire_snapshot_including_other_new_outcomes(tmp_path, inactive):
    source, state = tmp_path / "results.txt", tmp_path / "state"
    initial = line(1, "X") + line(2, "FAIL", "5") + line(3, "X")
    source.write_text(initial, encoding="utf-8")
    engine = Engine(source, state, stable_seconds=0)
    try:
        settle(engine)
        if inactive:
            source.write_text(line(2, "FAIL", "5") + line(3, "X"), encoding="utf-8")
            settle(engine)
        before_model = engine.status()["model"]
        before = {table: rows(state, table) for table in ("models", "outcomes", "predictions", "batches", "outcome_membership", "outcome_revisions", "dataset_events")}
        source.write_text(line(1, "PENDING") + line(2, "X", "5") + line(3, "X") + line(4, "X"), encoding="utf-8")
        settle(engine)
        status = engine.status()
        assert status["sync"]["state"] == "waiting"
        assert status["sync"]["pending_results"] == 1
        assert "Chưa tiếp nhận các thay đổi khác" in status["sync"]["message"]
        assert status["model"] == before_model
        for table, original in before.items():
            assert rows(state, table) == original
        assert engine.predict(identifier(2, "5"))["rows"][0]["known_outcome"] is False
        assert engine.predict(identifier(4))["rows"][0]["known_outcome"] is None
    finally:
        engine.close()


@pytest.mark.parametrize("duplicate_marker", ["X", "FAIL", ""])
def test_pending_and_final_duplicate_is_a_conflict_before_filtering(tmp_path, duplicate_marker):
    source, state = tmp_path / "results.txt", tmp_path / "state"
    source.write_text(line(1, "PENDING") + line(1, duplicate_marker), encoding="utf-8")
    engine = Engine(source, state, stable_seconds=0)
    try:
        settle(engine)
        assert engine.status()["sync"]["state"] == "error"
        assert engine.status()["model"] is None
        assert rows(state, "outcomes") == []
    finally:
        engine.close()


def test_duplicate_pending_ids_are_deduplicated_and_do_not_hide_completed_rows(tmp_path):
    source, state = tmp_path / "results.txt", tmp_path / "state"
    source.write_text(line(1, "PENDING") + line(1, "?") + line(2, "X") + line(3, "FAIL", "5"), encoding="utf-8")
    engine = Engine(source, state, stable_seconds=0)
    try:
        settle(engine)
        status = engine.status()
        assert status["sync"]["pending_results"] == 1
        assert status["sync"]["duplicates"] == 1
        assert status["model"]["trained_count"] == 2
        assert status["model"]["success_count"] == 1
        assert status["model"]["fail_count"] == 1
        assert len(rows(state, "outcomes")) == 2
    finally:
        engine.close()


def test_prediction_pending_marker_is_valid_and_cannot_change_scores_or_train(tmp_path):
    source, state = tmp_path / "results.txt", tmp_path / "state"
    source.write_text(line(1, "X") + line(2, "FAIL", "5"), encoding="utf-8")
    engine = Engine(source, state, stable_seconds=0)
    try:
        settle(engine)
        before = json.dumps(engine.status(), sort_keys=True)
        predictions = engine.predict(line(3) + line(3, "PENDING") + line(3, "?") + line(3, "X"))["rows"]
        assert all(row["valid"] for row in predictions)
        for field in ("id", "primary_probability", "probability", "logistic_probability", "known_outcome"):
            assert all(row[field] == predictions[0][field] for row in predictions)
        assert json.dumps(engine.status(), sort_keys=True) == before
    finally:
        engine.close()


def test_known_pending_blocks_policy_upgrade_but_unknown_pending_does_not(tmp_path):
    source, state = tmp_path / "results.txt", tmp_path / "state"
    initial = line(1, "X") + line(2, "FAIL", "5")
    source.write_text(initial, encoding="utf-8")
    original = Engine(source, state, stable_seconds=0)
    settle(original)
    original.close()
    with sqlite3.connect(state / "state.sqlite3") as db:
        version, raw = db.execute("SELECT version,snapshot_json FROM models ORDER BY version DESC LIMIT 1").fetchone()
        model = json.loads(raw)
        for key in ("policy_id", "feature_schema", "primary_model_key", "training_reason"):
            model.pop(key, None)
        model["active_model"] = "adaptive_v4"
        db.execute("UPDATE models SET snapshot_json=? WHERE version=?", (json.dumps(model), version))
    engine = Engine(source, state, stable_seconds=0)
    try:
        source.write_text(line(1, "PENDING") + line(2, "FAIL", "5") + line(3, "X"), encoding="utf-8")
        settle(engine)
        assert engine.status()["model"]["version"] == 1
        assert engine.status()["model"]["policy_id"] == "legacy-v4"
        source.write_text(initial + line(3, "PENDING"), encoding="utf-8")
        settle(engine)
        status = engine.status()
        assert status["model"]["version"] == 2
        assert status["model"]["policy_id"] == CURRENT_POLICY_ID
        assert status["model"]["training_reason"] == "policy_upgrade"
        assert status["model"]["trained_count"] == 2
        assert status["sync"]["pending_results"] == 1
        assert status["sync"]["state"] == "waiting"
        assert status["evaluation"]["count"] == 0
        assert len(rows(state, "outcomes")) == 2
    finally:
        engine.close()
