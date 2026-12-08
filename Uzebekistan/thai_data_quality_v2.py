"""Versioned display decisions, independent of raw village identity and Moo relation."""
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
import hashlib
import json
import re

import thai_data_quality as historical
import thai_legacy as legacy

DISPLAY_POLICY_VERSION = "thai-village-display-v2"
POLICY_FILE = legacy.SCRIPT_DIRECTORY / "data/thai_village_display_v2.json"
POLICY_SHA256 = "c222e11db4019a8c8e92fe758be266333f907a75c7e41ea681d0430ea4b9ad00"
surname_profile = historical.surname_profile
_EMBEDDED_MOO = re.compile(r"\(\s*หมู่\s*(?:ที่\s*)?([0-9๐-๙]+)\s*\)")


@dataclass(frozen=True)
class LabelDecision:
    display_name: str | None
    name_kind: str
    reasons: tuple[str, ...]
    review_flags: tuple[str, ...]
    actions: tuple[str, ...] = ()


@lru_cache(maxsize=1)
def decisions():
    if legacy.sha256_file(POLICY_FILE) != POLICY_SHA256:
        raise legacy.GenerationError("Checksum village display v2 không khớp quyết định đã pin.")
    raw = legacy._load_json(POLICY_FILE, "village display v2")
    if raw.get("schema_version") != 1 or raw.get("version") != DISPLAY_POLICY_VERSION:
        raise legacy.GenerationError("Village display v2 sai schema/version.")
    result = {}
    for row in raw["decisions"]:
        key = row["subdistrict_code"], row["moo_number"], row["raw_source_label"]
        if key in result or row["source_id"] != f'{key[0]}{key[1]:02d}':
            raise legacy.GenerationError("Village display v2 sai source identity.")
        result[key] = row
    return result


def display_label_rejection_reasons(text):
    reasons = list(historical.display_label_rejection_reasons(text))
    if text.startswith("บ้านบ้าน"):
        reasons.append("repeated_ban_prefix")
    if re.search(r"\S\s{2,}\S", text):
        reasons.append("doubled_interior_space")
    if _EMBEDDED_MOO.search(text):
        reasons.append("embedded_moo_number")
    return tuple(reasons)


def curate_village_label(subdistrict_code, moo_number, raw_label):
    original = historical.curate_village_label(subdistrict_code, moo_number, raw_label)
    reasons = list(original.reasons)
    flags = list(original.review_flags)
    actions = []
    if original.display_name is None:
        return LabelDecision(None, original.name_kind, original.reasons, original.review_flags, ("suppress_label",))
    row = decisions().get((subdistrict_code, moo_number, raw_label))
    if row and row["action"] == "suppress_pending_source_check":
        return LabelDecision(None, "suppressed_source_label", ("repeated_ban_prefix",),
                             tuple(flags), ("suppress_label",))
    display = " ".join(raw_label.split())
    if display != raw_label:
        reasons.append("doubled_interior_space")
        actions.append("normalize_whitespace")
    matches = list(_EMBEDDED_MOO.finditer(display))
    if matches:
        flags.append("embedded_moo_number")
        numbers = [int(m.group(1).translate(historical._THAI_TO_ASCII)) for m in matches]
        if any(number != moo_number for number in numbers):
            reasons.append("embedded_moo_number_mismatch")
            return LabelDecision(None, "suppressed_source_label", tuple(reasons), tuple(flags), ("suppress_label",))
        display = " ".join(_EMBEDDED_MOO.sub("", display).split())
        reasons.append("matching_embedded_moo_number")
        actions.append("remove_matching_embedded_moo")
    if not display:
        return LabelDecision(None, "number_only_label", tuple(reasons), tuple(flags), ("suppress_label",))
    return LabelDecision(display, "normalized_source_label" if actions else original.name_kind,
                         tuple(reasons), tuple(flags), tuple(actions))


def verify_source_decisions(catalog):
    for (code, moo, label), row in decisions().items():
        village = catalog.relations.get((code, moo))
        if village is None or village.raw_source_label != label or village.source_id != row["source_id"]:
            raise legacy.GenerationError("Village display v2 decision không khớp raw label/source_id/Moo.")


def policy_fingerprint():
    return hashlib.sha256(Path(__file__).read_bytes() + bytes.fromhex(legacy.sha256_file(POLICY_FILE))).hexdigest()
