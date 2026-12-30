from __future__ import annotations

from http.client import HTTPConnection
import json
from pathlib import Path
import threading
import time

import pytest

from pay_learning import Engine
from pay_server import LearningApplication, create_server


def make_id(character: str, number: int) -> str:
    return f"00000{character}00000040008000{number:012x}"


def test_dataset_export_guards_forecasts_against_uningested_final_results(tmp_path):
    source = tmp_path / "results.txt"
    state = tmp_path / "state"
    initial = make_id("2", 1) + " X\n" + make_id("1", 2) + "\n"
    source.write_text(initial, encoding="utf-8")
    engine = Engine(source, state, stable_seconds=0)
    try:
        engine.poll()
        engine.poll()
        before = engine.status()["model"]
        fresh = make_id("2", 999)
        source.write_text(initial + fresh + " X\n", encoding="utf-8")
        exported = engine.dataset_snapshot()
        assert exported["source_verified"] is True
        assert fresh in exported["known_ids"]
        assert fresh not in {row["id"] for row in exported["records"]}
        assert engine.status()["model"] == before
        assert engine.status()["evaluation"]["count"] == 0
        source.write_text(initial + "malformed\n", encoding="utf-8")
        assert engine.dataset_snapshot()["source_verified"] is False
        assert engine.status()["model"] == before
    finally:
        engine.close()


def call(port, method, path, payload=None):
    connection = HTTPConnection("127.0.0.1", port, timeout=5)
    body = None if payload is None else json.dumps(payload).encode("utf-8")
    try:
        connection.request(method, path, body, {"Content-Type": "application/json"} if body else {})
        response = connection.getresponse()
        return response.status, json.loads(response.read())
    finally:
        connection.close()


def wait_status(port, predicate):
    deadline = time.monotonic() + 10
    latest = None
    while time.monotonic() < deadline:
        _, latest = call(port, "GET", "/api/status")
        if predicate(latest):
            return latest
        time.sleep(0.04)
    pytest.fail(f"Watcher did not reach the expected state: {latest}")


def test_file_watcher_http_batch_evaluation_and_restart(tmp_path):
    source = tmp_path / "results.txt"
    original = "\n".join([
        make_id("2", 1) + " X", make_id("2", 2) + " X",
        make_id("1", 3), make_id("1", 4), ""
    ])
    source.write_text(original, encoding="utf-8")
    state_dir = tmp_path / "state"
    app = LearningApplication(Engine(source, state_dir, stable_seconds=0.03), poll_interval=0.03)
    server = create_server(app, state_dir, 0)
    port = server.server_address[1]
    thread = threading.Thread(target=lambda: server.serve_forever(poll_interval=0.01), daemon=True)
    thread.start()
    app.start()
    try:
        initial = wait_status(port, lambda s: s["model"] is not None and s["model"]["trained_count"] == 4)
        assert initial["evaluation"]["count"] == 0
        first_version = initial["model"]["version"]
        fresh = make_id("2", 5)
        code, result = call(port, "POST", "/api/predict", {"text": fresh + " X"})
        assert code == 200
        assert result["rows"][0]["probability"] == pytest.approx(0.75)
        assert result["model"]["policy_id"] == "lr20-v2"
        assert result["model"]["active_model"] == "logistic"
        primary_probability = result["rows"][0]["primary_probability"]
        assert primary_probability == result["rows"][0]["logistic_probability"]
        assert result["rows"][0]["primary_lower"] is result["rows"][0]["primary_upper"] is None
        assert result["rows"][0]["known_outcome"] is None
        assert source.read_text(encoding="utf-8") == original
        assert call(port, "GET", "/api/status")[1]["model"]["trained_count"] == 4

        added = fresh + "\n" + make_id("2", 6) + " X\n"
        source.write_text(original + added, encoding="utf-8")
        updated = wait_status(port, lambda s: s["model"]["trained_count"] == 6)
        assert updated["model"]["version"] == first_version + 1
        assert updated["evaluation"]["count"] == 2
        assert updated["evaluation"]["models"]["adaptive_v4"]["brier"] == pytest.approx(0.3125)
        assert updated["evaluation"]["models"]["logistic"]["n"] == 2
        assert updated["evaluation"]["models"]["primary_lr20_v2"]["n"] == 2
        expected_primary_brier = (primary_probability ** 2 + (1 - primary_probability) ** 2) / 2
        assert updated["evaluation"]["models"]["primary_lr20_v2"]["brier"] == pytest.approx(expected_primary_brier)
        assert call(port, "POST", "/api/predict", {"text": fresh})[1]["rows"][0]["known_outcome"] is False

        source.write_text(original + added + fresh + " X\n", encoding="utf-8")
        failed = wait_status(port, lambda s: s["sync"]["state"] == "error")
        assert failed["model"]["trained_count"] == 6
        stale = call(port, "POST", "/api/predict", {"text": make_id("2", 7)})[1]
        assert stale["sync"]["state"] == "error"
        assert stale["model"]["version"] == updated["model"]["version"]
        source.write_text(original + added, encoding="utf-8")
        wait_status(port, lambda s: s["sync"]["state"] == "ready")

        # A final label arriving later must update training truth without
        # silently changing the probability or ingest-time label we recorded.
        corrected_added = fresh + " X\n" + make_id("2", 6) + " X\n"
        source.write_text(original + corrected_added, encoding="utf-8")
        corrected = wait_status(port, lambda s: s["evaluation"]["label_revision_count"] == 1)
        assert corrected["sync"]["state"] == "ready"
        assert corrected["model"]["trained_count"] == 6
        assert corrected["model"]["success_count"] == 4
        assert corrected["evaluation"]["count"] == 2
        assert corrected["evaluation"]["batches"] == 1
        assert corrected["evaluation"]["models"]["adaptive_v4"]["brier"] == pytest.approx(0.3125)
        assert corrected["evaluation"]["current_label_models"]["adaptive_v4"]["brier"] == pytest.approx(0.0625)
        assert corrected["evaluation"]["revised_evaluation_count"] == 1
        assert call(port, "POST", "/api/predict", {"text": fresh})[1]["rows"][0]["known_outcome"] is True
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
        app.close()

    restarted = Engine(source, state_dir, stable_seconds=0)
    try:
        restarted.poll()
        restarted.poll()
        status = restarted.status()
        assert status["model"]["trained_count"] == 6
        assert status["evaluation"]["count"] == 2
        assert status["evaluation"]["batches"] == 1
        assert status["model"]["version"] == corrected["model"]["version"]
        assert status["evaluation"]["models"] == updated["evaluation"]["models"]
        assert status["evaluation"]["current_label_models"] == corrected["evaluation"]["current_label_models"]
        assert status["evaluation"]["label_revision_count"] == 1
    finally:
        restarted.close()


def test_watcher_accepts_deletion_and_restoration_without_erasing_evaluation(tmp_path):
    source = tmp_path / "results.txt"
    initial = make_id("2", 1) + " X\n" + make_id("1", 2) + "\n"
    source.write_text(initial, encoding="utf-8")
    state = tmp_path / "state"
    app = LearningApplication(Engine(source, state, stable_seconds=0.02), poll_interval=0.02)
    server = create_server(app, state, 0)
    thread = threading.Thread(target=lambda: server.serve_forever(poll_interval=0.01), daemon=True)
    thread.start()
    app.start()
    port = server.server_address[1]
    try:
        wait_status(port, lambda s: s["model"] is not None and s["model"]["trained_count"] == 2)
        failed = make_id("2", 3)
        source.write_text(initial + failed + "\n", encoding="utf-8")
        original = wait_status(port, lambda s: s["model"]["trained_count"] == 3)
        assert original["evaluation"]["count"] == 1
        source.write_text(initial, encoding="utf-8")
        deleted = wait_status(port, lambda s: s["evaluation"].get("removed_event_count") == 1)
        assert deleted["sync"]["state"] == "ready"
        assert deleted["model"]["trained_count"] == 2
        assert deleted["evaluation"]["count"] == 1
        assert deleted["evaluation"]["excluded_evaluation_count"] == 1
        assert deleted["evaluation"]["models"] == original["evaluation"]["models"]
        assert deleted["evaluation"]["current_label_models"] == original["evaluation"]["current_label_models"]
        result = call(port, "POST", "/api/predict", {"text": failed})[1]["rows"][0]
        assert result["excluded_history"] is True
        assert result["known_outcome"] is None
        source.write_text(initial + failed + "\n", encoding="utf-8")
        restored = wait_status(port, lambda s: s["evaluation"].get("restored_event_count") == 1)
        assert restored["model"]["trained_count"] == 3
        assert restored["evaluation"]["count"] == 1
        assert restored["evaluation"]["excluded_training_count"] == 0
        assert restored["evaluation"]["models"] == original["evaluation"]["models"]
        assert call(port, "POST", "/api/predict", {"text": failed})[1]["rows"][0]["known_outcome"] is False
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
        app.close()


def test_ui_forecast_is_logged_once_then_matched_to_final_label(tmp_path):
    source = tmp_path / "results.txt"
    initial = make_id("2", 1) + " X\n" + make_id("1", 2) + "\n"
    source.write_text(initial, encoding="utf-8")
    state = tmp_path / "state"
    app = LearningApplication(Engine(source, state, stable_seconds=0.02), poll_interval=0.02)
    server = create_server(app, state, 0)
    thread = threading.Thread(target=lambda: server.serve_forever(poll_interval=0.01), daemon=True)
    thread.start()
    app.start()
    port = server.server_address[1]
    try:
        initial_status = wait_status(port, lambda s: s["model"] is not None and s["model"]["trained_count"] == 2)
        fresh = make_id("2", 300)
        code, predicted = call(port, "POST", "/api/predict", {
            "text": fresh, "displayed_model": "primary", "selection_threshold": 0.5
        })
        assert code == 200
        assert predicted["forecast_log"]["recorded_count"] == 1
        probability = predicted["rows"][0]["primary_probability"]
        status = call(port, "GET", "/api/status")[1]
        assert status["model"] == initial_status["model"]
        assert status["evaluation"]["count"] == 0
        assert status["evaluation"]["ui_forecasts"]["created_count"] == 1
        assert status["evaluation"]["ui_forecasts"]["pending_count"] == 1
        assert status["evaluation"]["ui_forecasts"]["matched_count"] == 0
        repeated = call(port, "POST", "/api/predict", {
            "text": fresh, "displayed_model": "adaptive_v4", "selection_threshold": 0.9
        })[1]
        assert repeated["forecast_log"]["recorded_count"] == 0
        assert repeated["forecast_log"]["already_recorded_count"] == 1
        source.write_text(initial + fresh + "\n", encoding="utf-8")
        completed = wait_status(port, lambda s: s["model"]["trained_count"] == 3)
        logged = completed["evaluation"]["ui_forecasts"]
        assert logged["matched_count"] == 1
        assert logged["pending_count"] == 0
        assert logged["latest_labels"]["mean_probability"] == probability
        assert logged["latest_labels"]["brier"] == pytest.approx(probability ** 2)
        source.write_text(initial + fresh + " X\n", encoding="utf-8")
        corrected = wait_status(port, lambda s: s["evaluation"]["label_revision_count"] == 1)
        logged = corrected["evaluation"]["ui_forecasts"]
        assert logged["created_count"] == logged["matched_count"] == 1
        assert logged["latest_labels"]["brier"] == pytest.approx((1 - probability) ** 2)
        assert logged["original_labels"]["brier"] == pytest.approx(probability ** 2)
        assert logged["policy_cohorts"][0]["displayed_model"] == "primary"
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
        app.close()
