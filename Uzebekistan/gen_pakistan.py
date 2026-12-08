"""Offline Pakistani synthetic fixtures, seven nonblank lines per record.

Country / three-token name / postal region / city / Address1 /
delivery locality or office / five-digit delivery postcode.
See data/pakistan/README.txt for evidence and limitations.
"""
from __future__ import annotations

import argparse
from collections import Counter, defaultdict
import hashlib
from html.parser import HTMLParser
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
CATALOGUE = ROOT / "data" / "pakistan" / "catalogue.json"
CATALOGUE_SHA256 = "44aceea97c96ffa222daf0b9d721299bdfb34345eed059da7f5494a1824ddcec"
URDU_FILE = CATALOGUE.parent / "urdu.json"
URDU_SHA256 = "b242c5edb4bcac3c0e48655212719e532d3ea7082969fa505ebb51310667c768"
VERSION = "pakistan-synthetic-urdu-v2"
TO_URDU = str.maketrans("0123456789", "۰۱۲۳۴۵۶۷۸۹")
FROM_URDU = str.maketrans("۰۱۲۳۴۵۶۷۸۹", "0123456789")
MAX_RECORDS = 100000
HOUSE = re.compile(r"مکان نمبر ([1-9][0-9]{0,3})(?:/([1-9][0-9]?))?")
FLAT = re.compile(r"فلیٹ ([1-6])([0-9]{2})، منزل ([1-6])، عمارت ([1-9][0-9]{0,3})")


def is_urdu(text):
    """Allow Urdu letters/marks, Urdu digits and address punctuation, never bidi controls."""
    return (isinstance(text, str) and bool(text) and
            unicodedata.normalize("NFC", text) == text and
            any("\u0600" <= c <= "\u06ff" and unicodedata.category(c).startswith("L") for c in text) and
            all(c in " -/()،" or
                ("\u0600" <= c <= "\u06ff" and
                 (unicodedata.category(c)[0] in "LM" or c in "۰۱۲۳۴۵۶۷۸۹"))
                for c in text))


def localize_catalogue(data):
    raw = URDU_FILE.read_bytes()
    if digest(raw) != URDU_SHA256:
        raise ValueError("Urdu mapping changed; review before updating its pinned SHA256.")
    mapping = json.loads(raw)
    expected = {
        "names": set(data["given_names"] + data["final_components"]),
        "cities": {loc["city"] for loc in data["locations"]},
        "regions": {loc["region"] for loc in data["locations"]},
        "localities": {loc["locality"] for loc in data["locations"]},
    }
    for key, keys in expected.items():
        if set(mapping[key]) != keys or any(not is_urdu(v) for v in mapping[key].values()):
            raise ValueError(f"Incomplete or invalid Urdu mapping: {key}")
    if any(len(v.split()) != 1 for v in mapping["names"].values()):
        raise ValueError("Each name component must remain one Urdu token.")
    for key in ("given_names", "final_components"):
        data[key] = sorted({mapping["names"][n] for n in data[key]})
    data["name_evidence"] = [
        " ".join(mapping["names"][n] for n in name.split())
        for name in data["name_evidence"]
        if all(n in mapping["names"] for n in name.split())
    ]
    for loc in data["locations"]:
        for key, group in (("region", "regions"), ("city", "cities"), ("locality", "localities")):
            loc[key] = mapping[group][loc[key]]
    if len({location_key(loc) for loc in data["locations"]}) != len(data["locations"]):
        raise ValueError("Urdu localization collapsed distinct catalogue locations.")
    data["name_profile"] = "synthetic_three_component_masculine_urdu_v2"
    return data


def digest(data):
    return hashlib.sha256(data).hexdigest()


class PostalTable(HTMLParser):
    def __init__(self):
        super().__init__()
        self.rows, self.row, self.cell = [], [], None

    def handle_starttag(self, tag, attrs):
        if tag == "tr":
            self.row = []
        if tag in ("td", "th"):
            self.cell = []

    def handle_data(self, data):
        if self.cell is not None:
            self.cell.append(data)

    def handle_endtag(self, tag):
        if tag in ("td", "th") and self.cell is not None:
            self.row.append(" ".join("".join(self.cell).split()))
            self.cell = None
        if tag == "tr" and self.row:
            self.rows.append(tuple(self.row))


def load_catalogue():
    raw = CATALOGUE.read_bytes()
    if digest(raw) != CATALOGUE_SHA256:
        raise ValueError("Catalogue changed: review evidence before updating its pinned SHA256.")
    data = json.loads(raw)
    parser = PostalTable()
    parser.feed((CATALOGUE.parent / "postal_source.html").read_text(encoding="utf-8-sig"))
    delivery = {r for r in parser.rows if len(r) == 5 and re.fullmatch(r"[1-9][0-9]{4}", r[1])}
    keys = set()
    for location in data["locations"]:
        row = tuple(location["source_row"])
        if row not in delivery or (location["locality"], location["postcode"], location["region"]) != (row[0], row[1], row[3]):
            raise ValueError("Location disagrees with Pakistan Post delivery-office source.")
        key = location_key(location)
        if key in keys:
            raise ValueError("Duplicate catalogue location.")
        keys.add(key)
    for key in ("given_names", "final_components"):
        pool = data[key]
        if len(pool) != len(set(pool)) or len(pool) < 3 or any(not re.fullmatch("[A-Z][a-z]+", n) for n in pool):
            raise ValueError("Invalid name pool.")
    return localize_catalogue(data)


def location_key(loc):
    return loc["region"], loc["city"], loc["locality"], loc["postcode"]


class BalancedPicker:
    """Choose randomly among the least-used eligible items, counting accepted draws."""
    def __init__(self, values, rng):
        self.values, self.rng = tuple(values), rng
        self.counts = Counter({v: 0 for v in values})

    def pick(self, forbidden=()):
        eligible = [v for v in self.values if v not in forbidden]
        if not eligible:
            raise ValueError("No eligible choice.")
        least = min(self.counts[v] for v in eligible)
        choice = self.rng.choice([v for v in eligible if self.counts[v] == least])
        self.counts[choice] += 1
        return choice

    def undo(self, value):
        self.counts[value] -= 1


def building_geometry(location, building):
    value = int(digest(("|".join(location) + ":" + str(building)).encode())[:12], 16)
    return 2 + value % 5, 4 + (value // 5) % 9


def address(rng, loc):
    if rng.random() < 0.75:
        number = str(rng.randint(1, 5999))
        if rng.random() < 0.20:
            number += "/" + str(rng.randint(1, 24))
        return "مکان نمبر " + number.translate(TO_URDU)
    building = rng.randint(1, 9999)
    floors, units = building_geometry(loc, building)
    floor = rng.randint(1, floors)
    unit = rng.randint(1, units)
    return f"فلیٹ {floor}{unit:02d}، منزل {floor}، عمارت {building}".translate(TO_URDU)


def generate_records(total=10000, seed=None):
    if type(total) is not int or not 1 <= total <= MAX_RECORDS:
        raise ValueError(f"count must be an integer between 1 and {MAX_RECORDS}.")
    if seed is not None and (type(seed) is not int or seed < 0):
        raise ValueError("seed must be a nonnegative integer.")
    data = load_catalogue()
    rng = random.Random(seed)
    first = BalancedPicker(data["given_names"], rng)
    middle = BalancedPicker(data["given_names"], rng)
    last = BalancedPicker(data["final_components"], rng)
    by_city = defaultdict(list)
    for loc in data["locations"]:
        by_city[(loc["region"], loc["city"])].append(location_key(loc))
    city_picker = BalancedPicker(sorted(by_city), rng)
    local_pickers = {city: BalancedPicker(values, rng) for city, values in by_city.items()}
    records, used_names, used_addresses = [], set(), set()
    for _ in range(total):
        for attempt in range(500):
            a = first.pick()
            b = middle.pick({a})
            c = last.pick({a, b})
            name = f"{a} {b} {c}"
            if name not in used_names and name not in data["name_evidence"]:
                used_names.add(name)
                break
            first.undo(a)
            middle.undo(b)
            last.undo(c)
        else:
            raise ValueError("Cannot find a unique balanced name; reduce count.")
        city = city_picker.pick()
        loc = local_pickers[city].pick()
        for attempt in range(500):
            line = address(rng, loc)
            key = (*loc, line)
            if key not in used_addresses:
                used_addresses.add(key)
                break
        else:
            raise ValueError("Address capacity exceeded; reduce count.")
        region, city_name, locality, postcode = loc
        records.append(("Pakistan", name, region, city_name, line, locality, postcode))
    validate_records(records, data)
    return records


def validate_records(records, data=None):
    data = load_catalogue() if data is None else data
    if not records or len(records) > MAX_RECORDS:
        raise ValueError("Empty or oversized batch.")
    valid_locations = {location_key(loc) for loc in data["locations"]}
    names, addresses = set(), set()
    for record in records:
        if len(record) != 7 or any(not isinstance(s, str) or not s or s != s.strip() or
                                   any(unicodedata.category(c)[0] == "C" or c in "\u2028\u2029" for c in s) for s in record):
            raise ValueError("Records must contain seven nonempty lines without control characters.")
        country, name, region, city, line, locality, postcode = record
        if any(not is_urdu(value) for value in record[1:6]):
            raise ValueError("Lines 2 through 6 must contain Urdu text and Urdu address digits.")
        tokens = name.split(" ")
        if country != "Pakistan" or len(tokens) != 3 or len(set(tokens)) != 3:
            raise ValueError("Country/name format mismatch.")
        if tokens[0] not in data["given_names"] or tokens[1] not in data["given_names"] or tokens[2] not in data["final_components"]:
            raise ValueError("Name component outside reviewed pools.")
        if name in names or name in data["name_evidence"]:
            raise ValueError("Repeated name or unchanged source identity.")
        names.add(name)
        loc = (region, city, locality, postcode)
        if loc not in valid_locations or not re.fullmatch(r"[1-9][0-9]{4}", postcode):
            raise ValueError("Inconsistent region/city/locality/postcode.")
        numeric_line = line.translate(FROM_URDU)
        house, flat = HOUSE.fullmatch(numeric_line), FLAT.fullmatch(numeric_line)
        if house:
            if int(house[1]) > 5999 or (house[2] and int(house[2]) > 24):
                raise ValueError("House number out of range.")
        elif flat:
            floor, unit, explicit_floor, building = map(int, flat.groups())
            floors, units = building_geometry(loc, building)
            if floor != explicit_floor or floor > floors or not 1 <= unit <= units:
                raise ValueError("Flat/floor/building geometry mismatch.")
        else:
            raise ValueError("Invalid Address1.")
        address_key = (*loc, line)
        if address_key in addresses:
            raise ValueError("Repeated complete address.")
        addresses.add(address_key)


def build_provenance(records, seed=None):
    data = load_catalogue()
    indices = {location_key(loc): i for i, loc in enumerate(data["locations"], 1)}
    entries = []
    for sequence, record in enumerate(records, 1):
        loc = (record[2], record[3], record[5], record[6])
        # The queue consumers hash each seven-line block including its final LF.
        block_hash = digest(("\n".join(record) + "\n").encode("utf-8"))
        entries.append({
            "schema_version": 2, "data_kind": "synthetic_consistent",
            "generator_version": VERSION, "sequence": sequence,
            "record_id": f"syn-{block_hash[:16]}-{sequence:05d}",
            "block_sha256": block_hash, "seed": None if seed is None else str(seed),
            "pattern": ("U1_SYNTHETIC_HOUSE" if record[4].startswith("مکان نمبر ")
                        else "U4_SYNTHETIC_FLAT"),
            "location_code": f"{indices[loc]:06d}",
            "location_code_kind": "local_catalogue_index_not_government_code",
            "catalog_sha256": CATALOGUE_SHA256,
            "catalogue_sha256": CATALOGUE_SHA256,
            "urdu_mapping_sha256": URDU_SHA256,
            "output_language": "ur",
            "name_profile": data["name_profile"],
            "name_combination_is_synthetic": True,
            "final_component_role": "name_ending_not_necessarily_hereditary_surname",
            "postal_evidence": data["postal_source"],
            "address_evidence": "synthetic_premise_with_sourced_delivery_office",
            "house_or_building_is_synthetic": True,
        })
    return entries


def verify_files(output, provenance):
    raw = Path(output).read_bytes()
    text = raw.decode("utf-8")
    lines = text.splitlines()
    if not lines or len(lines) % 7 or text != "\n".join(lines) + "\n":
        raise ValueError("Queue must use LF, seven lines per record and no blank separators.")
    records = [tuple(lines[i:i + 7]) for i in range(0, len(lines), 7)]
    validate_records(records)
    entries = [json.loads(line) for line in Path(provenance).read_text(encoding="utf-8").splitlines()]
    if len(entries) != len(records):
        raise ValueError("Provenance count mismatch.")
    seed = entries[0].get("seed")
    if seed is not None and (not isinstance(seed, str) or not re.fullmatch("[0-9]+", seed)):
        raise ValueError("Invalid provenance seed.")
    if entries != build_provenance(records, None if seed is None else int(seed)):
        raise ValueError("Provenance does not match records/catalogue.")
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
    validate_records(records)
    output = Path(file_path).resolve()
    provenance = (Path(provenance_path) if provenance_path is not None
                  else (PROVENANCE_QUEUE_FILE if output == OUTPUT_FILE
                        else output.with_name(output.stem.lower() + "_address_pattern_log.txt"))).resolve()
    paths = (output, provenance)
    if output == provenance or (output.exists() and provenance.exists() and os.path.samefile(output, provenance)):
        raise ValueError("Queue and provenance must have different paths.")
    protected = [*ROOT.glob("*.py"), *ROOT.glob("*.bak"), *CATALOGUE.parent.rglob("*")]
    for path in paths:
        if path.is_dir() or path == CATALOGUE.parent or CATALOGUE.parent in path.parents:
            raise ValueError("Output cannot overwrite source data.")
        if any(path == src or (path.exists() and src.is_file() and os.path.samefile(path, src)) for src in protected):
            raise ValueError("Output cannot overwrite generator/source assets.")
    payloads = [
        ("\n".join("\n".join(r) for r in records) + "\n").encode("utf-8"),
        ("".join(json.dumps(e, ensure_ascii=True, sort_keys=True) + "\n"
                 for e in build_provenance(records, seed))).encode("utf-8"),
    ]
    staged, backups, published = [], {}, []
    try:
        for path, payload in zip(paths, payloads):
            staged.append(_stage(path, payload))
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
                backups = {}  # Preserve recovery copies if rollback itself fails.
                raise RuntimeError(f"Rollback failed for {failures}; recovery files: {recovery}") from error
            raise
    finally:
        for path in [*staged, *backups.values()]:
            path.unlink(missing_ok=True)
    return output, provenance


def statistics(records):
    tokens = [r[1].split() for r in records]
    return {
        "records": len(records), "lines": len(records) * 7,
        "distinct_name_tokens_by_position": [len({t[i] for t in tokens}) for i in range(3)],
        "max_name_token_frequency_by_position": [max(Counter(t[i] for t in tokens).values()) for i in range(3)],
        "regions": len({r[2] for r in records}),
        "cities": len({(r[2], r[3]) for r in records}),
        "delivery_localities": len({(r[2], r[3], r[5], r[6]) for r in records}),
        "address_patterns": dict(Counter("house" if r[4].startswith("مکان نمبر ") else "flat" for r in records)),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--count", type=int, default=10000)
    parser.add_argument("--seed", type=int)
    parser.add_argument("--output", type=Path, default=OUTPUT_FILE)
    parser.add_argument("--provenance-output", type=Path)
    parser.add_argument("--check-only", action="store_true", help="Generate and validate in memory; do not write output.")
    args = parser.parse_args()
    seed = args.seed if args.seed is not None else secrets.randbits(64)
    try:
        records = generate_records(args.count, seed)
        if not args.check_only:
            output, provenance = save_records(records, args.output, args.provenance_output, seed)
            print(f"Queue: {output}\nProvenance: {provenance}")
        print(json.dumps({"seed": seed, **statistics(records)}, ensure_ascii=True, indent=2))
    except (OSError, ValueError, RuntimeError) as error:
        parser.exit(1, f"Error: {error}\n")


if __name__ == "__main__":
    main()
