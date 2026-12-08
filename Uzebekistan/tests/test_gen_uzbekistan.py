import json
import os
import random
import shutil
import subprocess
import sys
import tempfile
import unittest
from collections import Counter
from pathlib import Path
from unittest.mock import patch

import country_queue_helper as consumer
import gen_uzbekistan as g


class UzbekGeneratorTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.data = g.load_catalogue()
        cls.records = g.generate_records(10000, 20261002)
        cls.small = g.generate_records(31, 20261002)

    def save(self, root, records=None, **kwargs):
        return g.save_records(self.small if records is None else records,
            root / "UZBEKISTAN.txt", root / "address_pattern_log.txt", seed=20261002, **kwargs)

    def test_full_batch_is_uzbek_and_unique_with_source_location_cycles(self):
        self.assertEqual(10000, len(self.records))
        self.assertEqual(10000, len({r[1] for r in self.records}))
        self.assertEqual(10000, len({(r[2], r[3], r[4], r[5], r[6]) for r in self.records}))
        observed = {tuple(p) for group in self.data["name_groups"] for p in group["observed_pairs"]}
        for record in self.records:
            self.assertEqual(7, len(record))
            self.assertEqual("Uzbekistan", record[0])
            self.assertRegex(record[6], r"^[0-9]{6}$")
            self.assertEqual(2, len(record[1].split()))
            self.assertEqual(2, len(set(record[1].split())))
            self.assertNotIn(tuple(record[1].split()), observed)
            self.assertIn("-uy", record[4])
            for value in record[1:6]:
                self.assertTrue(g._latin(value), value)
                self.assertNotRegex(value, r"[\u0400-\u04ff\u0e00-\u0e7f]")
            self.assertNotRegex(record[4], r"House|Street|Apartment|Building|Road")
        size = len(self.data["locations"])
        for start in range(0, len(self.records), size):
            cycle = self.records[start:start + size]
            locations = [g._record_location(r, self.data)["location_code"] for r in cycle]
            self.assertEqual(len(locations), len(set(locations)))
        self.assertEqual(9, len({g._record_location(r, self.data)["location_code"] for r in self.records}))

    def test_reproducibility_in_memory_processes_and_rng_isolation(self):
        random.seed(771)
        state = random.getstate()
        self.assertEqual(self.small, g.generate_records(31, 20261002))
        self.assertNotEqual(self.small, g.generate_records(31, 20261003))
        self.assertEqual(state, random.getstate())
        code = "import gen_uzbekistan as g,hashlib; r=g.generate_records(31,20261002); print(hashlib.sha256(('\\n'.join('\\n'.join(x) for x in r)+'\\n').encode('utf-8')).hexdigest())"
        outputs = []
        for hash_seed in ("1", "987654"):
            result = subprocess.run([sys.executable, "-X", "utf8", "-c", code], cwd=g.ROOT,
                env={**os.environ, "PYTHONHASHSEED": hash_seed}, capture_output=True, text=True, check=True)
            outputs.append(result.stdout)
        self.assertEqual(outputs[0], outputs[1])

    def test_count_seed_capacity_and_single_record_boundaries(self):
        capacity = len(g._name_pairs(self.data))
        self.assertEqual(12826, capacity)
        for count in (0, -1, True, False, 1.5, "10", [], None, capacity + 1, g.MAX_RECORDS + 1):
            with self.subTest(count=count), self.assertRaises((ValueError, TypeError)):
                g.generate_records(count, 0)
        for seed in (-1, True, False, "1", 1.5, []):
            with self.subTest(seed=seed), self.assertRaises((ValueError, TypeError)):
                g.generate_records(1, seed)
        self.assertEqual(1, len(g.generate_records(1, 0)))
        with self.assertRaises(ValueError):
            g.build_provenance(self.small, None)
        data = dict(self.data)
        data["name_groups"] = [{"given_names": ["Ali"], "family_names": ["Ali"], "observed_pairs": []}]
        with patch.object(g, "load_catalogue", return_value=data), self.assertRaisesRegex(ValueError, "capacity"):
            g.generate_records(1, 0)

    def test_apostrophes_whole_tokens_and_quarantine(self):
        for source, expected in (("O'zbekiston", "Oʻzbekiston"), ("G‘ayratjon", "Gʻayratjon"),
                ("Ulugʼbek", "Ulugʻbek"), ("oʼgʼli", "oʻgʻli"), ("Ra’no", "Raʼno"),
                ("To`xtamurodov", "Toʻxtamurodov")):
            self.assertEqual(expected, g.normalize_uzbek_latin(source))
            self.assertEqual(expected, g.normalize_uzbek_latin(expected))
        given = {n for group in self.data["name_groups"] for n in group["given_names"]}
        family = {n for group in self.data["name_groups"] for n in group["family_names"]}
        self.assertIn("Ulugʻbek", given)
        self.assertIn("Raʼno", given)
        self.assertNotIn("Ulugbek", given)
        self.assertNotIn("Aripov", given)
        self.assertNotIn("Qurbоnov", family)  # Source contains Cyrillic о, never autocorrected.
        self.assertEqual(5, len(self.data["excluded_name_rows"]))
        self.assertEqual(25, len(self.data["excluded_location_rows"]))

    def test_templates_geometry_house_scope_and_postal_mutation(self):
        flat = next(r for r in self.records if "-xonadon" in r[4])
        loc = g._record_location(flat, self.data)
        other = next(l for l in self.data["locations"] if l["postcode"] != loc["postcode"])
        for field, value in ((0, "Thailand"), (1, "Ali House"), (2, other["region"]),
                (3, "Tashkent"), (4, flat[4] + "\nextra"), (4, flat[4] + "\u200b"),
                (4, loc["street"] + ", 0-uy"), (4, loc["street"] + ", 3000-uy"),
                (4, loc["street"] + ", " + loc["reference_house"] + "-uy"),
                (4, loc["street"] + ", 70-uy, 799-xonadon"),
                (4, loc["street"] + ", 70-uy, 101-xonadon, 3-qavat"),
                (5, "Invented mahallasi"), (6, other["postcode"]), (6, "99999"), (6, "١٠٠٠٠٠")):
            mutated = list(flat)
            mutated[field] = value
            with self.subTest(field=field, value=value), self.assertRaises(ValueError):
                g.validate_records([tuple(mutated)])
        for r in self.records:
            match = g.ADDRESS.fullmatch(r[4])
            house = int(match[2])
            self.assertLessEqual(house, 2999)
            if match[3]:
                floors, units = g.building_geometry(g.location_key(g._record_location(r, self.data)), house)
                self.assertLessEqual(int(match[3]), floors)
                self.assertLessEqual(int(match[4]), units)

    def test_manifest_and_each_source_asset_pin(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for file in ("manifest.json", "catalogue.json", "names_source.json", "postal_source.json"):
                shutil.copy2(g.DATA_DIR / file, root / file)
            self.assertEqual(self.data, g.load_catalogue(root))
            for file in ("manifest.json", "catalogue.json", "names_source.json", "postal_source.json"):
                path = root / file
                before = path.read_bytes()
                path.write_bytes(before + b" ")
                with self.subTest(file=file), self.assertRaises(ValueError):
                    g.load_catalogue(root)
                path.write_bytes(before)

    def test_roundtrip_consumer_first_block_and_matched_suffix(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            pair = self.save(root)
            self.assertEqual(self.small, g.verify_files(*pair))
            payload = pair[0].read_text(encoding="utf-8")
            meta = pair[1].read_text(encoding="utf-8")
            self.assertEqual(31 * 7, len(payload.splitlines()))
            self.assertEqual(31, len(meta.splitlines()))
            self.assertNotIn("\r", payload)
            with patch.object(consumer, "BASE_DIR", root):
                _, _, lines = consumer.read_and_validate_provenance(
                    {"file_name": "UZBEKISTAN.txt", "provenance_file_name": "address_pattern_log.txt"}, payload.splitlines())
                self.assertEqual(31, len(lines))
            pair[0].write_text("\n".join(payload.splitlines()[7 * 5:]) + "\n", encoding="utf-8", newline="\n")
            with self.assertRaises(ValueError):  # Consumer needs matched JSONL; cannot retain full sidecar.
                g.verify_files(*pair)
            pair[1].write_text("\n".join(meta.splitlines()[5:]) + "\n", encoding="utf-8", newline="\n")
            self.assertEqual(self.small[5:], g.verify_files(*pair))
            first = json.loads(pair[1].read_text(encoding="utf-8").splitlines()[0])
            self.assertEqual(31, first["original_count"])
            self.assertEqual(6, first["sequence"])

    def test_provenance_evidence_flags_and_mutations_every_row(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            pair = self.save(root)
            raw = pair[1].read_text(encoding="utf-8").splitlines()
            item = json.loads(raw[-1])
            self.assertEqual("uz-Latn", item["output_language"])
            self.assertEqual("source_office_reference_not_synthetic_delivery_verified", item["postal_evidence"])
            for flag in ("native_name_review_completed", "native_address_review_completed", "legal_name_verified", "postal_delivery_verified"):
                self.assertIs(item[flag], False)
            for field, value in (("schema_version", 2.0), ("source_row_id", float(item["source_row_id"])),
                    ("native_name_review_completed", True), ("postal_delivery_verified", True),
                    ("catalog_sha256", "0" * 64), ("seed", "20261003"), ("sequence", 32),
                    ("original_count", 30), ("block_sha256", "0" * 64), ("output_language", "en")):
                mutated = json.loads(raw[-1])
                mutated[field] = value
                pair[1].write_text("\n".join(raw[:-1] + [json.dumps(mutated, ensure_ascii=False)]) + "\n", encoding="utf-8", newline="\n")
                with self.subTest(field=field), self.assertRaises(ValueError):
                    g.verify_files(*pair)
            pair[1].write_text("\n".join(raw) + "\n", encoding="utf-8", newline="\n")
            data = pair[0].read_text(encoding="utf-8").splitlines()
            data[-1] = "999999"
            pair[0].write_text("\n".join(data) + "\n", encoding="utf-8", newline="\n")
            with self.assertRaises(ValueError):
                g.verify_files(*pair)

    def test_writer_refuses_alias_sources_and_mutations_before_staging(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            pair = self.save(root)
            old = [p.read_bytes() for p in pair]
            mutated = list(self.small[0])
            mutated[5] = "Invented mahallasi"
            with patch.object(g, "_stage") as stage, self.assertRaises(ValueError):
                self.save(root, [tuple(mutated), *self.small[1:]])
            stage.assert_not_called()
            self.assertEqual(old, [p.read_bytes() for p in pair])
            for output, provenance in ((pair[0], pair[0]), (g.CATALOGUE, root / "other.jsonl"),
                                       (g.ROOT / "gen_uzbekistan.py", root / "other.jsonl")):
                with self.subTest(path=output), self.assertRaises(ValueError):
                    g.save_records(self.small, output, provenance, seed=20261002)
            alias = root / "alias.txt"
            os.link(pair[0], alias)
            with self.assertRaises(ValueError):
                g.save_records(self.small, pair[0], alias, seed=20261002)
            self.assertEqual(old, [p.read_bytes() for p in pair])

    def test_second_publish_failure_and_rollback_failure_keep_old_data_or_rescue(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            pair = self.save(root)
            before = [p.read_bytes() for p in pair]
            newer = g.generate_records(37, 20261002)
            new_payloads = [("\n".join("\n".join(r) for r in newer) + "\n").encode("utf-8"),
                ("".join(json.dumps(e, ensure_ascii=False, sort_keys=True) + "\n"
                         for e in g.build_provenance(newer, 20261002))).encode("utf-8")]
            self.assertTrue(all(old != new for old, new in zip(before, new_payloads)))
            replace = os.replace
            calls = []
            def fail_second(source, target):
                calls.append((source, target))
                if len(calls) == 2:
                    raise OSError("injected second publish")
                return replace(source, target)
            with patch.object(g.os, "replace", side_effect=fail_second), self.assertRaises(OSError):
                self.save(root, newer)
            self.assertEqual(before, [p.read_bytes() for p in pair])
            calls.clear()
            def fail_rollback(source, target):
                calls.append((source, target))
                if len(calls) >= 2:
                    raise OSError("injected publish and rescue failure")
                return replace(source, target)
            with patch.object(g.os, "replace", side_effect=fail_rollback), self.assertRaisesRegex(RuntimeError, "recovery"):
                self.save(root, newer)
            self.assertNotEqual(before[0], pair[0].read_bytes())
            self.assertTrue(any(p.read_bytes() == before[0] for p in root.glob("*.tmp")))
            self.assertEqual(before[1], pair[1].read_bytes())

    def test_post_publish_verification_failure_restores_different_old_pair(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            pair = self.save(root)
            before = [p.read_bytes() for p in pair]
            newer = g.generate_records(37, 20261002)
            verify = g.verify_files
            calls = []
            def fail_published(output, provenance):
                calls.append((output, provenance))
                if len(calls) == 2:
                    self.assertNotEqual(before[0], Path(output).read_bytes())
                    self.assertNotEqual(before[1], Path(provenance).read_bytes())
                    raise ValueError("injected post-publish verification failure")
                return verify(output, provenance)
            with patch.object(g, "verify_files", side_effect=fail_published), self.assertRaises(ValueError):
                self.save(root, newer)
            self.assertEqual(before, [p.read_bytes() for p in pair])

    def test_cli_check_only_default_paths_and_explicit_isolated_outputs(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            paths = [root / "queue.txt", root / "provenance.jsonl"]
            args = [sys.executable, "-X", "utf8", str(g.ROOT / "gen_uzbekistan.py"), "--count", "31",
                    "--seed", "20261002", "--output", str(paths[0]), "--provenance-output", str(paths[1])]
            check = subprocess.run(args + ["--check-only"], cwd=g.ROOT, capture_output=True, text=True)
            self.assertEqual(0, check.returncode, check.stderr)
            self.assertTrue(all(not p.exists() for p in paths))
            publish = subprocess.run(args, cwd=g.ROOT, capture_output=True, text=True)
            self.assertEqual(0, publish.returncode, publish.stderr)
            self.assertEqual(self.small, g.verify_files(*paths))
            self.assertEqual(g.ROOT / "UZBEKISTAN.txt", g.OUTPUT_FILE)
            self.assertEqual(g.ROOT / "address_pattern_log.txt", g.PROVENANCE_QUEUE_FILE)


if __name__ == "__main__":
    unittest.main()
