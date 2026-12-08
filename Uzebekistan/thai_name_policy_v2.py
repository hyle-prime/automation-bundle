"""Exact, pinned source-entry decisions for new generation; historical pools stay intact."""
from dataclasses import replace
from functools import lru_cache
from pathlib import Path
from types import MappingProxyType
import json

import thai_legacy as legacy

VERSION = "thai_name_curation_v2"
POLICY_FILE = legacy.NAME_CORPUS_DIRECTORY / "curation_v2.json"
POLICY_SHA256 = "4b229a2e7ab93c6f98078c8e2ae1b81ffb59093bd4ae546b34b455e7831a9cfd"


@lru_cache(maxsize=8)
def load_decisions(directory=legacy.NAME_CORPUS_DIRECTORY):
    directory = Path(directory)
    path = directory / POLICY_FILE.name
    if legacy.sha256_file(path) != POLICY_SHA256:
        raise legacy.GenerationError("Checksum name curation v2 không khớp quyết định đã pin.")
    policy = legacy._load_json(path, "name curation v2")
    if (policy.get("schema_version") != 2 or policy.get("version") != VERSION
            or policy.get("filter_profile") != legacy.NAME_FILTER_PROFILE
            or policy.get("previous_curation_sha256") != legacy.NAME_CURATION_SHA256):
        raise legacy.GenerationError("Name curation v2 sai schema/version/lineage.")
    sources = {p.name: p for p in legacy.ensure_name_corpus(directory)}
    lines = {name: p.read_text(encoding="utf-8-sig").splitlines() for name, p in sources.items()}
    hashes = {name: legacy.sha256_file(p) for name, p in sources.items()}
    seen = set()
    for row in policy["decisions"]:
        identity = row["role"], row["token"]
        if (identity in seen or row["role"] not in ("given_name", "family_name")
                or row["decision"] not in ("quarantine_pending_language_review", "needs_source_check")
                or not row["reason"] or row["language_reviewed"] is not False
                or row["legal_name_verified"] is not False or not row["sources"]):
            raise legacy.GenerationError("Name curation v2 decision sai kiểu/phạm vi.")
        seen.add(identity)
        for source in row["sources"]:
            name, line = source["source_asset"], source["source_line"]
            expected_role = "family_name" if name == "family_names_th.txt" else "given_name"
            if (name not in sources or type(line) is not int or not 1 <= line <= len(lines[name])
                    or lines[name][line - 1] != row["token"] or expected_role != row["role"]
                    or hashes[name] != source["source_sha256"]
                    or source["source_url"] != legacy.NAME_CORPUS_BASE_URL + name):
                raise legacy.GenerationError("Name curation v2 token/file/line/checksum không khớp nguồn.")
    return tuple(policy["decisions"])


def quarantined_given_names():
    return frozenset(row["token"] for row in load_decisions()
                     if row["role"] == "given_name" and row["decision"] == "quarantine_pending_language_review")


def review_flags(token):
    return tuple({"status": row["decision"], "role": row["role"], "reason": row["reason"],
                  "sources": row["sources"]} for row in load_decisions()
                 if row["role"] == "given_name" and row["token"] == token
                 and row["decision"] == "needs_source_check")


def validate_pool(corpus):
    if quarantined_given_names().intersection(corpus.first_names):
        raise legacy.GenerationError("Kho tên V9 còn given name đã cách ly theo curation v2.")
    if "หาเเก้ว" in corpus.surnames:
        raise legacy.GenerationError("Kho họ V9 còn mục đã cách ly theo curation v1.")


def load_name_corpus(directory=legacy.NAME_CORPUS_DIRECTORY):
    # The historical loader verifies original bytes and the original curation.
    corpus = legacy.load_name_corpus(directory, generator_version=legacy.GENERATOR_VERSION)
    decisions = load_decisions(Path(directory))
    excluded = {r["token"] for r in decisions if r["role"] == "given_name"
                and r["decision"] == "quarantine_pending_language_review"}
    if not excluded.issubset(corpus.first_names):
        raise legacy.GenerationError("Curation v2 phải cách ly đúng các mục trong kho tên gốc.")
    counts = {name: dict(values) for name, values in corpus.filter_counts.items()}
    for row in decisions:
        if row["role"] == "given_name" and row["token"] in excluded:
            for source in row["sources"]:
                values = counts[source["source_asset"]]
                values["accepted"] -= 1
                values["quarantined"] = values.get("quarantined", 0) + 1
    return replace(corpus, first_names=tuple(n for n in corpus.first_names if n not in excluded),
                   source_paths=(*corpus.source_paths, Path(directory) / POLICY_FILE.name, Path(__file__).resolve()),
                   curation_sha256=POLICY_SHA256,
                   filter_counts=MappingProxyType({n: MappingProxyType(c) for n, c in counts.items()}))
