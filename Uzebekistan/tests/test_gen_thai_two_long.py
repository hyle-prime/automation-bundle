# Historical v5/v6/v7 compatibility regressions. Public v8 is tested separately.
"""Independent regressions for the v7 two-token, intact long-source surname profile."""
import io
import json
import random
import tempfile
import unicodedata
import unittest
from collections import Counter
from contextlib import redirect_stderr, redirect_stdout
from dataclasses import replace
from decimal import Decimal
from pathlib import Path
from unittest.mock import patch

import thai_legacy as g
import country_queue_helper


class TwoTokenLongSurnameTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.context = g._default_generation_context()
        cls.corpus = cls.context.name_corpus

    def generate(self, total=30, minimum=14):
        return g.generate_records(self.context.location_catalog.locations, total=total,
            seed=20261009, name_corpus=self.corpus, village_catalog=self.context.village_catalog,
            location_catalog=self.context.location_catalog, surname_min_codepoints=minimum)

    def test_eligible_pool_is_exact_intact_source_subset(self):
        source = (g.NAME_CORPUS_DIRECTORY / "family_names_th.txt").read_text(encoding="utf-8").splitlines()
        expected = tuple(token for token in self.corpus.surnames
            if len(unicodedata.normalize("NFC", token)) >= 14 and g.count_thai_consonants(token) <= 10)
        pool = g.long_surname_pool(self.corpus)
        self.assertEqual(expected, pool)
        self.assertTrue(pool)
        self.assertEqual(len(pool), len(set(pool)))
        for token in pool:
            self.assertIn(token, source)
            self.assertEqual(token, unicodedata.normalize("NFC", token))
            self.assertEqual([token], token.split())
            self.assertTrue(g.is_valid_thai_name_token(token))
            self.assertGreaterEqual(len(token), 14)
            self.assertLessEqual(g.count_thai_consonants(token), 10)
        self.assertNotIn("หาเเก้ว", pool)
        self.assertTrue(set(pool).isdisjoint(self.corpus.exact_two_token_surnames))

    def test_boundaries_include_14_codepoints_and_ten_consonants_only(self):
        length14 = "กา" * 7
        consonants10 = "ขา" + "กา" * 9
        consonants11 = "กา" * 11
        short = "ขา" + "กา" * 5
        corpus = g.NameCorpus(("เอก",), (short, length14, consonants10, consonants11), (), "a" * 64)
        self.assertEqual((length14, consonants10), g.long_surname_pool(corpus))
        for invalid in ("หาเเก้ว", "ณ นคร", "เอก\u200b", length14 + " "):
            bad = replace(corpus, surnames=(length14, invalid))
            with self.subTest(token=invalid), self.assertRaises(g.GenerationError):
                g.long_surname_pool(bad)

    def test_thresholds_16_18_and_empty20_without_fallback(self):
        for minimum in (14, 16, 18):
            pool = g.long_surname_pool(self.corpus, minimum)
            records, _ = self.generate(minimum=minimum)
            self.assertTrue(all(r.family_name in pool and len(r.family_name) >= minimum for r in records))
            self.assertTrue(all(not r.additional_name and len(r.name.split()) == 2 for r in records))
            g.validate_records(records, self.corpus, self.context.village_catalog,
                location_catalog=self.context.location_catalog, surname_min_codepoints=minimum)
            context = replace(self.context, config=g.GenerationConfig(surname_min_codepoints=minimum))
            self.assertEqual(minimum, context.config.to_dict()["surname_min_codepoints"])
            self.assertEqual("NFC_Unicode_codepoints", context.config.to_dict()["surname_length_metric"])
        with self.assertRaises(g.GenerationError):
            g.long_surname_pool(self.corpus, 20)
        with self.assertRaises(g.GenerationError):
            self.generate(minimum=20)
        for bad in (True, False, 0, -1, 14.0, "14", None, [], {}):
            with self.subTest(minimum=bad), self.assertRaises(g.GenerationError):
                g.long_surname_pool(self.corpus, bad)
            with self.subTest(config=bad), self.assertRaises(g.GenerationError):
                g.GenerationConfig(surname_min_codepoints=bad)

    def test_config_versions_and_historical_serialization(self):
        self.assertEqual("thai-synthetic-v7", g.GENERATOR_VERSION)
        self.assertEqual(Decimal(0), g.DEFAULT_THREE_TOKEN_PERCENT)
        for value in (1, 25, 50, 100, "0.1"):
            with self.subTest(percent=value), self.assertRaises(g.GenerationError):
                g.GenerationConfig(value)
            with self.assertRaises(g.GenerationError):
                g.build_name_schedule(1, random.Random(1), self.corpus, value)
        old = g._default_v6_generation_context()
        self.assertEqual(g.V6_GENERATOR_VERSION, old.generator_version)
        self.assertEqual(Decimal(50), old.config.three_token_percent)
        self.assertEqual("compact", old.config.address_profile)
        self.assertNotIn("surname_min_codepoints", old.config.to_dict())
        self.assertNotIn("surname_filter_profile", old.config.to_dict())
        self.assertNotIn("address_profile", old.config.to_dict())
        with self.assertRaises(g.GenerationError):
            replace(self.context, config=old.config)
        with self.assertRaises(g.GenerationError):
            replace(old, config=g.GenerationConfig())

    def test_tiny_pools_capacity_overlap_and_complete_remainder_cycles(self):
        long = g.long_surname_pool(self.corpus)[:3]
        for given, family, capacity in ((("เอก",), long[:1], 1),
                                         (("เอก", "ก้อง"), long[:1], 2),
                                         (("เอก", "ก้อง"), long[:2], 4),
                                         (long, long, 6)):
            corpus = g.NameCorpus(given, family, (), "a" * 64)
            for count in range(capacity + 1):
                for seed in (0, 1, 9):
                    schedule = g.build_name_schedule(count, random.Random(seed), corpus)
                    self.assertEqual(count, len(set(schedule)))
                    self.assertTrue(all(extra == "" and first != surname for first, extra, surname in schedule))
                    for values, pool in (([r[0] for r in schedule], given), ([r[2] for r in schedule], family)):
                        q, remainder = divmod(count, len(pool))
                        self.assertEqual(min(count, len(pool)), len(set(values)))
                        self.assertTrue(all(v in (q, q + bool(remainder)) for v in Counter(values).values()))
                        for start in range(0, count, len(pool)):
                            cycle = values[start:start + len(pool)]
                            self.assertEqual(len(cycle), len(set(cycle)))
                    g.validate_name_diversity(schedule, corpus)
            with self.assertRaisesRegex(g.GenerationError, "capacity"):
                g.build_name_schedule(capacity + 1, random.Random(0), corpus)

    def test_two_roles_balanced_beyond_first_full_long_pool_and_stats_denominator(self):
        pool = g.long_surname_pool(self.corpus)
        records, _ = self.generate(total=len(pool) * 2 + 7)
        stats = g.name_diversity_statistics(records, self.corpus)
        self.assertEqual(len(pool), stats["family_name"]["pool_size"])
        self.assertEqual(0, stats["additional_name"]["uses"])
        self.assertEqual(len(records), len({(r.given_name, r.family_name) for r in records}))
        for start in range(0, len(records), len(pool)):
            cycle = records[start:start + len(pool)]
            self.assertEqual(len(cycle), len({r.family_name for r in cycle}))
        self.assertEqual(len(records), stats["unique_full_names"])
        self.assertEqual(len(records), stats["unique_pairs_1_2"])
        self.assertEqual(dict(sorted(Counter(len(r.family_name) for r in records).items())), stats["surname_codepoint_distribution"])

    def test_statistics_infers_batch_threshold_and_rejects_wrong_or_mixed_config(self):
        batches = {}
        for minimum in (14, 16, 18):
            records, _ = self.generate(total=9, minimum=minimum)
            batches[minimum] = records
            inferred = g.name_diversity_statistics(records, self.corpus)
            explicit = g.name_diversity_statistics(records, self.corpus, surname_min_codepoints=minimum)
            self.assertEqual(explicit, inferred)
            self.assertEqual(minimum, inferred["surname_min_codepoints"])
            self.assertEqual(len(g.long_surname_pool(self.corpus, minimum)), inferred["family_name"]["pool_size"])
            self.assertEqual(0, inferred["additional_name"]["pool_size"])
            self.assertEqual(9, inferred["unique_full_names"])
            for wrong in (14, 16, 18):
                if wrong != minimum:
                    with self.subTest(batch_minimum=minimum, explicit_minimum=wrong), self.assertRaises(g.GenerationError):
                        g.name_diversity_statistics(records, self.corpus, surname_min_codepoints=wrong)
        for minimum in (16, 18):
            with self.subTest(mixed_minimum=minimum), self.assertRaises(g.GenerationError):
                g.name_diversity_statistics([batches[14][0], batches[minimum][0]], self.corpus)

    def test_statistics_for_frozen_v6_preserves_full_source_and_additional_role_pools(self):
        for profile in ("compact", "detailed"):
            source = Path(__file__).parent / "fixtures" / f"thai_v6_{profile}_frozen"
            rows = [json.loads(row) for row in (source / "provenance.jsonl").read_text(encoding="utf-8").splitlines()]
            lines = (source / "queue.txt").read_text(encoding="utf-8").splitlines()
            context = replace(g._default_v6_generation_context(),
                config=g.GenerationConfig(50, address_profile=profile, generator_version=g.V6_GENERATOR_VERSION))
            records = [g._record_from_provenance(row, lines[index*7:(index+1)*7], context)
                       for index, row in enumerate(rows)]
            stats = g.name_diversity_statistics(records, context.name_corpus)
            self.assertIsNone(stats["surname_min_codepoints"])
            self.assertEqual(9805, stats["family_name"]["pool_size"])
            self.assertEqual(len(context.name_corpus.first_names), stats["additional_name"]["pool_size"])
            self.assertEqual(12, stats["additional_name"]["uses"])
            self.assertEqual(24, stats["unique_full_names"])
            self.assertEqual(12, stats["unique_pairs_1_2"])

    def test_record_tampering_short_surname_added_role_and_evidence(self):
        records, _ = self.generate(total=1)
        original = records[0]
        short = next(s for s in self.corpus.surnames if len(s) < 14 and s != original.given_name)
        for bad in (replace(original, family_name=short),
                    replace(original, additional_name="เอก"),
                    replace(original, validation=replace(original.validation, name_source="invented"))):
            with self.subTest(record=bad.name), self.assertRaises(g.GenerationError):
                g.validate_records([bad], self.corpus, self.context.village_catalog,
                                   location_catalog=self.context.location_catalog)

    def test_threshold_metadata_and_fingerprint_tampering(self):
        records, seed = self.generate()
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            pair = root / "queue.txt", root / "provenance.jsonl"
            g.save_queue(records, *pair, seed=seed, catalog_sha256=self.context.location_catalog.source_sha256,
                         name_corpus_sha256=self.corpus.source_sha256, context=self.context)
            rows = pair[1].read_text(encoding="utf-8").splitlines()
            first = json.loads(rows[0])
            self.assertEqual({"given_name": 30, "family_name": 30, "additional_name": 0}, first["batch"]["name_role_uses"])
            self.assertEqual(14, first["batch"]["surname_min_codepoints"])
            self.assertEqual(14, first["name"]["surname_min_codepoints"])
            for parent, field, value in (("batch", "surname_min_codepoints", 16),
                    ("name", "surname_min_codepoints", 16), ("name", "family_name", "เอก"),
                    (None, "context_fingerprint", "0" * 64),
                    ("batch", "surname_length_metric", "graphemes"),
                    ("batch", "surname_max_consonants", 11),
                    ("batch", "name_role_uses", {"given_name": 30, "family_name": 30, "additional_name": 1})):
                changed = json.loads(rows[0])
                (changed if parent is None else changed[parent])[field] = value
                pair[1].write_text("\n".join([json.dumps(changed, ensure_ascii=False)] + rows[1:]) + "\n", encoding="utf-8")
                with self.subTest(field=field), self.assertRaises(g.GenerationError):
                    g.validate_queue_pair(*pair)

    def test_threshold_source_pool_and_order_bind_context_fingerprints(self):
        excluded = g.long_surname_pool(self.corpus)[0]
        contexts = [self.context,
            replace(self.context, config=g.GenerationConfig(surname_min_codepoints=16)),
            replace(self.context, config=g.GenerationConfig(surname_min_codepoints=18)),
            replace(self.context, name_corpus=replace(self.corpus, source_sha256="0" * 64)),
            replace(self.context, name_corpus=replace(self.corpus, surnames=self.corpus.surnames[::-1])),
            replace(self.context, name_corpus=replace(self.corpus, surnames=tuple(s for s in self.corpus.surnames if s != excluded))),
            replace(self.context, name_corpus=replace(self.corpus, first_names=self.corpus.first_names[::-1]))]
        self.assertEqual(len(contexts), len({c.fingerprint for c in contexts}))

    def test_cli_defaults_zero_and_nonzero_rejection_do_not_write_outputs(self):
        parser = g.build_argument_parser()
        args = parser.parse_args([])
        self.assertEqual(Decimal(0), args.three_token_percent)
        self.assertEqual(14, args.surname_min_codepoints)
        for bad in ("0", "-1", "14.5", "true", "bad"):
            with self.subTest(minimum=bad), redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                parser.parse_args(["--surname-min-codepoints", bad])
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            pair = root / "queue.txt", root / "provenance.jsonl"
            for path in pair:
                path.write_bytes(b"sentinel")
            common = ["--count", "7", "--seed", "9", "--check-only", "--output", str(pair[0]),
                      "--provenance-output", str(pair[1])]
            for extra in ([], ["--three-token-percent", "0"], ["--surname-min-codepoints", "18"]):
                with redirect_stdout(io.StringIO()):
                    self.assertEqual(0, g.main(common + extra))
                self.assertEqual([b"sentinel"] * 2, [p.read_bytes() for p in pair])
            for extra in (["--three-token-percent", "50"], ["--surname-min-codepoints", "20"]):
                with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
                    try:
                        result = g.main(common + extra)
                    except SystemExit as error:
                        result = error.code
                self.assertNotEqual(0, result)
                self.assertEqual([b"sentinel"] * 2, [p.read_bytes() for p in pair])

    def test_historical_frozen_pairs_full_and_consumed_suffix_and_writer_refusal(self):
        for profile in ("compact", "detailed"):
            source = Path(__file__).parent / "fixtures" / f"thai_v6_{profile}_frozen"
            pair = source / "queue.txt", source / "provenance.jsonl"
            before = [p.read_bytes() for p in pair]
            g.validate_queue_pair(*pair, expected_total=24)
            rows = [json.loads(row) for row in pair[1].read_text(encoding="utf-8").splitlines()]
            self.assertEqual(Counter({2: 12, 3: 12}), Counter(row["name"]["full_name_token_count"] for row in rows))
            self.assertEqual(before, [p.read_bytes() for p in pair])
            with tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                suffix = root / "queue.txt", root / "provenance.jsonl"
                suffix[0].write_text("\n".join(pair[0].read_text(encoding="utf-8").splitlines()[7*5:]) + "\n", encoding="utf-8")
                suffix[1].write_text("\n".join(pair[1].read_text(encoding="utf-8").splitlines()[5:]) + "\n", encoding="utf-8")
                g.validate_queue_pair(*suffix, expected_total=19)
                with patch.object(country_queue_helper, "BASE_DIR", root):
                    _, _, validated = country_queue_helper.read_and_validate_provenance(
                        {"file_name": suffix[0].name, "provenance_file_name": suffix[1].name},
                        suffix[0].read_text(encoding="utf-8").splitlines())
                self.assertEqual(19, len(validated))
                records, seed = self.generate()
                old = g._default_v6_generation_context()
                for path in suffix:
                    path.write_bytes(b"sentinel")
                with self.assertRaises(g.GenerationError):
                    g.save_queue(records, *suffix, seed=seed,
                        catalog_sha256=old.location_catalog.source_sha256,
                        name_corpus_sha256=old.name_corpus.source_sha256, context=old)
                self.assertEqual([b"sentinel"] * 2, [p.read_bytes() for p in suffix])

    def test_v5_and_v6_writer_profiles_are_refused_before_staging(self):
        records, seed = self.generate(total=1)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            pair = root / "queue.txt", root / "provenance.jsonl"
            for path in pair:
                path.write_bytes(b"sentinel")
            for old in (g._default_v5_generation_context(), g._default_v6_generation_context()):
                with self.subTest(version=old.generator_version), patch.object(g, "_stage_text") as stage:
                    with self.assertRaisesRegex(g.GenerationError, "Writer.*v7"):
                        g.save_queue(records, *pair, seed=seed,
                            catalog_sha256=old.location_catalog.source_sha256,
                            name_corpus_sha256=old.name_corpus.source_sha256, context=old)
                    stage.assert_not_called()
                with self.assertRaisesRegex(g.GenerationError, "Writer.*v7"):
                    g.build_provenance_lines(records, seed=seed,
                        catalog_sha256=old.location_catalog.source_sha256,
                        name_corpus_sha256=old.name_corpus.source_sha256, context=old)
                self.assertEqual([b"sentinel"] * 2, [p.read_bytes() for p in pair])


if __name__ == "__main__":
    unittest.main()
