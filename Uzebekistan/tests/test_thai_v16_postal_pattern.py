"""V16 filters canonical source rows to five ASCII digits matching 3xxx0."""
from collections import Counter
from contextlib import redirect_stderr, redirect_stdout
from dataclasses import replace
from decimal import Decimal
import hashlib
import io
import json
from pathlib import Path
import re
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import thai_generator_v16 as g  # V16 compatibility remains pinned after the public entrypoint moves to V17.
import thai_generator_v16 as core
import thai_generator_v15 as v15
import thai_language_review_v16 as review


PATTERN = r"3[0-9]{3}0"


class ThaiV16PostalPatternTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.ctx = g._default_generation_context()
        cls.targets = tuple(loc for loc in cls.ctx.location_catalog.locations if re.fullmatch(PATTERN, loc.postal_code))
        cls.target_codes = tuple(sorted(loc.subdistrict_code for loc in cls.targets))
        cls.records, cls.seed = g.generate_records(total=10000, seed=42,
            location_catalog=cls.ctx.location_catalog, name_corpus=cls.ctx.name_corpus,
            village_catalog=cls.ctx.village_catalog)
        cls.small, _ = g.generate_records(total=17, seed=42,
            location_catalog=cls.ctx.location_catalog, name_corpus=cls.ctx.name_corpus,
            village_catalog=cls.ctx.village_catalog)

    def generate(self, locations=None, total=17, **kwargs):
        return g.generate_records(locations, total=total, seed=42,
            location_catalog=self.ctx.location_catalog, name_corpus=self.ctx.name_corpus,
            village_catalog=self.ctx.village_catalog, **kwargs)[0]

    def test_pattern_helper_requires_exact_five_ascii_digits_and_safe_types(self):
        self.assertEqual(PATTERN, core.POSTAL_CODE_PATTERN)
        for value in ("30000", "30110", "39990", "31100"):
            with self.subTest(accepted=value):
                self.assertIs(core.matches_postal_code(value), True)
        for value in ("30005", "40000", "3000", "300000", "30000\n", " 30000", "30000 ",
                      "๓๐๐๐๐", "۳۰۰۰۰", "3000０", b"30000", 30000, True, False, None, [], {}):
            with self.subTest(rejected=value):
                self.assertIs(core.matches_postal_code(value), False)

    def test_defaults_pin_pattern_in_config_without_changing_full_source_catalog(self):
        self.assertEqual("thai-synthetic-v16", g.GENERATOR_VERSION)
        self.assertEqual(PATTERN, g.GenerationConfig().to_dict()["postal_code_pattern"])
        self.assertEqual(Decimal("0"), g.GenerationConfig().three_token_percent)
        self.assertEqual("detailed", g.GenerationConfig().address_profile)
        self.assertEqual(7436, len(g.load_location_catalog().locations))
        self.assertEqual(1433, len(self.targets))
        self.assertEqual(self.target_codes, self.ctx.generation_location_codes)
        self.assertTrue(any(not re.fullmatch(PATTERN, loc.postal_code) for loc in self.ctx.location_catalog.locations))
        args = g.build_argument_parser().parse_args([])
        self.assertEqual(10000, args.count)
        self.assertEqual("UZBEKISTAN.txt", args.output.name)
        self.assertEqual("address_pattern_log.txt", args.provenance_output.name)

    def test_10000_records_match_source_postal_scope_coverage_and_balanced_cycles(self):
        self.assertEqual((10, 165, 1433), (
            len({r.location.province_code for r in self.records}),
            len({r.location.district_code for r in self.records}),
            len({r.location.subdistrict_code for r in self.records})))
        usage = Counter(r.location.subdistrict_code for r in self.records)
        self.assertEqual(set(self.target_codes), set(usage))
        self.assertEqual({6: 31, 7: 1402}, dict(Counter(usage.values())))
        self.assertEqual(10000, len({r.address_key for r in self.records}))
        self.assertEqual(10000, len({r.name for r in self.records}))
        self.assertEqual(10000, len({r.given_name for r in self.records}))
        self.assertEqual({1: 9610, 2: 195}, dict(Counter(Counter(r.family_name for r in self.records).values())))
        for r in self.records:
            loc = self.ctx.location_catalog.locations_by_subdistrict[r.location.subdistrict_code]
            self.assertEqual(loc, r.location)
            self.assertRegex(loc.postal_code, r"^3[0-9]{3}0$")
            lines = r.to_lines()
            self.assertEqual(7, len(lines))
            self.assertEqual("Thailand", lines[0])
            self.assertEqual([r.given_name, r.family_name], r.name.split(" "))
            self.assertEqual("", r.title)
            self.assertEqual("", r.additional_name)
            self.assertEqual("two_word", r.name_layout)
            self.assertEqual(loc.province_th, lines[2])
            self.assertEqual(loc.district_th, lines[3])
            self.assertTrue(lines[5].endswith(("แขวง" if loc.province_code == "10" else "ตำบล") + loc.subdistrict_th))
            self.assertEqual(loc.postal_code, lines[6])
            g.validate_rendered_record_lines(lines, numeric_style="thai")

    def test_default_full_input_and_all_matching_input_share_context_fingerprint(self):
        full = self.generate(self.ctx.location_catalog.locations)
        selected = self.generate(self.targets)
        self.assertEqual([r.to_lines() for r in self.small], [r.to_lines() for r in full])
        self.assertEqual([r.to_lines() for r in self.small], [r.to_lines() for r in selected])
        self.assertEqual(self.ctx.fingerprint, self.small[0].batch.context_fingerprint)
        self.assertEqual(self.ctx.fingerprint, selected[0].batch.context_fingerprint)
        self.assertEqual(self.ctx.fingerprint, replace(self.ctx, location_codes=self.target_codes).fingerprint)
        subset = self.targets[:2]
        codes = tuple(sorted(loc.subdistrict_code for loc in subset))
        scoped = replace(self.ctx, location_codes=codes)
        self.assertEqual(codes, scoped.generation_location_codes)
        records = self.generate(subset, total=20)
        self.assertEqual({code: 10 for code in codes}, dict(Counter(r.location.subdistrict_code for r in records)))
        self.assertEqual(scoped.fingerprint, records[0].batch.context_fingerprint)
        g.validate_records(records, context=scoped)
        with tempfile.TemporaryDirectory() as temp:
            pair = Path(temp) / "subset.txt", Path(temp) / "subset.jsonl"
            g.save_queue(records, *pair, seed=42, context=scoped)
            g.validate_queue_pair(*pair, expected_total=20, context=scoped, semantic=True)

    def test_invalid_nonmatching_inputs_and_scopes_fail_before_writes(self):
        outside = next(loc for loc in self.ctx.location_catalog.locations if not re.fullmatch(PATTERN, loc.postal_code))
        valid = self.targets[0]
        for codes in ((outside.subdistrict_code,), tuple(sorted((valid.subdistrict_code, outside.subdistrict_code)))):
            with self.subTest(scope=codes), self.assertRaises(g.GenerationError):
                replace(self.ctx, location_codes=codes)
        wrong_valid_postal = replace(valid, postal_code="30005")
        relabelled_outside = replace(outside, postal_code="30000")
        with tempfile.TemporaryDirectory() as temp:
            pair = Path(temp) / "q.txt", Path(temp) / "p.jsonl"
            pair[0].write_bytes(b"old queue\n")
            pair[1].write_bytes(b"old provenance\n")
            before = [p.read_bytes() for p in pair]
            for locations in ((), (outside,), (wrong_valid_postal,), (relabelled_outside,), (valid, relabelled_outside)):
                with self.subTest(locations=locations), self.assertRaises(g.GenerationError):
                    records = self.generate(locations)
                    g.save_queue(records, *pair, seed=42)
                self.assertEqual(before, [p.read_bytes() for p in pair])
            no_matches = replace(self.ctx.location_catalog, locations=(outside,))
            with patch.object(core, "load_location_catalog", return_value=no_matches), \
                    redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
                self.assertNotEqual(0, g.main(["--count", "7", "--seed", "42",
                    "--output", str(pair[0]), "--provenance-output", str(pair[1])]))
            self.assertEqual(before, [p.read_bytes() for p in pair])

    def test_names_remain_exact_v15_and_both_profiles_keep_split_addresses(self):
        previous, _ = v15.generate_records(total=17, seed=42)
        self.assertEqual([r.name for r in previous], [r.name for r in self.small])
        self.assertTrue(any(not re.fullmatch(PATTERN, r.location.postal_code) for r in previous))
        for profile, digits in (("compact", "ascii"), ("detailed", "thai")):
            records = self.generate(address_profile=profile, numeric_style=digits)
            self.assertEqual([r.name for r in self.small], [r.name for r in records])
            self.assertEqual([r.address_key for r in self.small], [r.address_key for r in records])
            for r in records:
                g.validate_rendered_record_lines(r.to_lines(), numeric_style=digits)
                self.assertRegex(r.to_lines()[6], r"^3[0-9]{3}0$")
                self.assertNotIn("รหัสไปรษณีย์", " ".join(r.to_lines()[4:6]))
                self.assertNotIn("ประเทศไทย", " ".join(r.to_lines()[4:6]))

    def test_new_queue_roundtrip_replay_suffix_and_rehashed_wrong_postal_tampering(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            pair = root / "q.txt", root / "p.jsonl"
            g.save_queue(self.small, *pair, seed=42)
            lines = pair[0].read_text(encoding="utf8").splitlines()
            raw = pair[1].read_text(encoding="utf8").splitlines()
            self.assertEqual(119, len(lines))
            self.assertEqual(17, len(raw))
            self.assertTrue(all(re.fullmatch(PATTERN, s) for s in lines[6::7]))
            for row, r in zip(map(json.loads, raw), self.small):
                self.assertEqual(PATTERN, row["batch"]["postal_code_pattern"])
                self.assertEqual(r.location.postal_code, row["location"]["postal_code"])
            g.validate_queue_pair(*pair, expected_total=17, semantic=True)
            second = root / "repeat.txt", root / "repeat.jsonl"
            g.save_queue(self.generate(), *second, seed=42)
            self.assertEqual([hashlib.sha256(p.read_bytes()).hexdigest() for p in pair],
                             [hashlib.sha256(p.read_bytes()).hexdigest() for p in second])
            changed = list(lines)
            changed[6] = "40000"
            payloads = [json.loads(p) for p in raw]
            payloads[0]["block_sha256"] = g.address_block_sha256(changed[:7])
            payloads[0]["location"]["postal_code"] = "40000"
            pair[0].write_text("\n".join(changed) + "\n", encoding="utf8")
            pair[1].write_text("".join(json.dumps(p, ensure_ascii=False, sort_keys=True) + "\n" for p in payloads), encoding="utf8")
            with self.assertRaises(g.GenerationError):
                g.validate_queue_pair(*pair, expected_total=17, semantic=True)
            pair[0].write_text("\n".join(lines[21:]) + "\n", encoding="utf8")
            pair[1].write_text("\n".join(raw[3:]) + "\n", encoding="utf8")
            g.validate_queue_pair(*pair, expected_total=14, semantic=True)

    def test_cli_profiles_and_digits_check_only_preserves_pair_and_main_writer_matches_scope(self):
        with tempfile.TemporaryDirectory() as temp:
            pair = Path(temp) / "q.txt", Path(temp) / "p.jsonl"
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
            with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
                self.assertEqual(0, g.main(["--count", "7", "--seed", "42",
                    "--output", str(pair[0]), "--provenance-output", str(pair[1])]))
            self.assertTrue(all(re.fullmatch(PATTERN, value) for value in pair[0].read_text(encoding="utf8").splitlines()[6::7]))
            g.validate_queue_pair(*pair, expected_total=7, semantic=True)

    def test_old_v15_nationwide_full_and_suffix_remain_readable(self):
        records, seed = v15.generate_records(total=17, seed=42)
        self.assertTrue(any(not re.fullmatch(PATTERN, r.location.postal_code) for r in records))
        with tempfile.TemporaryDirectory() as temp:
            pair = Path(temp) / "v15.txt", Path(temp) / "v15.jsonl"
            v15.save_queue(records, *pair, seed=seed)
            before = [p.read_bytes() for p in pair]
            g.validate_queue_pair(*pair, expected_total=17, semantic=True)
            self.assertEqual(before, [p.read_bytes() for p in pair])
            lines = pair[0].read_text(encoding="utf8").splitlines()
            raw = pair[1].read_text(encoding="utf8").splitlines()
            pair[0].write_text("\n".join(lines[21:]) + "\n", encoding="utf8")
            pair[1].write_text("\n".join(raw[3:]) + "\n", encoding="utf8")
            g.validate_queue_pair(*pair, expected_total=14, semantic=True)

    def test_review_exact_target_fields_pending_and_new_old_sources_are_protected(self):
        packet = review.build_review_packet(self.small, 42, self.ctx)
        self.assertEqual("thai-synthetic-v16", packet["batch"]["generator_version"])
        self.assertEqual(PATTERN, packet["batch"]["postal_code_pattern"])
        addresses = [s["content"] for s in packet["subjects"] if s["kind"] == "address_lines"]
        self.assertEqual({r.address1 for r in self.small}, {s["address1"] for s in addresses})
        self.assertEqual({r.to_lines()[5] for r in self.small}, {s["address2_th"] for s in addresses})
        self.assertTrue(all(re.fullmatch(PATTERN, s["postal_code_for_context_only"]) for s in addresses))
        self.assertTrue(all(s["review"]["decision"] == "pending" for s in packet["subjects"]))
        self.assertIsNone(packet["reviewer"])
        names = {p.name for p in self.ctx.source_paths}
        with tempfile.TemporaryDirectory() as temp:
            for filename in ("thai_generator_v16.py", "thai_language_review_v16.py", "thai_generator_v15.py", "thai_language_review_v15.py"):
                self.assertIn(filename, names)
                path = ROOT / filename
                before = path.read_bytes()
                with self.subTest(source=filename), self.assertRaises(g.GenerationError):
                    g.save_queue(self.small, path, Path(temp) / "protected.jsonl", seed=42)
                self.assertEqual(before, path.read_bytes())


if __name__ == "__main__":
    unittest.main()
