from pathlib import Path
import subprocess
import sys

from pay_server import StateDirectoryLock, main


ROOT = Path(__file__).resolve().parents[1]


def test_another_process_cannot_lock_same_state(tmp_path):
    lock = StateDirectoryLock(tmp_path)
    code = (
        "from pathlib import Path; from pay_server import StateDirectoryLock; import sys; "
        "StateDirectoryLock(Path(sys.argv[1]))"
    )
    try:
        blocked = subprocess.run([sys.executable, "-c", code, str(tmp_path)], cwd=ROOT, capture_output=True, timeout=10)
        assert blocked.returncode != 0
    finally:
        lock.close()
    released = subprocess.run([sys.executable, "-c", code, str(tmp_path)], cwd=ROOT, capture_output=True, timeout=10)
    assert released.returncode == 0, released.stderr


def test_second_port_cannot_overwrite_token(tmp_path, monkeypatch):
    source = tmp_path / "results.txt"
    source.write_text("", encoding="utf-8")
    state = tmp_path / "state"
    lock = StateDirectoryLock(state)
    token_path = state / "control.token"
    token_path.write_text("existing-instance-token", encoding="utf-8")
    monkeypatch.setattr("pay_server.matching_instance", lambda *_: False)
    try:
        assert main(["--port", "8766", "--data-file", str(source), "--state-dir", str(state)]) == 1
        assert token_path.read_text(encoding="utf-8") == "existing-instance-token"
        assert not (state / "state.sqlite3").exists()
    finally:
        lock.close()


def test_process_exit_releases_lock_without_cleanup(tmp_path):
    code = (
        "from pathlib import Path; from pay_server import StateDirectoryLock; import sys,os; "
        "lock=StateDirectoryLock(Path(sys.argv[1])); os._exit(0)"
    )
    result = subprocess.run([sys.executable, "-c", code, str(tmp_path)], cwd=ROOT, capture_output=True, timeout=10)
    assert result.returncode == 0
    lock = StateDirectoryLock(tmp_path)
    lock.close()
