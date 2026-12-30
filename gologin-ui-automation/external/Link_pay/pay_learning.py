"""Local learning with audited label and dataset changes; no checkout requests.

New batches are scored with the previous snapshot before any of their labels
are learned. That is an incoming-data evaluation, not a claim that predictions
were issued before the payments took place.
"""
from __future__ import annotations

import hashlib
import json
import math
import os
from pathlib import Path
import re
import sqlite3
import threading
import time
from datetime import datetime, timezone
from typing import Any
from urllib.parse import urlsplit
import warnings

import numpy as np
from scipy.stats import beta
from sklearn.exceptions import ConvergenceWarning
from sklearn.linear_model import LogisticRegression
from pay_rules import RULE_COUNT, RULE_SCHEMA, fit_rules, predict_rules, validate_rules, explain_rules


HEX = "0123456789abcdef"
CURRENT_POLICY_ID = "lr20-v2"
PRIMARY_MODEL_KEY = "primary_lr20_v2"
LEGACY_POLICY_ID = "legacy-v4"
FEATURE_SCHEMA = "legacy20-v1"
MODEL_KEYS = ("baseline", "adaptive_v4", "logistic", PRIMARY_MODEL_KEY)
LEGACY20_FEATURES = tuple([("sixth_" + c, "Ký tự thứ 6 = " + c) for c in HEX] + [
    ("first_is_digit", "Ký tự đầu là số"),
    ("first8_digits_6to7", "8 ký tự đầu có 6–7 số"),
    ("last_in_9cef", "Ký tự cuối thuộc 9, c, e, f"),
    ("max_run_5to7", "Cụm số dài nhất có 5–7 ký tự"),
])
FEATURES = list(LEGACY20_FEATURES)
REGULARIZATION_C = 0.1
MODEL_REGISTRY_REVISION = "rules-shadow-v1"
RULE_MODEL_KEY = "shadow_rules_v1"
RULE_MODEL_C = 0.01
RULE_MODEL_K = 16
MAX_PREDICT_BYTES = 256 * 1024
MAX_PREDICT_ROWS = 1000


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def extract_id(value: str) -> str:
    """Accept the existing checkout contract; query strings are not features."""
    direct = re.fullmatch(r"(?:oaics_)?([0-9a-fA-F]{32})", value)
    if direct:
        return direct.group(1).lower()
    if value.startswith("chatgpt.com/"):
        value = "https://" + value
    try:
        url = urlsplit(value)
        valid_origin = (
            url.scheme == "https" and url.hostname == "chatgpt.com"
            and not url.username and not url.password and url.port in (None, 443)
        )
    except ValueError as exc:
        raise ValueError("Link không đúng định dạng URL.") from exc
    if not valid_origin:
        raise ValueError("Cần link HTTPS đúng tên miền chatgpt.com hoặc ID 32 ký tự hex.")
    match = re.fullmatch(r"/checkout/openai_llc/oaics_([0-9a-fA-F]{32})/?", url.path)
    if not match:
        raise ValueError("Đường dẫn cần /checkout/openai_llc/oaics_ và ID 32 ký tự hex.")
    return match.group(1).lower()


def parse_line(line: str) -> tuple[str, bool | None]:
    line = re.sub(r"^(?:[-*•]\s+|\d+[.)]\s+)", "", line.strip())
    marker = re.search(r"\s+(X|SUCCESS|FAIL|PENDING|\?)$", line, flags=re.IGNORECASE)
    label = marker.group(1).upper() if marker else "FAIL"
    actual = None if label in ("PENDING", "?") else label in ("X", "SUCCESS")
    if marker:
        line = line[:marker.start()].rstrip()
    if re.search(r"\s", line):
        raise ValueError("Mỗi dòng chỉ chứa một link hoặc ID và nhãn kết quả cuối dòng.")
    return extract_id(line), actual


def feature_vector(identifier: str) -> list[float]:
    """The public, current feature vector; frozen snapshots use their registry."""
    return _legacy20_feature_vector(identifier)


def _legacy20_feature_vector(identifier: str) -> list[float]:
    digits8 = sum(c in "0123456789" for c in identifier[:8])
    longest = max((len(s) for s in re.findall(r"[0-9]+", identifier)), default=0)
    return [float(identifier[5] == c) for c in HEX] + [
        float(identifier[0] in "0123456789"),
        float(6 <= digits8 <= 7),
        float(identifier[-1] in "9cef"),
        float(5 <= longest <= 7),
    ]


def _validate_snapshot_metadata(model: dict[str, Any]) -> None:
    if model.get("policy_id", LEGACY_POLICY_ID) not in (LEGACY_POLICY_ID, CURRENT_POLICY_ID):
        raise ValueError("Chính sách dự đoán của mô hình chưa được hỗ trợ.")
    learned = model["logistic"]
    if learned.get("feature_schema", "legacy20-v1") != "legacy20-v1":
        raise ValueError("Phiên bản đặc điểm của mô hình chưa được hỗ trợ.")
    if learned.get("feature_names", [name for name, _ in LEGACY20_FEATURES]) != [name for name, _ in LEGACY20_FEATURES]:
        raise ValueError("Thứ tự đặc điểm của mô hình không được hỗ trợ.")
    if learned.get("class_mapping", [0, 1]) != [0, 1]:
        raise ValueError("Ánh xạ nhãn mô hình không khớp SUCCESS/FAIL.")
    if learned["available"]:
        coefficients = learned["coefficients"]
        if len(coefficients) != len(LEGACY20_FEATURES) or not all(
            math.isfinite(value) for value in [learned["intercept"], *coefficients]
        ):
            raise ValueError("Hệ số lưu trong mô hình không hợp lệ.")
    if model.get("rule_challenger") is not None:
        validate_rules(model["rule_challenger"])


def _digest_records(records: dict[str, bool]) -> str:
    canonical = "".join(f"{identifier}\t{int(records[identifier])}\n" for identifier in sorted(records))
    return hashlib.sha256(canonical.encode("ascii")).hexdigest()


def _fit_model(records: dict[str, bool], version: int, created_at: str,
               training_reason: str = "data_update") -> dict[str, Any]:
    successes = sum(records.values())
    counts = {c: {"success": 0, "fail": 0} for c in HEX}
    for identifier, outcome in records.items():
        counts[identifier[5]]["success" if outcome else "fail"] += 1
    learned: dict[str, Any] = {"available": False, "intercept": None, "coefficients": None}
    if 0 < successes < len(records):
        classifier = LogisticRegression(
            C=REGULARIZATION_C, solver="lbfgs", max_iter=2000,
            tol=1e-8, random_state=0,
        )
        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always", ConvergenceWarning)
            classifier.fit(
                np.asarray([_legacy20_feature_vector(identifier) for identifier in records], dtype=float),
                np.asarray([int(y) for y in records.values()], dtype=int),
            )
        if any(issubclass(item.category, ConvergenceWarning) for item in caught):
            raise ValueError("Mô hình trọng số chưa hội tụ; giữ phiên bản trước để kiểm tra.")
        classes = list(classifier.classes_)
        if set(classes) != {0, 1}:
            raise ValueError("Nhãn của mô hình trọng số không khớp SUCCESS/FAIL.")
        sign = 1.0 if classes[1] == 1 else -1.0
        coefficients = (sign * classifier.coef_[0]).tolist()
        intercept = float(sign * classifier.intercept_[0])
        if not all(math.isfinite(value) for value in [intercept, *coefficients]):
            raise ValueError("Mô hình trọng số có hệ số không hữu hạn.")
        learned = {"available": True, "intercept": intercept, "coefficients": coefficients}
    # These fields belong to the snapshot, rather than the currently installed
    # configuration, so an old model's inference and explanation remain stable.
    learned.update(feature_schema=FEATURE_SCHEMA, feature_names=[name for name, _ in LEGACY20_FEATURES],
                   class_mapping=[0, 1], C=REGULARIZATION_C)
    return {
        "version": version, "created_at": created_at, "trained_count": len(records),
        "success_count": successes, "fail_count": len(records) - successes,
        "active_model": "logistic" if learned["available"] else "baseline",
        "policy_id": CURRENT_POLICY_ID, "feature_schema": FEATURE_SCHEMA,
        "primary_model_key": PRIMARY_MODEL_KEY, "training_reason": training_reason,
        "data_sha256": _digest_records(records),
        "counts": counts, "logistic": learned,
        "model_registry_revision": MODEL_REGISTRY_REVISION,
        "rule_challenger": fit_rules(records, k=RULE_MODEL_K, c=RULE_MODEL_C, min_support=3),
    }


def _probabilities(model: dict[str, Any], identifier: str) -> dict[str, Any]:
    _validate_snapshot_metadata(model)
    baseline = (model["success_count"] + 1) / (model["trained_count"] + 2)
    group = model["counts"][identifier[5]]
    support = group["success"] + group["fail"]
    probability = (group["success"] + 1) / (support + 2) if support else baseline
    logistic = model["logistic"]
    weighted_probability = None
    if logistic["available"]:
        z = logistic["intercept"] + sum(
            a * b for a, b in zip(logistic["coefficients"], _legacy20_feature_vector(identifier), strict=True)
        )
        weighted_probability = 1 / (1 + math.exp(-z)) if z >= 0 else math.exp(z) / (1 + math.exp(z))
    policy = model.get("policy_id", LEGACY_POLICY_ID)
    if policy not in (LEGACY_POLICY_ID, CURRENT_POLICY_ID):
        raise ValueError("Chính sách dự đoán của mô hình chưa được hỗ trợ.")
    primary = weighted_probability if weighted_probability is not None else baseline
    active_model = "logistic" if weighted_probability is not None else "baseline"
    if policy == LEGACY_POLICY_ID:
        primary, active_model = probability, "adaptive_v4"
    challenger = model.get("rule_challenger")
    challenger_probability = (predict_rules(challenger, identifier)
                              if challenger is not None and policy != LEGACY_POLICY_ID else None)
    return {
        "baseline": baseline, "adaptive_v4": probability, "logistic": weighted_probability,
        PRIMARY_MODEL_KEY: primary if policy == CURRENT_POLICY_ID else None,
        "primary_probability": primary, "primary_active_model": active_model,
        "support": support, "success": group["success"], "fail": group["fail"],
        "source": "sixth" if support else "global",
        "rule_challenger_probability": challenger_probability,
    }


def _empty_metric() -> dict[str, Any]:
    return {"n": 0, "brier": None, "log_loss": None, "selected_count": 0,
            "selected_success": 0, "precision": None, "coverage": None,
            "mean_probability": None, "success_rate": None,
            "over_60": {"n": 0, "success": 0, "precision": None, "coverage": None}}


def _metrics(predictions: list[tuple[bool, float]]) -> dict[str, Any]:
    if not predictions:
        return _empty_metric()
    n = len(predictions)
    selected = [(actual, p) for actual, p in predictions if p >= 0.5]
    selected_success = sum(actual for actual, _ in selected)
    over_60 = [(actual, p) for actual, p in predictions if p > 0.6]
    over_60_success = sum(actual for actual, _ in over_60)
    epsilon = 1e-15
    return {
        "n": n,
        "brier": sum((int(actual) - p) ** 2 for actual, p in predictions) / n,
        "log_loss": -sum(
            math.log(min(1 - epsilon, max(epsilon, p if actual else 1 - p)))
            for actual, p in predictions
        ) / n,
        "selected_count": len(selected), "selected_success": selected_success,
        "precision": selected_success / len(selected) if selected else None,
        "coverage": len(selected) / n,
        "mean_probability": sum(p for _, p in predictions) / n,
        "success_rate": sum(actual for actual, _ in predictions) / n,
        "over_60": {"n": len(over_60), "success": over_60_success,
                    "precision": over_60_success / len(over_60) if over_60 else None,
                    "coverage": len(over_60) / n},
    }


class Engine:
    """Thread-safe watcher/model state. Only finalized, saved outcome lines train."""

    def __init__(self, source_path: Path, state_dir: Path, stable_seconds: float = 0.75):
        if stable_seconds < 0:
            raise ValueError("stable_seconds phải không âm.")
        self.source_path = Path(source_path).resolve()
        self.state_dir = Path(state_dir).resolve()
        self.state_dir.mkdir(parents=True, exist_ok=True)
        self.stable_seconds = stable_seconds
        self._lock = threading.RLock()
        self._closed = False
        self._candidate_hash: str | None = None
        self._candidate_since = 0.0
        self._db = sqlite3.connect(
            self.state_dir / "state.sqlite3", isolation_level=None,
            check_same_thread=False, timeout=5,
        )
        self._db.row_factory = sqlite3.Row
        # Check ownership and compatibility before changing an existing database.
        has_meta = self._db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='meta'").fetchone()
        identity = os.path.normcase(str(self.source_path))
        if has_meta:
            stored_source = self._meta("source_path")
            stored_schema = self._meta("schema_version")
            if stored_schema not in (None, "1", "2", "3", "4"):
                self._db.close()
                raise ValueError("Phiên bản cơ sở dữ liệu chưa được ứng dụng này hỗ trợ.")
            stored_identity = os.path.normcase(str(Path(stored_source).resolve())) if stored_source else None
            if stored_identity is not None and stored_identity != identity:
                # An unused copied state has no learned history to bind. Check
                # again under a write transaction before changing ownership.
                try:
                    self._db.execute("BEGIN IMMEDIATE")
                    tables = self._db.execute(
                        "SELECT name FROM sqlite_master WHERE type='table' "
                        "AND name NOT IN ('meta','sqlite_sequence')"
                    ).fetchall()
                    populated = any(self._db.execute(
                        'SELECT 1 FROM "' + row[0].replace('"', '""') + '" LIMIT 1'
                    ).fetchone() is not None for row in tables)
                    if populated:
                        raise ValueError(
                            "Trạng thái đã có dữ liệu học thuộc file dữ liệu khác: "
                            + stored_source + ". File đang yêu cầu: " + str(self.source_path)
                        )
                    self._db.execute("UPDATE meta SET value=? WHERE key='source_path'", (identity,))
                    self._db.execute("COMMIT")
                except BaseException:
                    if self._db.in_transaction:
                        self._db.execute("ROLLBACK")
                    self._db.close()
                    raise
        self._db.execute("PRAGMA foreign_keys=ON")
        self._db.execute("PRAGMA journal_mode=WAL")
        self._db.execute("PRAGMA synchronous=FULL")
        self._db.executescript("""
            CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS models (
                version INTEGER PRIMARY KEY, created_at TEXT NOT NULL, snapshot_json TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS batches (
                id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL,
                new_count INTEGER NOT NULL, version_before INTEGER NOT NULL,
                version_after INTEGER NOT NULL, metrics_json TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS outcomes (
                id TEXT PRIMARY KEY, actual INTEGER NOT NULL CHECK(actual IN (0,1)),
                ingested_at TEXT NOT NULL, first_batch INTEGER REFERENCES batches(id)
            );
            CREATE TABLE IF NOT EXISTS predictions (
                batch_id INTEGER NOT NULL REFERENCES batches(id), model_key TEXT NOT NULL,
                id TEXT NOT NULL REFERENCES outcomes(id), actual INTEGER NOT NULL,
                probability REAL NOT NULL, model_version INTEGER NOT NULL,
                created_at TEXT NOT NULL, PRIMARY KEY(batch_id,model_key,id)
            );
        """)
        self._db.execute("INSERT OR IGNORE INTO meta(key,value) VALUES('source_path',?)", (identity,))
        try:
            self._migrate_schema()
        except BaseException:
            self._db.close()
            raise
        self._known_outcomes = {row["id"]: bool(row["actual"]) for row in self._db.execute("SELECT id,actual FROM outcomes ORDER BY rowid")}
        self._ledger = {
            row["id"]: bool(row["actual"])
            for row in self._db.execute(
                "SELECT o.id,o.actual FROM outcomes o JOIN outcome_membership m ON m.id=o.id WHERE m.active=1 ORDER BY o.rowid"
            )
        }
        stored = self._db.execute("SELECT snapshot_json FROM models ORDER BY version DESC LIMIT 1").fetchone()
        self._model = json.loads(stored[0]) if stored else None
        if self._model:
            try:
                _validate_snapshot_metadata(self._model)
            except BaseException:
                self._db.close()
                raise
        if ((self._model is None and self._ledger)
                or (self._model is not None and (
                    self._model["trained_count"] != len(self._ledger)
                    or self._model["data_sha256"] != _digest_records(self._ledger)
                ))):
            self._db.close()
            raise ValueError("Trạng thái dữ liệu và mô hình không nhất quán; cần kiểm tra cơ sở dữ liệu.")
        self._accepted_hash = self._meta("accepted_raw_sha256")
        self._sync: dict[str, Any] = {
            "state": "waiting", "message": "Đang kiểm tra file dữ liệu…",
            "last_checked_at": None, "last_updated_at": self._model["created_at"] if self._model else None,
            "pending_tail": False, "pending_results": 0, "duplicates": 0,
            "last_corrections": self._db.execute(
                "SELECT COUNT(*) FROM outcome_revisions WHERE version_after=?",
                (self._model["version"] if self._model else 0,),
            ).fetchone()[0],
            "last_removals": self._db.execute(
                "SELECT COUNT(*) FROM dataset_events WHERE version_after=? AND action='removed'",
                (self._model["version"] if self._model else 0,),
            ).fetchone()[0],
            "last_restorations": self._db.execute(
                "SELECT COUNT(*) FROM dataset_events WHERE version_after=? AND action='restored'",
                (self._model["version"] if self._model else 0,),
            ).fetchone()[0],
        }

    def _migrate_schema(self) -> None:
        version = self._meta("schema_version")
        if version == "4":
            return
        backup_path = None
        if self._db.execute("SELECT COUNT(*) FROM models").fetchone()[0]:
            backup_dir = self.state_dir / "backups"
            backup_dir.mkdir(parents=True, exist_ok=True)
            stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
            backup_path = backup_dir / f"schema{version or '1'}-{stamp}.sqlite3"
            # SQLite's backup API includes committed WAL data consistently.
            with sqlite3.connect(backup_path) as backup:
                self._db.backup(backup)
        self._db.execute("BEGIN IMMEDIATE")
        try:
            self._db.execute("""
                CREATE TABLE IF NOT EXISTS outcome_revisions (
                    revision_id INTEGER PRIMARY KEY AUTOINCREMENT,
                    id TEXT NOT NULL REFERENCES outcomes(id),
                    old_actual INTEGER NOT NULL CHECK(old_actual IN (0,1)),
                    new_actual INTEGER NOT NULL CHECK(new_actual IN (0,1)),
                    detected_at TEXT NOT NULL, source_sha256 TEXT NOT NULL,
                    version_before INTEGER NOT NULL, version_after INTEGER NOT NULL,
                    CHECK(old_actual != new_actual)
                )
            """)
            self._db.execute("""
                CREATE TABLE IF NOT EXISTS outcome_membership (
                    id TEXT PRIMARY KEY REFERENCES outcomes(id),
                    active INTEGER NOT NULL CHECK(active IN (0,1))
                )
            """)
            self._db.execute("INSERT OR IGNORE INTO outcome_membership(id,active) SELECT id,1 FROM outcomes")
            self._db.execute("""
                CREATE TABLE IF NOT EXISTS dataset_events (
                    event_id INTEGER PRIMARY KEY AUTOINCREMENT,
                    id TEXT NOT NULL REFERENCES outcomes(id),
                    action TEXT NOT NULL CHECK(action IN ('removed','restored')),
                    detected_at TEXT NOT NULL, source_sha256 TEXT NOT NULL,
                    version_before INTEGER NOT NULL, version_after INTEGER NOT NULL
                )
            """)
            self._db.execute("""
                CREATE TABLE IF NOT EXISTS ui_forecasts (
                    id TEXT PRIMARY KEY,
                    forecasted_at TEXT NOT NULL,
                    model_version INTEGER NOT NULL REFERENCES models(version),
                    policy_id TEXT NOT NULL,
                    displayed_model TEXT NOT NULL CHECK(displayed_model IN ('primary','adaptive_v4','logistic')),
                    resolved_family TEXT NOT NULL,
                    selection_threshold REAL NOT NULL CHECK(selection_threshold BETWEEN 0 AND 1),
                    probability REAL NOT NULL CHECK(probability BETWEEN 0 AND 1),
                    probabilities_json TEXT NOT NULL,
                    source_sha256 TEXT NOT NULL,
                    source_presence TEXT NOT NULL CHECK(source_presence IN ('absent','pending')),
                    source_checked_at TEXT NOT NULL,
                    initial_actual INTEGER CHECK(initial_actual IN (0,1)),
                    outcome_ingested_at TEXT
                )
            """)
            self._db.execute("INSERT OR REPLACE INTO meta(key,value) VALUES('schema_version','4')")
            if backup_path:
                self._db.execute("INSERT OR REPLACE INTO meta(key,value) VALUES('migration_backup',?)", (str(backup_path),))
            self._db.execute("COMMIT")
        except BaseException:
            self._db.execute("ROLLBACK")
            raise

    def _meta(self, key: str) -> str | None:
        row = self._db.execute("SELECT value FROM meta WHERE key=?", (key,)).fetchone()
        return row[0] if row else None

    def _ensure_open(self) -> None:
        if self._closed:
            raise RuntimeError("Bộ học đã được đóng.")

    def _parse_snapshot(self, raw: bytes) -> tuple[dict[str, bool], bool, int, set[str]]:
        try:
            text = raw.decode("utf-8-sig")
        except UnicodeDecodeError as exc:
            raise ValueError("File cần mã hóa UTF-8; chưa tiếp nhận thay đổi.") from exc
        lines = text.splitlines(keepends=True)
        seen: dict[str, bool | None] = {}
        duplicates = 0
        pending = False
        for index, line in enumerate(lines, start=1):
            if not line.endswith(("\n", "\r")):
                pending = bool(line.strip())
                continue
            if not line.strip():
                continue
            try:
                identifier, actual = parse_line(line)
            except ValueError as exc:
                raise ValueError(f"Dòng {index}: {exc}") from exc
            if identifier in seen:
                if seen[identifier] != actual:
                    raise ValueError(f"Dòng {index}: cùng ID có các trạng thái kết quả khác nhau; chưa tiếp nhận lô mới.")
                duplicates += 1
            else:
                seen[identifier] = actual
        pending_result_ids = {identifier for identifier, actual in seen.items() if actual is None}
        records = {identifier: actual for identifier, actual in seen.items() if actual is not None}
        return records, pending, duplicates, pending_result_ids

    def _publish(self, records: dict[str, bool], new_records: dict[str, bool], raw_hash: str,
                 corrections: dict[str, tuple[bool, bool]], removed: set[str], restored: set[str],
                 training_reason: str = "data_update") -> None:
        previous = self._model
        now = utc_now()
        next_version = previous["version"] + 1 if previous else 1
        predictions: dict[str, list[tuple[str, bool, float]]] = {key: [] for key in MODEL_KEYS}
        rule_records = []
        # All predictions use the same immutable pre-batch snapshot.
        if previous:
            for identifier, actual in new_records.items():
                probabilities = _probabilities(previous, identifier)
                if probabilities["rule_challenger_probability"] is not None:
                    rule_records.append({"id": identifier, "actual": bool(actual),
                                         "probability": probabilities["rule_challenger_probability"],
                                         "model_version": previous["version"], "created_at": now,
                                         "model_key": RULE_MODEL_KEY})
                for key in MODEL_KEYS:
                    if probabilities[key] is not None:
                        predictions[key].append((identifier, actual, probabilities[key]))
        batch_metrics = {
            key: _metrics([(actual, p) for _, actual, p in predictions[key]]) for key in MODEL_KEYS
        }
        # Append-only extension of the existing JSON envelope: no schema
        # migration, rewriting old predictions, or backfilling a new cohort.
        batch_metrics[RULE_MODEL_KEY] = _metrics([(r["actual"], r["probability"]) for r in rule_records])
        batch_metrics["_rule_shadow_records"] = rule_records
        # Fitting happens only after every pre-batch prediction has been fixed.
        if previous and previous.get("policy_id") != CURRENT_POLICY_ID and training_reason == "data_update":
            training_reason = "data_update_and_policy_upgrade"
        new_model = _fit_model(records, next_version, now,
                               "initial_fit" if previous is None else training_reason)
        self._db.execute("BEGIN IMMEDIATE")
        try:
            persisted_version = self._db.execute("SELECT MAX(version) FROM models").fetchone()[0]
            if persisted_version != (previous["version"] if previous else None):
                raise ValueError("Có tiến trình khác đang dùng cùng trạng thái; hãy chỉ chạy một bộ xử lý.")
            batch_id = None
            if previous and new_records:
                cursor = self._db.execute(
                    "INSERT INTO batches(created_at,new_count,version_before,version_after,metrics_json) VALUES(?,?,?,?,?)",
                    (now, len(new_records), previous["version"], next_version, json.dumps(batch_metrics)),
                )
                batch_id = cursor.lastrowid
            self._db.executemany(
                "INSERT INTO outcomes(id,actual,ingested_at,first_batch) VALUES(?,?,?,?)",
                [(identifier, int(actual), now, batch_id) for identifier, actual in new_records.items()],
            )
            # Associate a generated forecast with its first received result
            # once. Corrections later rescore against outcomes.actual without
            # replacing the forecast or this original received label.
            self._db.executemany(
                "UPDATE ui_forecasts SET initial_actual=?,outcome_ingested_at=? "
                "WHERE id=? AND initial_actual IS NULL AND outcome_ingested_at IS NULL",
                [(int(actual), now, identifier) for identifier, actual in new_records.items()],
            )
            self._db.executemany(
                "INSERT INTO outcome_membership(id,active) VALUES(?,1)",
                [(identifier,) for identifier in new_records],
            )
            for action, identifiers, active in (("removed", removed, 0), ("restored", restored, 1)):
                for identifier in sorted(identifiers):
                    self._db.execute("UPDATE outcome_membership SET active=? WHERE id=?", (active, identifier))
                    self._db.execute(
                        "INSERT INTO dataset_events(id,action,detected_at,source_sha256,version_before,version_after) VALUES(?,?,?,?,?,?)",
                        (identifier, action, now, raw_hash, previous["version"], next_version),
                    )
            for identifier, (old_actual, new_actual) in corrections.items():
                self._db.execute(
                    "INSERT INTO outcome_revisions(id,old_actual,new_actual,detected_at,source_sha256,version_before,version_after) VALUES(?,?,?,?,?,?,?)",
                    (identifier, int(old_actual), int(new_actual), now, raw_hash, previous["version"], next_version),
                )
                self._db.execute("UPDATE outcomes SET actual=? WHERE id=?", (int(new_actual), identifier))
            if previous:
                for key, rows in predictions.items():
                    self._db.executemany(
                        "INSERT INTO predictions(batch_id,model_key,id,actual,probability,model_version,created_at) VALUES(?,?,?,?,?,?,?)",
                        [(batch_id, key, identifier, int(actual), p, previous["version"], now)
                         for identifier, actual, p in rows],
                    )
            self._db.execute(
                "INSERT INTO models(version,created_at,snapshot_json) VALUES(?,?,?)",
                (next_version, now, json.dumps(new_model, ensure_ascii=False, allow_nan=False)),
            )
            self._db.execute("INSERT OR REPLACE INTO meta(key,value) VALUES('accepted_raw_sha256',?)", (raw_hash,))
            self._db.execute("COMMIT")
        except BaseException:
            self._db.execute("ROLLBACK")
            raise
        # Publication is after COMMIT, so readers never see a half-applied batch.
        self._model = new_model
        self._ledger = dict(records)
        self._known_outcomes.update(records)
        self._accepted_hash = raw_hash
        self._sync["last_updated_at"] = now
        self._sync["last_corrections"] = len(corrections)
        self._sync["last_removals"] = len(removed)
        self._sync["last_restorations"] = len(restored)

    def poll(self) -> None:
        with self._lock:
            self._ensure_open()
            self._sync["last_checked_at"] = utc_now()
            try:
                raw = self.source_path.read_bytes()
            except FileNotFoundError:
                self._sync.update(state="missing", message="Không tìm thấy file kết quả. Đang giữ mô hình đã lưu.",
                                  pending_tail=False, pending_results=0)
                self._candidate_hash = None
                return
            except OSError as exc:
                self._sync.update(state="error", message=f"Chưa đọc được file dữ liệu: {exc}")
                self._candidate_hash = None
                return
            raw_hash = hashlib.sha256(raw).hexdigest()
            now = time.monotonic()
            if raw_hash != self._candidate_hash:
                self._candidate_hash = raw_hash
                self._candidate_since = now
                self._sync.update(state="waiting", message="Đang chờ file ghi ổn định trước khi tiếp nhận…")
                return
            if now - self._candidate_since < self.stable_seconds:
                return
            try:
                records, pending, duplicates, pending_result_ids = self._parse_snapshot(raw)
                self._sync.update(pending_tail=pending, pending_results=len(pending_result_ids), duplicates=duplicates)
                # A previously learned outcome must not disappear or be changed
                # to FAIL while a user marks it as awaiting its final result.
                # Defer the complete snapshot so unrelated updates cannot leak
                # through alongside an unresolved known outcome.
                if pending_result_ids.intersection(self._known_outcomes):
                    self._sync.update(
                        state="waiting",
                        message=f"Đã học {len(self._ledger)} link; chờ hoàn tất kết quả của link đã biết đang ghi PENDING hoặc ?. Chưa tiếp nhận các thay đổi khác.",
                    )
                    return
                if self._ledger and not records:
                    self._sync.update(
                        state="waiting",
                        message="File đang rỗng hoặc chưa có dòng hoàn chỉnh; đang giữ dữ liệu đã học để tránh xóa nhầm toàn bộ.",
                    )
                    return
                needs_policy_upgrade = self._model is not None and self._model.get("policy_id") != CURRENT_POLICY_ID
                needs_registry_upgrade = self._model is not None and self._model.get("model_registry_revision") != MODEL_REGISTRY_REVISION
                if (needs_policy_upgrade or needs_registry_upgrade) and pending:
                    self._sync.update(state="waiting", message="Đang chờ file hoàn chỉnh trước khi nâng chính sách dự đoán.")
                    return
                removed = set(self._ledger) - set(records)
                restored = {identifier for identifier in records
                            if identifier in self._known_outcomes and identifier not in self._ledger}
                if pending and (removed or restored):
                    self._sync.update(
                        state="waiting",
                        message="Đang chờ dòng cuối hoàn tất và xuống dòng trước khi cập nhật các link bị xóa hoặc khôi phục.",
                    )
                    return
                corrections = {identifier: (self._known_outcomes[identifier], actual)
                               for identifier, actual in records.items()
                               if identifier in self._known_outcomes and self._known_outcomes[identifier] != actual}
                new_records = {identifier: actual for identifier, actual in records.items() if identifier not in self._known_outcomes}
                if new_records or corrections or removed or restored:
                    self._publish(records, new_records, raw_hash, corrections, removed, restored)
                elif needs_policy_upgrade:
                    # No validation batch is created for a policy-only refit.
                    self._publish(records, {}, raw_hash, {}, set(), set(), "policy_upgrade")
                elif needs_registry_upgrade:
                    self._publish(records, {}, raw_hash, {}, set(), set(), "rule_registry_upgrade")
                elif raw_hash != self._accepted_hash:
                    self._db.execute("BEGIN IMMEDIATE")
                    try:
                        self._db.execute("INSERT OR REPLACE INTO meta(key,value) VALUES('accepted_raw_sha256',?)", (raw_hash,))
                        self._db.execute("COMMIT")
                    except BaseException:
                        self._db.execute("ROLLBACK")
                        raise
                    self._accepted_hash = raw_hash
                n = len(self._ledger)
                if pending:
                    self._sync.update(state="waiting", message=f"Đã học {n} link; đang chờ dòng cuối hoàn tất và xuống dòng.")
                elif pending_result_ids:
                    self._sync.update(state="waiting", message=f"Đã học {n} link; chờ {len(pending_result_ids)} link chưa có kết quả.")
                elif not n:
                    self._sync.update(state="empty", message="Chưa có kết quả hoàn chỉnh để học. Thêm kết quả đã thử xong rồi lưu file.")
                else:
                    suffix = f" Bỏ qua {duplicates} dòng trùng cùng kết quả." if duplicates else ""
                    if self._sync["last_corrections"]:
                        suffix += f" Đã cập nhật nhãn cho {self._sync['last_corrections']} link theo file và lưu lịch sử thay đổi."
                    if self._sync["last_removals"]:
                        suffix += f" Đã loại {self._sync['last_removals']} link khỏi dữ liệu học; lịch sử vẫn được giữ."
                    if self._sync["last_restorations"]:
                        suffix += f" Đã khôi phục {self._sync['last_restorations']} link vào dữ liệu học."
                    self._sync.update(state="ready", message=f"Đã đồng bộ {n} link có kết quả.{suffix}")
            except (ValueError, OSError, sqlite3.Error) as exc:
                self._sync.update(state="error", message=f"{exc} Đang giữ phiên bản mô hình trước.")

    @staticmethod
    def _metadata(model: dict[str, Any] | None) -> dict[str, Any] | None:
        if model is None:
            return None
        result = {key: value for key, value in model.items() if key not in ("counts", "logistic", "rule_challenger")}
        if "policy_id" not in result:
            result.update(policy_id=LEGACY_POLICY_ID, feature_schema="legacy20-v1",
                          active_model="adaptive_v4", primary_model_key="adaptive_v4")
        return result

    def _evaluation(self) -> dict[str, Any]:
        metrics = {}
        current_metrics = {}
        for key in MODEL_KEYS:
            rows = self._db.execute("SELECT actual,probability FROM predictions WHERE model_key=?", (key,))
            metrics[key] = _metrics([(bool(row[0]), row[1]) for row in rows])
            rows = self._db.execute(
                "SELECT o.actual,p.probability FROM predictions p JOIN outcomes o ON o.id=p.id WHERE p.model_key=?",
                (key,),
            )
            current_metrics[key] = _metrics([(bool(row[0]), row[1]) for row in rows])
        # Keep the challenger trace in new batch JSON only. Existing SQL
        # prediction rows and their public model keys remain byte-for-byte stable.
        rule_records = []
        for row in self._db.execute("SELECT metrics_json FROM batches ORDER BY id"):
            rule_records.extend(json.loads(row[0]).get("_rule_shadow_records", []))
        metrics[RULE_MODEL_KEY] = _metrics([(bool(r["actual"]), r["probability"]) for r in rule_records])
        rule_current = []
        for r in rule_records:
            actual = self._db.execute("SELECT actual FROM outcomes WHERE id=?", (r["id"],)).fetchone()
            if actual is not None:
                rule_current.append((bool(actual[0]), r["probability"]))
        current_metrics[RULE_MODEL_KEY] = _metrics(rule_current)
        batches = self._db.execute("SELECT COUNT(*),COALESCE(SUM(new_count),0) FROM batches").fetchone()
        recent = []
        for row in self._db.execute("SELECT * FROM batches ORDER BY id DESC LIMIT 12"):
            effective = {}
            for key in MODEL_KEYS:
                predicted = self._db.execute(
                    "SELECT o.actual,p.probability FROM predictions p JOIN outcomes o ON o.id=p.id WHERE p.batch_id=? AND p.model_key=?",
                    (row["id"], key),
                )
                effective[key] = _metrics([(bool(item[0]), item[1]) for item in predicted])
            recent.append({key: row[key] for key in ("id", "created_at", "new_count", "version_before", "version_after")}
                          | {"metrics": json.loads(row["metrics_json"]), "current_label_metrics": effective})
        revisions = self._db.execute("SELECT COUNT(*),COUNT(DISTINCT id) FROM outcome_revisions").fetchone()
        revised_evaluations = self._db.execute(
            "SELECT COUNT(DISTINCT p.id) FROM predictions p JOIN outcomes o ON o.id=p.id WHERE p.actual != o.actual"
        ).fetchone()[0]
        recent_revisions = []
        for row in self._db.execute("SELECT * FROM outcome_revisions ORDER BY revision_id DESC LIMIT 12"):
            recent_revisions.append({
                "revision_id": row["revision_id"], "masked_id": "…" + row["id"][-8:],
                "old_actual": bool(row["old_actual"]), "new_actual": bool(row["new_actual"]),
                **{key: row[key] for key in ("detected_at", "source_sha256", "version_before", "version_after")},
            })
        excluded_training_count = self._db.execute("SELECT COUNT(*) FROM outcome_membership WHERE active=0").fetchone()[0]
        excluded_evaluation_count = self._db.execute(
            "SELECT COUNT(DISTINCT p.id) FROM predictions p JOIN outcome_membership m ON m.id=p.id WHERE m.active=0"
        ).fetchone()[0]
        dataset_counts = self._db.execute(
            "SELECT COUNT(*),COALESCE(SUM(action='removed'),0),COALESCE(SUM(action='restored'),0) FROM dataset_events"
        ).fetchone()
        recent_dataset_events = []
        for row in self._db.execute("SELECT * FROM dataset_events ORDER BY event_id DESC LIMIT 12"):
            recent_dataset_events.append({
                "event_id": row["event_id"], "masked_id": "…" + row["id"][-8:],
                **{key: row[key] for key in ("action", "detected_at", "source_sha256", "version_before", "version_after")},
            })
        return {"count": batches[1], "batches": batches[0], "models": metrics,
                "current_label_models": current_metrics, "recent_batches": recent,
                "label_revision_count": revisions[0], "corrected_ids_count": revisions[1],
                "revised_evaluation_count": revised_evaluations, "recent_revisions": recent_revisions,
                "excluded_training_count": excluded_training_count,
                "excluded_evaluation_count": excluded_evaluation_count,
                "dataset_event_count": dataset_counts[0], "removed_event_count": dataset_counts[1],
                "restored_event_count": dataset_counts[2], "recent_dataset_events": recent_dataset_events,
                "original_metrics_label": "Đánh giá theo nhãn lúc tiếp nhận",
                "current_metrics_label": "Chấm lại dự đoán đã lưu theo nhãn hiện tại",
                "ui_forecasts": self._forecast_evaluation()}

    def _forecast_evaluation(self) -> dict[str, Any]:
        rows = self._db.execute(
            "SELECT f.*,o.actual AS current_actual FROM ui_forecasts f "
            "LEFT JOIN outcomes o ON o.id=f.id ORDER BY f.forecasted_at,f.id"
        ).fetchall()
        matched = [row for row in rows if row["current_actual"] is not None]
        original = [row for row in rows if row["initial_actual"] is not None]
        current_points = [(bool(row["current_actual"]), row["probability"]) for row in matched]
        original_points = [(bool(row["initial_actual"]), row["probability"]) for row in original]
        groups: dict[tuple[str, str, str], list[tuple[bool, float]]] = {}
        for row in matched:
            key = (row["policy_id"], row["displayed_model"], row["resolved_family"])
            groups.setdefault(key, []).append((bool(row["current_actual"]), row["probability"]))
        # Preserve the cutoff and view actually requested. Requeries, late
        # labels and membership edits must never create a second observation.
        threshold_results = {}
        for row in rows:
            cutoff = row["selection_threshold"]
            if row["probability"] <= cutoff:
                continue
            key = (row["policy_id"], row["displayed_model"], row["resolved_family"], cutoff)
            if key not in threshold_results:
                threshold_results[key] = {
                    "policy_id": key[0], "view": key[1], "family": key[2],
                    "cutoff": cutoff, "completed": 0, "success": 0, "pending": 0,
                }
            group = threshold_results[key]
            if row["current_actual"] is None:
                group["pending"] += 1
            else:
                group["completed"] += 1
                group["success"] += row["current_actual"]
        recent = [{
            "masked_id": "…" + row["id"][-8:], "forecasted_at": row["forecasted_at"],
            "model_version": row["model_version"], "policy_id": row["policy_id"],
            "displayed_model": row["displayed_model"], "resolved_family": row["resolved_family"],
            "threshold": row["selection_threshold"], "probability": row["probability"],
            "actual": bool(row["current_actual"]) if row["current_actual"] is not None else None,
        } for row in reversed(rows[-10:])]
        rule_points = []
        rule_pending = 0
        for row in rows:
            p = json.loads(row["probabilities_json"]).get(RULE_MODEL_KEY)
            if p is None:
                continue
            if row["current_actual"] is None:
                rule_pending += 1
            else:
                rule_points.append((bool(row["current_actual"]), p))
        return {
            "created_count": len(rows), "matched_count": len(matched),
            "threshold_results": list(threshold_results.values()),
            "pending_count": len(rows) - len(matched),
            "latest_labels": _metrics(current_points), "original_labels": _metrics(original_points),
            "selected_at_request_latest": _metrics([
                (bool(row["current_actual"]), row["probability"]) for row in matched
                if row["probability"] > row["selection_threshold"]
            ]),
            "selected_at_request_original": _metrics([
                (bool(row["initial_actual"]), row["probability"]) for row in original
                if row["probability"] > row["selection_threshold"]
            ]),
            "policy_cohorts": [{"policy_id": policy, "displayed_model": view,
                                 "resolved_family": family, "n": len(points), "metrics": _metrics(points)}
                                for (policy, view, family), points in sorted(groups.items())],
            "recent": recent,
            "rule_challenger": {"model_key": RULE_MODEL_KEY, "pending": rule_pending,
                                "metrics": _metrics(rule_points)},
            "source_basis": "Dự đoán tạo khi gửi yêu cầu, trước khi kết quả hoàn tất xuất hiện trong file; không xác nhận thời điểm thanh toán.",
        }

    def dataset_snapshot(self) -> dict[str, Any]:
        """Read the active learning set for the local evidence-aware interface."""
        with self._lock:
            self._ensure_open()
            version = self._model["version"] if self._model else 0
            digest = self._model["data_sha256"] if self._model else _digest_records({})
            current_final_ids: set[str] = set()
            verified = False
            source_hash = None
            try:
                current, _, source_hash, _ = self._verified_forecast_source()
                current_final_ids = set(current)
                verified = True
            except (OSError, ValueError):
                # A cached learned snapshot may still be displayed, but it
                # cannot qualify a newly created forecast for validation.
                pass
            return {
                "api_version": 1,
                "source_path": str(self.source_path),
                "sync": dict(self._sync),
                "model": self._metadata(self._model),
                "revision": f"{version}:{digest}",
                "records": [{"id": identifier, "actual": actual} for identifier, actual in self._ledger.items()],
                "known_ids": sorted(set(self._known_outcomes) | current_final_ids),
                "source_verified": verified,
                "source_sha256": source_hash,
            }

    def status(self) -> dict[str, Any]:
        with self._lock:
            self._ensure_open()
            groups = []
            if self._model:
                for c, counts in self._model["counts"].items():
                    n = counts["success"] + counts["fail"]
                    low, high = beta.ppf([0.025, 0.975], counts["success"] + 1, counts["fail"] + 1) if n else (None, None)
                    groups.append({"character": c, "n": n, **counts,
                                   "probability": (counts["success"] + 1) / (n + 2) if n else None,
                                   "lower": float(low) if low is not None else None,
                                   "upper": float(high) if high is not None else None})
            learned = self._model["logistic"] if self._model else {"available": False}
            available = learned["available"]
            weights = {
                "available": available, "intercept": learned.get("intercept"), "C": learned.get("C", 0.1),
                "feature_schema": learned.get("feature_schema", "legacy20-v1"),
                "features": [{"name": name, "label": label, "coefficient": coefficient}
                             for (name, label), coefficient in zip(LEGACY20_FEATURES, learned.get("coefficients") or [])],
                "message": "Hệ số tự học có regularization; chính sách chính dùng mô hình trọng số khi đủ hai loại kết quả."
                if available else "Chưa đủ hai loại kết quả SUCCESS và FAIL để học trọng số.",
            }
            rule_model = self._model.get("rule_challenger") if self._model else None
            challenger = {
                "available": bool(rule_model and rule_model.get("available")),
                "model_key": RULE_MODEL_KEY, "schema": RULE_SCHEMA, "bank_size": RULE_COUNT,
                "primary_unchanged": True, "is_shadow": True,
                "C": rule_model.get("C") if rule_model else RULE_MODEL_C,
                "k": rule_model.get("k") if rule_model else RULE_MODEL_K,
                "screening": rule_model.get("screening", {}) if rule_model else {},
                "intercept": rule_model.get("intercept") if rule_model else None,
                "rules": [{"name": r["name"], "label": r["label"], "coefficient": coef}
                          for r, coef in zip(rule_model.get("rules", []), rule_model.get("coefficients", []), strict=True)] if rule_model else [],
            }
            return {"api_version": 1, "schema_version": 4, "source_path": str(self.source_path), "sync": dict(self._sync),
                    "model": self._metadata(self._model), "evaluation": self._evaluation(),
                    "groups": groups, "weights": weights, "rule_challenger": challenger}

    def predict(self, text: str) -> dict[str, Any]:
        if not isinstance(text, str):
            raise ValueError("Dữ liệu dự đoán cần là văn bản.")
        if len(text.encode("utf-8")) > MAX_PREDICT_BYTES:
            raise ValueError("Tối đa 256 KB cho mỗi lần dự đoán.")
        lines = [line.strip() for line in text.splitlines() if line.strip()]
        if len(lines) > MAX_PREDICT_ROWS:
            raise ValueError("Tối đa 1.000 link cho mỗi lần dự đoán.")
        with self._lock:
            self._ensure_open()
            rows = []
            summary = {"total": len(lines), "valid": 0, "invalid": 0, "known": 0}
            predicted_at = utc_now()
            for index, line in enumerate(lines, start=1):
                entry: dict[str, Any] = {"index": index, "input": line}
                try:
                    identifier, _ = parse_line(line)
                except ValueError as exc:
                    rows.append({**entry, "valid": False, "error": str(exc)})
                    summary["invalid"] += 1
                    continue
                summary["valid"] += 1
                known_outcome = self._ledger.get(identifier)
                if identifier in self._ledger:
                    summary["known"] += 1
                entry.update(valid=True, id=identifier, sixth=identifier[5],
                             known_outcome=known_outcome, predicted_at=predicted_at,
                             excluded_history=identifier in self._known_outcomes and identifier not in self._ledger,
                             primary_policy_id=self._model.get("policy_id", LEGACY_POLICY_ID) if self._model else None,
                             model_version=self._model["version"] if self._model else None)
                if self._model is None:
                    entry.update(probability=None, lower=None, upper=None,
                                 baseline_probability=None, logistic_probability=None,
                                 primary_probability=None, primary_lower=None, primary_upper=None,
                                 primary_active_model=None,
                                 rule_challenger_probability=None,
                                 support=0, success=0, fail=0, source="global",
                                 error="Chưa có mô hình. Cần kết quả hoàn chỉnh trong file để bắt đầu học.")
                else:
                    probabilities = _probabilities(self._model, identifier)
                    if probabilities["support"]:
                        successes, failures = probabilities["success"], probabilities["fail"]
                    else:
                        successes, failures = self._model["success_count"], self._model["fail_count"]
                    low, high = beta.ppf([0.025, 0.975], successes + 1, failures + 1)
                    entry.update(
                        probability=probabilities["adaptive_v4"], lower=float(low), upper=float(high),
                        baseline_probability=probabilities["baseline"], logistic_probability=probabilities["logistic"],
                        support=probabilities["support"], success=probabilities["success"],
                        fail=probabilities["fail"], source=probabilities["source"],
                    )
                    active = probabilities["primary_active_model"]
                    if active == "logistic":
                        primary_low, primary_high = None, None
                    elif active == "adaptive_v4":
                        primary_low, primary_high = float(low), float(high)
                    else:
                        primary_low, primary_high = beta.ppf(
                            [0.025, 0.975], self._model["success_count"] + 1, self._model["fail_count"] + 1)
                        primary_low, primary_high = float(primary_low), float(primary_high)
                    entry.update(primary_probability=probabilities["primary_probability"],
                                 primary_lower=primary_low, primary_upper=primary_high,
                                 primary_active_model=active)
                    entry["rule_challenger_probability"] = probabilities["rule_challenger_probability"]
                    if self._model.get("rule_challenger"):
                        entry["rule_challenger_explanation"] = explain_rules(self._model["rule_challenger"], identifier)
                    learned = self._model["logistic"]
                    if learned["available"]:
                        flags = _legacy20_feature_vector(identifier)
                        indexes = [HEX.index(identifier[5]), 16, 17, 18, 19]
                        entry["logistic_explanation"] = {
                            "intercept": learned["intercept"],
                            "terms": [{
                                "label": LEGACY20_FEATURES[i][1], "matched": bool(flags[i]),
                                "contribution": flags[i] * learned["coefficients"][i],
                            } for i in indexes],
                        }
                rows.append(entry)
            return {"model": self._metadata(self._model), "sync": dict(self._sync), "rows": rows, "summary": summary}

    def _verified_forecast_source(self) -> tuple[dict[str, bool], set[str], str, str]:
        """Check current source truth independently of watcher ingestion lag."""
        raw = self.source_path.read_bytes()
        records, tail, _, pending_ids = self._parse_snapshot(raw)
        if tail:
            raise ValueError("File đang có dòng chưa hoàn chỉnh.")
        if pending_ids.intersection(self._known_outcomes):
            raise ValueError("File có ID đã biết đang chờ hoàn tất nhãn.")
        if self._ledger and not records:
            raise ValueError("File đang rỗng hoặc chưa có đủ dữ liệu đã học.")
        if self.source_path.read_bytes() != raw:
            raise ValueError("File đang thay đổi trong lúc kiểm tra.")
        return records, pending_ids, hashlib.sha256(raw).hexdigest(), utc_now()

    def predict_for_ui(self, text: str, displayed_model: str = "primary",
                       selection_threshold: float = 0.6) -> dict[str, Any]:
        """Generate a response and retain the first eligible forecast per ID.

        Logging never learns outcomes. The source check only establishes that
        no finalized label is currently in the file; it cannot establish when
        a person actually tried payment or which later UI view they chose.
        """
        if displayed_model not in ("primary", "adaptive_v4", "logistic"):
            raise ValueError("Mô hình đang xem không hợp lệ.")
        if (isinstance(selection_threshold, bool) or not isinstance(selection_threshold, (int, float))
                or not math.isfinite(selection_threshold) or not 0 <= selection_threshold <= 1):
            raise ValueError("Ngưỡng lựa chọn cần là số từ 0 đến 1.")
        with self._lock:
            self._ensure_open()
            result = self.predict(text)
            log = {"state": "unchanged", "recorded_count": 0, "already_recorded_count": 0,
                   "excluded_count": 0, "unverified_count": 0, "message": "Chưa có dự đoán mới đủ điều kiện để ghi nhật ký."}
            result["forecast_log"] = log
            existing = {row[0] for row in self._db.execute("SELECT id FROM ui_forecasts")}
            candidates = []
            seen = set()
            for row in result["rows"]:
                if not row["valid"] or row["id"] in seen:
                    continue
                identifier = row["id"]
                seen.add(identifier)
                if identifier in existing:
                    log["already_recorded_count"] += 1
                    continue
                probability = row[{"primary": "primary_probability", "adaptive_v4": "probability",
                                   "logistic": "logistic_probability"}[displayed_model]]
                if identifier in self._known_outcomes or probability is None:
                    log["excluded_count"] += 1
                    continue
                candidates.append((row, probability))
            if not candidates:
                return result
            try:
                records, pending_ids, source_hash, checked_at = self._verified_forecast_source()
            except (OSError, ValueError) as exc:
                log.update(state="unverified", unverified_count=len(candidates),
                           message=f"Vẫn tính được dự đoán nhưng chưa ghi vào nhóm kiểm chứng giao diện: {exc}")
                return result
            inserts = []
            for row, probability in candidates:
                identifier = row["id"]
                if identifier in records:
                    log["excluded_count"] += 1
                    continue
                resolved = row["primary_active_model"] if displayed_model == "primary" else displayed_model
                probabilities = {
                    "baseline": row["baseline_probability"], "adaptive_v4": row["probability"],
                    "logistic": row["logistic_probability"],
                    "primary_probability": row["primary_probability"],
                    PRIMARY_MODEL_KEY: row["primary_probability"] if row["primary_policy_id"] == CURRENT_POLICY_ID else None,
                }
                if row.get("rule_challenger_probability") is not None:
                    probabilities[RULE_MODEL_KEY] = row["rule_challenger_probability"]
                inserts.append((identifier, row["predicted_at"], row["model_version"], row["primary_policy_id"],
                                displayed_model, resolved, float(selection_threshold), probability,
                                json.dumps(probabilities, allow_nan=False), source_hash,
                                "pending" if identifier in pending_ids else "absent", checked_at))
            if not inserts:
                return result
            try:
                self._db.execute("BEGIN IMMEDIATE")
                count = 0
                for values in inserts:
                    cursor = self._db.execute(
                        "INSERT OR IGNORE INTO ui_forecasts(id,forecasted_at,model_version,policy_id,displayed_model,"
                        "resolved_family,selection_threshold,probability,probabilities_json,source_sha256,source_presence,"
                        "source_checked_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)", values,
                    )
                    count += cursor.rowcount
                self._db.execute("COMMIT")
            except (OSError, sqlite3.Error) as exc:
                if self._db.in_transaction:
                    self._db.execute("ROLLBACK")
                log.update(state="error", message=f"Dự đoán vẫn hiển thị nhưng không ghi được nhật ký: {exc}")
                return result
            log.update(state="recorded", recorded_count=count,
                       message=f"Đã lưu {count} dự đoán đầu tiên trước khi có nhãn hoàn tất trong file. Đây không xác nhận thời điểm thanh toán hoặc việc bạn đã chọn thử link.")
            log["already_recorded_count"] += len(inserts) - count
            return result

    def close(self) -> None:
        with self._lock:
            if not self._closed:
                self._db.close()
                self._closed = True
