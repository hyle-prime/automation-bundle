import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from collections import Counter

import gen_pakistan as g
import country_queue_helper as queue_helper


class PakistanTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.data = g.load_catalogue()
        cls.records = g.generate_records(10000, 20260925)

    def test_large_batches(self):
        for seed in (20260925, 0, 73):
            records = self.records if seed == 20260925 else g.generate_records(10000, seed)
            g.validate_records(records)
            self.assertEqual(len({r[1] for r in records}), 10000)
            stats = g.statistics(records)
            self.assertEqual(stats['distinct_name_tokens_by_position'], [126, 126, 92])
            self.assertEqual(stats['delivery_localities'], 146)
            self.assertEqual(stats['cities'], 68)
            self.assertEqual(stats['regions'], 7)
            for position in range(3):
                frequencies = Counter(r[1].split()[position] for r in records)
                self.assertLessEqual(max(frequencies.values()) - min(frequencies.values()), 2)

    def test_reproducibility_and_rng_isolation(self):
        import random
        random.seed(98)
        state = random.getstate()
        self.assertEqual(g.generate_records(50, 32), g.generate_records(50, 32))
        self.assertNotEqual(g.generate_records(50, 32), g.generate_records(50, 33))
        self.assertEqual(state, random.getstate())

    def test_bounds(self):
        for count in (0, -1, True, 1.5, 100001):
            with self.assertRaises(ValueError):
                g.generate_records(count, 0)
        for seed in (-1, True, '1'):
            with self.assertRaises(ValueError):
                g.generate_records(1, seed)
        self.assertEqual(len(g.generate_records(1, 0)), 1)

    def test_urdu_output_and_normalized_name_uniqueness(self):
        for record in self.records:
            self.assertEqual(record[0], 'Pakistan')
            self.assertRegex(record[6], r'^[1-9][0-9]{4}$')
            self.assertEqual(len(record[1].split()), 3)
            for value in record[1:6]:
                self.assertTrue(g.is_urdu(value), value)
                self.assertNotRegex(value, '[A-Za-z0-9]')
        self.assertEqual(len(self.data['given_names']), len(set(self.data['given_names'])))
        self.assertEqual(self.data['given_names'].count('احمد'), 1)
        self.assertEqual(self.data['given_names'].count('محمد'), 1)

    def test_reject_mixed_scripts_controls_and_ascii_address_digits(self):
        record = self.records[0]
        for position, value in ((1, 'Ali Ahmed Khan'), (2, 'Punjab'),
                                (4, 'مکان نمبر 123'), (4, 'مکان نمبر ١٢٣'),
                                (4, 'مکان نمبر ۶۰۰۰'), (4, 'مکان نمبر ۱/۲۵'),
                                (4, 'فلیٹ ۶۹۹، منزل ۱، عمارت ۹'),
                                (5, record[5] + '\u200f'),
                                (5, record[5] + '\u202e'),
                                (5, record[5] + '\u2028'),
                                (6, '۴۴۰۰۰')):
            changed = list(record)
            changed[position] = value
            with self.subTest(position=position, value=value), self.assertRaises(ValueError):
                g.validate_records([tuple(changed)])

    def test_urdu_mapping_tampering(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'urdu.json'
            path.write_text('{}')
            with patch.object(g, 'URDU_FILE', path), self.assertRaises(ValueError):
                g.load_catalogue()

    def test_source_tampering(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'catalogue.json'
            path.write_text('{}')
            with patch.object(g, 'CATALOGUE', path), self.assertRaises(ValueError):
                g.load_catalogue()

    def test_record_mutations(self):
        original = self.records[0]
        for index, replacement in ((0, 'Thailand'), (1, 'Ali Ali Khan'),
                                   (2, 'Imaginary Province'), (3, 'Imaginary City'),
                                   (4, 'House 0'), (4, 'House 6000'),
                                   (4, 'Flat 699, Floor 1, Building 9'),
                                   (5, 'Random locality'), (6, '00000'),
                                   (6, '１２３４５'), (5, 'Area\nOther')):
            record = list(original)
            record[index] = replacement
            with self.subTest(index=index, replacement=replacement), self.assertRaises(ValueError):
                g.validate_records([tuple(record)])
        with self.assertRaises(ValueError):
            g.validate_records([original, original])
        other = list(original)
        other[1] = self.records[1][1]
        with self.assertRaises(ValueError):
            g.validate_records([original, tuple(other)])

    def test_roundtrip_and_tampered_sidecar(self):
        with tempfile.TemporaryDirectory() as folder:
            queue = Path(folder) / 'queue.txt'
            paths = g.save_records(self.records, queue, seed=20260925)
            self.assertEqual(g.verify_files(*paths), self.records)
            raw = queue.read_bytes()
            self.assertEqual(len(raw.splitlines()), 70000)
            self.assertNotIn(b'\r', raw)
            self.assertNotIn(b'\n\n', raw)
            entries = paths[1].read_text().splitlines()
            first = json.loads(entries[0])
            self.assertEqual(first['block_sha256'], queue_helper.address_block_sha256(list(self.records[0])))
            self.assertEqual(first['catalog_sha256'], g.CATALOGUE_SHA256)
            self.assertRegex(first['pattern'], r'^U[14]_[A-Z_]+$')
            original_base = queue_helper.BASE_DIR
            try:
                queue_helper.BASE_DIR = Path(folder)
                queue_helper.read_and_validate_provenance(
                    {'file_name': 'queue.txt', 'provenance_file_name': paths[1].name},
                    [field for record in self.records for field in record],
                )
            finally:
                queue_helper.BASE_DIR = original_base
            first['location_code'] = '999999'
            entries[0] = json.dumps(first)
            paths[1].write_text('\n'.join(entries) + '\n')
            with self.assertRaises(ValueError):
                g.verify_files(*paths)

    def test_failed_publication_rolls_back(self):
        with tempfile.TemporaryDirectory() as folder:
            queue, sidecar = Path(folder) / 'q.txt', Path(folder) / 's.txt'
            queue.write_bytes(b'previous queue')
            sidecar.write_bytes(b'previous sidecar')
            actual_replace = os.replace
            failed = False

            def fail_once(source, target):
                nonlocal failed
                if Path(target).resolve() == sidecar.resolve() and not failed:
                    failed = True
                    raise OSError('injected publication failure')
                return actual_replace(source, target)

            with patch.object(g.os, 'replace', side_effect=fail_once), self.assertRaises(OSError):
                g.save_records(self.records[:10], queue, sidecar, seed=2)
            self.assertEqual(queue.read_bytes(), b'previous queue')
            self.assertEqual(sidecar.read_bytes(), b'previous sidecar')
            self.assertEqual(set(Path(folder).iterdir()), {queue, sidecar})

    def test_invalid_batch_does_not_touch_outputs(self):
        with tempfile.TemporaryDirectory() as folder:
            queue = Path(folder) / 'q.txt'
            queue.write_bytes(b'old')
            with self.assertRaises(ValueError):
                g.save_records([self.records[0], self.records[0]], queue)
            self.assertEqual(queue.read_bytes(), b'old')

    def test_protected_and_alias_paths(self):
        with tempfile.TemporaryDirectory() as folder:
            sidecar = Path(folder) / 's.txt'
            for path in (g.CATALOGUE, Path(g.__file__), g.ROOT / 'gen_thai.py'):
                with self.assertRaises(ValueError):
                    g.save_records(self.records[:1], path, sidecar)
            with self.assertRaises(ValueError):
                g.save_records(self.records[:1], sidecar, sidecar)
            queue = Path(folder) / 'q.txt'
            queue.write_bytes(b'old')
            os.link(queue, sidecar)
            with self.assertRaises(ValueError):
                g.save_records(self.records[:1], queue, sidecar)
            self.assertEqual(queue.read_bytes(), b'old')

    def test_default_provenance_matches_importer_path(self):
        self.assertEqual(g.PROVENANCE_QUEUE_FILE.name, 'address_pattern_log.txt')
        self.assertEqual(g.OUTPUT_FILE.name, 'UZBEKISTAN.txt')


if __name__ == '__main__':
    unittest.main()
