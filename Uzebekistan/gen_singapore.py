"""Offline Singapore English-profile synthetic seven-line test generator.

Source block/street/building/postcode tuples are kept intact. Unit identifiers
are a bounded format-test grid, not verified units or building geometry. The
limited English/romanised Chinese name profile is not a population model.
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
DATA_DIR = ROOT / "data" / "singapore"
CATALOGUE = DATA_DIR / "catalogue.json"
MANIFEST_FILE = DATA_DIR / "manifest.json"
MANIFEST_SHA256 = "c77d0e132e6e2d3849e89c6e2fea80b686adb55dac9f870a9b27d8158d340c73"
VERSION = "singapore-synthetic-english-v1"
DEFAULT_COUNT = 1000
MAX_RECORDS = 100000
NAME_PROFILE = "source_whole_english_and_romanised_chinese_components_v1"
NAME_SCOPE = "limited_romanised_chinese_name_shapes_not_all_singapore_communities"
UNIT_PROFILE = "synthetic_unit_format_grid_v1"
NAME_PHRASE = re.compile(r"[A-Za-z]+(?: [A-Za-z]+)*")
UNIT_LINE = re.compile(r"#([0-9]{2})-([0-9]{2})(?: (.+))?")


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def _clean(value):
    return (isinstance(value, str) and bool(value) and value == value.strip()
            and value == unicodedata.normalize("NFC", value)
            and not any(unicodedata.category(c).startswith("C") or c in "\u2028\u2029" for c in value))


def _english(value):
    return (_clean(value) and any(c.isalpha() for c in value)
            and all(c in " -,.()/'&#" or c in "0123456789"
                    or "A" <= c <= "Z" or "a" <= c <= "z" for c in value))


def _seed(seed):
    if seed is not None and (type(seed) is not int or seed < 0):
        raise ValueError("seed must be a nonnegative integer, not a bool.")


def _source_unit(row):
    """Numeric padding is insignificant; alphabetic source suffixes stay intact."""
    floor, unit = row["LEVEL_NO"], row["UNIT_NO"]
    if not isinstance(floor, str) or not isinstance(unit, str):
        raise ValueError("Source floor and unit must be strings.")
    if re.fullmatch(r"[0-9]+", floor) and re.fullmatch(r"[0-9]+", unit):
        return int(floor), int(unit)
    return floor, unit


def location_key(loc):
    return loc["state"], loc["city"], loc["block"], loc["street"], loc["building_name"], loc["postcode"]


def _load_catalogue(directory=None):
    directory = DATA_DIR if directory is None else Path(directory)
    raw = (directory / "manifest.json").read_bytes()
    if digest(raw) != MANIFEST_SHA256:
        raise ValueError("Manifest changed; reviewed source pins are required.")
    manifest = json.loads(raw)
    expected_assets = {"catalogue.json", "names_source.json", "address_source.json"}
    if type(manifest.get("schema_version")) is not int or manifest["schema_version"] != 1 or set(manifest.get("assets", {})) != expected_assets:
        raise ValueError("Invalid Singapore fixture manifest.")
    assets = {}
    for name, item in manifest["assets"].items():
        content = (directory / name).read_bytes()
        if digest(content) != item.get("sha256") or len(content) != item.get("bytes"):
            raise ValueError(f"Source asset changed: {name}")
        assets[name] = json.loads(content)
    data, names, addresses = (assets[n] for n in ("catalogue.json", "names_source.json", "address_source.json"))
    if any(type(a.get("schema_version")) is not int or a["schema_version"] != 1 for a in (data, names, addresses)):
        raise ValueError("Invalid source snapshot schema.")
    if (data.get("language") != "en-SG" or data.get("name_profile") != NAME_PROFILE
            or data.get("name_curation_version") != "sg_displayed_name_roles_v1"
            or data.get("name_scope") != NAME_SCOPE or data.get("unit_profile") != UNIT_PROFILE
            or data.get("unit_floor_values") != [1, 8] or data.get("unit_number_values") != [1, 16]
            or any(type(v) is not int for v in data["unit_floor_values"] + data["unit_number_values"])):
        raise ValueError("Invalid Singapore language/name/unit profile.")
    name_rows = {r["source_row_id"]: r for r in names["rows"]}
    address_rows = {r["OBJECTID"]: r for r in addresses["rows"]}
    if len(name_rows) != len(names["rows"]) or len(address_rows) != len(addresses["rows"]):
        raise ValueError("Duplicate source row identifier.")
    for row_id, row in name_rows.items():
        if (type(row_id) is not int or row_id < 1 or not _english(row["name"])
                or re.sub(r"^(?:Assoc Prof|Prof|Dr|Mr|Mrs|Ms|Miss) ", "", row["full_label"]) != row["name"]
                or not row["url"].startswith("https://www.parliament.gov.sg/mps/list-of-current-mps/mp/details/")):
            raise ValueError("Invalid displayed-name source evidence.")
    decided = set()
    for decision in data["role_decisions"]:
        row_id = decision["source_row_id"]
        if type(row_id) is not int or row_id not in name_rows or row_id in decided:
            raise ValueError("Invalid/repeated name-role source row.")
        decided.add(row_id)
        english, family, given = (decision[k] for k in ("english_given", "family", "romanised_given"))
        if (not isinstance(family, str) or not re.fullmatch(r"[A-Za-z]+", family)
                or any(v is not None and (not isinstance(v, str) or NAME_PHRASE.fullmatch(v) is None)
                       for v in (english, given)) or (english is None and given is None)):
            raise ValueError("Invalid intact name component.")
        normal = " ".join(v for v in (english, family, given) if v is not None)
        suffix = " ".join(v for v in (family, given, english) if v is not None)
        if name_rows[row_id]["name"] not in {normal, suffix}:
            raise ValueError("Curated name roles disagree with displayed source label.")
    excluded = data["excluded_name_source_row_ids"]
    if (not decided or any(type(i) is not int for i in excluded) or len(set(excluded)) != len(excluded)
            or set(excluded) != set(name_rows) - decided):
        raise ValueError("Name exclusion decisions do not partition the source.")
    keys, source_ids = set(), set()
    for index, loc in enumerate(data["locations"], 1):
        key = location_key(loc)
        source_id = loc["source_row_id"]
        if (loc["location_code"] != f"{index:06d}" or key in keys or source_id in source_ids
                or type(source_id) is not int or source_id not in address_rows
                or loc["state"] != "Singapore" or loc["city"] != "Singapore"
                or not re.fullmatch(r"[1-9][0-9]*[A-Z]?", loc["block"])
                or not _english(loc["street"])
                or not re.fullmatch(r"[0-9]{6}", loc["postcode"])
                or (loc["building_name"] is not None and not _english(loc["building_name"]))):
            raise ValueError("Invalid/repeated Singapore source location.")
        keys.add(key)
        source_ids.add(source_id)
        row = address_rows[source_id]
        if any(loc[field] != row[source_field] for field, source_field in (
                ("block", "BLOCK_NO"), ("street", "STREET_NAME"),
                ("building_name", "BUILDING_NAME"), ("postcode", "POSTAL_CODE"))):
            raise ValueError("Block/street/building/postcode tuple disagrees with source.")
        _source_unit(row)
    if not keys or source_ids != set(address_rows):
        raise ValueError("Location decisions do not cover the loaded source rows.")
    data["catalog_sha256"] = manifest["assets"]["catalogue.json"]["sha256"]
    data["name_source_rows"] = name_rows
    data["address_source_rows"] = address_rows
    return data


def load_catalogue(directory=None):
    """Read pinned offline fixtures; no network calls occur during generation."""
    try:
        return _load_catalogue(directory)
    except (KeyError, TypeError, IndexError, AttributeError) as error:
        raise ValueError(f"Malformed Singapore source catalogue: {error}") from error


def name_candidates(data):
    """Return sorted full names from intact curated roles, excluding identities."""
    decisions = data["role_decisions"]
    english = sorted({r["english_given"] for r in decisions if r["english_given"]})
    families = sorted({r["family"] for r in decisions})
    given = sorted({r["romanised_given"] for r in decisions if r["romanised_given"]})
    excluded = {r["name"].casefold() for r in data["name_source_rows"].values()}
    for row in decisions:
        e, f, g = (row[k] for k in ("english_given", "family", "romanised_given"))
        excluded.add(" ".join(v for v in (e, f, g) if v).casefold())
        excluded.add(" ".join(v for v in (f, g, e) if v).casefold())
        # Also exclude shortened representations of every observed identity.
        if e:
            excluded.add(f"{e} {f}".casefold())
        if g:
            excluded.add(f"{f} {g}".casefold())
    candidates = {f"{e} {f}" for e in english for f in families}
    candidates.update(f"{f} {g}" for f in families for g in given)
    candidates.update(f"{e} {f} {g}" for e in english for f in families for g in given)
    return sorted(name for name in candidates if name.casefold() not in excluded
                  and len({token.casefold() for token in name.split()}) == len(name.split()))


def unit_options(loc, data):
    """A format grid only; these values do not assert a building's floor count."""
    reference = _source_unit(data["address_source_rows"][loc["source_row_id"]])
    f0, f1 = data["unit_floor_values"]
    u0, u1 = data["unit_number_values"]
    return [(f, u) for f in range(f0, f1 + 1) for u in range(u0, u1 + 1)
            if (f, u) != reference]


def address_capacity(data):
    return sum(len(unit_options(loc, data)) for loc in data["locations"])


def _role_rng(seed, role):
    return random.Random(int(digest(f"{VERSION}:{seed}:{role}".encode()), 16))


def _generate(total, seed, data):
    names = name_candidates(data)
    capacity = min(len(names), address_capacity(data), MAX_RECORDS)
    if type(total) is not int or not 1 <= total <= MAX_RECORDS:
        raise ValueError(f"count must be an integer between 1 and {MAX_RECORDS}, not a bool.")
    if total > capacity:
        raise ValueError(f"Capacity exceeded ({capacity} unique synthetic records; source/unit grid is not enlarged).")
    _role_rng(seed, "names").shuffle(names)
    options = {}
    for loc in data["locations"]:
        code = loc["location_code"]
        options[code] = unit_options(loc, data)
        _role_rng(seed, f"units:{code}").shuffle(options[code])
    cursors = Counter()
    rng = _role_rng(seed, "locations")
    records = []
    while len(records) < total:
        cycle = [loc for loc in data["locations"]
                 if cursors[loc["location_code"]] < len(options[loc["location_code"]])]
        rng.shuffle(cycle)
        for loc in cycle:
            if len(records) == total:
                break
            code = loc["location_code"]
            floor, unit = options[code][cursors[code]]
            cursors[code] += 1
            line2 = f"#{floor:02d}-{unit:02d}" + (f" {loc['building_name']}" if loc["building_name"] else "")
            records.append(("Singapore", names[len(records)], loc["state"], loc["city"],
                            f"{loc['block']} {loc['street']}", line2, loc["postcode"]))
    return records


def generate_records(total=DEFAULT_COUNT, seed=None):
    _seed(seed)
    effective_seed = secrets.randbits(64) if seed is None else seed
    data = load_catalogue()
    records = _generate(total, effective_seed, data)
    validate_records(records, data)
    return records


def _record_location(record, data):
    match = UNIT_LINE.fullmatch(record[5])
    if match is None:
        raise ValueError("Invalid Singapore #floor-unit template.")
    loc = next((loc for loc in data["locations"] if record[2] == loc["state"]
                and record[3] == loc["city"] and record[4] == f"{loc['block']} {loc['street']}"
                and match[3] == loc["building_name"] and record[6] == loc["postcode"]), None)
    if loc is None:
        raise ValueError("Block/street/building/postcode tuple outside source catalogue.")
    if (int(match[1]), int(match[2])) not in unit_options(loc, data):
        raise ValueError("Unit outside bounded format grid or repeats the source office unit.")
    return loc


def validate_records(records, data=None):
    data = load_catalogue() if data is None else data
    if not isinstance(records, (list, tuple)) or not records or len(records) > MAX_RECORDS:
        raise ValueError("Empty, oversized or invalid batch.")
    candidates = set(name_candidates(data))
    names, addresses = set(), set()
    for record in records:
        if not isinstance(record, (tuple, list)) or len(record) != 7 or any(not _clean(s) for s in record):
            raise ValueError("Records require seven nonempty NFC fields without hidden controls.")
        if record[0] != "Singapore" or any(not _english(s) for s in record[1:5]):
            raise ValueError("Country or Singapore English-profile text mismatch.")
        if record[1] not in candidates or record[1].casefold() in names:
            raise ValueError("Invalid, observed or repeated name.")
        names.add(record[1].casefold())
        loc = _record_location(record, data)
        key = (loc["location_code"], record[5])
        if key in addresses:
            raise ValueError("Repeated complete address.")
        addresses.add(key)
    return True


def build_provenance(records, seed=None, *, start_sequence=1, original_count=None):
    _seed(seed)
    if seed is None:
        raise ValueError("An explicit numeric seed is required for provenance/publication.")
    data = load_catalogue()
    records = list(records)
    validate_records(records, data)
    count = len(records) if original_count is None else original_count
    if (type(start_sequence) is not int or type(count) is not int
            or not 1 <= start_sequence <= count <= MAX_RECORDS
            or start_sequence + len(records) - 1 != count):
        raise ValueError("Provenance must describe a complete batch or its matching contiguous suffix.")
    expected = _generate(count, seed, data)[start_sequence - 1:]
    if [tuple(record) for record in records] != expected:
        raise ValueError("Records do not match the original seed/count/source generation context.")
    context = {"seed": str(seed), "original_count": count, "generator_version": VERSION,
               "manifest_sha256": MANIFEST_SHA256, "name_profile": NAME_PROFILE,
               "unit_profile": UNIT_PROFILE, "state_city_mapping": "city_state_both_singapore"}
    fingerprint = digest(json.dumps(context, sort_keys=True, separators=(",", ":")).encode())
    entries = []
    for sequence, record in enumerate(records, start_sequence):
        loc = _record_location(record, data)
        match = UNIT_LINE.fullmatch(record[5])
        block_hash = digest(("\n".join(record) + "\n").encode("utf-8"))
        entries.append({
            "schema_version": 2, "data_kind": "synthetic_consistent", "generator_version": VERSION,
            "sequence": sequence, "original_count": count, "seed": str(seed),
            "batch_fingerprint": fingerprint, "record_id": f"syn-{block_hash[:16]}-{sequence:05d}",
            "block_sha256": block_hash, "pattern": "U4_SYNTHETIC_UNIT",
            "location_code": loc["location_code"], "location_code_kind": "local_catalogue_index_not_government_code",
            "source_row_id": loc["source_row_id"], "catalog_sha256": data["catalog_sha256"],
            "manifest_sha256": MANIFEST_SHA256, "output_language": "en-SG",
            "name_profile": NAME_PROFILE, "name_scope": NAME_SCOPE, "name_combination_is_synthetic": True,
            "address_profile": UNIT_PROFILE, "address2_role": "synthetic_unit_with_source_building_name_when_available",
            "state_city_mapping": context["state_city_mapping"],
            "administrative_evidence": "singapore_city_state_mapping_not_two_administrative_levels",
            "address_evidence": "source_premise_reference_with_synthetic_unit",
            "postal_evidence": "hdb_branch_source_premise_reference_not_unit_delivery_verified",
            "premise_is_synthetic": False, "unit_is_synthetic": True,
            "unit_floor": int(match[1]), "unit_number": int(match[2]),
            "floor_count_verified": False, "unit_exists_verified": False,
            "legal_name_verified": False, "postal_delivery_verified": False, "language_reviewed": False,
            "native_name_review_completed": False, "native_address_review_completed": False,
        })
    return entries


def verify_files(output, provenance):
    text = Path(output).read_bytes().decode("utf-8")
    lines = text.splitlines()
    if not lines or len(lines) % 7 or text != "\n".join(lines) + "\n":
        raise ValueError("Queue requires canonical UTF-8 LF and seven lines per record.")
    records = [tuple(lines[i:i + 7]) for i in range(0, len(lines), 7)]
    meta_text = Path(provenance).read_bytes().decode("utf-8")
    meta_lines = meta_text.splitlines()
    if not meta_lines or meta_text != "\n".join(meta_lines) + "\n":
        raise ValueError("Provenance requires canonical UTF-8 LF JSONL.")
    entries = [json.loads(line) for line in meta_lines]
    if len(entries) != len(records) or any(not isinstance(entry, dict) for entry in entries):
        raise ValueError("Provenance count or structure mismatch.")
    first = entries[0]
    seed = first.get("seed")
    if not isinstance(seed, str) or re.fullmatch(r"0|[1-9][0-9]*", seed) is None:
        raise ValueError("Invalid provenance numeric seed string.")
    count, start = first.get("original_count"), first.get("sequence")
    if (type(count) is not int or type(start) is not int or not 1 <= start <= count <= MAX_RECORDS
            or start + len(entries) - 1 != count):
        raise ValueError("Invalid original count or suffix sequences.")
    expected = build_provenance(records, int(seed), start_sequence=start, original_count=count)
    # Strict JSON equality distinguishes 2.0 from 2, and true from 1, on every row.
    if json.dumps(entries, sort_keys=True, ensure_ascii=False) != json.dumps(expected, sort_keys=True, ensure_ascii=False):
        raise ValueError("Provenance does not match queue/seed/catalogue.")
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
    protected = [*ROOT.glob("*.py"), *ROOT.glob("*.bak"), *(ROOT / "data").rglob("*")]
    for path in paths:
        if path.is_dir() or ROOT / "data" in path.parents:
            raise ValueError("Output cannot overwrite source data.")
        if any(path == source.resolve() or (path.exists() and source.is_file() and os.path.samefile(path, source))
               for source in protected):
            raise ValueError("Output cannot overwrite generator/source assets.")
    payloads = [("\n".join("\n".join(record) for record in records) + "\n").encode("utf-8"),
                ("".join(json.dumps(entry, ensure_ascii=False, sort_keys=True) + "\n" for entry in entries)).encode("utf-8")]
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
                recovery = {str(path): str(backup) for path, backup in backups.items() if backup.exists()}
                backups = {}
                raise RuntimeError(f"Rollback failed: {failures}; recovery files: {recovery}") from error
            raise
    finally:
        for path in [*staged, *backups.values()]:
            path.unlink(missing_ok=True)
    return paths


def statistics(records):
    data = load_catalogue()
    validate_records(records, data)
    return {"records": len(records), "lines": 7 * len(records),
            "unique_full_names": len({r[1] for r in records}),
            "unique_addresses": len({(r[4], r[5], r[6]) for r in records}),
            "source_locations_used": len({_record_location(r, data)["location_code"] for r in records}),
            "source_locations_available": len(data["locations"]),
            "name_capacity": len(name_candidates(data)), "address_capacity": address_capacity(data),
            "name_token_counts": dict(Counter(len(r[1].split()) for r in records)),
            "address1_length": {"min": min(len(r[4]) for r in records), "max": max(len(r[4]) for r in records)},
            "address2_length": {"min": min(len(r[5]) for r in records), "max": max(len(r[5]) for r in records)},
            "unit_profile": UNIT_PROFILE, "native_name_review_completed": False,
            "native_address_review_completed": False, "postal_delivery_verified": False}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, epilog="Independent entrypoint; does not register or switch consumers. Default generation replaces the shared queue pair; use --check-only for memory validation.")
    parser.add_argument("--count", type=int, default=DEFAULT_COUNT)
    parser.add_argument("--seed", type=int)
    parser.add_argument("--output", type=Path, help=f"Queue destination (default: {OUTPUT_FILE}).")
    parser.add_argument("--provenance-output", type=Path)
    parser.add_argument("--check-only", action="store_true", help="Generate and validate in memory without writing.")
    parser.add_argument("--verify-files", action="store_true", help="Verify explicit queue/provenance paths, including a retained suffix.")
    args = parser.parse_args(argv)
    try:
        if args.verify_files:
            if args.output is None or args.provenance_output is None:
                raise ValueError("--verify-files requires explicit --output and --provenance-output.")
            records = verify_files(args.output, args.provenance_output)
            print(json.dumps(statistics(records), ensure_ascii=False, indent=2))
            return 0
        seed = args.seed if args.seed is not None else secrets.randbits(64)
        records = generate_records(args.count, seed)
        if not args.check_only:
            output, provenance = save_records(records, args.output or OUTPUT_FILE, args.provenance_output, seed)
            print(f"Queue: {output}\nProvenance: {provenance}")
        print(json.dumps({"seed": seed, **statistics(records)}, ensure_ascii=False, indent=2))
        return 0
    except (OSError, ValueError, RuntimeError, KeyError, TypeError) as error:
        parser.exit(1, f"Error: {error}\n")


if __name__ == "__main__":
    main()
