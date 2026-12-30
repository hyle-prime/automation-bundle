"""Grouped offline copies. Never decrypt, activate, overwrite, or stop writers."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from fnmatch import fnmatchcase
from pathlib import Path, PurePosixPath
import re
import shutil
import stat
import subprocess
import sys
import uuid
from datetime import datetime, timezone


class TransferError(Exception):
    pass


def read_json(path):
    return json.loads(Path(path).read_text(encoding="utf-8-sig"))


def write_json(path, value):
    with Path(path).open("x", encoding="utf8", newline="\n") as output:
        json.dump(value, output, ensure_ascii=False, indent=2)
        output.write("\n")
        output.flush()
        os.fsync(output.fileno())


def regular(path, directory=False):
    info = path.lstat()
    if stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & 0x400:
        raise TransferError("Reparse point or symbolic link refused")
    if not (stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode)):
        raise TransferError("Unsupported file type")
    return info


def plain_parents(path):
    for parent in [path, *path.parents]:
        if parent.exists() or parent.is_symlink():
            regular(parent, directory=True)


def signature(info):
    return [info.st_size, info.st_mtime_ns, info.st_ctime_ns, info.st_ino]


def digest(path):
    before = signature(regular(path))
    result = hashlib.sha256()
    with path.open("rb") as handle:
        while chunk := handle.read(1024 * 1024):
            result.update(chunk)
    if before != signature(regular(path)):
        raise TransferError("File changed while hashing")
    return result.hexdigest(), before


def safe_relative(value):
    if not isinstance(value, str) or not value or "\\" in value:
        raise TransferError("Invalid relative path")
    parts = value.split("/")
    reserved = {"CON", "PRN", "AUX", "NUL", *[f"COM{i}" for i in range(1, 10)], *[f"LPT{i}" for i in range(1, 10)]}
    if any(p in ("", ".", "..") or p.endswith((".", " ")) or
           any(ord(c) < 32 or c in ':*?"<>|' for c in p) or
           p.split(".")[0].upper() in reserved for p in parts):
        raise TransferError("Unsafe Windows-relative path")
    if PurePosixPath(value).is_absolute():
        raise TransferError("Absolute path refused")
    return parts


def validate_plan(plan):
    if plan.get("schema") != 1 or not isinstance(plan.get("components"), list) or not plan["components"]:
        raise TransferError("Invalid component plan")
    seen, sources = set(), []
    for item in plan["components"]:
        name = item.get("id", "")
        if not re.fullmatch(r"[a-z][a-z0-9-]{0,63}", name) or name in seen:
            raise TransferError("Invalid or duplicate component")
        seen.add(name)
        source = Path(item["source"])
        if not source.is_absolute():
            raise TransferError("Source roots must be absolute")
        source = source.absolute()
        for other in sources:
            if source == other or source in other.parents or other in source.parents:
                raise TransferError("Overlapping source roots refused")
        sources.append(source)
        for key in ["exclude_dirs", "exclude_files"]:
            values = item.get(key, [])
            if not isinstance(values, list) or any(len(safe_relative(v)) != 1 for v in values):
                raise TransferError("Exclusions must be single path components")
        patterns = item.get("exclude_name_patterns", [])
        if not isinstance(patterns, list) or any(not isinstance(p, str) or not p or len(p) > 200 or "/" in p or "\\" in p for p in patterns):
            raise TransferError("Exclusion patterns must match individual file or directory names")


def inventory(plan):
    validate_plan(plan)
    rows, missing, excluded = {}, [], []
    folded = set()
    for item in plan["components"]:
        root = Path(item["source"])
        plain_parents(root)
        if not root.exists():
            if item.get("required", True):
                raise TransferError("Required source component missing: " + item["id"])
            missing.append(item["id"])
            continue
        regular(root, directory=True)
        def visit(directory):
            for path in sorted(directory.iterdir(), key=lambda p: p.name.casefold()):
                relative = path.relative_to(root).as_posix()
                safe_relative(relative)
                info = path.lstat()
                is_dir = stat.S_ISDIR(info.st_mode)
                exclusions = item.get("exclude_dirs" if is_dir else "exclude_files", [])
                if (path.name.casefold() in {n.casefold() for n in exclusions} or
                    any(fnmatchcase(path.name.casefold(), pattern.casefold()) for pattern in item.get("exclude_name_patterns", []))):
                    excluded.append(item["id"] + "/" + relative)
                    continue
                regular(path, directory=is_dir)
                if is_dir:
                    visit(path)
                else:
                    key = item["id"] + "/" + relative
                    if key.casefold() in folded:
                        raise TransferError("Case-insensitive path collision")
                    folded.add(key.casefold())
                    sha, metadata = digest(path)
                    rows[key] = {"sha256": sha, "size": metadata[0], "metadata": metadata}
        visit(root)
    return {"files": rows, "missing_optional_components": sorted(missing), "excluded_paths": sorted(excluded)}


def assert_windows_offline(plan):
    if os.name != "nt":
        raise TransferError("Live capture requires Windows writer inspection")
    control = plan.get("registry")
    if control and Path(control).exists():
        mode = read_json(control).get("mode")
        if mode not in ("idle", "stopped", "completed"):
            raise TransferError("Auto Create is active or ambiguous; no process was stopped")
    powershell = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32/WindowsPowerShell/v1.0/powershell.exe"
    command = "@(Get-CimInstance Win32_Process -ErrorAction Stop | Select-Object ProcessId,Name,ExecutablePath,CommandLine) | ConvertTo-Json -Compress"
    result = subprocess.run([str(powershell), "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command], capture_output=True, text=True, timeout=30)
    if result.returncode:
        raise TransferError("Cannot inspect Windows writers")
    processes = json.loads(result.stdout)
    if not isinstance(processes, list):
        raise TransferError("Ambiguous writer inventory")
    roots = [str(Path(c["source"])).casefold() for c in plan["components"]]
    names = {"gologin.exe", "gologin-ui-automation.exe", "gologinoperator.exe", "noinativehost.exe", "electron.exe", "chrome.exe", "orbita.exe", "python.exe", "pythonw.exe", "node.exe", "stripe_autofill_native_host.exe", "gla_chatgpt_native_relay.exe"}
    dedicated = {"gologin.exe", "gologin-ui-automation.exe", "noinativehost.exe", "stripe_autofill_native_host.exe", "gla_chatgpt_native_relay.exe"}
    for proc in processes:
        if proc.get("ProcessId") in (os.getpid(), os.getppid()):
            continue
        name = str(proc.get("Name", "")).casefold()
        if name not in names:
            continue
        context = str(proc.get("ExecutablePath") or "") + " " + str(proc.get("CommandLine") or "")
        if name in dedicated or not proc.get("CommandLine") or any(root in context.casefold() for root in roots):
            raise TransferError("Writer still present: " + name + " PID " + str(proc["ProcessId"]))


def assert_destination_capacity(destination, files):
    parent = Path(destination).absolute().parent
    while not parent.exists():
        if parent == parent.parent:
            raise TransferError("Destination volume does not exist")
        parent = parent.parent
    # Conservative allocation and manifest estimate. Space can still change later.
    required = sum(((row["size"] + 4095) // 4096) * 4096 + len(key) * 4 + 512
                   for key, row in files.items()) + 16 * 1024 * 1024
    available = shutil.disk_usage(parent).free
    if available < required:
        raise TransferError(f"Insufficient destination space: estimated {required} bytes required, {available} bytes available")
    return required


def capture(plan, destination, assert_offline=assert_windows_offline):
    validate_plan(plan)
    destination = Path(destination).absolute()
    plain_parents(destination.parent)
    for component in plan["components"]:
        source = Path(component["source"]).absolute()
        if source == destination or source in destination.parents or destination in source.parents:
            raise TransferError("Snapshot destination overlaps a source root")
    assert_offline(plan)
    before = inventory(plan)
    assert_destination_capacity(destination, before["files"])
    assert_offline(plan)
    destination.mkdir(parents=True, exist_ok=False)
    payload = destination / "files"
    payload.mkdir()
    roots = {row["id"]: Path(row["source"]) for row in plan["components"]}
    try:
        for key, expected in before["files"].items():
            component, *parts = safe_relative(key)
            source = roots[component].joinpath(*parts)
            target = payload.joinpath(component, *parts)
            target.parent.mkdir(parents=True, exist_ok=True)
            regular(source)
            with source.open("rb") as src, target.open("xb") as dst:
                shutil.copyfileobj(src, dst, 1024 * 1024)
                dst.flush()
                os.fsync(dst.fileno())
            sha, metadata = digest(target)
            if sha != expected["sha256"] or metadata[0] != expected["size"]:
                raise TransferError("Source changed during copy")
        assert_offline(plan)
        if inventory(plan) != before:
            raise TransferError("Group changed during capture; entire snapshot must be retaken")
        assert_offline(plan)
        manifest = {"schema": 1, "snapshot_id": str(uuid.uuid4()), "created_utc": datetime.now(timezone.utc).isoformat(),
                    "status": "OFFLINE_COPY_VERIFIED", "cross_machine_restore_verified": False,
                    "components": [c["id"] for c in plan["components"]],
                    "files": {k: {"sha256": v["sha256"], "size": v["size"]} for k, v in before["files"].items()},
                    "missing_optional_components": before["missing_optional_components"], "excluded_paths": before["excluded_paths"],
                    "limitations": ["Requires an offline window without writers restarting between observations.", "No SQLite, LevelDB or application semantic validation is claimed.", "No DPAPI decryption or cross-account identity restoration was attempted.", "Locks, PID files and owners are preserved as evidence and must not be activated."]}
        write_json(destination / "manifest.json", manifest)
        verify(destination)
        write_json(destination / "COPY-VERIFIED.json", {"manifest_sha256": digest(destination / "manifest.json")[0]})
        return manifest
    except BaseException:
        # Preserve incomplete evidence without a successful receipt. Never retry into it.
        (destination / "INCOMPLETE.txt").write_text("Capture incomplete. Do not restore. Retake the whole group into a new directory.\n", encoding="utf8")
        raise


def verify(snapshot):
    snapshot = Path(snapshot).absolute()
    plain_parents(snapshot)
    if (snapshot / "INCOMPLETE.txt").exists():
        raise TransferError("Incomplete snapshot")
    regular(snapshot / "manifest.json")
    manifest = read_json(snapshot / "manifest.json")
    if manifest.get("schema") != 1 or manifest.get("status") != "OFFLINE_COPY_VERIFIED" or not isinstance(manifest.get("files"), dict):
        raise TransferError("Invalid snapshot manifest")
    payload = snapshot / "files"
    regular(payload, directory=True)
    expected, folded = manifest["files"], set()
    for key, row in expected.items():
        parts = safe_relative(key)
        if len(parts) < 2 or key.casefold() in folded:
            raise TransferError("Invalid or duplicate snapshot path")
        folded.add(key.casefold())
        if not isinstance(row, dict) or not re.fullmatch(r"[0-9a-f]{64}", str(row.get("sha256", ""))) or type(row.get("size")) is not int or row["size"] < 0:
            raise TransferError("Invalid digest record")
        target = payload.joinpath(*parts)
        plain_parents(target.parent)
        sha, metadata = digest(target)
        if sha != row["sha256"] or metadata[0] != row["size"]:
            raise TransferError("Snapshot checksum mismatch")
    actual = set()
    def walk(directory):
        for path in directory.iterdir():
            info = path.lstat()
            is_dir = stat.S_ISDIR(info.st_mode)
            regular(path, directory=is_dir)
            if is_dir:
                walk(path)
            else:
                actual.add(path.relative_to(payload).as_posix())
    walk(payload)
    if actual != set(expected):
        raise TransferError("Snapshot member set differs from manifest")
    receipt = snapshot / "COPY-VERIFIED.json"
    if receipt.exists():
        regular(receipt)
        if read_json(receipt).get("manifest_sha256") != digest(snapshot / "manifest.json")[0]:
            raise TransferError("Snapshot receipt mismatch")
    return manifest


def stage(snapshot, destination):
    snapshot, destination = Path(snapshot).absolute(), Path(destination).absolute()
    manifest = verify(snapshot)
    manifest_hash = digest(snapshot / "manifest.json")[0]
    if not (snapshot / "COPY-VERIFIED.json").is_file():
        raise TransferError("Successful capture receipt required")
    plain_parents(destination.parent)
    if snapshot == destination or snapshot in destination.parents or destination in snapshot.parents:
        raise TransferError("Staging destination overlaps snapshot")
    assert_destination_capacity(destination, manifest["files"])
    destination.mkdir(parents=True, exist_ok=False)
    try:
        shutil.copytree(snapshot / "files", destination / "files", symlinks=False)
        shutil.copyfile(snapshot / "manifest.json", destination / "manifest.json")
        shutil.copyfile(snapshot / "COPY-VERIFIED.json", destination / "COPY-VERIFIED.json")
        verify(destination)
        verify(snapshot)
        if digest(destination / "manifest.json")[0] != manifest_hash or digest(snapshot / "manifest.json")[0] != manifest_hash:
            raise TransferError("Snapshot changed during staging")
        write_json(destination / "STAGED-NOT-ACTIVATED.json", {"snapshot_id": manifest["snapshot_id"], "state": "REQUIRES_APPLICATION_RESTORE_REVIEW"})
    except BaseException:
        (destination / "INCOMPLETE.txt").write_text("Staging incomplete. No application state was activated.\n", encoding="utf8")
        raise
    return manifest


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    inspect = sub.add_parser("check-source")
    inspect.add_argument("--plan", required=True)
    export = sub.add_parser("capture")
    export.add_argument("--plan", required=True)
    export.add_argument("--destination", required=True)
    export.add_argument("--confirm-offline", action="store_true", required=True)
    check = sub.add_parser("verify")
    check.add_argument("snapshot")
    restore = sub.add_parser("stage")
    restore.add_argument("snapshot")
    restore.add_argument("--destination", required=True)
    args = parser.parse_args()
    try:
        if args.command == "check-source":
            plan = read_json(args.plan)
            validate_plan(plan)
            assert_windows_offline(plan)
            print("WRITER_CHECK_PASSED. A capture and application validation are still required.")
        elif args.command == "capture":
            result = capture(read_json(args.plan), args.destination)
            print("OFFLINE_COPY_VERIFIED", len(result["files"]), "files. Cross-machine restore remains unverified.")
        elif args.command == "verify":
            result = verify(args.snapshot)
            print("CHECKSUMS_VERIFIED", len(result["files"]), "files. This does not attest application consistency.")
        else:
            result = stage(args.snapshot, args.destination)
            print("STAGED_NOT_ACTIVATED", len(result["files"]), "files")
        return 0
    except (TransferError, OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
        print("BLOCKED", str(error) if isinstance(error, TransferError) else type(error).__name__, file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
