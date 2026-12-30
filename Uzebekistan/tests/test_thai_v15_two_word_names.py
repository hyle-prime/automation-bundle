"""V15 emits only a source given token plus one intact single-token surname."""
from collections import Counter
from contextlib import redirect_stderr, redirect_stdout
from dataclasses import asdict, replace
from decimal import Decimal
import hashlib
import io
import json
from pathlib import Path
import random
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import thai_generator_v15 as g  # Frozen nationwide V15; public V16 restricts postal to 3xxx0.
import thai_generator_v15 as core
import thai_generator_v14 as v14
import thai_name_schedule_v11 as schedule
import thai_language_review_v15 as review


EXCLUDED = {"มิ่งขวันางสาว", "ณัฐชานางสาว", "ธรรมนูนางสาว", "มนูนางสาว", "ศรันางสาว"}


class ThaiV15TwoWordNameTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.ctx = g._default_generation_context()
        cls.corpus = cls.ctx.name_corpus
        cls.records, cls.seed = g.generate_records(total=10000, seed=42,
            location_catalog=cls.ctx.location_catalog, name_corpus=cls.corpus,
            village_catalog=cls.ctx.village_catalog)
        cls.small, _ = g.generate_records(total=7, seed=42,
            location_catalog=cls.ctx.location_catalog, name_corpus=cls.corpus,
            village_catalog=cls.ctx.village_catalog)

    def generate(self, total=17, **kwargs):
        return g.generate_records(total=total, seed=42,
            location_catalog=self.ctx.location_catalog,
            name_corpus=kwargs.pop("name_corpus", self.corpus),
            village_catalog=self.ctx.village_catalog, **kwargs)[0]

    def test_public_config_parser_and_batch_defaults_only_request_two_words(self):
        self.assertEqual("thai-synthetic-v15", g.GENERATOR_VERSION)
        self.assertEqual(Decimal("0"), g.DEFAULT_THREE_TOKEN_PERCENT)
        self.assertEqual(Decimal("0"), g.GenerationConfig().three_token_percent)
        self.assertEqual("0", g.GenerationConfig().to_dict()["requested_three_token_percent"])
        self.assertEqual("detailed", g.GenerationConfig().address_profile)
        args = g.build_argument_parser().parse_args([])
        self.assertEqual(Decimal("0"), Decimal(str(args.three_token_percent)))
        self.assertEqual(10000, args.count)
        self.assertEqual(1, args.surname_min_codepoints)
        self.assertEqual("UZBEKISTAN.txt", args.output.name)
        self.assertEqual("address_pattern_log.txt", args.provenance_output.name)
        batch = self.records[0].batch.to_dict()
        self.assertEqual(10000, batch["initial_two_token_count"])
        self.assertEqual(0, batch["initial_three_token_count"])
        self.assertEqual(10000, batch["layout_counts"]["two_word"])
        self.assertFalse(any(value for key, value in batch["layout_counts"].items() if key != "two_word"))

    def test_10000_names_are_exactly_two_source_words_with_balanced_family_cycles(self):
        self.assertEqual((11832, 9805), (len(self.corpus.first_names), len(self.corpus.surnames)))
        self.assertFalse(EXCLUDED.intersection(self.corpus.first_names))
        self.assertIn("ธนายุทธ", self.corpus.first_names)
        self.assertIn("นายณัฐ", self.corpus.first_names)
        self.assertIn("ทนายเสือธนพล", self.corpus.first_names)
        self.assertNotIn("หาเเก้ว", self.corpus.surnames)
        given, family = set(self.corpus.first_names), set(self.corpus.surnames)
        for r in self.records:
            self.assertEqual("two_word", r.name_layout)
            self.assertEqual("", r.title)
            self.assertEqual("", r.additional_name)
            self.assertIn(r.given_name, given)
            self.assertIn(r.family_name, family)
            self.assertEqual([r.given_name, r.family_name], r.name.split(" "))
            self.assertEqual(1, r.name.count(" "))
            self.assertEqual(r.given_name + " " + r.family_name, r.name)
            self.assertEqual(r.name, r.identity_name)
        self.assertEqual(10000, len({r.given_name for r in self.records}))
        self.assertEqual(10000, len({r.name for r in self.records}))
        frequencies = Counter(r.family_name for r in self.records)
        self.assertEqual({1: 9610, 2: 195}, dict(Counter(frequencies.values())))
        self.assertEqual(9805, len(set(r.family_name for r in self.records[:9805])))
        self.assertEqual(195, len(set(r.family_name for r in self.records[9805:])))

    def test_nonzero_or_boolean_percent_rejected_in_api_and_cli_without_publication(self):
        for value in (1, 50, 100, Decimal("0.1"), True, False):
            with self.subTest(config=value), self.assertRaises(g.GenerationError):
                g.GenerationConfig(three_token_percent=value)
            with self.subTest(api=value), self.assertRaises(g.GenerationError):
                self.generate(total=1, three_token_percent=value)
        with tempfile.TemporaryDirectory() as temp:
            pair = Path(temp) / "q.txt", Path(temp) / "p.jsonl"
            pair[0].write_bytes(b"old queue\n")
            pair[1].write_bytes(b"old provenance\n")
            before = [p.read_bytes() for p in pair]
            for value in ("1", "50", "100"):
                error = io.StringIO()
                with self.subTest(cli=value), redirect_stdout(io.StringIO()), redirect_stderr(error):
                    self.assertNotEqual(0, g.main(["--count", "7", "--seed", "42",
                        "--three-token-percent", value, "--output", str(pair[0]),
                        "--provenance-output", str(pair[1])]))
                self.assertIn("0", error.getvalue())
                self.assertEqual(before, [p.read_bytes() for p in pair])

    def test_long_surname_threshold_preserves_intact_source_names_and_empty_pool_errors(self):
        self.assertEqual(435, len(g.long_surname_pool(self.corpus, 14)))
        records = self.generate(surname_min_codepoints=14)
        self.assertTrue(all(len(r.family_name) >= 14 and r.family_name in self.corpus.surnames for r in records))
        self.assertTrue(all(r.title == r.additional_name == "" and len(r.name.split(" ")) == 2 for r in records))
        parts = schedule.build_name_schedule(10000, random.Random(42), self.corpus,
            three_token_percent=0, surname_min_codepoints=14)
        families = Counter(part.family_name for part in parts)
        self.assertEqual(435, len(families))
        self.assertEqual({22, 23}, set(families.values()))
        with self.assertRaises(g.GenerationError):
            self.generate(total=1, surname_min_codepoints=999)
        for token in EXCLUDED:
            invalid = replace(self.corpus, first_names=self.corpus.first_names + (token,))
            with self.subTest(token=token), self.assertRaises(g.GenerationError):
                self.generate(total=1, name_corpus=invalid)

    def test_validator_rejects_hidden_title_middle_and_compound_surname_fields(self):
        r = self.small[0]
        middle = next(s for s in self.corpus.first_names if s not in (r.given_name, r.family_name))
        for altered in (replace(r, title="นาย"), replace(r, additional_name=middle),
                        replace(r, family_name=self.corpus.exact_two_token_surnames[0]),
                        replace(r, title="นาย", name_layout="title_given_family"),
                        replace(r, additional_name=middle, name_layout="given_middle_family")):
            with self.subTest(record=altered.name), self.assertRaises(g.GenerationError):
                g.validate_records([altered], context=self.ctx)

    def test_nationwide_split_addresses_profiles_and_seed_are_unchanged(self):
        self.assertEqual((77, 928, 7436), (
            len({r.location.province_code for r in self.records}),
            len({r.location.district_code for r in self.records}),
            len({r.location.subdistrict_code for r in self.records})))
        self.assertEqual(10000, len({r.address_key for r in self.records}))
        for r in self.records:
            loc = self.ctx.location_catalog.locations_by_subdistrict[r.location.subdistrict_code]
            self.assertEqual(loc, r.location)
            lines = r.to_lines()
            self.assertEqual(7, len(lines))
            self.assertEqual("Thailand", lines[0])
            self.assertEqual([r.name, loc.province_th, loc.district_th], lines[1:4])
            self.assertEqual(loc.postal_code, lines[6])
            g.validate_rendered_record_lines(lines, numeric_style="thai")
        repeat = self.generate(total=7)
        self.assertEqual([r.to_lines() for r in self.small], [r.to_lines() for r in repeat])
        for profile, digits in (("detailed", "thai"), ("natural", "thai"), ("compact", "ascii")):
            current = self.generate(address_profile=profile, numeric_style=digits)
            previous, _ = v14.generate_records(total=17, seed=42, address_profile=profile,
                numeric_style=digits, three_token_percent=0)
            self.assertEqual([r.to_lines() for r in previous], [r.to_lines() for r in current])
            mixed, _ = v14.generate_records(total=17, seed=42, address_profile=profile, numeric_style=digits)
            self.assertEqual([asdict(r.address_metadata) for r in mixed], [asdict(r.address_metadata) for r in current])
            self.assertEqual([r.to_lines()[2:] for r in mixed], [r.to_lines()[2:] for r in current])
            self.assertEqual([r.address_key for r in mixed], [r.address_key for r in current])

    def test_small_written_roundtrip_replay_provenance_tampering_and_suffix(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            pair = root / "q.txt", root / "p.jsonl"
            g.save_queue(self.small, *pair, seed=42)
            lines = pair[0].read_text(encoding="utf8").splitlines()
            raw = pair[1].read_text(encoding="utf8").splitlines()
            self.assertEqual(49, len(lines))
            self.assertEqual(7, len(raw))
            self.assertTrue(all(len(name.split(" ")) == 2 for name in lines[1::7]))
            for row, r in zip(map(json.loads, raw), self.small):
                self.assertEqual("", row["name"]["title"])
                self.assertEqual("", row["name"]["additional_name"])
                self.assertEqual("two_word", row["name"]["name_layout"])
                self.assertEqual(r.family_name, row["name"]["family_name"])
                self.assertEqual(2, row["name"]["token_count"])
            g.validate_queue_pair(*pair, expected_total=7, semantic=True)
            second = root / "repeat.txt", root / "repeat.jsonl"
            g.save_queue(self.generate(total=7), *second, seed=42)
            self.assertEqual([hashlib.sha256(p.read_bytes()).hexdigest() for p in pair],
                             [hashlib.sha256(p.read_bytes()).hexdigest() for p in second])
            changed = list(lines)
            changed[1] = "นาย " + changed[1]
            rows = [json.loads(row) for row in raw]
            rows[0]["block_sha256"] = g.address_block_sha256(changed[:7])
            pair[0].write_text("\n".join(changed) + "\n", encoding="utf8")
            pair[1].write_text("".join(json.dumps(p, ensure_ascii=False, sort_keys=True) + "\n" for p in rows), encoding="utf8")
            with self.assertRaises(g.GenerationError):
                g.validate_queue_pair(*pair, expected_total=7, semantic=True)
            pair[0].write_text("\n".join(lines[14:]) + "\n", encoding="utf8")
            pair[1].write_text("\n".join(raw[2:]) + "\n", encoding="utf8")
            g.validate_queue_pair(*pair, expected_total=5, semantic=True)

    def test_old_v14_mixed_names_remain_readable_with_their_original_semantics(self):
        records, seed = v14.generate_records(total=17, seed=42)
        self.assertTrue(any(len(r.name.split(" ")) == 3 for r in records))
        with tempfile.TemporaryDirectory() as temp:
            pair = Path(temp) / "v14.txt", Path(temp) / "v14.jsonl"
            v14.save_queue(records, *pair, seed=seed)
            before = [p.read_bytes() for p in pair]
            g.validate_queue_pair(*pair, expected_total=17, semantic=True)
            self.assertEqual(before, [p.read_bytes() for p in pair])
            lines = pair[0].read_text(encoding="utf8").splitlines()
            raw = pair[1].read_text(encoding="utf8").splitlines()
            pair[0].write_text("\n".join(lines[21:]) + "\n", encoding="utf8")
            pair[1].write_text("\n".join(raw[3:]) + "\n", encoding="utf8")
            g.validate_queue_pair(*pair, expected_total=14, semantic=True)

    def test_review_contains_only_exact_two_word_names_and_pending_decisions(self):
        packet = review.build_review_packet(self.small, 42, self.ctx)
        self.assertEqual("thai-synthetic-v15", packet["batch"]["generator_version"])
        self.assertEqual("0", packet["batch"]["requested_three_token_percent"])
        self.assertFalse(any(s["kind"] == "name_title" for s in packet["subjects"]))
        names = [s["content"] for s in packet["subjects"] if s["kind"] == "full_name"]
        self.assertEqual({r.name for r in self.small}, {name["text"] for name in names})
        for name in names:
            self.assertEqual(2, name["token_count"])
            self.assertEqual("", name["title"])
            self.assertEqual("", name["additional_name"])
            self.assertEqual("two_word", name["name_layout"])
        self.assertTrue(all(s["review"]["decision"] == "pending" for s in packet["subjects"]))
        self.assertIsNone(packet["reviewer"])
        self.assertNotIn("danh xưng+tên+họ", packet["criteria"]["full_name"])

    def test_new_and_historical_sources_protected_and_check_only_preserves_pair(self):
        source_names = {p.name for p in self.ctx.source_paths}
        with tempfile.TemporaryDirectory() as temp:
            for filename in ("thai_generator_v15.py", "thai_language_review_v15.py", "thai_generator_v14.py", "thai_language_review_v14.py"):
                self.assertIn(filename, source_names)
                path = ROOT / filename
                before = path.read_bytes()
                with self.subTest(source=filename), self.assertRaises(g.GenerationError):
                    g.save_queue(self.small, path, Path(temp) / "protected.jsonl", seed=42)
                self.assertEqual(before, path.read_bytes())
            pair = Path(temp) / "q.txt", Path(temp) / "p.jsonl"
            pair[0].write_bytes(b"old queue\n")
            pair[1].write_bytes(b"old provenance\n")
            before = [p.read_bytes() for p in pair]
            with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
                self.assertEqual(0, g.main(["--count", "1", "--seed", "42", "--check-only",
                    "--output", str(pair[0]), "--provenance-output", str(pair[1])]))
            self.assertEqual(before, [p.read_bytes() for p in pair])


if __name__ == "__main__":
    unittest.main()
