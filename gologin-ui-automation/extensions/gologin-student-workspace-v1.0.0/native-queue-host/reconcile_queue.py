"""Explicit administrator repair only; never called by Native Messaging dispatch.

Supports one authorized external deletion with unchanged remaining fields, or
an explicitly authorized whole-source replacement. Never writes source/claims.
"""
import argparse
import json
import os
import sqlite3
import sys

sys.dont_write_bytecode = True
from queue_store import QueueStore, QueueError, SOURCE, application_data_dir, digest, parse_source, exclusive_lock, guarded_source


def reconcile(store, expected_source_hash, expected_database_hash, deleted_id,
              changed_ids, expected_assignments):
    if not store.db_path.exists():
        raise QueueError('RECONCILE_DATABASE_MISSING')
    changed_ids = sorted(changed_ids)
    audit_key = 'reconcile:' + expected_source_hash
    audit = json.dumps({'deleted_record_id': deleted_id, 'changed_hash_ids': changed_ids,
                        'old_hash': expected_database_hash, 'new_hash': expected_source_hash,
                        'assignments_before': expected_assignments}, sort_keys=True)
    with exclusive_lock(store.data_dir / 'queue.lock'):
        if store.stage_path.exists():
            raise QueueError('RECONCILE_STAGING_PRESENT')
        with guarded_source(store.source) as handle:
            data = handle.read(64 * 1024 * 1024 + 1)
            if len(data) > 64 * 1024 * 1024 or digest(data) != expected_source_hash:
                raise QueueError('RECONCILE_SOURCE_CHANGED')
            _, blocks = parse_source(data)
            db = store.connect()
            try:
                db.execute('BEGIN IMMEDIATE')
                if store._meta(db, 'source') != str(store.source):
                    raise QueueError('SOURCE_IDENTITY_CHANGED')
                if db.execute("SELECT count(*) FROM operations WHERE status='pending'").fetchone()[0]:
                    raise QueueError('RECONCILE_PENDING_OPERATION')
                rows = db.execute('SELECT id,hash,fields FROM records ORDER BY source_order,id').fetchall()
                before_assignments = [tuple(row) for row in db.execute('SELECT client,record_id,token FROM assignments ORDER BY client')]
                profiles = [tuple(row) for row in db.execute('SELECT * FROM profiles ORDER BY client')]
                operations = [tuple(row) for row in db.execute('SELECT * FROM operations ORDER BY operation_id')]
                tracked = store._meta(db, 'hash')
                if tracked == expected_source_hash and store._meta(db, audit_key) == audit:
                    if any(row['id'] == deleted_id for row in rows) or len(rows) != len(blocks) or any(row['hash'] != block[1] for row, block in zip(rows, blocks)):
                        raise QueueError('RECONCILE_REPLAY_CONFLICT')
                    db.rollback()
                    return {'ok': True, 'already_applied': True, 'source_sha256': expected_source_hash,
                            'records': len(rows), 'deleted_record_id': f'STU-{deleted_id:06d}',
                            'assignments': len(before_assignments), 'source_written': False}
                if tracked != expected_database_hash or len(before_assignments) != expected_assignments:
                    raise QueueError('RECONCILE_DATABASE_CHANGED')
                removed = [row for row in rows if row['id'] == deleted_id]
                remaining = [row for row in rows if row['id'] != deleted_id]
                if len(removed) != 1 or len(remaining) != len(blocks):
                    raise QueueError('RECONCILE_RECORD_SET_CHANGED')
                old_fields = [json.loads(row['fields']) for row in rows]
                canonical = lambda fields: json.dumps(fields, sort_keys=True, ensure_ascii=False)
                if len(set(map(canonical, old_fields))) != len(old_fields):
                    raise QueueError('RECONCILE_AMBIGUOUS_RECORDS')
                if any(json.loads(row['fields']) != block[2] for row, block in zip(remaining, blocks)):
                    raise QueueError('RECONCILE_FIELDS_OR_ORDER_CHANGED')
                changed = [(row['id'], block[1]) for row, block in zip(remaining, blocks) if row['hash'] != block[1]]
                if [row_id for row_id, _ in changed] != changed_ids:
                    raise QueueError('RECONCILE_HASH_CHANGES_UNEXPECTED')
                removed_assignments = [row for row in before_assignments if row[1] == deleted_id]
                if len(removed_assignments) != 1:
                    raise QueueError('RECONCILE_ASSIGNMENT_CHANGED')
                # Source stays exactly as authorized. Only the missing row and
                # its assignment are deleted; all other IDs/tokens stay intact.
                db.execute('DELETE FROM records WHERE id=?', (deleted_id,))
                db.executemany('UPDATE records SET hash=? WHERE id=?', [(h, i) for i, h in changed])
                db.execute("UPDATE meta SET value=? WHERE key='hash'", (expected_source_hash,))
                db.execute('INSERT INTO meta(key,value) VALUES(?,?)', (audit_key, audit))
                after = [tuple(row) for row in db.execute('SELECT client,record_id,token FROM assignments ORDER BY client')]
                if after != [row for row in before_assignments if row[1] != deleted_id]:
                    raise QueueError('RECONCILE_ASSIGNMENTS_CHANGED')
                if profiles != [tuple(row) for row in db.execute('SELECT * FROM profiles ORDER BY client')] or operations != [tuple(row) for row in db.execute('SELECT * FROM operations ORDER BY operation_id')]:
                    raise QueueError('RECONCILE_TECHNICAL_STATE_CHANGED')
                if db.execute('PRAGMA foreign_key_check').fetchall():
                    raise QueueError('RECONCILE_FOREIGN_KEY_ERROR')
                store.fault('before_reconcile_commit')
                handle.seek(0)
                if digest(handle.read()) != expected_source_hash or not os.path.samestat(os.fstat(handle.fileno()), store.source.stat()):
                    raise QueueError('RECONCILE_SOURCE_CHANGED')
                db.commit()
                db.execute('PRAGMA wal_checkpoint(TRUNCATE)')
                return {'ok': True, 'already_applied': False, 'source_sha256': expected_source_hash,
                        'records': len(remaining), 'deleted_record_id': f'STU-{deleted_id:06d}',
                        'assignments': len(after), 'preserved_assignments': len(after),
                        'updated_hash_ids': [f'STU-{i:06d}' for i in changed_ids],
                        'profiles_unchanged': True, 'operations_unchanged': True, 'source_written': False}
            finally:
                if db.in_transaction:
                    db.rollback()
                db.close()


def replace_queue(store, expected_source_hash, expected_database_hash,
                  expected_records, expected_assignments):
    """Explicit replacement authorized by an administrator; no source writes.

    Preserve AUTOINCREMENT, profiles and operation history so stale capabilities
    cannot delete new records or associate them with old profile PDF history.
    """
    if not store.db_path.exists():
        raise QueueError('RECONCILE_DATABASE_MISSING')
    audit_key = 'replace:' + expected_source_hash
    audit = json.dumps({'old_hash': expected_database_hash, 'new_hash': expected_source_hash,
                        'records_before': expected_records,
                        'assignments_before': expected_assignments}, sort_keys=True)
    with exclusive_lock(store.data_dir / 'queue.lock'):
        if store.stage_path.exists():
            raise QueueError('RECONCILE_STAGING_PRESENT')
        with guarded_source(store.source) as handle:
            data = handle.read(64 * 1024 * 1024 + 1)
            if len(data) > 64 * 1024 * 1024 or digest(data) != expected_source_hash:
                raise QueueError('RECONCILE_SOURCE_CHANGED')
            _, blocks = parse_source(data)
            db = store.connect()
            try:
                db.execute('BEGIN IMMEDIATE')
                if store._meta(db, 'source') != str(store.source):
                    raise QueueError('SOURCE_IDENTITY_CHANGED')
                if db.execute("SELECT count(*) FROM operations WHERE status='pending'").fetchone()[0]:
                    raise QueueError('RECONCILE_PENDING_OPERATION')
                tracked = store._meta(db, 'hash')
                rows = db.execute('SELECT id,hash FROM records ORDER BY source_order,id').fetchall()
                assignments = db.execute('SELECT count(*) FROM assignments').fetchone()[0]
                if tracked == expected_source_hash and store._meta(db, audit_key) == audit:
                    if len(rows) != len(blocks) or any(row['hash'] != block[1] for row, block in zip(rows, blocks)):
                        raise QueueError('RECONCILE_REPLAY_CONFLICT')
                    db.rollback()
                    return {'ok': True, 'already_applied': True, 'records': len(rows),
                            'assignments': assignments, 'source_sha256': tracked, 'source_written': False}
                if tracked != expected_database_hash or len(rows) != expected_records or assignments != expected_assignments:
                    raise QueueError('RECONCILE_DATABASE_CHANGED')
                profiles = [tuple(row) for row in db.execute('SELECT * FROM profiles ORDER BY client')]
                operations = [tuple(row) for row in db.execute('SELECT * FROM operations ORDER BY operation_id')]
                sequence = db.execute("SELECT seq FROM sqlite_sequence WHERE name='records'").fetchone()
                previous_max = max(sequence[0] if sequence else 0, max((r['id'] for r in rows), default=0))
                db.execute('DELETE FROM assignments')
                db.execute('DELETE FROM records')
                # Never reset sqlite_sequence or reconstruct this database.
                db.executemany('INSERT INTO records(hash,fields,source_order) VALUES(?,?,?)',
                               [(block[1], json.dumps(block[2], ensure_ascii=False), i) for i, block in enumerate(blocks)])
                new_rows = db.execute('SELECT id,hash FROM records ORDER BY source_order,id').fetchall()
                if len(new_rows) != len(blocks) or any(row['id'] <= previous_max or row['hash'] != block[1] for row, block in zip(new_rows, blocks)):
                    raise QueueError('RECONCILE_NEW_IDS_INVALID')
                db.execute("UPDATE meta SET value=? WHERE key='hash'", (expected_source_hash,))
                db.execute('INSERT INTO meta(key,value) VALUES(?,?)', (audit_key, audit))
                if profiles != [tuple(row) for row in db.execute('SELECT * FROM profiles ORDER BY client')] or operations != [tuple(row) for row in db.execute('SELECT * FROM operations ORDER BY operation_id')]:
                    raise QueueError('RECONCILE_TECHNICAL_STATE_CHANGED')
                if db.execute('SELECT count(*) FROM assignments').fetchone()[0] or db.execute('PRAGMA foreign_key_check').fetchall():
                    raise QueueError('RECONCILE_ASSIGNMENTS_CHANGED')
                store.fault('before_replace_queue_commit')
                handle.seek(0)
                if digest(handle.read()) != expected_source_hash or not os.path.samestat(os.fstat(handle.fileno()), store.source.stat()):
                    raise QueueError('RECONCILE_SOURCE_CHANGED')
                db.commit()
                db.execute('PRAGMA wal_checkpoint(TRUNCATE)')
                return {'ok': True, 'already_applied': False, 'records': len(new_rows),
                        'removed_old_records': len(rows), 'cancelled_assignments': assignments,
                        'assignments_at_commit': 0, 'previous_max_record_id': previous_max,
                        'first_new_record_id': f'STU-{new_rows[0]["id"]:06d}' if new_rows else None,
                        'last_new_record_id': f'STU-{new_rows[-1]["id"]:06d}' if new_rows else None,
                        'profiles_unchanged': True, 'operations_unchanged': True,
                        'source_sha256': expected_source_hash, 'source_written': False}
            finally:
                if db.in_transaction:
                    db.rollback()
                db.close()


def sync_unassigned_names(store, expected_source_hash, expected_database_hash,
                          expected_records, expected_assignments, expected_name_edits):
    """Accept authorized positional name edits only in unassigned records.

    School and birth fields must match every position. Assigned fields, all IDs,
    tokens, profiles and operations remain unchanged. Never writes source.
    """
    if not store.db_path.exists():
        raise QueueError('RECONCILE_DATABASE_MISSING')
    audit_key = 'sync-names:' + expected_source_hash
    audit = json.dumps({'old_hash': expected_database_hash, 'new_hash': expected_source_hash,
                        'records': expected_records, 'assignments': expected_assignments,
                        'name_edits': expected_name_edits}, sort_keys=True)
    with exclusive_lock(store.data_dir / 'queue.lock'):
        if store.stage_path.exists():
            raise QueueError('RECONCILE_STAGING_PRESENT')
        with guarded_source(store.source) as handle:
            data = handle.read(64 * 1024 * 1024 + 1)
            if len(data) > 64 * 1024 * 1024 or digest(data) != expected_source_hash:
                raise QueueError('RECONCILE_SOURCE_CHANGED')
            _, blocks = parse_source(data)
            db = store.connect()
            try:
                db.execute('BEGIN IMMEDIATE')
                if store._meta(db, 'source') != str(store.source):
                    raise QueueError('SOURCE_IDENTITY_CHANGED')
                if db.execute("SELECT count(*) FROM operations WHERE status='pending'").fetchone()[0]:
                    raise QueueError('RECONCILE_PENDING_OPERATION')
                rows = db.execute('SELECT id,hash,fields FROM records ORDER BY source_order,id').fetchall()
                assignments = [tuple(row) for row in db.execute('SELECT client,record_id,token FROM assignments ORDER BY client')]
                profiles = [tuple(row) for row in db.execute('SELECT * FROM profiles ORDER BY client')]
                operations = [tuple(row) for row in db.execute('SELECT * FROM operations ORDER BY operation_id')]
                tracked = store._meta(db, 'hash')
                if tracked == expected_source_hash and store._meta(db, audit_key) == audit:
                    if len(rows) != len(blocks) or any(row['hash'] != block[1] or json.loads(row['fields']) != block[2] for row, block in zip(rows, blocks)):
                        raise QueueError('RECONCILE_REPLAY_CONFLICT')
                    db.rollback()
                    return {'ok': True, 'already_applied': True, 'records': len(rows),
                            'assignments': len(assignments), 'source_sha256': tracked, 'source_written': False}
                if tracked != expected_database_hash or len(rows) != expected_records or len(blocks) != expected_records or len(assignments) != expected_assignments:
                    raise QueueError('RECONCILE_DATABASE_CHANGED')
                canonical = lambda fields: json.dumps(fields, sort_keys=True, ensure_ascii=False)
                if len({canonical(block[2]) for block in blocks}) != len(blocks):
                    raise QueueError('RECONCILE_AMBIGUOUS_RECORDS')
                assigned_ids = {row[1] for row in assignments}
                edits = []
                raw_changes = 0
                for row, block in zip(rows, blocks):
                    old, new = json.loads(row['fields']), block[2]
                    if any(old[key] != new[key] for key in ('school', 'birth_month', 'birth_day', 'birth_year')):
                        raise QueueError('RECONCILE_FIELDS_OR_ORDER_CHANGED')
                    if old != new:
                        if row['id'] in assigned_ids:
                            raise QueueError('RECONCILE_ASSIGNED_FIELDS_CHANGED')
                        edits.append((json.dumps(new, ensure_ascii=False), row['id']))
                    raw_changes += row['hash'] != block[1]
                if len(edits) != expected_name_edits:
                    raise QueueError('RECONCILE_EDIT_COUNT_CHANGED')
                db.executemany('UPDATE records SET fields=? WHERE id=?', edits)
                db.executemany('UPDATE records SET hash=? WHERE id=?', [(block[1], row['id']) for row, block in zip(rows, blocks)])
                db.execute("UPDATE meta SET value=? WHERE key='hash'", (expected_source_hash,))
                db.execute('INSERT INTO meta(key,value) VALUES(?,?)', (audit_key, audit))
                if assignments != [tuple(row) for row in db.execute('SELECT client,record_id,token FROM assignments ORDER BY client')] or profiles != [tuple(row) for row in db.execute('SELECT * FROM profiles ORDER BY client')] or operations != [tuple(row) for row in db.execute('SELECT * FROM operations ORDER BY operation_id')]:
                    raise QueueError('RECONCILE_TECHNICAL_STATE_CHANGED')
                after = db.execute('SELECT id,hash,fields FROM records ORDER BY source_order,id').fetchall()
                if [r['id'] for r in after] != [r['id'] for r in rows] or any(r['hash'] != block[1] or json.loads(r['fields']) != block[2] for r, block in zip(after, blocks)):
                    raise QueueError('RECONCILE_REPLAY_CONFLICT')
                if db.execute('PRAGMA foreign_key_check').fetchall():
                    raise QueueError('RECONCILE_FOREIGN_KEY_ERROR')
                store.fault('before_sync_names_commit')
                handle.seek(0)
                if digest(handle.read()) != expected_source_hash or not os.path.samestat(os.fstat(handle.fileno()), store.source.stat()):
                    raise QueueError('RECONCILE_SOURCE_CHANGED')
                db.commit()
                db.execute('PRAGMA wal_checkpoint(TRUNCATE)')
                return {'ok': True, 'already_applied': False, 'records': len(rows),
                        'name_records_updated': len(edits), 'raw_hashes_updated': raw_changes,
                        'preserved_assignments': len(assignments), 'assigned_fields_unchanged': True,
                        'record_ids_unchanged': True, 'profiles_unchanged': True,
                        'operations_unchanged': True, 'source_sha256': expected_source_hash,
                        'source_written': False}
            finally:
                if db.in_transaction:
                    db.rollback()
                db.close()


def main():
    parser = argparse.ArgumentParser(description='Explicit authorized reconciliation or full queue replacement; no source write.')
    parser.add_argument('--source-hash', required=True)
    parser.add_argument('--database-hash', required=True)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--delete-record-id', type=int)
    mode.add_argument('--replace-all', action='store_true')
    mode.add_argument('--sync-unassigned-names', action='store_true')
    parser.add_argument('--expected-records', type=int)
    parser.add_argument('--expected-name-edits', type=int)
    parser.add_argument('--changed-hash-ids', type=int, nargs='*', default=[])
    parser.add_argument('--expected-assignments', type=int, required=True)
    args = parser.parse_args()
    if args.replace_all and (args.expected_records is None or args.changed_hash_ids):
        parser.error('--replace-all requires --expected-records and no --changed-hash-ids')
    if args.sync_unassigned_names and (args.expected_records is None or args.expected_name_edits is None or args.changed_hash_ids):
        parser.error('--sync-unassigned-names requires --expected-records, --expected-name-edits and no --changed-hash-ids')
    try:
        store = QueueStore(SOURCE, application_data_dir())
        if args.sync_unassigned_names:
            result = sync_unassigned_names(store, args.source_hash, args.database_hash,
                                           args.expected_records, args.expected_assignments, args.expected_name_edits)
        elif args.replace_all:
            result = replace_queue(store, args.source_hash, args.database_hash,
                                   args.expected_records, args.expected_assignments)
        else:
            result = reconcile(store, args.source_hash, args.database_hash,
                               args.delete_record_id, args.changed_hash_ids, args.expected_assignments)
    except QueueError as error:
        result = {'ok': False, 'error': error.code}
    except (OSError, sqlite3.Error, ValueError):
        result = {'ok': False, 'error': 'RECONCILE_IO_ERROR'}
    print(json.dumps(result, indent=2))
    return 0 if result['ok'] else 1


if __name__ == '__main__':
    sys.exit(main())
