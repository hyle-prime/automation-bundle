"""V10 uses one source given name and one intact single/multiword surname.

Three words do not mean an invented middle name: the last two words belong
to one source surname. These tests make no native-language approval claim.
"""
from collections import Counter
from contextlib import redirect_stderr, redirect_stdout
from dataclasses import asdict, replace
from decimal import Decimal
import hashlib
import io
import json
from pathlib import Path
import sys
import tempfile
import unicodedata
import unittest

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import thai_generator_v10 as g  # Frozen V10 contracts; public V11 has its own suite.
import thai_generator_v10 as core
import thai_generator_v9 as v9
import thai_language_review_v10 as review


EXCLUDED = {"มิ่งขวันางสาว", "ณัฐชานางสาว", "ธรรมนูนางสาว", "มนูนางสาว", "ศรันางสาว"}
MULTI_SURNAMES = {
    "ณ กาฬสินธุ์", "ณ โกศิลป์", "ณ เชียงใหม่", "ณ นคร", "ณ น่าน",
    "ณ ราชสีมา", "ณ ลำพูน", "ณ สงขลา", "ณ อุบล",
}


class ThaiV10NameTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.ctx = g._default_generation_context()
        cls.corpus = cls.ctx.name_corpus
        cls.records, cls.seed = g.generate_records(
            total=10000, seed=42, location_catalog=cls.ctx.location_catalog,
            name_corpus=cls.corpus, village_catalog=cls.ctx.village_catalog)
        cls.small, _ = g.generate_records(
            total=7, seed=42, location_catalog=cls.ctx.location_catalog,
            name_corpus=cls.corpus, village_catalog=cls.ctx.village_catalog)

    def generate(self, total=17, **kwargs):
        return g.generate_records(total=total, seed=42,
                                  location_catalog=self.ctx.location_catalog,
                                  name_corpus=kwargs.pop("name_corpus", self.corpus),
                                  village_catalog=self.ctx.village_catalog, **kwargs)[0]

    def assert_authentic_names(self, records):
        given, single = set(self.corpus.first_names), set(self.corpus.surnames)
        multi = set(self.corpus.exact_two_token_surnames)
        for r in records:
            with self.subTest(name=r.name):
                self.assertIn(r.given_name, given)
                self.assertEqual("", r.additional_name)
                self.assertEqual(r.given_name + " " + r.family_name, r.name)
                self.assertEqual(r.name, " ".join(r.name.split(" ")))
                self.assertNotIn("", r.name.split(" "))
                words = r.name.split(" ")
                if len(words) == 2:
                    self.assertIn(r.family_name, single)
                else:
                    self.assertEqual(3, len(words))
                    self.assertIn(r.family_name, multi)
                    self.assertEqual("ณ", words[1])
                    self.assertEqual(r.family_name, " ".join(words[1:]))

    def test_public_defaults_and_seven_line_payload(self):
        self.assertEqual("thai-synthetic-v10", g.GENERATOR_VERSION)
        self.assertEqual(Decimal("50"), g.DEFAULT_THREE_TOKEN_PERCENT)
        self.assertEqual(Decimal("50"), g.GenerationConfig().three_token_percent)
        args = g.build_argument_parser().parse_args([])
        self.assertEqual(Decimal("50"), Decimal(str(args.three_token_percent)))
        self.assertEqual("natural", args.address_profile)
        self.assertEqual(1, args.surname_min_codepoints)
        self.assertEqual(10000, args.count)
        self.assertEqual("UZBEKISTAN.txt", args.output.name)
        self.assertEqual("address_pattern_log.txt", args.provenance_output.name)
        self.assert_authentic_names(self.records)
        for r in self.records:
            lines = r.to_lines()
            self.assertEqual(7, len(lines))
            self.assertTrue(all(isinstance(x, str) and x.strip() for x in lines))
            self.assertEqual("Thailand", lines[0])
            self.assertEqual(r.name, lines[1])
            self.assertEqual(r.location.province_th, lines[2])
            self.assertEqual(r.location.district_th, lines[3])
            prefix = "แขวง" if r.location.province_code == "10" else "ตำบล"
            self.assertEqual(prefix + r.location.subdistrict_th, lines[5])
            self.assertEqual(r.location.postal_code, lines[6])
            self.assertRegex(lines[6], r"^[0-9]{5}$")
            g.validate_rendered_record_lines(lines, numeric_style="thai")

    def test_default_10000_quota_global_given_cycle_and_separate_family_cycles(self):
        self.assertEqual({2: 5000, 3: 5000}, dict(Counter(len(r.name.split(" ")) for r in self.records)))
        self.assertEqual(10000, len({r.given_name for r in self.records}))
        self.assertEqual(10000, len({r.name for r in self.records}))
        single = [r.family_name for r in self.records if len(r.name.split(" ")) == 2]
        multi = [r.family_name for r in self.records if len(r.name.split(" ")) == 3]
        self.assertEqual({1: 5000}, dict(Counter(Counter(single).values())))
        self.assertEqual(MULTI_SURNAMES, set(multi))
        self.assertEqual({555: 4, 556: 5}, dict(Counter(Counter(multi).values())))
        # In the multiword group every full cycle uses all nine families once.
        for start in range(0, len(multi), len(MULTI_SURNAMES)):
            segment = multi[start:start + len(MULTI_SURNAMES)]
            self.assertEqual(len(segment), len(set(segment)))
        for start in range(0, len(single), len(self.corpus.surnames)):
            segment = single[start:start + len(self.corpus.surnames)]
            self.assertEqual(len(segment), len(set(segment)))
        metadata = self.records[0].batch.to_dict()
        self.assertEqual(5000, metadata["initial_two_token_count"])
        self.assertEqual(5000, metadata["initial_three_token_count"])

    def test_percent_boundaries_fractions_and_odd_count_use_floor(self):
        for count, percent, expected_three in ((17, 0, 0), (17, 100, 17),
                                               (101, Decimal("2.5"), 2),
                                               (1, Decimal("50"), 0),
                                               (7, Decimal("50"), 3)):
            with self.subTest(count=count, percent=percent):
                records = self.generate(total=count, three_token_percent=percent)
                self.assert_authentic_names(records)
                self.assertEqual(expected_three, sum(len(r.name.split(" ")) == 3 for r in records))
                self.assertEqual(count, len({r.given_name for r in records}))
                self.assertEqual(expected_three, records[0].batch.to_dict()["initial_three_token_count"])
                self.assertEqual(count - expected_three, records[0].batch.to_dict()["initial_two_token_count"])

    def test_invalid_percent_values_fail_without_publishing(self):
        for value in (-1, 101, Decimal("NaN"), Decimal("Infinity"), True, False, "NaN", "-0.1", "100.01"):
            with self.subTest(value=value), self.assertRaises(g.GenerationError):
                g.GenerationConfig(three_token_percent=value)
        with tempfile.TemporaryDirectory() as temp:
            pair = Path(temp) / "queue.txt", Path(temp) / "provenance.jsonl"
            for p, content in zip(pair, (b"original queue\n", b"original provenance\n")):
                p.write_bytes(content)
            before = [p.read_bytes() for p in pair]
            common = ["--count", "1", "--seed", "42", "--output", str(pair[0]),
                      "--provenance-output", str(pair[1])]
            for percent in ("-1", "101", "NaN"):
                with self.subTest(cli=percent), redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
                    self.assertNotEqual(0, g.main(common + ["--three-token-percent", percent]))
                self.assertEqual(before, [p.read_bytes() for p in pair])

    def test_multiword_surnames_are_source_intact_and_curation_stays_active(self):
        self.assertEqual(11832, len(self.corpus.first_names))
        self.assertEqual(9805, len(self.corpus.surnames))
        self.assertEqual(MULTI_SURNAMES, set(self.corpus.exact_two_token_surnames))
        raw = (ROOT / "data/thai_names/family_names_th.txt").read_text(encoding="utf-8-sig").splitlines()
        for family in MULTI_SURNAMES:
            self.assertIn(family, raw)
            self.assertEqual(family, unicodedata.normalize("NFC", family))
        self.assertFalse(EXCLUDED.intersection(self.corpus.first_names))
        self.assertFalse(EXCLUDED.intersection(r.given_name for r in self.records))
        self.assertIn("ธนายุทธ", self.corpus.first_names)
        self.assertIn("นายณัฐ", self.corpus.first_names)
        self.assertIn("ทนายเสือธนพล", self.corpus.first_names)
        self.assertNotIn("หาเเก้ว", self.corpus.surnames)
        for token in EXCLUDED:
            invalid = replace(self.corpus, first_names=self.corpus.first_names + (token,))
            with self.subTest(token=token), self.assertRaises(g.GenerationError):
                self.generate(total=1, name_corpus=invalid)

    def test_threshold_applies_to_whole_source_surname_and_only_required_groups(self):
        # NFC codepoint length includes the internal surname space: 11, not 10.
        families = {"ณ กาฬสินธุ์", "ณ เชียงใหม่"}
        all_multi = self.generate(total=17, three_token_percent=100, surname_min_codepoints=11)
        self.assertEqual(families, {r.family_name for r in all_multi})
        self.assertEqual({8, 9}, set(Counter(r.family_name for r in all_multi).values()))
        self.assertTrue(all(len(unicodedata.normalize("NFC", r.family_name)) >= 11 for r in all_multi))
        all_single = self.generate(total=17, three_token_percent=0, surname_min_codepoints=14)
        self.assertTrue(all(len(r.name.split(" ")) == 2 and len(r.family_name) >= 14 for r in all_single))
        for percent in (50, 100):
            with self.subTest(percent=percent), self.assertRaises(g.GenerationError):
                self.generate(total=17, three_token_percent=percent, surname_min_codepoints=14)
        # No surname from a group is required when the exact floor quota is zero.
        one = self.generate(total=1, three_token_percent=50, surname_min_codepoints=14)
        self.assertEqual(2, len(one[0].name.split(" ")))
        no_multi = replace(self.corpus, exact_two_token_surnames=())
        self.assertEqual(3, len(self.generate(total=3, three_token_percent=0, name_corpus=no_multi)))
        with self.assertRaises(g.GenerationError):
            self.generate(total=3, three_token_percent=100, name_corpus=no_multi)
        no_single = replace(self.corpus, surnames=())
        self.assertEqual(3, len(self.generate(total=3, three_token_percent=100, name_corpus=no_single)))
        with self.assertRaises(g.GenerationError):
            self.generate(total=3, three_token_percent=0, name_corpus=no_single)

    def test_reproducible_profiles_preserve_addresses_and_role_names(self):
        base = self.generate(total=17)
        repeat = self.generate(total=17)
        self.assertEqual([r.to_lines() for r in base], [r.to_lines() for r in repeat])
        for options in ({"address_profile": "compact"}, {"address_profile": "detailed"},
                        {"numeric_style": "ascii"}):
            with self.subTest(options=options):
                records = self.generate(total=17, **options)
                self.assertEqual([r.name for r in base], [r.name for r in records])
                self.assertEqual([r.address_metadata for r in base], [r.address_metadata for r in records])
                self.assertEqual([r.address_key for r in base], [r.address_key for r in records])
        old, _ = v9.generate_records(total=17, seed=42)
        self.assertEqual([asdict(r.address_metadata) for r in old], [asdict(r.address_metadata) for r in base])
        self.assertEqual([r.address1 for r in old], [r.address1 for r in base])

    def test_small_written_roundtrip_suffix_tamper_and_reproducibility(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            pair = root / "q.txt", root / "p.jsonl"
            g.save_queue(self.small, *pair, seed=42)
            original = [p.read_bytes() for p in pair]
            lines = pair[0].read_text(encoding="utf-8").splitlines()
            provenance = pair[1].read_text(encoding="utf-8").splitlines()
            self.assertEqual(49, len(lines))
            self.assertEqual(7, len(provenance))
            self.assertEqual([r.to_lines() for r in self.small], [lines[i:i + 7] for i in range(0, 49, 7)])
            for row, r in zip(map(json.loads, provenance), self.small):
                self.assertEqual(r.family_name, row["name"]["family_name"])
                self.assertEqual("", row["name"]["additional_name"])
            g.validate_queue_pair(*pair, expected_total=7, semantic=True)
            second = root / "second_q.txt", root / "second_p.jsonl"
            same = self.generate(total=7)
            g.save_queue(same, *second, seed=42)
            self.assertEqual([hashlib.sha256(b).hexdigest() for b in original],
                             [hashlib.sha256(p.read_bytes()).hexdigest() for p in second])
            modified = list(lines)
            modified[1] = "ธนายุทธ ณ นคร"
            pair[0].write_text("\n".join(modified) + "\n", encoding="utf-8")
            with self.assertRaises(g.GenerationError):
                g.validate_queue_pair(*pair, expected_total=7, semantic=True)
            pair[0].write_text("\n".join(lines[14:]) + "\n", encoding="utf-8")
            pair[1].write_text("\n".join(provenance[2:]) + "\n", encoding="utf-8")
            g.validate_queue_pair(*pair, expected_total=5, semantic=True)

    def test_frozen_v9_remains_readable_with_semantics(self):
        records, seed = v9.generate_records(total=7, seed=42)
        with tempfile.TemporaryDirectory() as temp:
            pair = Path(temp) / "v9_q.txt", Path(temp) / "v9_p.jsonl"
            v9.save_queue(records, *pair, seed=seed)
            before = [p.read_bytes() for p in pair]
            g.validate_queue_pair(*pair, expected_total=7, semantic=True)
            self.assertEqual(before, [p.read_bytes() for p in pair])
            lines = pair[0].read_text(encoding="utf8").splitlines()
            rows = pair[1].read_text(encoding="utf8").splitlines()
            pair[0].write_text("\n".join(lines[7:]) + "\n", encoding="utf8")
            pair[1].write_text("\n".join(rows[1:]) + "\n", encoding="utf8")
            g.validate_queue_pair(*pair, expected_total=6, semantic=True)

    def test_suffix_cannot_exceed_original_group_quota_even_with_consistent_provenance(self):
        suffix = self.small[2:]
        self.assertEqual(7, suffix[0].batch.original_count)
        g.validate_records(suffix, context=self.ctx)
        # Five remaining rows cannot all belong to either original group:
        # the complete seven-row batch allowed only four single and three
        # multiword surnames. Keep every batch/address field and recompute the
        # matching payload hashes so only semantic quota validation can reject.
        for words, family in ((1, self.corpus.surnames[0]), (2, "ณ นคร")):
            forged = [replace(r, family_name=family)
                      if len(r.family_name.split(" ")) != words else r for r in suffix]
            self.assertTrue(all(len(r.family_name.split(" ")) == words for r in forged))
            self.assertEqual([r.batch for r in suffix], [r.batch for r in forged])
            self.assertEqual([r.address_metadata for r in suffix], [r.address_metadata for r in forged])
            with self.subTest(api_group_words=words), self.assertRaisesRegex(g.GenerationError, "quota"):
                g.validate_records(forged, context=self.ctx)
            with tempfile.TemporaryDirectory() as temp:
                pair = Path(temp) / "forged_suffix.txt", Path(temp) / "forged_suffix.jsonl"
                rows = [core._provenance_entry(r, seq, self.ctx) for seq, r in enumerate(forged, 3)]
                for row, record in zip(rows, forged):
                    self.assertEqual(g.address_block_sha256(record.to_lines()), row["block_sha256"])
                pair[0].write_text("".join(g.seven_line_payload(r.to_lines()) + "\n" for r in forged), encoding="utf8")
                pair[1].write_text("".join(json.dumps(row, ensure_ascii=False, sort_keys=True) + "\n" for row in rows), encoding="utf8")
                with self.subTest(reader_group_words=words), self.assertRaisesRegex(g.GenerationError, "quota"):
                    g.validate_queue_pair(*pair, expected_total=5, semantic=True)

    def test_v10_schedule_review_and_frozen_reader_are_protected_sources(self):
        names = {p.name for p in self.ctx.source_paths}
        with tempfile.TemporaryDirectory() as temp:
            for filename in ("thai_name_schedule_v10.py", "thai_language_review_v10.py", "thai_generator_v9.py"):
                self.assertIn(filename, names)
                source = ROOT / filename
                before = source.read_bytes()
                with self.subTest(filename=filename), self.assertRaises(g.GenerationError):
                    g.save_queue(self.small, source, Path(temp) / "p.jsonl", seed=42)
                self.assertEqual(before, source.read_bytes())
                self.assertFalse((Path(temp) / "p.jsonl").exists())

    def test_native_review_keeps_intact_family_and_three_word_full_name_pending(self):
        packet = review.build_review_packet(self.small, 42, self.ctx)
        self.assertEqual("thai-synthetic-v10", packet["batch"]["generator_version"])
        subjects = packet["subjects"]
        full_names = {s["content"]["text"]: s["content"] for s in subjects if s["kind"] == "full_name"}
        family_subjects = {s["content"]["text"] for s in subjects if s["kind"] == "family_name_token"}
        three = [r for r in self.small if len(r.name.split(" ")) == 3]
        self.assertEqual(3, len(three))
        for r in three:
            item = full_names[r.name]
            self.assertEqual(3, item["token_count"])
            self.assertEqual(r.given_name, item["given_name"])
            self.assertEqual(r.family_name, item["family_name"])
            self.assertEqual("", item["additional_name"])
            self.assertIn(r.family_name, family_subjects)
        self.assertTrue(all(s["review"]["decision"] == "pending" for s in subjects))
        self.assertIsNone(packet["reviewer"])
        self.assertEqual(hashlib.sha256("".join("\n".join(r.to_lines()) + "\n" for r in self.small).encode()).hexdigest(),
                         packet["batch"]["seven_line_payload_sha256"])


if __name__ == "__main__":
    unittest.main()
