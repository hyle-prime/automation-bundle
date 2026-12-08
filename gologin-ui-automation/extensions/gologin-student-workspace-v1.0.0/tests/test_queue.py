"""Destructive tests ONLY construct sources under TemporaryDirectory.
No production QueueStore is instantiated; real-source access is hash-only in runner.
"""
import concurrent.futures
from contextlib import closing
import hashlib
import importlib.util
import json
import multiprocessing
from pathlib import Path
import sqlite3
import subprocess
import struct
import sys
import tempfile
import unittest
import uuid

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'native-queue-host'))
from queue_store import QueueStore, digest, parse_source, LEASE_SECONDS
from queue_store import QueueError
from reconcile_queue import reconcile, replace_queue, sync_unassigned_names


def uid(): return str(uuid.uuid4())


def claim_process(args):
    source, data, client, session = args
    return QueueStore(source, data).dispatch({'action':'get_or_claim_current','request_id':uid(),'profile_client_id':client,'session_id':session})


class QueueTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='student-queue-test-')
        self.root = Path(self.temp.name)
        self.source = self.root / 'fixture.txt'
        self.source.write_bytes(self.fixture(12))
        self.data = self.root / 'state'
        self.now = 1000
        self.store = QueueStore(self.source, self.data, clock=lambda:self.now)
        self.client,self.session=uid(),uid()

    def tearDown(self): self.temp.cleanup()

    @staticmethod
    def fixture(count):
        return ''.join(f'Test School\r\nTest{i}\r\nLearner\r\nJanuary\r\n15\r\n2003\r\nignored{i}@invalid.test\r\n\r\n' for i in range(count)).encode()

    def request(self, action='get_or_claim_current', **extra):
        return self.store.dispatch({'action':action,'request_id':uid(),'profile_client_id':self.client,'session_id':self.session,**extra})

    def complete_request(self, record, operation=None):
        return {'action':'complete_and_claim_next','operation_id':operation or uid(),'record_id':record['record_id'],'assignment_token':record['assignment_token']}

    def complete(self, record, operation=None):
        args=self.complete_request(record,operation)
        action=args.pop('action')
        return self.request(action,**args)

    def test_same_profile_two_clients_one_assignment(self):
        one=self.request();two=self.request()
        self.assertEqual(one['record'],two['record'])
        self.assertNotIn('email',one['record'])

    def test_multiprocess_concurrent_claims_are_unique(self):
        # Separate host processes, including competing initial imports.
        args=[(str(self.source),str(self.data),uid(),uid()) for _ in range(18)]
        with concurrent.futures.ProcessPoolExecutor(max_workers=6,mp_context=multiprocessing.get_context('spawn')) as pool:
            results=list(pool.map(claim_process,args))
        self.assertTrue(all(r['ok'] for r in results))
        ids=[r['record']['record_id'] for r in results if r['record']]
        self.assertEqual(len(ids),12)
        self.assertEqual(len(ids),len(set(ids)))
        self.assertEqual(sum(r['status']=='empty' for r in results),6)

    def test_concurrent_same_profile_is_one_assignment(self):
        args=[(str(self.source),str(self.data),self.client,self.session)]*8
        with concurrent.futures.ProcessPoolExecutor(max_workers=4,mp_context=multiprocessing.get_context('spawn')) as pool:
            results=list(pool.map(claim_process,args))
        self.assertEqual(len({r['record']['assignment_token'] for r in results}),1)

    def test_collision_no_pii_and_expired_lease(self):
        first=self.request()
        self.session=uid()
        collision=self.request()
        self.assertEqual(collision['error']['code'],'IDENTITY_COLLISION')
        self.assertNotIn('record',collision)
        self.assertNotIn('Test0',json.dumps(collision))
        self.now+=LEASE_SECONDS+1
        self.assertEqual(self.request()['record'],first['record'])

    def test_heartbeat_extends_lease(self):
        self.request();self.now+=LEASE_SECONDS-20
        self.assertEqual(self.request('heartbeat')['status'],'alive')
        self.now+=40;self.session=uid()
        self.assertEqual(self.request()['error']['code'],'IDENTITY_COLLISION')

    def test_complete_exactly_one_and_idempotent(self):
        old=self.request()['record'];operation=uid()
        one=self.complete(old,operation);after=self.source.read_bytes()
        two=self.complete(old,operation)
        self.assertEqual(one['record'],two['record']);self.assertEqual(after,self.source.read_bytes())
        self.assertEqual(one['record']['record_id'],'STU-000002')
        self.assertEqual(len(parse_source(after)[1]),11)
        self.assertNotIn(b'Test0\r\n',after)
        with closing(sqlite3.connect(self.store.db_path)) as db:
            self.assertEqual(db.execute('SELECT count(*) FROM records').fetchone()[0],11)
            self.assertEqual(db.execute('SELECT count(*) FROM operations').fetchone()[0],1)
        self.assertNotIn(b'Test0',self.store.db_path.read_bytes())

    def test_concurrent_complete_same_operation(self):
        record=self.request()['record'];operation=uid()
        def submit(_): return QueueStore(self.source,self.data,clock=lambda:self.now).dispatch({'request_id':uid(),'profile_client_id':self.client,'session_id':self.session,**self.complete_request(record,operation)})
        with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool: results=list(pool.map(submit,range(6)))
        self.assertTrue(all(r['ok'] for r in results))
        self.assertEqual({r['record']['record_id'] for r in results},{'STU-000002'})
        self.assertEqual(len(parse_source(self.source.read_bytes())[1]),11)

    def test_stale_operation_never_deletes_another_record(self):
        record=self.request()['record'];op=uid()
        second=self.complete(record,op)['record'];third=self.complete(second)['record']
        before=self.source.read_bytes();result=self.complete(record,op)
        self.assertEqual(result['error']['code'],'OPERATION_SUPERSEDED')
        self.assertEqual(before,self.source.read_bytes());self.assertEqual(self.request()['record'],third)

    def test_wrong_token_cannot_delete(self):
        record=self.request()['record'];record['assignment_token']='wrong'
        before=self.source.read_bytes()
        self.assertEqual(self.complete(record)['error']['code'],'ASSIGNMENT_MISMATCH')
        self.assertEqual(before,self.source.read_bytes())

    def test_empty_and_repeated_final_completion(self):
        self.source.write_bytes(self.fixture(1))
        record=self.request()['record'];op=uid()
        self.assertEqual(self.complete(record,op)['status'],'empty')
        self.assertEqual(self.complete(record,op)['status'],'empty')
        self.assertEqual(self.source.read_bytes(),b'')
        self.assertEqual(self.request()['status'],'empty')

    def test_external_edit_revokes_old_assignment_without_deleting_new_record(self):
        record=self.request()['record']
        self.source.write_bytes(self.source.read_bytes().replace(b'Test School',b'Changed School',1))
        before=self.source.read_bytes()
        operation = uid()
        result = self.complete(record, operation)
        self.assertTrue(result['ok'])
        self.assertEqual(result['completion_status'], 'source_reassigned')
        self.assertEqual(result['record']['record_id'], 'STU-000013')
        self.assertEqual(self.complete(record, operation)['record'], result['record'])
        self.assertEqual(self.request()['record'], result['record'])
        self.assertEqual(before,self.source.read_bytes())

    def test_crash_recovery_at_each_commit_boundary(self):
        for stage in ('after_intent','after_replace','after_commit'):
            with self.subTest(stage=stage),tempfile.TemporaryDirectory(prefix='queue-crash-test-') as directory:
                source=Path(directory)/'fixture.txt';source.write_bytes(self.fixture(3))
                data=Path(directory)/'state';store=QueueStore(source,data,clock=lambda:self.now)
                req={'request_id':uid(),'action':'get_or_claim_current','profile_client_id':self.client,'session_id':self.session}
                record=store.dispatch(req)['record'];op=uid()
                def fault(current):
                    if current==stage: raise RuntimeError('SIMULATED_CRASH')
                store.fault=fault
                complete={**req,**self.complete_request(record,op)}
                with self.assertRaisesRegex(RuntimeError,'SIMULATED_CRASH'): store.dispatch(complete)
                result=QueueStore(source,data,clock=lambda:self.now).dispatch(complete)
                self.assertTrue(result['ok']);self.assertEqual(result['record']['record_id'],'STU-000002')
                self.assertEqual(len(parse_source(source.read_bytes())[1]),2)

    def test_recovery_external_conflict_fails_closed(self):
        record=self.request()['record']
        def fault(stage): raise RuntimeError('SIMULATED_CRASH')
        self.store.fault=fault
        with self.assertRaises(RuntimeError): self.complete(record)
        self.source.write_bytes(b'changed externally')
        self.store.fault=lambda stage:None
        self.assertEqual(self.request()['error']['code'],'SOURCE_FORMAT')
        self.assertEqual(self.source.read_bytes(),b'changed externally')

    def test_request_id_and_strict_source_format(self):
        result=self.store.dispatch({'request_id':'bad'})
        self.assertEqual(result['request_id'],'bad');self.assertFalse(result['ok'])
        self.source.write_bytes(b'not eight lines\n')
        self.assertEqual(self.request()['error']['code'],'SOURCE_FORMAT')

    def test_bom_crlf_and_duplicate_content_are_preserved(self):
        block=self.fixture(1)
        self.source.write_bytes(b'\xef\xbb\xbf'+block+block)
        record=self.request()['record'];result=self.complete(record)
        self.assertEqual(result['record']['record_id'],'STU-000002')
        self.assertEqual(self.source.read_bytes(),b'\xef\xbb\xbf'+block)

    def test_eof_separator_is_optional_and_raw_bytes_roundtrip(self):
        for newline in (b'\r\n',b'\n'):
            normal=self.fixture(2).replace(b'\r\n',newline)
            for removed in (len(newline),2*len(newline)):
                with self.subTest(newline_length=len(newline),removed=removed):
                    original=b'\xef\xbb\xbf'+normal[:-removed]
                    bom,records=parse_source(original)
                    self.assertEqual(len(records),2)
                    self.assertEqual(bom+b''.join(raw for raw,_,_ in records),original)
                    self.assertTrue(all(digest(raw)==block_hash for raw,block_hash,_ in records))

    def test_complete_with_implicit_eof_separator_is_idempotent(self):
        first=self.fixture(1)
        last=self.fixture(1).replace(b'Test0',b'Test1')[:-2]
        self.source.write_bytes(first+last)
        current=self.request()['record'];operation=uid()
        next_record=self.complete(current,operation)['record']
        self.assertEqual(self.source.read_bytes(),last)
        self.assertEqual(self.complete(current,operation)['record'],next_record)
        self.assertEqual(self.complete(next_record)['status'],'empty')
        self.assertEqual(self.source.read_bytes(),b'')

    def test_missing_interior_separator_and_invalid_final_fields_still_fail(self):
        malformed=self.fixture(1)[:-2]+self.fixture(1)
        self.source.write_bytes(malformed)
        self.assertEqual(self.request()['error']['code'],'SOURCE_FORMAT')
        self.source.write_bytes(self.fixture(1)[:-2].replace(b'January',b'not-a-month'))
        self.assertEqual(self.request()['error']['code'],'SOURCE_FORMAT')
        self.source.write_bytes(self.fixture(1)[:-2].replace(b'2003',b'not-a-year'))
        self.assertEqual(self.request()['error']['code'],'SOURCE_FORMAT')

    def test_retry_completed_operation_after_browser_restart(self):
        record=self.request()['record'];op=uid();next_record=self.complete(record,op)['record']
        self.now+=LEASE_SECONDS+1;self.session=uid()
        self.assertEqual(self.complete(record,op)['record'],next_record)
        self.assertEqual(len(parse_source(self.source.read_bytes())[1]),11)

    def test_orphan_staging_is_removed_without_importing_it(self):
        self.request();self.store.stage_path.write_bytes(b'untrusted staged replacement')
        self.assertTrue(self.request()['ok']);self.assertFalse(self.store.stage_path.exists())

    def reconciliation_fixture(self):
        records = []
        for _ in range(3):
            records.append(self.request()['record'])
            self.client, self.session = uid(), uid()
        raw = self.source.read_bytes()
        blocks = parse_source(raw)[1]
        replacement = b''.join(block[0] for i, block in enumerate(blocks) if i != 0)
        replacement = replacement.replace(b'ignored1@invalid.test', b'changed@invalid.test')
        self.source.write_bytes(replacement)
        return raw, replacement, records

    def test_reconcile_authorized_deletion_preserves_assignments_ids_and_source(self):
        original, changed, records = self.reconciliation_fixture()
        result = reconcile(self.store, digest(changed), digest(original), 1, [2], 3)
        self.assertTrue(result['ok']); self.assertEqual(result['preserved_assignments'], 2)
        self.assertEqual(self.source.read_bytes(), changed)
        with closing(self.store.connect()) as db:
            self.assertIsNone(db.execute('SELECT id FROM records WHERE id=1').fetchone())
            self.assertEqual(db.execute('SELECT count(*) FROM assignments').fetchone()[0], 2)
            for record in records[1:]:
                row = db.execute('SELECT token FROM assignments WHERE record_id=?', (int(record['record_id'][4:]),)).fetchone()
                self.assertEqual(row['token'], record['assignment_token'])
            self.assertEqual(self.store._meta(db, 'hash'), digest(changed))
        replay = reconcile(self.store, digest(changed), digest(original), 1, [2], 3)
        self.assertTrue(replay['already_applied']); self.assertEqual(replay['assignments'], 2)
        self.assertTrue(self.request()['ok'])

    def test_reconcile_refuses_unapproved_hashes_fields_or_removed_records(self):
        original, changed, _ = self.reconciliation_fixture()
        for source_hash, database_hash, deleted, hashes, count in [
            ('0'*64, digest(original), 1, [2], 3),
            (digest(changed), '0'*64, 1, [2], 3),
            (digest(changed), digest(original), 1, [], 3),
            (digest(changed), digest(original), 2, [2], 3),
            (digest(changed), digest(original), 1, [2], 4)]:
            with self.assertRaises(QueueError):
                reconcile(self.store, source_hash, database_hash, deleted, hashes, count)
        self.source.write_bytes(changed.replace(b'Test1', b'Edited'))
        with self.assertRaises(QueueError):
            reconcile(self.store, digest(self.source.read_bytes()), digest(original), 1, [2], 3)
        with closing(self.store.connect()) as db:
            self.assertEqual(db.execute('SELECT count(*) FROM records').fetchone()[0], 12)
            self.assertEqual(db.execute('SELECT count(*) FROM assignments').fetchone()[0], 3)
            self.assertEqual(self.store._meta(db, 'hash'), digest(original))

    def test_reconcile_transaction_rolls_back_on_failure(self):
        original, changed, _ = self.reconciliation_fixture()
        def stop(stage):
            if stage == 'before_reconcile_commit':
                raise QueueError('FIXTURE_STOP')
        self.store.fault = stop
        with self.assertRaises(QueueError):
            reconcile(self.store, digest(changed), digest(original), 1, [2], 3)
        with closing(self.store.connect()) as db:
            self.assertEqual(db.execute('SELECT count(*) FROM records').fetchone()[0], 12)
            self.assertEqual(db.execute('SELECT count(*) FROM assignments').fetchone()[0], 3)
            self.assertEqual(self.store._meta(db, 'hash'), digest(original))
        self.assertEqual(self.source.read_bytes(), changed)

    def test_reconcile_blocks_pending_completion(self):
        original, changed, _ = self.reconciliation_fixture()
        with closing(self.store.connect()) as db:
            db.execute('INSERT INTO operations VALUES(?,?,?,?,NULL,?,?,?)',
                       (uid(), self.client, self.session, 1, 'pending', digest(original), digest(changed)))
        with self.assertRaisesRegex(QueueError, 'RECONCILE_PENDING_OPERATION'):
            reconcile(self.store, digest(changed), digest(original), 1, [2], 3)

    def replacement_fixture(self):
        current = self.request()['record']
        op = uid()
        next_record = self.complete(current, op)['record']
        original = self.source.read_bytes()
        replacement = self.fixture(5).replace(b'Test', b'New')
        self.source.write_bytes(replacement)
        return original, replacement, current, next_record, op

    def test_replace_queue_monotonic_ids_preserves_profiles_operations_and_source(self):
        original, replacement, current, previous, op = self.replacement_fixture()
        result = replace_queue(self.store, digest(replacement), digest(original), 11, 1)
        self.assertEqual(result['cancelled_assignments'], 1)
        self.assertEqual(result['first_new_record_id'], 'STU-000013')
        self.assertEqual(self.source.read_bytes(), replacement)
        with closing(self.store.connect()) as db:
            self.assertEqual(db.execute('SELECT count(*) FROM assignments').fetchone()[0], 0)
            self.assertEqual(db.execute('SELECT count(*) FROM profiles').fetchone()[0], 1)
            self.assertEqual(db.execute('SELECT count(*) FROM operations').fetchone()[0], 1)
        assigned = self.request()['record']
        self.assertEqual(assigned['record_id'], 'STU-000013')
        self.assertEqual(self.complete(previous)['error']['code'], 'ASSIGNMENT_MISMATCH')
        self.assertEqual(self.complete(current, op)['error']['code'], 'OPERATION_SUPERSEDED')
        self.assertEqual(self.source.read_bytes(), replacement)
        replay = replace_queue(self.store, digest(replacement), digest(original), 11, 1)
        self.assertTrue(replay['already_applied'])
        self.assertEqual(self.request()['record'], assigned)

    def test_replace_queue_rejects_changed_source_counts_and_database_hash(self):
        original, replacement, *_ = self.replacement_fixture()
        for source_hash, database_hash, count, assignments in [
                ('0'*64, digest(original), 11, 1),
                (digest(replacement), '0'*64, 11, 1),
                (digest(replacement), digest(original), 12, 1),
                (digest(replacement), digest(original), 11, 0)]:
            with self.assertRaises(QueueError):
                replace_queue(self.store, source_hash, database_hash, count, assignments)
        with closing(self.store.connect()) as db:
            self.assertEqual(db.execute('SELECT count(*) FROM records').fetchone()[0], 11)
            self.assertEqual(db.execute('SELECT count(*) FROM assignments').fetchone()[0], 1)

    def test_replace_queue_rolls_back_rows_assignments_and_sequence_on_crash(self):
        original, replacement, *_ = self.replacement_fixture()
        def stop(stage):
            if stage == 'before_replace_queue_commit':
                raise QueueError('FIXTURE_STOP')
        self.store.fault = stop
        with self.assertRaises(QueueError):
            replace_queue(self.store, digest(replacement), digest(original), 11, 1)
        with closing(self.store.connect()) as db:
            self.assertEqual(db.execute('SELECT count(*) FROM records').fetchone()[0], 11)
            self.assertEqual(db.execute('SELECT count(*) FROM assignments').fetchone()[0], 1)
            self.assertEqual(db.execute("SELECT seq FROM sqlite_sequence WHERE name='records'").fetchone()[0], 12)
            self.assertEqual(self.store._meta(db, 'hash'), digest(original))
        self.assertEqual(self.source.read_bytes(), replacement)

    def test_replace_queue_refuses_pending_completion_or_staging(self):
        original, replacement, *_ = self.replacement_fixture()
        self.store.stage_path.write_bytes(b'fixture staged bytes')
        with self.assertRaisesRegex(QueueError, 'RECONCILE_STAGING_PRESENT'):
            replace_queue(self.store, digest(replacement), digest(original), 11, 1)
        self.store.stage_path.unlink()
        with closing(self.store.connect()) as db:
            db.execute('INSERT INTO operations VALUES(?,?,?,?,NULL,?,?,?)',
                       (uid(), self.client, self.session, 2, 'pending', digest(original), digest(replacement)))
        with self.assertRaisesRegex(QueueError, 'RECONCILE_PENDING_OPERATION'):
            replace_queue(self.store, digest(replacement), digest(original), 11, 1)

    def names_fixture(self):
        record = self.request()['record']
        original = self.source.read_bytes()
        changed = original.replace(b'Test1\r\n', b'EditedOne\r\n').replace(b'Test2\r\n', b'EditedTwo\r\n').replace(b'\r\n', b'\n')
        self.source.write_bytes(changed)
        return original, changed, record

    def test_sync_names_preserves_assignment_token_ids_and_source_and_replays(self):
        original, changed, assigned = self.names_fixture()
        result = sync_unassigned_names(self.store, digest(changed), digest(original), 12, 1, 2)
        self.assertEqual(result['name_records_updated'], 2)
        self.assertEqual(result['raw_hashes_updated'], 12)
        self.assertEqual(result['preserved_assignments'], 1)
        self.assertEqual(self.source.read_bytes(), changed)
        self.assertEqual(self.request()['record'], assigned)
        replay = sync_unassigned_names(self.store, digest(changed), digest(original), 12, 1, 2)
        self.assertTrue(replay['already_applied'])
        with closing(self.store.connect()) as db:
            self.assertEqual([row[0] for row in db.execute('SELECT id FROM records ORDER BY id')], list(range(1, 13)))
            self.assertEqual(json.loads(db.execute('SELECT fields FROM records WHERE id=2').fetchone()[0])['first_name'], 'EditedOne')
        next_record = self.complete(assigned)['record']
        self.assertEqual(next_record['record_id'], 'STU-000002')
        self.assertEqual(next_record['first_name'], 'EditedOne')

    def test_sync_names_rejects_assigned_edit_or_birth_change_and_bad_plan(self):
        original, changed, assigned = self.names_fixture()
        for source_hash, database_hash, count, assignments, edits in [
            ('0'*64, digest(original), 12, 1, 2),
            (digest(changed), '0'*64, 12, 1, 2),
            (digest(changed), digest(original), 11, 1, 2),
            (digest(changed), digest(original), 12, 0, 2),
            (digest(changed), digest(original), 12, 1, 3)]:
            with self.assertRaises(QueueError):
                sync_unassigned_names(self.store, source_hash, database_hash, count, assignments, edits)
        for malformed in [changed.replace(b'Test0\n', b'EditedAssigned\n'), changed.replace(b'2003', b'2002', 1)]:
            self.source.write_bytes(malformed)
            with self.assertRaises(QueueError):
                sync_unassigned_names(self.store, digest(malformed), digest(original), 12, 1, 2)
        with closing(self.store.connect()) as db:
            self.assertEqual(self.store._meta(db, 'hash'), digest(original))
            self.assertEqual(db.execute('SELECT token FROM assignments').fetchone()[0], assigned['assignment_token'])

    def test_sync_names_rolls_back_fields_hashes_and_assignments_on_failure(self):
        original, changed, assigned = self.names_fixture()
        def stop(stage):
            if stage == 'before_sync_names_commit':
                raise QueueError('FIXTURE_STOP')
        self.store.fault = stop
        with self.assertRaises(QueueError):
            sync_unassigned_names(self.store, digest(changed), digest(original), 12, 1, 2)
        with closing(self.store.connect()) as db:
            self.assertEqual(self.store._meta(db, 'hash'), digest(original))
            self.assertEqual(db.execute('SELECT token FROM assignments').fetchone()[0], assigned['assignment_token'])
            self.assertEqual(json.loads(db.execute('SELECT fields FROM records WHERE id=2').fetchone()[0])['first_name'], 'Test1')
            self.assertEqual(db.execute('SELECT hash FROM records WHERE id=2').fetchone()[0], parse_source(original)[1][1][1])
        self.assertEqual(self.source.read_bytes(), changed)

    def test_sync_names_blocks_pending_and_staging(self):
        original, changed, _ = self.names_fixture()
        self.store.stage_path.write_bytes(b'fixture')
        with self.assertRaisesRegex(QueueError, 'RECONCILE_STAGING_PRESENT'):
            sync_unassigned_names(self.store, digest(changed), digest(original), 12, 1, 2)
        self.store.stage_path.unlink()
        with closing(self.store.connect()) as db:
            db.execute('INSERT INTO operations VALUES(?,?,?,?,NULL,?,?,?)',
                       (uid(), self.client, self.session, 1, 'pending', digest(original), digest(changed)))
        with self.assertRaisesRegex(QueueError, 'RECONCILE_PENDING_OPERATION'):
            sync_unassigned_names(self.store, digest(changed), digest(original), 12, 1, 2)

    def test_auto_sync_append_and_reorder_claims_in_source_order_and_deletes_exact_block(self):
        first = self.request()['record']
        blocks = parse_source(self.source.read_bytes())[1]
        inserted = self.fixture(1).replace(b'Test0', b'Inserted')
        changed = inserted + blocks[2][0] + blocks[0][0] + b''.join(b[0] for i, b in enumerate(blocks) if i not in (0, 2))
        self.source.write_bytes(changed)
        self.assertEqual(self.request()['record'], first)
        client, session = self.client, self.session
        self.client, self.session = uid(), uid()
        inserted_record = self.request()['record']
        self.assertEqual(inserted_record['record_id'], 'STU-000013')
        result = self.complete(inserted_record)
        self.assertEqual(result['record']['record_id'], 'STU-000003')
        self.assertEqual(self.source.read_bytes(), changed[len(inserted):])
        self.client, self.session = client, session
        self.assertEqual(self.request()['record'], first)

    def test_auto_sync_line_endings_legacy_and_bom_preserve_identity_and_tokens(self):
        original = self.request()['record']
        changed = b'\xef\xbb\xbf' + self.source.read_bytes().replace(b'\r\n', b'\n').replace(b'ignored0@invalid.test', b'legacy_changed@invalid.test')
        self.source.write_bytes(changed)
        heartbeat = self.request('heartbeat')
        self.assertTrue(heartbeat['source_synced'])
        self.assertEqual(heartbeat['current_record_id'], original['record_id'])
        self.assertEqual(self.request()['record'], original)
        self.assertEqual(self.source.read_bytes(), changed)

    def test_auto_sync_replacement_then_repeat_old_completion_never_deletes_second_record(self):
        old = self.request()['record']
        source = self.fixture(4).replace(b'Test', b'Replacement')
        self.source.write_bytes(source)
        op = uid()
        first = self.complete(old, op)
        self.assertEqual(first['completion_status'], 'source_reassigned')
        self.assertEqual(first['record']['record_id'], 'STU-000013')
        for _ in range(3):
            self.assertEqual(self.complete(old, op)['record'], first['record'])
        second = self.complete(first['record'])['record']
        before = self.source.read_bytes()
        self.assertEqual(self.complete(old, op)['error']['code'], 'OPERATION_SUPERSEDED')
        self.assertEqual(self.source.read_bytes(), before)
        self.assertEqual(self.request()['record'], second)

    def test_auto_sync_deleted_assignment_heartbeat_no_claim_then_claim_next(self):
        old = self.request()['record']
        blocks = parse_source(self.source.read_bytes())[1]
        self.source.write_bytes(b''.join(b[0] for b in blocks[1:]))
        response = self.request('heartbeat')
        self.assertIsNone(response['current_record_id'])
        with closing(self.store.connect()) as db:
            self.assertEqual(db.execute('SELECT count(*) FROM assignments').fetchone()[0], 0)
            row = db.execute('SELECT * FROM revoked_assignments').fetchone()
            self.assertEqual(row['token_hash'], digest(old['assignment_token'].encode()))
            self.assertNotIn(old['assignment_token'], dict(row).values())
        self.assertEqual(self.request()['record']['record_id'], 'STU-000002')

    def test_auto_sync_empty_and_refill_monotonic_ids(self):
        old = self.request()['record'];self.source.write_bytes(b'')
        self.assertEqual(self.request()['status'], 'empty')
        new = self.fixture(1).replace(b'Test0', b'Refilled')
        self.source.write_bytes(new)
        assigned = self.request()['record']
        self.assertEqual(assigned['record_id'], 'STU-000013')
        old['assignment_token'] = 'wrong'
        self.assertEqual(self.complete(old)['error']['code'], 'ASSIGNMENT_MISMATCH')
        self.assertEqual(self.source.read_bytes(), new)

    def test_auto_sync_ambiguous_duplicates_invalidate_capability_instead_of_guessing(self):
        block = self.fixture(1);self.source.write_bytes(block + block)
        old = self.request()['record']
        self.source.write_bytes(block)
        current = self.request()['record']
        self.assertGreater(int(current['record_id'][4:]), 2)
        self.assertNotEqual(current['assignment_token'], old['assignment_token'])
        self.assertEqual(self.complete(old)['completion_status'], 'source_reassigned')
        self.assertEqual(self.source.read_bytes(), block)

    def test_auto_sync_concurrent_process_claims_unique_after_source_replacement(self):
        self.request()
        self.source.write_bytes(self.fixture(6).replace(b'Test', b'Concurrent'))
        args = [(str(self.source), str(self.data), uid(), uid()) for _ in range(12)]
        with concurrent.futures.ProcessPoolExecutor(max_workers=4, mp_context=multiprocessing.get_context('spawn')) as pool:
            results = list(pool.map(claim_process, args))
        self.assertTrue(all(r['ok'] for r in results))
        ids = [r['record']['record_id'] for r in results if r['record']]
        self.assertEqual(len(ids), 6);self.assertEqual(len(set(ids)), 6)
        self.assertTrue(all(int(i[4:]) > 12 for i in ids))

    def test_auto_sync_rollback_and_recovery_after_failure(self):
        original = self.request()['record'];data = self.source.read_bytes()
        new = self.fixture(2).replace(b'Test', b'NewSource');self.source.write_bytes(new)
        def fail(stage):
            if stage == 'before_source_sync_commit':
                raise RuntimeError('FIXTURE_CRASH')
        self.store.fault = fail
        with self.assertRaises(RuntimeError):
            self.request()
        with closing(self.store.connect()) as db:
            self.assertEqual(self.store._meta(db, 'hash'), digest(data))
            self.assertEqual(db.execute('SELECT token FROM assignments').fetchone()[0], original['assignment_token'])
        self.store.fault = lambda stage: None
        self.assertEqual(self.request()['record']['record_id'], 'STU-000013')
        self.assertEqual(self.source.read_bytes(), new)

    def test_auto_sync_crashed_completion_then_external_edit_cancels_pending_idempotently(self):
        for boundary in ('after_intent', 'after_replace'):
            with self.subTest(boundary=boundary), tempfile.TemporaryDirectory() as directory:
                source = Path(directory) / 'fixture.txt';source.write_bytes(self.fixture(3))
                store = QueueStore(source, Path(directory) / 'state', clock=lambda: self.now)
                req = {'request_id': uid(), 'action': 'get_or_claim_current', 'profile_client_id': self.client, 'session_id': self.session}
                old = store.dispatch(req)['record'];op = uid()
                complete = {**req, **self.complete_request(old, op)}
                def fail(stage):
                    if stage == boundary:
                        raise RuntimeError('FIXTURE_CRASH')
                store.fault = fail
                with self.assertRaises(RuntimeError):store.dispatch(complete)
                new = self.fixture(4).replace(b'Test', b'ExternallyNew');source.write_bytes(new)
                store.fault = lambda stage: None
                first = store.dispatch(complete)
                self.assertTrue(first['ok']);self.assertEqual(first['completion_status'], 'source_reassigned')
                self.assertEqual(store.dispatch(complete)['record'], first['record'])
                self.assertEqual(source.read_bytes(), new)

    def test_auto_sync_invalid_edit_preserves_queue_until_fixed(self):
        assigned = self.request()['record'];old = self.source.read_bytes()
        self.source.write_bytes(b'incomplete edit')
        self.assertEqual(self.request()['error']['code'], 'SOURCE_FORMAT')
        with closing(self.store.connect()) as db:
            self.assertEqual(self.store._meta(db, 'hash'), digest(old))
            self.assertEqual(db.execute('SELECT count(*) FROM records').fetchone()[0], 12)
        self.source.write_bytes(old)
        self.assertEqual(self.request()['record'], assigned)

    def test_auto_sync_migrates_old_schema_without_resetting_assignment(self):
        assigned = self.request()['record']
        with closing(self.store.connect()) as db:
            db.execute('DROP INDEX record_source_order')
            db.execute('ALTER TABLE records DROP COLUMN source_order')
        self.assertEqual(self.request()['record'], assigned)
        with closing(self.store.connect()) as db:
            self.assertIn('source_order', [row[1] for row in db.execute('PRAGMA table_info(records)')])
            self.assertEqual(db.execute('SELECT count(*) FROM records WHERE source_order IS NULL').fetchone()[0], 0)

    def test_auto_sync_source_changed_again_before_commit_rolls_back(self):
        assigned = self.request()['record'];original = self.source.read_bytes()
        self.source.write_bytes(self.fixture(2).replace(b'Test', b'Edited'))
        # Simulate an uncooperative atomic rename while the original handle is
        # locked. The path identity/hash check must reject, not commit a stale map.
        def replace(stage):
            if stage == 'before_source_sync_commit':
                temporary = self.root / 'next-source.txt'
                temporary.write_bytes(self.fixture(3).replace(b'Test', b'Again'))
                try:
                    temporary.replace(self.source)
                except PermissionError:
                    # Windows may block the competing replace at the OS lock
                    # before our snapshot check. Either path must roll back.
                    raise QueueError('SOURCE_LOCKED') from None
        self.store.fault = replace
        self.assertIn(self.request()['error']['code'], ('SOURCE_UPDATING', 'SOURCE_LOCKED'))
        with closing(self.store.connect()) as db:
            self.assertEqual(self.store._meta(db, 'hash'), digest(original))
            self.assertEqual(db.execute('SELECT token FROM assignments').fetchone()[0], assigned['assignment_token'])
        self.store.fault = lambda stage: None
        self.assertTrue(self.request()['ok'])

    def test_auto_sync_duplicate_fields_can_match_unique_raw_blocks_after_reorder(self):
        one = self.fixture(1);two = one.replace(b'ignored0@invalid.test', b'another@invalid.test')
        self.source.write_bytes(one + two)
        assigned = self.request()['record']
        self.source.write_bytes(two + one)
        self.assertEqual(self.request()['record'], assigned)
        self.client, self.session = uid(), uid()
        self.assertEqual(self.request()['record']['record_id'], 'STU-000002')

    def test_native_stdio_framing_and_origin_allowlist(self):
        origin='chrome-extension://'+'a'*32+'/'
        manifest=self.root/'manifest.json';manifest.write_text(json.dumps({'allowed_origins':[origin]}))
        host_dir=str(Path(__file__).resolve().parents[1]/'native-queue-host')
        code=('import sys;from pathlib import Path;sys.path.insert(0,sys.argv[2]);from host import main;from queue_store import QueueStore;'
              'sys.exit(main(Path(sys.argv[3]),lambda:QueueStore(Path(sys.argv[4]),Path(sys.argv[5]))))')
        req={'action':'get_or_claim_current','request_id':uid(),'profile_client_id':self.client,'session_id':self.session}
        raw=json.dumps(req).encode();packet=struct.pack('<I',len(raw))+raw
        result=subprocess.run([sys.executable,'-B','-c',code,origin,host_dir,str(manifest),str(self.source),str(self.data)],input=packet+packet,capture_output=True,timeout=10)
        self.assertEqual(result.returncode,0);self.assertEqual(result.stderr,b'')
        responses=[];offset=0
        while offset<len(result.stdout):
            length=struct.unpack('<I',result.stdout[offset:offset+4])[0];offset+=4
            responses.append(json.loads(result.stdout[offset:offset+length]));offset+=length
        self.assertEqual(len(responses),2);self.assertEqual(responses[0]['request_id'],req['request_id'])
        self.assertEqual(responses[0]['record'],responses[1]['record'])
        rejected=subprocess.run([sys.executable,'-B','-c',code,'chrome-extension://'+'b'*32+'/',host_dir,str(manifest),str(self.source),str(self.data)],input=packet,capture_output=True,timeout=10)
        self.assertEqual(rejected.returncode,1);self.assertEqual(rejected.stdout,b'');self.assertEqual(rejected.stderr,b'')


if __name__=='__main__': unittest.main(verbosity=2)
