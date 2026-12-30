from pathlib import Path
import json
import sqlite3

import pytest

from pay_learning import Engine, MODEL_KEYS, PRIMARY_MODEL_KEY, extract_id, feature_vector


def identifier(n: int, sixth: str = "2") -> str:
    value = list(f"{n:032x}")
    value[5] = sixth
    return "".join(value)


def line(n: int, actual: bool, sixth: str = "2", query: str = "") -> str:
    return f"https://chatgpt.com/checkout/openai_llc/oaics_{identifier(n, sixth)}{query}" + (" X" if actual else "") + "\n"


def settle(engine: Engine) -> None:
    # A zero stability interval still requires two matching reads.
    engine.poll()
    engine.poll()


@pytest.fixture
def setup_engine(tmp_path: Path):
    source = tmp_path / "results.txt"
    source.write_text("", encoding="utf-8")
    engine = Engine(source, tmp_path / "state", stable_seconds=0)
    yield source, engine
    engine.close()


def saved_rows(engine: Engine, table: str):
    assert table in ("predictions", "batches", "models", "outcomes", "outcome_revisions", "outcome_membership", "dataset_events")
    with sqlite3.connect(engine.state_dir / "state.sqlite3") as connection:
        connection.row_factory = sqlite3.Row
        return [dict(row) for row in connection.execute(f"SELECT * FROM {table}")]


def test_empty_file_and_no_measured_probability(setup_engine):
    source, engine = setup_engine
    settle(engine)
    assert engine.status()["sync"]["state"] == "empty"
    assert engine.status()["model"] is None
    result = engine.predict(identifier(1))
    assert result["rows"][0]["valid"]
    assert result["rows"][0]["probability"] is None
    assert engine.status()["evaluation"]["count"] == 0


def test_bootstrap_not_counted_as_validation_and_query_does_not_train(setup_engine):
    source, engine = setup_engine
    source.write_text(line(1, True) + line(2, False, "5"), encoding="utf-8")
    settle(engine)
    status = engine.status()
    assert status["model"]["trained_count"] == 2
    assert status["model"]["success_count"] == status["model"]["fail_count"] == 1
    assert status["model"]["version"] == 1
    assert status["evaluation"]["count"] == 0
    assert status["weights"]["available"]
    assert len(status["weights"]["features"]) == 20
    before = json.dumps(status, sort_keys=True)
    result = engine.predict(identifier(1) + "\n" + identifier(2, "5") + "\n" + identifier(900, "a") + " X")
    assert result["summary"] == {"total": 3, "valid": 3, "invalid": 0, "known": 2}
    assert result["rows"][0]["known_outcome"] is True
    assert result["rows"][1]["known_outcome"] is False
    assert result["rows"][2]["known_outcome"] is None
    assert before == json.dumps(engine.status(), sort_keys=True)


def test_whole_batch_uses_previous_model_then_weights_change(setup_engine):
    source, engine = setup_engine
    initial = line(1, True) + line(2, True) + line(3, False, "5")
    source.write_text(initial, encoding="utf-8")
    settle(engine)
    old_weights = engine.status()["weights"]["features"]
    old_model = engine.status()["model"]
    fresh_ids = [identifier(10), identifier(11), identifier(12, "5")]
    expected = {row["id"]: row for row in engine.predict("\n".join(fresh_ids))["rows"]}
    source.write_text(initial + line(10, False) + line(11, False) + line(12, True, "5"), encoding="utf-8")
    settle(engine)
    status = engine.status()
    assert status["model"]["version"] == 2
    assert status["model"]["trained_count"] == 6
    assert status["evaluation"]["count"] == 3
    assert status["evaluation"]["batches"] == 1
    assert status["weights"]["features"] != old_weights
    rows = saved_rows(engine, "predictions")
    assert len(rows) == 12
    for row in rows:
        assert row["model_version"] == old_model["version"]
        field = {"baseline": "baseline_probability", "adaptive_v4": "probability",
                 "logistic": "logistic_probability", PRIMARY_MODEL_KEY: "primary_probability"}[row["model_key"]]
        assert row["probability"] == pytest.approx(expected[row["id"]][field])
    v4_predictions = [r["probability"] for r in rows if r["model_key"] == "adaptive_v4" and r["id"] in fresh_ids[:2]]
    assert v4_predictions == pytest.approx([0.75, 0.75])
    assert engine.predict(fresh_ids[0])["rows"][0]["probability"] == pytest.approx(0.5)
    expected_brier = ((0 - 0.75) ** 2 * 2 + (1 - 1 / 3) ** 2) / 3
    assert status["evaluation"]["models"]["adaptive_v4"]["brier"] == pytest.approx(expected_brier)
    assert all(status["evaluation"]["models"][key]["n"] == 3 for key in MODEL_KEYS)


def test_new_group_uses_global_prior_with_explicit_source(setup_engine):
    source, engine = setup_engine
    source.write_text(line(1, True) + line(2, True) + line(3, False), encoding="utf-8")
    settle(engine)
    result = engine.predict(identifier(99, "d"))["rows"][0]
    assert result["source"] == "global"
    assert result["support"] == 0
    assert result["probability"] == pytest.approx(3 / 5)
    assert 0 < result["lower"] < result["probability"] < result["upper"] < 1
    group = next(g for g in engine.status()["groups"] if g["character"] == "d")
    assert group["probability"] is None


def test_single_class_logistic_unavailable_until_both_classes_arrive(setup_engine):
    source, engine = setup_engine
    source.write_text(line(1, True), encoding="utf-8")
    settle(engine)
    assert not engine.status()["weights"]["available"]
    assert engine.predict(identifier(9))["rows"][0]["logistic_probability"] is None
    source.write_text(line(1, True) + line(2, False), encoding="utf-8")
    settle(engine)
    status = engine.status()
    assert status["weights"]["available"]
    assert status["evaluation"]["models"]["baseline"]["n"] == 1
    assert status["evaluation"]["models"]["logistic"]["n"] == 0
    assert status["evaluation"]["models"]["logistic"]["brier"] is None
    source.write_text(line(1, True) + line(2, False) + line(3, False), encoding="utf-8")
    settle(engine)
    assert engine.status()["evaluation"]["models"]["logistic"]["n"] == 1


def test_complete_records_only_including_bootstrap_no_newline(setup_engine):
    source, engine = setup_engine
    source.write_text(line(1, True).rstrip("\n"), encoding="utf-8")
    settle(engine)
    assert engine.status()["model"] is None
    assert engine.status()["sync"]["state"] == "waiting"
    assert engine.status()["sync"]["pending_tail"]
    source.write_text(line(1, True), encoding="utf-8")
    settle(engine)
    assert engine.status()["model"]["trained_count"] == 1
    source.write_text(line(1, True) + line(2, False).rstrip("\n"), encoding="utf-8")
    settle(engine)
    assert engine.status()["model"]["trained_count"] == 1
    assert engine.status()["sync"]["pending_tail"]
    source.write_text(line(1, True) + line(2, False), encoding="utf-8")
    settle(engine)
    assert engine.status()["model"]["trained_count"] == 2
    assert not engine.status()["sync"]["pending_tail"]


def test_changing_content_waits_for_stable_read(setup_engine):
    source, engine = setup_engine
    source.write_text(line(1, True), encoding="utf-8")
    engine.poll()
    assert engine.status()["model"] is None
    source.write_text(line(1, True) + line(2, False), encoding="utf-8")
    engine.poll()
    assert engine.status()["model"] is None
    engine.poll()
    assert engine.status()["model"]["trained_count"] == 2


def test_duplicate_and_query_edits_do_not_bump_version(setup_engine):
    source, engine = setup_engine
    initial = line(1, True) + line(2, False)
    source.write_text(initial, encoding="utf-8")
    settle(engine)
    model = engine.status()["model"]
    source.write_text("\ufeff" + line(1, True, query="?source=changed") + line(2, False) + line(1, True) + "\n", encoding="utf-8")
    settle(engine)
    assert engine.status()["model"] == model
    assert engine.status()["sync"]["duplicates"] == 1
    assert len(saved_rows(engine, "outcomes")) == 2
    assert engine.status()["evaluation"]["count"] == 0


@pytest.mark.parametrize("bad_kind", ["duplicate_conflict", "malformed", "bad_utf8"])
def test_rejected_snapshot_keeps_model_and_recovers(setup_engine, bad_kind):
    source, engine = setup_engine
    initial = line(1, True) + line(2, False)
    source.write_text(initial, encoding="utf-8")
    settle(engine)
    model = engine.status()["model"]
    invalid = {
        "duplicate_conflict": initial + line(3, True) + line(1, False),
        "malformed": initial + line(3, True) + "not-a-link\n",
    }
    if bad_kind == "bad_utf8":
        source.write_bytes(initial.encode() + b"\xff\n")
    else:
        source.write_text(invalid[bad_kind], encoding="utf-8")
    settle(engine)
    assert engine.status()["sync"]["state"] == "error"
    assert engine.status()["model"] == model
    assert engine.predict(identifier(4))["sync"]["state"] == "error"
    assert len(saved_rows(engine, "outcomes")) == 2
    assert engine.status()["evaluation"]["count"] == 0
    source.write_text(initial + line(3, True), encoding="utf-8")
    settle(engine)
    assert engine.status()["sync"]["state"] == "ready"
    assert engine.status()["model"]["trained_count"] == 3
    assert engine.status()["evaluation"]["count"] == 1


def test_missing_source_retains_prediction_model(setup_engine):
    source, engine = setup_engine
    source.write_text(line(1, True), encoding="utf-8")
    settle(engine)
    source.unlink()
    engine.poll()
    assert engine.status()["sync"]["state"] == "missing"
    assert engine.predict(identifier(7))["rows"][0]["probability"] == pytest.approx(2 / 3)


def test_restart_catchup_uses_persisted_model_and_does_not_rewrite_history(tmp_path):
    source = tmp_path / "results.txt"
    state = tmp_path / "state"
    initial = line(1, True) + line(2, False)
    source.write_text(initial, encoding="utf-8")
    engine = Engine(source, state, stable_seconds=0)
    settle(engine)
    source.write_text(initial + line(3, True), encoding="utf-8")
    settle(engine)
    old_history = saved_rows(engine, "predictions")
    expected = engine.predict(identifier(4))["rows"][0]["probability"]
    engine.close()
    source.write_text(initial + line(3, True) + line(4, False) + line(5, True), encoding="utf-8")
    engine = Engine(source, state, stable_seconds=0)
    settle(engine)
    try:
        assert engine.status()["model"]["trained_count"] == 5
        assert engine.status()["evaluation"]["batches"] == 2
        assert engine.status()["evaluation"]["count"] == 3
        rows = saved_rows(engine, "predictions")
        assert rows[:len(old_history)] == old_history
        new_v4 = [r for r in rows if r["model_key"] == "adaptive_v4" and r["batch_id"] == 2]
        assert [r["probability"] for r in new_v4] == pytest.approx([expected, expected])
        for _ in range(3):
            engine.poll()
        assert engine.status()["model"]["version"] == 3
        assert saved_rows(engine, "predictions") == rows
    finally:
        engine.close()


def test_transaction_failure_rolls_back_every_table_and_restart_can_retry(tmp_path):
    source = tmp_path / "results.txt"
    source.write_text(line(1, True) + line(2, False), encoding="utf-8")
    state = tmp_path / "state"
    engine = Engine(source, state, stable_seconds=0)
    settle(engine)
    snapshot = engine.status()["model"]
    database = state / "state.sqlite3"
    with sqlite3.connect(database) as connection:
        connection.execute("CREATE TRIGGER fail_model BEFORE INSERT ON models WHEN NEW.version > 1 BEGIN SELECT RAISE(ABORT,'injected failure'); END")
    source.write_text(line(1, True) + line(2, False) + line(3, True), encoding="utf-8")
    settle(engine)
    assert engine.status()["sync"]["state"] == "error"
    assert engine.status()["model"] == snapshot
    assert len(saved_rows(engine, "outcomes")) == 2
    assert len(saved_rows(engine, "models")) == 1
    assert saved_rows(engine, "predictions") == saved_rows(engine, "batches") == []
    engine.close()
    with sqlite3.connect(database) as connection:
        connection.execute("DROP TRIGGER fail_model")
    engine = Engine(source, state, stable_seconds=0)
    settle(engine)
    try:
        assert engine.status()["model"]["trained_count"] == 3
        assert engine.status()["model"]["version"] == 2
        assert engine.status()["evaluation"]["count"] == 1
    finally:
        engine.close()


def test_label_marker_and_query_cannot_change_prediction_or_features(setup_engine):
    source, engine = setup_engine
    source.write_text(line(1, True) + line(2, False, "5"), encoding="utf-8")
    settle(engine)
    plain = line(90, False).strip()
    result = engine.predict(plain + "\n" + plain + " X\n" + plain + "?promo_campaign=not-a-feature SUCCESS")
    rows = result["rows"]
    assert all(r["valid"] for r in rows)
    for field in ("id", "probability", "logistic_probability", "baseline_probability"):
        assert rows[0][field] == rows[1][field] == rows[2][field]
    assert len(feature_vector(identifier(2))) == 20


def test_serialized_logistic_predicts_success_not_reversed_class(tmp_path):
    source = tmp_path / "results.txt"
    source.write_text("".join(line(n, True, "2") for n in range(1, 12)) + "".join(line(n, False, "5") for n in range(12, 23)), encoding="utf-8")
    state = tmp_path / "state"
    engine = Engine(source, state, stable_seconds=0)
    settle(engine)
    result = engine.predict(identifier(99, "2") + "\n" + identifier(99, "5"))["rows"]
    assert result[0]["logistic_probability"] > result[1]["logistic_probability"]
    first = [r["logistic_probability"] for r in result]
    engine.close()
    engine = Engine(source, state, stable_seconds=0)
    try:
        second = [r["logistic_probability"] for r in engine.predict(identifier(99, "2") + "\n" + identifier(99, "5"))["rows"]]
        assert second == first
    finally:
        engine.close()


@pytest.mark.parametrize("url", [
    "http://chatgpt.com/checkout/openai_llc/oaics_" + identifier(1),
    "https://chatgpt.com.evil.example/checkout/openai_llc/oaics_" + identifier(1),
    "https://user:password@chatgpt.com/checkout/openai_llc/oaics_" + identifier(1),
    "https://chatgpt.com:444/checkout/openai_llc/oaics_" + identifier(1),
    "https://chatgpt.com:bad/checkout/openai_llc/oaics_" + identifier(1),
    "https://chatgpt.com/other/oaics_" + identifier(1),
    "oaics_123", "not-a-link",
])
def test_parser_rejects_invalid_origins_and_paths(url):
    with pytest.raises(ValueError):
        extract_id(url)


def test_input_limits_and_per_row_errors(setup_engine):
    _, engine = setup_engine
    with pytest.raises(ValueError):
        engine.predict(None)
    with pytest.raises(ValueError):
        engine.predict("a" * (256 * 1024 + 1))
    with pytest.raises(ValueError):
        engine.predict((identifier(1) + "\n") * 1001)
    result = engine.predict("not-a-link\n" + identifier(1))
    assert result["summary"]["invalid"] == 1
    assert result["summary"]["valid"] == 1


def test_state_directory_cannot_be_reused_for_another_source(tmp_path):
    first = tmp_path / "first.txt"
    second = tmp_path / "second.txt"
    first.write_text(line(1, True), encoding="utf-8")
    second.write_text(line(2, False), encoding="utf-8")
    state = tmp_path / "state"
    engine = Engine(first, state, stable_seconds=0)
    settle(engine)
    engine.close()
    with pytest.raises(ValueError, match="file dữ liệu khác"):
        Engine(second, state, stable_seconds=0)
