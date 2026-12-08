# Historical v5/v6/v7 compatibility regressions. Public v8 is tested separately.
import io
import json
import os
import random
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from dataclasses import replace
from pathlib import Path
from unittest.mock import patch
from collections import Counter


PROJECT_ROOT = Path(__file__).resolve().parents[1]
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

import country_queue_helper
import thai_legacy as gen_thai


class SyntheticThaiGeneratorTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.geography_path = PROJECT_ROOT / "data" / "thailand_geography.json"
        cls.location_catalog = gen_thai.load_location_catalog(cls.geography_path)
        cls.locations = cls.location_catalog.locations
        cls.name_corpus = gen_thai.load_name_corpus()
        cls.village_catalog = gen_thai.load_village_catalog(
            locations=cls.locations
        )

    def generate(self, total=250, seed=24680, **kwargs):
        return gen_thai.generate_records(
            self.locations,
            total=total,
            seed=seed,
            name_corpus=self.name_corpus,
            village_catalog=self.village_catalog,
            location_catalog=self.location_catalog,
            **kwargs,
        )

    def test_reference_assets_and_name_sources_are_complete(self):
        reference = gen_thai.load_admin_reference()
        self.assertEqual(77, len(reference.provinces))
        self.assertEqual(928, len(reference.districts))
        self.assertEqual(7_436, len(reference.subdistricts))
        self.assertEqual(7_436, len(self.locations))
        self.assertEqual(77, len({location.province_code for location in self.locations}))
        self.assertEqual(928, len({location.district_code for location in self.locations}))
        self.assertGreaterEqual(len(self.village_catalog.relations), 50_000)
        self.assertGreaterEqual(
            len(self.village_catalog.villages_by_subdistrict),
            6_000,
        )

        corpus = self.name_corpus
        self.assertGreaterEqual(len(corpus.first_names), 11_000)
        self.assertGreaterEqual(len(corpus.surnames), 9_800)
        self.assertEqual(9, len(corpus.exact_two_token_surnames))
        self.assertTrue(
            all(gen_thai.is_valid_thai_name_token(name) for name in corpus.first_names)
        )
        self.assertTrue(
            all(gen_thai.is_valid_thai_name_token(name) for name in corpus.surnames)
        )
        for surname in corpus.exact_two_token_surnames:
            components = surname.split()
            self.assertEqual(2, len(components))
            self.assertTrue(
                all(gen_thai.is_valid_thai_name_token(component) for component in components)
            )
            self.assertLessEqual(
                gen_thai.count_thai_consonants(surname), gen_thai.MAX_DEFAULT_SURNAME_CONSONANTS)
        self.assertTrue(gen_thai.BLOCKED_FIRST_NAMES_TH.isdisjoint(corpus.first_names))
        self.assertEqual("versioned_reference_match", gen_thai.ADMIN_EVIDENCE)

    def test_name_token_filter_rejects_marks_and_repetition_marks(self):
        for invalid in ("๑๒", "฿ก", "ๆๆ", "กๆ", "ๆก", "่ก", "ๅก", "A"):
            self.assertFalse(gen_thai.is_valid_thai_name_token(invalid), invalid)
        for valid in ("เอก", "ฤทธิ์"):
            self.assertTrue(gen_thai.is_valid_thai_name_token(valid), valid)

    def test_default_profile_generates_only_two_token_long_source_names(self):
        records, effective_seed = self.generate(total=1_000, seed=20260818)
        self.assertEqual(20260818, effective_seed)
        self.assertEqual(1_000, len({record.name for record in records}))
        self.assertEqual(Counter({2: 1000}), Counter(len(r.name.split()) for r in records))
        pool = gen_thai.long_surname_pool(self.name_corpus)
        for record in records:
            self.assertEqual("", record.additional_name)
            self.assertIn(record.given_name, self.name_corpus.first_names)
            self.assertIn(record.family_name, pool)
            self.assertEqual(f"{record.given_name} {record.family_name}", record.name)
            self.assertEqual(2, len(set(record.name.split())))
            self.assertEqual(gen_thai.NAME_EVIDENCE, record.validation.name_source)

    def test_location_and_postal_mutations_are_rejected_at_record_validation(self):
        records, _ = self.generate(total=10, seed=9001)
        original = records[0]
        for field_name, bad_value in (
            ("province_th", "ทดสอบ"),
            ("district_th", "ทดสอบ"),
            ("subdistrict_th", "ทดสอบ"),
            ("postal_code", "99999"),
        ):
            changed_location = replace(original.location, **{field_name: bad_value})
            changed_record = replace(original, location=changed_location)
            with self.assertRaisesRegex(gen_thai.GenerationError, "location/postal"):
                gen_thai.validate_records(
                    [changed_record],
                    self.name_corpus,
                    self.village_catalog,
                    location_catalog=self.location_catalog,
                )

    def test_serialized_field_validation_blocks_multiline_whitespace_and_latin(self):
        lines = [
            "Thailand",
            "เอก ณ นคร",
            "กรุงเทพมหานคร",
            "พระนคร",
            "บ้านเลขที่ ๑, หมู่ ๑, บ้านทดสอบ",
            "แขวง พระบรมมหาราชวัง",
            "10200",
        ]
        self.assertEqual(6, gen_thai.seven_line_payload(lines).count("\n"))
        gen_thai.validate_rendered_record_lines(lines)
        for injection in ("\nแทรก", "\rแทรก", "\u2028แทรก", "\tแทรก", " "):
            bad_lines = list(lines)
            bad_lines[1] += injection
            with self.assertRaises(gen_thai.GenerationError):
                gen_thai.seven_line_payload(bad_lines)
        for index in range(1, 6):
            bad_lines = list(lines)
            bad_lines[index] += " ABC"
            with self.assertRaisesRegex(gen_thai.GenerationError, "Latin"):
                gen_thai.validate_rendered_record_lines(bad_lines)

    def test_village_placeholders_are_not_rendered_as_duplicate_names(self):
        placeholders = [
            village
            for village in self.village_catalog.relations.values()
            if village.name_kind == "number_only_label"
        ]
        self.assertGreaterEqual(len(placeholders), 128)
        placeholder = next(
            village
            for village in placeholders
            if village.subdistrict_code == "130201" and village.moo_number == 1
        )
        metadata = gen_thai.AddressMetadata(
            pattern="V1_VERIFIED_MOO_RELATION",
            house_number="123/4",
            address_evidence=placeholder.relation_evidence,
            village=placeholder,
        )
        rendered = gen_thai.format_address1(metadata)
        self.assertEqual(1, rendered.count("หมู่"))
        self.assertNotIn(placeholder.raw_source_label, rendered)
        self.assertEqual("บ้านเลขที่ ๑๒๓/๔, หมู่ ๑", rendered)
        for subdistrict_code, moo_number in (("130207", 5), ("130303", 2)):
            village = self.village_catalog.relations[(subdistrict_code, moo_number)]
            self.assertEqual("number_only_label", village.name_kind)
            address = gen_thai.format_address1(
                gen_thai.AddressMetadata(
                    pattern="V1_VERIFIED_MOO_RELATION",
                    house_number="77",
                    address_evidence=village.relation_evidence,
                    village=village,
                )
            )
            self.assertEqual(1, address.count("หมู่"))
            self.assertNotIn(village.raw_source_label, address)
        self.assertEqual(2, gen_thai._number_only_moo_label("หมู่ที่ 2"))
        self.assertIsNone(gen_thai._number_only_moo_label("บ้านทดสอบ"))
        for invalid in (True, 1.5, "1"):
            with self.assertRaises(gen_thai.GenerationError):
                gen_thai._parse_strict_moo_number(invalid, "moo")

    def test_village_loader_rejects_source_id_and_placeholder_mismatch(self):
        source = json.loads(gen_thai.VILLAGE_CATALOG_FILE.read_text(encoding="utf-8"))
        placeholder_index = next(
            index
            for index, row in enumerate(source["villages"])
            if row["name_th"].startswith("หมู่ที่")
        )
        with tempfile.TemporaryDirectory() as temporary_directory:
            root = Path(temporary_directory)
            asset_path = root / "villages.json"
            manifest_path = root / "manifest.json"

            def write_fixture():
                asset_path.write_text(json.dumps(source, ensure_ascii=False), encoding="utf-8")
                manifest_path.write_text(
                    json.dumps(
                        {"asset": asset_path.name, "asset_sha256": gen_thai.sha256_file(asset_path)}
                    ),
                    encoding="utf-8",
                )

            original_id = source["villages"][0]["source_id"]
            source["villages"][0]["source_id"] = "00000000"
            write_fixture()
            with self.assertRaisesRegex(gen_thai.GenerationError, "source_id"):
                gen_thai.load_village_catalog(
                    asset_path, manifest_path, self.locations, local_override_path=None
                )
            source["villages"][0]["source_id"] = original_id

            original_label = source["villages"][placeholder_index]["name_th"]
            source["villages"][placeholder_index]["name_th"] = "หมู่ที่ 99"
            write_fixture()
            with self.assertRaisesRegex(gen_thai.GenerationError, "placeholder moo"):
                gen_thai.load_village_catalog(
                    asset_path, manifest_path, self.locations, local_override_path=None
                )
            source["villages"][placeholder_index]["name_th"] = original_label

    def test_khao_thalu_has_current_canonical_moo_fixture_and_aliases(self):
        khao_thalu = self.location_catalog.locations_by_subdistrict["860710"]
        villages = {
            village.moo_number: village
            for village in self.village_catalog.for_location(khao_thalu)
        }
        self.assertEqual(set(range(1, 12)), set(villages))
        self.assertEqual("บ้านถ้ำน้ำลอด", villages[4].canonical_name)
        self.assertIn("บ้านถ้ำน้ำลอดน้อย", villages[4].source_variants)
        self.assertEqual((), villages[4].aliases)
        self.assertEqual("บ้านถ้ำน้ำลอดน้อย", villages[4].raw_source_label)
        self.assertEqual("บ้านช่องบอน", villages[5].canonical_name)
        self.assertIn("บ้านช่องบอน (ปลายคลองน้ำทุน)", villages[5].source_variants)
        self.assertTrue(
            all(
                village.relation_evidence == gen_thai.VILLAGE_LOCAL_EVIDENCE
                for village in villages.values()
            )
        )
        fake_village = gen_thai.Village(
            subdistrict_code="860710",
            moo_number=13,
            display_name="บ้านทดสอบ",
            canonical_name="บ้านทดสอบ",
            raw_source_label="บ้านทดสอบ",
            name_kind="canonical_name",
            source_id="local-cross-check:860710:13",
            source_kind="local_cross_checked",
        )
        fake_metadata = gen_thai.AddressMetadata(
            pattern="V1_VERIFIED_MOO_RELATION",
            house_number="390",
            address_evidence=fake_village.relation_evidence,
            village=fake_village,
        )
        fake_candidate = gen_thai.AddressCandidate(
            gen_thai.format_address1(fake_metadata), fake_metadata
        )
        self.assertIn(
            "invalid_village_relation",
            gen_thai.candidate_hard_rejection_reasons(
                khao_thalu, fake_candidate, self.village_catalog
            ),
        )

    def test_address_metadata_is_strict_and_candidate_validator_never_throws(self):
        records, _ = self.generate(total=1_000, seed=20260907)
        self.assertEqual(set(gen_thai.ADDRESS_PATTERNS), {record.pattern for record in records})
        self.assertTrue(any("/" in record.address_metadata.house_number for record in records))
        for record in records:
            metadata = record.address_metadata
            self.assertIsNone(gen_thai.ASCII_DIGIT_RE.search(record.address1))
            self.assertIsNotNone(gen_thai.THAI_DIGIT_RE.search(record.address1))
            main_house_number = int(metadata.house_number.split("/", 1)[0])
            self.assertLessEqual(main_house_number, 5_999)
            self.assertEqual(gen_thai.HOUSE_NUMBER_PROFILE, metadata.house_number_profile)
            if metadata.village is not None and metadata.village.name_kind == "number_only_label":
                self.assertEqual(1, record.address1.count("หมู่"))

        house_metadata = gen_thai.AddressMetadata(
            pattern="H1_SYNTHETIC_HOUSE",
            house_number="12",
            address_evidence=gen_thai.HOUSE_EVIDENCE,
            floor=-99,
            room="garbage",
        )
        house_candidate = gen_thai.AddressCandidate(
            gen_thai.format_address1(house_metadata), house_metadata
        )
        self.assertIn(
            "invalid_house_metadata",
            gen_thai.candidate_hard_rejection_reasons(
                self.locations[0], house_candidate, self.village_catalog
            ),
        )
        building_record = next(
            record for record in records if record.pattern == "B1_SYNTHETIC_BUILDING"
        )
        broken_metadata = replace(building_record.address_metadata, floor=0)
        broken_candidate = gen_thai.AddressCandidate(building_record.address1, broken_metadata)
        reasons = gen_thai.candidate_hard_rejection_reasons(
            building_record.location, broken_candidate, self.village_catalog
        )
        self.assertIn("invalid_building_geometry", reasons)
        bool_site_metadata = replace(building_record.address_metadata, site_number=True)
        bool_site_candidate = gen_thai.AddressCandidate(
            building_record.address1, bool_site_metadata
        )
        self.assertIn(
            "invalid_building_geometry",
            gen_thai.candidate_hard_rejection_reasons(
                building_record.location, bool_site_candidate, self.village_catalog
            ),
        )

    def test_location_schedule_and_reproducibility(self):
        for count in (1, 2, 3, 10, 76, 77, 78, 100, 10_000):
            schedule = gen_thai.build_location_schedule(
                self.locations, count, random.Random(10_000 + count)
            )
            self.assertEqual(count, len(schedule))
            pool_size = len(self.locations)
            for start in range(0, count, pool_size):
                cycle = schedule[start:start + pool_size]
                self.assertEqual(len(cycle), len({location.subdistrict_code for location in cycle}))
            quota_schedule = gen_thai.build_location_schedule(
                self.locations, count, random.Random(10_000 + count), policy="mueang_quota")
            self.assertEqual(round(count * gen_thai.MUEANG_CITY_TARGET_SHARE),
                             sum(location.is_mueang_city for location in quota_schedule))
            if count >= 77:
                self.assertEqual(77, len({location.province_code for location in schedule[:77]}))
        first, _ = self.generate(total=250, seed=111)
        repeated, _ = self.generate(total=250, seed=111)
        different, _ = self.generate(total=250, seed=112)
        self.assertEqual([record.to_lines() for record in first], [record.to_lines() for record in repeated])
        self.assertNotEqual([record.to_lines() for record in first], [record.to_lines() for record in different])

    def test_three_full_batches_keep_name_mix_contract_and_uniqueness(self):
        for seed in (20260818, 20260907, 42):
            records, effective_seed = self.generate(total=10_000, seed=seed)
            self.assertEqual(seed, effective_seed)
            self.assertEqual(10_000, len(records))
            self.assertEqual({location.subdistrict_code for location in self.locations},
                             {record.location.subdistrict_code for record in records})
            self.assertEqual(set(self.location_catalog.reference.districts),
                             {record.location.district_code for record in records})
            self.assertEqual(10_000, len({record.name for record in records}))
            self.assertEqual(10_000, len({record.address_key for record in records}))
            self.assertEqual(Counter({2: 10_000}), Counter(
                len(record.name.split()) for record in records
            ))
            role_values = (
                ([record.given_name for record in records], self.name_corpus.first_names),
                ([record.additional_name for record in records if record.additional_name], self.name_corpus.first_names),
                ([record.family_name for record in records], gen_thai.long_surname_pool(self.name_corpus)),
            )
            for tokens, pool in role_values:
                counts = Counter(tokens)
                self.assertEqual(min(len(tokens), len(pool)), len(counts))
                if tokens:
                    self.assertEqual((len(tokens) + len(pool) - 1) // len(pool), max(counts.values()))
                for start in range(0, len(tokens), len(pool)):
                    cycle = tokens[start:start + len(pool)]
                    self.assertEqual(len(cycle), len(set(cycle)))
            for record in records[:100]:
                lines = record.to_lines()
                self.assertEqual(7, len(lines))
                self.assertEqual("Thailand", lines[0])
                self.assertRegex(lines[6], r"^[0-9]{5}$")
                gen_thai.validate_rendered_record_lines(lines)
            gen_thai.validate_records(
                records,
                self.name_corpus,
                self.village_catalog,
                location_catalog=self.location_catalog,
            )

    def test_queue_provenance_round_trip_and_statistics(self):
        records, seed = self.generate(total=250, seed=24680)
        with tempfile.TemporaryDirectory() as temporary_directory:
            root = Path(temporary_directory)
            output_path = root / "queue.txt"
            provenance_path = root / "provenance.jsonl"
            gen_thai.save_queue(
                records,
                output_path,
                provenance_path,
                seed=seed,
                catalog_sha256=self.location_catalog.source_sha256,
                name_corpus_sha256=self.name_corpus.source_sha256,
                admin_reference_sha256=self.location_catalog.reference.source_sha256,
                village_catalog_sha256=self.village_catalog.source_sha256,
            )
            self.assertEqual(250 * 7, len(output_path.read_text(encoding="utf-8").splitlines()))
            provenance_lines = provenance_path.read_text(encoding="utf-8").splitlines()
            self.assertEqual(250, len(provenance_lines))
            payloads = [json.loads(line) for line in provenance_lines]
            first = payloads[0]
            self.assertEqual(2, first["schema_version"])
            self.assertEqual("synthetic_consistent", first["data_kind"])
            self.assertEqual(gen_thai.NAME_PROFILE, first["name"]["profile"])
            self.assertEqual(Counter({2: 250}), Counter(
                payload["name"]["full_name_token_count"] for payload in payloads
            ))
            for payload in payloads:
                name = payload["name"]
                expected_count = 3 if name["additional_name"] else 2
                self.assertEqual(expected_count, name["full_name_token_count"])
                self.assertEqual(
                    "synthetic_additional_given_name_token" if expected_count == 3 else None,
                    name["additional_name_role"],
                )
            self.assertRegex(first["record_id"], r"^syn-[0-9a-f]{16}-[0-9]{5,}$")
            self.assertRegex(first["pattern"], r"^[UR][0-9]_[A-Z0-9_]+$")
            self.assertEqual(
                first["block_sha256"],
                country_queue_helper.address_block_sha256(
                    output_path.read_text(encoding="utf-8").splitlines()[:7]
                ),
            )
            gen_thai.validate_queue_pair(output_path, provenance_path, expected_total=250)
            original_base_dir = country_queue_helper.BASE_DIR
            country_queue_helper.BASE_DIR = root
            try:
                _, _, consumer_lines = country_queue_helper.read_and_validate_provenance(
                    {"file_name": output_path.name, "provenance_file_name": provenance_path.name},
                    output_path.read_text(encoding="utf-8").splitlines(),
                )
            finally:
                country_queue_helper.BASE_DIR = original_base_dir
            self.assertEqual(250, len(consumer_lines))

            statistics = io.StringIO()
            with redirect_stdout(statistics):
                gen_thai.print_statistics(records, seed, self.name_corpus)
            text = statistics.getvalue()
            self.assertIn(f"name_profile={gen_thai.NAME_PROFILE}", text)
            self.assertIn(f"available_single_token_surnames={len(self.name_corpus.surnames):,}", text)
            self.assertIn("name_diversity=", text)
            self.assertIn("address_signatures=", text)
            self.assertIn("house_number_bins=", text)
            self.assertIn("name_token_counts", text)

    def test_save_queue_rejects_same_or_source_path_before_write_and_rolls_back(self):
        records, seed = self.generate(total=10, seed=555)
        with tempfile.TemporaryDirectory() as temporary_directory:
            root = Path(temporary_directory)
            same_path = root / "same.txt"
            same_path.write_text("sentinel", encoding="utf-8")
            with self.assertRaisesRegex(gen_thai.GenerationError, "cùng một path"):
                gen_thai.save_queue(
                    records,
                    same_path,
                    same_path,
                    seed=seed,
                    catalog_sha256=self.location_catalog.source_sha256,
                    name_corpus_sha256=self.name_corpus.source_sha256,
                )
            self.assertEqual("sentinel", same_path.read_text(encoding="utf-8"))

            protected_hash = gen_thai.sha256_file(self.geography_path)
            with self.assertRaisesRegex(gen_thai.GenerationError, "source/catalog"):
                gen_thai.save_queue(
                    records,
                    self.geography_path,
                    root / "provenance.jsonl",
                    seed=seed,
                    catalog_sha256=self.location_catalog.source_sha256,
                    name_corpus_sha256=self.name_corpus.source_sha256,
                )
            self.assertEqual(protected_hash, gen_thai.sha256_file(self.geography_path))

            custom_source = root / "custom-source.json"
            custom_source.write_text("custom source", encoding="utf-8")
            with self.assertRaisesRegex(gen_thai.GenerationError, "source/catalog"):
                gen_thai.save_queue(
                    records,
                    custom_source,
                    root / "custom-provenance.jsonl",
                    seed=seed,
                    catalog_sha256=self.location_catalog.source_sha256,
                    name_corpus_sha256=self.name_corpus.source_sha256,
                    protected_source_paths=(custom_source,),
                )
            self.assertEqual("custom source", custom_source.read_text(encoding="utf-8"))

            output_path = root / "queue.txt"
            provenance_path = root / "provenance.jsonl"
            real_replace = os.replace
            calls = 0

            def fail_second_replace(source, destination):
                nonlocal calls
                calls += 1
                if calls == 2:
                    raise OSError("injected publish failure")
                return real_replace(source, destination)

            with patch.object(gen_thai.os, "replace", side_effect=fail_second_replace):
                with self.assertRaises(OSError):
                    gen_thai.save_queue(
                        records,
                        output_path,
                        provenance_path,
                        seed=seed,
                        catalog_sha256=self.location_catalog.source_sha256,
                        name_corpus_sha256=self.name_corpus.source_sha256,
                    )
            self.assertFalse(output_path.exists())
            self.assertFalse(provenance_path.exists())
            self.assertFalse(list(root.glob(".*.tmp")))

            output_path.write_text("old queue", encoding="utf-8")
            provenance_path.write_text("old provenance", encoding="utf-8")
            calls = 0

            def fail_publish_provenance(source, destination):
                nonlocal calls
                calls += 1
                if calls == 4:
                    raise OSError("injected second publish failure")
                return real_replace(source, destination)

            with patch.object(
                gen_thai.os,
                "replace",
                side_effect=fail_publish_provenance,
            ):
                with self.assertRaises(OSError):
                    gen_thai.save_queue(
                        records,
                        output_path,
                        provenance_path,
                        seed=seed,
                        catalog_sha256=self.location_catalog.source_sha256,
                        name_corpus_sha256=self.name_corpus.source_sha256,
                    )
            self.assertEqual("old queue", output_path.read_text(encoding="utf-8"))
            self.assertEqual(
                "old provenance",
                provenance_path.read_text(encoding="utf-8"),
            )

    def test_check_only_cli_and_invalid_arguments(self):
        with tempfile.TemporaryDirectory() as temporary_directory:
            root = Path(temporary_directory)
            output_path = root / "queue.txt"
            provenance_path = root / "provenance.jsonl"
            with redirect_stdout(io.StringIO()):
                exit_code = gen_thai.main(
                    [
                        "--count", "100", "--seed", "999", "--geography", str(self.geography_path),
                        "--output", str(output_path), "--provenance-output", str(provenance_path),
                        "--check-only",
                    ]
                )
            self.assertEqual(0, exit_code)
            self.assertFalse(output_path.exists())
            self.assertFalse(provenance_path.exists())
        parser = gen_thai.build_argument_parser()
        with redirect_stderr(io.StringIO()):
            with self.assertRaises(SystemExit):
                parser.parse_args(["--count", "0"])
            with self.assertRaises(SystemExit):
                parser.parse_args(["--seed", "-1"])


if __name__ == "__main__":
    unittest.main()
