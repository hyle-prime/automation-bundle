# Historical v5/v6/v7 compatibility regressions. Public v8 is tested separately.
import io
import json
import os
import random
import tempfile
import unittest
from collections import Counter
from contextlib import redirect_stderr, redirect_stdout
from dataclasses import replace
from decimal import Decimal, localcontext
from pathlib import Path
from unittest.mock import patch

import thai_legacy as g
import country_queue_helper


class AuditRoundThreeRegressionTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.context = g._default_generation_context()
        cls.records, cls.seed = g.generate_records(
            cls.context.location_catalog.locations, total=1000, seed=20260907,
            name_corpus=cls.context.name_corpus,
            village_catalog=cls.context.village_catalog,
            location_catalog=cls.context.location_catalog,
        )
        # A complete 10-record batch, rather than relabelling a 1000-row prefix.
        cls.write_records, _ = g.generate_records(
            cls.context.location_catalog.locations, total=10, seed=cls.seed,
            name_corpus=cls.context.name_corpus, village_catalog=cls.context.village_catalog,
            location_catalog=cls.context.location_catalog)

    def save(self, root, records=None, **kwargs):
        g.save_queue(
            self.write_records if records is None else records,
            root / "queue.txt", root / "provenance.jsonl", seed=self.seed,
            catalog_sha256=self.context.location_catalog.source_sha256,
            name_corpus_sha256=self.context.name_corpus.source_sha256,
            **kwargs,
        )

    def test_name_cycles_overlap_capacity_and_bad_count(self):
        for pools, capacity in (((('ก', 'ข'), ('ค', 'ง')), 4),
                                ((('ก', 'ข', 'ค'), ('ก', 'ข', 'ค')), 6)):
            corpus = g.NameCorpus(pools[0], pools[1], (), "a" * 64)
            for total in range(capacity + 1):
                for seed in range(10):
                    schedule = g.build_name_schedule(total, random.Random(seed), corpus,
                                                     surname_min_codepoints=1)
                    self.assertEqual(total, len(set(schedule)))
                    self.assertTrue(all(not extra and first != family for first, extra, family in schedule))
                    for values, pool in (([r[0] for r in schedule], pools[0]),
                                         ([r[2] for r in schedule], pools[1])):
                        for start in range(0, len(values), len(pool)):
                            cycle = values[start:start + len(pool)]
                            self.assertEqual(len(cycle), len(set(cycle)))
            with self.assertRaisesRegex(g.GenerationError, "capacity"):
                g.build_name_schedule(capacity + 1, random.Random(0), corpus, surname_min_codepoints=1)
        for count in (True, False, 0, -1, 1.5, "10", None, []):
            with self.subTest(count=count), self.assertRaises(g.GenerationError):
                g.generate_records(self.context.location_catalog.locations, total=count)

    def test_name_filter_tracks_removed_tokens_without_mutating_corpus(self):
        corpus = self.context.name_corpus
        for bad in (None, [], "ก่่", "ก้้", "กๆ", "่ก"):
            self.assertFalse(g.is_valid_thai_name_token(bad))
        for filename, counts in corpus.filter_counts.items():
            self.assertEqual(counts["raw"], sum(v for k, v in counts.items() if k != "raw"), filename)
        for filename, expected, _ in g.NAME_CORPUS_ASSETS:
            self.assertEqual(expected, g.sha256_file(g.NAME_CORPUS_DIRECTORY / filename))

    def test_all_villages_and_seven_missed_placeholders(self):
        cases = [("130114", 15)] + [("130601", n) for n in (11, 13, 14, 16, 17, 18)]
        for key in cases:
            village = self.context.village_catalog.relations[key]
            self.assertEqual("number_only_label", village.name_kind)
            self.assertIsNone(village.display_name)
        for label in ("บ้านหมู่ที่ 15", "บ้าน หมู่ที่ ๑๕", "หมู่ ที่ 15"):
            self.assertEqual(15, g._number_only_moo_label(label))
        for label in ("บ้านหมู่ไทย", "บ้านหมู่ใหญ่", "บ้านนิคมหมู่4 แปลง1"):
            self.assertIsNone(g._number_only_moo_label(label))
        for village in self.context.village_catalog.relations.values():
            location = self.context.location_catalog.locations_by_subdistrict[village.subdistrict_code]
            metadata = g.AddressMetadata("V1_VERIFIED_MOO_RELATION", "123/4",
                                         village.relation_evidence, village=village)
            text = g.format_address1(metadata)
            reasons = g.candidate_hard_rejection_reasons(
                location, g.AddressCandidate(text, metadata), self.context.village_catalog
            )
            self.assertEqual((), reasons, (village.source_id, reasons))
            if village.name_kind == "number_only_label":
                self.assertEqual(1, text.count("หมู่"))

    def test_override_requires_reviewed_source_scope_and_snapshot(self):
        original = json.loads(g.VILLAGE_LOCAL_OVERRIDE_FILE.read_text(encoding="utf-8"))
        original_manifest = json.loads(g.VILLAGE_LOCAL_OVERRIDE_MANIFEST_FILE.read_text(encoding="utf-8"))
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            asset, manifest = root / "overrides.json", root / "review.json"
            evidence_name = original_manifest["source_snapshot_asset"]
            (root / evidence_name).write_bytes(
                (g.VILLAGE_LOCAL_OVERRIDE_MANIFEST_FILE.parent / evidence_name).read_bytes()
            )
            def load(payload, changed_manifest=None):
                asset.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
                review = dict(original_manifest) if changed_manifest is None else changed_manifest
                review.update(asset=asset.name, asset_sha256=g.sha256_file(asset))
                manifest.write_text(json.dumps(review, ensure_ascii=False), encoding="utf-8")
                return g._load_local_village_overrides(asset, self.context.location_catalog.locations_by_subdistrict, manifest)
            self.assertEqual(11, len(load(original)))
            for change in ("source", "date", "moo", "placeholder", "alias", "missing"):
                altered = json.loads(json.dumps(original))
                if change == "source":
                    altered["source"] = {}
                elif change == "date":
                    altered.pop("retrieved_on")
                elif change == "moo":
                    altered["relations"][0]["moo_number"] = 13
                elif change == "placeholder":
                    altered["relations"][0]["canonical_name"] = "หมู่ที่ 99"
                elif change == "alias":
                    altered["relations"][0]["aliases"] = ["บ้านทดสอบ"]
                else:
                    altered["relations"].pop()
                with self.subTest(change=change), self.assertRaises(g.GenerationError):
                    load(altered)
            load(original)
            asset.write_text("{}", encoding="utf-8")
            with self.assertRaisesRegex(g.GenerationError, "Checksum"):
                g._load_local_village_overrides(asset, self.context.location_catalog.locations_by_subdistrict, manifest)
            (root / evidence_name).write_text("{}", encoding="utf-8")
            with self.assertRaisesRegex(g.GenerationError, "snapshot sai checksum"):
                load(original)

    def test_geography_pin_rejects_changed_postal(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            path = root / g.GEOGRAPHY_FILE.name
            path.write_bytes(g.GEOGRAPHY_FILE.read_bytes())
            catalog = g.load_location_catalog(path)
            self.assertEqual(7436, len(catalog.locations))
            source = json.loads(path.read_text(encoding="utf-8"))
            source[0]["postalCode"] = "99999"
            path.write_text(json.dumps(source, ensure_ascii=False), encoding="utf-8")
            with self.assertRaisesRegex(g.GenerationError, "Checksum"):
                g.load_location_catalog(path)

    def test_unicode_and_nested_metadata_boundary(self):
        lines = self.records[0].to_lines()
        for suffix in (" é", " Ａ", "\u200b", "\u202e", "\u2028", "\x00", "\t"):
            for index in range(1, 6):
                bad = list(lines)
                bad[index] += suffix
                with self.subTest(suffix=ascii(suffix), index=index), self.assertRaises(g.GenerationError):
                    g.validate_rendered_record_lines(bad)
        village_record = next(r for r in self.records if r.address_metadata.village is not None)
        for value in ([], {}, None, True, 1.5, "1"):
            village = replace(village_record.address_metadata.village, moo_number=value)
            metadata = replace(village_record.address_metadata, village=village)
            self.assertIn("invalid_village_relation", g.candidate_hard_rejection_reasons(
                village_record.location, g.AddressCandidate(village_record.address1, metadata),
                self.context.village_catalog,
            ))
        for field in ("province_code", "district_code", "subdistrict_code"):
            location = replace(village_record.location, **{field: []})
            self.assertTrue(g.location_rejection_reasons(location, self.context.location_catalog))
        for value in ([], {}, None):
            bad = replace(village_record, given_name=value)
            with self.assertRaises(g.GenerationError):
                g.validate_records([bad], self.context.name_corpus, self.context.village_catalog,
                                   location_catalog=self.context.location_catalog)

    def test_writer_rejects_mutation_before_touching_files(self):
        original = self.records[0]
        mutations = [
            replace(original, given_name="กก", additional_name="ขข", family_name="คค"),
            replace(original, location=replace(original.location, postal_code="99999")),
            replace(original, address_metadata=replace(original.address_metadata, house_number="9999/999")),
        ]
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for path in (root / "queue.txt", root / "provenance.jsonl"):
                path.write_bytes(b"old content")
            for bad in mutations:
                with self.assertRaises(g.GenerationError):
                    self.save(root, [bad])
                self.assertEqual(b"old content", (root / "queue.txt").read_bytes())
                self.assertEqual(b"old content", (root / "provenance.jsonl").read_bytes())

    def test_semantic_pair_rejects_metadata_mutations(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self.save(root)
            path = root / "provenance.jsonl"
            lines = path.read_text(encoding="utf-8").splitlines()
            first = json.loads(lines[0])
            mutations = [
                ("name", "given_name", "ทดสอบ"),
                ("name", "additional_name", "ทดสอบ"),
                ("name", "combination_is_synthetic", 1),
                ("location", "postal_code", "99999"),
                ("location", "province_code", "00"),
                ("address", "house_number_main", 9999),
                ("address", "floor", True),
                (None, "location_code", "000000"),
                (None, "context_fingerprint", "0" * 64),
                (None, "village_catalog_sha256", "0" * 64),
                (None, "name", None),
            ]
            for parent, key, value in mutations:
                altered = json.loads(json.dumps(first))
                (altered if parent is None else altered[parent])[key] = value
                path.write_text("\n".join([json.dumps(altered, ensure_ascii=False)] + lines[1:]) + "\n",
                                encoding="utf-8")
                with self.subTest(parent=parent, key=key), self.assertRaises(g.GenerationError):
                    g.validate_queue_pair(root / "queue.txt", path)

    def test_provenance_context_and_consumed_suffix(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self.save(root)
            path = root / "provenance.jsonl"
            payloads = path.read_text(encoding="utf-8").splitlines()
            first = json.loads(payloads[0])
            self.assertEqual(self.context.village_catalog.source_sha256, first["village_catalog_sha256"])
            self.assertEqual(self.context.village_catalog.local_override_sha256, first["local_override_sha256"])
            self.assertNotEqual(first["village_snapshot_sha256"], first["village_catalog_sha256"])
            # Consumer removes one 7-line block and one sidecar line at a time.
            queue = root / "queue.txt"
            remainder = queue.read_text(encoding="utf-8").splitlines()[7:]
            queue.write_text("\n".join(remainder) + "\n", encoding="utf-8")
            path.write_text("\n".join(payloads[1:]) + "\n", encoding="utf-8")
            g.validate_queue_pair(queue, path, expected_total=9)
            with patch.object(country_queue_helper, "BASE_DIR", root):
                _, _, rows = country_queue_helper.read_and_validate_provenance(
                    {"file_name": queue.name, "provenance_file_name": path.name}, remainder)
            self.assertEqual(9, len(rows))
            with self.assertRaisesRegex(g.GenerationError, "Source hash"):
                self.save(root, village_catalog_sha256="0" * 64)

    def test_custom_catalog_context_is_required_and_preserved(self):
        snapshot_only = g.load_village_catalog(
            locations=self.context.location_catalog.locations, local_override_path=None)
        context = g.GenerationContext(self.context.location_catalog, self.context.name_corpus, snapshot_only)
        records, seed = g.generate_records(context.location_catalog.locations, total=10, seed=self.seed,
            name_corpus=context.name_corpus, village_catalog=snapshot_only,
            location_catalog=context.location_catalog)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self.save(root, records, context=context, village_catalog_sha256=snapshot_only.source_sha256)
            first = json.loads((root / "provenance.jsonl").read_text(encoding="utf-8").splitlines()[0])
            self.assertIsNone(first["local_override_sha256"])
            g.validate_queue_pair(root / "queue.txt", root / "provenance.jsonl", context=context)
            with self.assertRaises(g.GenerationError):
                g.validate_queue_pair(root / "queue.txt", root / "provenance.jsonl")

    def test_publish_and_rollback_failure_preserves_rescue_backup(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "queue.txt").write_bytes(b"old queue")
            (root / "provenance.jsonl").write_bytes(b"old provenance")
            calls = 0
            real_replace = os.replace
            def fail(source, destination):
                nonlocal calls
                calls += 1
                if calls in (4, 5):
                    raise OSError("injected IO failure")
                return real_replace(source, destination)
            with patch.object(g.os, "replace", side_effect=fail):
                with self.assertRaisesRegex(g.GenerationError, "backup") as raised:
                    self.save(root)
            self.assertEqual(b"old queue", (root / "queue.txt").read_bytes())
            backups = list(root.glob(".*.bak"))
            self.assertEqual(1, len(backups))
            self.assertEqual(b"old provenance", backups[0].read_bytes())
            self.assertIn(str(backups[0]), str(raised.exception))

    def test_failure_at_each_backup_publish_and_post_publish_verification(self):
        for failure in (1, 2, 3, 4):
            with self.subTest(failure=failure), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                (root / "queue.txt").write_bytes(b"old queue")
                (root / "provenance.jsonl").write_bytes(b"old provenance")
                real_replace, calls = os.replace, 0
                def fail(source, destination):
                    nonlocal calls
                    calls += 1
                    if calls == failure:
                        raise OSError("injected")
                    return real_replace(source, destination)
                with patch.object(g.os, "replace", side_effect=fail), self.assertRaises(OSError):
                    self.save(root)
                self.assertEqual(b"old queue", (root / "queue.txt").read_bytes())
                self.assertEqual(b"old provenance", (root / "provenance.jsonl").read_bytes())
                self.assertEqual([], list(root.glob(".*.bak")))
                self.assertEqual([], list(root.glob(".*.tmp")))
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "queue.txt").write_bytes(b"old queue")
            (root / "provenance.jsonl").write_bytes(b"old provenance")
            real_validate = g.validate_queue_pair
            def fail_final(queue, provenance, **kwargs):
                if queue == root / "queue.txt":
                    raise g.GenerationError("post-publish failed")
                return real_validate(queue, provenance, **kwargs)
            with patch.object(g, "validate_queue_pair", side_effect=fail_final), self.assertRaises(g.GenerationError):
                self.save(root)
            self.assertEqual(b"old queue", (root / "queue.txt").read_bytes())
            self.assertEqual(b"old provenance", (root / "provenance.jsonl").read_bytes())

    def test_house_profile_and_statistics_cover_entire_queue(self):
        for invalid in ("6000", "12/100", "12/999", "0", "12/0", [], True):
            with self.assertRaises(g.GenerationError):
                g.parse_house_number(invalid)
        self.assertEqual((5999, 99), g.parse_house_number("5999/99"))
        self.assertEqual((12, None), g.parse_house_number("12"))
        values = list(range(500)) + [0] * 500
        summary = g._window_unique_summary(values, 100)
        self.assertEqual(901, summary["windows"])
        self.assertEqual(1, summary["min"])
        self.assertEqual(100, summary["max"])
        text = io.StringIO()
        with redirect_stdout(text):
            g.print_statistics(self.records, self.seed, self.context.name_corpus, self.context.village_catalog)
        output = dict(line.split("=", 1) for line in text.getvalue().splitlines())
        self.assertEqual(len(self.records), sum(json.loads(output["address_signatures"]).values()))
        self.assertEqual(len(self.records), sum(json.loads(output["house_number_bins"]).values()))
        self.assertEqual(901, json.loads(output["location_windows"])["100"]["windows"])

    def test_rollback_when_only_one_old_file_exists(self):
        for existing in ("queue.txt", "provenance.jsonl"):
            with self.subTest(existing=existing), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                (root / existing).write_bytes(b"old bytes")
                real_replace, calls = os.replace, 0
                def fail(source, destination):
                    nonlocal calls
                    calls += 1
                    if calls == 3:
                        raise OSError("second publish failed")
                    return real_replace(source, destination)
                with patch.object(g.os, "replace", side_effect=fail), self.assertRaises(OSError):
                    self.save(root)
                self.assertEqual(b"old bytes", (root / existing).read_bytes())
                absent = "provenance.jsonl" if existing == "queue.txt" else "queue.txt"
                self.assertFalse((root / absent).exists())
                self.assertFalse(list(root.glob(".*.bak")))

    def test_cleanup_error_does_not_hide_primary_error_or_destroy_backup(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "rescue.bak"
            path.write_bytes(b"rescue bytes")
            original = OSError("primary failure")
            with patch.object(Path, "unlink", side_effect=PermissionError("cleanup failed")):
                g._cleanup_temporary(path, original)
                captured = io.StringIO()
                with redirect_stderr(captured):
                    g._cleanup_temporary(path)
            self.assertEqual(b"rescue bytes", path.read_bytes())
            self.assertEqual("primary failure", str(original))
            self.assertIn(str(path), original.__notes__[0])
            self.assertIn(str(path), captured.getvalue())


class AuditSeptemberThirtyRegressionTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.context = g._default_generation_context()

    def generate(self, total=100, seed=20260930, locations=None, **kwargs):
        ctx = self.context
        return g.generate_records(ctx.location_catalog.locations if locations is None else locations,
            total=total, seed=seed, name_corpus=ctx.name_corpus,
            village_catalog=ctx.village_catalog, location_catalog=ctx.location_catalog, **kwargs)

    def save(self, records, seed, root, context=None):
        ctx = self.context if context is None else context
        pair = (root / "queue.txt", root / "provenance.jsonl")
        g.save_queue(records, *pair, seed=seed, catalog_sha256=ctx.location_catalog.source_sha256,
            name_corpus_sha256=ctx.name_corpus.source_sha256, context=ctx)
        return pair

    def assert_roles(self, schedule, corpus):
        for values, pool in (([r[0] for r in schedule], corpus.first_names),
                             ([r[1] for r in schedule if r[1]], corpus.first_names),
                             ([r[2] for r in schedule], g.long_surname_pool(corpus))):
            counts = Counter(values)
            self.assertEqual(min(len(values), len(pool)), len(counts))
            if values:
                q, remainder = divmod(len(values), len(pool))
                self.assertTrue(all(v in (q, q + bool(remainder)) for v in counts.values()))
            for start in range(0, len(values), len(pool)):
                cycle = values[start:start + len(pool)]
                self.assertEqual(len(cycle), len(set(cycle)))

    def test_full_batch_is_two_tokens_and_retains_address_diversity(self):
        records, _ = self.generate(total=10000)
        self.assertEqual(0, sum(bool(r.additional_name) for r in records))
        self.assertEqual(10000, len({r.name for r in records}))
        self.assertEqual(10000, len({r.address_key for r in records}))
        self.assert_roles([(r.given_name, r.additional_name, r.family_name) for r in records], self.context.name_corpus)
        payload = "".join(g.seven_line_payload(r.to_lines()) + "\n" for r in records)
        self.assertEqual(70000, len(payload.splitlines()))
        self.assertNotIn("\n\n", payload)
        g.validate_village_diversity(records, self.context.village_catalog)
        for percent in (25, 50, 75, 100):
            with self.subTest(percent=percent), self.assertRaises(g.GenerationError):
                self.generate(total=1, three_token_percent=percent)

    def test_exact_decimal_quota_small_odd_and_api_boundaries(self):
        for count, percent, expected in ((1, 0, 0), (1, 50, 0), (1, 100, 1),
                (3, 50, 1), (7, "25.5", 1), (9999, 25, 2499),
                (10, "29.9999999999999999999999999999", 2), (10, Decimal("30"), 3),
                (101, "99.99999", 100)):
            with self.subTest(count=count, percent=percent):
                with localcontext() as decimal_context:
                    decimal_context.prec = 2
                    self.assertEqual((count - expected, expected), g.name_quotas(count, percent))
                if percent == 0:
                    records, _ = self.generate(total=count, three_token_percent=percent)
                    self.assertEqual(0, sum(bool(r.additional_name) for r in records))
        bad_values = (True, False, None, [], {}, object(), complex(50), "", "50%", "bad",
            -1, 101, float("nan"), float("inf"), float("-inf"), "NaN", "Infinity", Decimal("sNaN"))
        for bad in bad_values:
            with self.subTest(percent=repr(bad)), self.assertRaises(g.GenerationError):
                self.generate(total=1, three_token_percent=bad)
        for seed in (True, -1, 1.5, "1", []):
            with self.subTest(seed=seed), self.assertRaises(g.GenerationError):
                self.generate(total=1, seed=seed)
        parser = g.build_argument_parser()
        for percent in ("NaN", "Infinity", "-0.01", "100.01", "bad"):
            error = io.StringIO()
            with redirect_stderr(error), self.assertRaises(SystemExit):
                parser.parse_args(["--three-token-percent", percent])
            self.assertIn("three-token-percent", error.getvalue())
            self.assertTrue(error.getvalue())
        with redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            parser.parse_args(["--location-policy", "unknown"])
        with self.assertRaises(g.GenerationError):
            self.generate(location_policy=True)

    def test_tiny_capacity_and_bounded_repair_without_relaxation(self):
        corpus = g.NameCorpus(("ก", "ข"), ("ค", "ง"), (), "a" * 64)
        for seed in (0, 1, 7):
            schedule = g.build_name_schedule(4, random.Random(seed), corpus, surname_min_codepoints=1)
            self.assertEqual(4, len(set(schedule)))
            self.assertTrue(all(not row[1] for row in schedule))
        with patch.object(g, "build_cycle_schedule", side_effect=lambda pool, n, rng: [pool[0]] * n) as cycles:
            with self.assertRaisesRegex(g.GenerationError, "repair"):
                g.build_name_schedule(4, random.Random(0), corpus, surname_min_codepoints=1)
            self.assertEqual(64 * 2, cycles.call_count)

    def test_cluster_probes_compound_vowels_and_quarantine_integrity(self):
        for bad in ("ก่้", "ก้่", "ก้๊", "กเ่", "เเก", "กัิ", "กิี", "กุู", "กาี", "กิ่ี",
                    "ก์ุ", "กเ", "ก้์", "หาเเก้ว"):
            self.assertFalse(g.is_valid_thai_name_token(bad), bad)
        for good in ("เอก", "เกียรติ", "เกื้อ", "เปี่ยม", "ก้อง", "น้ำ", "ฤ", "ฤทธิ์", "ฤๅษี",
                     "กาญจน์", "ศักดิ์", "สุ์", "สิทฺธิ"):
            self.assertTrue(g.is_valid_thai_name_token(good), good)
        corpus = self.context.name_corpus
        self.assertNotIn("หาเเก้ว", corpus.surnames)
        self.assertEqual(1, corpus.filter_counts["family_names_th.txt"]["quarantined"])
        self.assertEqual(g.NAME_CURATION_SHA256, corpus.curation_sha256)
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / g.NAME_CURATION_FILE.name
            path.write_bytes(g.NAME_CURATION_FILE.read_bytes())
            quarantine, _ = g._load_name_curation(Path(directory), g.ensure_name_corpus())
            self.assertEqual(frozenset({"หาเเก้ว"}), quarantine["family_names_th.txt"])
            path.write_text("{}", encoding="utf-8")
            with self.assertRaisesRegex(g.GenerationError, "Checksum"):
                g._load_name_curation(Path(directory), g.ensure_name_corpus())
        for filename, expected, _ in g.NAME_CORPUS_ASSETS:
            self.assertEqual(expected, g.sha256_file(g.NAME_CORPUS_DIRECTORY / filename))

    def test_coverage_first_prefixes_complete_cycles_and_quota_tradeoff(self):
        catalog = self.context.location_catalog
        pool = catalog.locations
        province_count = len(catalog.reference.provinces)
        district_count = len(catalog.reference.districts)
        for n in (1, 17, province_count, district_count, len(pool)-1, len(pool), len(pool)+1, len(pool)*2+7):
            schedule = g.build_location_schedule(pool, n, random.Random(42))
            self.assertEqual(schedule, g.build_location_schedule(pool, n, random.Random(42)))
            self.assertEqual(min(n, province_count), len({l.province_code for l in schedule[:province_count]}))
            self.assertEqual(min(n, district_count), len({l.district_code for l in schedule[:district_count]}))
            for start in range(0, n, len(pool)):
                cycle = schedule[start:start + len(pool)]
                self.assertEqual(len(cycle), len({l.subdistrict_code for l in cycle}))
            if n >= len(pool):
                self.assertEqual(set(catalog.locations_by_subdistrict), {l.subdistrict_code for l in schedule})
        records, _ = self.generate(total=10000, location_policy="mueang_quota")
        context = replace(self.context, config=g.GenerationConfig(location_policy="mueang_quota"))
        stats = g.location_diversity_statistics(records, context)
        self.assertEqual(5000, stats["mueang_records"])
        self.assertGreater(stats["subdistrict_code"]["missing_codes"], 0)
        self.assertEqual("mueang_quota", stats["policy"])

    def test_village_cycles_commit_retry_and_finite_address_failure(self):
        location = next(l for l in self.context.location_catalog.locations
            if len(self.context.village_catalog.for_location(l)) == 2)
        catalog = self.context.village_catalog
        schedule = g.VillageCycleSchedule(catalog, 92)
        repeated = g.VillageCycleSchedule(catalog, 92)
        values = []
        for _ in range(7):
            village = schedule.peek(location)
            self.assertEqual(village, schedule.peek(location))
            self.assertEqual(village, repeated.peek(location))
            values.append(village.moo_number)
            schedule.commit(location, village)
            repeated.commit(location, village)
        self.assertEqual(2, len(set(values)))
        self.assertEqual([2, 2, 2, 1], [len(set(values[i:i+2])) for i in range(0, 7, 2)])
        attempts = []
        real_candidate = g.generate_address_candidate
        def track(*args, **kwargs):
            candidate = real_candidate(*args, **kwargs)
            attempts.append(candidate.metadata.village.moo_number)
            return candidate
        with patch.object(g, "generate_house_number", side_effect=["1", "1", "1", "2", "3", "4"]), \
                patch.object(g, "generate_address_candidate", side_effect=track):
            records, _ = self.generate(total=5, locations=(location,))
        self.assertEqual(6, len(attempts))
        self.assertEqual(attempts[2], attempts[3])
        self.assertEqual([attempts[i] for i in (0, 1, 3, 4, 5)],
                         [r.address_metadata.village.moo_number for r in records])
        g.validate_village_diversity(records, catalog)
        self.assertEqual(0, g.village_diversity_statistics(records, catalog)["avoidable_unique_loss"])
        with patch.object(g, "generate_house_number", return_value="1") as houses:
            with self.assertRaisesRegex(g.GenerationError, "Address1 duy nhất"):
                self.generate(total=3, locations=(location,))
            self.assertEqual(2 + g.MAX_ADDRESS_ATTEMPTS, houses.call_count)

    def test_source_moo_detail_required_and_missing_source_is_unknown(self):
        catalog = self.context.village_catalog
        location = self.context.location_catalog.locations_by_subdistrict["860710"]
        for seed in range(20):
            self.assertEqual("V1_VERIFIED_MOO_RELATION", g.choose_address_pattern(location, catalog, random.Random(seed)))
        metadata = g.AddressMetadata("H1_SYNTHETIC_HOUSE", "1", g.HOUSE_EVIDENCE)
        candidate = g.AddressCandidate(g.format_address1(metadata), metadata)
        self.assertIn("available_moo_detail_required", g.candidate_hard_rejection_reasons(location, candidate, catalog))
        self.assertEqual((), g.candidate_hard_rejection_reasons(location, candidate, catalog,
                         generator_version=g.LEGACY_GENERATOR_VERSION))
        records, seed = self.generate(total=1000)
        self.assertTrue(all(r.pattern == "V1_VERIFIED_MOO_RELATION" for r in records if catalog.for_location(r.location)))
        with tempfile.TemporaryDirectory() as directory:
            pair = self.save(records, seed, Path(directory))
            for line in pair[1].read_text(encoding="utf-8").splitlines():
                p = json.loads(line)
                self.assertIs(p["address"]["delivery_verified"], False)
                self.assertIs(p["location"]["postal_delivery_verified"], False)
                self.assertIs(p["name"]["language_reviewed"], False)
                self.assertIs(p["name"]["legal_name_verified"], False)
                if p["address"]["village_source_id"] is None:
                    self.assertEqual("reduced_detail_source_unknown", p["address"]["detail_level"])
                    self.assertEqual("no_relation_in_loaded_source_geography_unknown", p["address"]["detail_source_status"])
                else:
                    self.assertEqual("source_moo_detail_delivery_unknown", p["address"]["detail_level"])

    def test_config_context_roundtrip_suffix_and_metadata_mutations(self):
        config = g.GenerationConfig(surname_min_codepoints=16)
        context = replace(self.context, config=config)
        records, seed = self.generate(total=101, surname_min_codepoints=config.surname_min_codepoints)
        self.assertNotEqual(context.fingerprint, self.context.fingerprint)
        self.assertNotEqual(context.fingerprint, replace(context, config=g.GenerationConfig(surname_min_codepoints=18)).fingerprint)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            pair = self.save(records, seed, root, context)
            g.validate_queue_pair(*pair, context=context)
            g.validate_queue_pair(*pair)  # Read the stored configuration, never infer it from the suffix.
            with self.assertRaises(g.GenerationError):
                g.validate_queue_pair(*pair, context=self.context)
            provenance = pair[1].read_text(encoding="utf-8").splitlines()
            queue = pair[0].read_text(encoding="utf-8").splitlines()
            p = json.loads(provenance[0])
            self.assertEqual("0", p["batch"]["requested_three_token_percent"])
            self.assertEqual(101, p["batch"]["original_batch_count"])
            self.assertEqual(0, p["batch"]["initial_three_token_count"])
            self.assertEqual(config.to_dict()["name_quota_rule"], p["batch"]["name_quota_rule"])
            other_count, _ = self.generate(total=100, surname_min_codepoints=config.surname_min_codepoints)
            self.assertNotEqual(records[0].batch.fingerprint, other_count[0].batch.fingerprint)
            for parent, field, value in (("batch", "requested_three_token_percent", "50"),
                    ("batch", "original_batch_count", 64), ("batch", "original_batch_count", True),
                    ("batch", "name_quota_rule", "round"), ("batch", "location_policy", "mueang_quota"),
                    ("batch", "initial_three_token_count", 26), ("name", "language_reviewed", True),
                    ("name", "syntax_valid", False), ("address", "detail_level", "delivery_verified"),
                    ("location", "postal_delivery_verified", True)):
                mutated = json.loads(provenance[0])
                mutated[parent][field] = value
                pair[1].write_text("\n".join([json.dumps(mutated, ensure_ascii=False)] + provenance[1:])+"\n", encoding="utf-8")
                with self.subTest(field=field), self.assertRaises(g.GenerationError):
                    g.validate_queue_pair(*pair, context=context)
            pair[0].write_text("\n".join(queue[:7] + queue[14:])+"\n", encoding="utf-8")
            pair[1].write_text("\n".join(provenance[:1] + provenance[2:])+"\n", encoding="utf-8")
            with self.assertRaisesRegex(g.GenerationError, "suffix"):
                g.validate_queue_pair(*pair, context=context)
            pair[0].write_text("\n".join(queue[37*7:])+"\n", encoding="utf-8")
            pair[1].write_text("\n".join(provenance[37:])+"\n", encoding="utf-8")
            g.validate_queue_pair(*pair, expected_total=64, context=context)
            g.validate_queue_pair(*pair, expected_total=64)
            self.assertEqual(101, json.loads(provenance[37])["batch"]["original_batch_count"])
            with self.assertRaisesRegex(g.GenerationError, "Batch metadata"):
                self.save(records[37:], seed, root, context)

    def test_writer_context_ratio_seed_source_and_quarantine_path_protection(self):
        context = replace(self.context, config=g.GenerationConfig(surname_min_codepoints=18))
        records, seed = self.generate(total=100, surname_min_codepoints=18)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for path in (root / "queue.txt", root / "provenance.jsonl"):
                path.write_bytes(b"sentinel")
            for wrong in (self.context, replace(context, config=g.GenerationConfig(surname_min_codepoints=16)),
                    replace(context, name_corpus=replace(context.name_corpus, source_sha256="0"*64))):
                with self.assertRaises(g.GenerationError):
                    self.save(records, seed, root, wrong)
                self.assertEqual(b"sentinel", (root / "queue.txt").read_bytes())
            with self.assertRaises(g.GenerationError):
                self.save(records, seed+1, root, context)
            with self.assertRaisesRegex(g.GenerationError, "source/catalog"):
                g.save_queue(records, g.NAME_CURATION_FILE, root / "provenance.jsonl", seed=seed,
                    catalog_sha256=context.location_catalog.source_sha256,
                    name_corpus_sha256=context.name_corpus.source_sha256, context=context)
            self.assertEqual(g.NAME_CURATION_SHA256, g.sha256_file(g.NAME_CURATION_FILE))

    def test_v5_fixture_and_suffix_use_frozen_profile_without_weakening_v6(self):
        source = Path(__file__).parent / "fixtures" / "thai_v5"
        self.assertFalse(g.is_valid_thai_name_token("หาเเก้ว"))
        self.assertIn("หาเเก้ว", g._default_v5_generation_context().name_corpus.surnames)
        g.validate_queue_pair(source / "queue.txt", source / "provenance.jsonl", expected_total=3)
        with self.assertRaisesRegex(g.GenerationError, "profile"):
            g.validate_queue_pair(source / "queue.txt", source / "provenance.jsonl", context=self.context)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            queue = (source / "queue.txt").read_text(encoding="utf-8").splitlines()
            provenance = (source / "provenance.jsonl").read_text(encoding="utf-8").splitlines()
            (root / "queue.txt").write_text("\n".join(queue[7:])+"\n", encoding="utf-8")
            (root / "provenance.jsonl").write_text("\n".join(provenance[1:])+"\n", encoding="utf-8")
            g.validate_queue_pair(root / "queue.txt", root / "provenance.jsonl", expected_total=2)
            mutated = json.loads(provenance[1])
            mutated["name"]["profile"] = g.NAME_PROFILE
            (root / "provenance.jsonl").write_text("\n".join([json.dumps(mutated)] + provenance[2:])+"\n", encoding="utf-8")
            with self.assertRaises(g.GenerationError):
                g.validate_queue_pair(root / "queue.txt", root / "provenance.jsonl")

    def test_new_cli_options_check_only_and_additional_window_denominator(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            pair = (root / "queue.txt", root / "provenance.jsonl")
            output = io.StringIO()
            with redirect_stdout(output):
                status = g.main(["--count", "101", "--seed", "5", "--three-token-percent", "0",
                    "--location-policy", "coverage_first", "--check-only", "--output", str(pair[0]),
                    "--provenance-output", str(pair[1])])
            self.assertEqual(0, status)
            self.assertFalse(pair[0].exists())
            self.assertFalse(pair[1].exists())
            values = dict(line.split("=", 1) for line in output.getvalue().splitlines())
            role = json.loads(values["name_diversity"])["additional_name"]
            self.assertEqual(0, role["uses"])
            self.assertEqual("nonempty_role_uses", role["window_denominator"])
            self.assertEqual(0, role["windows"]["100"]["width"])
            self.assertEqual(101, json.loads(values["original_batch"])["original_batch_count"])
            self.assertEqual("coverage_first", json.loads(values["location_diversity"])["policy"])


if __name__ == "__main__":
    unittest.main()
