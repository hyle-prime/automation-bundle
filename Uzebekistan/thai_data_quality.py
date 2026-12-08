"""Conservative display policy for synthetic Thai data; never edits source assets.

Decisions concern display suitability, not linguistic correctness or real identities.
The caller retains the raw label and the administrative Moo relation independently.
"""

from dataclasses import dataclass
import hashlib
import re
import unicodedata


DISPLAY_POLICY_VERSION = "thai-village-display-v1"
_TRAILING_PREBASE_VOWELS = "เแโใไ"
_FORBIDDEN_CATEGORIES = ("Cc", "Cf", "Cs", "Zl", "Zp")
_MOO_PATTERN = r"(?:บ้าน\s*)?หมู่\s*(?:ที่\s*)?([0-9๐-๙]+)"
_THAI_TO_ASCII = str.maketrans("๐๑๒๓๔๕๖๗๘๙", "0123456789")
_TYPO_PLACEHOLDERS = (
    ("130202", 5, "หฒุ่ที่ 5"),
    ("130301", 6, "หมูที่ 6"),
    ("130303", 3, "หมูที่ 3"),
)


@dataclass(frozen=True)
class LabelDecision:
    display_name: str | None
    name_kind: str
    reasons: tuple[str, ...]
    review_flags: tuple[str, ...]


def surname_profile(minimum: int) -> str:
    """Describe the actual minimum-codepoint filter without claiming demographics."""
    if type(minimum) is not int:
        raise TypeError("minimum must be an integer, not bool")
    if minimum < 1:
        raise ValueError("minimum must be at least 1")
    if minimum == 1:
        return "full_curated_pool"
    if minimum >= 14:
        return "long_source_surnames"
    return f"source_surnames_min_codepoints_{minimum}"


def display_label_rejection_reasons(text: str) -> tuple[str, ...]:
    """Reject observable structural defects, without guessing Thai spelling.

    Context-specific placeholder decisions belong to ``curate_village_label``.
    NFC differences are quarantined rather than silently rewriting the source.
    """
    if not isinstance(text, str):
        raise TypeError("text must be a string")
    reasons = []
    if not text.strip():
        reasons.append("empty_label")
    if any(unicodedata.category(char) in _FORBIDDEN_CATEGORIES for char in text):
        reasons.append("forbidden_control_character")
    if unicodedata.normalize("NFC", text) != text:
        reasons.append("non_nfc_label")
    depth = 0
    invalid_prefix = False
    for char in text:
        if char == "(":
            depth += 1
        elif char == ")":
            depth -= 1
            if depth < 0:
                invalid_prefix = True
    if invalid_prefix or depth != 0:
        reasons.append("malformed_parentheses")
    if text.rstrip().endswith(tuple(_TRAILING_PREBASE_VOWELS)):
        reasons.append("trailing_prebase_vowel")
    return tuple(reasons)


def curate_village_label(
    subdistrict_code: str, moo_number: int, raw_label: str
) -> LabelDecision:
    """Return a display-only decision while preserving the caller's Moo relation."""
    if not isinstance(subdistrict_code, str):
        raise TypeError("subdistrict_code must be a string")
    if re.fullmatch(r"[0-9]{6}", subdistrict_code) is None:
        raise ValueError("subdistrict_code must contain six ASCII digits")
    if type(moo_number) is not int:
        raise TypeError("moo_number must be an integer, not bool")
    if not 1 <= moo_number <= 99:
        raise ValueError("moo_number must be in [1, 99]")
    reasons = list(display_label_rejection_reasons(raw_label))
    flags = []
    if raw_label.startswith("บ้านบ้าน"):
        flags.append("repeated_ban_prefix")
    if re.search(r"\S {2,}\S", raw_label):
        flags.append("doubled_interior_space")
    if (subdistrict_code, moo_number, raw_label) in _TYPO_PLACEHOLDERS:
        reasons.append("known_typo_moo_placeholder")
        return LabelDecision(None, "number_only_label", tuple(reasons), tuple(flags))
    match = re.fullmatch(_MOO_PATTERN, raw_label.strip())
    if match is not None:
        parsed_moo = int(match.group(1).translate(_THAI_TO_ASCII))
        reasons.append("number_only_moo_placeholder")
        if parsed_moo != moo_number:
            reasons.append("moo_placeholder_number_mismatch")
        return LabelDecision(None, "number_only_label", tuple(reasons), tuple(flags))
    if reasons:
        return LabelDecision(None, "suppressed_source_label", tuple(reasons), tuple(flags))
    return LabelDecision(raw_label, "source_snapshot_name", (), tuple(flags))


def policy_fingerprint() -> str:
    """SHA-256 of this module's bytes, including rules, version and implementation.

    Using source bytes prevents a policy-code change being hidden behind an
    unchanged descriptive version. No generator import or mutable asset is used.
    """
    from pathlib import Path

    return hashlib.sha256(Path(__file__).read_bytes()).hexdigest()
