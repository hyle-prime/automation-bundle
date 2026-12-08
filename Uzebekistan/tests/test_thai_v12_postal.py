"""Public V12 generates only real catalog rows belonging to postal code 71160."""
from collections import Counter
from contextlib import redirect_stderr, redirect_stdout
from dataclasses import replace
from decimal import Decimal
import hashlib
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import thai_generator_v12 as g  # Frozen postal-only behavior; public entrypoint is nationwide again.
import thai_generator_v12 as core
import thai_generator_v11 as v11
import thai_language_review_v12 as review


TARGET = "71160"
CODES = ("710301", "710302", "710305", "710308")
LAYOUT_COUNTS = {"two_word": 5000, "title_given_family": 2250,
                 "given_middle_family": 2250, "given_compound_family": 500}


class ThaiV12PostalTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.ctx = g._default_generation_context()
        cls.records, cls.seed = g.generate_records(total=10000, seed=42,
            location_catalog=cls.ctx.location_catalog, name_corpus=cls.ctx.name_corpus,
            village_catalog=cls.ctx.village_catalog)
        cls.small, _ = g.generate_records(total=7, seed=42,
            location_catalog=cls.ctx.location_catalog, name_corpus=cls.ctx.name_corpus,
            village_catalog=cls.ctx.village_catalog)

    def generate(self, locations=None, total=7, **kwargs):
        return g.generate_records(locations, total=total, seed=42,
            location_catalog=self.ctx.location_catalog, name_corpus=self.ctx.name_corpus,
            village_catalog=self.ctx.village_catalog, **kwargs)[0]

    def test_defaults_pin_target_without_replacing_full_catalog_or_adding_cli_override(self):
        self.assertEqual("thai-synthetic-v12", g.GENERATOR_VERSION)
        self.assertEqual(TARGET, core.TARGET_POSTAL_CODE)
        config = g.GenerationConfig()
        self.assertEqual(TARGET, config.to_dict()["target_postal_code"])
        self.assertEqual(Decimal("50"), config.three_token_percent)
        self.assertEqual("natural", config.address_profile)
        self.assertEqual(1, config.surname_min_codepoints)
        self.assertEqual(CODES, self.ctx.generation_location_codes)
        full = g.load_location_catalog()
        self.assertEqual(7436, len(full.locations))
        self.assertTrue(any(loc.postal_code != TARGET for loc in full.locations))
        self.assertEqual(CODES, tuple(sorted(loc.subdistrict_code for loc in full.locations if loc.postal_code == TARGET)))
        args = g.build_argument_parser().parse_args([])
        self.assertEqual(10000, args.count)
        self.assertEqual("UZBEKISTAN.txt", args.output.name)
        self.assertEqual("address_pattern_log.txt", args.provenance_output.name)
        self.assertNotIn("--postal-code", g.build_argument_parser()._option_string_actions)
        self.assertNotIn("--target-postal-code", g.build_argument_parser()._option_string_actions)

    def test_10000_records_use_four_catalog_rows_balanced_with_unique_addresses(self):
        self.assertEqual({code: 2500 for code in CODES}, dict(Counter(r.location.subdistrict_code for r in self.records)))
        self.assertEqual(10000, len({r.address_key for r in self.records}))
        self.assertEqual(10000, len({r.identity_name for r in self.records}))
        self.assertEqual(10000, len({r.given_name for r in self.records}))
        self.assertEqual(LAYOUT_COUNTS, dict(Counter(r.name_layout for r in self.records)))
        self.assertEqual({2: 5000, 3: 5000}, dict(Counter(len(r.name.split(" ")) for r in self.records)))
        for r in self.records:
            canonical = self.ctx.location_catalog.locations_by_subdistrict[r.location.subdistrict_code]
            self.assertEqual(canonical, r.location)
            self.assertEqual(TARGET, canonical.postal_code)
            self.assertEqual("กาญจนบุรี", r.location.province_th)
            self.assertEqual("บ่อพลอย", r.location.district_th)
            lines = r.to_lines()
            self.assertEqual(7, len(lines))
            self.assertEqual("Thailand", lines[0])
            self.assertEqual([r.name, canonical.province_th, canonical.district_th], lines[1:4])
            self.assertEqual("ตำบล" + canonical.subdistrict_th, lines[5])
            self.assertEqual(TARGET, lines[6])
            self.assertTrue(all(s and s.strip() for s in lines))
            g.validate_rendered_record_lines(lines, numeric_style="thai")

    def test_default_full_input_and_explicit_all_target_input_share_context(self):
        full_input = self.generate(self.ctx.location_catalog.locations)
        matching = tuple(self.ctx.location_catalog.locations_by_subdistrict[c] for c in CODES)
        targeted = self.generate(matching)
        self.assertEqual([r.to_lines() for r in self.small], [r.to_lines() for r in full_input])
        self.assertEqual([r.to_lines() for r in self.small], [r.to_lines() for r in targeted])
        self.assertEqual(self.ctx.fingerprint, self.small[0].batch.context_fingerprint)
        self.assertEqual(self.ctx.fingerprint, targeted[0].batch.context_fingerprint)
        self.assertEqual(self.ctx.fingerprint, replace(self.ctx, location_codes=CODES).fingerprint)
        scoped = replace(self.ctx, location_codes=CODES[:2])
        self.assertEqual(CODES[:2], scoped.generation_location_codes)
        self.assertNotEqual(self.ctx.fingerprint, scoped.fingerprint)
        records = self.generate(matching[:2], total=20)
        self.assertEqual({CODES[0]: 10, CODES[1]: 10}, dict(Counter(r.location.subdistrict_code for r in records)))
        self.assertEqual(scoped.fingerprint, records[0].batch.context_fingerprint)
        g.validate_records(records, context=scoped)
        with tempfile.TemporaryDirectory() as temp:
            pair = Path(temp) / "subset.txt", Path(temp) / "subset.jsonl"
            g.save_queue(records, *pair, seed=42, context=scoped)
            g.validate_queue_pair(*pair, expected_total=20, context=scoped, semantic=True)

    def test_nonmatching_empty_and_noncanonical_inputs_fail_before_writes(self):
        outside = next(loc for loc in self.ctx.location_catalog.locations if loc.postal_code != TARGET)
        for codes in ((outside.subdistrict_code,), tuple(sorted((CODES[0], outside.subdistrict_code)))):
            with self.subTest(codes=codes), self.assertRaises(g.GenerationError):
                replace(self.ctx, location_codes=codes)
        valid = self.ctx.location_catalog.locations_by_subdistrict[CODES[0]]
        invalid_postal = replace(valid, postal_code="10100")
        relabelled_outside = replace(outside, postal_code=TARGET)
        with tempfile.TemporaryDirectory() as temp:
            pair = Path(temp) / "q.txt", Path(temp) / "p.jsonl"
            pair[0].write_bytes(b"existing queue\n")
            pair[1].write_bytes(b"existing provenance\n")
            before = [p.read_bytes() for p in pair]
            for locations in ((), (outside,), (invalid_postal,), (relabelled_outside,)):
                with self.subTest(locations=locations), self.assertRaises(g.GenerationError):
                    records = self.generate(locations)
                    g.save_queue(records, *pair, seed=42)
                self.assertEqual(before, [p.read_bytes() for p in pair])
            # Real CLI error path: an otherwise valid source loader returns no
            # 71160 records. Generation fails before any queue/provenance write.
            no_target = replace(self.ctx.location_catalog, locations=(outside,))
            with patch.object(core, "load_location_catalog", return_value=no_target), \
                    redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
                self.assertEqual(1, g.main(["--count", "7", "--seed", "42",
                    "--output", str(pair[0]), "--provenance-output", str(pair[1])]))
            self.assertEqual(before, [p.read_bytes() for p in pair])

    def test_wrong_postal_or_out_of_scope_record_is_rejected(self):
        r = self.small[0]
        for changed in (replace(r.location, postal_code="10100"),
                        next(loc for loc in self.ctx.location_catalog.locations if loc.postal_code != TARGET)):
            with self.subTest(location=changed.subdistrict_code), self.assertRaises(g.GenerationError):
                g.validate_records([replace(r, location=changed)], context=self.ctx)
        # Payload and provenance are recomputed consistently for the changed
        # postcode; semantic loading must still reject the catalog mismatch.
        forged = [replace(r, location=replace(r.location, postal_code="10100")), *self.small[1:]]
        with tempfile.TemporaryDirectory() as temp:
            pair = Path(temp) / "wrong_postal.txt", Path(temp) / "wrong_postal.jsonl"
            pair[0].write_text("".join(g.seven_line_payload(x.to_lines()) + "\n" for x in forged), encoding="utf8")
            rows = [core._provenance_entry(x, i, self.ctx) for i, x in enumerate(forged, 1)]
            pair[1].write_text("".join(json.dumps(p, ensure_ascii=False, sort_keys=True) + "\n" for p in rows), encoding="utf8")
            with self.assertRaises(g.GenerationError):
                g.validate_queue_pair(*pair, expected_total=7, semantic=True)

    def test_name_generation_remains_exactly_v11_for_the_same_seed_and_configuration(self):
        new = self.generate(total=17)
        old, _ = v11.generate_records(total=17, seed=42)
        fields = lambda r: (r.given_name, r.family_name, r.additional_name, r.title, r.name_layout, r.name, r.identity_name)
        self.assertEqual([fields(r) for r in old], [fields(r) for r in new])
        self.assertTrue(any(r.location.postal_code != TARGET for r in old))
        self.assertTrue(all(r.location.postal_code == TARGET for r in new))

    def test_small_queue_replay_suffix_provenance_and_tampering(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            pair = root / "UZBEKISTAN.txt", root / "address_pattern_log.txt"
            g.save_queue(self.small, *pair, seed=42)
            lines = pair[0].read_text(encoding="utf8").splitlines()
            raw = pair[1].read_text(encoding="utf8").splitlines()
            self.assertEqual(49, len(lines))
            self.assertEqual(7, len(raw))
            self.assertEqual([TARGET] * 7, lines[6::7])
            for r, p in zip(self.small, map(json.loads, raw)):
                self.assertEqual(TARGET, p["location"]["postal_code"])
                self.assertEqual(TARGET, p["batch"]["target_postal_code"])
                self.assertEqual(r.location.subdistrict_code, p["location_code"])
                self.assertEqual(r.name, lines[(p["sequence"] - 1) * 7 + 1])
            g.validate_queue_pair(*pair, expected_total=7, semantic=True)
            second = root / "repeat.txt", root / "repeat.jsonl"
            g.save_queue(self.generate(), *second, seed=42)
            self.assertEqual([hashlib.sha256(p.read_bytes()).hexdigest() for p in pair],
                             [hashlib.sha256(p.read_bytes()).hexdigest() for p in second])
            changed = list(lines)
            changed[6] = "10100"
            pair[0].write_text("\n".join(changed) + "\n", encoding="utf8")
            with self.assertRaises(g.GenerationError):
                g.validate_queue_pair(*pair, expected_total=7, semantic=True)
            pair[0].write_text("\n".join(lines[14:]) + "\n", encoding="utf8")
            pair[1].write_text("\n".join(raw[2:]) + "\n", encoding="utf8")
            g.validate_queue_pair(*pair, expected_total=5, semantic=True)

    def test_cli_profiles_digits_and_check_only_preserve_existing_pair(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            pair = root / "q.txt", root / "p.jsonl"
            pair[0].write_bytes(b"old queue\n")
            pair[1].write_bytes(b"old provenance\n")
            before = [p.read_bytes() for p in pair]
            for profile, digits in (("compact", "ascii"), ("detailed", "thai")):
                with self.subTest(profile=profile, digits=digits), \
                        redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
                    self.assertEqual(0, g.main(["--count", "7", "--seed", "42", "--check-only",
                        "--address-profile", profile, "--numeric-style", digits,
                        "--output", str(pair[0]), "--provenance-output", str(pair[1])]))
                self.assertEqual(before, [p.read_bytes() for p in pair])
                records = self.generate(address_profile=profile, numeric_style=digits)
                self.assertTrue(all(r.location.postal_code == TARGET for r in records))
                for r in records:
                    g.validate_rendered_record_lines(r.to_lines(), numeric_style=digits)
            # Exercise the actual CLI writer, including main's independently
            # rebuilt default context, rather than only the API writer.
            with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
                self.assertEqual(0, g.main(["--count", "7", "--seed", "42",
                    "--output", str(pair[0]), "--provenance-output", str(pair[1])]))
            self.assertEqual([TARGET] * 7, pair[0].read_text(encoding="utf8").splitlines()[6::7])
            g.validate_queue_pair(*pair, expected_total=7, semantic=True)

    def test_v11_nationwide_queue_full_and_suffix_remain_readable(self):
        records, seed = v11.generate_records(total=7, seed=42)
        self.assertTrue(any(r.location.postal_code != TARGET for r in records))
        with tempfile.TemporaryDirectory() as temp:
            pair = Path(temp) / "v11.txt", Path(temp) / "v11.jsonl"
            v11.save_queue(records, *pair, seed=seed)
            before = [p.read_bytes() for p in pair]
            g.validate_queue_pair(*pair, expected_total=7, semantic=True)
            self.assertEqual(before, [p.read_bytes() for p in pair])
            lines = pair[0].read_text(encoding="utf8").splitlines()
            rows = pair[1].read_text(encoding="utf8").splitlines()
            pair[0].write_text("\n".join(lines[7:]) + "\n", encoding="utf8")
            pair[1].write_text("\n".join(rows[1:]) + "\n", encoding="utf8")
            g.validate_queue_pair(*pair, expected_total=6, semantic=True)

    def test_review_uses_actual_target_lines_and_v12_sources_are_protected(self):
        packet = review.build_review_packet(self.small, 42, self.ctx)
        self.assertEqual("thai-synthetic-v12", packet["batch"]["generator_version"])
        self.assertEqual(TARGET, packet["batch"]["target_postal_code"])
        address_subjects = [s["content"] for s in packet["subjects"] if s["kind"] == "address_lines"]
        self.assertEqual({TARGET}, {s["postal_code_for_context_only"] for s in address_subjects})
        self.assertEqual({r.address1 for r in self.small}, {s["address1"] for s in address_subjects})
        self.assertTrue(all(s["review"]["decision"] == "pending" for s in packet["subjects"]))
        source_names = {p.name for p in self.ctx.source_paths}
        with tempfile.TemporaryDirectory() as temp:
            for name in ("thai_generator_v12.py", "thai_language_review_v12.py", "thai_generator_v11.py", "thai_language_review_v11.py"):
                self.assertIn(name, source_names)
                source = ROOT / name
                before = source.read_bytes()
                with self.subTest(source=name), self.assertRaises(g.GenerationError):
                    g.save_queue(self.small, source, Path(temp) / "protected.jsonl", seed=42)
                self.assertEqual(before, source.read_bytes())


if __name__ == "__main__":
    unittest.main()
