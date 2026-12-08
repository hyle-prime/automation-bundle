import dataclasses
from collections import Counter
import hashlib
import json
import random
import re
import unittest

import thai_address_profiles as profiles


class AddressProfilesV8Tests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        rng = random.Random(20261110)
        cls.samples = [profiles.generate_components("130301", 6, rng) for _ in range(1200)]
        cls.apartment = next(c for c in cls.samples if c.pattern == "apartment")

    def test_all_patterns_with_moo_and_both_apartment_models(self):
        self.assertEqual(set(profiles.PATTERNS), {c.pattern for c in self.samples})
        self.assertEqual({"low_rise_apartment", "condominium"},
                         {c.site_model for c in self.samples if c.pattern == "apartment"})
        for c in self.samples:
            self.assertEqual((), profiles.component_rejection_reasons(c, "130301", 6))
            self.assertIn("หมู่ที่ ๖", profiles.render_components(c, 6, None))
            self.assertRegex(c.house_number, r"^[1-9][0-9]*(?:/[1-9][0-9]*)?$")
            main, _, branch = c.house_number.partition("/")
            self.assertLessEqual(int(main), 5999)
            if branch:
                self.assertLessEqual(int(branch), 99)
            if c.pattern == "apartment":
                self.assertLessEqual(c.floor, c.total_floors)
                self.assertLessEqual(c.unit_index, c.units_per_floor)
                self.assertLessEqual(c.total_floors, 24)
                self.assertLessEqual(c.units_per_floor, 24)
            else:
                self.assertIsNone(c.room)

    def test_no_moo_does_not_invent_moo(self):
        rng = random.Random(42)
        samples = [profiles.generate_components("100101", None, rng) for _ in range(300)]
        self.assertEqual(set(profiles.PATTERNS) - {"house_moo"}, {c.pattern for c in samples})
        for c in samples:
            self.assertEqual((), profiles.component_rejection_reasons(c, "100101", None))
            self.assertNotIn("หมู่ที่", profiles.render_components(c, None, None))

    def test_weighted_house_baseline_across_broad_sample(self):
        rng = random.Random(10001)
        bins = Counter()
        branches = 0
        count = 20000
        for _ in range(count):
            c = profiles.generate_components("130301", 6, rng)
            main, _, branch = c.house_number.partition("/")
            main = int(main)
            self.assertTrue(1 <= main <= 5999)
            bins[0 if main < 300 else 1 if main < 1000 else 2 if main < 3000 else 3] += 1
            if branch:
                self.assertTrue(1 <= int(branch) <= 99)
                branches += 1
        # Wide deterministic sanity intervals catch uniform or heavily branched
        # regressions without requiring exact probability equality.
        for index, (lower, upper) in enumerate(((0.61, 0.69), (0.27, 0.33),
                                                (0.03, 0.06), (0.002, 0.009))):
            self.assertTrue(lower < bins[index] / count < upper, bins)
        self.assertTrue(0.11 < branches / count < 0.17, branches)

    def test_deterministic_seed_and_frozen_components(self):
        first, second = random.Random(7), random.Random(7)
        self.assertEqual([profiles.generate_components("130301", 6, first) for _ in range(100)],
                         [profiles.generate_components("130301", 6, second) for _ in range(100)])
        with self.assertRaises(dataclasses.FrozenInstanceError):
            self.apartment.floor = 1

    def test_same_site_full_geography_and_geometry_stays_fixed(self):
        # Independent RNGs force the same pattern/site while selecting different rooms.
        class ForcedSite(random.Random):
            def __init__(self, floor, unit):
                super().__init__(0)
                self.values = iter((321, floor, unit))

            def choices(self, *args, **kwargs):
                return ["apartment"]

            def randint(self, a, b):
                value = next(self.values)
                assert a <= value <= b
                return value

        a = profiles.generate_components("130301", 6, ForcedSite(1, 1))
        b = profiles.generate_components("130301", 6, ForcedSite(2, 2))
        room_fields = {"floor", "unit_index", "room"}
        for field in dataclasses.fields(a):
            if field.name not in room_fields:
                self.assertEqual(getattr(a, field.name), getattr(b, field.name), field.name)
        self.assertNotEqual(profiles.semantic_key(a, "130301", 6),
                            profiles.semantic_key(b, "130301", 6))
        changed_moo = profiles.generate_components("130301", 7, ForcedSite(1, 1))
        self.assertNotEqual(a.site_id, changed_moo.site_id)
        self.assertNotEqual(profiles.semantic_key(a, "130301", 6),
                            profiles.semantic_key(changed_moo, "130301", 7))
        self.assertTrue(profiles.component_rejection_reasons(a, "130301", 7))
        self.assertTrue(profiles.component_rejection_reasons(a, "130302", 6))

    def test_conservative_height_groups_and_stable_sites(self):
        # Synthetic limits are chosen by province code only; Moo does not change
        # the cap group and these bounds assert nothing about real buildings.
        for code, condo_bounds in (("100101", (8, 24)), ("130301", (3, 8)),
                                   ("380301", (3, 8))):
            for moo in (None, 10):
                first_rng, second_rng = random.Random(8301), random.Random(8301)
                models = set()
                for _ in range(600):
                    a = profiles.generate_components(code, moo, first_rng)
                    b = profiles.generate_components(code, moo, second_rng)
                    self.assertEqual(a, b)
                    self.assertEqual((), profiles.component_rejection_reasons(a, code, moo))
                    if a.pattern != "apartment":
                        continue
                    models.add(a.site_model)
                    low, high = ((2, 5) if a.site_model == "low_rise_apartment" else condo_bounds)
                    self.assertTrue(low <= a.total_floors <= high, a)
                    self.assertLessEqual(a.floor, a.total_floors)
                    tampered = dataclasses.replace(a, total_floors=high + 1)
                    self.assertTrue(profiles.component_rejection_reasons(tampered, code, moo))
                self.assertEqual({"low_rise_apartment", "condominium"}, models)

    def test_tampered_metadata_is_rejected(self):
        c = self.apartment
        changes = dict(house_number="99999", road_name="ถนนปลอม", road_number=999,
                       soi_number=999, project_name="ปลอม", building_name="ปลอม",
                       building_number=999, site_id="fake", site_number=c.site_number + 1,
                       total_floors=c.total_floors + 1, units_per_floor=c.units_per_floor + 1,
                       floor=0, unit_index=c.units_per_floor + 1, room="99999",
                       room_model="free_text", site_model="unknown", premise_type="shop",
                       subdistrict_code="130302", moo_number=7,
                       pattern="house_road")
        for name, value in changes.items():
            with self.subTest(field=name):
                bad = dataclasses.replace(c, **{name: value})
                self.assertTrue(profiles.component_rejection_reasons(bad, "130301", 6))
                with self.assertRaises(ValueError):
                    profiles.semantic_key(bad, "130301", 6)

    def test_bool_numeric_and_text_injection_rejected(self):
        for field in ("site_number", "moo_number", "road_number", "soi_number",
                      "building_number", "floor", "total_floors", "unit_index", "units_per_floor"):
            bad = dataclasses.replace(self.apartment, **{field: True})
            self.assertTrue(profiles.component_rejection_reasons(bad, "130301", 6), field)
        for value in ("ปลอม\n", "ปลอม\r", "ปลอม\x00", "ปลอม\u2028", "ปลอม\u200b", "fake", "๑๒๓"):
            bad = dataclasses.replace(self.apartment, building_name=value)
            self.assertTrue(profiles.component_rejection_reasons(bad, "130301", 6))
        for code in (None, True, 130301, "๑๓๐๓๐๑", "13030", "130301\n", "ABCDEF"):
            with self.assertRaises(ValueError):
                profiles.generate_components(code, 6, random.Random(1))
        for moo in (True, 0, -1, 100, "6", 6.0):
            with self.assertRaises(ValueError):
                profiles.generate_components("130301", moo, random.Random(1))

    def test_rendering_styles_keep_semantics(self):
        c = self.apartment
        before = profiles.semantic_key(c, "130301", 6)
        thai = profiles.render_components(c, 6, "บ้านสวน 2", numeric_style="thai")
        ascii_text = profiles.render_components(c, 6, "บ้านสวน 2", numeric_style="ascii")
        self.assertEqual(ascii_text, thai.translate(str.maketrans("๐๑๒๓๔๕๖๗๘๙", "0123456789")))
        self.assertIsNone(re.search(r"[0-9]", thai))
        self.assertIsNone(re.search(r"[๐-๙]", ascii_text))
        self.assertEqual(before, profiles.semantic_key(c, "130301", 6))
        for detailed in (False, True):
            text = profiles.render_components(c, 6, None, detailed=detailed)
            self.assertNotIn("ตำบล", text)
            self.assertNotIn("อำเภอ", text)
            self.assertNotIn("จังหวัด", text)
            self.assertNotIn("\n", text)
        self.assertIn(c.house_number, before)
        self.assertNotIn(c.site_id, before)

    def test_renderer_rejects_unvalidated_or_injected_input(self):
        for village in ("บ้านสวน\n", "บ้านสวน\u2028", "บ้านสวน (", "บ้านสวนเ", "raw arbitrary string"):
            with self.assertRaises(ValueError):
                profiles.render_components(self.apartment, 6, village)
        with self.assertRaises(ValueError):
            profiles.render_components(dataclasses.replace(self.apartment, room="invalid"), 6, None)
        with self.assertRaises(ValueError):
            profiles.render_components(self.apartment, 6, None, numeric_style="mixed")
        with self.assertRaises(ValueError):
            profiles.render_components(self.apartment, 6, None, detailed=1)

    def test_curated_village_punctuation_and_flagged_spacing_preserved(self):
        for name in ("บ้านสนามทอง (หนองโดน,โรงนอก)", "บ้านบางนบ  (ปากพรุ)",
                     "บ้านสวน/บ้านคลอง", "บ้านสวน (ชุมชน 2)."):
            with self.subTest(name=name):
                text = profiles.render_components(self.apartment, 6, name, numeric_style="ascii")
                self.assertIn(name, text)
                self.assertLess(text.index(name), text.index("ถนน"))
        for name in ("บ้านสวน)", "บ้านสวน\x00", "บ้านสวน\u200b", " บ้านสวน", "บ้านสวน "):
            with self.assertRaises(ValueError):
                profiles.render_components(self.apartment, 6, name)

    def test_village_precedes_soi_and_road_for_current_addresses(self):
        selected = [c for c in self.samples if c.soi_number is not None]
        self.assertTrue(selected)
        for c in selected:
            text = profiles.render_components(c, 6, "บ้านสวน", numeric_style="ascii")
            self.assertIn("หมู่ที่ 6 บ้านสวน", text)
            self.assertLess(text.index("หมู่ที่ 6 บ้านสวน"), text.index("ซอย "))
            self.assertLess(text.index("ซอย "), text.index("ถนน"))
            self.assertNotIn(",", text)
            self.assertTrue(text.startswith("เลขที่ " + c.house_number))

    def test_expanded_name_pools_are_used_across_generated_sites(self):
        for pool in (profiles.ROAD_NAMES, profiles.BUILDING_NAMES, profiles.PROJECT_NAMES):
            self.assertGreaterEqual(len(pool), 72)
            self.assertEqual(len(pool), len(set(pool)))
        rng = random.Random(8400)
        samples = [profiles.generate_components("130301", 6, rng) for _ in range(5000)]
        for field in ("road_name", "building_name", "project_name"):
            names = {getattr(c, field) for c in samples} - {None}
            self.assertGreaterEqual(len(names), 65, field)

    def test_v83_components_rendering_and_semantic_keys_remain_exact(self):
        # Captured from the unmodified v8.3 implementation before this change.
        version = profiles.LEGACY_PROFILE_VERSION
        rng = random.Random(8304)
        rows = []
        for code, moo in (("130301", 6), ("100101", None)):
            village = "บ้านสวน 2" if moo else None
            for _ in range(200):
                c = profiles.generate_components(code, moo, rng, profile_version=version)
                rows.append([
                    dataclasses.asdict(c),
                    profiles.render_components(c, moo, village, numeric_style="thai",
                                               profile_version=version),
                    profiles.render_components(c, moo, village, numeric_style="ascii", detailed=True,
                                               profile_version=version),
                    profiles.semantic_key(c, code, moo, profile_version=version),
                ])
                self.assertEqual((), profiles.component_rejection_reasons(
                    c, code, moo, profile_version=version))
        digest = hashlib.sha256(json.dumps(rows, ensure_ascii=False, sort_keys=True).encode()).hexdigest()
        self.assertEqual("644a843e320db4dedec38a633b0f287532b9722d701063b675502edaa6ef4c1e", digest)

    def test_unknown_profile_version_is_rejected(self):
        with self.assertRaises(ValueError):
            profiles.generate_components("130301", 6, random.Random(1), profile_version="unknown")
        self.assertIn("unsupported_address_profile_version", profiles.component_rejection_reasons(
            self.apartment, "130301", 6, profile_version="unknown"))
        with self.assertRaises(ValueError):
            profiles.render_components(self.apartment, 6, None, profile_version="unknown")
        with self.assertRaises(ValueError):
            profiles.semantic_key(self.apartment, "130301", 6, profile_version="unknown")


if __name__ == "__main__":
    unittest.main()
