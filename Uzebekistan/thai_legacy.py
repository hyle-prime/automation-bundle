#!/usr/bin/env python3
"""Generate internally consistent, explicitly synthetic Thai address records.

The seven output lines are a stable consumer contract. Source/evidence details
are kept only in the sidecar provenance JSONL file.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import random
import re
import secrets
import sys
import tempfile
import unicodedata
import urllib.error
import urllib.request
from collections import Counter, defaultdict
from dataclasses import dataclass, fields
from datetime import date
from decimal import Decimal, InvalidOperation, ROUND_FLOOR, localcontext
from functools import cached_property, lru_cache
from pathlib import Path
from types import MappingProxyType
from typing import Callable, Mapping, Sequence, TypeVar


def _configure_stdio() -> None:
    for stream_name in ("stdout", "stderr"):
        stream = getattr(sys, stream_name, None)
        if hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8", errors="replace")
            except (OSError, ValueError):
                pass


_configure_stdio()


SCRIPT_DIRECTORY = Path(__file__).resolve().parent
GEOGRAPHY_FILE = SCRIPT_DIRECTORY / "data" / "thailand_geography.json"
GEOGRAPHY_MANIFEST_FILE = SCRIPT_DIRECTORY / "data" / "thailand_geography_manifest.json"
ADMIN_REFERENCE_FILE = SCRIPT_DIRECTORY / "data" / "thailand_admin_reference.json"
ADMIN_REFERENCE_MANIFEST_FILE = (
    SCRIPT_DIRECTORY / "data" / "thailand_admin_reference_manifest.json"
)
VILLAGE_CATALOG_FILE = SCRIPT_DIRECTORY / "data" / "thailand_villages.json"
VILLAGE_CATALOG_MANIFEST_FILE = (
    SCRIPT_DIRECTORY / "data" / "thailand_villages_manifest.json"
)
VILLAGE_LOCAL_OVERRIDE_FILE = (
    SCRIPT_DIRECTORY / "data" / "thailand_village_local_overrides.json"
)
VILLAGE_LOCAL_OVERRIDE_MANIFEST_FILE = (
    SCRIPT_DIRECTORY / "data" / "thailand_village_local_overrides_manifest.json"
)
NAME_CORPUS_DIRECTORY = SCRIPT_DIRECTORY / "data" / "thai_names"
NAME_CURATION_FILE = NAME_CORPUS_DIRECTORY / "curation_v1.json"
OUTPUT_FILE = SCRIPT_DIRECTORY / "UZBEKISTAN.txt"
PROVENANCE_QUEUE_FILE = SCRIPT_DIRECTORY / "address_pattern_log.txt"

COUNTRY = "Thailand"
LINES_PER_RECORD = 7
TOTAL_RECORDS = 10_000
# Schema 2 is the existing consumer contract in country_queue_helper.py and
# stripe_autofill_native_host.cs. New evidence fields are additive.
PROVENANCE_SCHEMA_VERSION = 2
DATA_KIND = "synthetic_consistent"
MAX_ADDRESS_ATTEMPTS = 200
MUEANG_CITY_TARGET_SHARE = 0.50
DEFAULT_THREE_TOKEN_PERCENT = Decimal("0")
DEFAULT_SURNAME_MIN_CODEPOINTS = 14
SURNAME_LENGTH_METRIC = "NFC_Unicode_codepoints"
LONG_SURNAME_FILTER_PROFILE = "source_single_token_long_surname_v1"
LOCATION_POLICIES = ("coverage_first", "mueang_quota")
ADDRESS_PROFILES = ("compact", "detailed")
DETAILED_ADDRESS_RENDERING_PROFILE = "detailed_admin_context_v1"
NAME_QUOTA_RULE = "n3=floor(original_batch_count*percent/100); n2=N-n3"
NAME_FILTER_PROFILE = "thai_cluster_syntax_v1"
NAME_CURATION_VERSION = "thai_name_quarantine_v1"
# This trusted decision layer pins its own bytes, separately from the corpus.
NAME_CURATION_SHA256 = "5d5d11790e2afc1a2e2a923cf3d957241a1c9fe36c4f32f4fe75255928baa2d9"

LINE_SEPARATOR_RE = re.compile(r"[\x00-\x1f\x7f\x85\u2028\u2029]")
THAI_TEXT_RE = re.compile(r"[\u0E00-\u0E7F]")
LATIN_TEXT_RE = re.compile(r"[A-Za-z]")
ASCII_DIGIT_RE = re.compile(r"[0-9]")
THAI_DIGIT_RE = re.compile(r"[๐-๙]")
POSTAL_CODE_RE = re.compile(r"[0-9]{5}")
HOUSE_NUMBER_VALUE_RE = re.compile(r"[1-9][0-9]{0,3}(?:/[1-9][0-9]{0,2})?")
SITE_ID_RE = re.compile(r"synthetic-site-([0-9]{6})-([0-9]{3})")

# This deliberately excludes Thai digits, baht, repetition marks, and
# punctuation. It still permits pre-base vowels, tone marks, and the Thai
# diacritics that can occur in a real name component.
# U+0E46 (ๆ) and punctuation are intentionally outside this character filter.
# The structural check in is_valid_thai_name_token additionally prevents a
# combining mark or a following-only vowel from beginning a token.
THAI_NAME_RE = re.compile(r"[\u0E01-\u0E2E\u0E30-\u0E3A\u0E40-\u0E45\u0E47-\u0E4E]{1,48}")
THAI_NAME_TOKEN_RE = THAI_NAME_RE
# Thai's 44 consonant letters only; vowels such as ฤ and ฦ are excluded.
THAI_CONSONANTS = frozenset(
    "กขฃคฅฆงจฉชซฌญฎฏฐฑฒณดตถทธนบปผฝพฟภมยรลวศษสหฬอฮ"
)
MAX_DEFAULT_SURNAME_CONSONANTS = 10
ASCII_TO_THAI_DIGITS = str.maketrans("0123456789", "๐๑๒๓๔๕๖๗๘๙")
THAI_TO_ASCII_DIGITS = str.maketrans("๐๑๒๓๔๕๖๗๘๙", "0123456789")
# ฤ and ฦ may begin source-attested Thai name tokens; they are still excluded
# from the consonant count above.
THAI_INITIAL_NAME_CHARACTERS = frozenset("เแโใไฤฦ")
THAI_FOLLOWING_NAME_CHARACTERS = frozenset("ะาำๅ")
THAI_NAME_COMBINING_MARKS = frozenset(
    "ัิีึืฺุู็่้๊๋์๎"
)

PROVINCE_EN_CANONICAL_BY_CODE = {
    "16": "Lop Buri",
    "82": "Phang Nga",
}
NON_MUEANG_CAPITAL_PROVINCE_CODES = frozenset({"10", "14"})

NAME_CORPUS_COMMIT = "0d407b4c829b407d7df4f71791f4e2faf56a2cb5"
NAME_CORPUS_BASE_URL = (
    "https://raw.githubusercontent.com/korkeatw/thai-names-corpus/"
    f"{NAME_CORPUS_COMMIT}/"
)
NAME_CORPUS_ASSETS = (
    (
        "female_names_th.txt",
        "9d97b9074f7cf48b4eb3afa6bef131c58cf033ad7ff4a7e37b7c523b9402e17d",
        5_000,
    ),
    (
        "male_names_th.txt",
        "35218d2bc890510717ab1e1bb753f0ff8e63a9d25c16f2bfffe02c947ccf875e",
        7_000,
    ),
    (
        "family_names_th.txt",
        "365271ff81320514bc7a127f03783260820cae762963222eabcf562f657405a8",
        9_800,
    ),
)
NAME_CORPUS_DOWNLOAD_LIMIT = 1_000_000
BLOCKED_FIRST_NAMES_TH = frozenset({"นาย", "นาง", "นางสาว", "เด็กชาย", "เด็กหญิง"})

ADDRESS_PATTERNS = (
    "H1_SYNTHETIC_HOUSE",
    "V1_VERIFIED_MOO_RELATION",
    "B1_SYNTHETIC_BUILDING",
)
LEGACY_PROVENANCE_PATTERN_BY_ADDRESS_PATTERN = {
    "H1_SYNTHETIC_HOUSE": "U1_SYNTHETIC_HOUSE",
    "V1_VERIFIED_MOO_RELATION": "R3_VERIFIED_VILLAGE",
    "B1_SYNTHETIC_BUILDING": "U4_SYNTHETIC_BUILDING",
}
GENERATOR_VERSION = "thai-synthetic-v7"
V6_GENERATOR_VERSION = "thai-synthetic-v6"
LEGACY_GENERATOR_VERSION = "thai-synthetic-v5"
SUPPORTED_GENERATOR_VERSIONS = (GENERATOR_VERSION, V6_GENERATOR_VERSION, LEGACY_GENERATOR_VERSION)
NAME_PROFILE = "synthetic_two_component_long_source_surname_v1"
V6_NAME_PROFILE = "synthetic_two_or_three_component_quota_v3"
LEGACY_NAME_PROFILE = "synthetic_two_or_three_component_diversity_v2"
NAME_EVIDENCE = "pinned_source_given_and_long_surname_synthetic_two_component_combination"
LEGACY_NAME_EVIDENCE = "pinned_source_tokens_synthetic_two_or_three_component_combination"
ADMIN_EVIDENCE = "versioned_reference_match"
POSTAL_EVIDENCE = "subdistrict_catalog_match_not_delivery_verified"
HOUSE_NUMBER_PROFILE = "synthetic_weighted_house_number_v1"
HOUSE_EVIDENCE = "synthetic_house_number_profile"
VILLAGE_SNAPSHOT_EVIDENCE = "source_snapshot_village_relation"
VILLAGE_LOCAL_EVIDENCE = "locally_cross_checked_village_relation"
SITE_MODEL = "synthetic_low_rise_site_v1"
SITE_EVIDENCE = "synthetic_low_rise_site_model"
ADDRESS_SELECTION_PROFILE = "source_moo_detail_else_reduced_v3"
LEGACY_ADDRESS_SELECTION_PROFILE = "known_moo_detail_v2"


class GenerationError(ValueError):
    """Raised when a source asset or generated record breaks a hard rule."""


def parse_three_token_percent(value: object) -> Decimal:
    """Accept explicit decimal/numeric values; never coerce bool or containers."""
    if isinstance(value, bool) or not isinstance(value, (str, int, float, Decimal)):
        raise GenerationError("three_token_percent phải là phần trăm hữu hạn trong [0,100].")
    try:
        result = Decimal(str(value))
    except (InvalidOperation, ValueError) as error:
        raise GenerationError("three_token_percent phải là phần trăm hữu hạn trong [0,100].") from error
    if not result.is_finite() or not 0 <= result <= 100:
        raise GenerationError("three_token_percent phải là phần trăm hữu hạn trong [0,100].")
    return result


def _percent_text(value: Decimal) -> str:
    text = format(value, "f")
    return (text.rstrip("0").rstrip(".") if "." in text else text) if value else "0"


def name_quotas(total: int, percent: object = DEFAULT_THREE_TOKEN_PERCENT) -> tuple[int, int]:
    if type(total) is not int or total < 0:
        raise GenerationError("total phải là integer không âm.")
    value = parse_three_token_percent(percent)
    # Precision depends on the operands, not the process-wide Decimal context.
    with localcontext() as ctx:
        ctx.prec = len(str(total)) + len(value.as_tuple().digits) + 4
        three = int((Decimal(total) * value / Decimal(100)).to_integral_value(rounding=ROUND_FLOOR))
    return total - three, three


@dataclass(frozen=True)
class GenerationConfig:
    three_token_percent: Decimal = DEFAULT_THREE_TOKEN_PERCENT
    location_policy: str = "coverage_first"
    address_profile: str = "detailed"
    surname_min_codepoints: int = DEFAULT_SURNAME_MIN_CODEPOINTS
    generator_version: str = GENERATOR_VERSION

    def __post_init__(self) -> None:
        object.__setattr__(self, "three_token_percent", parse_three_token_percent(self.three_token_percent))
        if self.generator_version not in SUPPORTED_GENERATOR_VERSIONS:
            raise GenerationError("Config generator profile không được hỗ trợ.")
        if type(self.surname_min_codepoints) is not int or self.surname_min_codepoints <= 0:
            raise GenerationError("surname_min_codepoints phải là integer lớn hơn 0, không phải bool.")
        if self.generator_version == GENERATOR_VERSION and self.three_token_percent != 0:
            raise GenerationError("Profile v7 chỉ sinh tên hai phần; three_token_percent phải bằng 0.")
        if not isinstance(self.location_policy, str) or self.location_policy not in LOCATION_POLICIES:
            raise GenerationError("location_policy phải là coverage_first hoặc mueang_quota.")
        if not isinstance(self.address_profile, str) or self.address_profile not in ADDRESS_PROFILES:
            raise GenerationError("address_profile phải là compact hoặc detailed.")

    def to_dict(self) -> dict:
        result = {"requested_three_token_percent": _percent_text(self.three_token_percent),
                "name_quota_rule": NAME_QUOTA_RULE, "location_policy": self.location_policy,
                "mueang_target_share": MUEANG_CITY_TARGET_SHARE if self.location_policy == "mueang_quota" else None}
        # Frozen compact v6 batches retain their original context fingerprints.
        if self.address_profile == "detailed":
            result["address_profile"] = self.address_profile
            result["address_rendering_profile"] = DETAILED_ADDRESS_RENDERING_PROFILE
        if self.generator_version == GENERATOR_VERSION:
            result.update(name_quota_rule="n2=original_batch_count; n3=0",
                          surname_min_codepoints=self.surname_min_codepoints,
                          surname_length_metric=SURNAME_LENGTH_METRIC,
                          surname_max_consonants=MAX_DEFAULT_SURNAME_CONSONANTS,
                          surname_filter_profile=LONG_SURNAME_FILTER_PROFILE)
        return result


@dataclass(frozen=True)
class BatchMetadata:
    config: GenerationConfig
    original_count: int
    seed: int
    context_fingerprint: str

    def __post_init__(self) -> None:
        if (not isinstance(self.config, GenerationConfig) or type(self.original_count) is not int
                or self.original_count <= 0 or type(self.seed) is not int or self.seed < 0
                or not isinstance(self.context_fingerprint, str)
                or re.fullmatch(r"[0-9a-f]{64}", self.context_fingerprint) is None):
            raise GenerationError("Batch metadata sai kiểu/count/seed/fingerprint.")

    def to_dict(self) -> dict:
        two, three = name_quotas(self.original_count, self.config.three_token_percent)
        result = {**self.config.to_dict(), "original_batch_count": self.original_count,
                "initial_two_token_count": two, "initial_three_token_count": three,
                "deduplication_scope": "within_original_batch"}
        if self.config.generator_version == GENERATOR_VERSION:
            result["name_role_uses"] = {"given_name": self.original_count,
                                        "family_name": self.original_count, "additional_name": 0}
        return result

    @property
    def fingerprint(self) -> str:
        return sha256_text(f"{self.seed}:{self.context_fingerprint}:{self.original_count}")


def to_thai_digits(value: object) -> str:
    return str(value).translate(ASCII_TO_THAI_DIGITS)


def sha256_text(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def sha256_file(file_path: Path) -> str:
    digest = hashlib.sha256()
    try:
        with file_path.open("rb") as handle:
            for block in iter(lambda: handle.read(1024 * 1024), b""):
                digest.update(block)
    except OSError as error:
        raise GenerationError(f"Không thể đọc file {file_path}: {error}") from error
    return digest.hexdigest()


def seven_line_payload(lines: Sequence[str]) -> str:
    if len(lines) != LINES_PER_RECORD:
        raise GenerationError(
            f"Mỗi record phải có {LINES_PER_RECORD} dòng, nhận {len(lines)}."
        )
    for line_number, value in enumerate(lines, start=1):
        _validate_serialized_field(value, f"dòng {line_number}")
    return "\n".join(lines)


def address_block_sha256(lines: Sequence[str]) -> str:
    """Hash the seven-line block in the exact legacy consumer format."""
    return sha256_text(seven_line_payload(lines) + "\n")


def _load_json(path: Path, description: str) -> object:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as error:
        raise GenerationError(f"Không thể đọc {description} {path}: {error}") from error


def _parse_code(value: object, width: int, field_name: str) -> str:
    if isinstance(value, bool):
        raise GenerationError(f"{field_name} không được là boolean.")
    text = str(value).strip()
    if re.fullmatch(rf"[0-9]{{{width}}}", text) is None:
        raise GenerationError(
            f"{field_name} phải là đúng {width} chữ số, nhận {value!r}."
        )
    return text


def _catalog_text(value: object, field_name: str) -> str:
    if not isinstance(value, str):
        raise GenerationError(f"{field_name} phải là chuỗi.")
    if LINE_SEPARATOR_RE.search(value) or any(unicodedata.category(c).startswith("C") for c in value):
        raise GenerationError(f"{field_name} chứa ký tự điều khiển.")
    text = unicodedata.normalize("NFC", value.strip())
    if not text:
        raise GenerationError(f"{field_name} rỗng hoặc chứa ký tự điều khiển.")
    return text


def _validate_serialized_field(value: object, field_name: str) -> None:
    """Reject values that could turn a seven-item record into more lines."""
    if not isinstance(value, str):
        raise GenerationError(f"{field_name} phải là chuỗi.")
    if not value or value != value.strip() or value != unicodedata.normalize("NFC", value):
        raise GenerationError(
            f"{field_name} phải không rỗng, NFC và không có whitespace hai đầu."
        )
    if LINE_SEPARATOR_RE.search(value) or any(unicodedata.category(c).startswith("C") for c in value):
        raise GenerationError(f"{field_name} chứa ký tự tách dòng hoặc điều khiển.")


def _validate_thai_field(value: str, field_name: str, *, source_digits: bool = False) -> None:
    _validate_serialized_field(value, field_name)
    punctuation = " (),.-/" + ("0123456789" if source_digits else "")
    if any(not ("\u0e01" <= c <= "\u0e5b" or c in punctuation) for c in value):
        raise GenerationError(f"{field_name}: Latin/ký tự ngoài profile tiếng Thái.")
    if not any(c in THAI_CONSONANTS for c in value):
        raise GenerationError(f"{field_name} thiếu chữ Thái.")


@dataclass(frozen=True)
class AdminReference:
    provinces: Mapping[str, str]
    districts: Mapping[str, tuple[str, str]]
    subdistricts: Mapping[str, tuple[str, str]]
    source_sha256: str


def _validate_asset_manifest(
    asset_path: Path,
    manifest_path: Path,
    description: str,
) -> Mapping[str, object]:
    manifest = _load_json(manifest_path, f"manifest {description}")
    if not isinstance(manifest, dict):
        raise GenerationError(f"Manifest {description} phải là JSON object.")
    if manifest.get("asset") != asset_path.name:
        raise GenerationError(f"Manifest {description} không trỏ đến {asset_path.name}.")
    expected_hash = manifest.get("asset_sha256")
    actual_hash = sha256_file(asset_path)
    if not isinstance(expected_hash, str) or expected_hash != actual_hash:
        raise GenerationError(
            f"Checksum {description} không khớp manifest; không dùng asset chưa xác minh."
        )
    return manifest


def load_admin_reference(
    file_path: Path = ADMIN_REFERENCE_FILE,
    manifest_path: Path = ADMIN_REFERENCE_MANIFEST_FILE,
) -> AdminReference:
    _validate_asset_manifest(file_path, manifest_path, "tham chiếu hành chính")
    raw = _load_json(file_path, "tham chiếu hành chính")
    if (not isinstance(raw, dict) or type(raw.get("schema_version")) is not int
            or raw.get("schema_version") != 1):
        raise GenerationError("Tham chiếu hành chính phải dùng schema_version 1.")

    raw_provinces = raw.get("provinces")
    raw_districts = raw.get("districts")
    raw_subdistricts = raw.get("subdistricts")
    if not all(isinstance(value, dict) for value in (
        raw_provinces,
        raw_districts,
        raw_subdistricts,
    )):
        raise GenerationError("Tham chiếu hành chính thiếu index tỉnh/huyện/xã.")

    provinces: dict[str, str] = {}
    for code, name in raw_provinces.items():
        parsed_code = _parse_code(code, 2, "reference province code")
        parsed_name = _catalog_text(name, "reference province name")
        if parsed_code in provinces:
            raise GenerationError(f"Tham chiếu lặp provinceCode {parsed_code}.")
        provinces[parsed_code] = parsed_name

    districts: dict[str, tuple[str, str]] = {}
    for code, row in raw_districts.items():
        if not isinstance(row, dict):
            raise GenerationError(f"Reference district {code!r} không phải object.")
        parsed_code = _parse_code(code, 4, "reference district code")
        parent = _parse_code(row.get("province_code"), 2, "reference parent province")
        name = _catalog_text(row.get("name_th"), "reference district name")
        if not parsed_code.startswith(parent) or parent not in provinces:
            raise GenerationError(f"Reference district {parsed_code} sai parent province.")
        districts[parsed_code] = (parent, name)

    subdistricts: dict[str, tuple[str, str]] = {}
    for code, row in raw_subdistricts.items():
        if not isinstance(row, dict):
            raise GenerationError(f"Reference subdistrict {code!r} không phải object.")
        parsed_code = _parse_code(code, 6, "reference subdistrict code")
        parent = _parse_code(row.get("district_code"), 4, "reference parent district")
        name = _catalog_text(row.get("name_th"), "reference subdistrict name")
        if not parsed_code.startswith(parent) or parent not in districts:
            raise GenerationError(f"Reference subdistrict {parsed_code} sai parent district.")
        subdistricts[parsed_code] = (parent, name)

    if len(provinces) != 77 or len(districts) < 900 or len(subdistricts) < 7_000:
        raise GenerationError("Tham chiếu hành chính có coverage không đủ.")
    return AdminReference(
        provinces=MappingProxyType(provinces),
        districts=MappingProxyType(districts),
        subdistricts=MappingProxyType(subdistricts),
        source_sha256=sha256_file(file_path),
    )


@dataclass(frozen=True)
class Location:
    province_code: str
    province_en: str
    province_th: str
    district_code: str
    district_th: str
    subdistrict_code: str
    subdistrict_th: str
    postal_code: str

    @property
    def key(self) -> tuple[str, str, str, str]:
        return (
            self.province_code,
            self.district_code,
            self.subdistrict_code,
            self.postal_code,
        )

    @property
    def city_th(self) -> str:
        """Line 4 remains the actual Amphoe/Khet name from the catalog."""
        return self.district_th

    @property
    def address2_th(self) -> str:
        prefix = "แขวง" if self.province_code == "10" else "ตำบล"
        return f"{prefix} {self.subdistrict_th}"

    @property
    def is_mueang_city(self) -> bool:
        return (
            self.district_code == f"{self.province_code}01"
            and self.province_code not in NON_MUEANG_CAPITAL_PROVINCE_CODES
        )


@dataclass(frozen=True)
class LocationCatalog:
    """The pinned geography rows and the reference they were checked against."""

    locations: tuple[Location, ...]
    locations_by_subdistrict: Mapping[str, Location]
    reference: AdminReference
    source_sha256: str
    source_paths: tuple[Path, ...] = ()


def load_location_catalog(
    file_path: Path = GEOGRAPHY_FILE,
    admin_reference_file: Path = ADMIN_REFERENCE_FILE,
    admin_reference_manifest_file: Path = ADMIN_REFERENCE_MANIFEST_FILE,
    geography_manifest_file: Path = GEOGRAPHY_MANIFEST_FILE,
) -> LocationCatalog:
    _validate_asset_manifest(file_path, geography_manifest_file, "catalog địa lý/postal")
    reference = load_admin_reference(
        admin_reference_file,
        admin_reference_manifest_file,
    )
    raw = _load_json(file_path, "catalog địa lý")
    if not isinstance(raw, list):
        raise GenerationError("Catalog địa lý phải là JSON array.")

    locations_by_subdistrict: dict[str, Location] = {}
    province_names: dict[str, str] = {}
    district_values: dict[str, tuple[str, str]] = {}
    for row_number, row in enumerate(raw, start=1):
        if not isinstance(row, dict):
            raise GenerationError(f"Catalog row {row_number} không phải object.")
        try:
            province_code = _parse_code(row.get("provinceCode"), 2, "provinceCode")
            district_code = _parse_code(row.get("districtCode"), 4, "districtCode")
            subdistrict_code = _parse_code(
                row.get("subdistrictCode"), 6, "subdistrictCode"
            )
            postal_code = _parse_code(row.get("postalCode"), 5, "postalCode")
            location = Location(
                province_code=province_code,
                province_en=PROVINCE_EN_CANONICAL_BY_CODE.get(
                    province_code,
                    _catalog_text(row.get("provinceNameEn"), "provinceNameEn"),
                ),
                province_th=_catalog_text(row.get("provinceNameTh"), "provinceNameTh"),
                district_code=district_code,
                district_th=_catalog_text(row.get("districtNameTh"), "districtNameTh"),
                subdistrict_code=subdistrict_code,
                subdistrict_th=_catalog_text(
                    row.get("subdistrictNameTh"), "subdistrictNameTh"
                ),
                postal_code=postal_code,
            )
        except GenerationError as error:
            raise GenerationError(f"Catalog row {row_number}: {error}") from error

        if postal_code == "00000":
            raise GenerationError(
                f"Catalog row {row_number}: postalCode 00000 không được chấp nhận."
            )
        if not district_code.startswith(province_code):
            raise GenerationError(
                f"Catalog row {row_number}: districtCode không thuộc provinceCode."
            )
        if not subdistrict_code.startswith(district_code):
            raise GenerationError(
                f"Catalog row {row_number}: subdistrictCode không thuộc districtCode."
            )

        expected_province = reference.provinces.get(province_code)
        expected_district = reference.districts.get(district_code)
        expected_subdistrict = reference.subdistricts.get(subdistrict_code)
        if expected_province != location.province_th:
            raise GenerationError(
                f"Catalog row {row_number}: provinceCode/name không khớp tham chiếu."
            )
        if expected_district != (province_code, location.district_th):
            raise GenerationError(
                f"Catalog row {row_number}: districtCode/name không khớp tham chiếu."
            )
        if expected_subdistrict != (district_code, location.subdistrict_th):
            raise GenerationError(
                f"Catalog row {row_number}: subdistrictCode/name không khớp tham chiếu."
            )

        previous_province = province_names.setdefault(province_code, location.province_th)
        if previous_province != location.province_th:
            raise GenerationError(f"Catalog mâu thuẫn tên tỉnh {province_code}.")
        district_value = (province_code, location.district_th)
        previous_district = district_values.setdefault(district_code, district_value)
        if previous_district != district_value:
            raise GenerationError(f"Catalog mâu thuẫn tên/parent huyện {district_code}.")
        previous_location = locations_by_subdistrict.get(subdistrict_code)
        if previous_location is not None and previous_location != location:
            raise GenerationError(f"Catalog mâu thuẫn subdistrictCode {subdistrict_code}.")
        locations_by_subdistrict[subdistrict_code] = location

    if set(province_names) != set(reference.provinces):
        raise GenerationError("Tập provinceCode không khớp tham chiếu theo phiên bản.")
    if set(district_values) != set(reference.districts):
        raise GenerationError("Tập districtCode không khớp tham chiếu theo phiên bản.")
    if set(locations_by_subdistrict) != set(reference.subdistricts):
        raise GenerationError("Tập subdistrictCode không khớp tham chiếu theo phiên bản.")
    locations = tuple(
        sorted(locations_by_subdistrict.values(), key=lambda item: item.key)
    )
    return LocationCatalog(
        locations=locations,
        locations_by_subdistrict=MappingProxyType(locations_by_subdistrict),
        reference=reference,
        source_sha256=sha256_file(file_path),
        source_paths=(file_path, geography_manifest_file, admin_reference_file, admin_reference_manifest_file),
    )


def load_locations(
    file_path: Path = GEOGRAPHY_FILE,
    admin_reference_file: Path = ADMIN_REFERENCE_FILE,
    admin_reference_manifest_file: Path = ADMIN_REFERENCE_MANIFEST_FILE,
    geography_manifest_file: Path = GEOGRAPHY_MANIFEST_FILE,
) -> list[Location]:
    """Compatibility wrapper for callers that only need the location sequence."""
    return list(
        load_location_catalog(
            file_path,
            admin_reference_file,
            admin_reference_manifest_file,
            geography_manifest_file,
        ).locations
    )


@lru_cache(maxsize=1)
def _default_location_catalog() -> LocationCatalog:
    return load_location_catalog()


def location_rejection_reasons(
    location: object,
    location_catalog: LocationCatalog,
) -> tuple[str, ...]:
    """Check the full admin and postal mapping, not only its syntax."""
    if not isinstance(location, Location):
        return ("location_not_location",)
    if any(not isinstance(getattr(location, item.name), str) for item in fields(Location)):
        return ("invalid_location_field_type",)
    canonical = location_catalog.locations_by_subdistrict.get(
        location.subdistrict_code
    )
    if canonical is None:
        return ("unknown_subdistrict_code",)
    if canonical != location:
        return ("catalog_location_mismatch",)
    reference = location_catalog.reference
    if (
        reference.provinces.get(location.province_code) != location.province_th
        or reference.districts.get(location.district_code)
        != (location.province_code, location.district_th)
        or reference.subdistricts.get(location.subdistrict_code)
        != (location.district_code, location.subdistrict_th)
    ):
        return ("admin_reference_mismatch",)
    return ()


def _write_downloaded_asset(destination: Path, payload: bytes) -> None:
    destination.parent.mkdir(parents=True, exist_ok=True)
    descriptor, temporary_name = tempfile.mkstemp(
        prefix=f".{destination.name}.",
        suffix=".tmp",
        dir=destination.parent,
    )
    temporary_path = Path(temporary_name)
    try:
        with os.fdopen(descriptor, "wb") as handle:
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary_path, destination)
    except Exception:
        temporary_path.unlink(missing_ok=True)
        raise


def ensure_name_corpus(
    directory: Path = NAME_CORPUS_DIRECTORY,
) -> tuple[Path, ...]:
    paths: list[Path] = []
    for filename, expected_sha256, _ in NAME_CORPUS_ASSETS:
        destination = directory / filename
        if destination.is_file():
            actual_sha256 = sha256_file(destination)
            if actual_sha256 != expected_sha256:
                raise GenerationError(
                    f"Corpus tên đã tồn tại nhưng sai checksum: {destination}. "
                    "Không tự ghi đè file này."
                )
            paths.append(destination)
            continue
        if destination.exists():
            raise GenerationError(f"Đường dẫn corpus tên không phải file: {destination}")

        request = urllib.request.Request(
            NAME_CORPUS_BASE_URL + filename,
            headers={"User-Agent": "gen-thai-synthetic-data/3"},
        )
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                payload = response.read(NAME_CORPUS_DOWNLOAD_LIMIT + 1)
        except (OSError, urllib.error.URLError) as error:
            raise GenerationError(
                f"Không thể tải corpus tên đã khóa phiên bản {filename}: {error}"
            ) from error
        if len(payload) > NAME_CORPUS_DOWNLOAD_LIMIT:
            raise GenerationError(f"Corpus tên vượt giới hạn: {filename}")
        if hashlib.sha256(payload).hexdigest() != expected_sha256:
            raise GenerationError(f"Corpus tên tải về sai checksum: {filename}")
        try:
            _write_downloaded_asset(destination, payload)
        except OSError as error:
            raise GenerationError(
                f"Không thể lưu corpus tên {destination}: {error}"
            ) from error
        paths.append(destination)
    return tuple(paths)


def count_thai_consonants(value: str) -> int:
    return sum(character in THAI_CONSONANTS for character in value)


def _is_valid_thai_name_token_v5(value: str) -> bool:
    """Frozen syntax for reading supported v5 queues, never for v6 generation."""
    if not isinstance(value, str):
        return False
    normalized = unicodedata.normalize("NFC", value)
    if normalized != value or THAI_NAME_TOKEN_RE.fullmatch(value) is None:
        return False
    has_base = False
    has_consonant = False
    previous = None
    for character in value:
        if character in THAI_NAME_COMBINING_MARKS and character == previous:
            return False
        if character in THAI_CONSONANTS:
            has_base = True
            has_consonant = True
        elif character in THAI_INITIAL_NAME_CHARACTERS:
            has_base = True
        elif character in THAI_FOLLOWING_NAME_CHARACTERS:
            if not has_base:
                return False
            has_base = True
        elif character in THAI_NAME_COMBINING_MARKS:
            if not has_consonant:
                return False
        else:
            return False
        previous = character
    if not has_consonant:
        return False
    midpoint = len(value) // 2
    return not (
        len(value) >= 4
        and len(value) % 2 == 0
        and value[:midpoint] == value[midpoint:]
    )


def is_valid_thai_name_token(value: str) -> bool:
    """Conservative cluster syntax, not a dictionary or a legal-name review.

    Leading vowels must acquire their own consonant; marks attach to the most
    recent consonant, before spacing vowels. Compound vowels across consonants
    (เกียรติ, เกื้อ) and independent ฤ/ฦ remain possible.
    """
    if not isinstance(value, str) or value != unicodedata.normalize("NFC", value):
        return False
    if THAI_NAME_TOKEN_RE.fullmatch(value) is None:
        return False
    leading = frozenset("เแโใไ")
    upper = frozenset("ัิีึื็ํ")
    lower = frozenset("ฺุู")
    top = frozenset("่้๊๋์๎")
    pending_leading = False
    active_consonant = False
    independent = False
    has_base = False
    marks: set[str] = set()
    following = ""
    for character in value:
        if character in THAI_CONSONANTS:
            active_consonant, independent, has_base = True, False, True
            pending_leading, following, marks = False, "", set()
        elif character in leading:
            if pending_leading:
                return False
            pending_leading, active_consonant, independent = True, False, False
            following, marks = "", set()
        elif character in "ฤฦ":
            if pending_leading:
                return False
            active_consonant, independent, has_base = False, True, True
            following, marks = "", set()
        elif character in THAI_FOLLOWING_NAME_CHARACTERS:
            if pending_leading or not (active_consonant or independent or following):
                return False
            if character == "ๅ" and not independent:
                return False
            if character == "ำ" and marks.intersection(upper | lower):
                return False
            following += character
            if following not in ("ะ", "า", "ำ", "าะ", "ๅ"):
                return False
            active_consonant, independent = False, False
        elif character in upper | lower | top:
            if not active_consonant or pending_leading or character in marks:
                return False
            if character in upper | lower:
                if marks.intersection(top) or marks.intersection(upper | lower):
                    return False
            elif marks.intersection(top) or "็" in marks:
                return False
            marks.add(character)
        else:
            return False
    midpoint = len(value) // 2
    return has_base and not pending_leading and not (
        len(value) >= 4 and len(value) % 2 == 0 and value[:midpoint] == value[midpoint:]
    )


def _load_name_curation(directory: Path, asset_paths: Sequence[Path]) -> tuple[Mapping[str, frozenset[str]], str]:
    path = directory / NAME_CURATION_FILE.name
    digest = sha256_file(path)
    if digest != NAME_CURATION_SHA256:
        raise GenerationError("Checksum name curation không khớp quyết định đã pin.")
    raw = _load_json(path, "name curation")
    if (not isinstance(raw, dict) or type(raw.get("schema_version")) is not int
            or raw["schema_version"] != 1 or raw.get("version") != NAME_CURATION_VERSION
            or raw.get("filter_profile") != NAME_FILTER_PROFILE or not isinstance(raw.get("decisions"), list)):
        raise GenerationError("Name curation sai schema/version.")
    sources = {p.name: p for p in asset_paths}
    quarantine: defaultdict[str, set[str]] = defaultdict(set)
    for row in raw["decisions"]:
        if (not isinstance(row, dict) or row.get("decision") != "quarantine_pending_language_review"
                or not isinstance(row.get("token"), str) or type(row.get("source_line")) is not int
                or not isinstance(row.get("reason"), str) or not row["reason"]
                or row.get("language_reviewed") is not False or row.get("legal_name_verified") is not False):
            raise GenerationError("Name curation decision sai kiểu/phạm vi.")
        filename = row.get("source_asset")
        if not isinstance(filename, str) or filename not in sources:
            raise GenerationError("Name curation source_asset không có trong corpus.")
        source = sources[filename]
        lines = source.read_text(encoding="utf-8-sig").splitlines()
        line = row["source_line"]
        if (not 1 <= line <= len(lines) or lines[line - 1].strip() != row["token"]
                or row.get("source_sha256") != sha256_file(source)
                or row.get("source_url") != NAME_CORPUS_BASE_URL + filename
                or row["token"] in quarantine[filename]):
            raise GenerationError("Name curation token/line/source không khớp corpus đã pin.")
        try:
            date.fromisoformat(row["observed_on"])
        except (KeyError, TypeError, ValueError) as error:
            raise GenerationError("Name curation observed_on sai.") from error
        quarantine[filename].add(row["token"])
    return MappingProxyType({k: frozenset(v) for k, v in quarantine.items()}), digest


def _read_name_entries(
    path: Path,
    *,
    minimum_entries: int,
    blocked: frozenset[str] = frozenset(),
    max_consonants: int | None = None,
    token_validator: Callable[[str], bool] = is_valid_thai_name_token,
) -> tuple[str, ...]:
    try:
        raw_lines = path.read_text(encoding="utf-8-sig").splitlines()
    except (OSError, UnicodeDecodeError) as error:
        raise GenerationError(f"Không thể đọc corpus tên {path}: {error}") from error

    entries: list[str] = []
    seen: set[str] = set()
    for raw_line in raw_lines:
        value = unicodedata.normalize("NFC", raw_line.strip())
        if (
            value in blocked
            or value in seen
            or not token_validator(value)
            or (
                max_consonants is not None
                and count_thai_consonants(value) > max_consonants
            )
        ):
            continue
        seen.add(value)
        entries.append(value)
    if len(entries) < minimum_entries:
        raise GenerationError(
            f"Corpus {path.name} chỉ còn {len(entries):,} mục hợp lệ; "
            f"cần ít nhất {minimum_entries:,}."
        )
    return tuple(entries)


def _read_exact_two_token_surnames(
    path: Path,
    *,
    minimum_entries: int,
    token_validator: Callable[[str], bool] = is_valid_thai_name_token,
) -> tuple[str, ...]:
    """Keep only source surnames that are exactly two complete components."""
    try:
        raw_lines = path.read_text(encoding="utf-8-sig").splitlines()
    except (OSError, UnicodeDecodeError) as error:
        raise GenerationError(f"Không thể đọc corpus tên {path}: {error}") from error

    entries: list[str] = []
    seen: set[str] = set()
    for raw_line in raw_lines:
        value = unicodedata.normalize("NFC", " ".join(raw_line.split()))
        components = value.split(" ")
        if (
            len(components) != 2
            or value in seen
            or any(not token_validator(component) for component in components)
            or count_thai_consonants(value) > MAX_DEFAULT_SURNAME_CONSONANTS
        ):
            continue
        seen.add(value)
        entries.append(value)
    if len(entries) < minimum_entries:
        raise GenerationError(
            f"Corpus {path.name} chỉ còn {len(entries):,} họ đúng hai thành phần; "
            f"cần ít nhất {minimum_entries:,}."
        )
    return tuple(entries)


@dataclass(frozen=True)
class NameCorpus:
    first_names: tuple[str, ...]
    surnames: tuple[str, ...]
    exact_two_token_surnames: tuple[str, ...]
    source_sha256: str
    filter_counts: Mapping[str, Mapping[str, int]] | None = None
    source_paths: tuple[Path, ...] = ()
    curation_sha256: str | None = None
    filter_profile: str = NAME_FILTER_PROFILE


def load_name_corpus(
    directory: Path = NAME_CORPUS_DIRECTORY,
    *, generator_version: str = GENERATOR_VERSION,
) -> NameCorpus:
    if generator_version not in SUPPORTED_GENERATOR_VERSIONS:
        raise GenerationError("Name corpus profile không được hỗ trợ.")
    asset_paths = ensure_name_corpus(directory)
    legacy = generator_version == LEGACY_GENERATOR_VERSION
    token_validator = _is_valid_thai_name_token_v5 if legacy else is_valid_thai_name_token
    quarantine, curation_hash = ({}, None) if legacy else _load_name_curation(directory, asset_paths)
    asset_by_name = {path.name: path for path in asset_paths}
    minimum_by_name = {
        filename: minimum_entries
        for filename, _, minimum_entries in NAME_CORPUS_ASSETS
    }
    female_first_names = _read_name_entries(
        asset_by_name["female_names_th.txt"],
        minimum_entries=minimum_by_name["female_names_th.txt"],
        blocked=BLOCKED_FIRST_NAMES_TH | quarantine.get("female_names_th.txt", frozenset()),
        token_validator=token_validator,
    )
    male_first_names = _read_name_entries(
        asset_by_name["male_names_th.txt"],
        minimum_entries=minimum_by_name["male_names_th.txt"],
        blocked=BLOCKED_FIRST_NAMES_TH | quarantine.get("male_names_th.txt", frozenset()),
        token_validator=token_validator,
    )
    surnames = _read_name_entries(
        asset_by_name["family_names_th.txt"],
        minimum_entries=minimum_by_name["family_names_th.txt"],
        max_consonants=MAX_DEFAULT_SURNAME_CONSONANTS,
        blocked=quarantine.get("family_names_th.txt", frozenset()),
        token_validator=token_validator,
    )
    exact_two_token_surnames = _read_exact_two_token_surnames(
        asset_by_name["family_names_th.txt"],
        minimum_entries=0,
        token_validator=token_validator,
    )
    first_names = tuple(dict.fromkeys(female_first_names + male_first_names))
    if len(first_names) < 11_000:
        raise GenerationError(f"Corpus chỉ có {len(first_names):,} tên riêng duy nhất.")

    source_digest = hashlib.sha256()
    for path in asset_paths:
        source_digest.update(path.name.encode("utf-8"))
        source_digest.update(bytes.fromhex(sha256_file(path)))
    filter_counts = {}
    for path in asset_paths:
        counts = Counter()
        seen = set()
        for raw in path.read_text(encoding="utf-8-sig").splitlines():
            value = unicodedata.normalize("NFC", raw.strip())
            counts["raw"] += 1
            if value in seen:
                counts["duplicate"] += 1
            elif value in quarantine.get(path.name, frozenset()):
                counts["quarantined"] += 1
            elif path.name != "family_names_th.txt" and value in BLOCKED_FIRST_NAMES_TH:
                counts["blocked_title"] += 1
            elif not token_validator(value):
                counts["invalid_single_token"] += 1
            elif path.name == "family_names_th.txt" and count_thai_consonants(value) > MAX_DEFAULT_SURNAME_CONSONANTS:
                counts["surname_consonant_limit"] += 1
            else:
                counts["accepted"] += 1
                seen.add(value)
        filter_counts[path.name] = dict(counts)
    return NameCorpus(
        first_names=first_names,
        surnames=surnames,
        exact_two_token_surnames=exact_two_token_surnames,
        source_sha256=source_digest.hexdigest(),
        filter_counts=filter_counts,
        source_paths=asset_paths + (() if legacy else (directory / NAME_CURATION_FILE.name,)),
        curation_sha256=curation_hash,
        filter_profile="thai_token_syntax_v5" if legacy else NAME_FILTER_PROFILE,
    )


@dataclass(frozen=True)
class Village:
    subdistrict_code: str
    moo_number: int
    display_name: str | None
    canonical_name: str | None
    raw_source_label: str
    name_kind: str
    source_id: str
    source_kind: str
    aliases: tuple[str, ...] = ()
    source_variants: tuple[str, ...] = ()

    @property
    def name_th(self) -> str:
        """Compatibility display name; placeholders remain visibly noncanonical."""
        return self.display_name or self.raw_source_label

    @property
    def relation_evidence(self) -> str:
        if self.source_kind == "local_cross_checked":
            return VILLAGE_LOCAL_EVIDENCE
        return VILLAGE_SNAPSHOT_EVIDENCE


@dataclass(frozen=True)
class VillageCatalog:
    villages_by_subdistrict: Mapping[str, tuple[Village, ...]]
    relations: Mapping[tuple[str, int], Village]
    source_sha256: str
    source_snapshot_sha256: str
    local_override_sha256: str | None
    source_paths: tuple[Path, ...] = ()

    def for_location(self, location: Location) -> tuple[Village, ...]:
        return self.villages_by_subdistrict.get(location.subdistrict_code, ())

    def contains(self, village: Village, location: Location) -> bool:
        return (
            isinstance(village.subdistrict_code, str)
            and type(village.moo_number) is int
            and 1 <= village.moo_number <= 99
            and village.subdistrict_code == location.subdistrict_code
            and self.relations.get(
                (village.subdistrict_code, village.moo_number)
            )
            == village
        )


def _parse_strict_moo_number(value: object, field_name: str) -> int:
    if type(value) is not int:
        raise GenerationError(f"{field_name} phải là integer JSON, không phải bool/float/string.")
    if not 1 <= value <= 99:
        raise GenerationError(f"{field_name} ngoài [1,99].")
    return value


def _number_only_moo_label(value: str) -> int | None:
    match = re.fullmatch(r"(?:บ้าน\s*)?หมู่\s*(?:ที่\s*)?([0-9๐-๙]+)", value)
    if match is None:
        return None
    return int(match.group(1).translate(THAI_TO_ASCII_DIGITS))


def _load_local_village_overrides(
    file_path: Path,
    known_locations: Mapping[str, Location],
    manifest_path: Path = VILLAGE_LOCAL_OVERRIDE_MANIFEST_FILE,
) -> Mapping[tuple[str, int], tuple[str, tuple[str, ...]]]:
    manifest = _validate_asset_manifest(file_path, manifest_path, "local village override")
    raw = _load_json(file_path, "đối chiếu làng địa phương")
    if (
        not isinstance(raw, dict)
        or type(raw.get("schema_version")) is not int
        or raw.get("schema_version") != 1
        or not isinstance(raw.get("relations"), list)
        or not isinstance(raw.get("source"), dict)
    ):
        raise GenerationError("Đối chiếu làng địa phương phải dùng schema_version 1.")
    source = raw["source"]
    expected_source = manifest.get("reviewed_source")
    if (not isinstance(expected_source, dict) or source != expected_source
            or manifest.get("review_status") != "cross_checked_against_source_snapshot"
            or not isinstance(source.get("publisher"), str)
            or not source["publisher"].strip()
            or not isinstance(source.get("url"), str)
            or not source["url"].startswith("https://")):
        raise GenerationError("Local village source chưa được đối chiếu trong manifest.")
    try:
        date.fromisoformat(raw["retrieved_on"])
        if raw["retrieved_on"] != manifest["retrieved_on"]:
            raise ValueError("retrieved_on mismatch")
    except (KeyError, TypeError, ValueError) as error:
        raise GenerationError("Local village retrieved_on không hợp lệ.") from error
    evidence_name = manifest.get("source_snapshot_asset")
    if not isinstance(evidence_name, str) or Path(evidence_name).name != evidence_name:
        raise GenerationError("Local village source snapshot path không hợp lệ.")
    evidence_path = manifest_path.parent / evidence_name
    if sha256_file(evidence_path) != manifest.get("source_snapshot_sha256"):
        raise GenerationError("Local village source snapshot sai checksum.")
    evidence = _load_json(evidence_path, "local village source snapshot")
    if (not isinstance(evidence, dict) or evidence.get("source_url") != source["url"]
            or evidence.get("retrieved_on") != raw["retrieved_on"]
            or evidence.get("relations") != manifest.get("reviewed_relations")):
        raise GenerationError("Local village snapshot không khớp quan hệ đã review.")
    reviewed = manifest.get("reviewed_relations")
    if not isinstance(reviewed, list) or not reviewed:
        raise GenerationError("Local village thiếu scope quan hệ đã review.")
    allowed_relations = {(row["subdistrict_code"], row["moo_number"]): row["canonical_name"]
                         for row in reviewed if isinstance(row, dict)
                         and isinstance(row.get("subdistrict_code"), str)
                         and type(row.get("moo_number")) is int
                         and isinstance(row.get("canonical_name"), str)}
    if len(allowed_relations) != len(reviewed):
        raise GenerationError("Local village reviewed relations sai schema/trùng.")
    overrides: dict[tuple[str, int], tuple[str, tuple[str, ...]]] = {}
    for row_number, row in enumerate(raw["relations"], start=1):
        if not isinstance(row, dict):
            raise GenerationError(f"Local village row {row_number} không phải object.")
        try:
            subdistrict_code = _parse_code(
                row.get("subdistrict_code"), 6, "local village subdistrict_code"
            )
            moo_number = _parse_strict_moo_number(
                row.get("moo_number"), "local village moo_number"
            )
            canonical_name = _catalog_text(
                row.get("canonical_name"), "local village canonical_name"
            )
        except GenerationError as error:
            raise GenerationError(f"Local village row {row_number}: {error}") from error
        raw_variants = row.get("source_variants", [])
        if not isinstance(raw_variants, list):
            raise GenerationError(f"Local village row {row_number}: source_variants phải là list.")
        variants = tuple(
            _catalog_text(variant, "local village source_variant") for variant in raw_variants
        )
        for text in (canonical_name, *variants):
            _validate_thai_field(text, "local village label", source_digits=True)
        if _number_only_moo_label(canonical_name) is not None:
            raise GenerationError("Local village canonical_name không được là placeholder moo.")
        if subdistrict_code not in known_locations:
            raise GenerationError(
                f"Local village row {row_number}: subdistrictCode không có trong catalog."
            )
        key = (subdistrict_code, moo_number)
        if allowed_relations.get(key) != canonical_name:
            raise GenerationError("Local village relation ngoài scope hoặc sai canonical đã review.")
        if row.get("aliases", []) != []:
            raise GenerationError("Local village aliases cần nguồn riêng; chỉ giữ source_variants.")
        if key in overrides:
            raise GenerationError(
                f"Local village row {row_number}: relation subdistrict+moo bị lặp."
            )
        overrides[key] = (canonical_name, tuple(dict.fromkeys(variants)))
    if set(overrides) != set(allowed_relations):
        raise GenerationError("Local village thiếu quan hệ trong scope đã review.")
    return overrides


def load_village_catalog(
    file_path: Path = VILLAGE_CATALOG_FILE,
    manifest_path: Path = VILLAGE_CATALOG_MANIFEST_FILE,
    locations: Sequence[Location] | None = None,
    local_override_path: Path | None = VILLAGE_LOCAL_OVERRIDE_FILE,
    local_override_manifest_path: Path = VILLAGE_LOCAL_OVERRIDE_MANIFEST_FILE,
) -> VillageCatalog:
    _validate_asset_manifest(file_path, manifest_path, "catalog làng/หมู่")
    raw = _load_json(file_path, "catalog làng/หมู่")
    if (
        not isinstance(raw, dict)
        or type(raw.get("schema_version")) is not int
        or raw.get("schema_version") != 1
        or not isinstance(raw.get("villages"), list)
    ):
        raise GenerationError("Catalog làng/หมู่ phải dùng schema_version 1.")

    known_locations = {
        location.subdistrict_code: location
        for location in (
            _default_location_catalog().locations if locations is None else locations
        )
    }
    relations: dict[tuple[str, int], Village] = {}
    for row_number, row in enumerate(raw["villages"], start=1):
        if not isinstance(row, dict):
            raise GenerationError(f"Village row {row_number} không phải object.")
        try:
            subdistrict_code = _parse_code(
                row.get("subdistrict_code"), 6, "village subdistrict_code"
            )
            moo_number = _parse_strict_moo_number(row.get("moo_number"), "village moo_number")
            raw_source_label = _catalog_text(row.get("name_th"), "village name_th")
            source_id = _parse_code(row.get("source_id"), 8, "village source_id")
        except GenerationError as error:
            raise GenerationError(f"Village row {row_number}: {error}") from error
        _validate_thai_field(raw_source_label, "village name", source_digits=True)
        if subdistrict_code not in known_locations:
            raise GenerationError(
                f"Village row {row_number}: subdistrictCode không có trong catalog."
            )
        expected_source_id = f"{subdistrict_code}{moo_number:02d}"
        if source_id != expected_source_id:
            raise GenerationError(
                f"Village row {row_number}: source_id không khớp subdistrict+moo."
            )
        placeholder_moo = _number_only_moo_label(raw_source_label)
        if placeholder_moo is not None and placeholder_moo != moo_number:
            raise GenerationError(
                f"Village row {row_number}: placeholder moo không khớp moo_number."
            )
        village = Village(
            subdistrict_code=subdistrict_code,
            moo_number=moo_number,
            display_name=None if placeholder_moo is not None else raw_source_label,
            canonical_name=None,
            raw_source_label=raw_source_label,
            name_kind=(
                "number_only_label"
                if placeholder_moo is not None
                else "source_snapshot_name"
            ),
            source_id=source_id,
            source_kind="source_snapshot",
        )
        relation_key = (subdistrict_code, moo_number)
        if relation_key in relations:
            raise GenerationError(
                f"Village row {row_number}: quan hệ subdistrict+moo không đơn nghĩa."
            )
        relations[relation_key] = village

    if len(relations) < 50_000:
        raise GenerationError("Catalog làng/หมู่ có coverage không đủ.")
    local_override_sha256: str | None = None
    if local_override_path is not None:
        overrides = _load_local_village_overrides(local_override_path, known_locations, local_override_manifest_path)
        local_override_sha256 = sha256_file(local_override_path)
        for (subdistrict_code, moo_number), (canonical_name, variants) in overrides.items():
            previous = relations.get((subdistrict_code, moo_number))
            if any(previous is None or variant != previous.raw_source_label for variant in variants):
                raise GenerationError("Local village source_variant không khớp snapshot gốc.")
            relations[(subdistrict_code, moo_number)] = Village(
                subdistrict_code=subdistrict_code,
                moo_number=moo_number,
                display_name=canonical_name,
                canonical_name=canonical_name,
                raw_source_label=canonical_name if previous is None else previous.raw_source_label,
                name_kind="locally_cross_checked_canonical",
                source_id=f"local-cross-check:{subdistrict_code}:{moo_number:02d}",
                source_kind="local_cross_checked",
                source_variants=variants,
            )
    by_subdistrict: defaultdict[str, list[Village]] = defaultdict(list)
    for village in relations.values():
        by_subdistrict[village.subdistrict_code].append(village)
    normalized_by_subdistrict = {
        code: tuple(sorted(values, key=lambda item: (item.moo_number, item.name_th)))
        for code, values in by_subdistrict.items()
    }
    source_snapshot_sha256 = sha256_file(file_path)
    combined_source_sha256 = sha256_text(
        source_snapshot_sha256 + ("" if local_override_sha256 is None else local_override_sha256)
    )
    return VillageCatalog(
        villages_by_subdistrict=MappingProxyType(normalized_by_subdistrict),
        relations=MappingProxyType(relations),
        source_sha256=combined_source_sha256,
        source_snapshot_sha256=source_snapshot_sha256,
        local_override_sha256=local_override_sha256,
        source_paths=(file_path, manifest_path) + (() if local_override_path is None else (
            local_override_path, local_override_manifest_path,
            local_override_manifest_path.parent / _load_json(local_override_manifest_path, "override manifest")["source_snapshot_asset"],
        )),
    )


@lru_cache(maxsize=1)
def _default_village_catalog() -> VillageCatalog:
    return load_village_catalog()


T = TypeVar("T")


def build_cycle_schedule(items: Sequence[T], total: int, rng: random.Random) -> list[T]:
    if total < 0:
        raise GenerationError("total không được âm.")
    if total and not items:
        raise GenerationError("Không có dữ liệu để tạo schedule.")
    schedule: list[T] = []
    while len(schedule) < total:
        cycle = list(items)
        rng.shuffle(cycle)
        schedule.extend(cycle[: total - len(schedule)])
    return schedule


def _province_balanced_schedule(
    locations: Sequence[Location],
    total: int,
    rng: random.Random,
) -> list[Location]:
    if total < 0:
        raise GenerationError("total không được âm.")
    if total and not locations:
        raise GenerationError("Không có location để tạo schedule.")
    schedule: list[Location] = []
    while len(schedule) < total:
        groups: defaultdict[str, list[Location]] = defaultdict(list)
        for location in locations:
            groups[location.province_code].append(location)
        for group in groups.values():
            rng.shuffle(group)

        active = list(groups)
        rng.shuffle(active)
        while active and len(schedule) < total:
            next_active: list[str] = []
            for province_code in active:
                if len(schedule) >= total:
                    break
                schedule.append(groups[province_code].pop())
                if groups[province_code]:
                    next_active.append(province_code)
            rng.shuffle(next_active)
            active = next_active
    return schedule


def build_location_schedule(
    locations: Sequence[Location],
    total: int,
    rng: random.Random,
    policy: str = "coverage_first",
) -> list[Location]:
    """Province then district coverage, exhausting subdistricts in each cycle."""
    if type(total) is not int or total < 0:
        raise GenerationError("total phải là integer không âm.")
    GenerationConfig(location_policy=policy)
    if total and not locations:
        raise GenerationError("Không có location để tạo schedule.")
    if len({item.subdistrict_code for item in locations}) != len(locations):
        raise GenerationError("Location pool lặp mã xã.")
    if policy == "mueang_quota":
        return _mueang_quota_schedule(locations, total, rng)
    schedule: list[Location] = []
    while len(schedule) < total:
        by_district: defaultdict[str, list[Location]] = defaultdict(list)
        by_province: defaultdict[str, list[str]] = defaultdict(list)
        for item in locations:
            by_district[item.district_code].append(item)
        for code, items in by_district.items():
            rng.shuffle(items)
            by_province[items[0].province_code].append(code)
        provinces = list(by_province)
        rng.shuffle(provinces)
        cycle: list[Location] = []
        used_districts: set[str] = set()
        for province in provinces:
            district = rng.choice(by_province[province])
            cycle.append(by_district[district].pop())
            used_districts.add(district)
        unseen_districts = [code for code in by_district if code not in used_districts]
        rng.shuffle(unseen_districts)
        cycle.extend(by_district[code].pop() for code in unseen_districts)
        rest = [item for items in by_district.values() for item in items]
        rng.shuffle(rest)
        cycle.extend(rest)
        schedule.extend(cycle[:total - len(schedule)])
    return schedule


def _mueang_quota_schedule(
    locations: Sequence[Location],
    total: int,
    rng: random.Random,
) -> list[Location]:
    """Legacy exact Mueang quota; explicitly trades off catalog coverage.

    A full province prefix is guaranteed only when total is at least 77. The
    prefix itself is intentionally mixed rather than being almost all Mueang.
    """
    if total < 0:
        raise GenerationError("total không được âm.")
    if total and not locations:
        raise GenerationError("Không có location để tạo schedule.")
    if not 0.0 <= MUEANG_CITY_TARGET_SHARE <= 1.0:
        raise GenerationError("MUEANG_CITY_TARGET_SHARE phải nằm trong [0, 1].")
    if total == 0:
        return []

    province_codes = sorted({location.province_code for location in locations})
    mueang_locations = [location for location in locations if location.is_mueang_city]
    other_locations = [location for location in locations if not location.is_mueang_city]
    target_mueang_count = round(total * MUEANG_CITY_TARGET_SHARE)
    target_other_count = total - target_mueang_count
    if target_mueang_count and not mueang_locations:
        raise GenerationError("Không có location Mueang để đạt tỷ lệ yêu cầu.")
    if target_other_count and not other_locations:
        raise GenerationError("Không có location non-Mueang để đạt tỷ lệ yêu cầu.")

    schedule: list[Location] = []
    used_subdistricts: set[str] = set()
    if total >= len(province_codes):
        mueang_by_province: defaultdict[str, list[Location]] = defaultdict(list)
        other_by_province: defaultdict[str, list[Location]] = defaultdict(list)
        for location in mueang_locations:
            mueang_by_province[location.province_code].append(location)
        for location in other_locations:
            other_by_province[location.province_code].append(location)
        if any(not other_by_province[code] for code in province_codes):
            raise GenerationError("Có tỉnh không có location non-Mueang cho coverage prefix.")

        # Keep the first full province pass close to the overall Mueang share.
        prefix_target = min(
            target_mueang_count,
            round(len(province_codes) * MUEANG_CITY_TARGET_SHARE),
        )
        eligible_mueang_provinces = [
            code for code in province_codes if mueang_by_province[code]
        ]
        if prefix_target > len(eligible_mueang_provinces):
            raise GenerationError("Không đủ tỉnh có Mueang cho coverage prefix.")
        rng.shuffle(eligible_mueang_provinces)
        prefix_mueang_provinces = set(
            eligible_mueang_provinces[:prefix_target]
        )
        prefix_codes = list(province_codes)
        rng.shuffle(prefix_codes)
        for province_code in prefix_codes:
            pool = (
                mueang_by_province[province_code]
                if province_code in prefix_mueang_provinces
                else other_by_province[province_code]
            )
            selected = rng.choice(pool)
            schedule.append(selected)
            used_subdistricts.add(selected.subdistrict_code)
        rng.shuffle(schedule)

    current_mueang_count = sum(location.is_mueang_city for location in schedule)
    remaining_mueang_count = target_mueang_count - current_mueang_count
    remaining_other_count = target_other_count - (len(schedule) - current_mueang_count)
    if remaining_mueang_count < 0 or remaining_other_count < 0:
        raise GenerationError("Coverage prefix vượt quota Mueang.")

    remaining_mueang = [
        location
        for location in mueang_locations
        if location.subdistrict_code not in used_subdistricts
    ]
    remaining_other = [
        location
        for location in other_locations
        if location.subdistrict_code not in used_subdistricts
    ]
    if remaining_mueang_count and not remaining_mueang:
        remaining_mueang = mueang_locations
    if remaining_other_count and not remaining_other:
        remaining_other = other_locations
    extras = _province_balanced_schedule(
        remaining_mueang,
        remaining_mueang_count,
        rng,
    )
    extras.extend(
        _province_balanced_schedule(
            remaining_other,
            remaining_other_count,
            rng,
        )
    )
    rng.shuffle(extras)
    schedule.extend(extras)
    if len(schedule) != total:
        raise GenerationError("Location schedule không đủ số record yêu cầu.")
    return schedule


def long_surname_pool(corpus: NameCorpus,
                      minimum: int = DEFAULT_SURNAME_MIN_CODEPOINTS) -> tuple[str, ...]:
    """Derive intact single source tokens; never pad, concatenate or rewrite them."""
    if type(minimum) is not int or minimum <= 0:
        raise GenerationError("surname_min_codepoints phải là integer lớn hơn 0, không phải bool.")
    if not isinstance(corpus, NameCorpus):
        raise GenerationError("Name pool phải thuộc NameCorpus.")
    for pool in (corpus.first_names, corpus.surnames):
        if (not isinstance(pool, (tuple, list))
                or any(not is_valid_thai_name_token(token)
                       or unicodedata.normalize("NFC", token) != token for token in pool)
                or len(set(pool)) != len(pool)):
            raise GenerationError("Name pool phải chứa token NFC hợp lệ, không trùng.")
    family = tuple(token for token in corpus.surnames
                   if len(token) >= minimum
                   and count_thai_consonants(token) <= MAX_DEFAULT_SURNAME_CONSONANTS)
    if not corpus.first_names or not family:
        raise GenerationError(
            f"Pool họ dài rỗng hoặc thiếu tên riêng: cần ít nhất {minimum} NFC codepoints "
            f"và tối đa {MAX_DEFAULT_SURNAME_CONSONANTS} phụ âm; không fallback họ ngắn."
        )
    return family


def build_name_schedule(
    total: int,
    rng: random.Random,
    name_corpus: NameCorpus,
    three_token_percent: object = DEFAULT_THREE_TOKEN_PERCENT,
    *, surname_min_codepoints: int = DEFAULT_SURNAME_MIN_CODEPOINTS,
) -> list[tuple[str, str, str]]:
    """Two intact tokens, independently shuffled role cycles, bounded repair."""
    if type(total) is not int or total < 0:
        raise GenerationError("total phải là integer không âm.")
    config = GenerationConfig(three_token_percent, surname_min_codepoints=surname_min_codepoints)
    given = name_corpus.first_names
    family = long_surname_pool(name_corpus, config.surname_min_codepoints)
    k, m = len(given), len(family)
    overlap = len(set(given).intersection(family))
    capacity = k * m - overlap
    if total > capacity:
        raise GenerationError(
            f"Không thể tạo {total:,} tên hai phần duy nhất; capacity K*M-O={capacity:,} "
            f"(given={k:,}, long_surname={m:,}, overlap={overlap:,})."
        )
    if total == 0:
        return []
    role_seed = rng.getrandbits(128)
    for attempt in range(64):
        first = build_cycle_schedule(given, total, random.Random(
            derived_seed(role_seed, f"{NAME_PROFILE}:first:{attempt}")))
        surname = build_cycle_schedule(family, total, random.Random(
            derived_seed(role_seed, f"{NAME_PROFILE}:family:{attempt}")))
        used: set[tuple[str, str]] = set()

        def valid_pair(index: int, token: str) -> bool:
            return token != first[index] and (first[index], token) not in used

        repaired = True
        for index in range(total):
            if not valid_pair(index, surname[index]):
                start = (index // m) * m
                end = min(start + m, total)
                for swap_index in range(start, end):
                    if swap_index == index or surname[swap_index] == surname[index]:
                        continue
                    previous = (first[swap_index], surname[swap_index])
                    if swap_index < index:
                        used.remove(previous)
                    can_swap = (valid_pair(index, surname[swap_index])
                                and valid_pair(swap_index, surname[index]))
                    if can_swap:
                        surname[index], surname[swap_index] = surname[swap_index], surname[index]
                    if swap_index < index:
                        used.add((first[swap_index], surname[swap_index]))
                    if can_swap:
                        break
                else:
                    repaired = False
                    break
            used.add((first[index], surname[index]))
        if repaired:
            schedule = [(first_name, "", family_name)
                        for first_name, family_name in zip(first, surname)]
            validate_name_diversity(schedule, name_corpus,
                                    surname_min_codepoints=config.surname_min_codepoints)
            return schedule
    raise GenerationError(
        "Không tìm được schedule cân bằng trong giới hạn 64 lần repair; "
        "giảm count hoặc mở rộng pool có nguồn (capacity không bảo đảm cân bằng)."
    )


def validate_name_diversity(schedule: Sequence[tuple[str, str, str]], corpus: NameCorpus,
                            three_token_percent: object = DEFAULT_THREE_TOKEN_PERCENT, *,
                            surname_min_codepoints: int = DEFAULT_SURNAME_MIN_CODEPOINTS,
                            generator_version: str = GENERATOR_VERSION) -> None:
    if generator_version not in SUPPORTED_GENERATOR_VERSIONS:
        raise GenerationError("Name diversity profile không được hỗ trợ.")
    if generator_version == GENERATOR_VERSION:
        GenerationConfig(three_token_percent, surname_min_codepoints=surname_min_codepoints)
    family_tokens = (long_surname_pool(corpus, surname_min_codepoints)
              if generator_version == GENERATOR_VERSION else corpus.surnames)
    expected_two, expected_three = name_quotas(len(schedule), three_token_percent)
    if any(len(row) != 3 for row in schedule):
        raise GenerationError("Name schedule phải có ba field nội bộ.")
    first_values: list[str] = []
    additional_values: list[str] = []
    family_values: list[str] = []
    full_names: set[tuple[str, ...]] = set()
    token_counts = Counter()
    first_pool = set(corpus.first_names)
    family_pool = set(family_tokens)
    for first, additional, family in schedule:
        components = (first, family) if additional == "" else (first, additional, family)
        if (
            first not in first_pool
            or family not in family_pool
            or (additional != "" and additional not in first_pool)
            or len(set(components)) != len(components)
            or components in full_names
        ):
            raise GenerationError("Tên bị trùng, trùng token hoặc nằm ngoài pool.")
        full_names.add(components)
        token_counts[len(components)] += 1
        first_values.append(first)
        family_values.append(family)
        if additional:
            additional_values.append(additional)
    if set(token_counts) - {2, 3} or token_counts[2] != expected_two or token_counts[3] != expected_three:
        raise GenerationError(f"Quota tên sai: cần {expected_two} hai phần / {expected_three} ba phần.")

    for label, values, pool in (
        ("given_name", first_values, corpus.first_names),
        ("additional_name", additional_values, corpus.first_names),
        ("family_name", family_values, family_tokens),
    ):
        counts = Counter(values)
        if not values:
            continue
        if not pool or not set(counts).issubset(pool):
            raise GenerationError("Name schedule ngoài pool hoặc pool rỗng.")
        q, r = divmod(len(values), len(pool))
        if (len(counts) != min(len(values), len(pool))
                or any(count not in (q, q + bool(r)) for count in counts.values())):
            raise GenerationError(f"Phân bố {label} không tối đa đa dạng.")
        for start in range(0, len(values), len(pool)):
            cycle = values[start:start + len(pool)]
            if len(set(cycle)) != len(cycle):
                raise GenerationError(f"{label} lặp trước khi dùng hết pool.")


def derived_seed(seed: int, label: str) -> int:
    material = f"{seed}:{label}".encode("utf-8")
    return int.from_bytes(hashlib.sha256(material).digest()[:8], "big")


@dataclass(frozen=True)
class SyntheticSite:
    site_id: str
    site_number: int
    house_number: str
    total_floors: int
    units_per_floor: int


class SyntheticSiteRegistry:
    """Keeps stable geometry for the explicitly synthetic low-rise site model."""

    def __init__(self) -> None:
        self._sites: dict[str, SyntheticSite] = {}

    def get(self, location: Location, site_number: int) -> SyntheticSite:
        if not _is_int_in_range(site_number, 1, 999):
            raise GenerationError("site_number phải nằm trong [1,999].")
        site_id = f"synthetic-site-{location.subdistrict_code}-{site_number:03d}"
        existing = self._sites.get(site_id)
        if existing is not None:
            return existing
        digest = hashlib.sha256(site_id.encode("ascii")).digest()
        entropy = int.from_bytes(digest[:8], "big")
        site = SyntheticSite(
            site_id=site_id,
            site_number=site_number,
            house_number=_house_number_from_entropy(entropy),
            total_floors=2 + (entropy >> 14) % 5,
            units_per_floor=4 + (entropy >> 28) % 9,
        )
        self._sites[site_id] = site
        return site


def _house_number_from_entropy(entropy: int) -> str:
    """A test-data profile, not a claim about local delivery data."""
    selector = entropy % 10_000
    if selector < 6_500:
        number = 1 + (entropy >> 8) % 299
    elif selector < 9_500:
        number = 300 + (entropy >> 8) % 700
    elif selector < 9_950:
        number = 1_000 + (entropy >> 8) % 2_000
    else:
        number = 3_000 + (entropy >> 8) % 3_000
    if (entropy >> 24) % 100 < 14:
        return f"{number}/{1 + (entropy >> 40) % 99}"
    return str(number)


def generate_house_number(rng: random.Random) -> str:
    selector = rng.randrange(10_000)
    if selector < 6_500:
        number = rng.randint(1, 299)
    elif selector < 9_500:
        number = rng.randint(300, 999)
    elif selector < 9_950:
        number = rng.randint(1_000, 2_999)
    else:
        number = rng.randint(3_000, 5_999)
    if rng.randrange(100) < 14:
        return f"{number}/{rng.randint(1, 99)}"
    return str(number)


def format_room_number(floor: int, unit_index: int, units_per_floor: int) -> str:
    if not (
        _is_int_in_range(floor, 1, 99)
        and _is_int_in_range(unit_index, 1, 99)
        and _is_int_in_range(units_per_floor, 1, 99)
        and unit_index <= units_per_floor
    ):
        raise GenerationError("Room geometry không hợp lệ.")
    return f"{floor}{unit_index:02d}"


def _is_int_in_range(value: object, minimum: int, maximum: int) -> bool:
    return type(value) is int and minimum <= value <= maximum


def parse_house_number(value: object) -> tuple[int, int | None]:
    if not isinstance(value, str) or HOUSE_NUMBER_VALUE_RE.fullmatch(value) is None:
        raise GenerationError("invalid_house_number")
    parts = value.split("/")
    main, branch = int(parts[0]), int(parts[1]) if len(parts) == 2 else None
    if main > 5999 or (branch is not None and branch > 99):
        raise GenerationError("house_number_outside_synthetic_profile")
    return main, branch


@dataclass(frozen=True)
class AddressMetadata:
    pattern: str
    house_number: str
    address_evidence: str
    house_number_profile: str = HOUSE_NUMBER_PROFILE
    village: Village | None = None
    site_id: str | None = None
    site_number: int | None = None
    floor: int | None = None
    total_floors: int | None = None
    unit_index: int | None = None
    units_per_floor: int | None = None
    room: str | None = None

    @property
    def detail_level(self) -> str:
        return "source_moo_detail_delivery_unknown" if self.village else "reduced_detail_source_unknown"


@dataclass(frozen=True)
class AddressCandidate:
    address1: str
    metadata: AddressMetadata


def format_address2(location: Location, address_profile: str = "compact") -> str:
    if not isinstance(address_profile, str) or address_profile not in ADDRESS_PROFILES:
        raise GenerationError("address_profile phải là compact hoặc detailed.")
    if address_profile == "compact":
        return location.address2_th
    if location.province_code == "10":
        return f"{location.address2_th} เขต {location.district_th} {location.province_th}"
    return f"{location.address2_th} อำเภอ {location.district_th} จังหวัด {location.province_th}"


def format_address1(metadata: AddressMetadata, location: Location | None = None,
                    *, address_profile: str = "compact") -> str:
    if not isinstance(address_profile, str) or address_profile not in ADDRESS_PROFILES:
        raise GenerationError("address_profile phải là compact hoặc detailed.")
    if address_profile == "detailed" and not isinstance(location, Location):
        raise GenerationError("Detailed Address1 cần Location đã kiểm.")
    if not isinstance(metadata.house_number, str):
        raise GenerationError("house_number phải là chuỗi.")
    house = to_thai_digits(metadata.house_number)
    if metadata.pattern == "H1_SYNTHETIC_HOUSE":
        base = f"บ้านเลขที่ {house}"
    elif metadata.pattern == "V1_VERIFIED_MOO_RELATION":
        if metadata.village is None:
            raise GenerationError("Moo pattern thiếu village metadata.")
        moo_label = "หมู่ที่" if address_profile == "detailed" else "หมู่"
        base = f"บ้านเลขที่ {house}, {moo_label} {to_thai_digits(metadata.village.moo_number)}"
        if metadata.village.display_name is not None:
            base += f", {to_thai_digits(metadata.village.display_name)}"
    elif metadata.pattern == "B1_SYNTHETIC_BUILDING":
        if (
            metadata.room is None
            or metadata.floor is None
            or metadata.site_number is None
        ):
            raise GenerationError("Building pattern thiếu geometry metadata.")
        room_label = "ห้องเลขที่" if address_profile == "detailed" else "ห้อง"
        floor_label = "ชั้นที่" if address_profile == "detailed" else "ชั้น"
        base = (
            f"{room_label} {to_thai_digits(metadata.room)}, "
            f"{floor_label} {to_thai_digits(metadata.floor)}, "
            f"อาคารพักอาศัย {to_thai_digits(metadata.site_number)}, "
            f"บ้านเลขที่ {house}"
        )
    else:
        raise GenerationError(f"Address pattern không hỗ trợ: {metadata.pattern}")
    return base if address_profile == "compact" else f"{base}, {format_address2(location, address_profile)}"


def choose_address_pattern(
    location: Location,
    village_catalog: VillageCatalog,
    rng: random.Random,
) -> str:
    """The test profile always retains available source Moo detail."""
    if village_catalog.for_location(location):
        return "V1_VERIFIED_MOO_RELATION"
    return "H1_SYNTHETIC_HOUSE" if rng.random() < 0.85 else "B1_SYNTHETIC_BUILDING"


class VillageCycleSchedule:
    """Peek is stable during retries. Commit only the accepted relation."""

    def __init__(self, catalog: VillageCatalog, seed: int) -> None:
        self.catalog = catalog
        self.seed = _effective_seed(seed)
        self._cycles: dict[str, list[Village]] = {}
        self._cursors: Counter[str] = Counter()
        self._cycle_numbers: dict[str, int] = {}

    def peek(self, location: Location) -> Village:
        code = location.subdistrict_code
        pool = self.catalog.for_location(location)
        if not pool:
            raise GenerationError(f"Không có village relation cho {code}.")
        cursor = self._cursors[code]
        offset = cursor % len(pool)
        if self._cycle_numbers.get(code) != cursor // len(pool):
            cycle = list(pool)
            random.Random(derived_seed(self.seed, f"villages:{code}:cycle:{cursor // len(pool)}")).shuffle(cycle)
            self._cycles[code] = cycle
            self._cycle_numbers[code] = cursor // len(pool)
        return self._cycles[code][offset]

    def commit(self, location: Location, village: Village) -> None:
        if not isinstance(village, Village) or not self.catalog.contains(village, location) or village != self.peek(location):
            raise GenerationError("Village cursor commit không khớp quan hệ đang chờ.")
        self._cursors[location.subdistrict_code] += 1


def generate_address_candidate(
    location: Location,
    village_catalog: VillageCatalog,
    site_registry: SyntheticSiteRegistry,
    rng: random.Random,
    village_schedule: VillageCycleSchedule | None = None,
    *, address_profile: str = "compact",
) -> AddressCandidate:
    pattern = choose_address_pattern(location, village_catalog, rng)
    if pattern == "V1_VERIFIED_MOO_RELATION":
        # A standalone candidate has no accepted-record cursor. Batch generation
        # always supplies its persistent per-subdistrict schedule.
        schedule = village_schedule or VillageCycleSchedule(village_catalog, rng.getrandbits(64))
        village = schedule.peek(location)
        metadata = AddressMetadata(
            pattern=pattern,
            house_number=generate_house_number(rng),
            address_evidence=village.relation_evidence,
            village=village,
        )
    elif pattern == "H1_SYNTHETIC_HOUSE":
        metadata = AddressMetadata(
            pattern=pattern,
            house_number=generate_house_number(rng),
            address_evidence=HOUSE_EVIDENCE,
        )
    elif pattern == "B1_SYNTHETIC_BUILDING":
        site = site_registry.get(location, rng.randint(1, 999))
        floor = rng.randint(1, site.total_floors)
        unit_index = rng.randint(1, site.units_per_floor)
        metadata = AddressMetadata(
            pattern=pattern,
            house_number=site.house_number,
            address_evidence=SITE_EVIDENCE,
            site_id=site.site_id,
            site_number=site.site_number,
            floor=floor,
            total_floors=site.total_floors,
            unit_index=unit_index,
            units_per_floor=site.units_per_floor,
            room=format_room_number(floor, unit_index, site.units_per_floor),
        )
    else:
        raise GenerationError(f"Address pattern không hỗ trợ: {pattern}")
    return AddressCandidate(format_address1(metadata, location, address_profile=address_profile), metadata)


def candidate_hard_rejection_reasons(
    location: Location,
    candidate: AddressCandidate,
    village_catalog: VillageCatalog,
    site_registry: SyntheticSiteRegistry | None = None,
    *, generator_version: str = GENERATOR_VERSION,
    address_profile: str = "compact",
) -> tuple[str, ...]:
    """Validate semantic fields; do not infer validity from text substrings."""
    if not isinstance(location, Location):
        return ("invalid_location",)
    if any(not isinstance(getattr(location, item.name), str) for item in fields(Location)):
        return ("invalid_location_field_type",)
    if not isinstance(candidate, AddressCandidate):
        return ("invalid_candidate",)
    metadata = candidate.metadata
    if not isinstance(metadata, AddressMetadata):
        return ("invalid_address_metadata",)
    reasons: list[str] = []
    if (not isinstance(address_profile, str) or address_profile not in ADDRESS_PROFILES
            or generator_version == LEGACY_GENERATOR_VERSION and address_profile != "compact"):
        reasons.append("unsupported_address_rendering_profile")
    if generator_version not in SUPPORTED_GENERATOR_VERSIONS:
        reasons.append("unsupported_generator_profile")
    if (generator_version != LEGACY_GENERATOR_VERSION and village_catalog.for_location(location)
            and metadata.pattern != "V1_VERIFIED_MOO_RELATION"):
        reasons.append("available_moo_detail_required")
    if metadata.pattern not in ADDRESS_PATTERNS:
        reasons.append("unknown_pattern")
    try:
        parse_house_number(metadata.house_number)
    except GenerationError as error:
        reasons.append(str(error))
    if metadata.house_number_profile != HOUSE_NUMBER_PROFILE:
        reasons.append("unknown_house_number_profile")

    if metadata.pattern == "H1_SYNTHETIC_HOUSE":
        if (
            metadata.address_evidence != HOUSE_EVIDENCE
            or metadata.village is not None
            or any(
                getattr(metadata, field) is not None
                for field in (
                    "site_id",
                    "site_number",
                    "floor",
                    "total_floors",
                    "unit_index",
                    "units_per_floor",
                    "room",
                )
            )
        ):
            reasons.append("invalid_house_metadata")
    elif metadata.pattern == "V1_VERIFIED_MOO_RELATION":
        if (
            metadata.village is None
            or not isinstance(metadata.village, Village)
            or any(
                getattr(metadata, field) is not None
                for field in (
                    "site_id",
                    "site_number",
                    "floor",
                    "total_floors",
                    "unit_index",
                    "units_per_floor",
                    "room",
                )
            )
        ):
            reasons.append("invalid_village_relation")
        elif (
            metadata.address_evidence != metadata.village.relation_evidence
            or not village_catalog.contains(metadata.village, location)
        ):
            reasons.append("invalid_village_relation")
    elif metadata.pattern == "B1_SYNTHETIC_BUILDING":
        registry = SyntheticSiteRegistry() if site_registry is None else site_registry
        if (
            metadata.address_evidence != SITE_EVIDENCE
            or metadata.village is not None
            or metadata.site_id is None
            or metadata.site_number is None
            or metadata.floor is None
            or metadata.total_floors is None
            or metadata.unit_index is None
            or metadata.units_per_floor is None
            or metadata.room is None
        ):
            reasons.append("missing_building_geometry")
        else:
            numeric_geometry_is_valid = all(
                (
                    _is_int_in_range(metadata.site_number, 1, 999),
                    _is_int_in_range(metadata.floor, 1, 99),
                    _is_int_in_range(metadata.total_floors, 2, 6),
                    _is_int_in_range(metadata.unit_index, 1, 99),
                    _is_int_in_range(metadata.units_per_floor, 4, 12),
                )
            )
            if not numeric_geometry_is_valid:
                reasons.append("invalid_building_geometry")
            elif (
                metadata.floor > metadata.total_floors
                or metadata.unit_index > metadata.units_per_floor
                or not isinstance(metadata.site_id, str)
                or not isinstance(metadata.room, str)
            ):
                reasons.append("invalid_building_geometry")
            else:
                site_match = SITE_ID_RE.fullmatch(metadata.site_id)
                if site_match is None or site_match.group(1) != location.subdistrict_code:
                    reasons.append("invalid_site_id")
                else:
                    expected_site = registry.get(location, metadata.site_number)
                    if (
                        expected_site.site_id != metadata.site_id
                        or expected_site.house_number != metadata.house_number
                        or expected_site.total_floors != metadata.total_floors
                        or expected_site.units_per_floor != metadata.units_per_floor
                        or metadata.room
                        != format_room_number(
                            metadata.floor,
                            metadata.unit_index,
                            metadata.units_per_floor,
                        )
                    ):
                        reasons.append("inconsistent_building_geometry")
    try:
        rendered = format_address1(metadata, location, address_profile=address_profile)
    except (GenerationError, TypeError, AttributeError):
        reasons.append("unrenderable_metadata")
    else:
        if rendered != candidate.address1:
            reasons.append("render_mismatch")
    if not isinstance(candidate.address1, str):
        reasons.append("address1_not_string")
    else:
        try:
            _validate_serialized_field(candidate.address1, "Address1")
        except GenerationError:
            reasons.append("address1_has_invalid_serialization")
        if ASCII_DIGIT_RE.search(candidate.address1):
            reasons.append("address1_has_ascii_digits")
        if THAI_DIGIT_RE.search(candidate.address1) is None:
            reasons.append("address1_missing_thai_digits")
        if THAI_TEXT_RE.search(candidate.address1) is None:
            reasons.append("address1_missing_thai_text")
    return tuple(reasons)


@dataclass(frozen=True)
class ValidationResult:
    name_source: str
    administrative_evidence: str
    postal_evidence: str
    address_evidence: str
    schema_valid: bool


@dataclass(frozen=True)
class SyntheticRecord:
    given_name: str
    family_name: str
    location: Location
    address1: str
    address_metadata: AddressMetadata
    validation: ValidationResult
    additional_name: str = ""
    batch: BatchMetadata | None = None

    @property
    def name(self) -> str:
        return " ".join(
            component
            for component in (self.given_name, self.additional_name, self.family_name)
            if component
        )

    @property
    def pattern(self) -> str:
        return self.address_metadata.pattern

    @property
    def address_key(self) -> tuple[str, str]:
        return (self.location.subdistrict_code, self.address1)

    @property
    def address_profile(self) -> str:
        return "compact" if self.batch is None else self.batch.config.address_profile

    def to_lines(self) -> list[str]:
        return [
            COUNTRY,
            self.name,
            self.location.province_th,
            self.location.city_th,
            self.address1,
            format_address2(self.location, self.address_profile),
            self.location.postal_code,
        ]


def _effective_seed(seed: int | None) -> int:
    if seed is None:
        return secrets.randbits(64)
    if isinstance(seed, bool) or not isinstance(seed, int) or seed < 0:
        raise GenerationError("seed phải là số nguyên không âm.")
    return seed


def validate_rendered_record_lines(lines: Sequence[str]) -> None:
    """Validate the actual seven serialized fields before they are written."""
    seven_line_payload(lines)
    if lines[0] != COUNTRY or POSTAL_CODE_RE.fullmatch(lines[6]) is None:
        raise GenerationError("country/postal format không hợp lệ.")
    if any(LATIN_TEXT_RE.search(value) is not None for value in lines[1:6]):
        raise GenerationError("Dòng Thai không được chứa ký tự Latin.")
    for index, value in enumerate(lines[1:6], start=2):
        _validate_thai_field(value, f"Dòng {index}")


def validate_records(
    records: Sequence[SyntheticRecord],
    name_corpus: NameCorpus,
    village_catalog: VillageCatalog,
    site_registry: SyntheticSiteRegistry | None = None,
    location_catalog: LocationCatalog | None = None,
    *, generator_version: str = GENERATOR_VERSION,
    surname_min_codepoints: int = DEFAULT_SURNAME_MIN_CODEPOINTS,
) -> None:
    if generator_version not in SUPPORTED_GENERATOR_VERSIONS:
        raise GenerationError("Record profile không được hỗ trợ.")
    token_validator = _is_valid_thai_name_token_v5 if generator_version == LEGACY_GENERATOR_VERSION else is_valid_thai_name_token
    registry = SyntheticSiteRegistry() if site_registry is None else site_registry
    catalog = _default_location_catalog() if location_catalog is None else location_catalog
    names: set[str] = set()
    addresses: set[tuple[str, str]] = set()
    first_name_set = set(name_corpus.first_names)
    surname_set = set(long_surname_pool(name_corpus, surname_min_codepoints)
                      if generator_version == GENERATOR_VERSION else name_corpus.surnames)
    for index, record in enumerate(records, start=1):
        if not isinstance(record, SyntheticRecord):
            raise GenerationError(f"Record {index}: không phải SyntheticRecord.")
        if (
            not isinstance(record.validation, ValidationResult)
            or not isinstance(record.address_metadata, AddressMetadata)
        ):
            raise GenerationError(f"Record {index}: metadata không đúng kiểu.")
        components = (
            (record.given_name, record.family_name)
            if record.additional_name == ""
            else (record.given_name, record.additional_name, record.family_name)
        )
        if (
            any(not token_validator(component) for component in components)
            or record.given_name not in first_name_set
            or (
                record.additional_name != ""
                and record.additional_name not in first_name_set
            )
            or record.family_name not in surname_set
            or count_thai_consonants(record.family_name)
            > MAX_DEFAULT_SURNAME_CONSONANTS
            or len(components) not in (2, 3)
            or (generator_version == GENERATOR_VERSION and record.additional_name != "")
            or (generator_version == GENERATOR_VERSION and isinstance(record.batch, BatchMetadata)
                and len(record.family_name) < record.batch.config.surname_min_codepoints)
            or len(set(components)) != len(components)
            or record.name != " ".join(components)
        ):
            raise GenerationError(f"Record {index}: tên không có nguồn hoàn chỉnh.")
        if record.name in names:
            raise GenerationError(f"Record {index}: full name bị trùng.")
        names.add(record.name)

        if (
            record.validation.name_source != (NAME_EVIDENCE if generator_version == GENERATOR_VERSION else LEGACY_NAME_EVIDENCE)
            or record.validation.administrative_evidence != ADMIN_EVIDENCE
            or record.validation.postal_evidence != POSTAL_EVIDENCE
            or record.validation.address_evidence
            != record.address_metadata.address_evidence
            or record.validation.schema_valid is not True
        ):
            raise GenerationError(f"Record {index}: metadata kiểm định không hợp lệ.")
        location_reasons = location_rejection_reasons(record.location, catalog)
        if location_reasons:
            raise GenerationError(
                f"Record {index}: location/postal không khớp catalog: "
                f"{', '.join(location_reasons)}."
            )
        candidate = AddressCandidate(record.address1, record.address_metadata)
        reasons = candidate_hard_rejection_reasons(
            record.location,
            candidate,
            village_catalog,
            registry,
            generator_version=generator_version,
            address_profile=record.address_profile,
        )
        if reasons:
            raise GenerationError(
                f"Record {index}: Address1 không hợp lệ: {', '.join(reasons)}."
            )
        if record.address_key in addresses:
            raise GenerationError(f"Record {index}: địa chỉ bị trùng trong batch.")
        addresses.add(record.address_key)

        try:
            validate_rendered_record_lines(record.to_lines())
        except GenerationError as error:
            raise GenerationError(
                f"Record {index}: vi phạm contract bảy dòng: {error}"
            ) from error


def generate_records(
    locations: Sequence[Location],
    *,
    total: int = TOTAL_RECORDS,
    seed: int | None = None,
    name_corpus: NameCorpus | None = None,
    village_catalog: VillageCatalog | None = None,
    location_catalog: LocationCatalog | None = None,
    three_token_percent: object = DEFAULT_THREE_TOKEN_PERCENT,
    location_policy: str = "coverage_first",
    address_profile: str = "detailed",
    surname_min_codepoints: int = DEFAULT_SURNAME_MIN_CODEPOINTS,
) -> tuple[list[SyntheticRecord], int]:
    if type(total) is not int or total <= 0:
        raise GenerationError("total phải là integer lớn hơn 0, không phải bool.")
    effective_seed = _effective_seed(seed)
    config = GenerationConfig(three_token_percent, location_policy, address_profile, surname_min_codepoints)
    corpus = load_name_corpus() if name_corpus is None else name_corpus
    catalog = _default_village_catalog() if village_catalog is None else village_catalog
    canonical_locations = (
        _default_location_catalog() if location_catalog is None else location_catalog
    )
    input_codes = tuple(sorted(location.subdistrict_code for location in locations))
    full_codes = tuple(sorted(canonical_locations.locations_by_subdistrict))
    context = GenerationContext(canonical_locations, corpus, catalog, config,
                                location_codes=None if input_codes == full_codes else input_codes)
    batch = BatchMetadata(config, total, effective_seed, context.fingerprint)
    for location in locations:
        reasons = location_rejection_reasons(location, canonical_locations)
        if reasons:
            raise GenerationError(
                "Location đầu vào không khớp catalog/reference: " + ", ".join(reasons)
            )
    location_schedule = build_location_schedule(
        locations,
        total,
        random.Random(derived_seed(effective_seed, "locations")),
        config.location_policy,
    )
    name_schedule = build_name_schedule(
        total,
        random.Random(derived_seed(effective_seed, "names")),
        corpus,
        config.three_token_percent,
        surname_min_codepoints=config.surname_min_codepoints,
    )
    address_rng = random.Random(derived_seed(effective_seed, "addresses"))
    site_registry = SyntheticSiteRegistry()
    village_schedule = VillageCycleSchedule(catalog, effective_seed)
    records: list[SyntheticRecord] = []
    used_addresses: set[tuple[str, str]] = set()
    for location, (given_name, additional_name, family_name) in zip(location_schedule, name_schedule):
        for _ in range(MAX_ADDRESS_ATTEMPTS):
            candidate = generate_address_candidate(
                location,
                catalog,
                site_registry,
                address_rng,
                village_schedule,
                address_profile=config.address_profile,
            )
            reasons = candidate_hard_rejection_reasons(location, candidate, catalog, site_registry,
                                                      address_profile=config.address_profile)
            if reasons:
                raise GenerationError("Generated candidate không hợp lệ: " + ", ".join(reasons))
            address_key = (location.subdistrict_code, candidate.address1)
            if address_key in used_addresses:
                continue
            used_addresses.add(address_key)
            records.append(
                SyntheticRecord(
                    given_name=given_name,
                    family_name=family_name,
                    additional_name=additional_name,
                    location=location,
                    address1=candidate.address1,
                    address_metadata=candidate.metadata,
                    validation=ValidationResult(
                        name_source=NAME_EVIDENCE,
                        administrative_evidence=ADMIN_EVIDENCE,
                        postal_evidence=POSTAL_EVIDENCE,
                        address_evidence=candidate.metadata.address_evidence,
                        schema_valid=True,
                    ),
                    batch=batch,
                )
            )
            if candidate.metadata.village is not None:
                village_schedule.commit(location, candidate.metadata.village)
            break
        else:
            raise GenerationError(
                f"Không thể sinh Address1 duy nhất cho {location.subdistrict_code}."
            )
    validate_records(
        records,
        corpus,
        catalog,
        site_registry,
        canonical_locations,
        surname_min_codepoints=config.surname_min_codepoints,
    )
    _validate_complete_batch(records, effective_seed, context)
    return records, effective_seed


@dataclass(frozen=True)
class GenerationContext:
    location_catalog: LocationCatalog
    name_corpus: NameCorpus
    village_catalog: VillageCatalog
    config: GenerationConfig = GenerationConfig()
    generator_version: str = GENERATOR_VERSION
    location_codes: tuple[str, ...] | None = None

    def __post_init__(self) -> None:
        if not isinstance(self.config, GenerationConfig):
            raise GenerationError("context.config phải là GenerationConfig.")
        if self.generator_version not in SUPPORTED_GENERATOR_VERSIONS:
            raise GenerationError("Context generator profile không được hỗ trợ.")
        if self.config.generator_version != self.generator_version:
            raise GenerationError("Context và config phải dùng cùng generator_version.")
        if self.generator_version == LEGACY_GENERATOR_VERSION and self.name_corpus.filter_profile != "thai_token_syntax_v5":
            raise GenerationError("Context v5 cần pool và syntax v5 riêng.")
        if self.generator_version == LEGACY_GENERATOR_VERSION and self.config.address_profile != "compact":
            raise GenerationError("Context v5 chỉ hỗ trợ address_profile compact.")
        if self.location_codes is not None and (not isinstance(self.location_codes, tuple)
                or not self.location_codes or any(not isinstance(c, str) or c not in self.location_catalog.locations_by_subdistrict
                    for c in self.location_codes) or tuple(sorted(set(self.location_codes))) != self.location_codes):
            raise GenerationError("Context location_codes phải là tuple mã xã duy nhất đã sort trong catalog.")

    @cached_property
    def generation_location_codes(self) -> tuple[str, ...]:
        return tuple(sorted(self.location_catalog.locations_by_subdistrict)) if self.location_codes is None else self.location_codes

    @cached_property
    def location_scope_sha256(self) -> str:
        return sha256_text("|".join(self.generation_location_codes))

    @property
    def name_profile(self) -> str:
        return {LEGACY_GENERATOR_VERSION: LEGACY_NAME_PROFILE,
                V6_GENERATOR_VERSION: V6_NAME_PROFILE, GENERATOR_VERSION: NAME_PROFILE}[self.generator_version]

    @cached_property
    def surname_pool(self) -> tuple[str, ...]:
        return (long_surname_pool(self.name_corpus, self.config.surname_min_codepoints)
                if self.generator_version == GENERATOR_VERSION else self.name_corpus.surnames)

    @cached_property
    def name_pool_hashes(self) -> dict[str, str]:
        # Ordered pool identity matters for seeded shuffling and custom API inputs.
        return {"given_name_pool_sha256": sha256_text(json.dumps(self.name_corpus.first_names, ensure_ascii=False)),
                "long_surname_pool_sha256": sha256_text(json.dumps(self.surname_pool, ensure_ascii=False))}

    @property
    def address_selection_profile(self) -> str:
        return LEGACY_ADDRESS_SELECTION_PROFILE if self.generator_version == LEGACY_GENERATOR_VERSION else ADDRESS_SELECTION_PROFILE

    @property
    def source_paths(self) -> tuple[Path, ...]:
        return (self.location_catalog.source_paths + self.name_corpus.source_paths
                + self.village_catalog.source_paths)

    @property
    def source_hashes(self) -> dict[str, str | None]:
        hashes = {
            "catalog_sha256": self.location_catalog.source_sha256,
            "admin_reference_sha256": self.location_catalog.reference.source_sha256,
            "name_corpus_sha256": self.name_corpus.source_sha256,
            "village_catalog_sha256": self.village_catalog.source_sha256,
            "village_snapshot_sha256": self.village_catalog.source_snapshot_sha256,
            "local_override_sha256": self.village_catalog.local_override_sha256,
        }
        if self.generator_version != LEGACY_GENERATOR_VERSION:
            hashes["name_curation_sha256"] = self.name_corpus.curation_sha256
        return hashes

    @cached_property
    def fingerprint(self) -> str:
        values = {
            "generator": self.generator_version, "name": self.name_profile,
            "house": HOUSE_NUMBER_PROFILE, "site": SITE_MODEL,
            "address_selection": self.address_selection_profile,
            "sources": self.source_hashes,
        }
        if self.generator_version != LEGACY_GENERATOR_VERSION:
            values["configuration"] = self.config.to_dict()
            values["name_filter_profile"] = self.name_corpus.filter_profile
            values["location_scope_sha256"] = self.location_scope_sha256
        if self.generator_version == GENERATOR_VERSION:
            values["name_pools"] = self.name_pool_hashes
        return sha256_text(json.dumps(values, sort_keys=True))


@lru_cache(maxsize=1)
def _default_generation_context() -> GenerationContext:
    return GenerationContext(_default_location_catalog(), load_name_corpus(), _default_village_catalog())


@lru_cache(maxsize=1)
def _default_v5_generation_context() -> GenerationContext:
    return GenerationContext(_default_location_catalog(),
        load_name_corpus(generator_version=LEGACY_GENERATOR_VERSION), _default_village_catalog(),
        config=GenerationConfig(address_profile="compact", generator_version=LEGACY_GENERATOR_VERSION),
        generator_version=LEGACY_GENERATOR_VERSION)


@lru_cache(maxsize=1)
def _default_v6_generation_context() -> GenerationContext:
    return GenerationContext(_default_location_catalog(),
        load_name_corpus(generator_version=V6_GENERATOR_VERSION), _default_village_catalog(),
        config=GenerationConfig(50, address_profile="compact", generator_version=V6_GENERATOR_VERSION),
        generator_version=V6_GENERATOR_VERSION)


def validate_village_diversity(records: Sequence[SyntheticRecord], catalog: VillageCatalog) -> None:
    by_code: defaultdict[str, list[int]] = defaultdict(list)
    for record in records:
        if record.address_metadata.village is not None:
            by_code[record.location.subdistrict_code].append(record.address_metadata.village.moo_number)
    for code, values in by_code.items():
        pool = catalog.villages_by_subdistrict[code]
        counts = Counter(values)
        q, r = divmod(len(values), len(pool))
        if (len(counts) != min(len(values), len(pool))
                or any(count not in (q, q + bool(r)) for count in counts.values())):
            raise GenerationError(f"Moo distribution không cân bằng trong xã {code}.")
        for start in range(0, len(values), len(pool)):
            cycle = values[start:start + len(pool)]
            if len(set(cycle)) != len(cycle):
                raise GenerationError(f"Moo lặp trước hết pool trong xã {code}.")


def _validate_complete_batch(records: Sequence[SyntheticRecord], seed: int, context: GenerationContext) -> None:
    """Validate complete modern batches, including immutable historical v6."""
    if context.generator_version == LEGACY_GENERATOR_VERSION:
        raise GenerationError("Batch metadata đầy đủ chỉ có ở v6/v7.")
    expected = BatchMetadata(context.config, len(records), seed, context.fingerprint)
    if any(record.batch != expected for record in records):
        raise GenerationError("Batch metadata không khớp count/seed/config/source context; không xuất suffix như lô mới.")
    validate_name_diversity([(r.given_name, r.additional_name, r.family_name) for r in records],
                            context.name_corpus, context.config.three_token_percent,
                            surname_min_codepoints=context.config.surname_min_codepoints,
                            generator_version=context.generator_version)
    validate_village_diversity(records, context.village_catalog)
    if any(r.location.subdistrict_code not in context.generation_location_codes for r in records):
        raise GenerationError("Batch location ngoài scope context.")
    if context.config.location_policy == "mueang_quota":
        if sum(r.location.is_mueang_city for r in records) != round(len(records) * MUEANG_CITY_TARGET_SHARE):
            raise GenerationError("Batch không đạt quota Mueang đã chọn; coverage là tradeoff riêng.")
    if context.config.location_policy == "coverage_first":
        # API callers may intentionally supply a subset of the canonical catalog.
        # The generation pool is captured below rather than inferred from suffixes.
        pool_codes = context.generation_location_codes
        size = len(pool_codes)
        codes = [r.location.subdistrict_code for r in records]
        for start in range(0, len(codes), size or 1):
            cycle = codes[start:start + size]
            if len(set(cycle)) != len(cycle) or not set(cycle).issubset(pool_codes):
                raise GenerationError("Location coverage cycle lặp trước hết pool hoặc ngoài scope.")
        locations = [context.location_catalog.locations_by_subdistrict[code] for code in pool_codes]
        for field in ("province_code", "district_code"):
            available = {getattr(location, field) for location in locations}
            prefix = records[:min(len(available), len(records))]
            if len({getattr(record.location, field) for record in prefix}) != len(prefix):
                raise GenerationError(f"Location prefix chưa ưu tiên phủ {field}.")


def _checked_context(
    context: GenerationContext | None,
    catalog_sha256: str,
    name_corpus_sha256: str,
    admin_reference_sha256: str | None,
    village_catalog_sha256: str | None,
) -> GenerationContext:
    actual = _default_generation_context() if context is None else context
    if not isinstance(actual, GenerationContext):
        raise GenerationError("context phải là GenerationContext.")
    supplied = {"catalog_sha256": catalog_sha256, "name_corpus_sha256": name_corpus_sha256}
    if admin_reference_sha256 is not None:
        supplied["admin_reference_sha256"] = admin_reference_sha256
    if village_catalog_sha256 is not None:
        supplied["village_catalog_sha256"] = village_catalog_sha256
    if any(value != actual.source_hashes[key] for key, value in supplied.items()):
        raise GenerationError("Source hash không khớp context của batch; custom assets cần context tương ứng.")
    return actual


def _provenance_entry(record: SyntheticRecord, sequence: int, seed: int,
                      context: GenerationContext) -> dict:
    village = record.address_metadata.village
    metadata = record.address_metadata
    main, branch = parse_house_number(metadata.house_number)
    if context.generator_version != LEGACY_GENERATOR_VERSION:
        if not isinstance(record.batch, BatchMetadata):
            raise GenerationError("Provenance v6/v7 thiếu original batch metadata.")
        token = record.batch.fingerprint[:16]
    else:
        token = sha256_text(f"{seed}:{context.fingerprint}")[:16]
    payload = {
        "schema_version": PROVENANCE_SCHEMA_VERSION,
        "data_kind": DATA_KIND,
        "sequence": sequence,
        "record_id": f"syn-{token}-{sequence:05d}",
        "block_sha256": address_block_sha256(record.to_lines()),
        "seed": str(seed),
        "pattern": LEGACY_PROVENANCE_PATTERN_BY_ADDRESS_PATTERN[record.pattern],
        "location_code": record.location.subdistrict_code,
        **context.source_hashes,
        "context_fingerprint": context.fingerprint,
        "generator_version": context.generator_version,
        "village_fingerprint_rule": "sha256(snapshot_sha256 + override_sha256_or_empty)",
        "name": {
            "given_name": record.given_name,
            "additional_name": record.additional_name,
            "family_name": record.family_name,
            "profile": context.name_profile,
            "full_name_token_count": len(record.name.split()),
            "evidence": record.validation.name_source,
            "additional_name_role": (
                "synthetic_additional_given_name_token"
                if record.additional_name
                else None
            ),
            "combination_is_synthetic": True,
        },
        "location": {
            "province_code": record.location.province_code,
            "district_code": record.location.district_code,
            "subdistrict_code": record.location.subdistrict_code,
            "postal_code": record.location.postal_code,
            "administrative_evidence": record.validation.administrative_evidence,
            "postal_evidence": record.validation.postal_evidence,
        },
        "address": {
            "pattern": record.pattern,
            "selection_profile": context.address_selection_profile,
            "address_evidence": record.validation.address_evidence,
            "house_number": metadata.house_number,
            "house_number_main": main,
            "house_number_branch": branch,
            "house_number_is_synthetic": True,
            "house_number_profile": metadata.house_number_profile,
            "village_source_id": None if village is None else village.source_id,
            "village_moo_number": None if village is None else village.moo_number,
            "village_name_th": None if village is None else village.display_name,
            "village_canonical_name_th": None if village is None else village.canonical_name,
            "village_raw_source_label": None if village is None else village.raw_source_label,
            "village_name_kind": None if village is None else village.name_kind,
            "village_source_kind": None if village is None else village.source_kind,
            "village_aliases": None if village is None else list(village.aliases),
            "village_source_variants": None if village is None else list(village.source_variants),
            "site_id": metadata.site_id,
            "site_number": metadata.site_number,
            "floor": metadata.floor,
            "total_floors": metadata.total_floors,
            "unit_index": metadata.unit_index,
            "units_per_floor": metadata.units_per_floor,
            "room": metadata.room,
            "site_geometry_is_synthetic": record.pattern == "B1_SYNTHETIC_BUILDING",
            "site_model": SITE_MODEL if record.pattern == "B1_SYNTHETIC_BUILDING" else None,
        },
    }
    if context.generator_version != LEGACY_GENERATOR_VERSION:
        payload["batch_fingerprint"] = record.batch.fingerprint
        payload["batch"] = record.batch.to_dict()
        payload["batch"]["location_scope_count"] = len(context.generation_location_codes)
        payload["batch"]["location_scope_sha256"] = context.location_scope_sha256
        payload["name"].update(syntax_valid=True, language_reviewed=False, legal_name_verified=False,
            filter_profile=context.name_corpus.filter_profile,
            curation_version=NAME_CURATION_VERSION if context.name_corpus.curation_sha256 else None)
        payload["location"].update(postal_scope="one_mapping_per_subdistrict_from_pinned_catalog",
                                   postal_delivery_verified=False)
        payload["address"].update(detail_level=metadata.detail_level, delivery_verified=False,
            detail_source_status="source_moo_relation_available" if context.village_catalog.for_location(record.location)
                else "no_relation_in_loaded_source_geography_unknown")
        if context.config.address_profile == "detailed":
            payload["address"].update(
                rendering_profile=DETAILED_ADDRESS_RENDERING_PROFILE,
                address1_administrative_context="subdistrict_district_province_same_location",
                address2_role="subdistrict_with_district_province_context",
                address2_components=["subdistrict", "district", "province"],
                administrative_context_is_synthetic=False)
    if context.generator_version == GENERATOR_VERSION:
        payload["name"].update(
            surname_min_codepoints=context.config.surname_min_codepoints,
            surname_length_metric=SURNAME_LENGTH_METRIC,
            surname_codepoints=len(record.family_name),
            surname_consonants=count_thai_consonants(record.family_name),
            surname_pool_size=len(context.surname_pool),
            **context.name_pool_hashes)
    return payload


def build_provenance_lines(
    records: Sequence[SyntheticRecord],
    *,
    seed: int,
    catalog_sha256: str,
    name_corpus_sha256: str,
    admin_reference_sha256: str | None = None,
    village_catalog_sha256: str | None = None,
    context: GenerationContext | None = None,
) -> str:
    seed = _effective_seed(seed)
    context = _checked_context(context, catalog_sha256, name_corpus_sha256,
                               admin_reference_sha256, village_catalog_sha256)
    if context.generator_version != GENERATOR_VERSION:
        raise GenerationError("Writer chỉ xuất profile v7; v5/v6 chỉ được đọc nguyên trạng.")
    validate_records(records, context.name_corpus, context.village_catalog,
                     location_catalog=context.location_catalog,
                     surname_min_codepoints=context.config.surname_min_codepoints)
    _validate_complete_batch(records, seed, context)
    return "".join(json.dumps(_provenance_entry(record, sequence, seed, context),
                              ensure_ascii=False, sort_keys=True) + "\n"
                   for sequence, record in enumerate(records, start=1))


def _record_from_provenance(payload: dict, lines: Sequence[str],
                            context: GenerationContext) -> SyntheticRecord:
    try:
        name, location_info, address = payload["name"], payload["location"], payload["address"]
        if not all(isinstance(value, dict) for value in (name, location_info, address)):
            raise GenerationError("Provenance name/location/address phải là object.")
        code = payload["location_code"]
        if not isinstance(code, str) or re.fullmatch(r"[0-9]{6}", code) is None:
            raise GenerationError("Provenance location_code sai.")
        location = context.location_catalog.locations_by_subdistrict[code]
        moo = address["village_moo_number"]
        village = None
        if moo is not None:
            if not _is_int_in_range(moo, 1, 99):
                raise GenerationError("Provenance moo phải là integer hợp lệ.")
            village = context.village_catalog.relations[(code, moo)]
        metadata = AddressMetadata(**{
            field.name: village if field.name == "village" else address[field.name]
            for field in fields(AddressMetadata)
        })
        batch = None
        if context.generator_version != LEGACY_GENERATOR_VERSION:
            info = payload["batch"]
            if not isinstance(info, dict):
                raise GenerationError("Provenance batch phải là object.")
            batch = BatchMetadata(context.config, info["original_batch_count"],
                                  int(payload["seed"]), context.fingerprint)
        return SyntheticRecord(
            given_name=name["given_name"], additional_name=name["additional_name"],
            family_name=name["family_name"], location=location, address1=lines[4],
            address_metadata=metadata,
            batch=batch,
            validation=ValidationResult(
                name_source=name["evidence"],
                administrative_evidence=location_info["administrative_evidence"],
                postal_evidence=location_info["postal_evidence"],
                address_evidence=address["address_evidence"],
                schema_valid=True,
            ),
        )
    except (KeyError, TypeError) as error:
        raise GenerationError("Provenance thiếu field hoặc relation không có trong context.") from error


def _cleanup_temporary(path: Path, primary_error: BaseException | None = None) -> None:
    try:
        path.unlink(missing_ok=True)
    except OSError as error:
        detail = f"Không xóa được file tạm {path}: {error}; file được giữ lại."
        if primary_error is not None:
            primary_error.add_note(detail)
        else:
            print(detail, file=sys.stderr)


def _stage_text(destination: Path, payload: str) -> Path:
    destination.parent.mkdir(parents=True, exist_ok=True)
    descriptor, temporary_name = tempfile.mkstemp(
        prefix=f".{destination.name}.",
        suffix=".tmp",
        dir=destination.parent,
    )
    temporary_path = Path(temporary_name)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())
        return temporary_path
    except Exception as error:
        _cleanup_temporary(temporary_path, error)
        raise


def _paths_refer_to_same_file(first: Path, second: Path) -> bool:
    first_resolved = first.expanduser().resolve(strict=False)
    second_resolved = second.expanduser().resolve(strict=False)
    if first_resolved == second_resolved:
        return True
    if first.exists() and second.exists():
        try:
            return os.path.samefile(first, second)
        except OSError:
            return False
    return False


def _validate_publish_paths(
    output_path: Path,
    provenance_path: Path,
    additional_protected_paths: Sequence[Path] = (),
) -> None:
    if _paths_refer_to_same_file(output_path, provenance_path):
        raise GenerationError("Output queue và provenance không được dùng cùng một path.")
    protected_sources = (
        NAME_CURATION_FILE,
        GEOGRAPHY_FILE,
        GEOGRAPHY_MANIFEST_FILE,
        ADMIN_REFERENCE_FILE,
        ADMIN_REFERENCE_MANIFEST_FILE,
        VILLAGE_CATALOG_FILE,
        VILLAGE_CATALOG_MANIFEST_FILE,
        VILLAGE_LOCAL_OVERRIDE_FILE,
        VILLAGE_LOCAL_OVERRIDE_MANIFEST_FILE,
        *(NAME_CORPUS_DIRECTORY / filename for filename, _, _ in NAME_CORPUS_ASSETS),
        *additional_protected_paths,
    )
    for destination in (output_path, provenance_path):
        if any(
            _paths_refer_to_same_file(destination, source)
            for source in protected_sources
        ):
            raise GenerationError(
                f"Output không được ghi đè source/catalog: {destination}."
            )


def _reserve_backup_path(destination: Path) -> Path:
    descriptor, temporary_name = tempfile.mkstemp(
        prefix=f".{destination.name}.",
        suffix=".bak",
        dir=destination.parent,
    )
    os.close(descriptor)
    return Path(temporary_name)


def _publish_staged_pair(
    staged_output: Path,
    output_path: Path,
    staged_provenance: Path,
    provenance_path: Path,
    verify_published: Callable[[], None] | None = None,
) -> None:
    """Recover ordinary IO failures; preserve rescue copies if restoration fails.

    This is not a cross-process transaction. Writers and consumers must be idle
    relative to each other; two filesystem replacements are not crash-atomic.
    """
    destinations = (output_path, provenance_path)
    staged = ((staged_output, output_path), (staged_provenance, provenance_path))
    backups: dict[Path, Path] = {}
    published: set[Path] = set()
    try:
        for destination in destinations:
            if destination.exists():
                backup = _reserve_backup_path(destination)
                try:
                    os.replace(destination, backup)
                except OSError as error:
                    _cleanup_temporary(backup, error)
                    raise
                backups[destination] = backup
        for temporary_path, destination in staged:
            os.replace(temporary_path, destination)
            published.add(destination)
        if verify_published is not None:
            verify_published()
    except Exception as error:
        rollback_errors: list[str] = []
        for destination in reversed(destinations):
            backup = backups.get(destination)
            try:
                if backup is not None and backup.exists():
                    os.replace(backup, destination)
                    del backups[destination]
                elif destination in published:
                    destination.unlink(missing_ok=True)
            except OSError as rollback_error:
                rollback_errors.append(f"{destination}: {rollback_error}; backup={backup}")
        if rollback_errors:
            raise GenerationError(
                "Không thể publish cặp queue/provenance và rollback tự động thất bại. "
                "Giữ backup để khôi phục: " + "; ".join(rollback_errors)
            ) from error
        raise
    else:
        for backup in backups.values():
            _cleanup_temporary(backup)
    finally:
        for temporary_path in (staged_output, staged_provenance):
            _cleanup_temporary(temporary_path, sys.exception())


def validate_queue_pair(
    output_path: Path,
    provenance_path: Path,
    *,
    expected_total: int | None = None,
    context: GenerationContext | None = None,
    semantic: bool = True,
) -> None:
    """Read v7 and frozen v5/v6 semantics; semantic=False is explicit integrity only.

    A consumed queue may begin at any positive sequence. Diversity margins
    belong to the original generated batch, not an arbitrary remaining suffix.
    """
    try:
        queue_lines = output_path.read_text(encoding="utf-8").splitlines()
        provenance_lines = provenance_path.read_text(encoding="utf-8").splitlines()
    except (OSError, UnicodeDecodeError) as error:
        raise GenerationError(f"Không thể kiểm tra queue/provenance: {error}") from error
    if len(queue_lines) % LINES_PER_RECORD:
        raise GenerationError("Queue không chia hết cho bảy dòng mỗi record.")
    total = len(queue_lines) // LINES_PER_RECORD
    if expected_total is not None and total != expected_total:
        raise GenerationError(f"Queue có {total} record, cần {expected_total}.")
    if len(provenance_lines) != total:
        raise GenerationError("Số provenance line không bằng số record queue.")
    if semantic:
        if context is None:
            if total:
                try:
                    first = json.loads(provenance_lines[0])
                    if not isinstance(first, dict):
                        raise ValueError("first provenance is not an object")
                    version = first.get("generator_version")
                    if version == LEGACY_GENERATOR_VERSION:
                        context = _default_v5_generation_context()
                    elif version in (GENERATOR_VERSION, V6_GENERATOR_VERSION):
                        info = first["batch"]
                        config = GenerationConfig(info["requested_three_token_percent"], info["location_policy"],
                                                  info.get("address_profile", "compact"),
                                                  surname_min_codepoints=info["surname_min_codepoints"] if version == GENERATOR_VERSION else DEFAULT_SURNAME_MIN_CODEPOINTS,
                                                  generator_version=version)
                        corpus = (_default_v6_generation_context().name_corpus if version == V6_GENERATOR_VERSION
                                  else _default_generation_context().name_corpus)
                        context = GenerationContext(_default_location_catalog(), corpus,
                                                    _default_village_catalog(), config, generator_version=version)
                    else:
                        raise GenerationError("Queue generator profile không được hỗ trợ (chỉ v5/v6/v7).")
                except (KeyError, TypeError, ValueError) as error:
                    raise GenerationError(f"Không đọc được profile/batch provenance: {error}") from error
            else:
                context = _default_generation_context()
        if not isinstance(context, GenerationContext):
            raise GenerationError("context phải là GenerationContext.")
    previous_sequence = 0
    reconstructed: list[SyntheticRecord] = []
    payloads: list[dict] = []
    for index in range(total):
        try:
            provenance = json.loads(provenance_lines[index])
        except json.JSONDecodeError as error:
            raise GenerationError(f"Provenance line {index + 1} không phải JSON.") from error
        if not isinstance(provenance, dict):
            raise GenerationError(f"Provenance line {index + 1} không phải object.")
        sequence = provenance.get("sequence")
        if (
            type(provenance.get("schema_version")) is not int
            or provenance.get("schema_version") != PROVENANCE_SCHEMA_VERSION
            or provenance.get("data_kind") != DATA_KIND
            or isinstance(sequence, bool)
            or not isinstance(sequence, int)
            or sequence <= previous_sequence
            or re.fullmatch(
                r"syn-[0-9a-f]{16}-[0-9]{5,}",
                str(provenance.get("record_id", "")),
            )
            is None
            or re.fullmatch(
                r"[UR][0-9]_[A-Z0-9_]+",
                str(provenance.get("pattern", "")),
            )
            is None
            or re.fullmatch(
                r"[0-9]{6}",
                str(provenance.get("location_code", "")),
            )
            is None
            or re.fullmatch(r"[0-9]+", str(provenance.get("seed", ""))) is None
        ):
            raise GenerationError(f"Provenance line {index + 1} sai schema/sequence.")
        previous_sequence = sequence
        record_lines = queue_lines[
            index * LINES_PER_RECORD : (index + 1) * LINES_PER_RECORD
        ]
        if provenance.get("block_sha256") != address_block_sha256(record_lines):
            raise GenerationError(f"Provenance line {index + 1} không khớp queue.")
        if semantic:
            if provenance.get("generator_version") != context.generator_version:
                raise GenerationError("Queue profile không khớp context; v5 cần context/pool v5 riêng.")
            if provenance["location_code"] not in context.generation_location_codes:
                raise GenerationError("Provenance location ngoài scope context.")
            record = _record_from_provenance(provenance, record_lines, context)
            if record.to_lines() != record_lines:
                raise GenerationError(f"Provenance line {index + 1} mâu thuẫn bảy dòng.")
            reconstructed.append(record)
            payloads.append(provenance)
    if semantic:
        validate_records(reconstructed, context.name_corpus, context.village_catalog,
                         location_catalog=context.location_catalog, generator_version=context.generator_version,
                         surname_min_codepoints=context.config.surname_min_codepoints)
        if payloads and any(payload["seed"] != payloads[0]["seed"] for payload in payloads):
            raise GenerationError("Queue trộn seed của nhiều lô.")
        if context.generator_version != LEGACY_GENERATOR_VERSION and reconstructed:
            batch = reconstructed[0].batch
            if any(record.batch != batch or not 1 <= payload["sequence"] <= batch.original_count
                   for record, payload in zip(reconstructed, payloads)):
                raise GenerationError("Queue trộn batch/config/seed hoặc sequence vượt lô ban đầu.")
            if (payloads[-1]["sequence"] != batch.original_count or any(
                    b["sequence"] != a["sequence"] + 1 for a, b in zip(payloads, payloads[1:]))):
                raise GenerationError("Queue v6/v7 phải là lô đầy đủ hoặc suffix liên tiếp đến cuối lô ban đầu.")
            if payloads[0]["sequence"] == 1 and len(reconstructed) == batch.original_count:
                _validate_complete_batch(reconstructed, batch.seed, context)
        for record, payload in zip(reconstructed, payloads):
            expected = _provenance_entry(record, payload["sequence"], int(payload["seed"]), context)
            for key, value in expected.items():
                # JSON comparison also distinguishes bool from int and 2.0 from 2.
                if key not in payload or json.dumps(payload[key], sort_keys=True) != json.dumps(value, sort_keys=True):
                    raise GenerationError(f"Provenance sequence {payload['sequence']}: field {key} mâu thuẫn context/record.")


def save_queue(
    records: Sequence[SyntheticRecord],
    output_path: Path,
    provenance_path: Path,
    *,
    seed: int,
    catalog_sha256: str,
    name_corpus_sha256: str,
    admin_reference_sha256: str | None = None,
    village_catalog_sha256: str | None = None,
    protected_source_paths: Sequence[Path] = (),
    context: GenerationContext | None = None,
    require_native_review: bool = False,
    native_review_path: Path | None = None,
    native_review_sha256: str | None = None,
) -> None:
    seed = _effective_seed(seed)
    _validate_publish_paths(output_path, provenance_path, protected_source_paths)
    context = _checked_context(context, catalog_sha256, name_corpus_sha256,
                               admin_reference_sha256, village_catalog_sha256)
    if context.generator_version != GENERATOR_VERSION:
        raise GenerationError("Writer chỉ xuất profile v7; v5/v6 chỉ được đọc nguyên trạng.")
    _validate_publish_paths(output_path, provenance_path, context.source_paths)
    validate_records(records, context.name_corpus, context.village_catalog,
                     location_catalog=context.location_catalog,
                     surname_min_codepoints=context.config.surname_min_codepoints)
    _validate_complete_batch(records, seed, context)
    _validate_native_review_arguments(require_native_review, native_review_path, native_review_sha256)
    if native_review_path is not None:
        reviewed = validate_native_language_review(records, seed, context, native_review_path,
                                                   native_review_sha256)
        _validate_publish_paths(output_path, provenance_path, reviewed.protected_paths)
    serialized_blocks: list[str] = []
    for record in records:
        lines = record.to_lines()
        validate_rendered_record_lines(lines)
        serialized_blocks.append(seven_line_payload(lines))
    queue_payload = "\n".join(serialized_blocks) + ("\n" if records else "")
    provenance_payload = build_provenance_lines(
        records,
        seed=seed,
        catalog_sha256=catalog_sha256,
        name_corpus_sha256=name_corpus_sha256,
        admin_reference_sha256=admin_reference_sha256,
        village_catalog_sha256=village_catalog_sha256,
        context=context,
    )
    staged_output: Path | None = None
    staged_provenance: Path | None = None
    try:
        staged_output = _stage_text(output_path, queue_payload)
        staged_provenance = _stage_text(provenance_path, provenance_payload)
        validate_queue_pair(
            staged_output,
            staged_provenance,
            expected_total=len(records),
            context=context,
        )
        _publish_staged_pair(
            staged_output,
            output_path,
            staged_provenance,
            provenance_path,
            verify_published=lambda: validate_queue_pair(
                output_path, provenance_path, expected_total=len(records), context=context
            ),
        )
    except Exception as error:
        for path in (staged_output, staged_provenance):
            if path is not None:
                _cleanup_temporary(path, error)
        raise


def _validate_native_review_arguments(required: bool, path: Path | None, expected_hash: str | None) -> None:
    if type(required) is not bool or (path is not None and not isinstance(path, Path)):
        raise GenerationError("require_native_review phải là bool; native_review_path phải là Path.")
    if required and path is None:
        raise GenerationError("Bắt buộc duyệt bản địa cần native_review_path và native_review_sha256; không lưu queue.")
    if (path is None) != (expected_hash is None):
        raise GenerationError("Cần cung cấp đồng thời native_review_path và native_review_sha256.")


def validate_native_language_review(records: Sequence[SyntheticRecord], seed: int,
                                   context: GenerationContext, review_path: Path,
                                   expected_sha256: str, *, require_complete: bool = True):
    """A separate human review certificate; no retroactive change to v5/v6 provenance."""
    from thai_language_review import NativeReviewError, evaluate_native_review

    validate_records(records, context.name_corpus, context.village_catalog,
                     location_catalog=context.location_catalog, generator_version=context.generator_version,
                     surname_min_codepoints=context.config.surname_min_codepoints)
    _validate_complete_batch(records, seed, context)
    try:
        return evaluate_native_review(records, seed, context, review_path, expected_sha256,
                                      require_complete=require_complete)
    except NativeReviewError as error:
        raise GenerationError(str(error)) from error


def export_native_language_review(records: Sequence[SyntheticRecord], seed: int,
                                 context: GenerationContext, destination: Path,
                                 *, additional_protected_paths: Sequence[Path] = ()) -> dict:
    from thai_language_review import NativeReviewError, export_review_packet

    if not isinstance(destination, Path):
        raise GenerationError("Đường dẫn xuất hồ sơ duyệt phải là Path.")
    validate_records(records, context.name_corpus, context.village_catalog,
                     location_catalog=context.location_catalog, generator_version=context.generator_version,
                     surname_min_codepoints=context.config.surname_min_codepoints)
    _validate_complete_batch(records, seed, context)
    # The second path is only a path-validation probe and is never opened.
    _validate_publish_paths(destination, destination.with_name(destination.name + ".unwritten-path"),
                            context.source_paths)
    try:
        return export_review_packet(records, seed, context, destination,
            protected_paths=(OUTPUT_FILE, PROVENANCE_QUEUE_FILE, Path(__file__).resolve(),
                             *context.source_paths, *additional_protected_paths))
    except NativeReviewError as error:
        raise GenerationError(str(error)) from error


def _window_unique_summary(values: Sequence[object], width: int) -> dict[str, float | int]:
    width = min(width, len(values))
    if not width:
        return {"width": 0, "windows": 0, "min": 0, "max": 0, "mean": 0.0}
    counts = Counter(values[:width])
    unique = [len(counts)]
    for index in range(width, len(values)):
        leaving = values[index - width]
        counts[leaving] -= 1
        if counts[leaving] == 0:
            del counts[leaving]
        counts[values[index]] += 1
        unique.append(len(counts))
    return {"width": width, "windows": len(unique), "min": min(unique),
            "max": max(unique), "mean": round(sum(unique) / len(unique), 3)}


def name_diversity_statistics(records: Sequence[SyntheticRecord], corpus: NameCorpus, *,
                              surname_min_codepoints: int | None = None) -> dict:
    result = {}
    configs = {record.batch.config for record in records if isinstance(record.batch, BatchMetadata)}
    if len(configs) > 1:
        raise GenerationError("Không thống kê chung các batch có config tên khác nhau.")
    config = next(iter(configs), None)
    historical = config is not None and config.generator_version != GENERATOR_VERSION
    if surname_min_codepoints is None:
        surname_min_codepoints = config.surname_min_codepoints if config else DEFAULT_SURNAME_MIN_CODEPOINTS
    elif config is not None and not historical and surname_min_codepoints != config.surname_min_codepoints:
        raise GenerationError("Ngưỡng thống kê không khớp config của batch.")
    family_pool = corpus.surnames if historical else long_surname_pool(corpus, surname_min_codepoints)
    for field, pool in (("given_name", corpus.first_names),
                        ("additional_name", corpus.first_names if historical else ()), ("family_name", family_pool)):
        values = [
            value
            for record in records
            if (value := getattr(record, field))
        ]
        counts = Counter(values)
        top = max(counts.values(), default=0)
        result[field] = {"pool_size": len(pool), "unique": len(counts),
                         "uses": len(values), "window_denominator": "nonempty_role_uses",
                         "min_repeat": min(counts.values(), default=0),
                         "max_repeat": top, "top1_share": top / len(values) if values else 0.0,
                         "adjacent_equal": sum(a == b for a, b in zip(values, values[1:])),
                         "windows": {str(w): _window_unique_summary(values, w) for w in (100, 500)}}
    three_token_records = [record for record in records if record.additional_name]
    result["unique_pairs_1_2"] = len({
        (record.given_name, record.additional_name)
        for record in three_token_records
    })
    result["unique_pairs_2_3"] = len({
        (record.additional_name, record.family_name)
        for record in three_token_records
    })
    result["within_row_repeats"] = sum(
        len(set(record.name.split())) != len(record.name.split())
        for record in records
    )
    if not historical:
        result["unique_pairs_1_2"] = len({(r.given_name, r.family_name) for r in records})
    result["unique_full_names"] = len({r.name for r in records})
    result["surname_length_metric"] = SURNAME_LENGTH_METRIC
    result["surname_min_codepoints"] = None if historical else surname_min_codepoints
    result["surname_codepoint_distribution"] = dict(sorted(Counter(len(r.family_name) for r in records).items()))
    result["surname_consonant_distribution"] = dict(sorted(Counter(count_thai_consonants(r.family_name) for r in records).items()))
    result["eligible_surname_codepoint_distribution"] = dict(sorted(Counter(map(len, family_pool)).items()))
    result["eligible_surname_consonant_distribution"] = dict(sorted(Counter(map(count_thai_consonants, family_pool)).items()))
    result["source_single_token_surname_count"] = len(corpus.surnames)
    result["two_component_capacity"] = len(corpus.first_names) * len(family_pool) - len(set(corpus.first_names).intersection(family_pool))
    return result


def location_diversity_statistics(records: Sequence[SyntheticRecord], context: GenerationContext) -> dict:
    locations = [context.location_catalog.locations_by_subdistrict[code] for code in context.generation_location_codes]
    result = {"policy": context.config.location_policy,
              "mueang_target_share": context.config.to_dict()["mueang_target_share"],
              "mueang_records": sum(r.location.is_mueang_city for r in records),
              "distribution_scope": "synthetic_test_policy_not_population_or_urban_share"}
    for field in ("province_code", "district_code", "subdistrict_code"):
        pool = {getattr(location, field) for location in locations}
        used = {getattr(r.location, field) for r in records}
        result[field] = {"available_codes": len(pool), "used_codes": len(used),
                         "missing_codes": len(pool - used)}
    result["display_name_unique"] = {field: len({getattr(r.location, field) for r in records})
        for field in ("province_th", "district_th", "subdistrict_th")}
    codes = [r.location.subdistrict_code for r in records]
    size = len(locations)
    result["subdistrict_repeats_within_catalog_cycles"] = sum(
        len(cycle) - len(set(cycle)) for start in range(0, len(codes), size or 1)
        for cycle in [codes[start:start + size]])
    return result


def village_diversity_statistics(records: Sequence[SyntheticRecord], catalog: VillageCatalog) -> dict:
    by_code: defaultdict[str, list[int]] = defaultdict(list)
    for r in records:
        if r.address_metadata.village:
            by_code[r.location.subdistrict_code].append(r.address_metadata.village.moo_number)
    loss = repeats = exhausted = unique = target = 0
    for code, values in by_code.items():
        size = len(catalog.villages_by_subdistrict[code])
        used = len(set(values))
        unique += used
        target += min(len(values), size)
        loss += min(len(values), size) - used
        exhausted += max(0, len(values) - size)
        repeats += sum(len(cycle) - len(set(cycle)) for start in range(0, len(values), size)
                       for cycle in [values[start:start + size]])
    return {"v1_uses": sum(map(len, by_code.values())), "subdistrict_scopes": len(by_code),
            "unique_relations": unique, "target_unique_relations": target,
            "avoidable_unique_loss": loss, "cycle_repeats": repeats,
            "repeats_after_pool_exhaustion": exhausted}


def print_statistics(
    records: Sequence[SyntheticRecord],
    seed: int,
    name_corpus: NameCorpus | None = None,
    village_catalog: VillageCatalog | None = None,
    context: GenerationContext | None = None,
) -> None:
    pattern_counts = Counter(record.pattern for record in records)
    evidence_counts = Counter(
        record.validation.address_evidence for record in records
    )
    address_lengths = [len(record.address1) for record in records]
    address2_lengths = [len(record.to_lines()[5]) for record in records]
    village_relations_used = {
        (
            record.address_metadata.village.subdistrict_code,
            record.address_metadata.village.moo_number,
        )
        for record in records
        if record.address_metadata.village is not None
    }
    synthetic_sites_used = {
        record.address_metadata.site_id
        for record in records
        if record.address_metadata.site_id is not None
    }
    available_provinces = len((context or _default_generation_context()).location_catalog.reference.provinces)
    prefix = records[: min(available_provinces, len(records))]
    family_counts = Counter(record.family_name for record in records)
    token_counts = Counter(len(record.name.split()) for record in records)
    house_number_forms = Counter(
        "with_branch" if "/" in record.address_metadata.house_number else "main_only"
        for record in records
    )
    named_village_counts = Counter(
        record.address_metadata.village.name_kind
        for record in records
        if record.address_metadata.village is not None
    )
    total = len(records)
    top_families = family_counts.most_common(5)
    top1_share = family_counts.most_common(1)[0][1] / total if total else 0.0
    top5_share = sum(count for _, count in top_families) / total if total else 0.0
    print(f"seed={seed}")
    print(f"records={len(records):,}")
    print(f"name_profile={NAME_PROFILE}")
    batch = records[0].batch if records else None
    if batch is not None:
        print("original_batch=" + json.dumps(batch.to_dict(), sort_keys=True))
    if context is not None:
        print("location_diversity=" + json.dumps(location_diversity_statistics(records, context), ensure_ascii=False, sort_keys=True))
    if name_corpus is not None:
        print(f"available_single_token_surnames={len(name_corpus.surnames):,}")
        threshold = (context.config.surname_min_codepoints if context else
                     batch.config.surname_min_codepoints if batch else DEFAULT_SURNAME_MIN_CODEPOINTS)
        print("name_diversity=" + json.dumps(name_diversity_statistics(records, name_corpus,
              surname_min_codepoints=threshold), ensure_ascii=False, sort_keys=True))
        print(f"surname_min_codepoints={threshold}")
        print(f"eligible_long_surnames={len(long_surname_pool(name_corpus, threshold)):,}")
        print("name_filter_counts=" + json.dumps(name_corpus.filter_counts, sort_keys=True))
        print("name_language_reviewed=false")
        print("legal_name_verified=false")
        print("name_curation_sha256=" + str(name_corpus.curation_sha256))
    print(f"used_single_token_surnames={len(family_counts):,}")
    print(f"surname_top1_share={top1_share:.4f}")
    print(f"surname_top5_share={top5_share:.4f}")
    print("name_token_counts=" + json.dumps(token_counts, sort_keys=True))
    print(f"unique_full_names={len({record.name for record in records}):,}")
    print(f"unique_addresses={len({record.address_key for record in records}):,}")
    print(
        "address1_length="
        f"min:{min(address_lengths, default=0)},"
        f"mean:{sum(address_lengths) / max(1, len(address_lengths)):.1f},"
        f"max:{max(address_lengths, default=0)}"
    )
    print(f"provinces={len({record.location.province_code for record in records})}")
    print("address2_length="
          f"min:{min(address2_lengths, default=0)},"
          f"mean:{sum(address2_lengths) / max(1, len(address2_lengths)):.1f},"
          f"max:{max(address2_lengths, default=0)}")
    print(f"address_rendering_profile={DETAILED_ADDRESS_RENDERING_PROFILE if batch and batch.config.address_profile == 'detailed' else 'compact_v6_or_legacy_v5'}")
    print(f"districts={len({record.location.district_code for record in records})}")
    print(f"subdistricts={len({record.location.subdistrict_code for record in records})}")
    print(
        "prefix_mueang="
        f"{sum(record.location.is_mueang_city for record in prefix)}/{len(prefix)}"
    )
    print("patterns=" + json.dumps(pattern_counts, ensure_ascii=False, sort_keys=True))
    print(f"village_relations_used={len(village_relations_used):,}")
    print(
        "village_name_kinds="
        + json.dumps(named_village_counts, ensure_ascii=False, sort_keys=True)
    )
    print(
        "house_number_forms="
        + json.dumps(house_number_forms, ensure_ascii=False, sort_keys=True)
    )
    print(f"synthetic_sites_used={len(synthetic_sites_used):,}")
    print(
        "address_evidence="
        + json.dumps(evidence_counts, ensure_ascii=False, sort_keys=True)
    )
    signatures = Counter()
    house_bins = Counter()
    house_only_with_moo = 0
    for record in records:
        main, _ = parse_house_number(record.address_metadata.house_number)
        house_bins["1-299" if main < 300 else "300-999" if main < 1000 else "1000-2999" if main < 3000 else "3000-5999"] += 1
        village = record.address_metadata.village
        signature = ("house+moo+name" if village.display_name else "house+moo") if village else (
            "house+building+floor+room" if record.pattern == "B1_SYNTHETIC_BUILDING" else "house")
        signatures[signature] += 1
        if village_catalog is not None and signature == "house" and village_catalog.for_location(record.location):
            house_only_with_moo += 1
    print("address_signatures=" + json.dumps(signatures, sort_keys=True))
    print("house_number_bins=" + json.dumps(house_bins, sort_keys=True))
    print(f"address_selection_profile={ADDRESS_SELECTION_PROFILE}")
    if village_catalog is not None:
        print(f"house_only_with_available_moo={house_only_with_moo}")
        print("village_diversity=" + json.dumps(village_diversity_statistics(records, village_catalog), sort_keys=True))
    print("address_detail_levels=" + json.dumps(Counter(r.address_metadata.detail_level for r in records), sort_keys=True))
    print("administrative_evidence=" + json.dumps(Counter(r.validation.administrative_evidence for r in records), sort_keys=True))
    print("postal_evidence=" + json.dumps(Counter(r.validation.postal_evidence for r in records), sort_keys=True))
    print("deduplication_scope=within_original_batch")
    print("test_weights=house_bins:65/30/4.5/0.5%; branch:14%; available_moo:V1=100%; unknown_detail:H1=85%,B1=15%")
    location_codes = [record.location.subdistrict_code for record in records]
    print("location_windows=" + json.dumps({str(w): _window_unique_summary(location_codes, w) for w in (100, 500)}, sort_keys=True))
    print(
        "name_scope=intact source given name + long source surname; exactly two tokens; "
        "synthetic combination, not a verified registered identity"
    )
    print("address_scope=synthetic house/site profiles; source relations do not verify house existence")
    print("postal_scope=subdistrict catalog match only; not delivery-level verified")


def _positive_int(value: str) -> int:
    try:
        parsed = int(value)
    except ValueError as error:
        raise argparse.ArgumentTypeError("phải là số nguyên.") from error
    if parsed <= 0:
        raise argparse.ArgumentTypeError("phải lớn hơn 0.")
    return parsed


def _nonnegative_int(value: str) -> int:
    try:
        parsed = int(value)
    except ValueError as error:
        raise argparse.ArgumentTypeError("phải là số nguyên.") from error
    if parsed < 0:
        raise argparse.ArgumentTypeError("không được âm.")
    return parsed


def _cli_three_token_percent(value: str) -> Decimal:
    try:
        parsed = parse_three_token_percent(value)
        if parsed != 0:
            raise GenerationError("--three-token-percent đã ngừng dùng: v7 chỉ hỗ trợ 0 (tên hai phần).")
        return parsed
    except GenerationError as error:
        raise argparse.ArgumentTypeError(str(error)) from error


def build_argument_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Sinh queue địa chỉ Thái Lan synthetic theo contract bảy dòng."
    )
    parser.add_argument("--count", type=_positive_int, default=TOTAL_RECORDS)
    parser.add_argument("--seed", type=_nonnegative_int)
    parser.add_argument("--three-token-percent", type=_cli_three_token_percent,
                        default=DEFAULT_THREE_TOKEN_PERCENT,
                        help="Tham số cũ đã ngừng dùng; chỉ chấp nhận 0 vì mọi tên mới có hai phần.")
    parser.add_argument("--surname-min-codepoints", type=_positive_int,
                        default=DEFAULT_SURNAME_MIN_CODEPOINTS,
                        help="Độ dài tối thiểu của họ nguyên vẹn sau NFC (Unicode codepoints), mặc định 14; ngưỡng cao giảm số họ đủ điều kiện.")
    parser.add_argument("--location-policy", choices=LOCATION_POLICIES, default="coverage_first",
                        help="coverage_first phủ mã trước khi lặp; mueang_quota giữ quota 50%% và có thể giảm độ phủ.")
    parser.add_argument("--address-profile", choices=ADDRESS_PROFILES, default="detailed",
                        help="detailed thêm nhãn đầy đủ và xã/huyện/tỉnh cùng địa bàn vào cả hai dòng địa chỉ; compact giữ cách render v6 cũ.")
    parser.add_argument("--geography", type=Path, default=GEOGRAPHY_FILE)
    parser.add_argument("--geography-manifest", type=Path, default=GEOGRAPHY_MANIFEST_FILE)
    parser.add_argument("--admin-reference", type=Path, default=ADMIN_REFERENCE_FILE)
    parser.add_argument(
        "--admin-reference-manifest",
        type=Path,
        default=ADMIN_REFERENCE_MANIFEST_FILE,
    )
    parser.add_argument("--village-catalog", type=Path, default=VILLAGE_CATALOG_FILE)
    parser.add_argument(
        "--village-catalog-manifest",
        type=Path,
        default=VILLAGE_CATALOG_MANIFEST_FILE,
    )
    parser.add_argument(
        "--village-local-overrides",
        type=Path,
        default=VILLAGE_LOCAL_OVERRIDE_FILE,
    )
    parser.add_argument("--output", type=Path, default=OUTPUT_FILE)
    parser.add_argument("--village-local-overrides-manifest", type=Path,
                        default=VILLAGE_LOCAL_OVERRIDE_MANIFEST_FILE)
    parser.add_argument(
        "--provenance-output",
        type=Path,
        default=PROVENANCE_QUEUE_FILE,
    )
    parser.add_argument(
        "--check-only",
        action="store_true",
        help="Chỉ sinh và kiểm tra trong bộ nhớ, không ghi queue mặc định.",
    )
    parser.add_argument("--export-native-review", type=Path,
                        help="Xuất hồ sơ JSON chờ người Thái duyệt toàn lô; luôn không ghi queue/provenance.")
    parser.add_argument("--require-native-review", action="store_true",
                        help="Chặn kiểm/lưu lô nếu thiếu bằng chứng duyệt bản địa đầy đủ.")
    parser.add_argument("--native-review", type=Path,
                        help="File quyết định của người Thái; gắn với đúng lô và được kiểm trước khi lưu.")
    parser.add_argument("--native-review-sha256",
                        help="SHA-256 file quyết định đã được người dùng tin cậy; không tự cập nhật pin.")
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    parser = build_argument_parser()
    args = parser.parse_args(argv)
    try:
        if args.export_native_review is not None and (args.native_review is not None or args.native_review_sha256 is not None):
            raise GenerationError("Xuất hồ sơ chờ duyệt và nhập quyết định duyệt là hai bước riêng.")
        _validate_native_review_arguments(args.require_native_review and args.export_native_review is None,
                                          args.native_review, args.native_review_sha256)
        location_catalog = load_location_catalog(
            args.geography,
            args.admin_reference,
            args.admin_reference_manifest,
            args.geography_manifest,
        )
        locations = location_catalog.locations
        name_corpus = load_name_corpus()
        village_catalog = load_village_catalog(
            args.village_catalog,
            args.village_catalog_manifest,
            locations,
            args.village_local_overrides,
            args.village_local_overrides_manifest,
        )
        records, effective_seed = generate_records(
            locations,
            total=args.count,
            seed=args.seed,
            name_corpus=name_corpus,
            village_catalog=village_catalog,
            location_catalog=location_catalog,
            three_token_percent=args.three_token_percent,
            location_policy=args.location_policy,
            address_profile=args.address_profile,
            surname_min_codepoints=args.surname_min_codepoints,
        )
        context = GenerationContext(location_catalog, name_corpus, village_catalog,
                                    GenerationConfig(args.three_token_percent, args.location_policy, args.address_profile,
                                                     args.surname_min_codepoints))
        if args.export_native_review is not None:
            result = export_native_language_review(records, effective_seed, context, args.export_native_review,
                        additional_protected_paths=(args.output, args.provenance_output))
            print("native_language_review=" + json.dumps(result, ensure_ascii=False, sort_keys=True))
            print(f"Hồ sơ chờ duyệt: {args.export_native_review}")
        elif args.native_review is not None:
            result = validate_native_language_review(records, effective_seed, context, args.native_review,
                                                      args.native_review_sha256)
            print("native_language_review=" + json.dumps(result.report, ensure_ascii=False, sort_keys=True))
        if not args.check_only and args.export_native_review is None:
            save_queue(
                records,
                args.output,
                args.provenance_output,
                seed=effective_seed,
                catalog_sha256=location_catalog.source_sha256,
                name_corpus_sha256=name_corpus.source_sha256,
                admin_reference_sha256=sha256_file(args.admin_reference),
                village_catalog_sha256=village_catalog.source_sha256,
                context=context,
                require_native_review=args.require_native_review,
                native_review_path=args.native_review,
                native_review_sha256=args.native_review_sha256,
                protected_source_paths=(
                    args.geography,
                    args.admin_reference,
                    args.admin_reference_manifest,
                    args.village_catalog,
                    args.village_catalog_manifest,
                    args.village_local_overrides,
                ),
            )
            print(f"Đã ghi queue: {args.output}")
            print(f"Đã ghi provenance: {args.provenance_output}")
        print_statistics(records, effective_seed, name_corpus, village_catalog, context)
        return 0
    except GenerationError as error:
        print(f"Lỗi: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
