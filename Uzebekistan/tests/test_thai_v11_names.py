"""V11 mixed name layouts: source fidelity, identity and historical readers.

Long source tokens and synthetic layouts are test policies, not evidence of
rarity, actual gender, a registered identity or native-language approval.
"""
from collections import Counter
from contextlib import redirect_stderr, redirect_stdout
from dataclasses import asdict, replace
from decimal import Decimal, ROUND_FLOOR
import hashlib
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import thai_generator_v11 as g  # Frozen V11 nationwide contracts; public V12 is postal-restricted.
import thai_generator_v11 as core
import thai_generator_v10 as v10
import thai_name_schedule_v11 as schedule
import thai_language_review_v11 as review
import thai_language_review_v10 as review_v10


LAYOUTS = ("two_word", "title_given_family", "given_middle_family", "given_compound_family")
EXCLUDED = {"มิ่งขวันางสาว", "ณัฐชานางสาว", "ธรรมนูนางสาว", "มนูนางสาว", "ศรันางสาว"}
MULTI_SURNAMES = {
    "ณ กาฬสินธุ์", "ณ โกศิลป์", "ณ เชียงใหม่", "ณ นคร", "ณ น่าน",
    "ณ ราชสีมา", "ณ ลำพูน", "ณ สงขลา", "ณ อุบล",
}
TITLE_BASIS = "pinned_source_asset_category_synthetic_not_verified_identity"
MIDDLE_BASIS = "source_given_token_assigned_synthetic_middle_not_registered"


def expected_quotas(total, percent):
    three = int((Decimal(total) * Decimal(str(percent)) / Decimal(100)).to_integral_value(rounding=ROUND_FLOOR))
    compound = three // 10
    title = (three - compound) // 2
    return dict(zip(LAYOUTS, (total - three, title, three - compound - title, compound)))


class ThaiV11NameTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.ctx = g._default_generation_context()
        cls.corpus = cls.ctx.name_corpus
        cls.female = set((ROOT / "data/thai_names/female_names_th.txt").read_text(encoding="utf-8-sig").splitlines())
        cls.male = set((ROOT / "data/thai_names/male_names_th.txt").read_text(encoding="utf-8-sig").splitlines())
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

    def test_public_defaults_and_seven_line_contract(self):
        self.assertEqual("thai-synthetic-v11", g.GENERATOR_VERSION)
        self.assertEqual(Decimal("50"), g.DEFAULT_THREE_TOKEN_PERCENT)
        config = g.GenerationConfig()
        self.assertEqual(Decimal("50"), config.three_token_percent)
        self.assertTrue(config.to_dict()["name_style"])
        self.assertEqual(set(LAYOUTS), set(schedule.LAYOUTS))
        args = g.build_argument_parser().parse_args([])
        self.assertEqual(Decimal("50"), Decimal(str(args.three_token_percent)))
        self.assertEqual((10000, "natural", 1), (args.count, args.address_profile, args.surname_min_codepoints))
        self.assertEqual("UZBEKISTAN.txt", args.output.name)
        self.assertEqual("address_pattern_log.txt", args.provenance_output.name)
        for r in self.records:
            lines = r.to_lines()
            self.assertEqual(7, len(lines))
            self.assertTrue(all(isinstance(s, str) and s.strip() for s in lines))
            self.assertEqual("Thailand", lines[0])
            self.assertEqual(r.name, lines[1])
            self.assertEqual(r.location.province_th, lines[2])
            self.assertEqual(r.location.district_th, lines[3])
            self.assertEqual(("แขวง" if r.location.province_code == "10" else "ตำบล") + r.location.subdistrict_th, lines[5])
            self.assertEqual(r.location.postal_code, lines[6])
            self.assertRegex(lines[6], r"^[0-9]{5}$")
            g.validate_rendered_record_lines(lines, numeric_style="thai")

    def test_10000_layout_quotas_and_distinct_identity_balanced_families(self):
        quotas = {"two_word": 5000, "title_given_family": 2250,
                  "given_middle_family": 2250, "given_compound_family": 500}
        self.assertEqual(quotas, schedule.layout_quotas(10000, 50))
        self.assertEqual(quotas, dict(Counter(r.name_layout for r in self.records)))
        self.assertEqual({2: 5000, 3: 5000}, dict(Counter(len(r.name.split(" ")) for r in self.records)))
        self.assertEqual(10000, len({r.given_name for r in self.records}))
        self.assertEqual(10000, len({r.name for r in self.records}))
        self.assertEqual(10000, len({r.identity_name for r in self.records}))
        single = [r.family_name for r in self.records if r.name_layout != "given_compound_family"]
        compound = [r.family_name for r in self.records if r.name_layout == "given_compound_family"]
        self.assertEqual(9500, len(single))
        self.assertEqual(9500, len(set(single)))
        self.assertEqual({1: 9500}, dict(Counter(Counter(single).values())))
        self.assertEqual(MULTI_SURNAMES, set(compound))
        self.assertEqual({55: 4, 56: 5}, dict(Counter(Counter(compound).values())))
        for start in range(0, len(compound), 9):
            chunk = compound[start:start + 9]
            self.assertEqual(len(chunk), len(set(chunk)))
        given_lengths = [len(r.given_name) for r in self.records]
        self.assertEqual(sorted(given_lengths, reverse=True), given_lengths)
        self.assertEqual(sorted((len(s) for s in self.corpus.first_names), reverse=True)[:10000], given_lengths)
        middles = [r.additional_name for r in self.records if r.name_layout == "given_middle_family"]
        self.assertEqual(2250, len(set(middles)))
        self.assertEqual(sorted((len(s) for s in self.corpus.first_names), reverse=True)[:2250],
                         sorted((len(s) for s in middles), reverse=True))
        self.assertEqual({"นาย", "นางสาว"}, {r.title for r in self.records if r.title})

    def test_every_layout_uses_source_roles_with_no_implicit_title_or_middle(self):
        given, families = set(self.corpus.first_names), set(self.corpus.surnames)
        multi = set(self.corpus.exact_two_token_surnames)
        self.assertEqual(MULTI_SURNAMES, multi)
        self.assertEqual((11832, 9805), (len(given), len(families)))
        self.assertFalse(EXCLUDED.intersection(given))
        self.assertIn("ธนายุทธ", given)
        self.assertIn("นายณัฐ", given)
        self.assertIn("ทนายเสือธนพล", given)
        self.assertNotIn("หาเเก้ว", families)
        for r in self.records:
            self.assertIn(r.given_name, given)
            self.assertNotIn(r.given_name, EXCLUDED)
            self.assertIn(r.name_layout, LAYOUTS)
            words = [r.given_name]
            if r.name_layout == "title_given_family":
                self.assertIn(r.title, ("นาย", "นางสาว"))
                self.assertIn(r.given_name, self.male if r.title == "นาย" else self.female)
                self.assertEqual("", r.additional_name)
                self.assertIn(r.family_name, families)
                words.insert(0, r.title)
            else:
                self.assertEqual("", r.title)
            if r.name_layout == "given_middle_family":
                self.assertIn(r.additional_name, given)
                self.assertNotEqual(r.given_name, r.additional_name)
                self.assertNotEqual(r.family_name, r.additional_name)
                self.assertIn(r.family_name, families)
                words.append(r.additional_name)
            else:
                self.assertEqual("", r.additional_name)
            if r.name_layout == "given_compound_family":
                self.assertIn(r.family_name, multi)
            elif r.name_layout == "two_word":
                self.assertIn(r.family_name, families)
            words.append(r.family_name)
            self.assertEqual(" ".join(words), r.name)
            identity = " ".join(x for x in (r.given_name, r.additional_name, r.family_name) if x)
            self.assertEqual(identity, r.identity_name)
            self.assertNotIn("  ", r.name)

    def test_title_and_middle_provenance_preserve_source_basis(self):
        for layout in LAYOUTS:
            seq, r = next((i, r) for i, r in enumerate(self.records, 1) if r.name_layout == layout)
            name = core._provenance_entry(r, seq, self.ctx)["name"]
            self.assertEqual(r.title, name["title"])
            self.assertEqual(r.name_layout, name["name_layout"])
            self.assertEqual(r.identity_name, name["identity_name"])
            self.assertEqual(r.additional_name, name["additional_name"])
            self.assertEqual(TITLE_BASIS if r.title else None, name["title_basis"])
            self.assertEqual(MIDDLE_BASIS if r.additional_name else None, name["middle_name_evidence"])
            self.assertIs(name["language_reviewed"], False)
            self.assertIs(name["legal_name_verified"], False)

    def test_title_is_excluded_from_identity_and_cannot_manufacture_distinct_person(self):
        r = next(r for r in self.records if r.name_layout == "two_word")
        title = schedule.title_for(r.given_name, self.corpus)
        titled = replace(r, title=title, name_layout="title_given_family")
        self.assertNotEqual(r.name, titled.name)
        self.assertEqual(r.identity_name, titled.identity_name)
        other_address = next(x for x in self.records if x.address_key != r.address_key)
        duplicate = replace(other_address, given_name=r.given_name, family_name=r.family_name,
                            additional_name="", title=title, name_layout="title_given_family")
        self.assertNotEqual(r.address_key, duplicate.address_key)
        self.assertEqual(r.identity_name, duplicate.identity_name)
        # Each row passes alone; together the title change cannot avoid dedup.
        g.validate_records([r], context=self.ctx)
        g.validate_records([duplicate], context=self.ctx)
        with self.assertRaises(g.GenerationError):
            g.validate_records([r, duplicate], context=self.ctx)

    def test_fraction_boundary_quotas_and_small_batches(self):
        for total, percent in ((1, 50), (1, 100), (7, 50), (17, 0), (17, 100), (101, Decimal("2.5"))):
            expected = expected_quotas(total, percent)
            with self.subTest(total=total, percent=percent):
                self.assertEqual(expected, schedule.layout_quotas(total, percent))
                records = self.generate(total=total, three_token_percent=percent)
                actual = Counter(r.name_layout for r in records)
                self.assertEqual(expected, {key: actual[key] for key in LAYOUTS})
                self.assertEqual(total, len({r.identity_name for r in records}))
                self.assertEqual(total, len({r.given_name for r in records}))
        for value in (-1, 101, True, False, Decimal("NaN"), Decimal("Infinity")):
            with self.subTest(value=value), self.assertRaises(g.GenerationError):
                g.GenerationConfig(three_token_percent=value)

    def test_curation_still_rejects_five_exact_entries_in_custom_pool(self):
        for name in EXCLUDED:
            bad = replace(self.corpus, first_names=self.corpus.first_names + (name,))
            with self.subTest(name=name), self.assertRaises(g.GenerationError):
                self.generate(total=1, name_corpus=bad)

    def test_seed_profiles_and_v10_comparison_preserve_address_components(self):
        base = self.generate()
        repeat = self.generate()
        self.assertEqual([r.to_lines() for r in base], [r.to_lines() for r in repeat])
        for option in ({"address_profile": "compact"}, {"address_profile": "detailed"}, {"numeric_style": "ascii"}):
            records = self.generate(**option)
            self.assertEqual([r.name for r in base], [r.name for r in records])
            self.assertEqual([r.identity_name for r in base], [r.identity_name for r in records])
            self.assertEqual([asdict(r.address_metadata) for r in base], [asdict(r.address_metadata) for r in records])
            self.assertEqual([r.address_key for r in base], [r.address_key for r in records])
        historical, _ = v10.generate_records(total=17, seed=42)
        self.assertEqual([asdict(r.address_metadata) for r in historical], [asdict(r.address_metadata) for r in base])
        self.assertEqual([r.address1 for r in historical], [r.address1 for r in base])

    def test_small_queue_roundtrip_exact_name_metadata_suffix_and_tamper(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            pair = root / "queue.txt", root / "provenance.jsonl"
            g.save_queue(self.small, *pair, seed=42)
            lines = pair[0].read_text(encoding="utf8").splitlines()
            rows = pair[1].read_text(encoding="utf8").splitlines()
            self.assertEqual(49, len(lines))
            self.assertEqual(7, len(rows))
            self.assertEqual([r.name for r in self.small], lines[1::7])
            for payload, r in zip(map(json.loads, rows), self.small):
                self.assertEqual(r.title, payload["name"]["title"])
                self.assertEqual(r.additional_name, payload["name"]["additional_name"])
                self.assertEqual(r.name_layout, payload["name"]["name_layout"])
                self.assertEqual(r.identity_name, payload["name"]["identity_name"])
            g.validate_queue_pair(*pair, expected_total=7, semantic=True)
            second = root / "repeat_queue.txt", root / "repeat_provenance.jsonl"
            g.save_queue(self.generate(total=7), *second, seed=42)
            self.assertEqual([hashlib.sha256(p.read_bytes()).hexdigest() for p in pair],
                             [hashlib.sha256(p.read_bytes()).hexdigest() for p in second])
            changed = list(lines)
            changed[1] = "นาย " + changed[1]
            pair[0].write_text("\n".join(changed) + "\n", encoding="utf8")
            with self.assertRaises(g.GenerationError):
                g.validate_queue_pair(*pair, expected_total=7, semantic=True)
            pair[0].write_text("\n".join(lines[14:]) + "\n", encoding="utf8")
            pair[1].write_text("\n".join(rows[2:]) + "\n", encoding="utf8")
            g.validate_queue_pair(*pair, expected_total=5, semantic=True)

    def test_suffix_cannot_exceed_any_original_layout_quota(self):
        original_quotas = expected_quotas(7, 50)
        suffix = self.small[2:]
        g.validate_records(suffix, context=self.ctx)
        family = self.corpus.surnames[0]
        for layout in LAYOUTS:
            forged = []
            for r in suffix:
                middle = next(s for s in self.corpus.first_names if s not in (r.given_name, family)) if layout == "given_middle_family" else ""
                forged.append(replace(r, family_name="ณ นคร" if layout == "given_compound_family" else family,
                    additional_name=middle, title=schedule.title_for(r.given_name, self.corpus) if layout == "title_given_family" else "",
                    name_layout=layout))
            self.assertGreater(len(forged), original_quotas[layout])
            with self.subTest(layout_api=layout), self.assertRaisesRegex(g.GenerationError, "quota"):
                g.validate_records(forged, context=self.ctx)
            with tempfile.TemporaryDirectory() as temp:
                pair = Path(temp) / "suffix.txt", Path(temp) / "suffix.jsonl"
                pair[0].write_text("".join(g.seven_line_payload(r.to_lines()) + "\n" for r in forged), encoding="utf8")
                payload = [core._provenance_entry(r, seq, self.ctx) for seq, r in enumerate(forged, 3)]
                pair[1].write_text("".join(json.dumps(p, ensure_ascii=False, sort_keys=True) + "\n" for p in payload), encoding="utf8")
                with self.subTest(layout_reader=layout), self.assertRaisesRegex(g.GenerationError, "quota"):
                    g.validate_queue_pair(*pair, expected_total=5, semantic=True)

    def test_v10_reader_and_review_metadata_remain_frozen(self):
        old_ctx = v10._default_generation_context()
        old_records, seed = v10.generate_records(total=7, seed=42)
        packet = review_v10.build_review_packet(old_records, seed, old_ctx)
        self.assertEqual("thai-synthetic-v10", packet["batch"]["generator_version"])
        self.assertTrue(all(r.additional_name == "" for r in old_records))
        three = [s["content"] for s in packet["subjects"] if s["kind"] == "full_name" and s["content"]["token_count"] == 3]
        self.assertEqual(3, len(three))
        self.assertTrue(all(s["additional_name"] == "" and s["family_name"] in MULTI_SURNAMES for s in three))
        with tempfile.TemporaryDirectory() as temp:
            pair = Path(temp) / "v10.txt", Path(temp) / "v10.jsonl"
            v10.save_queue(old_records, *pair, seed=seed)
            before = [p.read_bytes() for p in pair]
            g.validate_queue_pair(*pair, expected_total=7, semantic=True)
            self.assertEqual(before, [p.read_bytes() for p in pair])
            lines = pair[0].read_text(encoding="utf8").splitlines()
            rows = pair[1].read_text(encoding="utf8").splitlines()
            pair[0].write_text("\n".join(lines[7:]) + "\n", encoding="utf8")
            pair[1].write_text("\n".join(rows[1:]) + "\n", encoding="utf8")
            g.validate_queue_pair(*pair, expected_total=6, semantic=True)

    def test_new_review_records_real_layout_fields_and_pending_decisions(self):
        records = self.generate(total=20)
        self.assertEqual(set(LAYOUTS), {r.name_layout for r in records})
        packet = review.build_review_packet(records, 42, self.ctx)
        self.assertEqual("thai-synthetic-v11", packet["batch"]["generator_version"])
        subjects = packet["subjects"]
        full = {s["content"]["text"]: s["content"] for s in subjects if s["kind"] == "full_name"}
        given_subjects = {s["content"]["text"] for s in subjects if s["kind"] == "given_name_token"}
        for r in records:
            content = full[r.name]
            self.assertEqual(r.title, content["title"])
            self.assertEqual(r.name_layout, content["name_layout"])
            self.assertEqual(r.identity_name, content["identity_name"])
            self.assertEqual(r.additional_name, content["additional_name"])
            self.assertEqual(len(r.name.split(" ")), content["token_count"])
            if r.additional_name:
                self.assertIn(r.additional_name, given_subjects)
        self.assertIsNone(packet["reviewer"])
        self.assertTrue(all(s["review"]["decision"] == "pending" for s in subjects))
        self.assertEqual(hashlib.sha256("".join("\n".join(r.to_lines()) + "\n" for r in records).encode()).hexdigest(),
                         packet["batch"]["seven_line_payload_sha256"])

    def test_v11_sources_protected_and_check_only_preserves_existing_pair(self):
        source_names = {p.name for p in self.ctx.source_paths}
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            for filename in ("thai_generator_v11.py", "thai_name_schedule_v11.py", "thai_language_review_v11.py",
                             "thai_generator_v10.py", "thai_name_schedule_v10.py", "thai_language_review_v10.py"):
                self.assertIn(filename, source_names)
                source = ROOT / filename
                before = source.read_bytes()
                with self.subTest(source=filename), self.assertRaises(g.GenerationError):
                    g.save_queue(self.small, source, root / "protected.jsonl", seed=42)
                self.assertEqual(before, source.read_bytes())
            pair = root / "q.txt", root / "p.jsonl"
            pair[0].write_bytes(b"old queue\n")
            pair[1].write_bytes(b"old provenance\n")
            before = [p.read_bytes() for p in pair]
            with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
                self.assertEqual(0, g.main(["--count", "1", "--seed", "42", "--check-only",
                    "--output", str(pair[0]), "--provenance-output", str(pair[1])]))
            self.assertEqual(before, [p.read_bytes() for p in pair])


if __name__ == "__main__":
    unittest.main()
