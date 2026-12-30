"""Windows BAT lifecycle checks using only isolated, owned hidden consoles.

No personal window is located, closed, or otherwise controlled by these tests.
The console-close check requires a live child to report its own console HWND,
the test's random title, and the attached foreground backend process first.
"""
from __future__ import annotations

import ctypes
import json
import os
from pathlib import Path
import secrets
import socket
import sqlite3
import subprocess
import sys
import textwrap
import time
from urllib.error import URLError
from urllib.request import ProxyHandler, build_opener

import pytest

from pay_server import APP_ID, StateDirectoryLock


ROOT = Path(__file__).resolve().parents[1]
pytestmark = pytest.mark.skipif(os.name != "nt", reason="BAT and owned console lifecycle are Windows-specific")
OPENER = build_opener(ProxyHandler({}))

BOOTSTRAP = textwrap.dedent(r'''
    import ctypes
    from ctypes import wintypes
    import json
    import os
    from pathlib import Path
    import subprocess
    import sys
    import time

    report = Path(sys.argv[1])
    nonce = sys.argv[2]
    launcher = sys.argv[3]
    arguments = json.loads(sys.argv[4])
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.GetConsoleWindow.restype = wintypes.HWND
    kernel.GetConsoleProcessList.argtypes = (ctypes.POINTER(wintypes.DWORD), wintypes.DWORD)
    kernel.GetConsoleProcessList.restype = wintypes.DWORD
    kernel.SetConsoleTitleW.argtypes = (wintypes.LPCWSTR,)
    kernel.GetConsoleTitleW.argtypes = (wintypes.LPWSTR, wintypes.DWORD)
    process = subprocess.Popen(
        [os.environ["COMSPEC"], "/d", "/c", "call", launcher, *arguments],
        cwd=str(Path(launcher).parent),
    )
    while True:
        # The BAT sets its normal title during startup. Reapply our ownership
        # nonce only inside this newly created fixture console.
        kernel.SetConsoleTitleW(nonce)
        buffer = (wintypes.DWORD * 128)()
        length = kernel.GetConsoleProcessList(buffer, len(buffer))
        title = ctypes.create_unicode_buffer(512)
        kernel.GetConsoleTitleW(title, len(title))
        payload = {
            "bootstrap_pid": os.getpid(), "cmd_pid": process.pid,
            "cmd_returncode": process.poll(), "nonce": nonce,
            "hwnd": int(kernel.GetConsoleWindow() or 0),
            "title": title.value, "console_pids": list(buffer)[:length],
        }
        try:
            temporary = report.with_suffix(".tmp")
            temporary.write_text(json.dumps(payload), encoding="utf-8")
            temporary.replace(report)
        except OSError:
            pass
        if process.poll() is not None:
            raise SystemExit(process.returncode)
        time.sleep(0.05)
''')


def _wait(predicate, timeout=15, message="condition did not become true"):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = predicate()
        if value:
            return value
        time.sleep(0.05)
    raise AssertionError(message)


def _free_port():
    with socket.socket() as connection:
        connection.bind(("127.0.0.1", 0))
        return connection.getsockname()[1]


def _read_json(port, path):
    try:
        with OPENER.open(f"http://127.0.0.1:{port}{path}", timeout=0.5) as response:
            return json.load(response)
    except (OSError, URLError, ValueError):
        return None


def _wait_status(process, port, count, source, state, log):
    def ready():
        assert process.poll() is None, log.read_text(encoding="utf-8", errors="replace")
        status = _read_json(port, "/api/status")
        health = _read_json(port, "/api/health")
        if not health or not status or not status.get("model"):
            return None
        assert health["app"] == APP_ID
        assert Path(health["project_path"]).resolve() == ROOT
        assert Path(health["source_path"]).resolve() == source
        assert Path(health["state_dir"]).resolve() == state
        return status if status["model"]["trained_count"] == count and status["sync"]["state"] == "ready" else None
    return _wait(ready, message="fixture server failed to reach expected committed model: " + str(log))


def _port_down(port):
    with socket.socket() as connection:
        connection.settimeout(0.2)
        return connection.connect_ex(("127.0.0.1", port)) != 0


def _arguments(port, source, state):
    return ["--port", str(port), "--data-file", str(source), "--state-dir", str(state),
            "--poll-interval", "0.1", "--stable-seconds", "0.05"]


def _native_apis():
    from ctypes import wintypes
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    user = ctypes.WinDLL("user32", use_last_error=True)
    kernel.OpenProcess.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
    kernel.OpenProcess.restype = wintypes.HANDLE
    kernel.CloseHandle.argtypes = (wintypes.HANDLE,)
    kernel.QueryFullProcessImageNameW.argtypes = (wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR, ctypes.POINTER(wintypes.DWORD))
    kernel.WaitForSingleObject.argtypes = (wintypes.HANDLE, wintypes.DWORD)
    kernel.WaitForSingleObject.restype = wintypes.DWORD
    user.IsWindow.argtypes = (wintypes.HWND,)
    user.IsWindow.restype = wintypes.BOOL
    user.GetWindowTextW.argtypes = (wintypes.HWND, wintypes.LPWSTR, ctypes.c_int)
    user.SendMessageTimeoutW.argtypes = (wintypes.HWND, wintypes.UINT, ctypes.c_size_t, ctypes.c_ssize_t,
                                       wintypes.UINT, wintypes.UINT, ctypes.POINTER(ctypes.c_size_t))
    user.SendMessageTimeoutW.restype = ctypes.c_ssize_t
    return kernel, user


def _image_path(pid):
    from ctypes import wintypes
    kernel, _ = _native_apis()
    handle = kernel.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
    if not handle:
        return None
    try:
        buffer = ctypes.create_unicode_buffer(32768)
        size = wintypes.DWORD(len(buffer))
        if not kernel.QueryFullProcessImageNameW(handle, 0, buffer, ctypes.byref(size)):
            return None
        return Path(buffer.value).resolve()
    finally:
        kernel.CloseHandle(handle)


def _pid_exited(pid):
    kernel, _ = _native_apis()
    handle = kernel.OpenProcess(0x100000, False, pid)  # SYNCHRONIZE
    if not handle:
        return True
    try:
        return kernel.WaitForSingleObject(handle, 0) == 0
    finally:
        kernel.CloseHandle(handle)


class OwnedConsole:
    def __init__(self, directory, port, source, state, launcher="run_link_pay.bat"):
        directory.mkdir()
        self.directory, self.port, self.source, self.state = directory, port, source, state
        self.nonce = "LinkPay fixture " + secrets.token_hex(16)
        self.report_path = directory / "report.json"
        self.log_path = directory / "console.log"
        bootstrap = directory / "bootstrap.py"
        bootstrap.write_text(BOOTSTRAP, encoding="utf-8")
        self.output = self.log_path.open("wb")
        environment = os.environ.copy()
        environment.update(LINKPAY_PYTHON=sys.executable, LINKPAY_NO_BROWSER="1", PYTHONUNBUFFERED="1")
        startup = subprocess.STARTUPINFO()
        startup.dwFlags |= subprocess.STARTF_USESHOWWINDOW
        startup.wShowWindow = 0  # SW_HIDE: never present a QA window to the user.
        self.process = subprocess.Popen(
            [sys.executable, str(bootstrap), str(self.report_path), self.nonce,
             str(ROOT / launcher), json.dumps(_arguments(port, source, state))],
            cwd=ROOT, env=environment, stdin=subprocess.DEVNULL,
            stdout=self.output, stderr=subprocess.STDOUT,
            creationflags=subprocess.CREATE_NEW_CONSOLE, startupinfo=startup,
        )
        self.backend_pid = None

    def report(self):
        try:
            return json.loads(self.report_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None

    def verify_foreground_attachment(self):
        def attached():
            assert self.process.poll() is None, self.log_path.read_text(encoding="utf-8", errors="replace")
            report = self.report()
            if not report:
                return None
            assert report["bootstrap_pid"] == self.process.pid
            assert report["nonce"] == self.nonce
            assert report["cmd_returncode"] is None
            assert report["bootstrap_pid"] in report["console_pids"]
            if report["cmd_pid"] not in report["console_pids"]:
                return None
            remaining = set(report["console_pids"]) - {report["bootstrap_pid"], report["cmd_pid"]}
            backends = [pid for pid in remaining if _image_path(pid) == Path(sys.executable).resolve()]
            if len(backends) != 1:
                return None
            self.backend_pid = backends[0]
            return report
        return _wait(attached, message="BAT did not retain a Python backend attached to its owned foreground console")

    def close_verified_window(self):
        report = self.verify_foreground_attachment()
        _, user = _native_apis()
        hwnd = report["hwnd"]
        title = ctypes.create_unicode_buffer(512)
        if not hwnd or not user.IsWindow(hwnd):
            pytest.skip("Host exposes no verifiable HWND for the owned hidden console; exact X-close unverified")
        user.GetWindowTextW(hwnd, title, len(title))
        if report["title"] != self.nonce or title.value != self.nonce:
            pytest.skip("Owned console title cannot be independently verified; exact X-close unverified")
        # Recheck the authoritative child immediately before sending to its HWND.
        assert self.process.poll() is None
        fresh = self.report()
        assert fresh and fresh["bootstrap_pid"] == self.process.pid
        assert fresh["hwnd"] == hwnd and fresh["nonce"] == self.nonce
        assert self.backend_pid in fresh["console_pids"]
        assert not _pid_exited(self.backend_pid)
        result = ctypes.c_size_t()
        # Same message as the console close button. Deliver once, then verify
        # process/port/lock state rather than repeating an ambiguous action.
        user.SendMessageTimeoutW(hwnd, 0x0010, 0, 0, 0x0002, 1000, ctypes.byref(result))
        _wait(lambda: self.process.poll() is not None, timeout=12, message="owned console bootstrap survived its close message")
        _wait(lambda: _pid_exited(self.backend_pid), timeout=12, message="backend detached or survived closing its own BAT console")
        _wait(lambda: _port_down(self.port), timeout=12, message="backend still serves after closing its own BAT console")
        lock = StateDirectoryLock(self.state)
        lock.close()

    def cleanup(self):
        # This is our fixture's exact source/state/port. The app independently
        # verifies identity and authenticates its stop endpoint.
        if self.process.poll() is None or not _port_down(self.port):
            subprocess.run(
                [sys.executable, str(ROOT / "pay_server.py"), "--stop", *_arguments(self.port, self.source, self.state)],
                cwd=ROOT, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                timeout=15, creationflags=subprocess.CREATE_NO_WINDOW,
            )
        try:
            self.process.wait(timeout=8)
        except subprocess.TimeoutExpired:
            # Only the Popen child we created can be terminated here.
            self.process.terminate()
            self.process.wait(timeout=5)
        finally:
            self.output.close()


def _history(state):
    with sqlite3.connect(state / "state.sqlite3") as connection:
        return connection.execute("SELECT batch_id,model_key,id,actual,probability,model_version FROM predictions ORDER BY batch_id,model_key,id").fetchall()


def test_bat_owned_console_close_stops_backend_and_restart_preserves_learning(tmp_path):
    source, state, port = tmp_path / "results.txt", tmp_path / "state", _free_port()
    initial = "00000200000040008000000000000001 X\n00000100000040008000000000000002\n"
    source.write_text(initial, encoding="utf-8")
    first = OwnedConsole(tmp_path / "console-one", port, source, state)
    second = None
    try:
        bootstrap = _wait_status(first.process, port, 2, source, state, first.log_path)
        first.verify_foreground_attachment()
        assert bootstrap["evaluation"]["count"] == 0
        source.write_text(initial + "00000200000040008000000000000003\n00000200000040008000000000000004 X\n", encoding="utf-8")
        updated = _wait_status(first.process, port, 4, source, state, first.log_path)
        assert updated["evaluation"]["count"] == 2
        history = _history(state)
        # Two fresh outcomes are scored by the three reference families and
        # the independently tracked primary policy.
        assert len(history) == 8
        first.close_verified_window()

        # Data appended while the console is closed is learned on the next BAT
        # launch, even after abrupt console termination without Python finally.
        with source.open("a", encoding="utf-8") as output:
            output.write("00000200000040008000000000000005 X\n")
        second = OwnedConsole(tmp_path / "console-two", port, source, state)
        caught_up = _wait_status(second.process, port, 5, source, state, second.log_path)
        second.verify_foreground_attachment()
        assert caught_up["model"]["version"] == updated["model"]["version"] + 1
        assert caught_up["evaluation"]["count"] == 3
        assert caught_up["evaluation"]["batches"] == 2
        current = _history(state)
        assert [row for row in current if row[0] == history[0][0]] == history
        second.close_verified_window()
    finally:
        if second:
            second.cleanup()
        first.cleanup()


def test_bat_replaces_existing_instance_and_keeps_same_history_in_foreground(tmp_path):
    source, state, port = tmp_path / "results.txt", tmp_path / "state", _free_port()
    source.write_text("00000200000040008000000000000001 X\n00000100000040008000000000000002\n", encoding="utf-8")
    output_path = tmp_path / "previous.log"
    console = None
    environment = os.environ.copy()
    environment["LINKPAY_NO_BROWSER"] = "1"
    with output_path.open("wb") as output:
        previous = subprocess.Popen(
            [sys.executable, str(ROOT / "pay_server.py"), *_arguments(port, source, state)],
            cwd=ROOT, env=environment, stdout=output, stderr=subprocess.STDOUT,
            creationflags=subprocess.CREATE_NO_WINDOW,
        )
        try:
            _wait_status(previous, port, 2, source, state, output_path)
            with source.open("a", encoding="utf-8") as data:
                data.write("00000200000040008000000000000003\n")
            before = _wait_status(previous, port, 3, source, state, output_path)
            history = _history(state)
            old_token = (state / "control.token").read_bytes()
            # Exercise the legacy CMD wrapper as well: it must preserve the BAT
            # foreground lifetime and forward every fixture argument.
            console = OwnedConsole(tmp_path / "replacement-console", port, source, state, launcher="run_link_pay.cmd")
            assert previous.wait(timeout=15) == 0
            after = _wait_status(console.process, port, 3, source, state, console.log_path)
            report = console.verify_foreground_attachment()
            assert report["cmd_returncode"] is None
            assert console.process.poll() is None
            assert (state / "control.token").read_bytes() != old_token
            assert after["model"] == before["model"]
            assert after["evaluation"] == before["evaluation"]
            assert _history(state) == history
        finally:
            if console:
                console.cleanup()
            if previous.poll() is None:
                # Exact owned fixture identity only; never kill a process found
                # by port/name or touch a user's existing application.
                subprocess.run(
                    [sys.executable, str(ROOT / "pay_server.py"), "--stop", *_arguments(port, source, state)],
                    cwd=ROOT, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                    timeout=15, creationflags=subprocess.CREATE_NO_WINDOW,
                )
                try:
                    previous.wait(timeout=8)
                except subprocess.TimeoutExpired:
                    previous.terminate()
                    previous.wait(timeout=5)
    _wait(lambda: _port_down(port), timeout=10, message="fixture backend remained after cleanup")
    lock = StateDirectoryLock(state)
    lock.close()
