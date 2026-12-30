"""Loopback-only interface for the append-only payment-link learning engine."""

from __future__ import annotations

import argparse
import base64
from functools import partial
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import math
import os
from pathlib import Path
import re
import secrets
import sys
import threading
import time
from typing import Any
from urllib.error import URLError
from urllib.parse import urlsplit
from urllib.request import ProxyHandler, Request, build_opener
import webbrowser


PROJECT_DIR = Path(__file__).resolve().parent
APP_ID = "link-pay-local-v5"
MAX_BODY = 256 * 1024
MAX_ROWS = 1000


class StateDirectoryLock:
    """An OS-owned lock; a crashed process cannot leave a stale held lock."""

    def __init__(self, state_dir: Path):
        Path(state_dir).mkdir(parents=True, exist_ok=True)
        self._file = (Path(state_dir) / "process.lock").open("a+b")
        try:
            self._file.seek(0, 2)
            if self._file.tell() == 0:
                self._file.write(b"0")
                self._file.flush()
            self._file.seek(0)
            if os.name == "nt":
                import msvcrt
                msvcrt.locking(self._file.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(self._file.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BaseException:
            self._file.close()
            raise

    def close(self) -> None:
        if self._file.closed:
            return
        try:
            self._file.seek(0)
            if os.name == "nt":
                import msvcrt
                msvcrt.locking(self._file.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                import fcntl
                fcntl.flock(self._file.fileno(), fcntl.LOCK_UN)
        finally:
            self._file.close()


class LearningApplication:
    def __init__(self, engine: Any, poll_interval: float = 1.0):
        self.engine = engine
        self.poll_interval = poll_interval
        self.stop_event = threading.Event()
        self.watcher_error: str | None = None
        self.control_token = secrets.token_urlsafe(32)
        self.thread = threading.Thread(target=self._watch, name="link-pay-watcher", daemon=True)

    def start(self) -> None:
        self.thread.start()

    def _watch(self) -> None:
        while not self.stop_event.is_set():
            try:
                self.engine.poll()
                self.watcher_error = None
            except Exception as exc:
                self.watcher_error = f"Không thể đồng bộ dữ liệu: {type(exc).__name__}: {exc}"
                print(self.watcher_error, file=sys.stderr, flush=True)
            self.stop_event.wait(self.poll_interval)

    def status(self) -> dict:
        result = self.engine.status()
        result["runtime"] = {
            "watcher_running": self.thread.is_alive(),
            "poll_interval": self.poll_interval,
        }
        if self.watcher_error:
            result["sync"] = {**result["sync"], "state": "error", "message": self.watcher_error}
        return result

    def predict(self, text: str, displayed_model: str = "primary", selection_threshold: float = 0.6) -> dict:
        result = self.engine.predict_for_ui(text, displayed_model, selection_threshold)
        if self.watcher_error:
            result["sync"] = {**result["sync"], "state": "error", "message": self.watcher_error}
        return result

    def dataset(self) -> dict:
        result = self.engine.dataset_snapshot()
        if self.watcher_error:
            result["sync"] = {**result["sync"], "state": "error", "message": self.watcher_error}
        return result

    def close(self) -> None:
        self.stop_event.set()
        if self.thread.is_alive():
            self.thread.join()
        self.engine.close()


class LocalHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


class RequestHandler(BaseHTTPRequestHandler):
    server_version = "LinkPayLocal/5"

    def __init__(self, *args: Any, app: LearningApplication, state_dir: Path, **kwargs: Any):
        self.app = app
        self.state_dir = state_dir
        super().__init__(*args, **kwargs)

    def setup(self) -> None:
        super().setup()
        self.connection.settimeout(10)

    def log_message(self, _format: str, *_args: Any) -> None:
        # Do not log user-entered links or query strings.
        return

    def _send(self, status: int, data: bytes, content_type: str, policy: str | None = None) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header(
            "Content-Security-Policy",
            policy or "default-src 'none'; script-src 'self'; style-src 'self'; "
            "connect-src 'self'; img-src 'self' data:; base-uri 'none'; "
            "form-action 'none'; frame-ancestors 'none'",
        )
        self.end_headers()
        if data:
            try:
                self.wfile.write(data)
            except (BrokenPipeError, ConnectionResetError):
                pass

    def _json(self, status: int, result: dict) -> None:
        self._send(
            status,
            json.dumps(result, ensure_ascii=False, allow_nan=False).encode("utf-8"),
            "application/json; charset=utf-8",
        )
        if status >= 400 and self.command == "POST" and not getattr(self, "_request_body_consumed", False):
            try:
                rejected_length = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                rejected_length = 0
            if rejected_length > 0:
                self._discard_rejected_body(rejected_length)

    def _discard_rejected_body(self, length: int) -> None:
        # Closing with unread request bytes can reset the Windows TCP socket
        # and discard the 413 response. Drain a bounded amount after replying;
        # rejected input is never decoded or sent to the learning engine.
        remaining = min(length, MAX_BODY * 2)
        deadline = time.monotonic() + 1.0
        self.connection.settimeout(0.25)
        try:
            while remaining > 0 and time.monotonic() < deadline:
                chunk = self.rfile.read1(min(65536, remaining))
                if not chunk:
                    break
                remaining -= len(chunk)
        except OSError:
            pass

    def _allowed(self) -> bool:
        port = self.server.server_address[1]
        allowed_hosts = {f"127.0.0.1:{port}", f"localhost:{port}"}
        host = self.headers.get("Host", "").lower()
        origin = self.headers.get("Origin")
        allowed_origins = {f"http://{value}" for value in allowed_hosts}
        if host not in allowed_hosts or (origin is not None and origin not in allowed_origins):
            self._json(403, {"error": "Chỉ cho phép truy cập từ giao diện cục bộ của ứng dụng."})
            return False
        if self.headers.get("Sec-Fetch-Site") == "cross-site":
            self._json(403, {"error": "Không cho phép website khác truy cập dữ liệu cục bộ."})
            return False
        target = urlsplit(self.path)
        if target.scheme or target.netloc:
            self._json(400, {"error": "Đường dẫn yêu cầu không hợp lệ."})
            return False
        return True

    def do_GET(self) -> None:
        if not self._allowed():
            return
        path = urlsplit(self.path).path
        if path == "/api/health":
            self._json(200, {
                "app": APP_ID,
                "api_version": 1,
                "project_path": str(PROJECT_DIR),
                "source_path": self.app.status()["source_path"],
                "state_dir": str(self.state_dir.resolve()),
            })
            return
        if path == "/api/status":
            self._json(200, self.app.status())
            return
        if path == "/api/dataset":
            self._json(200, self.app.dataset())
            return
        if path == "/favicon.ico":
            self._send(204, b"", "image/x-icon")
            return
        optimized = PROJECT_DIR / "checkout_link_optimized" / "dist" / "index.html"
        if path in ("/optimized", "/optimized/", "/", "/index.html") and optimized.is_file():
            data = optimized.read_bytes()
            document = data.decode("utf-8")
            hashes = {}
            for tag in ("script", "style"):
                hashes[tag] = ["'sha256-" + base64.b64encode(hashlib.sha256(match.encode("utf-8")).digest()).decode("ascii") + "'"
                               for match in re.findall(r"<" + tag + r"\b[^>]*>([\s\S]*?)</" + tag + ">", document)]
            policy = ("default-src 'none'; script-src 'self' " + " ".join(hashes["script"])
                      + "; style-src 'self' " + " ".join(hashes["style"])
                      + "; connect-src 'self'; img-src 'self' data:; base-uri 'none'; "
                      + "form-action 'none'; frame-ancestors 'none'")
            self._send(200, data, "text/html; charset=utf-8", policy)
            return
        static_files = {
            "/classic": ("index.html", "text/html; charset=utf-8"),
            "/classic/": ("index.html", "text/html; charset=utf-8"),
            "/": ("index.html", "text/html; charset=utf-8"),
            "/index.html": ("index.html", "text/html; charset=utf-8"),
            "/app.js": ("app.js", "text/javascript; charset=utf-8"),
            "/style.css": ("style.css", "text/css; charset=utf-8"),
        }
        asset = static_files.get(path)
        if asset is None:
            self._json(404, {"error": "Không tìm thấy nội dung."})
            return
        try:
            data = (PROJECT_DIR / "web" / asset[0]).read_bytes()
        except OSError:
            self._json(503, {"error": "Thiếu file giao diện. Kiểm tra thư mục web của ứng dụng."})
            return
        self._send(200, data, asset[1])

    def do_POST(self) -> None:
        if not self._allowed():
            return
        path = urlsplit(self.path).path
        if path not in {"/api/predict", "/api/stop"}:
            self._json(404, {"error": "Không tìm thấy thao tác."})
            return
        if self.headers.get("Transfer-Encoding"):
            self._json(400, {"error": "Yêu cầu cần có độ dài nội dung cố định."})
            return
        if self.headers.get("Content-Type", "").split(";", 1)[0].strip().lower() != "application/json":
            self._json(415, {"error": "Nội dung cần có định dạng application/json."})
            return
        try:
            length = int(self.headers.get("Content-Length", ""))
        except ValueError:
            self._json(411, {"error": "Thiếu độ dài nội dung hợp lệ."})
            return
        if length < 0 or length > MAX_BODY:
            self._json(413, {"error": "Nội dung tối đa 256 KB và 1.000 dòng mỗi lần dự đoán."})
            return
        try:
            raw = self.rfile.read(length)
            self._request_body_consumed = len(raw) == length
            if len(raw) != length:
                raise ValueError("Nội dung yêu cầu chưa hoàn chỉnh.")
            payload = json.loads(raw.decode("utf-8"))
            if path == "/api/stop":
                token = payload.get("token") if isinstance(payload, dict) else None
                if not isinstance(token, str) or not secrets.compare_digest(token, self.app.control_token):
                    self._json(403, {"error": "Lệnh dừng không hợp lệ."})
                    return
                self._json(200, {"stopping": True})
                threading.Thread(target=self.server.shutdown, daemon=True).start()
                return
            if not isinstance(payload, dict) or not isinstance(payload.get("text"), str):
                raise ValueError("Cần gửi trường text chứa các link hoặc ID.")
            text = payload["text"]
            if not text.strip():
                raise ValueError("Hãy nhập ít nhất một link hoặc ID.")
            if len(text.encode("utf-8")) > MAX_BODY or len(text.splitlines()) > MAX_ROWS:
                self._json(413, {"error": "Nội dung tối đa 256 KB và 1.000 dòng mỗi lần dự đoán."})
                return
            displayed_model = payload.get("displayed_model", "primary")
            if displayed_model not in ("primary", "adaptive_v4", "logistic"):
                raise ValueError("Mô hình đang xem không hợp lệ.")
            selection_threshold = payload.get("selection_threshold", 0.6)
            if (isinstance(selection_threshold, bool) or not isinstance(selection_threshold, (int, float))
                    or not math.isfinite(selection_threshold) or not 0 <= selection_threshold <= 1):
                raise ValueError("Ngưỡng lựa chọn cần nằm trong khoảng 0 đến 1.")
        except (UnicodeDecodeError, json.JSONDecodeError, ValueError) as exc:
            self._json(400, {"error": str(exc)})
            return
        try:
            result = self.app.predict(text, displayed_model, selection_threshold)
        except ValueError as exc:
            self._json(400, {"error": str(exc)})
            return
        except Exception as exc:
            print(f"Prediction failed: {type(exc).__name__}: {exc}", file=sys.stderr, flush=True)
            self._json(500, {"error": "Không thể tính dự đoán. Dữ liệu đã học được giữ lại; hãy thử lại."})
            return
        self._json(200, result)

    def do_OPTIONS(self) -> None:
        self._json(403, {"error": "Không hỗ trợ truy cập từ website khác."})


def create_server(app: LearningApplication, state_dir: Path, port: int = 8765) -> LocalHTTPServer:
    handler = partial(RequestHandler, app=app, state_dir=state_dir)
    return LocalHTTPServer(("127.0.0.1", port), handler)


def matching_instance(port: int, source_path: Path, state_dir: Path) -> bool:
    try:
        opener = build_opener(ProxyHandler({}))
        with opener.open(f"http://127.0.0.1:{port}/api/health", timeout=2) as response:
            data = json.load(response)
        return (
            data.get("app") == APP_ID
            and data.get("api_version") == 1
            and Path(data.get("project_path", "")).resolve() == PROJECT_DIR
            and Path(data.get("source_path", "")).resolve() == source_path
            and Path(data.get("state_dir", "")).resolve() == state_dir
        )
    except (OSError, URLError, ValueError, TypeError):
        return False


def request_instance_stop(port: int, state_dir: Path) -> None:
    token = (state_dir / "control.token").read_text(encoding="utf-8")
    request = Request(
        f"http://127.0.0.1:{port}/api/stop",
        data=json.dumps({"token": token}).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with build_opener(ProxyHandler({})).open(request, timeout=5) as response:
        if not json.load(response).get("stopping"):
            raise ValueError("Ứng dụng chưa xác nhận dừng.")


def acquire_state_lock(state_dir: Path, wait_seconds: float = 0) -> StateDirectoryLock:
    """Keep the acquired lock when taking over a verified, stopping instance."""
    deadline = time.monotonic() + wait_seconds
    while True:
        try:
            return StateDirectoryLock(state_dir)
        except OSError:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise
            time.sleep(min(0.1, remaining))


def serve_application(args: argparse.Namespace, source_path: Path, state_dir: Path) -> int:
    try:
        from pay_learning import Engine
    except ImportError as exc:
        print(f"Thiếu thư viện: {exc}. Chạy: python -m pip install -r requirements.txt", file=sys.stderr)
        return 1
    try:
        engine = Engine(source_path, state_dir, stable_seconds=args.stable_seconds)
    except Exception as exc:
        print(f"Không mở được dữ liệu đã học: {exc}", file=sys.stderr)
        return 1
    app = LearningApplication(engine, args.poll_interval)
    try:
        server = create_server(app, state_dir, args.port)
    except OSError as exc:
        app.close()
        print(f"Không mở được cổng {args.port}: {exc}. Có thể dùng --port 8766.", file=sys.stderr)
        return 1
    control_path = state_dir / "control.token"
    try:
        control_path.write_text(app.control_token, encoding="utf-8")
    except OSError as exc:
        server.server_close()
        app.close()
        print(f"Không lưu được trạng thái điều khiển: {exc}", file=sys.stderr)
        return 1
    try:
        app.start()
        url = f"http://127.0.0.1:{args.port}/"
        print(f"Link Pay V5: {url}\nTheo dõi: {source_path}\nCtrl+C để dừng.", flush=True)
        if args.open_browser:
            webbrowser.open(url, new=2)
        server.serve_forever(poll_interval=0.25)
    except KeyboardInterrupt:
        print("\nĐã dừng. Dữ liệu mới sẽ được nhận khi chạy lại.", flush=True)
    finally:
        server.server_close()
        app.close()
        try:
            if control_path.read_text(encoding="utf-8") == app.control_token:
                control_path.unlink()
        except OSError:
            pass
    return 0


def main(argv: list[str] | None = None) -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description="Tự học từ link_result.txt và xem dự đoán cục bộ.")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--data-file", type=Path, default=PROJECT_DIR / "link_result.txt")
    parser.add_argument("--state-dir", type=Path, default=PROJECT_DIR / ".link_pay")
    parser.add_argument("--poll-interval", type=float, default=1.0)
    parser.add_argument("--stable-seconds", type=float, default=0.75)
    actions = parser.add_mutually_exclusive_group()
    actions.add_argument("--open-browser", action="store_true")
    actions.add_argument("--stop", action="store_true", help="Dừng đúng ứng dụng đang dùng file và thư mục trạng thái này.")
    parser.add_argument("--restart", action="store_true", help="Chuyển đúng phiên đang chạy sang tiến trình hiện tại.")
    args = parser.parse_args(argv)
    if args.restart and args.stop:
        parser.error("Không dùng --restart cùng --stop.")
    if (not 1 <= args.port <= 65535 or not math.isfinite(args.poll_interval)
            or not math.isfinite(args.stable_seconds) or args.poll_interval < 0.1 or args.stable_seconds < 0):
        parser.error("Port cần từ 1–65535, chu kỳ đọc ít nhất 0,1 giây và thời gian ổn định không âm.")
    source_path, state_dir = args.data_file.resolve(), args.state_dir.resolve()
    found_instance = matching_instance(args.port, source_path, state_dir)
    if args.stop:
        if not found_instance:
            print("Không có đúng ứng dụng này đang chạy trên cổng đã chọn.")
            return 0
        try:
            request_instance_stop(args.port, state_dir)
            print("Đã gửi lệnh dừng. Dữ liệu đã học được giữ lại.")
            return 0
        except (OSError, URLError, ValueError) as exc:
            print(f"Không dừng được ứng dụng: {exc}", file=sys.stderr)
            return 1
    if found_instance and not args.restart:
        url = f"http://127.0.0.1:{args.port}/"
        print(f"Ứng dụng đang chạy: {url}")
        if args.open_browser:
            webbrowser.open(url, new=2)
        return 0
    if found_instance:
        print("Đang dừng phiên cũ để chạy ứng dụng trong cửa sổ này…", flush=True)
        try:
            request_instance_stop(args.port, state_dir)
        except (OSError, URLError, ValueError) as exc:
            print(f"Không chuyển được phiên đang chạy: {exc}", file=sys.stderr)
            return 1
    try:
        state_lock = acquire_state_lock(state_dir, wait_seconds=10 if found_instance else 0)
    except OSError:
        print("Thư mục trạng thái đang được bộ xử lý khác sử dụng hoặc chưa thể mở. "
              "Hãy dùng phiên đang chạy; mỗi file dữ liệu chỉ cần một bộ xử lý.", file=sys.stderr)
        return 1
    try:
        return serve_application(args, source_path, state_dir)
    finally:
        state_lock.close()


if __name__ == "__main__":
    raise SystemExit(main())
