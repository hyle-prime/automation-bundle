import contextlib
import io
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import gen_thai as public
import thai_generator_v17 as core
import thai_generator_v16 as frozen
import thai_address_store as store

class ThaiV17NationwideTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.records, cls.seed = public.generate_records(total=10000, seed=20261227)

    def test_public_version_and_national_catalog(self):
        self.assertEqual(public.GENERATOR_VERSION, 'thai-synthetic-v18')
        self.assertIn('thai-synthetic-v17', public.SUPPORTED_GENERATOR_VERSIONS)
        self.assertEqual(len({r.location.province_code for r in self.records}), 77)
        self.assertTrue(any(not r.location.postal_code.startswith('3') for r in self.records))
        self.assertEqual(core.POSTAL_CODE_PATTERN, r'[0-9]{5}')

    def test_all_records_validate(self):
        public.validate_records(self.records)
        self.assertEqual(len(self.records), 10000)

    def test_source_fields_and_layout_are_preserved(self):
        for record in self.records:
            lines = record.to_lines()
            self.assertEqual(len(lines), 7)
            self.assertEqual(lines[0], 'Thailand')
            self.assertEqual(lines[2], record.location.province_th)
            self.assertEqual(len(lines[1].split()), 2)

    def test_historical_v16_keeps_its_restricted_postal_contract(self):
        self.assertFalse(frozen.matches_postal_code('10100'))
        self.assertTrue(frozen.matches_postal_code('30110'))
        self.assertTrue(public.matches_postal_code('10100'))
        self.assertIn(frozen.GENERATOR_VERSION, public.SUPPORTED_GENERATOR_VERSIONS)

    def test_explicit_database_cli_writes_sqlite_and_preserves_txt(self):
        with tempfile.TemporaryDirectory() as root:
            db = Path(root) / 'addresses.sqlite3'
            txt = Path(root) / 'old.txt'
            txt.write_text('existing queue', encoding='utf8')
            with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                status = public.main(['--count', '77', '--seed', '17', '--database', str(db)])
            self.assertEqual(status, 0)
            with contextlib.closing(sqlite3.connect(db)) as connection:
                self.assertEqual(connection.execute('SELECT count(*) FROM addresses').fetchone()[0], 77)
                self.assertEqual(connection.execute('PRAGMA user_version').fetchone()[0], store.SCHEMA_VERSION)
            self.assertEqual(txt.read_text(), 'existing queue')

    def test_default_cli_selects_shared_sqlite(self):
        from unittest.mock import patch
        with patch.object(public, '_legacy_main', return_value=0) as main:
            self.assertEqual(public.main(['--count', '77']), 0)
        self.assertEqual(main.call_args.args[0][-2:], ['--database', str(store.DEFAULT_DATABASE)])

if __name__ == '__main__':
    unittest.main()
