from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
from pathlib import Path
import sqlite3

import pytest

from pay_learning import Engine, PRIMARY_MODEL_KEY


def identifier(number: int, sixth: str = "2") -> str:
    value = list(f"{number:032x}")
    value[5] = sixth
    return "".join(value)


def line(number: int, marker: str = "", sixth: str = "2") -> str:
    return "oaics_" + identifier(number, sixth) + (" " + marker if marker else "") + "\n"


def settle(engine: Engine) -> None:
    engine.poll()
    engine.poll()


def rows(state: Path, table: str):
    assert table in ("models", "outcomes", "predictions", "batches", "outcome_revisions",
                     "outcome_membership", "dataset_events", "ui_forecasts")
    with sqlite3.connect(state / "state.sqlite3") as db:
        db.row_factory = sqlite3.Row
        return [dict(row) for row in db.execute("SELECT * FROM " + table + " ORDER BY rowid")]


@pytest.fixture
def fixture_engine(tmp_path):
    source, state = tmp_path / "results.txt", tmp_path / "state"
    initial = line(1, "X") + line(2, "FAIL", "5")
    source.write_text(initial, encoding="utf-8")
    engine = Engine(source, state, stable_seconds=0)
    settle(engine)
    yield source, state, engine, initial
    engine.close()


def test_first_generated_forecast_records_request_view_and_never_trains(fixture_engine):
    source, state, engine, _ = fixture_engine
    original_source = source.read_bytes()
    unchanged = {name: rows(state, name) for name in (
        "models", "outcomes", "predictions", "batches", "outcome_revisions", "outcome_membership", "dataset_events")}
    response = engine.predict_for_ui(identifier(10) + "\n" + identifier(10) + " X\nnot-an-id", "adaptive_v4", .5)
    assert response["forecast_log"]["state"] == "recorded"
    assert response["forecast_log"]["recorded_count"] == 1
    saved = rows(state, "ui_forecasts")
    assert len(saved) == 1
    forecast = saved[0]
    assert forecast["id"] == identifier(10)
    assert forecast["displayed_model"] == "adaptive_v4"
    assert forecast["resolved_family"] == "adaptive_v4"
    assert forecast["selection_threshold"] == .5
    assert forecast["probability"] == response["rows"][0]["probability"]
    assert forecast["model_version"] == response["model"]["version"]
    assert forecast["forecasted_at"] == response["rows"][0]["predicted_at"]
    assert forecast["source_sha256"] == hashlib.sha256(original_source).hexdigest()
    assert forecast["source_presence"] == "absent"
    assert forecast["initial_actual"] is None
    assert forecast["outcome_ingested_at"] is None
    probabilities = json.loads(forecast["probabilities_json"])
    assert probabilities[PRIMARY_MODEL_KEY] == response["rows"][0]["primary_probability"]
    for name, old in unchanged.items():
        assert rows(state, name) == old
    assert source.read_bytes() == original_source
    summary = engine.status()["evaluation"]["ui_forecasts"]
    assert summary["created_count"] == summary["pending_count"] == 1
    assert summary["matched_count"] == summary["latest_labels"]["n"] == 0


def test_plain_predict_remains_pure_and_requeries_cannot_replace_first_forecast(fixture_engine):
    _, state, engine, _ = fixture_engine
    engine.predict(identifier(10))
    assert rows(state, "ui_forecasts") == []
    first = engine.predict_for_ui(identifier(10), "primary", .6)
    saved = rows(state, "ui_forecasts")
    again = engine.predict_for_ui(identifier(10), "adaptive_v4", .1)
    assert again["forecast_log"]["recorded_count"] == 0
    assert again["forecast_log"]["already_recorded_count"] == 1
    assert rows(state, "ui_forecasts") == saved
    assert saved[0]["probability"] == first["rows"][0]["primary_probability"]


def test_concurrent_requests_keep_exactly_one_first_forecast(fixture_engine):
    _, state, engine, _ = fixture_engine
    with ThreadPoolExecutor(max_workers=6) as pool:
        results = list(pool.map(lambda _: engine.predict_for_ui(identifier(10)), range(12)))
    assert sum(result["forecast_log"]["recorded_count"] for result in results) == 1
    assert len(rows(state, "ui_forecasts")) == 1
    assert sum(result["forecast_log"]["already_recorded_count"] for result in results) == 11


def test_pending_forecast_final_result_and_correction_preserve_original_probability(fixture_engine):
    source, state, engine, initial = fixture_engine
    source.write_text(initial + line(10, "PENDING"), encoding="utf-8")
    result = engine.predict_for_ui(identifier(10) + " PENDING", "primary", .5)
    assert result["forecast_log"]["recorded_count"] == 1
    original = rows(state, "ui_forecasts")[0]
    assert original["source_presence"] == "pending"
    assert len(rows(state, "outcomes")) == 2
    source.write_text(initial + line(10, "FAIL"), encoding="utf-8")
    settle(engine)
    received = rows(state, "ui_forecasts")[0]
    assert received["initial_actual"] == 0 and received["outcome_ingested_at"]
    source.write_text(initial + line(10, "X"), encoding="utf-8")
    settle(engine)
    summary = engine.status()["evaluation"]["ui_forecasts"]
    assert summary["created_count"] == summary["matched_count"] == 1
    assert summary["pending_count"] == 0
    assert summary["original_labels"]["success_rate"] == 0
    assert summary["latest_labels"]["success_rate"] == 1
    p = original["probability"]
    assert summary["original_labels"]["brier"] == pytest.approx(p ** 2)
    assert summary["latest_labels"]["brier"] == pytest.approx((1 - p) ** 2)
    assert rows(state, "ui_forecasts")[0] == received
    assert engine.status()["evaluation"]["count"] == 1
    assert summary["policy_cohorts"][0]["n"] == 1


def test_final_label_in_source_is_excluded_even_before_watcher_ingests_it(fixture_engine):
    source, state, engine, initial = fixture_engine
    source.write_text(initial + line(10, "X"), encoding="utf-8")
    assert identifier(10) not in engine._known_outcomes
    result = engine.predict_for_ui(identifier(10))
    assert result["rows"][0]["valid"]
    assert result["forecast_log"]["recorded_count"] == 0
    assert result["forecast_log"]["excluded_count"] == 1
    assert rows(state, "ui_forecasts") == []


def test_known_and_removed_historical_ids_never_become_new_forecasts(fixture_engine):
    source, state, engine, initial = fixture_engine
    source.write_text(initial + line(10, "FAIL"), encoding="utf-8")
    settle(engine)
    source.write_text(initial, encoding="utf-8")
    settle(engine)
    result = engine.predict_for_ui(identifier(1) + "\n" + identifier(10))
    assert result["forecast_log"]["excluded_count"] == 2
    assert rows(state, "ui_forecasts") == []


@pytest.mark.parametrize("kind", ["missing", "empty", "partial", "malformed", "conflicting", "known_pending", "utf8"])
def test_unverified_source_never_creates_eligible_forecast(fixture_engine, kind):
    source, state, engine, initial = fixture_engine
    if kind == "missing":
        source.unlink()
    elif kind == "utf8":
        source.write_bytes(b"\xff\n")
    else:
        values = {
            "empty": "", "partial": initial + line(8, "X").rstrip("\n"),
            "malformed": initial + "bad-id\n", "conflicting": initial + line(1, "FAIL"),
            "known_pending": line(1, "PENDING") + line(2, "FAIL", "5"),
        }
        source.write_text(values[kind], encoding="utf-8")
    response = engine.predict_for_ui(identifier(10))
    assert response["rows"][0]["primary_probability"] is not None
    assert response["forecast_log"]["state"] == "unverified"
    assert response["forecast_log"]["unverified_count"] == 1
    assert rows(state, "ui_forecasts") == []


def test_source_changing_during_verification_is_not_eligible(fixture_engine, monkeypatch):
    source, state, engine, initial = fixture_engine
    original_read = Path.read_bytes
    reads = 0

    def changing_read(path):
        nonlocal reads
        if path == source:
            reads += 1
            return initial.encode() if reads == 1 else (initial + line(10, "X")).encode()
        return original_read(path)

    monkeypatch.setattr(Path, "read_bytes", changing_read)
    result = engine.predict_for_ui(identifier(10))
    assert result["forecast_log"]["state"] == "unverified"
    assert rows(state, "ui_forecasts") == []


def test_log_failure_rolls_back_only_forecasts_and_returns_predictions(fixture_engine):
    _, state, engine, _ = fixture_engine
    model = engine.status()["model"]
    with sqlite3.connect(state / "state.sqlite3") as db:
        db.execute("CREATE TRIGGER fail_forecast BEFORE INSERT ON ui_forecasts WHEN NEW.id LIKE '%b' BEGIN SELECT RAISE(ABORT,'injected forecast failure'); END")
    result = engine.predict_for_ui(identifier(10) + "\n" + identifier(11))
    assert len(result["rows"]) == 2
    assert result["forecast_log"]["state"] == "error"
    assert result["forecast_log"]["recorded_count"] == 0
    assert rows(state, "ui_forecasts") == []
    assert engine.status()["model"] == model
    assert len(rows(state, "outcomes")) == 2


def test_forecast_matching_rolls_back_with_outcome_transaction(fixture_engine):
    source, state, engine, initial = fixture_engine
    engine.predict_for_ui(identifier(10))
    before = rows(state, "ui_forecasts")
    with sqlite3.connect(state / "state.sqlite3") as db:
        db.execute("CREATE TRIGGER fail_model BEFORE INSERT ON models WHEN NEW.version>1 BEGIN SELECT RAISE(ABORT,'injected outcome failure'); END")
    source.write_text(initial + line(10, "X"), encoding="utf-8")
    settle(engine)
    assert engine.status()["sync"]["state"] == "error"
    assert rows(state, "ui_forecasts") == before
    assert engine.status()["evaluation"]["ui_forecasts"]["matched_count"] == 0


def test_restart_and_deleted_result_retain_full_forecast_evaluation(tmp_path):
    source, state = tmp_path / "results.txt", tmp_path / "state"
    initial = line(1, "X") + line(2, "FAIL", "5")
    source.write_text(initial, encoding="utf-8")
    engine = Engine(source, state, stable_seconds=0)
    settle(engine)
    engine.predict_for_ui(identifier(10), "adaptive_v4", .7)
    source.write_text(initial + line(10, "FAIL"), encoding="utf-8")
    settle(engine)
    before = engine.status()["evaluation"]["ui_forecasts"]
    assert before["matched_count"] == 1
    assert before["selected_at_request_latest"]["n"] == 0  # p=2/3, strict > .7.
    source.write_text(initial, encoding="utf-8")
    settle(engine)
    assert engine.status()["evaluation"]["ui_forecasts"] == before
    saved = rows(state, "ui_forecasts")
    engine.close()
    reopened = Engine(source, state, stable_seconds=0)
    try:
        settle(reopened)
        assert reopened.status()["evaluation"]["ui_forecasts"] == before
        repeated = reopened.predict_for_ui(identifier(10), "primary", .1)
        assert repeated["forecast_log"]["already_recorded_count"] == 1
        assert rows(state, "ui_forecasts") == saved
    finally:
        reopened.close()


def test_selected_at_request_uses_frozen_strict_threshold_not_current_ui(fixture_engine):
    source, _, engine, initial = fixture_engine
    expected = engine.predict(identifier(10))["rows"][0]["probability"]
    engine.predict_for_ui(identifier(10), "adaptive_v4", expected)
    engine.predict_for_ui(identifier(11), "adaptive_v4", expected - .01)
    source.write_text(initial + line(10, "X") + line(11, "FAIL"), encoding="utf-8")
    settle(engine)
    summary = engine.status()["evaluation"]["ui_forecasts"]
    assert summary["matched_count"] == 2
    assert summary["selected_at_request_latest"]["n"] == 1
    assert summary["selected_at_request_latest"]["success_rate"] == 0


def test_single_class_primary_logs_explicit_baseline_fallback_without_fake_logistic(tmp_path):
    source, state = tmp_path / "results.txt", tmp_path / "state"
    source.write_text(line(1, "X"), encoding="utf-8")
    engine = Engine(source, state, stable_seconds=0)
    try:
        settle(engine)
        response = engine.predict_for_ui(identifier(10), "primary", .5)
        assert response["forecast_log"]["recorded_count"] == 1
        saved = rows(state, "ui_forecasts")[0]
        assert saved["resolved_family"] == "baseline"
        assert saved["probability"] == pytest.approx(2 / 3)
        assert json.loads(saved["probabilities_json"])["logistic"] is None
        unavailable = engine.predict_for_ui(identifier(11), "logistic", .5)
        assert unavailable["forecast_log"]["excluded_count"] == 1
        assert len(rows(state, "ui_forecasts")) == 1
    finally:
        engine.close()


def test_no_model_cannot_create_a_forecast_with_a_prior_disguised_as_measurement(tmp_path):
    source, state = tmp_path / "results.txt", tmp_path / "state"
    source.write_text(line(1, "PENDING"), encoding="utf-8")
    engine = Engine(source, state, stable_seconds=0)
    try:
        settle(engine)
        response = engine.predict_for_ui(identifier(1))
        assert response["rows"][0]["primary_probability"] is None
        assert response["forecast_log"]["excluded_count"] == 1
        assert rows(state, "ui_forecasts") == []
    finally:
        engine.close()


@pytest.mark.parametrize("view, threshold", [("other", .5), ("primary", -1), ("primary", 2),
                                            ("primary", float("nan")), ("primary", True), ("primary", ".5")])
def test_invalid_selection_metadata_is_rejected(fixture_engine, view, threshold):
    _, state, engine, _ = fixture_engine
    with pytest.raises(ValueError):
        engine.predict_for_ui(identifier(10), view, threshold)
    assert rows(state, "ui_forecasts") == []


def test_schema_three_upgrade_backs_up_history_and_starts_forecast_cohort_at_zero(tmp_path):
    source, state = tmp_path / "results.txt", tmp_path / "state"
    initial = line(1, "X") + line(2, "FAIL", "5")
    source.write_text(initial, encoding="utf-8")
    engine = Engine(source, state, stable_seconds=0)
    settle(engine)
    source.write_text(initial + line(10, "FAIL"), encoding="utf-8")
    settle(engine)
    old_model = engine.status()["model"]
    historical = {name: rows(state, name) for name in ("models", "outcomes", "predictions", "batches")}
    engine.close()
    with sqlite3.connect(state / "state.sqlite3") as db:
        db.execute("DROP TABLE ui_forecasts")
        db.execute("UPDATE meta SET value='3' WHERE key='schema_version'")
    writer = sqlite3.connect(state / "state.sqlite3")
    try:
        writer.execute("PRAGMA wal_autocheckpoint=0")
        writer.execute("INSERT INTO meta(key,value) VALUES('forecast_wal_marker','committed')")
        writer.commit()
        migrated = Engine(source, state, stable_seconds=0)
        try:
            assert migrated.status()["schema_version"] == 4
            assert migrated.status()["model"] == old_model
            assert migrated.status()["evaluation"]["ui_forecasts"]["created_count"] == 0
            for name, old in historical.items():
                assert rows(state, name) == old
            backups = list((state / "backups").glob("schema3-*.sqlite3"))
            assert len(backups) == 1
            with sqlite3.connect(backups[0]) as backup:
                assert backup.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
                assert backup.execute("SELECT value FROM meta WHERE key='schema_version'").fetchone()[0] == "3"
                assert backup.execute("SELECT value FROM meta WHERE key='forecast_wal_marker'").fetchone()[0] == "committed"
                assert backup.execute("SELECT 1 FROM sqlite_master WHERE name='ui_forecasts'").fetchone() is None
        finally:
            migrated.close()
    finally:
        writer.close()
    reopened = Engine(source, state, stable_seconds=0)
    reopened.close()
    assert len(list((state / "backups").glob("schema3-*.sqlite3"))) == 1

def test_cutoff_evidence_is_view_specific_and_uses_strict_threshold(fixture_engine):
    source, _, engine, initial = fixture_engine
    # One failure above its threshold, one pending, one score equal to its cutoff.
    first, second, equal, other_view = [identifier(n) for n in range(81,85)]
    engine.predict_for_ui(first + "\n" + second, "primary", .1)
    p = engine.predict(equal)["rows"][0]["primary_probability"]
    engine.predict_for_ui(equal, "primary", p)
    engine.predict_for_ui(other_view, "adaptive_v4", .1)
    source.write_text(initial + line(81,"FAIL") + line(83,"X") + line(84,"X"), encoding="utf-8")
    settle(engine)
    groups = engine.status()["evaluation"]["ui_forecasts"]["threshold_results"]
    assert len(groups) == 2
    primary = next(group for group in groups if group["view"] == "primary")
    assert (primary["completed"],primary["success"],primary["pending"]) == (1,0,1)
    assert next(group for group in groups if group["view"] == "adaptive_v4")["success"] == 1

def test_row_explanation_reconstructs_probability_from_same_snapshot(fixture_engine):
    import math
    _, _, engine, _ = fixture_engine
    row = engine.predict(identifier(81))["rows"][0]
    explanation = row["logistic_explanation"]
    terms = explanation["terms"]
    assert len(terms) == 5
    assert all(term["contribution"] == 0 for term in terms if not term["matched"])
    logit = explanation["intercept"] + sum(term["contribution"] for term in terms)
    assert 1 / (1 + math.exp(-logit)) == pytest.approx(row["logistic_probability"])
