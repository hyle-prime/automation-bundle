"""Pure synthetic address components; names are illustrative, not verified sites.

Weights deliberately exercise address morphology and do not model population,
housing shares, or urbanity. Administrative context belongs to the caller.
"""
from dataclasses import dataclass, fields, replace
from pathlib import Path
import hashlib
import json
import random
import re
import unicodedata

PROFILE_VERSION = "thai-address-components-v9.0"
LEGACY_PROFILE_VERSION = "thai-address-components-v8.3"
SUPPORTED_PROFILE_VERSIONS = (PROFILE_VERSION,)
PATTERNS = ("house_road", "house_moo", "apartment", "housing_project")
PATTERN_WEIGHTS = (35, 20, 25, 20)
SITE_NUMBER_MAX = 99999
# Explicit simulation policy retained from the original house-number baseline.
HOUSE_NUMBER_BINS = ((1, 299, 6500), (300, 999, 3000),
                     (1000, 2999, 450), (3000, 5999, 50))
HOUSE_BRANCH_PERCENT = 14
# Conservative simulation bounds, not evidence about real building heights.
# No urbanity is inferred from Moo availability or a Mueang district code.
LOW_RISE_FLOOR_BOUNDS = (2, 5)
BANGKOK_CONDO_FLOOR_BOUNDS = (8, 24)
OTHER_CONDO_FLOOR_BOUNDS = (3, 8)
LEGACY_ROAD_NAMES = ("ร่มเกล้า", "ประชาร่วมใจ", "สุขสำราญ", "พัฒนาชุมชน",
              "ศรีสว่าง", "สวนมะลิ", "ริมคลอง", "แสงอรุณ",
              "สายลม", "ร่มเย็น", "บัวหลวง", "จันทร์กระจ่าง")
LEGACY_BUILDING_NAMES = ("เรือนมะลิ", "บ้านพิมาน", "ศรีตะวัน", "ร่มโพธิ์",
                  "สวนแก้ว", "แสงจันทร์", "พฤกษาร่มเย็น", "ธาราริน",
                  "บุษบา", "ลานดาว", "ชื่นฤดี", "วิมานสวน")
LEGACY_PROJECT_NAMES = ("สวนปาริชาติ", "ร่มรื่น", "บ้านชวนชม", "พฤกษาวิลล์",
                 "สิริธารา", "ปาล์มร่มเย็น", "บ้านอรุณ", "ลลิตา",
                 "สวนพิกุล", "บ้านรินรดา", "ชลลดา", "บุญรักษา")
# Illustrative Thai names broaden test coverage; no road or site is geocoded.
ROAD_SOURCE_FILE = Path(__file__).resolve().parent / "data/thai_illustrative_roads_v1.json"
ROAD_SOURCE_SHA256 = "a64b74f11e4f15a770231965ab811334b1b3f0a02f306b3e24c86bcda4d6332d"
if hashlib.sha256(ROAD_SOURCE_FILE.read_bytes()).hexdigest() != ROAD_SOURCE_SHA256:
    raise ValueError("Checksum illustrative roads v1 không khớp nguồn đã pin.")
ROAD_NAMES = tuple(json.loads(ROAD_SOURCE_FILE.read_text(encoding="utf-8"))["road_names"])
if len(ROAD_NAMES) != len(set(ROAD_NAMES)) or len(ROAD_NAMES) < 144:
    raise ValueError("Road source must contain at least 144 distinct base names.")
BUILDING_NAMES = LEGACY_BUILDING_NAMES + (
    "มะลิวัลย์", "พิกุลทอง", "พุดแก้ว", "แก้วกัลยา", "รัตนาวลี",
    "สิริกานต์", "สิริวิมล", "สิรินภา", "สิริพร", "สิริพิมาน",
    "ธาราทิพย์", "ธาราวดี", "ธาราชล", "ธารารมย์", "ธาราภิรมย์",
    "วรินทร์", "วราลัย", "วราภิรมย์", "วรารมย์", "วรรณวดี",
    "จันทร์ธารา", "จันทร์วิมล", "จันทร์เพ็ญ", "จันทร์นภา", "จันทร์พิมาน",
    "ตะวันฉาย", "ตะวันทิพย์", "ตะวันริน", "ตะวันรุ่ง", "ตะวันวารี",
    "นภาลัย", "นภาวรรณ", "นภาริน", "นภาภัทร", "นภารมย์",
    "เรือนแก้ว", "เรือนขวัญ", "เรือนบุญ", "เรือนร่มเย็น", "เรือนพิกุล",
    "ร่มไทร", "ร่มมะขาม", "ร่มจามจุรี", "ร่มพฤกษ์", "ร่มกาสะลอง",
    "สวนอรุณ", "สวนจันทร์", "สวนร่มเย็น", "สวนขวัญ", "สวนธารา",
    "สุขฤทัย", "สุขนิวาส", "สุขอรุณ", "สุขภิรมย์", "สุขร่มเย็น",
    "พิมพ์ดาว", "พิมพ์จันทร์", "พิมพ์ตะวัน", "พิมพ์ธารา", "พิมพ์นภา",
)
PROJECT_NAMES = LEGACY_PROJECT_NAMES + (
    "สวนร่มไม้", "สวนกาสะลอง", "สวนจามจุรี", "สวนราชพฤกษ์", "สวนอินทนิล",
    "สวนชวนชื่น", "สวนธาราริน", "สวนลำดวน", "สวนสายลม", "สวนแสงตะวัน",
    "พฤกษาธารา", "พฤกษาริน", "พฤกษาภิรมย์", "พฤกษารมย์", "พฤกษาวดี",
    "สิริวารี", "สิริพฤกษา", "สิริร่มเย็น", "สิริอรุณ", "สิริสุข",
    "ชลธาร", "ชลพฤกษ์", "ชลริน", "ชลาลัย", "ชลารมย์",
    "ธาราทอง", "ธาราขวัญ", "ธาราแก้ว", "ธาราพฤกษ์", "ธาราร่มเย็น",
    "ร่มแก้ว", "ร่มบุญ", "ร่มขวัญ", "ร่มสวน", "ร่มธาร",
    "สายธาร", "สายลมริน", "สายชล", "สายใย", "สายรุ้ง",
    "ปาริชาติร่มเย็น", "ปาริชาติธารา", "ปาริชาติภิรมย์", "ปาริชาติริน", "ปาริชาติอรุณ",
    "ปาล์มธารา", "ปาล์มพฤกษา", "ปาล์มสวน", "ปาล์มแก้ว", "ปาล์มอรุณ",
    "ศิริสุข", "ศิริพร", "ศิริพัฒนา", "ศิริวรรณ", "ศิริรัตน์",
    "กัลยาวิลล์", "จันทร์วารี", "ตะวันร่มเย็น", "นภาวิลล์", "อรุณธารา",
)
PROFILE_FINGERPRINT = hashlib.sha256(json.dumps(
    [PROFILE_VERSION, PATTERNS, PATTERN_WEIGHTS, SITE_NUMBER_MAX,
     HOUSE_NUMBER_BINS, HOUSE_BRANCH_PERCENT,
     LOW_RISE_FLOOR_BOUNDS, BANGKOK_CONDO_FLOOR_BOUNDS, OTHER_CONDO_FLOOR_BOUNDS,
     ROAD_NAMES, BUILDING_NAMES, PROJECT_NAMES], ensure_ascii=False,
    separators=(",", ":")).encode("utf-8")).hexdigest()


@dataclass(frozen=True)
class AddressComponents:
    subdistrict_code: str
    moo_number: int | None
    premise_type: str
    pattern: str
    house_number: str
    site_id: str
    site_number: int
    road_name: str | None = None
    road_number: int | None = None
    soi_number: int | None = None
    project_name: str | None = None
    building_name: str | None = None
    building_number: int | None = None
    floor: int | None = None
    total_floors: int | None = None
    unit_index: int | None = None
    units_per_floor: int | None = None
    room: str | None = None
    site_model: str = "house"
    room_model: str | None = None


def _scope_reasons(code, moo):
    reasons = []
    if not isinstance(code, str) or re.fullmatch(r"[0-9]{6}", code) is None:
        reasons.append("invalid_subdistrict_code")
    if moo is not None and (type(moo) is not int or not 1 <= moo <= 99):
        reasons.append("invalid_moo_number")
    return reasons


def _site(code, moo, pattern, number, *, profile_version=PROFILE_VERSION):
    """Reconstruct an immutable site without mutable process-global registries."""
    if profile_version not in SUPPORTED_PROFILE_VERSIONS:
        raise ValueError("unsupported_address_profile_version")
    legacy = profile_version == LEGACY_PROFILE_VERSION
    road_names = LEGACY_ROAD_NAMES if legacy else ROAD_NAMES
    building_names = LEGACY_BUILDING_NAMES if legacy else BUILDING_NAMES
    project_names = LEGACY_PROJECT_NAMES if legacy else PROJECT_NAMES
    identity = f"{profile_version}|{code}|{moo}|{pattern}|{number}"
    digest = hashlib.sha256(identity.encode("ascii")).hexdigest()
    local = random.Random(int(digest, 16))
    selector = local.randrange(10000)
    cumulative = 0
    for minimum, maximum, weight in HOUSE_NUMBER_BINS:
        cumulative += weight
        if selector < cumulative:
            house = str(local.randint(minimum, maximum))
            break
    if local.randrange(100) < HOUSE_BRANCH_PERCENT:
        house += "/" + str(local.randint(1, 99))
    road = None if pattern == "house_moo" else local.choice(road_names)
    road_number = local.randint(1, 12) if road and local.randrange(4) == 0 else None
    soi = local.randint(1, 80) if road and local.randrange(4) != 0 else None
    data = dict(subdistrict_code=code, moo_number=moo,
                premise_type="apartment" if pattern == "apartment" else "house",
                pattern=pattern, house_number=house,
                site_id=f"{code}:{moo or 0}:{pattern}:{number}:{digest[:16]}",
                site_number=number, road_name=road, road_number=road_number,
                soi_number=soi)
    if pattern == "housing_project":
        data.update(project_name=local.choice(project_names), site_model="housing_project")
    elif pattern == "apartment":
        model = local.choice(("low_rise_apartment", "condominium"))
        data.update(building_name=local.choice(building_names), site_model=model)
        if model == "low_rise_apartment":
            data.update(total_floors=local.randint(*LOW_RISE_FLOOR_BOUNDS),
                        units_per_floor=local.randint(4, 12), room_model="floor_two_digit_unit")
        else:
            floor_bounds = (BANGKOK_CONDO_FLOOR_BOUNDS if code.startswith("10")
                            else OTHER_CONDO_FLOOR_BOUNDS)
            data.update(total_floors=local.randint(*floor_bounds),
                        units_per_floor=local.randint(8, 24), room_model="floor_dash_unit",
                        building_number=local.randint(1, 4))
    return AddressComponents(**data)


def _room(site, floor, unit):
    return (f"{floor}{unit:02d}" if site.room_model == "floor_two_digit_unit"
            else f"{floor}-{unit:02d}")


def generate_components(subdistrict_code: str, moo_number: int | None,
                        rng: random.Random, *, profile_version=PROFILE_VERSION) -> AddressComponents:
    reasons = _scope_reasons(subdistrict_code, moo_number)
    if reasons:
        raise ValueError(", ".join(reasons))
    patterns = PATTERNS if moo_number is not None else tuple(p for p in PATTERNS if p != "house_moo")
    weights = PATTERN_WEIGHTS if moo_number is not None else (35, 25, 20)
    pattern = rng.choices(patterns, weights=weights, k=1)[0]
    site = _site(subdistrict_code, moo_number, pattern, rng.randint(1, SITE_NUMBER_MAX),
                 profile_version=profile_version)
    if pattern == "apartment":
        floor = rng.randint(1, site.total_floors)
        unit = rng.randint(1, site.units_per_floor)
        site = replace(site, floor=floor, unit_index=unit, room=_room(site, floor, unit))
    return site


def component_rejection_reasons(components: AddressComponents, subdistrict_code: str,
                                moo_number: int | None, *, profile_version=PROFILE_VERSION) -> tuple[str, ...]:
    reasons = _scope_reasons(subdistrict_code, moo_number)
    if profile_version not in SUPPORTED_PROFILE_VERSIONS:
        reasons.append("unsupported_address_profile_version")
    if not isinstance(components, AddressComponents):
        return tuple(reasons + ["invalid_components_type"])
    c = components
    reasons += _scope_reasons(c.subdistrict_code, c.moo_number)
    if c.subdistrict_code != subdistrict_code or c.moo_number != moo_number:
        reasons.append("site_scope_mismatch")
    if type(c.pattern) is not str or c.pattern not in PATTERNS:
        reasons.append("invalid_pattern")
    if c.pattern == "house_moo" and moo_number is None:
        reasons.append("house_moo_requires_moo")
    if type(c.site_number) is not int or not 1 <= c.site_number <= SITE_NUMBER_MAX:
        reasons.append("invalid_site_number")
    numeric_fields = ("road_number", "soi_number", "building_number", "floor",
                      "total_floors", "unit_index", "units_per_floor")
    for name in numeric_fields:
        value = getattr(c, name)
        if value is not None and type(value) is not int:
            reasons.append("invalid_" + name)
    for field in fields(c):
        value = getattr(c, field.name)
        if isinstance(value, str) and any(unicodedata.category(ch).startswith("C")
                                         or ch in "\u2028\u2029" for ch in value):
            reasons.append("unsafe_" + field.name)
    if reasons:
        return tuple(dict.fromkeys(reasons))
    expected = _site(subdistrict_code, moo_number, c.pattern, c.site_number,
                     profile_version=profile_version)
    for field in fields(c):
        if field.name not in ("floor", "unit_index", "room"):
            actual, wanted = getattr(c, field.name), getattr(expected, field.name)
            if type(actual) is not type(wanted) or actual != wanted:
                reasons.append("site_mismatch_" + field.name)
    if c.pattern == "apartment":
        # Use reconstructed bounds, never attacker-supplied geometry.
        if type(c.floor) is not int or not 1 <= c.floor <= expected.total_floors:
            reasons.append("invalid_floor")
        if type(c.unit_index) is not int or not 1 <= c.unit_index <= expected.units_per_floor:
            reasons.append("invalid_unit_index")
        if "invalid_floor" not in reasons and "invalid_unit_index" not in reasons:
            if type(c.room) is not str or c.room != _room(expected, c.floor, c.unit_index):
                reasons.append("invalid_room")
    elif c.floor is not None or c.unit_index is not None or c.room is not None:
        reasons.append("room_on_house")
    return tuple(dict.fromkeys(reasons))


def _require_valid(c, moo, *, profile_version=PROFILE_VERSION):
    reasons = component_rejection_reasons(c, getattr(c, "subdistrict_code", None), moo,
                                         profile_version=profile_version)
    if reasons:
        raise ValueError(", ".join(reasons))


def _village_text(name):
    """Caller supplies curated labels; reject injection rather than normalize it."""
    if name is None:
        return None
    if (type(name) is not str or not name or name != name.strip()
            or unicodedata.normalize("NFC", name) != name):
        raise ValueError("invalid_village_name")
    depth = 0
    for ch in name:
        if (unicodedata.category(ch).startswith("C")
                or not ("\u0e01" <= ch <= "\u0e5b" or ch in "0123456789 (),.-/")):
            raise ValueError("invalid_village_name")
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
            if depth < 0:
                raise ValueError("invalid_village_name")
    if depth or name[-1] in "เแโใไ" or not any("\u0e01" <= ch <= "\u0e2e" for ch in name):
        raise ValueError("invalid_village_name")
    return name


def natural_opening(components):
    """Stable presentation, unaffected by digits/profile or calls to render/stats."""
    identity = [getattr(components, f.name) for f in fields(components)]
    digest = hashlib.sha256(json.dumps(identity, ensure_ascii=False, separators=(",", ":")).encode("utf8")).digest()
    return "direct" if digest[0] % 2 == 0 else "เลขที่"


def render_components(components: AddressComponents, moo_number: int | None,
                      village_name: str | None, *, numeric_style="thai", detailed=False,
                      address_profile="natural", profile_version=PROFILE_VERSION) -> str:
    _require_valid(components, moo_number, profile_version=profile_version)
    if numeric_style not in ("thai", "ascii"):
        raise ValueError("numeric_style must be thai or ascii")
    if type(detailed) is not bool:
        raise ValueError("detailed must be bool")
    if detailed:
        address_profile = "detailed"
    if address_profile not in ("natural", "compact", "detailed"):
        raise ValueError("unsupported_address_profile")
    village = _village_text(village_name)
    if village and moo_number is None:
        raise ValueError("village_name_requires_moo")
    c = components
    if address_profile == "detailed":
        prefix = "บ้านเลขที่ "
    elif address_profile == "compact" or natural_opening(c) == "direct":
        prefix = ""
    else:
        prefix = "เลขที่ "
    parts = [prefix + c.house_number]
    if c.project_name:
        parts.append(("โครงการ" if c.project_name.startswith("บ้าน") else "หมู่บ้าน") + c.project_name)
    if c.building_name:
        label = ("อาคาร" if address_profile == "compact" else
                 "อพาร์ตเมนต์" if c.site_model == "low_rise_apartment" else "คอนโดมิเนียม")
        parts.append(label + c.building_name)
        if c.building_number is not None:
            parts.append("อาคาร " + str(c.building_number))
        parts.extend(("ชั้น " + str(c.floor), "ห้อง " + c.room))
    if moo_number is not None:
        parts.append(("หมู่ " if address_profile == "compact" else "หมู่ที่ ") + str(moo_number))
    if village and address_profile != "compact":
        parts.append(village)
    if c.soi_number is not None:
        parts.append("ซอย " + str(c.soi_number))
    if c.road_name:
        parts.append("ถนน" + c.road_name + (" " + str(c.road_number) if c.road_number else ""))
    result = " ".join(parts)
    if numeric_style == "thai":
        return result.translate(str.maketrans("0123456789", "๐๑๒๓๔๕๖๗๘๙"))
    return result.translate(str.maketrans("๐๑๒๓๔๕๖๗๘๙", "0123456789"))


def semantic_key(components: AddressComponents, subdistrict_code: str,
                 moo_number: int | None, *, profile_version=PROFILE_VERSION) -> tuple:
    reasons = component_rejection_reasons(components, subdistrict_code, moo_number,
                                         profile_version=profile_version)
    if reasons:
        raise ValueError(", ".join(reasons))
    c = components
    # Delivery identity uses visible canonical components, never opaque site IDs.
    return (subdistrict_code, moo_number, c.house_number, c.road_name, c.road_number,
            c.soi_number, c.project_name, c.building_name, c.building_number,
            c.floor, c.room)
