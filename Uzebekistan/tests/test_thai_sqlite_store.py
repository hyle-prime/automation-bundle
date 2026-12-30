import concurrent.futures
from contextlib import contextmanager

@contextmanager
def connection_to(path):
    connection = sqlite3.connect(path)
    try:
        with connection:
            yield connection
    finally:
        connection.close()

import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest
import uuid

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import thai_generator_v18 as generator
import thai_address_store as store

class ThaiSqliteStoreTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory(prefix='thai-sqlite-tests-')
        cls.root = Path(cls.temp.name)
        cls.context = generator._default_generation_context()
        cls.records, _ = generator.generate_records(cls.context.location_catalog.locations, total=1540,
            seed=20261227)
        cls.context = generator._context_for(cls.records, None)
        cls.base = cls.root / 'base.sqlite3'
        store.save_records(cls.records, cls.base, seed=20261227, context=cls.context)
        harness = cls.root / 'Harness.cs'
        harness.write_text('''using System; using System.Text;
class ThaiSqliteHarness {
 static void Main(string[] args) {
 Console.OutputEncoding = new UTF8Encoding(false);
 Console.Write(StripeAutofillNativeHost.HandleThaiAddressAction(Console.ReadLine(), args[0]));
 }}''', encoding='utf8')
        cls.host = cls.root / 'host.exe'
        compiler = Path(os.environ.get('WINDIR', 'C:/Windows')) / 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
        if not compiler.exists():
            raise RuntimeError('Windows .NET C# compiler required for native SQLite integration tests')
        result = subprocess.run([str(compiler), '/nologo', '/r:System.Web.Extensions.dll',
            '/r:System.Net.Http.dll', '/main:ThaiSqliteHarness', '/out:' + str(cls.host),
            str(ROOT / 'stripe_autofill_native_host.cs'), str(harness)], capture_output=True, text=True)
        if result.returncode:
            raise RuntimeError(result.stdout + result.stderr)

    @classmethod
    def tearDownClass(cls):
        cls.temp.cleanup()

    def setUp(self):
        self.db = self.root / (str(uuid.uuid4()) + '.sqlite3')
        with connection_to(self.base) as source, connection_to(self.db) as destination:
            source.backup(destination)

    def request(self, **updates):
        data = dict(action='consumeThaiAddress', requestId=str(uuid.uuid4()),
            profileKey=str(uuid.uuid4()), country='Thailand', countryCode='TH',
            region='Bangkok', selectionMode='geo')
        data.update(updates)
        return data

    def call(self, request, db=None):
        result = subprocess.run([str(self.host), str(db or self.db)],
            input=json.dumps(request) + '\n', text=True, encoding='utf8',
            capture_output=True, timeout=45)
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout.lstrip('\ufeff'))

    def scalar(self, sql):
        with connection_to(self.db) as connection:
            return connection.execute(sql).fetchone()[0]

    def test_nationwide_77_provinces_and_historical_reader(self):
        self.assertEqual(self.scalar('SELECT count(*) FROM provinces'), 77)
        self.assertEqual(self.scalar('SELECT count(DISTINCT province_code) FROM addresses'), 77)
        self.assertTrue(any('v16' in version for version in generator.SUPPORTED_GENERATOR_VERSIONS))
        self.assertTrue(generator.matches_postal_code('10100'))
        result = self.call(dict(action='listThaiProvinces'))
        self.assertTrue(result['ok'])
        self.assertEqual(len(result['provinces']), 77)

    def test_exact_country_region_delete_and_replay(self):
        request = self.request()
        before = self.scalar('SELECT count(*) FROM addresses')
        first = self.call(request)
        self.assertTrue(first['ok'], first)
        self.assertEqual(first['provinceCode'], '10')
        self.assertEqual(first['resolvedMode'], 'matched')
        self.assertEqual(self.scalar('SELECT count(*) FROM addresses'), before - 1)
        self.assertEqual(self.scalar('SELECT count(*) FROM receipts'), 1)
        self.assertEqual(first, self.call(request))
        self.assertEqual(self.scalar('SELECT count(*) FROM addresses'), before - 1)
        with connection_to(self.db) as connection:
            self.assertIsNone(connection.execute('SELECT id FROM addresses WHERE record_id=?',
                (first['recordId'],)).fetchone())

    def test_multiple_profiles_and_tabs_never_duplicate(self):
        requests = [self.request(selectionMode='any', country='', countryCode='', region='') for _ in range(80)]
        with concurrent.futures.ThreadPoolExecutor(max_workers=16) as pool:
            results = list(pool.map(self.call, requests))
        self.assertTrue(all(r['ok'] for r in results), [r for r in results if not r['ok']])
        self.assertEqual(len({r['recordId'] for r in results}), 80)
        self.assertEqual(len({r['billingText'] for r in results}), 80)
        self.assertEqual(self.scalar('SELECT count(*) FROM receipts'), 80)

    def test_concurrent_duplicate_request_allocates_once(self):
        request = self.request()
        with concurrent.futures.ThreadPoolExecutor(max_workers=12) as pool:
            results = list(pool.map(self.call, [request] * 24))
        self.assertTrue(all(r['ok'] for r in results), results)
        self.assertEqual(len({r['recordId'] for r in results}), 1)
        self.assertEqual(self.scalar('SELECT count(*) FROM receipts'), 1)

    def test_unknown_region_api_failure_and_other_country_use_any(self):
        for request in [self.request(region='Unknown region'), self.request(selectionMode='any',
                country='', countryCode='', region=''), self.request(country='Vietnam',
                countryCode='VN', region='Ha Noi')]:
            result = self.call(request)
            self.assertTrue(result['ok'], result)
            self.assertEqual(result['resolvedMode'], 'any')
        self.assertEqual(self.scalar('SELECT count(*) FROM receipts'), 3)

    def test_known_empty_region_does_not_silently_use_other_region(self):
        with connection_to(self.db) as connection:
            connection.execute("DELETE FROM addresses WHERE province_code='10'")
        result = self.call(self.request())
        self.assertEqual(result['code'], 'province_empty')
        self.assertEqual(self.scalar('SELECT count(*) FROM receipts'), 0)

    def test_country_and_region_both_required_for_matched_mode(self):
        result = self.call(self.request(country='Vietnam', countryCode='VN', region='Bangkok'))
        self.assertTrue(result['ok'], result)
        self.assertEqual(result['resolvedMode'], 'any')

    def test_same_uuid_with_different_identity_or_location_rejected(self):
        request = self.request()
        self.assertTrue(self.call(request)['ok'])
        for changes in [dict(profileKey=str(uuid.uuid4())), dict(region='Chiang Mai'),
                dict(country='Vietnam'), dict(selectionMode='any')]:
            self.assertEqual(self.call({**request, **changes})['code'], 'request_conflict')
        self.assertEqual(self.scalar('SELECT count(*) FROM receipts'), 1)

    def test_rollback_if_delete_fails_then_same_request_can_retry(self):
        request = self.request()
        before = self.scalar('SELECT count(*) FROM addresses')
        with connection_to(self.db) as connection:
            connection.execute("CREATE TRIGGER injected_failure BEFORE DELETE ON addresses BEGIN SELECT RAISE(ABORT,'injected failure'); END")
        self.assertEqual(self.call(request)['code'], 'store_error')
        self.assertEqual(self.scalar('SELECT count(*) FROM receipts'), 0)
        self.assertEqual(self.scalar('SELECT count(*) FROM addresses'), before)
        with connection_to(self.db) as connection:
            connection.execute('DROP TRIGGER injected_failure')
        self.assertTrue(self.call(request)['ok'])
        self.assertEqual(self.scalar('SELECT count(*) FROM addresses'), before - 1)

    def test_regenerating_same_batch_does_not_revive_consumed_record(self):
        result = self.call(self.request())
        self.assertTrue(result['ok'], result)
        before = self.scalar('SELECT count(*) FROM addresses')
        store.save_records(self.records, self.db, seed=20261227, context=self.context)
        self.assertEqual(self.scalar('SELECT count(*) FROM addresses'), before)

    def test_missing_database_is_not_created(self):
        absent = self.root / 'missing.sqlite3'
        self.assertEqual(self.call(self.request(), absent)['code'], 'store_missing')
        self.assertFalse(absent.exists())

    def test_capped_refill_preserves_consumed_identity_and_native_replay(self):
        request = self.request()
        before = self.scalar("SELECT count(*) FROM addresses WHERE province_code='10'")
        issued = self.call(request)
        self.assertTrue(issued['ok'], issued)
        from dataclasses import replace
        locations = [loc for loc in self.context.location_catalog.locations if loc.province_code == '10']
        context = replace(self.context, location_codes=tuple(sorted(loc.subdistrict_code for loc in locations)))
        records, seed = generator.generate_records(locations, total=4, seed=876543,
            location_catalog=context.location_catalog, name_corpus=context.name_corpus,
            village_catalog=context.village_catalog)
        saved = store.save_records(records, self.db, seed=seed, context=context, target_per_province=before)
        self.assertEqual(saved['inserted'], 1)
        self.assertEqual(self.scalar("SELECT count(*) FROM addresses WHERE province_code='10'"), before)
        self.assertEqual(self.call(request), issued)
        self.assertEqual(self.scalar('SELECT count(*) FROM receipts'), 1)
        store.save_records(self.records, self.db, seed=20261227, context=self.context,
            target_per_province=before)
        with connection_to(self.db) as connection:
            self.assertIsNone(connection.execute('SELECT id FROM addresses WHERE record_id=?',
                (issued['recordId'],)).fetchone())
        self.assertEqual(self.call(request), issued)

    def test_tampered_provenance_does_not_delete_or_issue(self):
        with connection_to(self.db) as connection:
            connection.execute("UPDATE addresses SET billing_text='tampered' WHERE province_code='10'")
        self.assertEqual(self.call(self.request())['code'], 'store_error')
        self.assertEqual(self.scalar('SELECT count(*) FROM receipts'), 0)

if __name__ == '__main__':
    unittest.main()
