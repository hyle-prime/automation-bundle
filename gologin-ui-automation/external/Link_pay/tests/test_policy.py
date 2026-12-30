from __future__ import annotations

import copy
import json
from pathlib import Path
import sqlite3

import pytest

import pay_learning
from pay_learning import CURRENT_POLICY_ID, Engine, PRIMARY_MODEL_KEY, _probabilities


def identifier(number: int, sixth: str = "2") -> str:
    characters = list(f"{number:032x}")
    characters[5] = sixth
    return "".join(characters)


def line(number: int, actual: bool, sixth: str = "2") -> str:
    return "oaics_" + identifier(number, sixth) + (" X" if actual else "") + "\n"


def settle(engine: Engine) -> None:
    engine.poll()
    engine.poll()


def table_rows(state: Path, table: str):
    assert table in ("models", "predictions", "batches", "outcomes", "outcome_membership", "outcome_revisions", "dataset_events")
    with sqlite3.connect(state / "state.sqlite3") as db:
        return db.execute("SELECT * FROM " + table + " ORDER BY rowid").fetchall()


def snapshot(state: Path) -> dict:
    with sqlite3.connect(state / "state.sqlite3") as db:
        return json.loads(db.execute("SELECT snapshot_json FROM models ORDER BY version DESC LIMIT 1").fetchone()[0])


def make_legacy_fixture(tmp_path: Path):
    """Convert only a temporary fitted fixture to the actual pre-policy format."""
    source, state = tmp_path / "results.txt", tmp_path / "state"
    initial = line(1, True) + line(2, True) + line(3, False, "5")
    source.write_text(initial, encoding="utf-8")
    engine = Engine(source, state, stable_seconds=0)
    settle(engine)
    engine.close()
    with sqlite3.connect(state / "state.sqlite3") as db:
        version, raw = db.execute("SELECT version,snapshot_json FROM models ORDER BY version DESC LIMIT 1").fetchone()
        old = json.loads(raw)
        for key in ("policy_id", "feature_schema", "primary_model_key", "training_reason"):
            old.pop(key, None)
        old["active_model"] = "adaptive_v4"
        for key in ("feature_schema", "feature_names", "class_mapping", "C"):
            old["logistic"].pop(key, None)
        db.execute("UPDATE models SET snapshot_json=? WHERE version=?", (json.dumps(old, ensure_ascii=False), version))
    return source, state, initial, old


def test_new_bootstrap_uses_versioned_primary_and_query_does_not_train(tmp_path):
    source = tmp_path / "results.txt"
    source.write_text(line(1, True) + line(2, False, "5"), encoding="utf-8")
    engine = Engine(source, tmp_path / "state", stable_seconds=0)
    try:
        settle(engine)
        status = engine.status()
        model = snapshot(engine.state_dir)
        assert status["model"]["policy_id"] == CURRENT_POLICY_ID
        assert status["model"]["active_model"] == "logistic"
        assert status["model"]["primary_model_key"] == PRIMARY_MODEL_KEY
        assert status["model"]["training_reason"] == "initial_fit"
        assert model["logistic"]["C"] == 0.1
        assert model["logistic"]["class_mapping"] == [0, 1]
        assert len(model["logistic"]["feature_names"]) == 20
        assert model["logistic"]["feature_schema"] == "legacy20-v1"
        before = json.dumps(status, sort_keys=True)
        result = engine.predict(identifier(99))["rows"][0]
        assert result["primary_probability"] == result["logistic_probability"]
        assert result["primary_active_model"] == "logistic"
        assert result["primary_policy_id"] == CURRENT_POLICY_ID
        assert result["primary_lower"] is result["primary_upper"] is None
        assert result["lower"] is not None and result["upper"] is not None  # V4 reference remains separate.
        assert json.dumps(engine.status(), sort_keys=True) == before
    finally:
        engine.close()


def test_policy_only_upgrade_keeps_all_training_and_evaluation_history(tmp_path):
    source, state, _, old = make_legacy_fixture(tmp_path)
    old_tables = {name: table_rows(state, name) for name in ("models", "outcomes", "outcome_membership", "predictions", "batches", "outcome_revisions", "dataset_events")}
    engine = Engine(source, state, stable_seconds=0)
    try:
        # Merely opening or querying old state must not label old LR as primary.
        before_query = engine.predict(identifier(90))["rows"][0]
        assert before_query["primary_policy_id"] == "legacy-v4"
        assert before_query["primary_active_model"] == "adaptive_v4"
        assert before_query["primary_probability"] == before_query["probability"]
        assert before_query["primary_probability"] == _probabilities(old, identifier(90))["adaptive_v4"]
        assert engine.status()["model"]["version"] == 1
        settle(engine)
        result = engine.status()
        assert result["model"]["version"] == 2
        assert result["model"]["training_reason"] == "policy_upgrade"
        assert result["model"]["trained_count"] == 3
        assert result["evaluation"]["count"] == result["evaluation"]["batches"] == 0
        assert result["evaluation"]["models"][PRIMARY_MODEL_KEY]["n"] == 0
        for name, values in old_tables.items():
            current = table_rows(state, name)
            assert current[:len(values)] == values
            assert len(current) == len(values) + (1 if name == "models" else 0)
        old_version = result["model"]
    finally:
        engine.close()
    restarted = Engine(source, state, stable_seconds=0)
    try:
        settle(restarted)
        assert restarted.status()["model"] == old_version
        assert restarted.status()["evaluation"]["models"][PRIMARY_MODEL_KEY]["n"] == 0
    finally:
        restarted.close()


def test_simultaneous_new_outcomes_and_upgrade_do_not_backfill_primary(tmp_path):
    source, state, initial, old = make_legacy_fixture(tmp_path)
    source.write_text(initial + line(10, False) + line(11, True), encoding="utf-8")
    engine = Engine(source, state, stable_seconds=0)
    try:
        settle(engine)
        result = engine.status()
        assert result["model"]["version"] == 2
        assert result["model"]["training_reason"] == "data_update_and_policy_upgrade"
        assert result["evaluation"]["count"] == 2
        assert result["evaluation"]["models"][PRIMARY_MODEL_KEY]["n"] == 0
        assert result["evaluation"]["models"]["logistic"]["n"] == 2
        original_predictions = table_rows(state, "predictions")
        assert len(original_predictions) == 6
        with sqlite3.connect(state / "state.sqlite3") as db:
            for key, probability, version in db.execute("SELECT model_key,probability,model_version FROM predictions WHERE id=?", (identifier(10),)):
                assert key != PRIMARY_MODEL_KEY
                assert probability == pytest.approx(_probabilities(old, identifier(10))[key])
                assert version == 1
        expected = engine.predict(identifier(12))["rows"][0]["primary_probability"]
        source.write_text(initial + line(10, False) + line(11, True) + line(12, False), encoding="utf-8")
        settle(engine)
        assert engine.status()["evaluation"]["models"][PRIMARY_MODEL_KEY]["n"] == 1
        assert table_rows(state, "predictions")[:6] == original_predictions
        with sqlite3.connect(state / "state.sqlite3") as db:
            primary = db.execute("SELECT probability,model_version FROM predictions WHERE model_key=?", (PRIMARY_MODEL_KEY,)).fetchall()
        assert primary == [(expected, 2)]
    finally:
        engine.close()


def test_existing_legacy_logistic_history_is_not_reused_as_new_primary_validation(tmp_path):
    source, state = tmp_path / "results.txt", tmp_path / "state"
    initial = line(1, True) + line(2, False, "5")
    source.write_text(initial, encoding="utf-8")
    old_engine = Engine(source, state, stable_seconds=0)
    settle(old_engine)
    source.write_text(initial + line(3, False), encoding="utf-8")
    settle(old_engine)
    old_engine.close()
    # Form an actual legacy-format trace from these temporary deterministic
    # fits: its original three family probabilities are mathematically unchanged.
    with sqlite3.connect(state / "state.sqlite3") as db:
        for version, raw in db.execute("SELECT version,snapshot_json FROM models").fetchall():
            model = json.loads(raw)
            for key in ("policy_id", "feature_schema", "primary_model_key", "training_reason"):
                model.pop(key, None)
            model["active_model"] = "adaptive_v4"
            for key in ("feature_schema", "feature_names", "class_mapping", "C"):
                model["logistic"].pop(key, None)
            db.execute("UPDATE models SET snapshot_json=? WHERE version=?", (json.dumps(model), version))
        db.execute("DELETE FROM predictions WHERE model_key=?", (PRIMARY_MODEL_KEY,))
        for batch_id, raw in db.execute("SELECT id,metrics_json FROM batches").fetchall():
            metrics = json.loads(raw)
            metrics.pop(PRIMARY_MODEL_KEY)
            db.execute("UPDATE batches SET metrics_json=? WHERE id=?", (json.dumps(metrics), batch_id))
    original = {name: table_rows(state, name) for name in ("models", "predictions", "batches")}
    engine = Engine(source, state, stable_seconds=0)
    try:
        settle(engine)
        status = engine.status()
        assert status["model"]["version"] == 3
        assert status["model"]["training_reason"] == "policy_upgrade"
        assert status["evaluation"]["count"] == 1
        assert status["evaluation"]["models"]["logistic"]["n"] == 1
        assert status["evaluation"]["models"][PRIMARY_MODEL_KEY]["n"] == 0
        assert table_rows(state, "predictions") == original["predictions"]
        assert table_rows(state, "batches") == original["batches"]
        assert table_rows(state, "models")[:2] == original["models"]
    finally:
        engine.close()


@pytest.mark.parametrize("condition", ["missing", "empty", "malformed", "pending"])
def test_invalid_or_incomplete_source_does_not_upgrade_policy(tmp_path, condition):
    source, state, initial, _ = make_legacy_fixture(tmp_path)
    if condition == "missing":
        source.unlink()
    elif condition == "empty":
        source.write_text("", encoding="utf-8")
    elif condition == "malformed":
        source.write_text(initial + "not-a-link\n", encoding="utf-8")
    else:
        source.write_text(initial + line(9, True).rstrip("\n"), encoding="utf-8")
    before = table_rows(state, "models")
    engine = Engine(source, state, stable_seconds=0)
    try:
        settle(engine)
        assert engine.status()["model"]["version"] == 1
        assert engine.status()["model"]["policy_id"] == "legacy-v4"
        assert table_rows(state, "models") == before
        assert table_rows(state, "predictions") == []
        assert engine.status()["sync"]["state"] != "ready"
    finally:
        engine.close()


def test_single_class_primary_falls_back_to_explicit_global_estimate(tmp_path):
    source = tmp_path / "results.txt"
    source.write_text(line(1, True) + line(2, True), encoding="utf-8")
    engine = Engine(source, tmp_path / "state", stable_seconds=0)
    try:
        settle(engine)
        assert engine.status()["model"]["active_model"] == "baseline"
        result = engine.predict(identifier(99, "f"))["rows"][0]
        assert result["primary_active_model"] == "baseline"
        assert result["primary_probability"] == result["baseline_probability"] == 0.75
        assert result["logistic_probability"] is None
        assert 0 < result["primary_lower"] < 0.75 < result["primary_upper"] < 1
        source.write_text(line(1, True) + line(2, True) + line(3, True), encoding="utf-8")
        settle(engine)
        metrics = engine.status()["evaluation"]["models"]
        assert metrics[PRIMARY_MODEL_KEY]["n"] == 1
        assert metrics["logistic"]["n"] == 0
        assert metrics[PRIMARY_MODEL_KEY]["mean_probability"] == 0.75
    finally:
        engine.close()


def test_whole_new_batch_primary_uses_one_previous_logistic_snapshot(tmp_path):
    source = tmp_path / "results.txt"
    initial = line(1, True) + line(2, False, "5")
    source.write_text(initial, encoding="utf-8")
    engine = Engine(source, tmp_path / "state", stable_seconds=0)
    try:
        settle(engine)
        expected = engine.predict(identifier(10))["rows"][0]["primary_probability"]
        source.write_text(initial + line(10, False) + line(11, False), encoding="utf-8")
        settle(engine)
        with sqlite3.connect(engine.state_dir / "state.sqlite3") as db:
            actual = db.execute("SELECT probability,model_version FROM predictions WHERE model_key=? ORDER BY id", (PRIMARY_MODEL_KEY,)).fetchall()
        assert actual == [(expected, 1), (expected, 1)]
    finally:
        engine.close()


def test_frozen_inference_uses_saved_feature_schema_and_hyperparameters(tmp_path, monkeypatch):
    source, state, _, old = make_legacy_fixture(tmp_path)
    legacy_probability = _probabilities(old, identifier(90))["logistic"]
    engine = Engine(source, state, stable_seconds=0)
    try:
        settle(engine)
        frozen = snapshot(state)
        expected = _probabilities(frozen, identifier(90))["logistic"]
        monkeypatch.setattr(pay_learning, "REGULARIZATION_C", 999)
        monkeypatch.setattr(pay_learning, "FEATURES", [("different", "Different")])
        monkeypatch.setattr(pay_learning, "feature_vector", lambda _identifier: [0.0])
        assert _probabilities(frozen, identifier(90))["logistic"] == expected
        assert _probabilities(old, identifier(90))["logistic"] == legacy_probability
        assert engine.status()["weights"]["C"] == 0.1
        assert len(engine.status()["weights"]["features"]) == 20
    finally:
        engine.close()


@pytest.mark.parametrize("invalid", ["schema", "names", "class", "policy"])
def test_unsupported_frozen_snapshot_is_rejected_instead_of_reinterpreted(tmp_path, invalid):
    source, state, _, old = make_legacy_fixture(tmp_path)
    modified = copy.deepcopy(old)
    if invalid == "schema":
        modified["logistic"]["feature_schema"] = "future-features-v9"
    elif invalid == "names":
        modified["logistic"]["feature_names"] = ["reordered"]
    elif invalid == "class":
        modified["logistic"]["class_mapping"] = [1, 0]
    else:
        modified["policy_id"] = "future-policy-v9"
    with sqlite3.connect(state / "state.sqlite3") as db:
        db.execute("UPDATE models SET snapshot_json=? WHERE version=1", (json.dumps(modified),))
    with pytest.raises(ValueError):
        Engine(source, state, stable_seconds=0)


def test_failed_policy_upgrade_rolls_back_and_can_retry(tmp_path):
    source, state, _, _ = make_legacy_fixture(tmp_path)
    before = {name: table_rows(state, name) for name in ("models", "outcomes", "predictions", "batches")}
    with sqlite3.connect(state / "state.sqlite3") as db:
        db.execute("CREATE TRIGGER fail_policy BEFORE INSERT ON models WHEN NEW.version>1 BEGIN SELECT RAISE(ABORT,'injected policy failure'); END")
    engine = Engine(source, state, stable_seconds=0)
    try:
        settle(engine)
        assert engine.status()["sync"]["state"] == "error"
        for name, values in before.items():
            assert table_rows(state, name) == values
        with sqlite3.connect(state / "state.sqlite3") as db:
            db.execute("DROP TRIGGER fail_policy")
        settle(engine)
        assert engine.status()["model"]["policy_id"] == CURRENT_POLICY_ID
        assert engine.status()["model"]["version"] == 2
        assert engine.status()["evaluation"]["count"] == 0
    finally:
        engine.close()
