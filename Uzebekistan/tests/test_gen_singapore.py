"""Isolated synthetic fixtures only; never publish to or consume active queues."""
import json
import os
import random
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import country_queue_helper as consumer
import gen_singapore as g


class SingaporeGeneratorTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.data = g.load_catalogue()
        cls.records = g.generate_records(1000, 20261021)
        cls.small = g.generate_records(31, 20261021)

    def save(self, root, records=None, seed=20261021):
        return g.save_records(self.small if records is None else records,
            root / 'UZBEKISTAN.txt', root / 'address_pattern_log.txt', seed=seed)

    def location(self, record):
        return next(loc for loc in self.data['locations']
                    if record[4] == f"{loc['block']} {loc['street']}" and record[6] == loc['postcode'])

    def test_full_batch_language_shape_uniqueness_and_whole_source_tuples(self):
        observed = json.loads((g.DATA_DIR / 'names_source.json').read_text(encoding='utf-8'))
        observed_names = {r['name'].casefold() for r in observed['rows']}
        self.assertEqual(1000, len(self.records))
        self.assertEqual(1000, len({r[1] for r in self.records}))
        self.assertEqual(1000, len({(r[4], r[5], r[6]) for r in self.records}))
        codes = []
        for r in self.records:
            self.assertEqual(7, len(r))
            self.assertEqual(('Singapore', 'Singapore', 'Singapore'), (r[0], r[2], r[3]))
            self.assertRegex(r[6], r'^[0-9]{6}$')
            self.assertRegex(r[5], r'^#[0-9]{2}-[0-9]{2}(?: .+)?$')
            self.assertNotIn(r[1].casefold(), observed_names)
            self.assertEqual(len(r[1].split()), len({t.casefold() for t in r[1].split()}))
            loc = self.location(r)
            codes.append(loc['location_code'])
            suffix = '' if loc['building_name'] is None else ' ' + loc['building_name']
            self.assertEqual(r[5][6:], suffix)
            for field in r:
                self.assertTrue(field and field.strip() == field)
                self.assertNotRegex(field, r'[\u0e00-\u0e7f\u0400-\u04ff\u4e00-\u9fff]')
        width = len(self.data['locations'])
        self.assertEqual(width, len(set(codes)))
        for start in range(0, len(codes), width):
            cycle = codes[start:start+width]
            self.assertEqual(len(cycle), len(set(cycle)))

    def test_exact_reference_unit_excluded_and_units_remain_format_only(self):
        source = json.loads((g.DATA_DIR / 'address_source.json').read_text(encoding='utf-8'))
        rows = {r['OBJECTID']: r for r in source['rows']}
        for r in self.records:
            loc = self.location(r)
            floor, unit = map(int, r[5][1:6].split('-'))
            self.assertTrue(1 <= floor <= 8 and 1 <= unit <= 16)
            raw = rows[loc['source_row_id']]
            if str(raw['LEVEL_NO']).isdigit() and str(raw['UNIT_NO']).isdigit():
                self.assertNotEqual((int(raw['LEVEL_NO']), int(raw['UNIT_NO'])), (floor, unit))
        entries = g.build_provenance(self.small, 20261021)
        for item in entries:
            for key in ('language_reviewed', 'legal_name_verified', 'postal_delivery_verified',
                        'floor_count_verified', 'unit_exists_verified'):
                self.assertIs(item[key], False)
            self.assertIs(item['unit_is_synthetic'], True)

    def test_reproducibility_rng_isolation_and_hash_seed_independence(self):
        random.seed(712)
        state = random.getstate()
        self.assertEqual(self.small, g.generate_records(31, 20261021))
        self.assertNotEqual(self.small, g.generate_records(31, 20261022))
        self.assertEqual(state, random.getstate())
        code = "import gen_singapore as g,hashlib; r=g.generate_records(31,20261021); print(hashlib.sha256(('\\n'.join('\\n'.join(x) for x in r)+'\\n').encode()).hexdigest())"
        hashes = []
        for seed in ('1', '987654'):
            r = subprocess.run([sys.executable, '-X', 'utf8', '-c', code], cwd=g.ROOT,
                env={**os.environ, 'PYTHONHASHSEED': seed}, capture_output=True, text=True, check=True)
            hashes.append(r.stdout)
        self.assertEqual(hashes[0], hashes[1])

    def test_strict_count_seed_and_capacity_boundaries(self):
        for value in (0, -1, True, False, 1.5, '10', None, [], 10000):
            with self.subTest(count=value), self.assertRaises((ValueError, TypeError)):
                g.generate_records(value, 0)
        for value in (-1, True, False, 1.5, '0', [], {}):
            with self.subTest(seed=value), self.assertRaises((ValueError, TypeError)):
                g.generate_records(1, value)
        self.assertEqual(1, len(g.generate_records(1, 0)))
        self.assertEqual(1000, len(g.generate_records(seed=0)))
        with self.assertRaises(ValueError):
            g.build_provenance(self.small, None)
        with self.assertRaises(ValueError):
            g.build_provenance(self.small, 20261022)

    def test_source_pins_reject_each_changed_asset(self):
        with tempfile.TemporaryDirectory() as directory:
            dest = Path(directory)
            for path in g.DATA_DIR.glob('*.json'):
                shutil.copyfile(path, dest / path.name)
            g.load_catalogue(dest)
            for name in ('manifest.json', 'catalogue.json', 'names_source.json', 'address_source.json'):
                path = dest / name
                original = path.read_bytes()
                path.write_bytes(original + b' ')
                with self.subTest(asset=name), self.assertRaises(ValueError):
                    g.load_catalogue(dest)
                path.write_bytes(original)

    def test_mutated_payload_wrong_name_postal_unit_and_hidden_chars_rejected(self):
        first = self.small[0]
        for field, value in ((0, 'Thailand'), (1, 'John Smith'), (2, 'Central Province'),
                (3, 'Bangkok'), (4, '99 Invented Road'), (5, '#09-01'), (5, '#01-17'),
                (6, '999999'), (6, '１２３４５６'), (6, '12345')):
            row = list(first)
            row[field] = value
            with self.subTest(field=field, value=value), self.assertRaises(ValueError):
                g.validate_records([tuple(row), *self.small[1:]])
        for bad in ('\n', '\r', '\t', '\u2028', '\u2029', '\u200b', '\u202e', '\ufeff', ' '):
            row = list(first)
            row[4] += bad
            with self.subTest(bad=repr(bad)), self.assertRaises(ValueError):
                g.validate_records([tuple(row), *self.small[1:]])
        with self.assertRaises(ValueError):
            g.validate_records([first, first])

    def test_roundtrip_consumer_matched_suffix_and_original_identity(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            pair = self.save(root)
            self.assertEqual(self.small, g.verify_files(*pair))
            payload = pair[0].read_bytes().decode()
            meta = pair[1].read_bytes().decode()
            self.assertEqual(31 * 7, len(payload.splitlines()))
            self.assertEqual(31, len(meta.splitlines()))
            self.assertNotIn('\r', payload)
            with patch.object(consumer, 'BASE_DIR', root):
                _, _, lines = consumer.read_and_validate_provenance(
                    {'file_name': pair[0].name, 'provenance_file_name': pair[1].name}, payload.splitlines())
                self.assertEqual(31, len(lines))
            pair[0].write_bytes(('\n'.join(payload.splitlines()[35:]) + '\n').encode())
            with self.assertRaises(ValueError):
                g.verify_files(*pair)
            pair[1].write_bytes(('\n'.join(meta.splitlines()[5:]) + '\n').encode())
            self.assertEqual(self.small[5:], g.verify_files(*pair))
            first = json.loads(pair[1].read_text().splitlines()[0])
            self.assertEqual(31, first['original_count'])
            self.assertEqual(6, first['sequence'])

    def test_last_metadata_row_mutations_and_rehashed_payload_fail_semantics(self):
        with tempfile.TemporaryDirectory() as directory:
            pair = self.save(Path(directory))
            original = pair[1].read_bytes().decode().splitlines()
            for key, value in (('schema_version', 2.0), ('postal_delivery_verified', True),
                    ('source_row_id', 0), ('seed', '20261022'), ('original_count', True),
                    ('sequence', 32), ('block_sha256', '0'*64), ('catalog_sha256', '0'*64),
                    ('unit_is_synthetic', False), ('output_language', 'th'),
                    ('floor_count_verified', True), ('unexpected', 'injected')):
                row = json.loads(original[-1])
                row[key] = value
                pair[1].write_bytes(('\n'.join(original[:-1] + [json.dumps(row)]) + '\n').encode())
                with self.subTest(key=key), self.assertRaises(ValueError):
                    g.verify_files(*pair)
            pair[1].write_bytes(('\n'.join(original) + '\n').encode())
            queue = pair[0].read_text().splitlines()
            queue[-1] = '999999'
            row = json.loads(original[-1])
            import hashlib
            row['block_sha256'] = hashlib.sha256(('\n'.join(queue[-7:])+'\n').encode()).hexdigest()
            pair[0].write_bytes(('\n'.join(queue)+'\n').encode())
            pair[1].write_bytes(('\n'.join(original[:-1]+[json.dumps(row)])+'\n').encode())
            with self.assertRaises(ValueError):
                g.verify_files(*pair)

    def test_writer_rejects_bad_seed_payload_paths_and_hardlinks_before_publish(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            pair = self.save(root)
            before = [p.read_bytes() for p in pair]
            bad = list(self.small[0]); bad[5] = '#99-99'
            for records, seed in (([tuple(bad), *self.small[1:]], 20261021), (self.small, 20261022)):
                with patch.object(g, '_stage') as stage, self.assertRaises(ValueError):
                    self.save(root, records, seed)
                stage.assert_not_called()
                self.assertEqual(before, [p.read_bytes() for p in pair])
            for out, sidecar in ((pair[0], pair[0]), (g.DATA_DIR/'catalogue.json', root/'other'),
                                  (g.ROOT/'gen_singapore.py', root/'other')):
                with self.subTest(out=out), self.assertRaises(ValueError):
                    g.save_records(self.small, out, sidecar, seed=20261021)
            alias = root/'alias.txt'; os.link(pair[0], alias)
            with self.assertRaises(ValueError):
                g.save_records(self.small, pair[0], alias, seed=20261021)
            self.assertEqual(before, [p.read_bytes() for p in pair])

    def test_publish_and_rollback_failures_restore_different_old_bytes_or_rescue(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            pair = self.save(root)
            before = [p.read_bytes() for p in pair]
            newer = g.generate_records(37, 20261022)
            self.assertNotEqual(before[0], ('\n'.join('\n'.join(r) for r in newer)+'\n').encode())
            replace = os.replace
            calls = []
            def fail_second(source, target):
                calls.append(target)
                if len(calls) == 2:
                    raise OSError('injected second publish failure')
                return replace(source, target)
            with patch.object(g.os, 'replace', side_effect=fail_second), self.assertRaises(OSError):
                self.save(root, newer, 20261022)
            self.assertEqual(before, [p.read_bytes() for p in pair])
            calls.clear()
            def fail_restore(source, target):
                calls.append(target)
                if len(calls) >= 2:
                    raise OSError('injected rollback failure')
                return replace(source, target)
            with patch.object(g.os, 'replace', side_effect=fail_restore), self.assertRaisesRegex(RuntimeError, 'recovery'):
                self.save(root, newer, 20261022)
            self.assertTrue(any(p.read_bytes() == before[0] for p in root.glob('*.tmp')))
            self.assertEqual(before[1], pair[1].read_bytes())

    def test_published_verification_failure_restores_both_old_files(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            pair = self.save(root)
            before = [p.read_bytes() for p in pair]
            newer = g.generate_records(37, 20261022)
            verify = g.verify_files
            calls = []
            def fail_after_publish(output, sidecar):
                calls.append(output)
                if len(calls) == 2:
                    self.assertTrue(all(old != p.read_bytes() for old,p in zip(before,pair)))
                    raise ValueError('injected published validation failure')
                return verify(output, sidecar)
            with patch.object(g, 'verify_files', side_effect=fail_after_publish), self.assertRaises(ValueError):
                self.save(root, newer, 20261022)
            self.assertEqual(before, [p.read_bytes() for p in pair])

    def test_cli_check_only_isolated_publish_and_shared_defaults(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            paths = [root/'queue.txt', root/'metadata.jsonl']
            args = [sys.executable, '-X', 'utf8', str(g.ROOT/'gen_singapore.py'), '--count', '31',
                    '--seed', '20261021', '--output', str(paths[0]), '--provenance-output', str(paths[1])]
            result = subprocess.run([*args, '--check-only'], capture_output=True, text=True, cwd=g.ROOT)
            self.assertEqual(0, result.returncode, result.stderr)
            self.assertTrue(all(not p.exists() for p in paths))
            result = subprocess.run(args, capture_output=True, text=True, cwd=g.ROOT)
            self.assertEqual(0, result.returncode, result.stderr)
            self.assertEqual(self.small, g.verify_files(*paths))
            result = subprocess.run([sys.executable, '-X', 'utf8', str(g.ROOT/'gen_singapore.py'),
                '--verify-files', '--output', str(paths[0]), '--provenance-output', str(paths[1])],
                capture_output=True, text=True, cwd=g.ROOT)
            self.assertEqual(0, result.returncode, result.stderr)
            self.assertEqual(g.ROOT/'UZBEKISTAN.txt', g.OUTPUT_FILE)
            self.assertEqual(g.ROOT/'address_pattern_log.txt', g.PROVENANCE_QUEUE_FILE)


if __name__ == '__main__':
    unittest.main()
