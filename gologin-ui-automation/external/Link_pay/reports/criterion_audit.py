"""Reconstruct pre-outcome training snapshots and audit fixed feature ablations."""
from __future__ import annotations

from collections import defaultdict
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import sqlite3
import sys

import numpy as np
from sklearn.linear_model import LogisticRegression

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from pay_learning import _digest_records, feature_vector, parse_line


def metrics(actual, probabilities):
    y = np.asarray(actual, dtype=float)
    p = np.asarray(probabilities, dtype=float)
    if not len(y):
        return {"n": 0, "success": 0, "brier": None, "log_loss": None, "over_60": {"n": 0, "success": 0}}
    clipped = np.clip(p, 1e-15, 1 - 1e-15)
    selected = p > .6
    return {"n": len(y), "success": int(y.sum()), "mean_probability": float(p.mean()),
            "success_rate": float(y.mean()), "brier": float(np.mean((y-p)**2)),
            "log_loss": float(-np.mean(y*np.log(clipped)+(1-y)*np.log1p(-clipped))),
            "over_60": {"n": int(selected.sum()), "success": int(y[selected].sum()),
                        "precision": float(y[selected].mean()) if selected.any() else None}}


def main():
    raw = (ROOT / "link_result.txt").read_bytes()
    source = {}
    for line in raw.decode("utf-8-sig").splitlines():
        if line.strip():
            identifier, label = parse_line(line)
            if identifier in source and source[identifier] != label:
                raise ValueError("Source has conflicting labels")
            source[identifier] = label
    database = (ROOT / ".link_pay/state.sqlite3").resolve().as_uri() + "?mode=ro"
    with sqlite3.connect(database, uri=True) as db:
        db.row_factory = sqlite3.Row
        db.execute("BEGIN")
        outcomes = [dict(row) for row in db.execute("SELECT * FROM outcomes ORDER BY rowid")]
        revisions = [dict(row) for row in db.execute("SELECT * FROM outcome_revisions ORDER BY revision_id")]
        events = [dict(row) for row in db.execute("SELECT * FROM dataset_events ORDER BY event_id")]
        models = {row["version"]: json.loads(row["snapshot_json"]) for row in db.execute("SELECT * FROM models")}
        predictions = [dict(row) for row in db.execute("SELECT * FROM predictions ORDER BY batch_id,id,model_key")]
        forecasts = [dict(row) for row in db.execute("SELECT * FROM ui_forecasts ORDER BY forecasted_at,id")]
        db.rollback()
    truth = {row["id"]: bool(row["actual"]) for row in outcomes}
    revision_groups = defaultdict(list)
    event_groups = defaultdict(list)
    for row in revisions:
        revision_groups[row["id"]].append(row)
    for row in events:
        event_groups[row["id"]].append(row)

    def reconstruct(version):
        model = models[version]
        cutoff = model["created_at"]
        records = {}
        for row in outcomes:
            if row["ingested_at"] > cutoff:
                continue
            identifier = row["id"]
            history = revision_groups[identifier]
            actual = bool(history[0]["old_actual"]) if history else bool(row["actual"])
            for revision in history:
                if revision["version_after"] <= version:
                    actual = bool(revision["new_actual"])
            active = True
            for event in event_groups[identifier]:
                if event["version_after"] <= version:
                    active = event["action"] == "restored"
            if active:
                records[identifier] = actual
        assert len(records) == model["trained_count"], (version, "count")
        assert _digest_records(records) == model["data_sha256"], (version, "hash")
        return records

    training = {version: reconstruct(version) for version in models}
    feature_groups = {
        "all20": list(range(20)), "sixth_only": list(range(16)),
        "aux_only": list(range(16, 20)),
        **{f"without_aux_{index+1}": [j for j in range(20) if j != 16+index] for index in range(4)},
    }
    fitted = {}

    def predict(version, identifier, group):
        records = training[version]
        assert identifier not in records, "Held-out identifier leaked into model training"
        y = np.asarray(list(records.values()), dtype=int)
        baseline = float((y.sum()+1)/(len(y)+2))
        if group == "baseline" or len(set(y)) < 2:
            return baseline
        key = (version, group)
        if key not in fitted:
            columns = feature_groups[group]
            x = np.asarray([feature_vector(i) for i in records], dtype=float)[:, columns]
            estimator = LogisticRegression(C=models[version]["logistic"].get("C", .1),
                                           solver="lbfgs", max_iter=2000, tol=1e-8, random_state=0)
            estimator.fit(x, y)
            fitted[key] = estimator
        columns = feature_groups[group]
        x = np.asarray([feature_vector(identifier)], dtype=float)[:, columns]
        estimator = fitted[key]
        return float(estimator.predict_proba(x)[0, list(estimator.classes_).index(1)])

    def analyze(rows, kind):
        complete = [r for r in rows if r["id"] in truth]
        actual = [truth[r["id"]] for r in complete]
        result = {}
        for group in ["baseline", *feature_groups]:
            values = [predict(r["model_version"], r["id"], group) for r in complete]
            result[group] = metrics(actual, values)
        original = []
        for row in complete:
            if kind == "ui":
                saved = json.loads(row["probabilities_json"])
                original.append(saved["logistic"] if saved["logistic"] is not None else saved["baseline"])
            else:
                original.append(row["probability"])
        result["stored_lr_probability"] = metrics(actual, original)
        refitted = [predict(r["model_version"], r["id"], "all20") for r in complete]
        assert np.allclose(refitted, original, atol=1e-10), "Reconstruction failed frozen-probability check"
        result["frozen_reproduction_max_abs_error"] = max((abs(a-b) for a,b in zip(refitted,original)), default=0)
        result["frozen_target_selection"] = metrics(actual, [r["probability"] for r in complete])
        result["unmatched_count"] = len(rows) - len(complete)
        result["models_used"] = sorted(set(r["model_version"] for r in complete))
        differences = {}
        if len(complete) >= 2:
            y = np.asarray(actual, dtype=float)
            reference = np.asarray(refitted)
            samples = np.random.default_rng(20261125).integers(0, len(y), size=(20000, len(y)))
            for group in ["baseline", "without_aux_1", "without_aux_2", "without_aux_3", "without_aux_4"]:
                candidate = np.asarray([predict(r["model_version"], r["id"], group) for r in complete])
                delta = (y-candidate)**2 - (y-reference)**2
                low, high = np.quantile(delta[samples].mean(axis=1), [.025, .975])
                differences[group] = {"mean_brier_difference_from_all20": float(delta.mean()),
                                      "descriptive_paired_95_interval": [float(low), float(high)]}
        result["paired_differences"] = differences
        return result

    primary = [row for row in predictions if row["model_key"] == "primary_lr20_v2"]
    legacy = [row for row in predictions if row["model_key"] == "logistic"]
    cohorts = {"ui_request_forecasts": analyze(forecasts, "ui"),
               "primary_ingestion_forecasts": analyze(primary, "ingestion"),
               "all_ingestion_lr_forecasts": analyze(legacy, "ingestion")}
    report = {
        "generated_at_utc": datetime.now(timezone.utc).isoformat(),
        "source_sha256": hashlib.sha256(raw).hexdigest(),
        "source_complete": sum(y is not None for y in source.values()),
        "source_pending": sum(y is None for y in source.values()),
        "database_version": max(models), "historical_training_snapshots_verified": len(training),
        "source_unchanged": raw == (ROOT / "link_result.txt").read_bytes(),
        "cohorts": cohorts,
        "latest_feature_coefficients": [{"name": name, "coefficient": coefficient}
                                        for name, coefficient in zip(models[max(models)]["logistic"]["feature_names"],
                                                                     models[max(models)]["logistic"]["coefficients"])],
        "feature_definitions": {"sixth": "16 indicator variables for sixth hex character",
                                "aux_1": "first character is a digit",
                                "aux_2": "first eight characters contain six or seven digits",
                                "aux_3": "last character is one of 9,c,e,f",
                                "aux_4": "longest digit run contains five to seven characters"},
        "method": "Reconstruct each actual saved model's active training rows and labels available at that version using ingestion times, label revisions and membership events. Assert original model training count and data hash. Fit each fixed ablation only on that preceding training snapshot. Keep test IDs disjoint and score against latest historical labels, including excluded IDs.",
        "limitations": [
            "Ablations were selected and examined after outcomes. Lower loss here does not establish future superiority.",
            "UI forecasts establish absence of finalized labels in the source file at query time, not actual payment timing or selection action.",
            "Current-label rescoring retains immutable probabilities but cannot remove effects of temporary labels used by historical models.",
            "High-score-selected trials and very small cohorts limit inference and threshold claims.",
            "Paired bootstrap intervals are descriptive and assume independent exchangeable observations, despite correlated training snapshots and user-selected trials.",
            "Only reports are written. Source, database and production model are read-only.",
        ],
    }
    output = Path(__file__).with_suffix(".json")
    output.write_text(json.dumps(report, ensure_ascii=False, indent=2, allow_nan=False), encoding="utf-8")
    print(json.dumps({"source_complete": report["source_complete"], "database_version": max(models),
                      "verified_snapshots": len(training), "cohorts": cohorts}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
