# Hoàn tất định dạng địa chỉ Thái Lan V18

CURRENT_PHASE = THAI_V18_STRICT_ADDRESS
PHASE_STATUS = COMPLETE_OFFLINE_AND_LOCAL_STORE_MIGRATED
FINDING_STATUS = Mandatory Address1 fields FIXED_OFFLINE; Address2 building/subdistrict split FIXED_OFFLINE; unallocated live inventory MIGRATED_AND_AUDITED.
ROOT_CAUSES = V17 allowed missing road/soi/Moo and optional village/project presentation. Renderer labels differed by profile. Initial strict V18 regex also rejected legitimate canonical dots/hyphens such as แป-ระ, corrected before final regeneration.
INVARIANTS = Address1 contains house number, source-backed Moo, numbered soi and road. House Address2 contains only canonical subdistrict. Apartment Address2 contains building, floor, room and canonical subdistrict. No repeated province/city/country/postal. Numeric styles remain supported. Historical readers and issued receipts remain unchanged.
COMPLETED_CHANGES = Added versioned V18 model/renderer/generator. Public generation and refill use V18. Historical V17 producers remain supported by store. Added atomic migration with SQLite backup, validation, transaction rollback and SQL-streamed insertion. Replaced only unallocated V17 records.
FILES_CHANGED = thai_generator_v18.py, thai_address_components_v18.py, thai_address_profiles_v18.py, migrate_thai_v18.py, gen_thai.py, thai_address_store.py, refill_thai_addresses.py, tests/test_thai_v18_strict_address.py, tests/test_thai_v18_migration.py, tests/test_thai_sqlite_store.py, tests/test_thai_refill.py, tests/test_thai_v17_nationwide.py, THAI_CURRENT_README.md, THAI_V18_PROGRESS.md
TESTS_ADDED = 8 strict-address tests and 7 migration tests. Existing native SQLite, refill, nationwide and historical compatibility suites rerun.
TEST_COMMANDS = python -B -X utf8 -m unittest discover -s tests -p <suite filename> -v. Suite filenames and counts follow below. Syntax checked with compile() on all 7 production Python files and 2 new test files.
TEST_RESULTS = 48 PASS / 0 FAIL / 0 SKIP across 6 relevant suites. Nationwide suite includes 10000 records. Python syntax PASS. No TypeScript/C# changes. Not a rerun of every unrelated project suite.
DIFF_REVIEW = Reviewed existing-file snapshot diff and functional differences from frozen V17/V9/V14 sources. No historical generator/profile source changed. Confirmed V17 source hash against actual pre-upgrade provenance. A real 5-record pre-upgrade scoped V17 batch passes the public historical reader with its original province context.
LIVE_MIGRATION = {"records_validated": 115374, "provinces": 77, "previous_receipts": 1486, "current_receipts": 1486, "changed_or_missing_receipts": 0, "inventory_preserved": true}
BACKUP = C:\New_folder\Code\python\Uzebekistan\work\thai-v18-20261228-003230\thai-before-v18.sqlite3
AUDIT_SNAPSHOT = C:\New_folder\Code\python\Uzebekistan\work\thai-v18-20261228-003230\thai-after-v18-audit.sqlite3
EVIDENCE_DIRECTORY = C:\New_folder\Code\python\Uzebekistan\work\thai-v18-20261228-003230
STAGING = Use only v18-final.sqlite3 for this completed run. Earlier v18-staged.sqlite3 is incomplete/stale and must not be promoted.
REMAINING_TASKS = No remaining offline implementation or local-store migration work in this scope. Optional real-profile autofill observation remains separate.
KNOWN_LIMITATIONS = Synthetic house/road/building details are not verified physical deliverable addresses. Source-backed Moo restricts new generation to 6699 subdistricts across 77 provinces, including only 7 eligible Bangkok subdistricts. Numbered soi is supported. Official subdistrict punctuation is retained. Previously issued addresses and replay receipts retain their original versions. Inventory may decrease as profiles consume records.
BLOCKERS = none
NEXT_EXACT_ACTION = For optional live verification, request a fresh allocation through Uzbekistan Extension and inspect Address1/Address2 in the target form. Replaying an existing request intentionally returns its historical receipt. Do not repeat migration or restore the pre-migration backup over newer receipts.

## Kết quả từng suite
- test_thai_v17_nationwide.py — 6 PASS / 0 FAIL / 0 SKIP
- test_thai_v18_strict_address.py — 8 PASS / 0 FAIL / 0 SKIP
- test_thai_v18_migration.py — 7 PASS / 0 FAIL / 0 SKIP
- test_thai_sqlite_store.py — 13 PASS / 0 FAIL / 0 SKIP
- test_thai_compatibility_v83.py — 1 PASS / 0 FAIL / 0 SKIP
- test_thai_refill.py — 13 PASS / 0 FAIL / 0 SKIP
