"""Long address presentation preserves source geography and synthetic components."""
from collections import Counter
from contextlib import redirect_stderr, redirect_stdout
from dataclasses import asdict
import hashlib
import io
import json
from pathlib import Path
import random
import re
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import thai_generator_v13 as g  # Frozen V13 verbose fields; public V14 separates form fields.
import thai_generator_v13 as core
import thai_address_profiles_v13 as address
import thai_generator_v11 as v11
import thai_generator_v12 as v12
import thai_language_review_v13 as review
import thai_legacy as legacy


class ThaiV13LongAddressTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.ctx = g._default_generation_context()
        cls.records, cls.seed = g.generate_records(total=10000, seed=42,
            location_catalog=cls.ctx.location_catalog, name_corpus=cls.ctx.name_corpus,
            village_catalog=cls.ctx.village_catalog)
        cls.small, _ = g.generate_records(total=17, seed=42,
            location_catalog=cls.ctx.location_catalog, name_corpus=cls.ctx.name_corpus,
            village_catalog=cls.ctx.village_catalog)

    def generate(self, **kwargs):
        return g.generate_records(total=17, seed=42,
            location_catalog=self.ctx.location_catalog, name_corpus=self.ctx.name_corpus,
            village_catalog=self.ctx.village_catalog, **kwargs)[0]

    def ascii_address1(self, r, profile="detailed"):
        return g.format_address1(r.address_metadata, r.location, address_profile=profile, numeric_style="ascii")

    def test_defaults_select_versioned_long_presentation_with_nationwide_scope(self):
        self.assertEqual("thai-synthetic-v13", g.GENERATOR_VERSION)
        self.assertEqual("detailed", g.GenerationConfig().address_profile)
        self.assertEqual("detailed", g.build_argument_parser().parse_args([]).address_profile)
        self.assertEqual("thai-address-presentation-v13-long-v1", address.PRESENTATION_VERSION)
        self.assertIn(address.PRESENTATION_VERSION, g.GenerationConfig().to_dict().values())
        self.assertEqual(v11.GenerationConfig().address_model, g.GenerationConfig().address_model)
        self.assertEqual((77, 928, 7436), (
            len({r.location.province_code for r in self.records}),
            len({r.location.district_code for r in self.records}),
            len({r.location.subdistrict_code for r in self.records})))
        self.assertEqual(10000, len({r.address_key for r in self.records}))
        self.assertEqual(10000, len({r.name for r in self.records}))
        self.assertEqual(10000, len({r.identity_name for r in self.records}))
        self.assertEqual({2: 5000, 3: 5000}, dict(Counter(len(r.name.split(" ")) for r in self.records)))

    def test_every_default_address_line_is_longer_than_same_component_v11_natural(self):
        lengths1, lengths2 = [], []
        for r in self.records:
            old_meta = v11.AddressMetadata(r.address_metadata.components, r.address_metadata.village)
            old1 = v11.format_address1(old_meta, r.location, address_profile="natural", numeric_style="thai")
            old2 = v11.format_address2(r.location, "natural")
            lines = r.to_lines()
            self.assertGreater(len(lines[4]), len(old1))
            self.assertGreater(len(lines[5]), len(old2))
            self.assertFalse(lines[4].endswith(lines[5]))
            self.assertNotIn(lines[5], lines[4])
            self.assertEqual("Thailand", lines[0])
            self.assertEqual(r.name, lines[1])
            self.assertEqual(r.location.province_th, lines[2])
            self.assertEqual(r.location.district_th, lines[3])
            self.assertEqual(r.location.postal_code, lines[6])
            self.assertRegex(lines[6], r"^[0-9]{5}$")
            g.validate_rendered_record_lines(lines, numeric_style="thai")
            lengths1.append(len(lines[4]))
            lengths2.append(len(lines[5]))
        stats = g.statistics(self.records, self.ctx)
        for key, values in (("address1_length", lengths1), ("address2_length", lengths2)):
            self.assertEqual(min(values), stats[key]["min"])
            self.assertEqual(max(values), stats[key]["max"])
            self.assertAlmostEqual(sum(values) / len(values), stats[key]["mean"])

    def test_detailed_admin_line_uses_only_same_catalog_row_and_correct_digits(self):
        samples = [next(r for r in self.records if r.location.province_code == "10"),
                   next(r for r in self.records if r.location.province_code != "10")]
        for r in samples:
            loc = self.ctx.location_catalog.locations_by_subdistrict[r.location.subdistrict_code]
            self.assertEqual(loc, r.location)
            ascii_text = g.format_address2(loc, "detailed", numeric_style="ascii")
            thai_text = g.format_address2(loc, "detailed", numeric_style="thai")
            self.assertEqual(ascii_text, thai_text.translate(legacy.THAI_TO_ASCII_DIGITS))
            self.assertIn(loc.subdistrict_th, ascii_text)
            self.assertIn(loc.district_th, ascii_text)
            self.assertIn(loc.province_th, ascii_text)
            self.assertIn("รหัสไปรษณีย์", ascii_text)
            self.assertIn(loc.postal_code, ascii_text)
            self.assertIn("ประเทศไทย", ascii_text)
            self.assertIn(loc.postal_code.translate(legacy.ASCII_TO_THAI_DIGITS), thai_text)
            self.assertEqual(loc.postal_code, r.to_lines()[6])
            if loc.province_code == "10":
                self.assertIn("แขวง", ascii_text)
                self.assertIn("เขต", ascii_text)
                self.assertNotIn("จังหวัด", ascii_text)
            else:
                self.assertIn("ตำบล", ascii_text)
                self.assertIn("อำเภอ", ascii_text)
                self.assertIn("จังหวัด", ascii_text)

    def test_detailed_component_labels_preserve_slash_rooms_buildings_and_geometry(self):
        samples = [next(r for r in self.records if predicate(r)) for predicate in (
            lambda r: "/" in r.address_metadata.components.house_number,
            lambda r: r.pattern == "apartment" and "-" in r.address_metadata.components.room,
            lambda r: r.address_metadata.components.site_model == "low_rise_apartment",
            lambda r: r.address_metadata.components.project_name is not None,
            lambda r: r.address_metadata.village is not None,
            lambda r: r.address_metadata.village is None,
        )]
        for r in samples:
            c = r.address_metadata.components
            text = self.ascii_address1(r)
            self.assertTrue(text.startswith("บ้านเลขที่ " + c.house_number))
            self.assertIn(c.house_number, text)
            if c.project_name:
                self.assertIn("โครงการหมู่บ้านจัดสรร", text)
                self.assertIn(c.project_name, text)
            if c.building_name:
                self.assertIn("อาคารอพาร์ตเมนต์พักอาศัย" if c.site_model == "low_rise_apartment"
                              else "อาคารชุดคอนโดมิเนียม", text)
                self.assertIn(c.building_name, text)
                self.assertIn("ห้องเลขที่", text)
                self.assertIn(c.room, text)
                self.assertIn("ชั้นที่", text)
                self.assertIn("จากทั้งหมด", text)
                self.assertRegex(text, r"ชั้นที่\s*" + str(c.floor) + r"(?:\D|$)")
                self.assertRegex(text, r"จากทั้งหมด\s*" + str(c.total_floors) + r"(?:\D|$)")
                if c.building_number is not None:
                    self.assertRegex(text, r"อาคารหมายเลข\s*" + str(c.building_number) + r"(?:\D|$)")
            if c.soi_number is not None:
                self.assertRegex(text, r"ซอยหมายเลข\s*" + str(c.soi_number) + r"(?:\D|$)")
            if c.road_name:
                self.assertIn(c.road_name, text)
            moo = re.findall(r"หมู่(?:ที่)?\s+([0-9]+)", text)
            self.assertEqual([] if r.address_metadata.village is None else [str(r.address_metadata.village.moo_number)], moo)
            if r.address_metadata.village is None:
                self.assertNotIn("หมู่ที่", text)

    def test_hidden_source_village_stays_hidden_and_moo_relation_appears_once(self):
        village = self.ctx.village_catalog.relations[("720502", 2)]
        self.assertEqual("บ้านบ้านกร่าง", village.raw_source_label)
        self.assertIsNone(village.display_name)
        loc = self.ctx.location_catalog.locations_by_subdistrict["720502"]
        comp = address.generate_components("720502", 2, random.Random(42))
        meta = g.AddressMetadata(comp, village)
        text = g.format_address1(meta, loc, address_profile="detailed", numeric_style="ascii")
        self.assertNotIn(village.raw_source_label, text)
        self.assertEqual(["2"], re.findall(r"หมู่(?:ที่)?\s+([0-9]+)", text))

    def test_rendering_is_pure_and_both_lines_follow_numeric_style(self):
        for r in self.small:
            before = random.getstate()
            first = self.ascii_address1(r)
            self.assertEqual(first, self.ascii_address1(r))
            self.assertEqual(first, g.format_address1(r.address_metadata, r.location,
                address_profile="detailed", numeric_style="thai").translate(legacy.THAI_TO_ASCII_DIGITS))
            a2 = g.format_address2(r.location, "detailed", numeric_style="ascii")
            self.assertEqual(a2, g.format_address2(r.location, "detailed", numeric_style="thai").translate(legacy.THAI_TO_ASCII_DIGITS))
            self.assertEqual(before, random.getstate())
        ascii_records = self.generate(numeric_style="ascii")
        for thai, ascii_record in zip(self.small, ascii_records):
            self.assertEqual(thai.address_key, ascii_record.address_key)
            self.assertEqual(thai.to_lines()[4].translate(legacy.THAI_TO_ASCII_DIGITS), ascii_record.to_lines()[4])
            self.assertEqual(thai.to_lines()[5].translate(legacy.THAI_TO_ASCII_DIGITS), ascii_record.to_lines()[5])
            self.assertEqual(thai.to_lines()[6], ascii_record.to_lines()[6])
            g.validate_rendered_record_lines(ascii_record.to_lines(), numeric_style="ascii")

    def test_names_locations_components_keys_and_short_profiles_remain_v11_compatible(self):
        old, _ = v11.generate_records(total=17, seed=42)
        self.assertEqual([r.name for r in old], [r.name for r in self.small])
        self.assertEqual([r.location for r in old], [r.location for r in self.small])
        self.assertEqual([asdict(r.address_metadata) for r in old], [asdict(r.address_metadata) for r in self.small])
        self.assertEqual([r.address_key for r in old], [r.address_key for r in self.small])
        for profile in ("natural", "compact"):
            new = self.generate(address_profile=profile)
            previous, _ = v11.generate_records(total=17, seed=42, address_profile=profile)
            self.assertEqual([r.to_lines() for r in previous], [r.to_lines() for r in new])
            self.assertEqual([r.address_key for r in self.small], [r.address_key for r in new])

    def test_new_queue_roundtrip_suffix_repeat_and_semantic_field_tampering(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            pair = root / "queue.txt", root / "provenance.jsonl"
            g.save_queue(self.small, *pair, seed=42)
            lines = pair[0].read_text(encoding="utf8").splitlines()
            raw = pair[1].read_text(encoding="utf8").splitlines()
            self.assertEqual(119, len(lines))
            self.assertEqual(17, len(raw))
            g.validate_queue_pair(*pair, expected_total=17, semantic=True)
            repeat = root / "repeat.txt", root / "repeat.jsonl"
            g.save_queue(self.generate(), *repeat, seed=42)
            self.assertEqual([hashlib.sha256(p.read_bytes()).hexdigest() for p in pair],
                             [hashlib.sha256(p.read_bytes()).hexdigest() for p in repeat])
            for index, value in ((1, "นาย " + lines[1]), (4, lines[4] + " ห้องเลขที่ ๙๙๙"),
                                 (5, lines[5] + " ตำบลปลอม"), (6, "00000")):
                changed = list(lines)
                changed[index] = value
                payloads = [json.loads(s) for s in raw]
                payloads[0]["block_sha256"] = g.address_block_sha256(changed[:7])
                pair[0].write_text("\n".join(changed) + "\n", encoding="utf8")
                pair[1].write_text("".join(json.dumps(p, ensure_ascii=False, sort_keys=True) + "\n" for p in payloads), encoding="utf8")
                with self.subTest(field=index), self.assertRaises(g.GenerationError):
                    g.validate_queue_pair(*pair, expected_total=17, semantic=True)
            pair[0].write_text("\n".join(lines[21:]) + "\n", encoding="utf8")
            pair[1].write_text("\n".join(raw[3:]) + "\n", encoding="utf8")
            g.validate_queue_pair(*pair, expected_total=14, semantic=True)

    def test_old_nationwide_and_restricted_queue_semantics_remain_readable(self):
        for module in (v11, v12):
            records, seed = module.generate_records(total=17, seed=42)
            with self.subTest(version=module.GENERATOR_VERSION), tempfile.TemporaryDirectory() as temp:
                pair = Path(temp) / "old.txt", Path(temp) / "old.jsonl"
                module.save_queue(records, *pair, seed=seed)
                before = [p.read_bytes() for p in pair]
                g.validate_queue_pair(*pair, expected_total=17, semantic=True)
                self.assertEqual(before, [p.read_bytes() for p in pair])
                lines = pair[0].read_text(encoding="utf8").splitlines()
                rows = pair[1].read_text(encoding="utf8").splitlines()
                pair[0].write_text("\n".join(lines[21:]) + "\n", encoding="utf8")
                pair[1].write_text("\n".join(rows[3:]) + "\n", encoding="utf8")
                g.validate_queue_pair(*pair, expected_total=14, semantic=True)

    def test_review_exact_long_lines_pending_source_protection_and_check_only(self):
        packet = review.build_review_packet(self.small, 42, self.ctx)
        self.assertEqual("thai-synthetic-v13", packet["batch"]["generator_version"])
        subjects = [s["content"] for s in packet["subjects"] if s["kind"] == "address_lines"]
        self.assertEqual({r.to_lines()[4] for r in self.small}, {s["address1"] for s in subjects})
        self.assertEqual({r.to_lines()[5] for r in self.small}, {s["address2_th"] for s in subjects})
        self.assertTrue(all(s["review"]["decision"] == "pending" for s in packet["subjects"]))
        self.assertIsNone(packet["reviewer"])
        with tempfile.TemporaryDirectory() as temp:
            names = {p.name for p in self.ctx.source_paths}
            for filename in ("thai_generator_v13.py", "thai_address_profiles_v13.py", "thai_language_review_v13.py",
                             "thai_address_profiles_v9.py", "thai_generator_v11.py", "thai_generator_v12.py"):
                self.assertIn(filename, names)
                source = ROOT / filename
                before = source.read_bytes()
                with self.subTest(source=filename), self.assertRaises(g.GenerationError):
                    g.save_queue(self.small, source, Path(temp) / "protected.jsonl", seed=42)
                self.assertEqual(before, source.read_bytes())
            pair = Path(temp) / "q.txt", Path(temp) / "p.jsonl"
            pair[0].write_bytes(b"old queue\n")
            pair[1].write_bytes(b"old provenance\n")
            before = [p.read_bytes() for p in pair]
            with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
                self.assertEqual(0, g.main(["--count", "7", "--seed", "42", "--check-only",
                    "--output", str(pair[0]), "--provenance-output", str(pair[1])]))
            self.assertEqual(before, [p.read_bytes() for p in pair])


if __name__ == "__main__":
    unittest.main()
