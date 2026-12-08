# Historical v5/v6/v7 compatibility regressions. Public v8 is tested separately.
import io
import json
import tempfile
import unittest
from contextlib import redirect_stdout
from dataclasses import replace
from pathlib import Path
from unittest.mock import patch

import thai_legacy as g
import thai_language_review as review


class DetailedThaiAddressTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.context = g._default_generation_context()
        cls.records, cls.seed = g.generate_records(
            cls.context.location_catalog.locations, total=1000, seed=20260930)
        cls.compact, _ = g.generate_records(
            cls.context.location_catalog.locations, total=1000, seed=cls.seed,
            address_profile="compact")

    def save(self, records, root, context=None):
        ctx = self.context if context is None else context
        g.save_queue(records, root / "queue.txt", root / "provenance.jsonl",
                     seed=self.seed, catalog_sha256=ctx.location_catalog.source_sha256,
                     name_corpus_sha256=ctx.name_corpus.source_sha256, context=ctx)

    def test_both_lines_longer_with_same_tokens_location_and_geometry(self):
        self.assertEqual(set(g.ADDRESS_PATTERNS), {r.pattern for r in self.records})
        for detailed, compact in zip(self.records, self.compact):
            self.assertEqual(detailed.name, compact.name)
            self.assertEqual(detailed.location, compact.location)
            self.assertEqual(detailed.address_metadata, compact.address_metadata)
            self.assertEqual(detailed.validation, compact.validation)
            full, short = detailed.to_lines(), compact.to_lines()
            self.assertEqual(7, len(full))
            self.assertEqual(full[:4], short[:4])
            self.assertEqual(full[6], short[6])
            self.assertGreater(len(full[4]), len(short[4]))
            self.assertGreater(len(full[5]), len(short[5]))
            self.assertTrue(full[5].startswith(detailed.location.address2_th))
            self.assertIn(full[5], full[4])
            g.validate_rendered_record_lines(full)

    def test_bangkok_and_province_labels_use_correct_roles(self):
        locations = self.context.location_catalog.locations
        bangkok = next(l for l in locations if l.province_code == "10")
        ordinary = next(l for l in locations if l.province_code != "10")
        self.assertEqual(
            f"แขวง {bangkok.subdistrict_th} เขต {bangkok.district_th} {bangkok.province_th}",
            g.format_address2(bangkok, "detailed"))
        self.assertEqual(
            f"ตำบล {ordinary.subdistrict_th} อำเภอ {ordinary.district_th} จังหวัด {ordinary.province_th}",
            g.format_address2(ordinary, "detailed"))
        for location in (bangkok, ordinary):
            self.assertEqual(location.address2_th, g.format_address2(location, "compact"))

    def test_invalid_profile_and_missing_location_are_rejected(self):
        for value in (None, True, 1, [], {}, "", "longer"):
            with self.subTest(value=value), self.assertRaises(g.GenerationError):
                g.GenerationConfig(address_profile=value)
            with self.subTest(value=value), self.assertRaises(g.GenerationError):
                g.generate_records(self.context.location_catalog.locations, total=1,
                                   seed=0, address_profile=value)
        with self.assertRaises(g.GenerationError):
            g.format_address1(self.records[0].address_metadata, address_profile="detailed")

    def test_true_old_compact_v6_and_v5_fixtures_read_without_migration(self):
        for name in ("thai_v6_compact", "thai_v5", "thai_v6_compact_frozen", "thai_v6_detailed_frozen"):
            source = Path(__file__).parent / "fixtures" / name
            pair = (source / "queue.txt", source / "provenance.jsonl")
            before = tuple(path.read_bytes() for path in pair)
            g.validate_queue_pair(*pair)
            self.assertEqual(before, tuple(path.read_bytes() for path in pair))
            with tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                (root / "queue.txt").write_text(
                    "\n".join(pair[0].read_text(encoding="utf-8").splitlines()[7:]) + "\n",
                    encoding="utf-8", newline="\n")
                (root / "provenance.jsonl").write_text(
                    "\n".join(pair[1].read_text(encoding="utf-8").splitlines()[1:]) + "\n",
                    encoding="utf-8", newline="\n")
                g.validate_queue_pair(root / "queue.txt", root / "provenance.jsonl")

    def test_detailed_roundtrip_suffix_and_profile_fingerprints(self):
        compact_context = replace(self.context, config=g.GenerationConfig(address_profile="compact"))
        self.assertNotEqual(self.context.fingerprint, compact_context.fingerprint)
        self.assertNotEqual(self.records[0].batch.fingerprint, self.compact[0].batch.fingerprint)
        self.assertNotIn("address_profile", compact_context.config.to_dict())
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self.save(self.records, root)
            pair = (root / "queue.txt", root / "provenance.jsonl")
            g.validate_queue_pair(*pair, expected_total=1000)
            for path, skip in zip(pair, (7 * 31, 31)):
                lines = path.read_text(encoding="utf-8").splitlines()
                path.write_text("\n".join(lines[skip:]) + "\n", encoding="utf-8", newline="\n")
            g.validate_queue_pair(*pair, expected_total=969)
            with self.assertRaises(g.GenerationError):
                g.validate_queue_pair(*pair, context=compact_context)

    def test_address2_mutation_rehashed_block_still_fails_semantics(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self.save(self.records, root)
            queue_path, sidecar_path = root / "queue.txt", root / "provenance.jsonl"
            queue = queue_path.read_text(encoding="utf-8").splitlines()
            queue[5] = self.records[0].location.address2_th
            sidecar = sidecar_path.read_text(encoding="utf-8").splitlines()
            row = json.loads(sidecar[0])
            row["block_sha256"] = g.address_block_sha256(queue[:7])
            sidecar[0] = json.dumps(row, ensure_ascii=False)
            queue_path.write_text("\n".join(queue) + "\n", encoding="utf-8", newline="\n")
            sidecar_path.write_text("\n".join(sidecar) + "\n", encoding="utf-8", newline="\n")
            with self.assertRaises(g.GenerationError):
                g.validate_queue_pair(queue_path, sidecar_path)

    def test_wrong_address1_or_profile_rejected_before_staging(self):
        compact_context = replace(self.context, config=g.GenerationConfig(address_profile="compact"))
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for name in ("queue.txt", "provenance.jsonl"):
                (root / name).write_bytes(b"old data sentinel")
            for records, ctx in (([replace(self.records[0], address1=self.compact[0].address1)] + self.records[1:], self.context),
                                 (self.records, compact_context)):
                with patch.object(g, "_stage_text") as stage:
                    with self.assertRaises(g.GenerationError):
                        self.save(records, root, ctx)
                    stage.assert_not_called()
                self.assertEqual(b"old data sentinel", (root / "queue.txt").read_bytes())
                self.assertEqual(b"old data sentinel", (root / "provenance.jsonl").read_bytes())

    def test_review_packet_contains_actual_detailed_address2(self):
        packet = review.build_review_packet(self.records, self.seed, self.context)
        expected = {(r.location.subdistrict_code, r.to_lines()[5]) for r in self.records}
        for kind in ("address_lines", "location_labels"):
            actual = {(s["content"]["subdistrict_code"], s["content"]["address2_th"])
                      for s in packet["subjects"] if s["kind"] == kind}
            self.assertEqual(expected, actual)
        compact_context = replace(self.context, config=g.GenerationConfig(address_profile="compact"))
        compact_packet = review.build_review_packet(self.compact, self.seed, compact_context)
        self.assertNotEqual(packet["packet_sha256"], compact_packet["packet_sha256"])
        self.assertNotEqual(packet["batch"]["seven_line_payload_sha256"],
                            compact_packet["batch"]["seven_line_payload_sha256"])

    def test_cli_default_detailed_and_explicit_compact_check_only(self):
        for extra in ([], ["--address-profile", "compact"]):
            with tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                with redirect_stdout(io.StringIO()):
                    status = g.main(["--count", "7", "--seed", "0", "--check-only",
                                     "--output", str(root / "queue.txt"),
                                     "--provenance-output", str(root / "provenance.jsonl"), *extra])
                self.assertEqual(0, status)
                self.assertFalse((root / "queue.txt").exists())
                self.assertFalse((root / "provenance.jsonl").exists())


if __name__ == "__main__":
    unittest.main()
