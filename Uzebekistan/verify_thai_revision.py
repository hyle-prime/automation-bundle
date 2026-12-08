"""Reproducible acceptance checks. Writes only inside a NEW --qa-dir.

python -X utf8 verify_thai_revision.py --qa-dir work/thai_qa --baseline-dir <saved-V8-pair>
The original audit CSV is not a runtime dependency.
"""
from __future__ import annotations

import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict
import hashlib
import json
from pathlib import Path
import platform
import re
import shutil
import subprocess
import sys
import time
from unittest.mock import patch

import thai_generator_v9 as g  # Historical V9 acceptance; V10 has a separate name suite.
import thai_generator_v9 as core
import thai_generator_v8 as old
import thai_address_profiles as old_address
import thai_legacy as legacy
import thai_language_review as review

ROOT = Path(__file__).resolve().parent


def digest(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def run_command(job):
    name, directory, args, expected, logs = job
    started = time.perf_counter()
    command = [sys.executable, "-X", "utf8", "-c", "import sys, thai_generator_v9 as g; sys.exit(g.main(sys.argv[1:]))", *args]
    done = subprocess.run(command, cwd=directory, capture_output=True, encoding="utf8")
    (logs / (name + ".stdout.txt")).write_text(done.stdout, encoding="utf8")
    (logs / (name + ".stderr.txt")).write_text(done.stderr, encoding="utf8")
    assert done.returncode == expected, (name, done.returncode, done.stderr[-2000:])
    stats = [json.loads(line) for line in done.stdout.splitlines() if line.startswith('{"address1_length"')]
    return {"name": name, "command": "python -X utf8 -c <thai_generator_v9.main> " + " ".join(args),
            "exit_code": done.returncode, "elapsed_seconds": round(time.perf_counter() - started, 3),
            "statistics": stats[-1] if stats else None}


def read_pair(pair):
    lines = pair[0].read_text(encoding="utf8").splitlines()
    provenance = [json.loads(line) for line in pair[1].read_text(encoding="utf8").splitlines()]
    assert len(lines) == len(provenance) * 7
    for offset in range(0, len(lines), 7):
        block = lines[offset:offset + 7]
        assert block[0] == "Thailand" and all(x.strip() for x in block)
        assert re.fullmatch(r"[0-9]{5}", block[6])
        p = provenance[offset // 7]
        location = p["location"]
        assert block[2] == location["province_th"] and block[3] == location["district_th"]
        assert block[6] == location["postal_code"]
        prefix = "แขวง" if location["province_code"] == "10" else "ตำบล"
        assert block[5] == prefix + location["subdistrict_th"]
    return lines, provenance


def original_measurements(pair):
    raw = [json.loads(line) for line in pair[1].read_text(encoding="utf8").splitlines()]
    corpus = old.load_name_corpus()
    equal = ends = 0
    openings = Counter()
    roads = set()
    for p in raw:
        loc = old._default_location_catalog().locations_by_subdistrict[p["location_code"]]
        info = p["address"]
        moo = info["village_moo_number"]
        village = None if moo is None else old._default_village_catalog().relations[(loc.subdistrict_code, moo)]
        metadata = old.AddressMetadata(old_address.AddressComponents(**info["components"]), village)
        natural = old.format_address1(metadata, loc, address_profile="natural")
        compact = old.format_address1(metadata, loc, address_profile="compact")
        detailed = old.format_address1(metadata, loc, address_profile="detailed")
        equal += natural == compact
        ends += detailed.endswith(old.format_address2(loc, "detailed"))
        openings["เลขที่" if natural.startswith("เลขที่ ") else "direct"] += 1
        if info["components"]["road_name"]:
            roads.add(" ".join(info["components"]["road_name"].split()))
    families = Counter(p["name"]["family_name"] for p in raw)
    return {"given_pool": len(corpus.first_names), "surname_pool": len(corpus.surnames),
            "unique_given_names": len({p["name"]["given_name"] for p in raw}),
            "unique_full_names": len({p["name"]["given_name"] + " " + p["name"]["family_name"] for p in raw}),
            "surname_frequency_distribution": dict(Counter(families.values())),
            "provinces": len({p["location"]["province_code"] for p in raw}),
            "districts": len({p["location"]["district_code"] for p in raw}),
            "subdistricts": len({p["location_code"] for p in raw}),
            "road_records": sum(p["address"]["components"]["road_name"] is not None for p in raw),
            "used_base_road_names": len(roads), "address1_openings": dict(openings),
            "same_components_natural_equals_compact": equal,
            "same_components_detailed_ends_with_address2": ends,
            "sha256": {p.name: digest(p) for p in pair}}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--qa-dir", type=Path, required=True)
    parser.add_argument("--baseline-dir", type=Path)
    args = parser.parse_args()
    qa = args.qa_dir.resolve()
    qa.mkdir(parents=True, exist_ok=False)
    logs = qa / "logs"
    logs.mkdir()
    pair = qa / "seed42/UZBEKISTAN.txt", qa / "seed42/address_pattern_log.txt"
    default = qa / "default_project"
    default.mkdir()
    # A temporary runnable project tests real defaults without touching the user's queue.
    for source in ROOT.glob("*.py"):
        shutil.copy2(source, default / source.name)
    shutil.copytree(ROOT / "data", default / "data")
    sentinel = qa / "check_only_targets"
    sentinel.mkdir()
    protected = sentinel / "UZBEKISTAN.txt", sentinel / "address_pattern_log.txt"
    protected[0].write_bytes(b"existing queue sentinel\n")
    protected[1].write_bytes(b"existing provenance sentinel\n")
    before_check = [digest(p) for p in protected]
    target_args = ["--output", str(protected[0]), "--provenance-output", str(protected[1])]
    jobs = [
        ("write_seed42", ROOT, ["--count", "10000", "--seed", "42", "--output", str(pair[0]), "--provenance-output", str(pair[1])], 0, logs),
        ("repeat_seed42_default_names", default, ["--seed", "42"], 0, logs),
        ("check_seed42", ROOT, ["--count", "10000", "--seed", "42", "--check-only", *target_args], 0, logs),
        ("check_seed43", ROOT, ["--count", "10000", "--seed", "43", "--check-only", *target_args], 0, logs),
        ("check_long_surnames", ROOT, ["--count", "10000", "--seed", "42", "--surname-min-codepoints", "14", "--check-only", *target_args], 0, logs),
        ("check_compact_ascii", ROOT, ["--count", "1000", "--seed", "42", "--address-profile", "compact", "--numeric-style", "ascii", "--check-only", *target_args], 0, logs),
        ("check_detailed_thai", ROOT, ["--count", "1000", "--seed", "42", "--address-profile", "detailed", "--numeric-style", "thai", "--check-only", *target_args], 0, logs),
        ("reject_three_tokens", ROOT, ["--count", "1", "--seed", "42", "--three-token-percent", "1", *target_args], 1, logs),
        ("reject_empty_surname_pool", ROOT, ["--count", "1", "--seed", "42", "--surname-min-codepoints", "1000", *target_args], 1, logs),
        ("write_one", ROOT, ["--count", "1", "--seed", "42", "--output", str(qa / "one/UZBEKISTAN.txt"), "--provenance-output", str(qa / "one/address_pattern_log.txt")], 0, logs),
    ]
    results = []
    with ThreadPoolExecutor(max_workers=2) as executor:
        for result in executor.map(run_command, jobs):
            results.append(result)
            print("PASS", result["name"], result["elapsed_seconds"], flush=True)
    assert [digest(p) for p in protected] == before_check
    repeated = default / "UZBEKISTAN.txt", default / "address_pattern_log.txt"
    assert pair[0].name == repeated[0].name and pair[1].name == repeated[1].name
    assert [digest(p) for p in pair] == [digest(p) for p in repeated]
    lines, provenance = read_pair(pair)
    assert len(lines) == 70000 and len(provenance) == 10000
    for candidate in (pair, repeated):
        g.validate_queue_pair(*candidate, expected_total=10000, semantic=True)
    one = qa / "one/UZBEKISTAN.txt", qa / "one/address_pattern_log.txt"
    assert len(read_pair(one)[0]) == 7
    g.validate_queue_pair(*one, expected_total=1, semantic=True)
    suffix = qa / "suffix.txt", qa / "suffix.jsonl"
    offset = 137
    suffix[0].write_text("\n".join(lines[offset * 7:]) + "\n", encoding="utf8", newline="\n")
    suffix[1].write_text("\n".join(pair[1].read_text(encoding="utf8").splitlines()[offset:]) + "\n", encoding="utf8", newline="\n")
    g.validate_queue_pair(*suffix, expected_total=10000 - offset, semantic=True)
    altered = qa / "tampered.txt"
    changed = list(lines)
    changed[4] += " แก้ไข"
    altered.write_text("\n".join(changed) + "\n", encoding="utf8", newline="\n")
    try:
        g.validate_queue_pair(altered, pair[1], expected_total=10000, semantic=True)
    except g.GenerationError:
        tamper_rejected = True
    else:
        raise AssertionError("Queue tamper was accepted")
    baseline = None
    if args.baseline_dir:
        baseline_pair = args.baseline_dir / "UZBEKISTAN.txt", args.baseline_dir / "address_pattern_log.txt"
        g.validate_queue_pair(*baseline_pair, expected_total=10000, semantic=True)
        baseline = original_measurements(baseline_pair)
    context = g._default_generation_context()
    records, seed = g.generate_records(total=10000, seed=42)
    assert [r.to_lines() for r in records] == [lines[i:i + 7] for i in range(0, 70000, 7)]
    stats = g.statistics(records, context)
    assert stats["unique_given_names"] == stats["unique_full_names"] == stats["unique_semantic_addresses"] == 10000
    assert stats["surname_frequency_distribution"] == {1: 9610, 2: 195}
    assert (stats["province_codes"], stats["district_codes"], stats["subdistrict_codes"]) == (77, 928, 7436)
    assert stats["available_base_road_names"] >= 144 and stats["used_base_road_names"] >= 120
    assert stats["same_components_detailed_ends_with_address2"] == 0
    assert stats["address1_openings"]["direct"] > 100 and stats["address1_openings"]["เลขที่"] > 100
    assert stats["village_batch"]["visible_bad_label_records"] == 0
    assert stats["village_batch"]["rendered_repeated_moo_records"] == 0
    # Faults reach the real V9 writer and its shared transactional helper.
    small, small_seed = g.generate_records(total=3, seed=42)
    rollback_pair = qa / "rollback.txt", qa / "rollback.jsonl"
    rollback_pair[0].write_bytes(b"OLD QUEUE\n")
    rollback_pair[1].write_bytes(b"OLD PROVENANCE\n")
    initial = [p.read_bytes() for p in rollback_pair]
    real_replace = legacy.os.replace
    injected = False
    def fail_provenance(source, target):
        nonlocal injected
        if Path(target) == rollback_pair[1] and str(source).endswith(".tmp") and not injected:
            injected = True
            raise OSError("QA injected second publish failure")
        return real_replace(source, target)
    with patch.object(legacy.os, "replace", side_effect=fail_provenance):
        try:
            g.save_queue(small, *rollback_pair, seed=small_seed)
        except OSError:
            pass
        else:
            raise AssertionError("Injected publish fault did not reach writer")
    assert injected and [p.read_bytes() for p in rollback_pair] == initial
    review_path = qa / "pending_native_review.json"
    g.export_native_language_review(small, small_seed, context, review_path)
    packet = json.loads(review_path.read_text(encoding="utf8"))
    assert all(s["review"]["decision"] == "pending" for s in packet["subjects"])
    evaluated = g.validate_native_language_review(small, small_seed, context, review_path, digest(review_path), require_complete=False)
    try:
        g.validate_native_language_review(small, small_seed, context, review_path, digest(review_path))
    except g.GenerationError:
        pass
    else:
        raise AssertionError("Pending native review accepted as complete")
    samples = {}
    selectors = {
        "bangkok": lambda r: r.location.province_code == "10",
        "house_moo": lambda r: r.pattern == "house_moo" and r.address_metadata.village.display_name,
        "house_road": lambda r: r.pattern == "house_road",
        "no_moo": lambda r: r.address_metadata.village is None,
        "apartment": lambda r: r.pattern == "apartment" and "-" in r.address_metadata.components.room,
        "housing_project": lambda r: r.pattern == "housing_project",
        "house_slash": lambda r: "/" in r.address_metadata.house_number,
    }
    for key, choose in selectors.items():
        r = next(r for r in records if choose(r))
        samples[key] = {"lines": r.to_lines(), "components": asdict(r.address_metadata.components),
                        "profiles": {p: g.format_address1(r.address_metadata, r.location, address_profile=p,
                            numeric_style="thai") for p in g.ADDRESS_PROFILES},
                        "profiles_ascii": {p: g.format_address1(r.address_metadata, r.location, address_profile=p,
                            numeric_style="ascii") for p in g.ADDRESS_PROFILES}}
    result = {"python": platform.python_version(), "commands": results, "baseline": baseline,
              "new": stats, "sha256": {p.name: digest(p) for p in pair},
              "checks": {"70000_lines_10000_json": True, "geography_roundtrip": True,
                  "new_semantic_roundtrip": True, "baseline_semantic_roundtrip": baseline is not None,
                  "consecutive_suffix_9863": True, "tamper_rejected": tamper_rejected,
                  "reproducible_both_files": True, "default_filenames": True,
                  "check_only_preserved_targets": True, "negative_cli_preserved_targets": True,
                  "publish_failure_restored_pair": True, "one_record": True,
                  "native_packet_pending_rejected_as_complete": True},
              "check_only_before_after_sha256": [before_check, [digest(p) for p in protected]],
              "native_review_report": evaluated.report, "samples": samples}
    (qa / "acceptance_results.json").write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf8")
    (qa / "samples.txt").write_text("\n\n".join(k + "\n" + "\n".join(v["lines"]) for k,v in samples.items()) + "\n", encoding="utf8")
    print("ALL ACCEPTANCE CHECKS PASSED", flush=True)


if __name__ == "__main__":
    main()
