"""Prepare and atomically replace unallocated V17 records, retaining receipts."""
from contextlib import closing
from dataclasses import replace
from pathlib import Path
import argparse
import json
import sqlite3
import secrets
import thai_generator_v18 as g
from thai_address_store import save_records, DEFAULT_DATABASE

OLD = "thai-synthetic-v17"
COLS = "record_id,batch_id,block_sha256,country,province_code,province_th,province_en,billing_text,provenance_json"

def connect(path):
    return sqlite3.connect(Path(path).resolve().as_uri()+"?mode=rw", uri=True, timeout=60)

def pending(connection):
    if connection.execute("PRAGMA user_version").fetchone()[0] != 2:
        raise ValueError("Unsupported database schema.")
    versions={r[0] for r in connection.execute("SELECT DISTINCT b.generator_version FROM addresses a JOIN batches b ON a.batch_id=b.batch_id")}
    if versions-{OLD,g.GENERATOR_VERSION}:
        raise ValueError("Unknown live generator version.")
    return dict(connection.execute("SELECT a.province_code,count(*) FROM addresses a JOIN batches b ON a.batch_id=b.batch_id WHERE b.generator_version=? GROUP BY a.province_code",(OLD,)))

def prepare(database,stage,progress=print):
    database,stage=Path(database).resolve(),Path(stage).resolve()
    if database==stage or stage.exists():
        raise ValueError("Staging must be a new, separate file.")
    with closing(connect(database)) as live:
        wanted=pending(live)
    if not wanted:return {}
    base=g._default_generation_context()
    for index,(code,count) in enumerate(sorted(wanted.items()),1):
        locations=[base.location_catalog.locations_by_subdistrict[c] for c in base.generation_location_codes
                   if base.location_catalog.locations_by_subdistrict[c].province_code==code]
        scoped=replace(base,location_codes=tuple(sorted(l.subdistrict_code for l in locations)))
        records,seed=g.generate_records(locations,total=count,seed=secrets.randbits(63),
            name_corpus=base.name_corpus,village_catalog=base.village_catalog,location_catalog=base.location_catalog)
        result=save_records(records,stage,seed=seed,context=scoped)
        if result["inserted"]!=count:raise ValueError("Staging collision. Live data was not changed.")
        progress(f"{index}/{len(wanted)} province {code}, staged {count}",flush=True)
    return wanted

def validate_stage(stage, *, allow_receipts=False):
    base=g._default_generation_context()
    with closing(connect(stage)) as conn:
        if conn.execute("PRAGMA integrity_check").fetchone()[0]!="ok":raise ValueError("Staging integrity failed.")
        if not allow_receipts and conn.execute("SELECT count(*) FROM receipts").fetchone()[0]:raise ValueError("Staging has receipts.")
        for row in conn.execute("SELECT "+COLS+" FROM addresses"):
            identity,batch,digest,country,code,province,english,block,raw=row
            p=json.loads(raw)
            lines=[country,*block.splitlines()]
            if p["generator_version"]!=g.GENERATOR_VERSION:raise ValueError("Staging must contain V18 only.")
            if (p["record_id"],p["batch_fingerprint"],p["block_sha256"])!=(identity,batch,digest):
                raise ValueError("Staging identity mismatch.")
            if digest!=g.address_block_sha256(lines):raise ValueError("Staging payload hash mismatch.")
            if any(p.get(k)!=v for k,v in base.source_hashes.items()):raise ValueError("Staging source changed.")
            loc=base.location_catalog.locations_by_subdistrict[p["location_code"]]
            if (code,province,english,lines[2],lines[3],lines[6])!=(loc.province_code,loc.province_th,loc.province_en,loc.province_th,loc.city_th,loc.postal_code):
                raise ValueError("Staging location mismatch.")
            c=g.address.AddressComponents(**p["address"]["components"])
            v=base.village_catalog.relations.get((loc.subdistrict_code,c.moo_number))
            metadata=g.AddressMetadata(c,v)
            if v is None or g.candidate_hard_rejection_reasons(loc,metadata,base.village_catalog):
                raise ValueError("Staging has invalid address components.")
            style=p["batch"]["numeric_style"];profile=p["batch"]["address_profile"]
            g.validate_rendered_record_lines(lines,numeric_style=style)
            if lines[4]!=g.format_address1(metadata,loc,address_profile=profile,numeric_style=style) or lines[5]!=g.format_address2(loc,profile,metadata=metadata,numeric_style=style):
                raise ValueError("Staging rendering mismatch.")
        return dict(conn.execute("SELECT province_code,count(*) FROM addresses GROUP BY province_code"))

def promote(database,stage,backup):
    database,stage,backup=map(lambda p:Path(p).resolve(),(database,stage,backup))
    if len({database,stage,backup})!=3 or backup.exists():
        raise ValueError("Live, staging and new backup paths must be distinct.")
    validate_stage(stage)
    backup.parent.mkdir(parents=True,exist_ok=True)
    with closing(connect(database)) as live:
        with closing(sqlite3.connect(backup)) as saved:
            live.backup(saved)
            if saved.execute("PRAGMA integrity_check").fetchone()[0]!="ok":
                raise ValueError("Backup integrity failed.")
        live.execute("PRAGMA foreign_keys=ON")
        live.execute("PRAGMA synchronous=FULL")
        live.execute("ATTACH DATABASE ? AS staged",(str(stage),))
        try:
            live.execute("BEGIN IMMEDIATE")
            wanted=pending(live)
            # The lock protects the counts, receipts and replacements from all
            # native consumers and concurrent producers until commit.
            live.execute("CREATE TEMP TABLE replacements(stage_id INTEGER PRIMARY KEY)")
            selected_count=0
            for code,count in wanted.items():
                rows=live.execute("SELECT s.id"+
                    " FROM staged.addresses s WHERE s.province_code=? AND NOT EXISTS "
                    "(SELECT 1 FROM main.addresses a WHERE a.record_id=s.record_id OR a.block_sha256=s.block_sha256) AND NOT EXISTS "
                    "(SELECT 1 FROM main.receipts r WHERE r.record_id=s.record_id OR r.block_sha256=s.block_sha256) ORDER BY s.id LIMIT ?",(code,count)).fetchall()
                if len(rows)!=count:raise ValueError("Live inventory changed or staging is insufficient. Transaction rolled back.")
                live.executemany("INSERT INTO replacements VALUES(?)",rows)
                selected_count+=len(rows)
            live.execute("INSERT OR IGNORE INTO main.batches SELECT * FROM staged.batches")
            live.execute("DELETE FROM main.addresses WHERE batch_id IN (SELECT batch_id FROM main.batches WHERE generator_version=?)",(OLD,))
            live.execute("INSERT INTO main.addresses("+COLS+") SELECT "+",".join("s."+x for x in COLS.split(","))+" FROM staged.addresses s JOIN replacements r ON r.stage_id=s.id")
            if pending(live):raise ValueError("Old unallocated rows remain.")
            live.commit()
            return {"replaced":selected_count,"provinces":len(wanted),"backup":str(backup)}
        except BaseException:
            live.rollback()
            raise

def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("--database",type=Path,default=DEFAULT_DATABASE)
    p.add_argument("--stage",type=Path,required=True)
    p.add_argument("--backup",type=Path,required=True)
    args=p.parse_args()
    if not args.stage.exists():
        wanted=prepare(args.database,args.stage)
        if not wanted:
            print(json.dumps({"replaced":0,"reason":"already_current"}));return
    print(json.dumps(promote(args.database,args.stage,args.backup)),flush=True)

if __name__=="__main__":main()
