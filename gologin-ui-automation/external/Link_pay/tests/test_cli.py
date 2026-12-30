from __future__ import annotations

import json
from pathlib import Path
import socket
import subprocess
import sys
import time
from urllib.error import URLError
from urllib.request import ProxyHandler, build_opener


ROOT = Path(__file__).resolve().parents[1]


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def test_main_lifecycle_multi_port_lock_stop_and_offline_catchup(tmp_path):
    source = tmp_path / "results.txt"
    state = tmp_path / "state"
    source.write_text("00000200000040008000000000000001 X\n00000100000040008000000000000002\n", encoding="utf-8")
    port = free_port()
    arguments = [sys.executable, str(ROOT / "pay_server.py"), "--port", str(port),
                 "--data-file", str(source), "--state-dir", str(state),
                 "--poll-interval", "0.1", "--stable-seconds", "0.05"]
    opener = build_opener(ProxyHandler({}))
    output_path = tmp_path / "process.log"

    def wait_for_count(process, count):
        deadline = time.monotonic() + 25
        while time.monotonic() < deadline:
            assert process.poll() is None, output_path.read_text(encoding="utf-8")
            try:
                with opener.open(f"http://127.0.0.1:{port}/api/status", timeout=1) as response:
                    status = json.load(response)
                if status.get("model") and status["model"]["trained_count"] == count:
                    return status
            except (URLError, OSError):
                pass
            time.sleep(0.1)
        raise AssertionError(output_path.read_text(encoding="utf-8"))

    process = None
    with output_path.open("w", encoding="utf-8") as output:
        try:
            process = subprocess.Popen(arguments, cwd=ROOT, stdout=output, stderr=subprocess.STDOUT)
            first = wait_for_count(process, 2)
            assert first["evaluation"]["count"] == 0
            previous_token = (state / "control.token").read_bytes()
            second_port = free_port()
            second_arguments = list(arguments)
            second_arguments[second_arguments.index("--port") + 1] = str(second_port)
            blocked = subprocess.run(second_arguments, cwd=ROOT, capture_output=True, timeout=15)
            assert blocked.returncode == 1
            assert (state / "control.token").read_bytes() == previous_token
            reopen = subprocess.run(arguments, cwd=ROOT, capture_output=True, timeout=15)
            assert reopen.returncode == 0
            assert (state / "control.token").read_bytes() == previous_token
            stopped = subprocess.run(arguments + ["--stop"], cwd=ROOT, capture_output=True, timeout=15)
            assert stopped.returncode == 0, stopped.stderr
            assert process.wait(timeout=15) == 0
            assert not (state / "control.token").exists()

            with source.open("a", encoding="utf-8") as data:
                data.write("00000200000040008000000000000003\n00000200000040008000000000000004 X\n")
            process = subprocess.Popen(arguments, cwd=ROOT, stdout=output, stderr=subprocess.STDOUT)
            caught_up = wait_for_count(process, 4)
            assert caught_up["evaluation"]["count"] == 2
            assert caught_up["evaluation"]["batches"] == 1
            assert caught_up["model"]["version"] == first["model"]["version"] + 1
            assert subprocess.run(arguments + ["--stop"], cwd=ROOT, capture_output=True, timeout=15).returncode == 0
            assert process.wait(timeout=15) == 0
        finally:
            if process and process.poll() is None:
                process.terminate()
                process.wait(timeout=10)


def test_restart_replaces_verified_instance_without_resetting_history(tmp_path):
    source = tmp_path / "results.txt"
    state = tmp_path / "state"
    source.write_text("00000200000040008000000000000001 X\n00000100000040008000000000000002\n", encoding="utf-8")
    port = free_port()
    arguments = [sys.executable, str(ROOT / "pay_server.py"), "--port", str(port),
                 "--data-file", str(source), "--state-dir", str(state),
                 "--poll-interval", "0.1", "--stable-seconds", "0.05"]
    opener = build_opener(ProxyHandler({}))
    processes = []

    def wait_count(process, count):
        deadline = time.monotonic() + 25
        while time.monotonic() < deadline:
            assert process.poll() is None
            try:
                with opener.open(f"http://127.0.0.1:{port}/api/status", timeout=1) as response:
                    status = json.load(response)
                if status.get("model") and status["model"]["trained_count"] == count:
                    return status
            except (URLError, OSError):
                pass
            time.sleep(0.1)
        raise AssertionError("Restarted server did not become ready")

    with (tmp_path / "restart.log").open("w", encoding="utf-8") as output:
        try:
            first = subprocess.Popen(arguments, cwd=ROOT, stdout=output, stderr=subprocess.STDOUT)
            processes.append(first)
            wait_count(first, 2)
            with source.open("a", encoding="utf-8") as data:
                data.write("00000200000040008000000000000003\n00000200000040008000000000000004 X\n")
            before = wait_count(first, 4)
            original_token = (state / "control.token").read_bytes()
            second = subprocess.Popen(arguments + ["--restart"], cwd=ROOT, stdout=output, stderr=subprocess.STDOUT)
            processes.append(second)
            assert first.wait(timeout=20) == 0
            after = wait_count(second, 4)
            assert before["model"] == after["model"]
            assert before["evaluation"] == after["evaluation"]
            assert (state / "control.token").read_bytes() != original_token
            assert second.poll() is None
            assert subprocess.run(arguments + ["--stop"], cwd=ROOT, capture_output=True, timeout=15).returncode == 0
            assert second.wait(timeout=15) == 0
        finally:
            for process in processes:
                if process.poll() is None:
                    process.terminate()
                    process.wait(timeout=10)


def test_restart_and_stop_are_mutually_exclusive():
    result = subprocess.run([sys.executable, str(ROOT / "pay_server.py"), "--restart", "--stop"],
                            cwd=ROOT, capture_output=True, timeout=10)
    assert result.returncode == 2
