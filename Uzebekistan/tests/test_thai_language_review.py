# Historical v5/v6/v7 compatibility regressions. Public v8 is tested separately.
"""Review decisions below are isolated TEST FIXTURES, never real native evidence."""

import hashlib
import io
import json
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from dataclasses import replace
from datetime import date, timedelta
from pathlib import Path
from unittest.mock import patch

import thai_legacy as g
import thai_language_review as review


class NativeLanguageReviewTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.context = g._default_generation_context()
        cls.records, cls.seed = g.generate_records(cls.context.location_catalog.locations,
            total=17, seed=20260930, name_corpus=cls.context.name_corpus,
            village_catalog=cls.context.village_catalog, location_catalog=cls.context.location_catalog)

    def packet(self):
        return review.build_review_packet(self.records, self.seed, self.context)

    def write(self, root, packet, *, filename="review.json"):
        path = root / filename
        path.write_text(json.dumps(packet, ensure_ascii=False) + "\n", encoding="utf-8")
        return path, g.sha256_file(path)

    def fixture_attestation(self, root, packet):
        # Machine validation is exercised with a disclosed fictional reviewer.
        # This attestation is deliberately not retained as production evidence.
        proof = root / "TEST_ONLY_not_a_real_native_review.txt"
        proof.write_text("TEST FIXTURE ONLY: no human or native speaker reviewed these strings.\n", encoding="utf-8")
        packet["reviewer"] = {"reviewer_id": "test-fixture", "display_name": "TEST ONLY fictional reviewer",
            "native_language": "th", "native_speaker_attested": True, "method": "human_native",
            "attestation": "TEST FIXTURE ONLY; this value tests schema handling and proves no native review."}
        packet["observed_on"] = date.today().isoformat()
        packet["evidence_file"] = proof.name
        packet["evidence_sha256"] = g.sha256_file(proof)
        return proof

    def approve(self, packet, kinds=None):
        for subject in packet["subjects"]:
            if kinds is None or subject["kind"] in kinds:
                subject["review"].update(decision="approve", orthography_ok=True,
                    natural_for_synthetic_context=True, reason="TEST FIXTURE ONLY, not a real language decision.")

    def evaluate(self, path, pin, *, require_complete=True, records=None, context=None):
        return g.validate_native_language_review(self.records if records is None else records, self.seed,
            self.context if context is None else context, path, pin, require_complete=require_complete)

    def save(self, root, **kwargs):
        return g.save_queue(self.records, root / "queue.txt", root / "provenance.jsonl", seed=self.seed,
            catalog_sha256=self.context.location_catalog.source_sha256,
            name_corpus_sha256=self.context.name_corpus.source_sha256, context=self.context, **kwargs)

    def test_packet_covers_every_used_subject_and_exact_payload(self):
        packet = self.packet()
        by_kind = {kind: [s for s in packet["subjects"] if s["kind"] == kind] for kind in review.CRITERIA}
        tokens = {r.given_name for r in self.records} | {r.additional_name for r in self.records if r.additional_name}
        self.assertEqual(tokens, {s["content"]["text"] for s in by_kind["given_name_token"]})
        self.assertEqual({r.family_name for r in self.records}, {s["content"]["text"] for s in by_kind["family_name_token"]})
        self.assertEqual({r.name for r in self.records}, {s["content"]["text"] for s in by_kind["full_name"]})
        self.assertEqual({r.location.subdistrict_code for r in self.records},
                         {s["content"]["subdistrict_code"] for s in by_kind["location_labels"]})
        self.assertEqual(len(self.records), len(by_kind["address_lines"]))
        expected = "".join("\n".join(r.to_lines()) + "\n" for r in self.records)
        self.assertEqual(hashlib.sha256(expected.encode("utf-8")).hexdigest(), packet["batch"]["seven_line_payload_sha256"])
        self.assertEqual(17, packet["batch"]["original_batch_count"])
        self.assertEqual(0, packet["batch"]["initial_three_token_count"])
        self.assertEqual({2}, {s["content"]["token_count"] for s in by_kind["full_name"]})
        self.assertTrue(all(s["review"]["decision"] == "pending" for s in packet["subjects"]))
        ids = {s["subject_id"] for s in packet["subjects"]}
        for record, refs in zip(self.records, packet["records"]):
            self.assertEqual(g.address_block_sha256(record.to_lines()), refs["block_sha256"])
            self.assertTrue(set(refs["subject_ids"]) <= ids)

    def test_export_is_exclusive_protects_sources_and_rejects_suffix(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            path = root / "pending.json"
            stats = g.export_native_language_review(self.records, self.seed, self.context, path)
            before = path.read_bytes()
            self.assertEqual("pending", stats["status"])
            self.assertIs(stats["language_reviewed_complete_batch"], False)
            with self.assertRaises(g.GenerationError):
                g.export_native_language_review(self.records, self.seed, self.context, path)
            self.assertEqual(before, path.read_bytes())
            protected = root / "active.txt"
            protected.write_bytes(b"active sentinel")
            with self.assertRaises(g.GenerationError):
                g.export_native_language_review(self.records, self.seed, self.context, protected,
                                                additional_protected_paths=(protected,))
            self.assertEqual(b"active sentinel", protected.read_bytes())
            with self.assertRaises(g.GenerationError):
                g.export_native_language_review(self.records[1:], self.seed, self.context, root / "suffix.json")
            self.assertFalse((root / "suffix.json").exists())
            for source in (g.NAME_CURATION_FILE, g.OUTPUT_FILE, g.PROVENANCE_QUEUE_FILE):
                with self.subTest(source=source), self.assertRaises(g.GenerationError):
                    g.export_native_language_review(self.records, self.seed, self.context, source)

    def test_pending_or_missing_review_blocks_writer_before_staging(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            path, pin = self.write(root, self.packet())
            result = self.evaluate(path, pin, require_complete=False)
            self.assertEqual("pending", result.report["status"])
            self.assertEqual(len(self.packet()["subjects"]), result.report["decisions"]["pending"])
            for dest in (root / "queue.txt", root / "provenance.jsonl"):
                dest.write_bytes(b"previous data")
            for kwargs in ({"require_native_review": True}, {"native_review_path": path, "native_review_sha256": pin},
                    {"native_review_path": path}, {"native_review_sha256": pin}, {"require_native_review": 1},
                    {"native_review_path": str(path), "native_review_sha256": pin}):
                with self.subTest(kwargs=kwargs), patch.object(g, "_stage_text") as stage:
                    with self.assertRaises(g.GenerationError):
                        self.save(root, **kwargs)
                    stage.assert_not_called()
                self.assertEqual(b"previous data", (root / "queue.txt").read_bytes())
                self.assertEqual(b"previous data", (root / "provenance.jsonl").read_bytes())

    def test_token_review_does_not_approve_full_name_or_addresses(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            packet = self.packet()
            self.fixture_attestation(root, packet)
            self.approve(packet, {"given_name_token", "family_name_token"})
            path, pin = self.write(root, packet)
            report = self.evaluate(path, pin, require_complete=False).report
            self.assertEqual("partial", report["status"])
            self.assertIs(report["language_reviewed_complete_batch"], False)
            self.assertEqual(17, report["decisions_by_kind"]["full_name"]["pending"])
            with self.assertRaisesRegex(g.GenerationError, "Chưa đủ duyệt"):
                self.evaluate(path, pin)

    def test_complete_fixture_gates_save_without_relabelling_source_provenance(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            packet = self.packet()
            proof = self.fixture_attestation(root, packet)
            self.approve(packet)
            path, pin = self.write(root, packet)
            report = self.evaluate(path, pin.upper()).report
            self.assertEqual("complete", report["status"])
            self.assertIs(report["language_reviewed_complete_batch"], True)
            for key in ("reviewer_identity_authenticated_by_generator", "legal_name_verified", "postal_delivery_verified"):
                self.assertIs(report[key], False)
            self.save(root, require_native_review=True, native_review_path=path, native_review_sha256=pin)
            g.validate_queue_pair(root / "queue.txt", root / "provenance.jsonl", expected_total=17)
            self.assertEqual(17 * 7, len((root / "queue.txt").read_text(encoding="utf-8").splitlines()))
            for line in (root / "provenance.jsonl").read_text(encoding="utf-8").splitlines():
                value = json.loads(line)
                self.assertEqual(g.GENERATOR_VERSION, value["generator_version"])
                self.assertIs(value["name"]["language_reviewed"], False)
                self.assertIs(value["name"]["legal_name_verified"], False)
                self.assertIs(value["location"]["postal_delivery_verified"], False)
            for destination in (path, proof):
                before = destination.read_bytes()
                with self.assertRaisesRegex(g.GenerationError, "source/catalog"):
                    g.save_queue(self.records, destination, root / "other.jsonl", seed=self.seed,
                        catalog_sha256=self.context.location_catalog.source_sha256,
                        name_corpus_sha256=self.context.name_corpus.source_sha256, context=self.context,
                        native_review_path=path, native_review_sha256=pin)
                self.assertEqual(before, destination.read_bytes())

    def test_identity_method_date_and_evidence_boundaries(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            base = self.packet()
            proof = self.fixture_attestation(root, base)
            self.approve(base)
            for parent, field, value in (("reviewer", "method", "ai"), ("reviewer", "native_language", "vi"),
                    ("reviewer", "native_speaker_attested", False), ("reviewer", "native_speaker_attested", 1),
                    ("reviewer", "display_name", ""), ("reviewer", "attestation", "hidden\u200btext"),
                    (None, "observed_on", (date.today() + timedelta(days=1)).isoformat()),
                    (None, "observed_on", "2026-99-99"), (None, "evidence_sha256", "0" * 64),
                    (None, "evidence_file", "missing.txt"), (None, "evidence_file", "https://example.com/review"),
                    (None, "reviewer", None)):
                packet = json.loads(json.dumps(base))
                (packet if parent is None else packet[parent])[field] = value
                path, pin = self.write(root, packet)
                with self.subTest(field=field, value=value), self.assertRaises(g.GenerationError):
                    self.evaluate(path, pin)
            proof.write_text("Changed evidence", encoding="utf-8")
            path, pin = self.write(root, base)
            with self.assertRaisesRegex(g.GenerationError, "bằng chứng duyệt không khớp hash"):
                self.evaluate(path, pin)

    def test_content_config_seed_and_source_bindings_cannot_be_reused(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            packet = self.packet()
            self.fixture_attestation(root, packet)
            self.approve(packet)
            path, pin = self.write(root, packet)
            other, _ = g.generate_records(self.context.location_catalog.locations, total=17, seed=self.seed + 1,
                name_corpus=self.context.name_corpus, village_catalog=self.context.village_catalog,
                location_catalog=self.context.location_catalog)
            with self.assertRaises(g.GenerationError):
                g.validate_native_language_review(other, self.seed + 1, self.context, path, pin)
            changed = replace(self.context, config=g.GenerationConfig(surname_min_codepoints=16))
            changed_records, _ = g.generate_records(changed.location_catalog.locations, total=17, seed=self.seed,
                name_corpus=changed.name_corpus, village_catalog=changed.village_catalog,
                location_catalog=changed.location_catalog, surname_min_codepoints=16)
            with self.assertRaises(g.GenerationError):
                self.evaluate(path, pin, records=changed_records, context=changed)
            wrong_source = replace(self.context, name_corpus=replace(self.context.name_corpus, source_sha256="0" * 64))
            with self.assertRaises(g.GenerationError):
                self.evaluate(path, pin, context=wrong_source)
            for mutation in (lambda p: p["subjects"][0]["content"].update(text="กขค"),
                    lambda p: p["records"][0].update(block_sha256="0" * 64),
                    lambda p: p["batch"].update(requested_three_token_percent="25"),
                    lambda p: p["subjects"].pop(), lambda p: p.update(schema_version=True)):
                altered = json.loads(json.dumps(packet))
                mutation(altered)
                altered_path, altered_pin = self.write(root, altered)
                with self.assertRaisesRegex(g.GenerationError, "không khớp lô"):
                    self.evaluate(altered_path, altered_pin)

    def test_rejection_suggestions_do_not_edit_tokens_or_bypass_gate(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            packet = self.packet()
            self.fixture_attestation(root, packet)
            self.approve(packet)
            full = next(s for s in packet["subjects"] if s["kind"] == "full_name" and s["content"]["token_count"] == 2)
            full["review"].update(decision="reject", natural_for_synthetic_context=False,
                                  reason="TEST ONLY rejected two-component combination.", suggested_text="ก ข")
            path, pin = self.write(root, packet)
            self.assertEqual("rejected", self.evaluate(path, pin, require_complete=False).report["status"])
            with patch.object(g, "_stage_text") as stage, self.assertRaises(g.GenerationError):
                self.save(root, native_review_path=path, native_review_sha256=pin)
            stage.assert_not_called()
            self.assertFalse((root / "queue.txt").exists())
            self.assertEqual(g.NAME_CURATION_SHA256, g.sha256_file(g.NAME_CURATION_FILE))
            self.assertNotIn("หาเเก้ว", self.context.name_corpus.surnames)
            for filename, source_hash, _ in g.NAME_CORPUS_ASSETS:
                self.assertEqual(source_hash, g.sha256_file(g.NAME_CORPUS_DIRECTORY / filename))

    def test_pin_json_types_duplicate_keys_and_hidden_characters(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            base = self.packet()
            self.fixture_attestation(root, base)
            self.approve(base)
            path, pin = self.write(root, base)
            for bad_pin in (None, True, 1, [], "0" * 64, pin + "\n"):
                with self.subTest(pin=bad_pin), self.assertRaises(g.GenerationError):
                    self.evaluate(path, bad_pin)
            for field, value in (("orthography_ok", 1), ("natural_for_synthetic_context", "true"),
                    ("decision", True), ("reason", "bad\nline"), ("suggested_text", "ก\u200bข"),
                    ("suggested_text", "ก ข")):
                packet = json.loads(json.dumps(base))
                packet["subjects"][0]["review"][field] = value
                path, pin = self.write(root, packet)
                with self.subTest(field=field), self.assertRaises(g.GenerationError):
                    self.evaluate(path, pin)
            for raw in ('{"schema_version":1,"schema_version":1}', '{"schema_version":NaN}'):
                path.write_text(raw, encoding="utf-8")
                with self.assertRaises(g.GenerationError):
                    self.evaluate(path, g.sha256_file(path))

    def test_cli_export_never_publishes_and_required_review_is_checked(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            output, provenance, path = root / "queue.txt", root / "provenance.jsonl", root / "pending.json"
            output.write_bytes(b"old queue")
            provenance.write_bytes(b"old provenance")
            arguments = ["--count", "17", "--seed", str(self.seed), "--three-token-percent", "0",
                         "--output", str(output), "--provenance-output", str(provenance)]
            stdout = io.StringIO()
            with redirect_stdout(stdout):
                code = g.main(arguments + ["--export-native-review", str(path), "--require-native-review"])
            self.assertEqual(0, code)
            self.assertEqual(b"old queue", output.read_bytes())
            self.assertEqual(b"old provenance", provenance.read_bytes())
            self.assertIn('"status": "pending"', stdout.getvalue())
            self.assertEqual(0, json.loads(path.read_text(encoding="utf-8"))["batch"]["initial_three_token_count"])
            for extra in (["--require-native-review"], ["--check-only", "--require-native-review"],
                    ["--check-only", "--native-review", str(path), "--native-review-sha256", g.sha256_file(path)]):
                with self.subTest(extra=extra), redirect_stderr(io.StringIO()), redirect_stdout(io.StringIO()):
                    self.assertEqual(1, g.main(arguments + extra))
                self.assertEqual(b"old queue", output.read_bytes())
                self.assertEqual(b"old provenance", provenance.read_bytes())


if __name__ == "__main__":
    unittest.main()
