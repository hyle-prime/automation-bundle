"""Public generation is nationwide V11; saved V12 postal queues remain readable."""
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
import unittest

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import thai_nationwide_v11 as g  # Frozen restoration contract; public V13 renders longer addresses.
import thai_generator_v11 as v11
import thai_generator_v12 as v12


LAYOUT_COUNTS = {"two_word": 5000, "title_given_family": 2250,
                 "given_middle_family": 2250, "given_compound_family": 500}


class ThaiNationwideRestoredTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.frozen_before = {name: hashlib.sha256((ROOT / name).read_bytes()).hexdigest() for name in (
            "thai_generator_v11.py", "thai_generator_v12.py", "thai_language_review_v11.py",
            "thai_language_review_v12.py", "thai_name_schedule_v11.py")}
        cls.ctx = g._default_generation_context()
        cls.records, cls.seed = g.generate_records(total=10000, seed=42,
            location_catalog=cls.ctx.location_catalog, name_corpus=cls.ctx.name_corpus,
            village_catalog=cls.ctx.village_catalog)
        cls.small, _ = g.generate_records(total=17, seed=42,
            location_catalog=cls.ctx.location_catalog, name_corpus=cls.ctx.name_corpus,
            village_catalog=cls.ctx.village_catalog)

    def test_public_routes_generation_to_frozen_v11_and_keeps_v12_reader(self):
        self.assertEqual("thai-synthetic-v11", g.GENERATOR_VERSION)
        self.assertIs(g.generate_records, v11.generate_records)
        self.assertIs(g.GenerationConfig, v11.GenerationConfig)
        self.assertIs(g.save_queue, v11.save_queue)
        self.assertIs(g.validate_queue_pair, v12.validate_queue_pair)
        self.assertIn("thai-synthetic-v12", g.SUPPORTED_GENERATOR_VERSIONS)
        self.assertIsNone(g.TARGET_POSTAL_CODE)
        self.assertNotIn("target_postal_code", g.GenerationConfig().to_dict())
        cfg = g.GenerationConfig()
        self.assertEqual((Decimal("50"), "natural", "coverage_first", "thai", 1),
            (cfg.three_token_percent, cfg.address_profile, cfg.location_policy, cfg.numeric_style, cfg.surname_min_codepoints))
        args = g.build_argument_parser().parse_args([])
        self.assertEqual(10000, args.count)
        self.assertEqual("UZBEKISTAN.txt", args.output.name)
        self.assertEqual("address_pattern_log.txt", args.provenance_output.name)
        self.assertNotIn("71160", g.build_argument_parser().format_help())
        self.assertNotIn("--target-postal-code", g.build_argument_parser()._option_string_actions)

    def test_10000_cover_nationwide_catalog_with_consistent_geography_and_unique_addresses(self):
        self.assertEqual((77, 928, 7436), (
            len({r.location.province_code for r in self.records}),
            len({r.location.district_code for r in self.records}),
            len({r.location.subdistrict_code for r in self.records})))
        self.assertEqual(set(self.ctx.location_catalog.locations_by_subdistrict),
                         {r.location.subdistrict_code for r in self.records})
        available_postal = {loc.postal_code for loc in self.ctx.location_catalog.locations}
        used_postal = {r.location.postal_code for r in self.records}
        self.assertGreater(len(used_postal), 1)
        self.assertEqual(available_postal, used_postal)
        self.assertTrue(any(r.location.postal_code != "71160" for r in self.records))
        self.assertEqual(10000, len({r.address_key for r in self.records}))
        self.assertEqual(10000, len({r.identity_name for r in self.records}))
        self.assertEqual(10000, len({r.name for r in self.records}))
        for r in self.records:
            loc = self.ctx.location_catalog.locations_by_subdistrict[r.location.subdistrict_code]
            self.assertEqual(loc, r.location)
            lines = r.to_lines()
            self.assertEqual(7, len(lines))
            self.assertEqual("Thailand", lines[0])
            self.assertEqual([r.name, loc.province_th, loc.district_th], lines[1:4])
            self.assertEqual(("แขวง" if loc.province_code == "10" else "ตำบล") + loc.subdistrict_th, lines[5])
            self.assertEqual(loc.postal_code, lines[6])
            self.assertRegex(lines[6], r"^[0-9]{5}$")
            self.assertTrue(all(value and value.strip() for value in lines))
            g.validate_rendered_record_lines(lines, numeric_style="thai")

    def test_existing_name_layouts_and_exact_v11_generation_are_unchanged(self):
        self.assertEqual(LAYOUT_COUNTS, dict(Counter(r.name_layout for r in self.records)))
        self.assertEqual({2: 5000, 3: 5000}, dict(Counter(len(r.name.split(" ")) for r in self.records)))
        self.assertEqual(10000, len({r.given_name for r in self.records}))
        self.assertEqual(9500, len({r.family_name for r in self.records if r.name_layout != "given_compound_family"}))
        compound = Counter(r.family_name for r in self.records if r.name_layout == "given_compound_family")
        self.assertEqual({55: 4, 56: 5}, dict(Counter(compound.values())))
        old, _ = v11.generate_records(total=17, seed=42)
        self.assertEqual([r.to_lines() for r in old], [r.to_lines() for r in self.small])
        self.assertEqual([asdict(r.address_metadata) for r in old], [asdict(r.address_metadata) for r in self.small])
        self.assertEqual([r.batch.fingerprint for r in old], [r.batch.fingerprint for r in self.small])

    def test_nationwide_context_accepts_full_scope_and_outside_71160_subsets(self):
        all_codes = tuple(sorted(self.ctx.location_catalog.locations_by_subdistrict))
        self.assertEqual(all_codes, self.ctx.generation_location_codes)
        self.assertEqual(self.ctx.fingerprint, replace(self.ctx, location_codes=all_codes).fingerprint)
        outside = next(loc for loc in self.ctx.location_catalog.locations if loc.postal_code != "71160")
        scoped = replace(self.ctx, location_codes=(outside.subdistrict_code,))
        self.assertEqual((outside.subdistrict_code,), scoped.generation_location_codes)
        records, _ = g.generate_records((outside,), total=7, seed=42)
        self.assertTrue(all(r.location == outside for r in records))
        g.validate_records(records, context=scoped)

    def test_public_writer_full_suffix_replay_and_consistent_provenance(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            pair = root / "UZBEKISTAN.txt", root / "address_pattern_log.txt"
            g.save_queue(self.small, *pair, seed=42)
            lines = pair[0].read_text(encoding="utf8").splitlines()
            raw = pair[1].read_text(encoding="utf8").splitlines()
            self.assertEqual(119, len(lines))
            self.assertEqual(17, len(raw))
            self.assertEqual([r.to_lines() for r in self.small], [lines[i:i + 7] for i in range(0, 119, 7)])
            for row, r in zip(map(json.loads, raw), self.small):
                self.assertEqual("thai-synthetic-v11", row["generator_version"])
                self.assertEqual(r.location.subdistrict_code, row["location_code"])
                self.assertEqual(r.location.postal_code, row["location"]["postal_code"])
                self.assertNotIn("target_postal_code", row["batch"])
            g.validate_queue_pair(*pair, expected_total=17, semantic=True)
            repeated, _ = g.generate_records(total=17, seed=42)
            second = root / "second.txt", root / "second.jsonl"
            g.save_queue(repeated, *second, seed=42)
            self.assertEqual([hashlib.sha256(p.read_bytes()).hexdigest() for p in pair],
                             [hashlib.sha256(p.read_bytes()).hexdigest() for p in second])
            changed = list(lines)
            changed[6] = "00000"
            pair[0].write_text("\n".join(changed) + "\n", encoding="utf8")
            with self.assertRaises(g.GenerationError):
                g.validate_queue_pair(*pair, expected_total=17, semantic=True)
            pair[0].write_text("\n".join(lines[21:]) + "\n", encoding="utf8")
            pair[1].write_text("\n".join(raw[3:]) + "\n", encoding="utf8")
            g.validate_queue_pair(*pair, expected_total=14, semantic=True)

    def test_dispatch_reads_restricted_v12_queue_and_suffix_without_migration(self):
        records, seed = v12.generate_records(total=17, seed=42)
        self.assertEqual({"71160"}, {r.location.postal_code for r in records})
        with tempfile.TemporaryDirectory() as temp:
            pair = Path(temp) / "v12.txt", Path(temp) / "v12.jsonl"
            v12.save_queue(records, *pair, seed=seed)
            before = [p.read_bytes() for p in pair]
            g.validate_queue_pair(*pair, expected_total=17, semantic=True)
            self.assertEqual(before, [p.read_bytes() for p in pair])
            lines = pair[0].read_text(encoding="utf8").splitlines()
            rows = pair[1].read_text(encoding="utf8").splitlines()
            self.assertEqual({"thai-synthetic-v12"}, {json.loads(row)["generator_version"] for row in rows})
            pair[0].write_text("\n".join(lines[21:]) + "\n", encoding="utf8")
            pair[1].write_text("\n".join(rows[3:]) + "\n", encoding="utf8")
            g.validate_queue_pair(*pair, expected_total=14, semantic=True)

    def test_cli_check_only_preserves_existing_pair_for_both_profiles_and_digits(self):
        with tempfile.TemporaryDirectory() as temp:
            pair = Path(temp) / "q.txt", Path(temp) / "p.jsonl"
            pair[0].write_bytes(b"existing queue\n")
            pair[1].write_bytes(b"existing provenance\n")
            before = [p.read_bytes() for p in pair]
            for profile, digits in (("compact", "ascii"), ("detailed", "thai")):
                with self.subTest(profile=profile, digits=digits), \
                        redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
                    self.assertEqual(0, g.main(["--count", "7", "--seed", "42", "--check-only",
                        "--address-profile", profile, "--numeric-style", digits,
                        "--output", str(pair[0]), "--provenance-output", str(pair[1])]))
                self.assertEqual(before, [p.read_bytes() for p in pair])

    def test_generation_validation_and_old_reader_modules_stay_byte_frozen(self):
        for filename, original_hash in self.frozen_before.items():
            with self.subTest(filename=filename):
                self.assertEqual(original_hash, hashlib.sha256((ROOT / filename).read_bytes()).hexdigest())


if __name__ == "__main__":
    unittest.main()
