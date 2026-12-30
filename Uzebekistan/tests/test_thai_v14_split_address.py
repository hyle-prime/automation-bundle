"""Two address fields partition existing components without repeated form fields."""
from collections import Counter
from contextlib import redirect_stderr, redirect_stdout
from dataclasses import asdict, replace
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

import thai_generator_v14 as g  # Frozen mixed-name V14; public V15 is strictly two words.
import thai_generator_v14 as core
import thai_address_profiles_v14 as address
import thai_address_profiles_v9 as base
import thai_generator_v13 as v13
import thai_language_review_v14 as review
import thai_legacy as legacy


def expected_fields(metadata, location, profile="detailed", numeric_style="ascii"):
    """Assemble only the fields authorized for each line, from original metadata."""
    c, v = metadata.components, metadata.village
    if profile == "detailed":
        prefix = "บ้านเลขที่ "
    elif profile == "compact" or base.natural_opening(c) == "direct":
        prefix = ""
    else:
        prefix = "เลขที่ "
    first = [prefix + c.house_number]
    if v is not None:
        first.append(("หมู่ " if profile == "compact" else "หมู่ที่ ") + str(v.moo_number))
        if v.display_name and profile != "compact":
            first.append(v.display_name)
    if c.soi_number is not None:
        first.append("ซอย " + str(c.soi_number))
    if c.road_name:
        first.append("ถนน" + c.road_name + (" " + str(c.road_number) if c.road_number is not None else ""))
    second = []
    if c.project_name:
        second.append("โครงการ" + c.project_name)
    if c.building_name:
        label = "อาคาร" if profile == "compact" else "อพาร์ตเมนต์" if c.site_model == "low_rise_apartment" else "คอนโดมิเนียม"
        second.append(label + c.building_name)
        if c.building_number is not None:
            second.append("อาคาร " + str(c.building_number))
        second.extend(("ชั้น " + str(c.floor), "ห้อง " + c.room))
    second.append(("แขวง" if location.province_code == "10" else "ตำบล") + location.subdistrict_th)
    values = " ".join(first), " ".join(second)
    table = legacy.ASCII_TO_THAI_DIGITS if numeric_style == "thai" else legacy.THAI_TO_ASCII_DIGITS
    return tuple(s.translate(table) for s in values)


class ThaiV14SplitAddressTests(unittest.TestCase):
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

    def test_public_defaults_nationwide_coverage_name_layouts_and_component_identity(self):
        self.assertEqual("thai-synthetic-v14", g.GENERATOR_VERSION)
        self.assertEqual("detailed", g.GenerationConfig().address_profile)
        self.assertEqual("detailed", g.build_argument_parser().parse_args([]).address_profile)
        self.assertIn(address.PRESENTATION_VERSION, g.GenerationConfig().to_dict().values())
        self.assertEqual((77, 928, 7436), (
            len({r.location.province_code for r in self.records}),
            len({r.location.district_code for r in self.records}),
            len({r.location.subdistrict_code for r in self.records})))
        self.assertEqual(10000, len({r.address_key for r in self.records}))
        self.assertEqual(10000, len({r.name for r in self.records}))
        self.assertEqual(10000, len({r.identity_name for r in self.records}))
        self.assertEqual({"two_word": 5000, "title_given_family": 2250,
                          "given_middle_family": 2250, "given_compound_family": 500},
                         dict(Counter(r.name_layout for r in self.records)))

    def test_every_default_record_partitions_metadata_exactly_between_two_fields(self):
        visible = set()
        for r in self.records:
            lines = r.to_lines()
            expected = expected_fields(r.address_metadata, r.location, numeric_style="thai")
            self.assertEqual(expected, tuple(lines[4:6]))
            self.assertEqual(7, len(lines))
            self.assertEqual("Thailand", lines[0])
            self.assertEqual([r.name, r.location.province_th, r.location.district_th], lines[1:4])
            self.assertEqual(r.location.postal_code, lines[6])
            self.assertRegex(lines[6], r"^[0-9]{5}$")
            self.assertTrue(all(value and value.strip() for value in lines))
            for text in lines[4:6]:
                self.assertNotIn("รหัสไปรษณีย์", text)
                self.assertNotIn("ประเทศไทย", text)
                self.assertNotRegex(text, r"(?:^| )จังหวัด")
                self.assertNotRegex(text, r"(?:^| )อำเภอ")
                self.assertNotIn("จากทั้งหมด", text)
                self.assertNotIn("โครงการหมู่บ้านจัดสรร", text)
            key = (r.location.subdistrict_code, *lines[4:6])
            self.assertNotIn(key, visible)
            visible.add(key)
            g.validate_rendered_record_lines(lines, numeric_style="thai")

    def test_all_profiles_and_both_digit_styles_follow_same_field_partition(self):
        for profile in ("natural", "compact", "detailed"):
            for digits in ("ascii", "thai"):
                records = self.generate(address_profile=profile, numeric_style=digits)
                with self.subTest(profile=profile, digits=digits):
                    self.assertEqual([r.name for r in self.small], [r.name for r in records])
                    self.assertEqual([r.address_key for r in self.small], [r.address_key for r in records])
                    for r in records:
                        self.assertEqual(expected_fields(r.address_metadata, r.location, profile, digits), tuple(r.to_lines()[4:6]))
                        self.assertEqual(r.location.postal_code, r.to_lines()[6])
                        g.validate_rendered_record_lines(r.to_lines(), numeric_style=digits)

    def test_apartments_with_same_address1_but_different_room_are_both_valid(self):
        r = next(r for r in self.records if r.pattern == "apartment")
        c = r.address_metadata.components
        other_unit = 2 if c.unit_index == 1 else 1
        other_components = replace(c, unit_index=other_unit, room=base._room(c, c.floor, other_unit))
        self.assertEqual((), base.component_rejection_reasons(other_components, c.subdistrict_code, c.moo_number))
        meta = g.AddressMetadata(other_components, r.address_metadata.village)
        name_source = next(x for x in self.records if x.identity_name != r.identity_name)
        other = replace(name_source, location=r.location, address_metadata=meta,
            address1=g.format_address1(meta, r.location), validation=r.validation)
        self.assertEqual(r.address1, other.address1)
        self.assertNotEqual(r.to_lines()[5], other.to_lines()[5])
        self.assertNotEqual(r.address_key, other.address_key)
        self.assertNotEqual((r.location.subdistrict_code, *r.to_lines()[4:6]),
                            (other.location.subdistrict_code, *other.to_lines()[4:6]))
        g.validate_records([r, other], context=self.ctx)
        exact_address_duplicate = replace(other, address_metadata=r.address_metadata, address1=r.address1)
        with self.assertRaises(g.GenerationError):
            g.validate_records([r, exact_address_duplicate], context=self.ctx)

    def test_house_slash_room_dash_and_simple_house_address2_preserve_metadata(self):
        slash = next(r for r in self.records if "/" in r.address_metadata.components.house_number)
        room = next(r for r in self.records if r.pattern == "apartment" and "-" in r.address_metadata.components.room)
        simple = next(r for r in self.records if r.pattern in ("house_road", "house_moo"))
        for r in (slash, room, simple):
            one = g.format_address1(r.address_metadata, r.location, numeric_style="ascii")
            two = g.format_address2(r.location, "detailed", metadata=r.address_metadata, numeric_style="ascii")
            self.assertIn(r.address_metadata.components.house_number, one)
            self.assertEqual(expected_fields(r.address_metadata, r.location), (one, two))
        self.assertIn(room.address_metadata.components.room, g.format_address2(room.location,
            metadata=room.address_metadata, numeric_style="ascii"))
        self.assertNotIn(room.address_metadata.components.room, g.format_address1(room.address_metadata,
            room.location, numeric_style="ascii"))
        subdistrict = ("แขวง" if simple.location.province_code == "10" else "ตำบล") + simple.location.subdistrict_th
        self.assertEqual(subdistrict, simple.to_lines()[5])
        self.assertEqual(subdistrict, g.format_address2(simple.location))
        self.assertEqual(("แขวง" if room.location.province_code == "10" else "ตำบล") + room.location.subdistrict_th,
                         g.format_address2(room.location))

    def test_curated_villages_moo_and_subdistrict_are_not_duplicated_between_lines(self):
        for code, moo, expected_visible in (("720502", 2, None), ("130601", 12, "บ้านสามัคคี")):
            village = self.ctx.village_catalog.relations[(code, moo)]
            self.assertEqual(expected_visible, village.display_name)
            location = self.ctx.location_catalog.locations_by_subdistrict[code]
            components = base.generate_components(code, moo, random.Random(42))
            meta = g.AddressMetadata(components, village)
            first, second = expected_fields(meta, location)
            self.assertEqual(first, g.format_address1(meta, location, numeric_style="ascii"))
            self.assertEqual(second, g.format_address2(location, metadata=meta, numeric_style="ascii"))
            self.assertEqual([str(moo)], re.findall(r"หมู่(?:ที่)?\s+([0-9]+)", first))
            self.assertNotRegex(second, r"หมู่(?:ที่)?\s+[0-9]")
            self.assertNotIn("ตำบล" + location.subdistrict_th, first)
            if expected_visible:
                self.assertIn(expected_visible, first)
                self.assertNotIn(expected_visible, second)
            else:
                self.assertNotIn(village.raw_source_label, first)
                self.assertNotIn(village.raw_source_label, second)
        no_moo = next(r for r in self.records if r.address_metadata.village is None)
        self.assertNotRegex(" ".join(no_moo.to_lines()[4:6]), r"หมู่(?:ที่)?\s+[0-9๐-๙]")

    def test_candidate_invalid_room_and_component_scope_are_rejected(self):
        r = next(r for r in self.records if r.pattern == "apartment")
        for component in (replace(r.address_metadata.components, room="999-99"),
                          replace(r.address_metadata.components, total_floors=99),
                          replace(r.address_metadata.components, subdistrict_code="999999")):
            bad = replace(r.address_metadata, components=component)
            with self.subTest(component=component):
                self.assertTrue(g.candidate_hard_rejection_reasons(r.location, bad, self.ctx.village_catalog))
                with self.assertRaises(g.GenerationError):
                    g.format_address2(r.location, metadata=bad)

    def test_new_presentation_keeps_v13_names_locations_components_and_semantic_keys(self):
        old, _ = v13.generate_records(total=17, seed=42)
        self.assertEqual([r.name for r in old], [r.name for r in self.small])
        self.assertEqual([r.location for r in old], [r.location for r in self.small])
        self.assertEqual([asdict(r.address_metadata) for r in old], [asdict(r.address_metadata) for r in self.small])
        self.assertEqual([r.address_key for r in old], [r.address_key for r in self.small])
        for r in self.small:
            before = random.getstate()
            first = g.format_address1(r.address_metadata, r.location)
            second = g.format_address2(r.location, metadata=r.address_metadata)
            self.assertEqual(first, g.format_address1(r.address_metadata, r.location))
            self.assertEqual(second, g.format_address2(r.location, metadata=r.address_metadata))
            self.assertEqual(before, random.getstate())

    def test_roundtrip_replay_suffix_and_address2_tamper_with_matching_block_hash(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            pair = root / "queue.txt", root / "provenance.jsonl"
            g.save_queue(self.small, *pair, seed=42)
            lines = pair[0].read_text(encoding="utf8").splitlines()
            raw = pair[1].read_text(encoding="utf8").splitlines()
            self.assertEqual(119, len(lines))
            self.assertEqual(17, len(raw))
            self.assertEqual([r.to_lines() for r in self.small], [lines[i:i + 7] for i in range(0, 119, 7)])
            g.validate_queue_pair(*pair, expected_total=17, semantic=True)
            repeated = root / "repeat.txt", root / "repeat.jsonl"
            g.save_queue(self.generate(), *repeated, seed=42)
            self.assertEqual([hashlib.sha256(p.read_bytes()).hexdigest() for p in pair],
                             [hashlib.sha256(p.read_bytes()).hexdigest() for p in repeated])
            changed = list(lines)
            changed[5] += " ห้อง ๙๙๙"
            payloads = [json.loads(row) for row in raw]
            payloads[0]["block_sha256"] = g.address_block_sha256(changed[:7])
            pair[0].write_text("\n".join(changed) + "\n", encoding="utf8")
            pair[1].write_text("".join(json.dumps(p, ensure_ascii=False, sort_keys=True) + "\n" for p in payloads), encoding="utf8")
            with self.assertRaises(g.GenerationError):
                g.validate_queue_pair(*pair, expected_total=17, semantic=True)
            pair[0].write_text("\n".join(lines[21:]) + "\n", encoding="utf8")
            pair[1].write_text("\n".join(raw[3:]) + "\n", encoding="utf8")
            g.validate_queue_pair(*pair, expected_total=14, semantic=True)

    def test_v13_long_queue_full_and_suffix_are_read_under_original_rendering(self):
        records, seed = v13.generate_records(total=17, seed=42)
        with tempfile.TemporaryDirectory() as temp:
            pair = Path(temp) / "v13.txt", Path(temp) / "v13.jsonl"
            v13.save_queue(records, *pair, seed=seed)
            before = [p.read_bytes() for p in pair]
            g.validate_queue_pair(*pair, expected_total=17, semantic=True)
            self.assertEqual(before, [p.read_bytes() for p in pair])
            lines = pair[0].read_text(encoding="utf8").splitlines()
            rows = pair[1].read_text(encoding="utf8").splitlines()
            pair[0].write_text("\n".join(lines[21:]) + "\n", encoding="utf8")
            pair[1].write_text("\n".join(rows[3:]) + "\n", encoding="utf8")
            g.validate_queue_pair(*pair, expected_total=14, semantic=True)

    def test_native_review_exact_fields_pending_source_protection_and_check_only(self):
        packet = review.build_review_packet(self.small, 42, self.ctx)
        self.assertEqual("thai-synthetic-v14", packet["batch"]["generator_version"])
        addresses = [s["content"] for s in packet["subjects"] if s["kind"] == "address_lines"]
        self.assertEqual({r.address1 for r in self.small}, {s["address1"] for s in addresses})
        self.assertEqual({r.to_lines()[5] for r in self.small}, {s["address2_th"] for s in addresses})
        self.assertIsNone(packet["reviewer"])
        self.assertTrue(all(s["review"]["decision"] == "pending" for s in packet["subjects"]))
        with tempfile.TemporaryDirectory() as temp:
            names = {p.name for p in self.ctx.source_paths}
            for filename in ("thai_generator_v14.py", "thai_address_profiles_v14.py", "thai_language_review_v14.py",
                             "thai_generator_v13.py", "thai_address_profiles_v13.py", "thai_language_review_v13.py"):
                self.assertIn(filename, names)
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
                self.assertEqual(0, g.main(["--count", "7", "--seed", "42", "--check-only",
                    "--output", str(pair[0]), "--provenance-output", str(pair[1])]))
            self.assertEqual(before, [p.read_bytes() for p in pair])


if __name__ == "__main__":
    unittest.main()
