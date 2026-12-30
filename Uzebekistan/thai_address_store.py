"""Append validated gen_thai V18 records to the shared SQLite allocation store."""
from __future__ import annotations

import json
from pathlib import Path
import sqlite3

SCHEMA_VERSION = 2
DEFAULT_DATABASE = Path(__file__).resolve().with_name("thai_addresses.sqlite3")
SCHEMA = """
CREATE TABLE batches (
    batch_id TEXT PRIMARY KEY,
    generator_version TEXT NOT NULL,
    seed TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE addresses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    record_id TEXT NOT NULL UNIQUE,
    batch_id TEXT NOT NULL REFERENCES batches(batch_id),
    block_sha256 TEXT NOT NULL UNIQUE,
    country TEXT NOT NULL CHECK(country='Thailand'),
    province_code TEXT NOT NULL,
    province_th TEXT NOT NULL,
    province_en TEXT NOT NULL,
    billing_text TEXT NOT NULL,
    provenance_json TEXT NOT NULL
);
CREATE INDEX available_by_province ON addresses(country,province_code,id);
CREATE TABLE provinces (
    province_code TEXT PRIMARY KEY,
    province_th TEXT NOT NULL,
    province_en TEXT NOT NULL
);
CREATE TABLE province_aliases (
    alias TEXT PRIMARY KEY,
    province_code TEXT NOT NULL REFERENCES provinces(province_code)
);
CREATE INDEX all_by_province ON addresses(country,province_code);
CREATE TABLE receipts (
    request_id TEXT PRIMARY KEY,
    profile_key TEXT NOT NULL,
    province_code TEXT NOT NULL,
    country TEXT NOT NULL,
    region TEXT NOT NULL,
    country_code TEXT NOT NULL,
    selection_mode TEXT NOT NULL,
    record_id TEXT NOT NULL UNIQUE,
    block_sha256 TEXT NOT NULL UNIQUE,
    provenance_json TEXT NOT NULL,
    response_json TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
PRAGMA user_version=2;
"""


def save_records(records, database=DEFAULT_DATABASE, *, seed, context=None,
                 target_per_province=None):
    # Import lazily to keep gen_thai's public entrypoint and frozen readers usable.
    import thai_generator_v18 as generator
    records = list(records)
    # Explicit historical producers retain their immutable V17 provenance.
    import thai_generator_v17 as historical
    if records and isinstance(records[0], historical.SyntheticRecord):
        generator = historical
    if target_per_province is not None and (
            type(target_per_province) is not int or target_per_province <= 0):
        raise generator.GenerationError("target_per_province phải là số nguyên dương.")
    records = list(records)
    ctx = generator._context_for(records, context)
    database = Path(database).resolve()
    protected = (*ctx.source_paths, generator.OUTPUT_FILE, generator.PROVENANCE_QUEUE_FILE)
    if any(database == Path(p).resolve() for p in protected):
        raise generator.GenerationError("Database trùng đường dẫn nguồn hoặc queue TXT.")
    payloads = [json.loads(line) for line in generator.build_provenance_lines(
        records, seed=seed, context=ctx).splitlines()]
    rows = []
    for record, payload in zip(records, payloads):
        loc = record.location
        rows.append((payload["record_id"], payload["batch_fingerprint"],
            payload["block_sha256"], generator.COUNTRY, loc.province_code,
            loc.province_th, loc.province_en, "\n".join(record.to_lines()[1:]),
            json.dumps(payload, ensure_ascii=False, sort_keys=True)))
    database.parent.mkdir(parents=True, exist_ok=True)
    connection = sqlite3.connect(database, timeout=30, isolation_level=None)
    try:
        connection.execute("PRAGMA foreign_keys=ON")
        version = connection.execute("PRAGMA user_version").fetchone()[0]
        if version == 0:
            # Serialize initialization across concurrent producers.
            connection.execute("BEGIN IMMEDIATE")
            version = connection.execute("PRAGMA user_version").fetchone()[0]
            if version == 0:
                if connection.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchone():
                    raise generator.GenerationError("Database khác schema, không tự chuyển đổi.")
                for statement in SCHEMA.split(";"):
                    if statement.strip():
                        connection.execute(statement)
            connection.commit()
        if connection.execute("PRAGMA user_version").fetchone()[0] != SCHEMA_VERSION:
            raise generator.GenerationError("Phiên bản SQLite schema chưa được hỗ trợ.")
        connection.execute("PRAGMA journal_mode=WAL")
        connection.execute("PRAGMA synchronous=FULL")
        connection.execute("BEGIN IMMEDIATE")
        import unicodedata
        def normalized(value):
            return " ".join(unicodedata.normalize("NFKC", value).strip().lower().split())
        provinces = {loc.province_code: loc for loc in ctx.location_catalog.locations}
        for code, loc in provinces.items():
            connection.execute("INSERT OR IGNORE INTO provinces VALUES(?,?,?)",
                (code, loc.province_th, loc.province_en))
            aliases = [loc.province_th, loc.province_en, "Changwat " + loc.province_en,
                loc.province_en + " Province"]
            if code == "10":
                aliases += ["Krung Thep Maha Nakhon", "Krung Thep", "Bangkok Metropolis"]
            for alias in aliases:
                alias = normalized(alias)
                previous = connection.execute("SELECT province_code FROM province_aliases WHERE alias=?", (alias,)).fetchone()
                if previous and previous[0] != code:
                    raise generator.GenerationError("Tên tỉnh không duy nhất trong catalog.")
                connection.execute("INSERT OR IGNORE INTO province_aliases VALUES(?,?)", (alias, code))
        for payload in payloads:
            connection.execute("INSERT OR IGNORE INTO batches(batch_id,generator_version,seed) VALUES(?,?,?)",
                (payload["batch_fingerprint"], payload["generator_version"], str(seed)))
        inserted = 0
        at_capacity = 0
        # Read and update the counts under the same writer transaction as INSERT.
        # Another refill or native consumer cannot interleave with this decision.
        available = dict(connection.execute(
            "SELECT province_code,count(*) FROM addresses WHERE country='Thailand' GROUP BY province_code"
        )) if target_per_province is not None else {}
        for row in rows:
            previous = connection.execute(
                "SELECT block_sha256,provenance_json FROM addresses WHERE record_id=?", (row[0],)).fetchone()
            if previous and previous != (row[2], row[8]):
                raise generator.GenerationError("record_id trùng nhưng nội dung khác, không ghi batch.")
            consumed = connection.execute(
                "SELECT record_id,block_sha256 FROM receipts WHERE record_id=? OR block_sha256=?", (row[0], row[2])).fetchall()
            if any(item[0] == row[0] and item[1] != row[2] for item in consumed):
                raise generator.GenerationError("record_id đã cấp nhưng hash khác.")
            if consumed:
                continue
            if target_per_province is not None and available.get(row[4], 0) >= target_per_province:
                at_capacity += 1
                continue
            # Never reinsert consumed identities, including after deterministic regeneration.
            cursor = connection.execute("""INSERT OR IGNORE INTO addresses
                (record_id,batch_id,block_sha256,country,province_code,province_th,province_en,billing_text,provenance_json)
                VALUES(?,?,?,?,?,?,?,?,?)""", row)
            inserted += cursor.rowcount
            if target_per_province is not None:
                available[row[4]] = available.get(row[4], 0) + cursor.rowcount
        connection.commit()
        result = {"database": str(database), "generated": len(rows), "inserted": inserted,
                  "already_present": len(rows) - inserted - at_capacity}
        if target_per_province is not None:
            result["at_capacity"] = at_capacity
        return result
    except sqlite3.Error as error:
        connection.rollback()
        raise generator.GenerationError("Không ghi được kho SQLite: " + str(error)) from error
    except BaseException:
        connection.rollback()
        raise
    finally:
        connection.close()
