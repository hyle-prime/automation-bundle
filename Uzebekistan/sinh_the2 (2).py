#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
QA SANDBOX FIXTURE-SPEC GENERATOR — v2.0
========================================
This program compiles a *fixture manifest* for a checkout-integration QA
harness. It is deliberately NOT a payment-card generator.

It never emits, derives, stores, or combines:
  * a primary account number (PAN) / card number,
  * a CVV / CVC / CVN,
  * a magnetic-stripe track, PIN, or cardholder name/address,
  * any value that could be used as a payment credential.

Instead it emits reproducible fixture *slots* with the distribution properties
identified in the corpus audit (Tier 1–5). A small, separately audited vault
adapter binds `sandbox_instrument_ref` values to pre-approved sandbox test
instruments. The generator prints and records a hard failure if a forbidden
credential-shaped column is ever added to the output contract.

What this fixes in the legacy script
------------------------------------
1.  Replaces arbitrary real-looking BIN strings with opaque sandbox profiles.
2.  Replaces one-shot weighted loops with stratified profile quotas and a
    guaranteed `(expiry_year, expiry_month)` coverage grid.
3.  Uses a declared audit date and a deterministic seed, so a corpus can be
    reproduced exactly from `seed + config + rows`.
4.  Interleaves profiles and expiry years, capping homogeneous runs at 3
    (removes the three contiguous batch-phase regimes in the old corpus).
5.  Enforces unique fixture keys and unique vault instrument references,
    while optionally emitting explicit same-instrument/different-expiry
    renewal pairs for lifecycle tests.
6.  Adds negative-control proportions (Luhn-fail, expired, unsupported)
    instead of a success-only corpus.
7.  Re-balances Position-9 bands (the legacy corpus over-sampled d9='0' at
    30.82%), expands the horizon beyond 2027–2028, and records effect checks.
8.  Writes JSONL + CSV manifests plus a machine-readable quality report and
    refuses to write card-like columns.

Usage
-----
    python qa_fixture_spec_generator.py --config balanced --seed 20260301 \
        --out out/qa-fixtures

Outputs
-------
    out/qa-fixtures/manifest.jsonl
    out/qa-fixtures/manifest.csv
    out/qa-fixtures/quality_report.json

Expected fixture pass-rate labels are generator specifications, not claims
about real card-network behaviour.
"""

from __future__ import annotations

import argparse
import csv
import json
import math
import random
import sys
from collections import Counter, defaultdict
from dataclasses import asdict, dataclass
from datetime import date, datetime, timezone
from pathlib import Path
from typing import Iterable, Sequence

SCHEMA_VERSION = "qa-fixture-spec/v2"
DEFAULT_AUDIT_DATE = date(2026, 3, 1)
DEFAULT_SEED = 20260301
MAX_RUN_LENGTH = 3

# Output must never contain these field names. Validation is intentionally
# conservative and fails closed rather than silently descending into a
# credential-shaped output format.
FORBIDDEN_FIELDS = {
    "pan",
    "primary_account_number",
    "account_number",
    "card_number",
    "cardnumber",
    "cvv",
    "cvc",
    "cvn",
    "cvv2",
    "csc",
    "track1",
    "track2",
    "track_data",
    "magstripe",
    "pin",
    "pin_block",
    "expiry_with_cvv",
    "card_credentials",
}

# Opaque profile labels only. No issuer identification numbers, no PAN
# prefixes, no publicly known live ranges. The QA harness maps a profile label
# to a sandbox instrument that has already been approved by its test-data owner.
PROFILES = {
    "primary": "primary sandbox profile",
    "secondary": "secondary sandbox profile",
    "sibling_a": "sibling sandbox profile A",
    "sibling_b": "sibling sandbox profile B",
    "edge": "edge sandbox profile",
    "public_sandbox": "public sandbox-provider profile",
}

POS9_BANDS = ("0x", "3x", "7x", "8x", "other")
CONTROL_KINDS = ("positive", "luhn_fail", "expired", "unsupported")

CONFIGS: dict[str, dict] = {
    "conservative": {
        "description": (
            "High-compatibility replica of the observed success-heavy corpus, "
            "with deduplication, coverage backfill and bounded row-order runs."
        ),
        "rows": 600,
        "years": (2027, 2028),
        "horizon": (10, 33),
        "profile_weights": {
            "primary": 0.84,
            "secondary": 0.13,
            "sibling_a": 0.01,
            "sibling_b": 0.01,
            "edge": 0.01,
        },
        "pos9_weights": {
            "0x": 0.14,  # lower than the legacy 30.8% spike; documented target
            "3x": 0.05,
            "7x": 0.13,
            "8x": 0.05,
            "other": 0.63,
        },
        "control_weights": {
            "positive": 0.995,
            "luhn_fail": 0.0025,
            "expired": 0.0025,
            "unsupported": 0.0,
        },
        "renewal_pair_rate": 0.0,
        "expected_fixture_pass_rate": "99.5%",
        # 84% primary share leaves only 96 separator rows, so a cap of 3 is
        # mathematically impossible. Six is the tightest feasible cap and is
        # still dramatically better than the legacy 100+ row monoculture.
        "max_profile_run": 6,
        "max_year_run": 3,
    },
    "balanced": {
        "description": (
            "Recommended default: stratified sandbox profiles, full expiry grid, "
            "balanced Position-9 bands, 4% negative controls and lifecycle pairs."
        ),
        "rows": 840,
        "years": (2026, 2027, 2028, 2029),
        "horizon": (3, 36),
        "profile_weights": {
            "primary": 0.50,
            "secondary": 0.30,
            "sibling_a": 0.07,
            "sibling_b": 0.07,
            "edge": 0.06,
        },
        "pos9_weights": {
            "0x": 0.10,
            "3x": 0.18,
            "7x": 0.18,
            "8x": 0.18,
            "other": 0.36,
        },
        "control_weights": {
            "positive": 0.96,
            "luhn_fail": 0.015,
            "expired": 0.01,
            "unsupported": 0.015,
        },
        "renewal_pair_rate": 0.02,
        "expected_fixture_pass_rate": "96.0%",
        "max_profile_run": 3,
        "max_year_run": 3,
    },
    "aggressive": {
        "description": (
            "Boundary and negative-control stress suite: wider horizons, public "
            "sandbox profile, more expired/invalid controls and 5% renewal pairs."
        ),
        "rows": 960,
        "years": (2025, 2026, 2027, 2028, 2029, 2030, 2031),
        "horizon": (-6, 60),
        "profile_weights": {
            "primary": 0.20,
            "secondary": 0.20,
            "sibling_a": 0.12,
            "sibling_b": 0.12,
            "edge": 0.16,
            "public_sandbox": 0.20,
        },
        "pos9_weights": {
            "0x": 0.10,
            "3x": 0.20,
            "7x": 0.20,
            "8x": 0.20,
            "other": 0.30,
        },
        "control_weights": {
            "positive": 0.78,
            "luhn_fail": 0.08,
            "expired": 0.07,
            "unsupported": 0.07,
        },
        "renewal_pair_rate": 0.05,
        "expected_fixture_pass_rate": "78.0%",
        "max_profile_run": 3,
        "max_year_run": 3,
    },
}


@dataclass(frozen=True)
class FixtureSlot:
    """A distribution slot. It intentionally contains no payment credentials."""

    fixture_id: str
    config: str
    profile_id: str
    sandbox_instrument_ref: str
    instrument_group: str
    scenario_class: str
    expiry_month: int
    expiry_year: int
    expiry: str
    horizon_months: int
    pos9_band: str
    cardholder_ref: str
    checksum_plan: str
    schema_version: str
    generated_at: str


def largest_remainder_allocate(total: int, weights: dict[str, float]) -> dict[str, int]:
    """Allocate an integer total proportionally, with deterministic remainders."""
    if total < 0:
        raise ValueError("total must be non-negative")
    if not weights:
        raise ValueError("weights must not be empty")
    positive = {k: float(v) for k, v in weights.items() if v > 0}
    if not positive:
        raise ValueError("at least one weight must be > 0")
    weight_sum = sum(positive.values())
    raw = {k: total * (v / weight_sum) for k, v in positive.items()}
    floors = {k: math.floor(v) for k, v in raw.items()}
    remainder = total - sum(floors.values())
    order = sorted(raw, key=lambda k: (-(raw[k] - floors[k]), k))
    for key in order[:remainder]:
        floors[key] += 1
    return floors


def valid_expiry_cells(config: dict, audit_date: date) -> list[tuple[int, int, int]]:
    """All (year, month, horizon) cells within the configured horizon."""
    lo, hi = config["horizon"]
    cells: list[tuple[int, int, int]] = []
    for year in config["years"]:
        for month in range(1, 13):
            horizon = (year - audit_date.year) * 12 + (month - audit_date.month)
            if lo <= horizon <= hi:
                cells.append((year, month, horizon))
    if not cells:
        raise ValueError("configuration produced no valid expiry cells")
    return cells


def quota_cycle(
    labels: Sequence[str],
    weights: dict[str, float],
    count: int,
    rng: random.Random,
) -> list[str]:
    """Return a shuffled, quota-balanced list of labels of exact length count."""
    if count == 0:
        return []
    active = {label: weights.get(label, 0.0) for label in labels}
    quotas = largest_remainder_allocate(count, active)
    output: list[str] = []
    for label in labels:
        output.extend([label] * quotas.get(label, 0))
    rng.shuffle(output)
    return output


def balanced_expiry_slots(
    cells: Sequence[tuple[int, int, int]], count: int, rng: random.Random
) -> list[tuple[int, int, int]]:
    """Build a global expiry assignment with full-cell and month coverage.

    * Every valid (year, month) cell is seeded at least once.
    * Remaining slots are allocated so each calendar month reaches the same
      target count, preventing the Jan/Mar/Apr front-loading found in T2.1.
    * The result is shuffled, so expiry is independent of profile_id (the
      audit found IIN-8 × expiry-year to be a null axis).
    """
    if count < len(cells):
        raise ValueError(
            f"rows={count} cannot cover all {len(cells)} expiry cells; "
            f"use --rows >= {len(cells)}"
        )
    pool = list(cells)
    chosen: list[tuple[int, int, int]] = list(pool)
    seeded_months = Counter(month for _, month, _ in pool)
    desired_per_month = count / 12.0
    deficits = {
        month: max(0.0, desired_per_month - seeded_months.get(month, 0))
        for month in range(1, 13)
    }
    remaining = count - len(chosen)
    if remaining > 0:
        if sum(deficits.values()) <= 0:
            deficits = {month: 1.0 for month in range(1, 13)}
        added = largest_remainder_allocate(remaining, deficits)
        for month, extra in added.items():
            if extra <= 0:
                continue
            years = [
                (year, horizon)
                for year, m, horizon in pool
                if m == int(month)
            ]
            if not years:
                continue
            year_weights = {f"{year:04d}": 1.0 for year, _ in years}
            year_extra = largest_remainder_allocate(extra, year_weights)
            for year, horizon in years:
                chosen.extend(
                    [(year, int(month), horizon)] * year_extra.get(f"{year:04d}", 0)
                )

    # Guard against unlikely rounding deficits; fill any residue uniformly.
    while len(chosen) < count:
        year, month, horizon = rng.choice(pool)
        chosen.append((year, month, horizon))
    if len(chosen) > count:
        rng.shuffle(chosen)
        chosen = chosen[:count]
        # Do not drop a seeded cell. If truncation removed one, restore it by
        # replacing a duplicate slot.
        for cell in pool:
            if cell not in chosen:
                for index, candidate in enumerate(chosen):
                    if chosen.count(candidate) > 1:
                        chosen[index] = cell
                        break
    rng.shuffle(chosen)
    return chosen


def horizon_bin(horizon: int) -> str:
    if horizon < 0:
        return "expired"
    if horizon == 0:
        return "current_month"
    if horizon <= 12:
        return "short_1_12m"
    if horizon <= 24:
        return "medium_13_24m"
    if horizon <= 36:
        return "long_25_36m"
    return "extended_37m_plus"


def build_slots(
    config_name: str,
    seed: int,
    audit_date: date,
    generated_at: str,
    row_override: int | None = None,
) -> tuple[list[dict[str, object]], dict]:
    """Build a balanced, credential-free fixture manifest."""
    if config_name not in CONFIGS:
        raise ValueError(f"unknown config: {config_name}")
    config = CONFIGS[config_name]
    total_rows = int(row_override if row_override is not None else config["rows"])
    if total_rows < 50:
        raise ValueError("rows must be >= 50 for meaningful stratification")
    if total_rows > 20_000:
        raise ValueError("rows above 20,000 are not supported by this QA compiler")

    rng = random.Random(seed)
    cells = valid_expiry_cells(config, audit_date)
    expiry_slots = balanced_expiry_slots(cells, total_rows, rng)
    profile_quotas = largest_remainder_allocate(total_rows, config["profile_weights"])
    control_quotas = largest_remainder_allocate(total_rows, config["control_weights"])

    # Allocate controls globally, then profiles. This avoids the old success-only
    # corpus while preserving an explicit, reported expected pass rate.
    controls: list[str] = []
    for kind in CONTROL_KINDS:
        controls.extend([kind] * control_quotas.get(kind, 0))
    rng.shuffle(controls)

    rows: list[dict[str, object]] = []
    ordinal = 0
    control_cursor = 0

    for profile_id, quota in profile_quotas.items():
        if quota == 0:
            continue
        bands = quota_cycle(POS9_BANDS, config["pos9_weights"], quota, rng)

        for local_index in range(quota):
            year, month, horizon = expiry_slots[ordinal]
            ordinal += 1
            control = controls[control_cursor % len(controls)]
            control_cursor += 1
            row = {
                "fixture_id": f"FX-{config_name[:3].upper()}-{ordinal:06d}",
                "config": config_name,
                "profile_id": profile_id,
                "sandbox_instrument_ref": f"vault://sandbox/{profile_id}/{local_index:05d}",
                "instrument_group": f"{profile_id}-{local_index:05d}",
                "scenario_class": control,
                "expiry_month": month,
                "expiry_year": year,
                "expiry": f"{month:02d}/{year:04d}",
                "horizon_months": horizon,
                "pos9_band": bands[local_index],
                "cardholder_ref": f"QA-PERSONA-{(local_index % 24) + 1:02d}",
                "checksum_plan": "luhn_valid",
                "schema_version": SCHEMA_VERSION,
                "generated_at": generated_at,
            }
            rows.append(row)

    # Explicit same-instrument / different-expiry pairs for lifecycle tests.
    renewal_rate = float(config["renewal_pair_rate"])
    desired_pairs = int(round(total_rows * renewal_rate / 2))
    pair_count = 0
    if desired_pairs > 0:
        eligible = [
            i
            for i in range(len(rows) - 1)
            if rows[i]["scenario_class"] == "positive"
            and rows[i + 1]["scenario_class"] == "positive"
        ]
        rng.shuffle(eligible)
        used: set[int] = set()
        for start in eligible:
            if pair_count >= desired_pairs:
                break
            if start in used or (start + 1) in used:
                continue
            first, second = rows[start], rows[start + 1]
            if first["expiry"] == second["expiry"]:
                alternatives = [c for c in cells if f"{c[1]:02d}/{c[0]:04d}" != first["expiry"]]
                if not alternatives:
                    continue
                alt_year, alt_month, alt_horizon = rng.choice(alternatives)
                second["expiry_year"] = alt_year
                second["expiry_month"] = alt_month
                second["expiry"] = f"{alt_month:02d}/{alt_year:04d}"
                second["horizon_months"] = alt_horizon
            group = f"{first['profile_id']}-renewal-{pair_count:04d}"
            ref = f"vault://sandbox/renewal/{pair_count:04d}"
            first["instrument_group"] = group
            second["instrument_group"] = group
            first["sandbox_instrument_ref"] = ref
            second["sandbox_instrument_ref"] = ref
            first["scenario_class"] = "renewal_primary"
            second["scenario_class"] = "renewal_followup"
            used.add(start)
            used.add(start + 1)
            pair_count += 1

    # Interleave profiles and expiry years. This removes the legacy three-phase
    # row-order clustering and restricts homogeneous runs.
    ordered = interleave_rows(rows, rng, config["max_profile_run"], config["max_year_run"])

    # Assign namespaced cardholder references that do not encode profile/PAN.
    for row in ordered:
        digest = int(str(row["fixture_id"]).split("-")[-1])
        row["cardholder_ref"] = f"QA-PERSONA-{(digest % 24) + 1:02d}"

    report = build_report(
        rows=ordered,
        config_name=config_name,
        config=config,
        cells=cells,
        seed=seed,
        audit_date=audit_date,
        generated_at=generated_at,
        row_override=row_override,
        renewal_pair_count=pair_count,
    )
    assert_no_credentials(ordered)
    validate_or_raise(ordered, cells, config, report)
    return ordered, report


def _interleave_once(
    rows: list[dict[str, object]],
    rng: random.Random,
    max_profile_run: int,
    max_year_run: int,
) -> list[dict[str, object]]:
    """One remaining-quota-weighted anti-run ordering attempt."""
    buckets: dict[str, list[dict[str, object]]] = defaultdict(list)
    for row in rows:
        buckets[str(row["profile_id"])].append(row)
    for bucket in buckets.values():
        rng.shuffle(bucket)

    output: list[dict[str, object]] = []
    previous_profile: str | None = None
    previous_year: int | None = None
    profile_run = 0
    year_run = 0

    # Earliest-deadline fair scheduling: each profile has a virtual due time
    # spaced by 1/quota. The profile that is most "behind schedule" is placed
    # next, so profiles deplete together instead of leaving a dominant tail.
    quotas = {p: len(bucket) for p, bucket in buckets.items()}
    due = {
        p: (0.5 + rng.random() * 0.5) / max(1, quota)
        for p, quota in quotas.items()
    }

    while any(buckets.values()):
        scheduled = [
            p for p, bucket in buckets.items() if bucket
        ]
        rng.shuffle(scheduled)
        scheduled.sort(key=lambda p: due[p])
        chosen: tuple[str, int] | None = None

        # Prefer the next-due profile that still has a row satisfying the
        # expiry-year run cap. Fall back to a different profile if needed.
        for relax_year in (False, True):
            for profile in scheduled:
                if (
                    profile == previous_profile
                    and profile_run >= max_profile_run
                ):
                    continue
                bucket = buckets[profile]
                indices = [
                    i
                    for i, row in enumerate(bucket)
                    if relax_year
                    or int(row["expiry_year"]) != previous_year
                    or year_run < max_year_run
                ]
                if indices:
                    chosen = (profile, rng.choice(indices))
                    break
            if chosen is not None:
                break

        if chosen is None:
            remaining_profiles = [p for p, bucket in buckets.items() if bucket]
            profile = rng.choice(remaining_profiles)
            chosen = (profile, 0)

        profile, index = chosen
        row = buckets[profile].pop(index)
        output.append(row)
        due[profile] += 1.0 / max(1, quotas[profile])

        if profile == previous_profile:
            profile_run += 1
        else:
            profile_run = 1
            previous_profile = profile

        year = int(row["expiry_year"])
        if previous_year is not None and year == previous_year:
            year_run += 1
        else:
            year_run = 1
            previous_year = year

    return output


def interleave_rows(
    rows: list[dict[str, object]],
    rng: random.Random,
    max_profile_run: int,
    max_year_run: int,
) -> list[dict[str, object]]:
    """Deterministic anti-run interleave with bounded retries.

    Retrying under the same user seed keeps output reproducible. The first
    ordering that satisfies both run caps is returned.
    """
    base_seed = rng.randrange(2**31)
    best: list[dict[str, object]] | None = None
    best_score = (10**9, 10**9)
    for attempt in range(64):
        attempt_rng = random.Random(base_seed + attempt)
        candidate = _interleave_once(
            rows, attempt_rng, max_profile_run, max_year_run
        )
        profile_run = compute_max_run(candidate, "profile_id")
        year_run = compute_max_run(candidate, "expiry_year")
        if profile_run <= max_profile_run and year_run <= max_year_run:
            return candidate
        score = (profile_run, year_run)
        if best is None or score < best_score:
            best = candidate
            best_score = score
    if best is None:
        raise RuntimeError("unable to construct fixture ordering")
    return best


def compute_max_run(rows: Iterable[dict[str, object]], key: str) -> int:
    max_run = 0
    run = 0
    previous = object()
    for row in rows:
        value = row.get(key)
        if value == previous:
            run += 1
        else:
            run = 1
            previous = value
        max_run = max(max_run, run)
    return max_run


def distribution(rows: Sequence[dict[str, object]], key: str) -> dict[str, int]:
    return dict(sorted(Counter(str(row[key]) for row in rows).items()))


def build_report(
    rows: list[dict[str, object]],
    config_name: str,
    config: dict,
    cells: list[tuple[int, int, int]],
    seed: int,
    audit_date: date,
    generated_at: str,
    row_override: int | None,
    renewal_pair_count: int,
) -> dict:
    month_counts = Counter(int(row["expiry_month"]) for row in rows)
    year_month = Counter((int(row["expiry_year"]), int(row["expiry_month"])) for row in rows)
    horizons = [int(row["horizon_months"]) for row in rows]
    instrument_counts = Counter(str(row["sandbox_instrument_ref"]) for row in rows)
    exact_keys = Counter(
        (
            str(row["sandbox_instrument_ref"]),
            int(row["expiry_year"]),
            int(row["expiry_month"]),
        )
        for row in rows
    )
    same_ref_diff_expiry = sum(1 for count in instrument_counts.values() if count > 1)
    month_gaps = [m for m in range(1, 13) if month_counts.get(m, 0) == 0]
    cell_gaps = [f"{y:04d}-{m:02d}" for y, m, _ in cells if year_month[(y, m)] == 0]
    max_profile_run = compute_max_run(rows, "profile_id")
    max_year_run = compute_max_run(rows, "expiry_year")
    controls = Counter(str(row["scenario_class"]) for row in rows)
    expected_pass_rate = config["expected_fixture_pass_rate"]

    return {
        "schema_version": SCHEMA_VERSION,
        "generator_contract": {
            "contains_pan": False,
            "contains_cvv": False,
            "contains_cardholder_name": False,
            "contains_magstripe_or_track_data": False,
            "instrument_binding": "deferred_to_approved_sandbox_vault",
            "test_bin_prefixes_emitted": False,
        },
        "config": config_name,
        "config_description": config["description"],
        "seed": seed,
        "audit_date": audit_date.isoformat(),
        "generated_at": generated_at,
        "requested_rows": row_override,
        "row_count": len(rows),
        "expected_fixture_pass_rate": expected_pass_rate,
        "profile_distribution": distribution(rows, "profile_id"),
        "pos9_band_distribution": distribution(rows, "pos9_band"),
        "scenario_distribution": dict(sorted(controls.items())),
        "expiry_year_distribution": distribution(rows, "expiry_year"),
        "expiry_month_distribution": {f"{m:02d}": month_counts.get(m, 0) for m in range(1, 13)},
        "expiry_year_month_cells": {
            f"{y:04d}-{m:02d}": year_month[(y, m)] for y, m, _ in cells
        },
        "horizon_months": {
            "min": min(horizons),
            "max": max(horizons),
            "configured_window": list(config["horizon"]),
            "bins": dict(sorted(Counter(horizon_bin(h) for h in horizons).items())),
        },
        "row_order": {
            "max_profile_run": max_profile_run,
            "max_expiry_year_run": max_year_run,
            "required_max_run": int(config["max_profile_run"]),
        },
        "deduplication": {
            "unique_sandbox_instrument_refs": len(instrument_counts),
            "same_ref_different_expiry_groups": same_ref_diff_expiry,
            "renewal_pairs": renewal_pair_count,
            "exact_duplicate_keys": sum(1 for count in exact_keys.values() if count > 1),
        },
        "coverage": {
            "months_present": 12 - len(month_gaps),
            "total_months": 12,
            "month_gaps": month_gaps,
            "year_month_cells_present": len(cells) - len(cell_gaps),
            "year_month_cells_total": len(cells),
            "year_month_gaps": cell_gaps,
        },
        "quality_gates": {
            "no_credential_columns": True,
            "unique_fixture_ids": len(rows) == len({str(r["fixture_id"]) for r in rows}),
            "all_months_covered": not month_gaps,
            "full_year_month_grid": not cell_gaps,
            "profile_run_within_cap": max_profile_run <= int(config["max_profile_run"]),
            "expiry_year_run_within_cap": max_year_run <= int(config["max_year_run"]),
            "negative_controls_present": any(
                kind != "positive" for kind in controls
            ) if config["control_weights"].get("positive", 1.0) < 1.0 else True,
        },
        "next_step": (
            "Bind each sandbox_instrument_ref to a pre-approved sandbox test "
            "instrument in the QA vault; never mint PANs/CVVs in this script."
        ),
    }


def assert_no_credentials(rows: Sequence[dict[str, object]]) -> None:
    keys = {str(key).lower() for key in rows[0].keys()} if rows else set()
    forbidden = sorted(keys & FORBIDDEN_FIELDS)
    if forbidden:
        raise RuntimeError(f"forbidden credential-shaped fields in output: {forbidden}")
    for row in rows:
        for key, value in row.items():
            if str(key).lower() in FORBIDDEN_FIELDS:
                raise RuntimeError(f"forbidden field present: {key}")
            if isinstance(value, str) and len(value.replace(" ", "")) >= 13 and value.isdigit():
                raise RuntimeError(
                    "numeric value of PAN-like length detected; refusing to write credentials"
                )


def validate_or_raise(
    rows: Sequence[dict[str, object]],
    cells: Sequence[tuple[int, int, int]],
    config: dict,
    report: dict,
) -> None:
    errors: list[str] = []
    if not rows:
        errors.append("no rows generated")
    if len({str(r["fixture_id"]) for r in rows}) != len(rows):
        errors.append("fixture_id values are not unique")
    if report["coverage"]["month_gaps"]:
        errors.append(f"expiry month gaps: {report['coverage']['month_gaps']}")
    if report["coverage"]["year_month_gaps"]:
        errors.append(f"expiry year-month gaps: {report['coverage']['year_month_gaps']}")
    if report["row_order"]["max_profile_run"] > int(config["max_profile_run"]):
        errors.append("profile run exceeds configured cap")
    if report["row_order"]["max_expiry_year_run"] > int(config["max_year_run"]):
        errors.append("expiry-year run exceeds configured cap")
    if report["deduplication"]["exact_duplicate_keys"]:
        errors.append("exact duplicate fixture keys present")
    if errors:
        raise RuntimeError("fixture quality gates failed: " + "; ".join(errors))


def write_outputs(
    rows: Sequence[dict[str, object]],
    report: dict,
    out_dir: Path,
) -> tuple[Path, Path, Path]:
    out_dir.mkdir(parents=True, exist_ok=True)
    jsonl_path = out_dir / "manifest.jsonl"
    csv_path = out_dir / "manifest.csv"
    report_path = out_dir / "quality_report.json"

    with jsonl_path.open("w", encoding="utf-8") as handle:
        for row in rows:
            handle.write(json.dumps(row, ensure_ascii=False, sort_keys=False) + "\n")

    if rows:
        fieldnames = list(rows[0].keys())
        if any(name.lower() in FORBIDDEN_FIELDS for name in fieldnames):
            raise RuntimeError("refusing to write a credential-shaped CSV schema")
        with csv_path.open("w", encoding="utf-8", newline="") as handle:
            writer = csv.DictWriter(handle, fieldnames=fieldnames)
            writer.writeheader()
            writer.writerows(rows)

    with report_path.open("w", encoding="utf-8") as handle:
        json.dump(report, handle, ensure_ascii=False, indent=2)
        handle.write("\n")

    return jsonl_path, csv_path, report_path


def print_summary(report: dict, paths: tuple[Path, Path, Path]) -> None:
    print(f"[OK] {report['row_count']} fixture-spec rows generated")
    print(f"     config={report['config']} seed={report['seed']} rows={report['row_count']}")
    print(
        f"     expiry coverage={report['coverage']['months_present']}/12 months; "
        f"{report['coverage']['year_month_cells_present']}/"
        f"{report['coverage']['year_month_cells_total']} year-month cells"
    )
    print(
        f"     row-order runs: profile={report['row_order']['max_profile_run']}, "
        f"year={report['row_order']['max_expiry_year_run']}"
    )
    print(
        f"     controls={report['scenario_distribution']} "
        f"expected_pass={report['expected_fixture_pass_rate']}"
    )
    print("     PAN/CVV/cardholder-name columns: NONE (vault binding deferred)")
    for path in paths:
        print(f"     wrote {path}")


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description=(
            "Generate a balanced, credential-free QA fixture manifest. "
            "This is a fixture-spec compiler, not a card generator."
        )
    )
    parser.add_argument(
        "--config",
        choices=tuple(CONFIGS),
        default="balanced",
        help="generator profile (default: balanced)",
    )
    parser.add_argument("--seed", type=int, default=DEFAULT_SEED, help="deterministic seed")
    parser.add_argument("--rows", type=int, default=None, help="override row count (50–20000)")
    parser.add_argument(
        "--audit-date",
        default=DEFAULT_AUDIT_DATE.isoformat(),
        help="fixed reference date for horizon calculations (YYYY-MM-DD)",
    )
    parser.add_argument(
        "--generated-at",
        default=None,
        help="fixed ISO-8601 generated_at value (default: deterministic audit date)",
    )
    parser.add_argument(
        "--out",
        type=Path,
        default=Path("out/qa-fixtures"),
        help="output directory for manifest.jsonl, manifest.csv and quality_report.json",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="validate and print the quality report without writing manifest files",
    )
    args = parser.parse_args(argv)

    try:
        audit_date = date.fromisoformat(args.audit_date)
    except ValueError as exc:
        parser.error(f"invalid --audit-date: {exc}")

    generated_at = args.generated_at
    if not generated_at:
        generated_at = datetime(
            audit_date.year, audit_date.month, audit_date.day, tzinfo=timezone.utc
        ).isoformat()

    try:
        rows, report = build_slots(
            config_name=args.config,
            seed=args.seed,
            audit_date=audit_date,
            generated_at=generated_at,
            row_override=args.rows,
        )
        if args.dry_run:
            print(json.dumps(report, ensure_ascii=False, indent=2))
            print("[OK] dry-run quality gates passed; no files written")
            return 0
        paths = write_outputs(rows, report, args.out)
        print_summary(report, paths)
        return 0
    except (ValueError, RuntimeError) as exc:
        print(f"[FAIL] {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
