"""Regression evidence for the public V9 generation and display contracts.

Fixtures identify source values, never old batch positions. No fixture claims
native-language approval or that a synthetic house/road is a real address.
"""
from collections import Counter
from contextlib import redirect_stderr, redirect_stdout
from dataclasses import replace
import hashlib
import io
import json
from pathlib import Path
import random
import re
import shutil
import sys
import tempfile
import unicodedata
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import thai_generator_v9 as g  # Frozen V9 contracts; public V10 has its own suite.
import thai_generator_v9 as core
import thai_address_profiles_v9 as a
import thai_data_quality_v2 as q
import thai_name_policy_v2 as names
import thai_legacy as old
import thai_language_review as review


QUARANTINED_GIVEN = (
    ("มิ่งขวันางสาว", "female_names_th.txt", 3165),
    ("ณัฐชานางสาว", "male_names_th.txt", 1616),
    ("ธรรมนูนางสาว", "male_names_th.txt", 2342),
    ("มนูนางสาว", "male_names_th.txt", 4339),
    ("ศรันางสาว", "male_names_th.txt", 5398),
)
REPEATED_BAN = (
    ("720502", 2, "บ้านบ้านกร่าง"),
    ("770305", 8, "บ้านบ้านคอกม้า"),
    ("640706", 3, "บ้านบ้านจั่น"),
    ("380404", 1, "บ้านบ้านต้อง"),
    ("571403", 3, "บ้านบ้านทุ่ง"),
    ("310108", 13, "บ้านบ้านทุ่งสว่าง"),
    ("620703", 11, "บ้านบ้านบึงม่วง"),
    ("560805", 7, "บ้านบ้านปัว"),
    ("190208", 2, "บ้านบ้านป่าเหนือ"),
    ("411108", 2, "บ้านบ้านผึ้ง"),
    ("141101", 8, "บ้านบ้านสร้าง"),
    ("360701", 10, "บ้านบ้านหลุง"),
    ("401101", 7, "บ้านบ้านหัวขัว"),
    ("500204", 5, "บ้านบ้านฮ่อน"),
    ("260406", 4, "บ้านบ้านเกาะล่าง"),
    ("360704", 8, "บ้านบ้านเก่า"),
    ("180501", 9, "บ้านบ้านแขก (โคกหม้อ)"),
    ("500206", 4, "บ้านบ้านแปะ"),
    ("700808", 3, "บ้านบ้านโป่ง"),
    ("820201", 2, "บ้านบ้านใหญ่"),
    ("760515", 4, "บ้านบ้านใหม่"),
    ("940311", 4, "บ้านบ้านใหม่ (ทุ่งโพธิ์)"),
    ("900607", 3, "บ้านบ้านไร่ - บ้านนา"),
)
SPACED_LABELS = (
    ("801701", 7, "บ้านควนประ  (ไร่ยาว)", "บ้านควนประ (ไร่ยาว)"),
    ("801701", 5, "บ้านคอกช้าง  (ยูงงาม)", "บ้านคอกช้าง (ยูงงาม)"),
    ("430501", 2, "บ้านจอมนาง  ส.", "บ้านจอมนาง ส."),
    ("801801", 9, "บ้านถ้ำทอง  (หน้าถ้ำ)", "บ้านถ้ำทอง (หน้าถ้ำ)"),
    ("801607", 1, "บ้านบางนบ  (ปากพรุ)", "บ้านบางนบ (ปากพรุ)"),
)


class ThaiRevisionV9Tests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.ctx = g._default_generation_context()
        cls.records, cls.seed = g.generate_records(
            total=10000, seed=42, location_catalog=cls.ctx.location_catalog,
            name_corpus=cls.ctx.name_corpus, village_catalog=cls.ctx.village_catalog)
        cls.small, _ = g.generate_records(
            total=7, seed=42, location_catalog=cls.ctx.location_catalog,
            name_corpus=cls.ctx.name_corpus, village_catalog=cls.ctx.village_catalog)

    def render(self, record, profile="natural", digits="ascii"):
        return g.format_address1(record.address_metadata, record.location,
                                 address_profile=profile, numeric_style=digits)

    def test_public_defaults_and_exact_seven_line_contract(self):
        self.assertEqual("thai-synthetic-v9", g.GENERATOR_VERSION)
        cfg = g.GenerationConfig()
        self.assertEqual(("natural", "coverage_first", "thai", 1, 0),
                         (cfg.address_profile, cfg.location_policy, cfg.numeric_style,
                          cfg.surname_min_codepoints, cfg.three_token_percent))
        self.assertEqual("thai-address-components-v9.0", cfg.address_model)
        args = g.build_argument_parser().parse_args([])
        self.assertEqual(10000, args.count)
        self.assertEqual("UZBEKISTAN.txt", args.output.name)
        self.assertEqual("address_pattern_log.txt", args.provenance_output.name)
        for r in self.records:
            lines = r.to_lines()
            self.assertEqual(7, len(lines))
            self.assertTrue(all(isinstance(s, str) and s.strip() for s in lines))
            self.assertEqual("Thailand", lines[0])
            self.assertEqual(r.given_name + " " + r.family_name, lines[1])
            self.assertEqual([r.given_name, r.family_name], lines[1].split(" "))
            self.assertEqual(r.location.province_th, lines[2])
            self.assertEqual(r.location.district_th, lines[3])
            prefix = "แขวง" if r.location.province_code == "10" else "ตำบล"
            self.assertEqual(prefix + r.location.subdistrict_th, lines[5])
            self.assertEqual(r.location.postal_code, lines[6])
            self.assertRegex(lines[6], r"^[0-9]{5}$")
            g.validate_rendered_record_lines(lines, numeric_style="thai")

    def test_source_pinned_five_exclusions_and_positive_controls(self):
        corpus = self.ctx.name_corpus
        self.assertEqual((11832, 9805), (len(corpus.first_names), len(corpus.surnames)))
        self.assertEqual(11837, len(old.load_name_corpus().first_names))
        self.assertEqual(9, len(corpus.exact_two_token_surnames))
        for token, filename, number in QUARANTINED_GIVEN:
            with self.subTest(token=token):
                raw = (ROOT / "data/thai_names" / filename).read_text(encoding="utf-8-sig").splitlines()
                self.assertEqual(token, raw[number - 1])
                self.assertNotIn(token, corpus.first_names)
                self.assertFalse(any(r.given_name == token for r in self.records))
        self.assertIn("ธนายุทธ", corpus.first_names)
        for token in ("นายณัฐ", "ทนายเสือธนพล"):
            self.assertIn(token, corpus.first_names)
        self.assertTrue(any(x.endswith("นาย") for x in corpus.first_names))
        self.assertNotIn("หาเเก้ว", corpus.surnames)
        long_source = next(x for x in corpus.surnames
                           if len(unicodedata.normalize("NFC", x)) > 10
                           and old.count_thai_consonants(x) <= 10)
        self.assertIn(long_source, g.long_surname_pool(corpus))
        schedule = old.build_name_schedule(1, random.Random(42),
                                          replace(corpus, surnames=(long_source,)),
                                          surname_min_codepoints=1)
        self.assertEqual(long_source, schedule[0][2])

    def test_versioned_decisions_are_specific_and_source_checksum_is_enforced(self):
        decisions = names.load_decisions()
        quarantine = [row for row in decisions if row["role"] == "given_name"
                      and row["decision"] == "quarantine_pending_language_review"]
        pending = [row for row in decisions if row["role"] == "given_name"
                   and row["decision"] == "needs_source_check"]
        self.assertEqual({x[0] for x in QUARANTINED_GIVEN}, {row["token"] for row in quarantine})
        self.assertEqual(72, len(pending))
        self.assertEqual((), names.review_flags("ธนายุทธ"))
        for row in pending:
            self.assertIn(row["token"], self.ctx.name_corpus.first_names)
            self.assertTrue(names.review_flags(row["token"]))
            self.assertIs(row["language_reviewed"], False)
        used_pending = [(i, r) for i, r in enumerate(self.records, 1) if names.review_flags(r.given_name)]
        self.assertTrue(used_pending)
        for sequence, record in used_pending:
            row = core._provenance_entry(record, sequence, self.ctx)["name"]
            self.assertEqual(names.review_flags(record.given_name), row["given_name_review_flags"])
            self.assertIs(row["language_reviewed"], False)
            self.assertIs(row["legal_name_verified"], False)
        for token, _, _ in QUARANTINED_GIVEN:
            corrupt = replace(self.ctx.name_corpus, first_names=self.ctx.name_corpus.first_names + (token,))
            with self.subTest(token=token), self.assertRaises(g.GenerationError):
                g.generate_records(total=1, seed=42, name_corpus=corrupt)
        with tempfile.TemporaryDirectory() as temp:
            for filename in ("curation_v2.json", "male_names_th.txt"):
                folder = Path(temp) / filename.replace(".", "_")
                shutil.copytree(ROOT / "data/thai_names", folder)
                target = folder / filename
                target.write_bytes(target.read_bytes() + b"\n")
                with self.subTest(corrupted=filename), self.assertRaises(g.GenerationError):
                    g.load_name_corpus(folder)

    def test_balanced_name_cycles_and_threshold_14(self):
        counts = Counter(r.family_name for r in self.records)
        self.assertEqual(10000, len({r.given_name for r in self.records}))
        self.assertEqual(10000, len({r.name for r in self.records}))
        self.assertEqual({1: 9610, 2: 195}, dict(Counter(counts.values())))
        self.assertEqual({2: 10000}, dict(Counter(len(r.name.split(" ")) for r in self.records)))
        self.assertEqual(435, len(g.long_surname_pool(self.ctx.name_corpus, 14)))
        schedule = old.build_name_schedule(10000, random.Random(42), self.ctx.name_corpus,
                                          surname_min_codepoints=14)
        repeats = Counter(x[2] for x in schedule)
        self.assertEqual(435, len(repeats))
        self.assertEqual({22, 23}, set(repeats.values()))
        with self.assertRaises(g.GenerationError):
            g.long_surname_pool(self.ctx.name_corpus, 999)
        with self.assertRaises(g.GenerationError):
            g.generate_records(total=1, seed=42, three_token_percent=1)

    def test_exact_village_fixture_decisions_keep_raw_relations(self):
        for code, moo, raw in REPEATED_BAN:
            with self.subTest(source=code + str(moo).zfill(2)):
                decision = q.curate_village_label(code, moo, raw)
                self.assertIsNone(decision.display_name)
                self.assertTrue(decision.reasons)
                v = self.ctx.village_catalog.relations[(code, moo)]
                self.assertEqual(raw, v.raw_source_label)
                self.assertEqual(code + str(moo).zfill(2), v.source_id)
                self.assertEqual(moo, v.moo_number)
                self.assertIsNone(v.display_name)
                loc = self.ctx.location_catalog.locations_by_subdistrict[code]
                c = a.generate_components(code, moo, random.Random(42))
                meta = g.AddressMetadata(c, v)
                for digits in ("thai", "ascii"):
                    line = g.format_address1(meta, loc, numeric_style=digits)
                    self.assertNotIn(raw, line)
                    numbers = re.findall(r"หมู่(?:ที่)?\s+([0-9๐-๙]+)", line)
                    self.assertEqual([str(moo)], [x.translate(old.THAI_TO_ASCII_DIGITS) for x in numbers])
        for code, moo, raw, wanted in SPACED_LABELS:
            with self.subTest(raw=raw):
                decision = q.curate_village_label(code, moo, raw)
                self.assertEqual(wanted, decision.display_name)
                v = self.ctx.village_catalog.relations[(code, moo)]
                self.assertEqual(raw, v.raw_source_label)
                self.assertEqual(wanted, v.display_name)
        for suffix in ("12", "๑๒"):
            decision = q.curate_village_label("130601", 12, "บ้านสามัคคี (หมู่ที่ " + suffix + ")")
            self.assertEqual("บ้านสามัคคี", decision.display_name)
        embedded = self.ctx.village_catalog.relations[("130601", 12)]
        self.assertEqual("13060112", embedded.source_id)
        self.assertEqual("บ้านสามัคคี (หมู่ที่ 12)", embedded.raw_source_label)
        self.assertEqual("บ้านสามัคคี", embedded.display_name)
        meta = g.AddressMetadata(a.generate_components("130601", 12, random.Random(42)), embedded)
        loc = self.ctx.location_catalog.locations_by_subdistrict["130601"]
        for profile in ("natural", "compact", "detailed"):
            for digits in ("ascii", "thai"):
                line = g.format_address1(meta, loc, address_profile=profile, numeric_style=digits)
                self.assertNotIn("(หมู่", line)
                number = re.findall(r"หมู่(?:ที่)?\s+([0-9๐-๙]+)", line)
                self.assertEqual(["12"], [x.translate(old.THAI_TO_ASCII_DIGITS) for x in number])
                if profile != "compact":
                    self.assertIn("บ้านสามัคคี", line)
        mismatch = q.curate_village_label("130601", 11, "บ้านสามัคคี (หมู่ที่ 12)")
        self.assertIsNone(mismatch.display_name)
        self.assertIn("embedded_moo_number_mismatch", mismatch.reasons)
        self.assertEqual("บ้านกลาง (เก่า)", q.curate_village_label("130601", 12, "บ้านกลาง (เก่า)").display_name)
        for raw in ("หมู่ที่ 12", "หมู่ ๑๒", "บ้านหมู่ที่ 12", "บ้าน หมู่ ๑๒"):
            self.assertIsNone(q.curate_village_label("130601", 12, raw).display_name)
        self.assertIsNone(q.curate_village_label("130301", 6, "หมูที่ 6").display_name)
        self.assertIsNone(q.curate_village_label("130601", 12, "บ้าน)กลาง(").display_name)

    def test_profile_and_digit_rendering_preserves_semantic_components(self):
        samples = [next(r for r in self.records if predicate(r)) for predicate in (
            lambda r: r.location.province_code == "10",
            lambda r: r.location.province_code != "10" and r.address_metadata.village is not None,
            lambda r: r.address_metadata.village is None,
            lambda r: "/" in r.address_metadata.components.house_number,
            lambda r: r.pattern == "apartment" and "-" in r.address_metadata.components.room,
        )]
        for r in samples:
            c = r.address_metadata.components
            semantic = r.address_key
            for profile in ("natural", "compact", "detailed"):
                with self.subTest(profile=profile, site=c.site_id):
                    before = random.getstate()
                    text = self.render(r, profile)
                    self.assertEqual(text, self.render(r, profile))
                    self.assertEqual(before, random.getstate())
                    thai = self.render(r, profile, "thai")
                    self.assertEqual(text, thai.translate(old.THAI_TO_ASCII_DIGITS))
                    self.assertIn(c.house_number, text)
                    self.assertEqual(semantic, r.address_key)
                    self.assertFalse(text.endswith(r.to_lines()[5]))
                    if c.road_name:
                        self.assertIn(c.road_name, text)
                    if c.soi_number is not None:
                        self.assertRegex(text, "ซอย\\s*" + str(c.soi_number) + r"(?:\D|$)")
                    if c.building_name:
                        self.assertIn(c.building_name, text)
                        self.assertIn(c.room, text)
                        self.assertRegex(text, "ชั้น\\s*" + str(c.floor) + r"(?:\D|$)")
                        if c.building_number is not None:
                            self.assertRegex(text, "อาคาร\\s*" + str(c.building_number) + r"(?:\D|$)")
                    if r.address_metadata.village is None:
                        self.assertNotRegex(text, r"หมู่(?:ที่)?\s+[0-9]")
                    else:
                        numbers = re.findall(r"หมู่(?:ที่)?\s+([0-9]+)", text)
                        self.assertEqual([str(r.address_metadata.village.moo_number)], numbers)
                    if profile == "compact":
                        self.assertTrue(text.startswith(c.house_number + " ") or text == c.house_number)
                    elif profile == "detailed":
                        self.assertTrue(text.startswith("บ้านเลขที่ " + c.house_number))

    def test_default_batch_has_real_rendering_and_road_diversity(self):
        normalized = lambda s: " ".join(unicodedata.normalize("NFC", s).split())
        self.assertGreaterEqual(len({normalized(s) for s in a.ROAD_NAMES}), 144)
        roads = {normalized(r.address_metadata.components.road_name) for r in self.records
                 if r.address_metadata.components.road_name}
        self.assertGreaterEqual(len(roads), 120)
        direct = prefixed = equal = copied_admin = 0
        for r in self.records:
            c = r.address_metadata.components
            natural = self.render(r)
            compact = self.render(r, "compact")
            detailed = self.render(r, "detailed")
            direct += natural.startswith(c.house_number)
            prefixed += natural.startswith("เลขที่ " + c.house_number)
            equal += natural == compact
            copied_admin += detailed.endswith(g.format_address2(r.location, "detailed"))
            for _, _, flagged_label in REPEATED_BAN:
                self.assertNotIn(flagged_label, natural)
            self.assertNotRegex(natural, r"\S {2,}\S")
        self.assertEqual(10000, direct + prefixed)
        self.assertGreater(direct, 100)
        self.assertGreater(prefixed, 100)
        self.assertLess(equal, 10000)
        self.assertEqual(0, copied_admin)
        self.assertEqual((77, 928, 7436), (
            len({r.location.province_code for r in self.records}),
            len({r.location.district_code for r in self.records}),
            len({r.location.subdistrict_code for r in self.records})))
        self.assertEqual(10000, len({r.address_key for r in self.records}))

    def test_distinct_rooms_in_same_site_have_distinct_identity(self):
        r = next(r for r in self.records if r.pattern == "apartment")
        c = r.address_metadata.components
        unit = 2 if c.unit_index == 1 else 1
        other = replace(c, unit_index=unit, room=a._room(c, c.floor, unit))
        self.assertEqual((), a.component_rejection_reasons(other, c.subdistrict_code, c.moo_number))
        self.assertNotEqual(a.semantic_key(c, c.subdistrict_code, c.moo_number),
                            a.semantic_key(other, c.subdistrict_code, c.moo_number))
        meta = replace(r.address_metadata, components=other)
        self.assertNotEqual(self.render(r), g.format_address1(meta, r.location, numeric_style="ascii"))

    def test_written_utf8_roundtrip_tampering_and_suffix(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            pair = root / "UZBEKISTAN.txt", root / "address_pattern_log.txt"
            g.save_queue(self.small, *pair, seed=42)
            lines = pair[0].read_text(encoding="utf-8").splitlines()
            raw = pair[1].read_text(encoding="utf-8").splitlines()
            self.assertEqual(49, len(lines))
            self.assertEqual(7, len(raw))
            self.assertEqual([r.to_lines() for r in self.small], [lines[i:i+7] for i in range(0, 49, 7)])
            for row, r in zip(map(json.loads, raw), self.small):
                self.assertEqual(r.location.subdistrict_code, row["location_code"])
                self.assertEqual(r.location.postal_code, row["location"]["postal_code"])
            g.validate_queue_pair(*pair, expected_total=7, semantic=True)
            changed = list(lines)
            changed[3] = "ผิดเขต"
            pair[0].write_text("\n".join(changed) + "\n", encoding="utf-8")
            with self.assertRaises(g.GenerationError):
                g.validate_queue_pair(*pair, expected_total=7, semantic=True)
            pair[0].write_text("\n".join(lines[14:]) + "\n", encoding="utf-8")
            pair[1].write_text("\n".join(raw[2:]) + "\n", encoding="utf-8")
            g.validate_queue_pair(*pair, expected_total=5, semantic=True)

    def test_check_only_and_controlled_errors_preserve_pair(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            pair = root / "q.txt", root / "p.jsonl"
            pair[0].write_bytes(b"existing queue\n")
            pair[1].write_bytes(b"existing provenance\n")
            before = [hashlib.sha256(p.read_bytes()).hexdigest() for p in pair]
            common = ["--count", "1", "--seed", "42", "--output", str(pair[0]),
                      "--provenance-output", str(pair[1])]
            for extra, code in ((["--check-only"], 0),
                                (["--three-token-percent", "1"], 1),
                                (["--surname-min-codepoints", "999"], 1)):
                with self.subTest(extra=extra), redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
                    self.assertEqual(code, g.main(common + extra))
                self.assertEqual(before, [hashlib.sha256(p.read_bytes()).hexdigest() for p in pair])

    def test_new_and_historical_sources_cannot_be_overwritten(self):
        names = {p.name for p in self.ctx.source_paths}
        for name in ("gen_thai.py", "thai_generator_v9.py", "thai_generator_v8.py", "thai_legacy.py",
                     "thai_address_profiles_v9.py", "thai_address_profiles.py", "thai_data_quality_v2.py",
                     "thai_data_quality.py", "thai_name_policy_v2.py"):
            self.assertIn(name, names)
        new_sources = [p for p in self.ctx.source_paths
                       if p.name in ("thai_generator_v9.py", "thai_name_policy_v2.py", "thai_data_quality_v2.py")
                       or p.suffix == ".json" and p.name not in {"thailand_geography.json", "thailand_admin_reference.json"}]
        with tempfile.TemporaryDirectory() as temp:
            for target in new_sources:
                before = target.read_bytes()
                with self.subTest(target=target.name), self.assertRaises(g.GenerationError):
                    g.save_queue(self.small, target, Path(temp) / "p.jsonl", seed=42)
                self.assertEqual(before, target.read_bytes())
                self.assertFalse((Path(temp) / "p.jsonl").exists())

    def test_native_review_contains_exact_new_strings_and_pending_decisions(self):
        packet = review.build_review_packet(self.small, 42, self.ctx)
        self.assertEqual("thai-synthetic-v9", packet["batch"]["generator_version"])
        self.assertEqual(hashlib.sha256("".join("\n".join(r.to_lines()) + "\n" for r in self.small).encode()).hexdigest(),
                         packet["batch"]["seven_line_payload_sha256"])
        address_subjects = [s for s in packet["subjects"] if s["kind"] == "address_lines"]
        self.assertEqual({r.address1 for r in self.small}, {s["content"]["address1"] for s in address_subjects})
        self.assertEqual({r.to_lines()[5] for r in self.small}, {s["content"]["address2_th"] for s in address_subjects})
        self.assertTrue(all(s["review"]["decision"] == "pending" for s in packet["subjects"]))
        self.assertIsNone(packet["reviewer"])


if __name__ == "__main__":
    unittest.main()
