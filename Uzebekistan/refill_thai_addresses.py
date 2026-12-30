"""Top up the shared V18 SQLite store to an available balance per province."""
from __future__ import annotations

import argparse
from contextlib import closing
from dataclasses import replace
from pathlib import Path
import sqlite3
import sys

import thai_generator_v18 as generator
from thai_address_store import DEFAULT_DATABASE, SCHEMA_VERSION, save_records

DEFAULT_TARGET = 1500


def inventory(database, province_locations):
    """Read every province in one SQLite snapshot, including empty provinces."""
    counts = {code: 0 for code in province_locations}
    path = Path(database).resolve()
    if not path.exists():
        return counts
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=30)) as connection:
        connection.execute("BEGIN")
        if connection.execute("PRAGMA user_version").fetchone()[0] != SCHEMA_VERSION:
            raise generator.GenerationError("Kho SQLite không đúng schema 2.")
        for code, count in connection.execute(
                "SELECT province_code,count(*) FROM addresses WHERE country='Thailand' GROUP BY province_code"):
            if code in counts:
                counts[code] = count
    return counts


def refill_store(database=DEFAULT_DATABASE, *, target=DEFAULT_TARGET, max_passes=3,
                 progress=print):
    """Generate only deficits. Each province commits independently for recovery."""
    if type(target) is not int or target <= 0:
        raise generator.GenerationError("Số bộ mỗi tỉnh phải là số nguyên dương.")
    if type(max_passes) is not int or max_passes <= 0:
        raise generator.GenerationError("Số lượt kiểm tra phải là số nguyên dương.")
    database = Path(database).resolve()
    base = generator._default_generation_context()
    protected = (*base.source_paths, generator.OUTPUT_FILE, generator.PROVENANCE_QUEUE_FILE)
    if any(database == Path(p).resolve() for p in protected):
        raise generator.GenerationError("Database trùng đường dẫn nguồn hoặc queue TXT.")
    locations = {}
    for location in base.location_catalog.locations:
        if location.subdistrict_code in base.generation_location_codes:
            locations.setdefault(location.province_code, []).append(location)
    before = inventory(database, locations)
    inserted = generated = 0
    for pass_number in range(1, max_passes + 1):
        for index, (code, province) in enumerate(sorted(locations.items()), 1):
            # A second process may already have filled this province. Consumers
            # may also have used records since the last snapshot.
            current = inventory(database, locations)[code]
            deficit = max(0, target - current)
            if deficit == 0:
                continue
            progress(f"[{index}/{len(locations)}] {province[0].province_en}: "
                     f"{current}/{target}, bo sung {deficit} bo (luot {pass_number}).")
            records, seed = generator.generate_records(
                province, total=deficit, name_corpus=base.name_corpus,
                village_catalog=base.village_catalog, location_catalog=base.location_catalog)
            scoped = replace(base, location_codes=tuple(sorted(
                location.subdistrict_code for location in province)))
            saved = save_records(records, database, seed=seed, context=scoped,
                                 target_per_province=target)
            generated += saved["generated"]
            inserted += saved["inserted"]
            progress(f"  Da them {saved['inserted']} bo cho {province[0].province_en}.")
        after = inventory(database, locations)
        deficient = {code: target - count for code, count in after.items() if count < target}
        if not deficient:
            return {"database": str(database), "target": target, "provinces": len(locations),
                    "before": before, "after": after, "generated": generated,
                    "inserted": inserted, "passes": pass_number}
        progress(f"Con {len(deficient)} tinh chua du muc. Kiem tra va bo sung tiep.")
    raise generator.GenerationError(
        f"Sau {max_passes} luot van con {len(deficient)} tinh thieu du lieu. "
        "Cac tinh da bo sung duoc giu nguyen. Tam dung cap du lieu va chay lai file BAT.")


def positive_int(value):
    try:
        number = int(value)
    except ValueError as error:
        raise argparse.ArgumentTypeError("Nhap so nguyen duong.") from error
    if number <= 0:
        raise argparse.ArgumentTypeError("Nhap so nguyen duong.")
    return number


def main(argv=None):
    parser = argparse.ArgumentParser(description="Bo sung kho Thai de moi tinh con du 1500 bo.")
    parser.add_argument("--database", type=Path, default=DEFAULT_DATABASE)
    parser.add_argument("--target", type=positive_int, default=DEFAULT_TARGET)
    parser.add_argument("--max-passes", type=positive_int, default=3)
    args = parser.parse_args(argv)
    try:
        print(f"Kho du lieu: {args.database.resolve()}", flush=True)
        result = refill_store(args.database, target=args.target, max_passes=args.max_passes,
                              progress=lambda text: print(text, flush=True))
        print(f"HOAN TAT: {result['provinces']} tinh deu con it nhat {result['target']} bo. "
              f"Da bo sung {result['inserted']} bo. Tong con {sum(result['after'].values())} bo.",
              flush=True)
        return 0
    except (generator.GenerationError, sqlite3.Error, OSError) as error:
        print(f"LOI: {error}", file=sys.stderr, flush=True)
        return 1
    except KeyboardInterrupt:
        print("Da dung. Du lieu da commit duoc giu nguyen. Chay lai BAT de tiep tuc.",
              file=sys.stderr, flush=True)
        return 130


if __name__ == "__main__":
    raise SystemExit(main())
