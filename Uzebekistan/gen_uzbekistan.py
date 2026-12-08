"""Independent offline Uzbek Latin synthetic fixture generator.

Seven LF-delimited fields: country, name, region, city, address1, address2,
postal code. Postal codes are sourced office references, not verified delivery
codes for synthetic premises. This entrypoint does not change queue consumers.
"""
from __future__ import annotations

import argparse
from collections import Counter
import hashlib
import json
import os
from pathlib import Path
import random
import re
import secrets
import tempfile
import unicodedata

ROOT = Path(__file__).resolve().parent
OUTPUT_FILE = ROOT / "UZBEKISTAN.txt"
PROVENANCE_QUEUE_FILE = ROOT / "address_pattern_log.txt"
DATA_DIR = ROOT / "data" / "uzbekistan"
CATALOGUE = DATA_DIR / "catalogue.json"
MANIFEST = CATALOGUE.parent / "manifest.json"
MANIFEST_FILE = MANIFEST
MANIFEST_SHA256 = "e46c9e0eefc0d14f4141bc5074f1f3f91647f6e7ee6f374c8cb26928cd88f251"
VERSION = "uzbekistan-synthetic-latin-v1"
MAX_RECORDS = 100000
MAX_HOUSE = 2999
APOSTROPHES = "'‘’ʻʼ`"
NAME_TOKEN = re.compile(r"[A-Za-z]+(?:[ʻʼ][A-Za-z]+)*")
ADDRESS = re.compile(r"(.+), ([1-9][0-9]{0,3})-uy(?:, ([1-6])([0-9]{2})-xonadon)?")


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def normalize_latin(text):
    """Normalize known apostrophe variants only when preceded by a Latin letter."""
    text = unicodedata.normalize("NFC", text)
    return re.sub(r"([A-Za-z])[" + re.escape(APOSTROPHES) + r"]",
                  lambda m: m[1] + ("ʻ" if m[1].lower() in "og" else "ʼ"), text)


normalize_uzbek_latin = normalize_latin


def _clean(value):
    return (isinstance(value, str) and bool(value) and value == value.strip()
            and value == unicodedata.normalize("NFC", value)
            and not any(unicodedata.category(c).startswith("C") or c in "\u2028\u2029" for c in value))


def _latin(value):
    return (_clean(value) and value == normalize_latin(value)
            and any(c.isalpha() for c in value)
            and all(c in " -,.()/ʻʼ" or c in "0123456789" or
                    (c.isalpha() and "LATIN" in unicodedata.name(c, "")) for c in value))


def _seed(seed):
    if seed is not None and (type(seed) is not int or seed < 0):
        raise ValueError("seed must be a nonnegative integer, not a bool.")


def location_key(loc):
    return loc["region"], loc["city"], loc["street"], loc["address2"], loc["postcode"]


def _source_group(full_name):
    parts = normalize_latin(full_name).split()
    if len(parts) < 3 or not all(NAME_TOKEN.fullmatch(s) for s in parts[:2]):
        return None
    family, given = parts[:2]
    patronymic = " ".join(parts[2:]).lower()
    if family.lower().endswith(("ova", "eva")) and patronymic.endswith(("ovna", "evna", "qizi")):
        return "female_form", given, family
    if family.lower().endswith(("ov", "ev")) and patronymic.endswith(("ovich", "evich", "oʻgʻli")):
        return "male_form", given, family
    return None


def _load_catalogue(directory=None):
    directory = CATALOGUE.parent if directory is None else Path(directory)
    raw = (directory / "manifest.json").read_bytes()
    if digest(raw) != MANIFEST_SHA256:
        raise ValueError("Manifest changed; reviewed source pins are required.")
    manifest = json.loads(raw)
    if manifest.get("schema_version") != 1 or set(manifest.get("assets", {})) != {"catalogue.json", "names_source.json", "postal_source.json"}:
        raise ValueError("Invalid fixture manifest.")
    assets = {}
    for name, item in manifest["assets"].items():
        content = (directory / name).read_bytes()
        if digest(content) != item.get("sha256"):
            raise ValueError(f"Source asset changed: {name}")
        assets[name] = json.loads(content)
    data = assets["catalogue.json"]
    if (data.get("schema_version") != 1 or data.get("language") != "uz-Latn" or
            data.get("orthography_profile") != "uzbek_latin_apostrophes_v1"):
        raise ValueError("Invalid Uzbek catalogue schema/language.")
    names = assets["names_source.json"]
    postal = assets["postal_source.json"]
    if any(a.get("schema_version") != 1 for a in (names, postal)):
        raise ValueError("Invalid source snapshot schema.")
    name_rows = {r["source_row_id"]: r for r in names["rows"]}
    postal_rows = {r["source_row_id"]: r for r in postal["rows"]}
    if len(name_rows) != len(names["rows"]) or len(postal_rows) != len(postal["rows"]):
        raise ValueError("Duplicate source row identifier.")
    group_ids = set()
    for group in data["name_groups"]:
        group_id = group["group_id"]
        if group_id not in {"male_form", "female_form"} or group_id in group_ids:
            raise ValueError("Invalid or repeated morphology group.")
        group_ids.add(group_id)
        observations = []
        for row_id in group["source_row_ids"]:
            observed = _source_group(name_rows[row_id]["full_name"])
            if observed is None or observed[0] != group_id:
                raise ValueError("Name morphology disagrees with source patronymic.")
            observations.append(observed[1:])
        for field, position in (("given_names", 0), ("family_names", 1)):
            pool = group[field]
            if (not pool or len(set(pool)) != len(pool) or
                    any(not _latin(n) or not NAME_TOKEN.fullmatch(n) for n in pool) or
                    set(pool) != {pair[position] for pair in observations}):
                raise ValueError("Name pool disagrees with source evidence.")
        if {tuple(p) for p in group["observed_pairs"]} != set(observations):
            raise ValueError("Observed identity exclusions disagree with source.")
    if not group_ids:
        raise ValueError("No name groups.")
    locations = data["locations"]
    keys = set()
    for index, loc in enumerate(locations, 1):
        key = location_key(loc)
        if key in keys or loc["location_code"] != f"{index:06d}":
            raise ValueError("Repeated location or invalid catalogue index.")
        keys.add(key)
        if (any(not _latin(loc[k]) for k in ("region", "city", "street", "address2")) or
                not loc["street"].endswith("koʻchasi") or
                not re.fullmatch(r"[0-9]{6}", loc["postcode"]) or
                loc["address2_role"] not in {"district_reference", "city_reference", "source_locality_reference"} or
                not isinstance(loc["reference_house"], str)):
            raise ValueError("Invalid source location fields.")
        row = postal_rows[loc["source_row_id"]]
        if row["postcode"] != loc["postcode"] or loc["street"].casefold() not in normalize_latin(row["address"]).casefold():
            raise ValueError("Street/postcode tuple disagrees with postal source.")
    if not locations:
        raise ValueError("No source locations.")
    data["catalog_sha256"] = manifest["assets"]["catalogue.json"]["sha256"]
    return data


def load_catalogue(directory=None):
    """Read pinned, offline evidence; malformed data fails before generation."""
    try:
        return _load_catalogue(directory)
    except (KeyError, TypeError, IndexError, AttributeError) as error:
        raise ValueError(f"Malformed Uzbek source catalogue: {error}") from error


def building_geometry(location, house):
    value = int(digest(("|".join(location) + ":" + str(house)).encode("utf-8"))[:12], 16)
    return 2 + value % 5, 4 + (value // 5) % 9


def _name_pairs(data):
    observed = {tuple(p) for g in data["name_groups"] for p in g["observed_pairs"]}
    return sorted({(a, b) for g in data["name_groups"] for a in g["given_names"]
                   for b in g["family_names"] if a.casefold() != b.casefold() and (a, b) not in observed})


def generate_records(total=10000, seed=None):
    if type(total) is not int or not 1 <= total <= MAX_RECORDS:
        raise ValueError(f"count must be an integer between 1 and {MAX_RECORDS}.")
    _seed(seed)
    data = load_catalogue()
    pairs = _name_pairs(data)
    if total > len(pairs):
        raise ValueError(f"Name capacity exceeded ({len(pairs)} unique synthetic pairs).")
    if total > len(data["locations"]) * (MAX_HOUSE - 1):
        raise ValueError("Conservative premise capacity exceeded.")
    rng = random.Random(seed)
    rng.shuffle(pairs)
    sites = list(data["locations"])
    records, used = [], set()
    for index in range(total):
        if index % len(sites) == 0:
            rng.shuffle(sites)
        loc = sites[index % len(sites)]
        for _ in range(10000):
            house = rng.randint(1, MAX_HOUSE)
            if str(house) == loc["reference_house"]:
                continue
            line = f"{loc['street']}, {house}-uy"
            if rng.random() < 0.35:
                floors, units = building_geometry(location_key(loc), house)
                line += f", {rng.randint(1, floors) * 100 + rng.randint(1, units)}-xonadon"
            address_key = (*location_key(loc), line)
            if address_key not in used:
                used.add(address_key)
                break
        else:
            raise ValueError("Cannot find an unused premise; reduce count.")
        records.append(("Uzbekistan", " ".join(pairs[index]), loc["region"], loc["city"], line, loc["address2"], loc["postcode"]))
    validate_records(records, data)
    return records


def _record_location(record, data):
    match = ADDRESS.fullmatch(record[4])
    if match is None:
        raise ValueError("Invalid Uzbek premise template.")
    key = (record[2], record[3], match[1], record[5], record[6])
    loc = next((l for l in data["locations"] if location_key(l) == key), None)
    if loc is None:
        raise ValueError("Street/area/postcode tuple outside sourced catalogue.")
    house = int(match[2])
    if house > MAX_HOUSE:
        raise ValueError("Synthetic house number exceeds supported range.")
    if str(house) == loc["reference_house"]:
        raise ValueError("Synthetic premise repeats source reference house.")
    if match[3]:
        floors, units = building_geometry(key, house)
        if int(match[3]) > floors or not 1 <= int(match[4]) <= units:
            raise ValueError("Apartment exceeds stable building geometry.")
    return loc


def validate_records(records, data=None):
    data = load_catalogue() if data is None else data
    if not records or len(records) > MAX_RECORDS:
        raise ValueError("Empty or oversized batch.")
    pairs = set(_name_pairs(data))
    names, addresses = set(), set()
    for record in records:
        if len(record) != 7 or any(not _clean(s) for s in record):
            raise ValueError("Records require seven nonempty NFC fields without hidden controls.")
        if record[0] != "Uzbekistan" or any(not _latin(s) for s in record[1:6]):
            raise ValueError("Country or Uzbek Latin text mismatch.")
        pair = tuple(record[1].split(" "))
        if pair not in pairs or record[1] in names:
            raise ValueError("Invalid, observed, mixed morphology or repeated name.")
        names.add(record[1])
        loc = _record_location(record, data)
        key = (*location_key(loc), record[4])
        if key in addresses:
            raise ValueError("Repeated complete address.")
        addresses.add(key)
    return True


def build_provenance(records, seed=None, *, start_sequence=1, original_count=None):
    _seed(seed)
    if seed is None:
        raise ValueError("An explicit numeric seed is required for provenance/publication.")
    data = load_catalogue()
    validate_records(records, data)
    original_count = len(records) if original_count is None else original_count
    if (type(start_sequence) is not int or type(original_count) is not int or
            not 1 <= start_sequence <= original_count <= MAX_RECORDS or
            start_sequence + len(records) - 1 != original_count):
        raise ValueError("Provenance must describe a full batch or its contiguous suffix.")
    context = {"seed": str(seed), "original_count": original_count,
               "manifest_sha256": MANIFEST_SHA256, "generator_version": VERSION,
               "name_profile": "source_patronymic_morphology_not_demographic_certification",
               "address_profile": "sourced_street_house_1_to_2999_stable_flat_geometry_v1"}
    fingerprint = digest(json.dumps(context, sort_keys=True, separators=(",", ":")).encode("utf-8"))
    entries = []
    for sequence, record in enumerate(records, start_sequence):
        loc = _record_location(record, data)
        block_hash = digest(("\n".join(record) + "\n").encode("utf-8"))
        entries.append({
            "schema_version": 2, "data_kind": "synthetic_consistent",
            "generator_version": VERSION, "sequence": sequence,
            "original_count": original_count,
            "batch_fingerprint": fingerprint,
            "record_id": f"syn-{block_hash[:16]}-{sequence:05d}",
            "block_sha256": block_hash, "seed": None if seed is None else str(seed),
            "pattern": "U4_SYNTHETIC_FLAT" if "-xonadon" in record[4] else "U1_SYNTHETIC_HOUSE",
            "location_code": loc["location_code"],
            "location_code_kind": "local_catalogue_index_not_government_code",
            "catalog_sha256": data["catalog_sha256"], "catalogue_sha256": data["catalog_sha256"],
            "manifest_sha256": MANIFEST_SHA256, "output_language": "uz-Latn",
            "name_combination_is_synthetic": True,
            "name_profile": "source_patronymic_morphology_not_demographic_certification",
            "address_profile": context["address_profile"],
            "postal_evidence": "source_office_reference_not_synthetic_delivery_verified",
            "address_evidence": "sourced_street_area_postcode_with_synthetic_premise",
            "address2_role": loc["address2_role"], "source_row_id": loc["source_row_id"],
            "house_or_building_is_synthetic": True,
            "administrative_evidence": "partial_source_snapshot_reference_labels_not_nationwide_coverage",
            "legal_name_verified": False, "postal_delivery_verified": False,
            "language_reviewed": False,
            "native_name_review_completed": False, "native_address_review_completed": False,
        })
    return entries


def verify_files(output, provenance):
    text = Path(output).read_bytes().decode("utf-8")
    lines = text.splitlines()
    if not lines or len(lines) % 7 or text != "\n".join(lines) + "\n":
        raise ValueError("Queue requires UTF-8, LF and seven nonblank lines per record.")
    records = [tuple(lines[i:i + 7]) for i in range(0, len(lines), 7)]
    validate_records(records)
    meta_text = Path(provenance).read_bytes().decode("utf-8")
    meta_lines = meta_text.splitlines()
    if not meta_lines or meta_text != "\n".join(meta_lines) + "\n":
        raise ValueError("Provenance requires LF JSONL.")
    entries = [json.loads(line) for line in meta_lines]
    if len(entries) != len(records) or any(not isinstance(e, dict) for e in entries):
        raise ValueError("Provenance count or structure mismatch.")
    first = entries[0]
    seed = first.get("seed")
    if seed is not None and (not isinstance(seed, str) or not re.fullmatch(r"0|[1-9][0-9]*", seed)):
        raise ValueError("Invalid provenance numeric seed string.")
    count, start = first.get("original_count"), first.get("sequence")
    if type(count) is not int or type(start) is not int or not 1 <= start <= count <= MAX_RECORDS or start + len(entries) - 1 != count:
        raise ValueError("Invalid original count or suffix sequences.")
    for offset, entry in enumerate(entries):
        if (type(entry.get("sequence")) is not int or type(entry.get("original_count")) is not int or
                entry.get("sequence") != start + offset or entry.get("original_count") != count or entry.get("seed") != seed):
            raise ValueError("Inconsistent provenance batch metadata.")
    tail = entries[-len(records):]
    expected = build_provenance(records, None if seed is None else int(seed), start_sequence=count - len(records) + 1, original_count=count)
    if json.dumps(tail, sort_keys=True, ensure_ascii=False) != json.dumps(expected, sort_keys=True, ensure_ascii=False):
        raise ValueError("Provenance does not match queue/catalogue.")
    # The matching retained suffix must preserve batch metadata and source roles.
    variable = {"sequence", "record_id", "block_sha256", "pattern", "location_code", "address2_role", "source_row_id"}
    invariant = {k: v for k, v in expected[0].items() if k not in variable}
    locations = {l["location_code"]: l for l in load_catalogue()["locations"]}
    for entry in entries:
        loc = locations.get(entry.get("location_code"))
        block_hash = entry.get("block_sha256")
        if (set(entry) != set(expected[0]) or {k: v for k, v in entry.items() if k not in variable} != invariant or
                not isinstance(block_hash, str) or not re.fullmatch(r"[0-9a-f]{64}", block_hash) or
                entry["record_id"] != f"syn-{block_hash[:16]}-{entry['sequence']:05d}" or
                entry["pattern"] not in {"U1_SYNTHETIC_HOUSE", "U4_SYNTHETIC_FLAT"} or loc is None or
                entry["source_row_id"] != loc["source_row_id"] or entry["address2_role"] != loc["address2_role"]):
            raise ValueError("Invalid consumed-row provenance evidence.")
    return records


def _stage(path, content):
    path.parent.mkdir(parents=True, exist_ok=True)
    descriptor, name = tempfile.mkstemp(prefix=path.name + ".", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(descriptor, "wb") as stream:
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
    except BaseException:
        Path(name).unlink(missing_ok=True)
        raise
    return Path(name)


def save_records(records, file_path=OUTPUT_FILE, provenance_path=None, seed=None):
    records = list(records)
    entries = build_provenance(records, seed)
    output = Path(file_path).resolve()
    provenance = (Path(provenance_path) if provenance_path is not None else
                  (PROVENANCE_QUEUE_FILE if output == OUTPUT_FILE else
                   output.with_name(output.stem.lower() + "_address_pattern_log.txt"))).resolve()
    paths = output, provenance
    if output == provenance or (output.exists() and provenance.exists() and os.path.samefile(output, provenance)):
        raise ValueError("Queue and provenance must have distinct paths.")
    protected = [*ROOT.glob("*.py"), *ROOT.glob("*.bak"), * (ROOT / "data").rglob("*")]
    for path in paths:
        if path.is_dir() or ROOT / "data" in path.parents:
            raise ValueError("Output cannot overwrite source data.")
        if any(path == src.resolve() or (path.exists() and src.is_file() and os.path.samefile(path, src)) for src in protected):
            raise ValueError("Output cannot overwrite generator/source assets.")
    payloads = [("\n".join("\n".join(r) for r in records) + "\n").encode("utf-8"),
                ("".join(json.dumps(e, ensure_ascii=False, sort_keys=True) + "\n" for e in entries)).encode("utf-8")]
    staged, backups, published = [], {}, []
    try:
        for path, content in zip(paths, payloads):
            staged.append(_stage(path, content))
        verify_files(*staged)
        for path in paths:
            if path.exists():
                backups[path] = _stage(path, path.read_bytes())
        try:
            for source, target in zip(staged, paths):
                os.replace(source, target)
                published.append(target)
            verify_files(*paths)
        except BaseException as error:
            failures = []
            for path in reversed(published):
                try:
                    if path in backups:
                        os.replace(backups[path], path)
                    else:
                        path.unlink(missing_ok=True)
                except OSError:
                    failures.append(str(path))
            if failures:
                recovery = {str(k): str(v) for k, v in backups.items() if v.exists()}
                backups = {}
                raise RuntimeError(f"Rollback failed: {failures}; recovery files: {recovery}") from error
            raise
    finally:
        for path in [*staged, *backups.values()]:
            path.unlink(missing_ok=True)
    return paths


def statistics(records):
    validate_records(records)
    return {"records": len(records), "lines": 7 * len(records),
            "regions": len({r[2] for r in records}), "cities": len({(r[2], r[3]) for r in records}),
            "source_locations": len({(r[2], r[3], ADDRESS.fullmatch(r[4])[1], r[5], r[6]) for r in records}),
            "address_patterns": dict(Counter("flat" if "-xonadon" in r[4] else "house" for r in records)),
            "native_name_review_completed": False, "native_address_review_completed": False}


def main():
    parser = argparse.ArgumentParser(description=__doc__, epilog="Independent entrypoint; consumers are not switched automatically. Default paths overwrite the shared queue pair when generation is requested.")
    parser.add_argument("--count", type=int, default=10000)
    parser.add_argument("--seed", type=int)
    parser.add_argument("--output", type=Path, help=f"Queue destination (default: {OUTPUT_FILE}).")
    parser.add_argument("--provenance-output", type=Path)
    parser.add_argument("--check-only", action="store_true", help="Generate and validate in memory without writing.")
    parser.add_argument("--verify-files", action="store_true", help="Verify existing explicit --output and --provenance-output, including a remaining suffix.")
    args = parser.parse_args()
    try:
        if args.verify_files:
            if args.provenance_output is None or args.output is None:
                raise ValueError("--verify-files requires explicit --output and --provenance-output.")
            records = verify_files(args.output, args.provenance_output)
            print(json.dumps(statistics(records), ensure_ascii=False, indent=2))
            return
        seed = args.seed if args.seed is not None else secrets.randbits(64)
        records = generate_records(args.count, seed)
        if not args.check_only:
            output, provenance = save_records(records, args.output or OUTPUT_FILE, args.provenance_output, seed)
            print(f"Queue: {output}\nProvenance: {provenance}")
        print(json.dumps({"seed": seed, **statistics(records)}, ensure_ascii=False, indent=2))
    except (OSError, ValueError, RuntimeError, KeyError, TypeError) as error:
        parser.exit(1, f"Error: {error}\n")


if __name__ == "__main__":
    main()
