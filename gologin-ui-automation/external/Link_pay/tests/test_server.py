from __future__ import annotations

from http.client import HTTPConnection
import json
from pathlib import Path
import threading

import pytest

from pay_server import APP_ID, LearningApplication, create_server, matching_instance


class FakeEngine:
    def __init__(self, source: Path):
        self.source = source
        self.calls = []
        self.closed = False

    def status(self):
        return {"source_path": str(self.source), "sync": {"state": "ready"}, "model": {"version": 1}}

    def predict(self, text):
        self.calls.append(text)
        return {"rows": [], "model": {"version": 1}, "sync": {"state": "ready"}}

    def predict_for_ui(self, text, displayed_model="primary", selection_threshold=0.6):
        self.last_view = (displayed_model, selection_threshold)
        return self.predict(text)

    def close(self):
        self.closed = True

    def dataset_snapshot(self):
        return {"api_version": 1, "source_path": str(self.source), "sync": {"state": "ready"},
                "revision": "1:test", "records": [{"id": "0" * 32, "actual": True}],
                "known_ids": ["0" * 32], "model": {"version": 1}}


@pytest.fixture
def running_server(tmp_path):
    source = tmp_path / "results.txt"
    source.write_text("", encoding="utf-8")
    engine = FakeEngine(source)
    app = LearningApplication(engine)
    server = create_server(app, tmp_path, 0)
    thread = threading.Thread(target=lambda: server.serve_forever(poll_interval=0.01), daemon=True)
    thread.start()
    yield server.server_address[1], app, tmp_path, source
    server.shutdown()
    server.server_close()
    thread.join(timeout=3)
    app.close()


def request(port, method, path, body=None, headers=None):
    connection = HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        connection.request(method, path, body=body, headers=headers or {})
        response = connection.getresponse()
        return response.status, dict(response.getheaders()), response.read()
    finally:
        connection.close()


def test_local_status_and_instance_identity(running_server):
    port, app, state_dir, source = running_server
    status, headers, raw = request(port, "GET", "/api/status")
    assert status == 200
    assert json.loads(raw)["model"]["version"] == 1
    assert headers["Cache-Control"] == "no-store"
    assert "frame-ancestors 'none'" in headers["Content-Security-Policy"]
    assert "Access-Control-Allow-Origin" not in headers
    assert matching_instance(port, source, state_dir)
    assert not matching_instance(port, source.with_name("different.txt"), state_dir)
    assert not matching_instance(port, source, state_dir / "other")
    health = json.loads(request(port, "GET", "/api/health")[2])
    assert health["app"] == APP_ID
    assert "token" not in health
    assert app.engine.calls == []


@pytest.mark.parametrize("headers", [
    {"Host": "evil.example:8765"},
    {"Origin": "https://evil.example"},
    {"Origin": "null"},
    {"Sec-Fetch-Site": "cross-site"},
])
def test_cross_origin_and_rebinding_are_rejected(running_server, headers):
    port, app, *_ = running_server
    headers = {"Content-Type": "application/json", **headers}
    status, _, _ = request(port, "POST", "/api/predict", b'{"text":"abc"}', headers)
    assert status == 403
    assert app.engine.calls == []


def test_prediction_validates_body_without_mutating_source(running_server):
    port, app, _, source = running_server
    body = json.dumps({"text": "oaics_0123456789abcdef0123456789abcdef"}).encode()
    status, _, _ = request(port, "POST", "/api/predict", body, {
        "Content-Type": "application/json", "Origin": f"http://127.0.0.1:{port}"
    })
    assert status == 200
    assert app.engine.calls == [json.loads(body)["text"]]
    assert source.read_text() == ""
    for payload in (b'{}', b'[]', b'{"text":1}', b'{"text":"  "}', b'{bad'):
        status, _, raw = request(port, "POST", "/api/predict", payload, {"Content-Type": "application/json"})
        assert status == 400
        assert "error" in json.loads(raw)
    assert len(app.engine.calls) == 1


def test_forecast_request_metadata_is_validated_and_forwarded(running_server):
    port, app, *_ = running_server
    body = json.dumps({"text": "x", "displayed_model": "logistic", "selection_threshold": 0.5})
    assert request(port, "POST", "/api/predict", body, {"Content-Type": "application/json"})[0] == 200
    assert app.engine.last_view == ("logistic", 0.5)
    for metadata in ({"displayed_model": "unknown"}, {"displayed_model": []},
                     {"selection_threshold": True}, {"selection_threshold": "0.5"},
                     {"selection_threshold": -0.1}, {"selection_threshold": 1.1},
                     {"selection_threshold": float("nan")}):
        body = json.dumps({"text": "x", **metadata})
        assert request(port, "POST", "/api/predict", body, {"Content-Type": "application/json"})[0] == 400
    assert app.engine.calls == ["x"]


def test_limits_content_types_and_non_routes(running_server):
    port, app, *_ = running_server
    assert request(port, "POST", "/api/predict", "x", {"Content-Type": "text/plain"})[0] == 415
    too_many = json.dumps({"text": "\n".join(["x"] * 1001)})
    assert request(port, "POST", "/api/predict", too_many, {"Content-Type": "application/json"})[0] == 413
    assert request(port, "POST", "/api/predict", b"x" * (256 * 1024 + 1), {"Content-Type": "application/json"})[0] == 413
    for path in ("/link_result.txt", "/.link_pay/state.sqlite3", "/../pay_server.py", "/web/../pay_server.py"):
        assert request(port, "GET", path)[0] == 404
    assert request(port, "OPTIONS", "/api/predict")[0] == 403
    assert app.engine.calls == []


def test_watcher_error_is_visible_on_status_and_prediction(running_server):
    port, app, *_ = running_server
    app.watcher_error = "Đồng bộ chưa hoàn tất"
    result = json.loads(request(port, "GET", "/api/status")[2])
    assert result["sync"]["state"] == "error"
    assert "chưa hoàn tất" in result["sync"]["message"]
    result = json.loads(request(port, "POST", "/api/predict", b'{"text":"x"}', {"Content-Type": "application/json"})[2])
    assert result["sync"]["state"] == "error"


@pytest.mark.parametrize("payload_size", [256 * 1024 + 1, 512 * 1024])
def test_oversized_body_returns_error_before_connection_closes(running_server, payload_size):
    port, app, *_ = running_server
    for _ in range(5):
        status, _, raw = request(port, "POST", "/api/predict", b"x" * payload_size,
                                 {"Content-Type": "application/json"})
        assert status == 413
        assert "error" in json.loads(raw)
    assert app.engine.calls == []


def test_stop_requires_private_token(running_server):
    port, app, *_ = running_server
    assert request(port, "POST", "/api/stop", b'{"token":"wrong"}', {"Content-Type": "application/json"})[0] == 403
    body = json.dumps({"token": app.control_token})
    status, _, raw = request(port, "POST", "/api/stop", body, {"Content-Type": "application/json"})
    assert status == 200
    assert json.loads(raw) == {"stopping": True}


def test_active_dataset_is_local_read_only_and_reports_watcher_errors(running_server):
    port, app, _, source = running_server
    original = source.read_bytes()
    status, headers, raw = request(port, "GET", "/api/dataset")
    assert status == 200
    dataset = json.loads(raw)
    assert dataset["revision"] == "1:test"
    assert dataset["records"] == [{"id": "0" * 32, "actual": True}]
    assert source.read_bytes() == original
    assert app.engine.calls == []
    assert "Access-Control-Allow-Origin" not in headers
    assert request(port, "GET", "/api/dataset", headers={"Origin": "https://evil.example"})[0] == 403
    app.watcher_error = "File chưa được tiếp nhận"
    dataset = json.loads(request(port, "GET", "/api/dataset")[2])
    assert dataset["sync"]["state"] == "error"


def test_rejected_origin_returns_json_without_resetting_unread_post(running_server):
    port, app, *_ = running_server
    for _ in range(12):
        code, _, raw = request(port, "POST", "/api/predict", b'{"text":"abc"}',
                               {"Content-Type": "application/json", "Sec-Fetch-Site": "cross-site"})
        assert code == 403
        assert "error" in json.loads(raw)
    assert app.engine.calls == []
