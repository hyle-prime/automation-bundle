"""V8 integration tests. All review attestations are TEST FIXTURES ONLY.

No human/native review is performed or claimed by these temporary fixtures.
"""

from copy import deepcopy
from dataclasses import replace
from datetime import date
import json
from pathlib import Path
import sys
import tempfile
import unittest

PROJECT_ROOT = Path(__file__).resolve().parents[1]
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))
import thai_generator_v8 as g  # Frozen V8 reader/generator regressions; public V9 has its own suite.
import thai_language_review as review

class NativeV8IntegrationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.context = g._default_generation_context()
        cls.seed = 20261110
        cls.records = cls.generate(cls.context)

    @classmethod
    def generate(cls, context):
        records, _ = g.generate_records(
            context.location_catalog.locations, total=7, seed=cls.seed,
            name_corpus=context.name_corpus, village_catalog=context.village_catalog,
            location_catalog=context.location_catalog,
            address_profile=context.config.address_profile,
            numeric_style=context.config.numeric_style,
            surname_min_codepoints=context.config.surname_min_codepoints)
        return records

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="thai-native-v8-")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)

    def write(self, packet, name="TEST_ONLY_certificate.json"):
        path = self.root / name
        path.write_text(json.dumps(packet, ensure_ascii=False) + "\n", encoding="utf-8")
        return path, g.sha256_file(path)

    def certificate(self):
        packet = review.build_review_packet(self.records, self.seed, self.context)
        proof = self.root / "TEST_FIXTURE_ONLY_no_human_review.txt"
        proof.write_text("TEST FIXTURE ONLY: no human or native speaker reviewed this batch.\n",
                         encoding="utf-8")
        packet.update(observed_on=date.today().isoformat(), evidence_file=proof.name,
                      evidence_sha256=g.sha256_file(proof))
        packet["reviewer"] = {
            "reviewer_id": "TEST_FIXTURE_ONLY", "display_name": "TEST ONLY fictional reviewer",
            "native_language": "th", "native_speaker_attested": True, "method": "human_native",
            "attestation": "TEST FIXTURE ONLY: fictional schema values; no real native review occurred."}
        for subject in packet["subjects"]:
            subject["review"].update(decision="approve", orthography_ok=True,
                natural_for_synthetic_context=True,
                reason="TEST FIXTURE ONLY: schema exercise, no real language decision.")
        return packet, proof

    def evaluate(self, path, pin, *, records=None, context=None, require_complete=True):
        return g.validate_native_language_review(
            self.records if records is None else records, self.seed,
            self.context if context is None else context, path, pin,
            require_complete=require_complete)

    def save(self, *, output=None, provenance=None, **kwargs):
        return g.save_queue(self.records, output or self.root / "queue.txt",
            provenance or self.root / "provenance.jsonl", seed=self.seed,
            context=self.context, **kwargs)

    def test_pending_export_cannot_authorize_writer_or_overwrite_existing_pair(self):
        path = self.root / "pending.json"
        stats = g.export_native_language_review(self.records, self.seed, self.context, path)
        self.assertEqual(stats["status"], "pending")
        self.assertIs(stats["language_reviewed_complete_batch"], False)
        packet = json.loads(path.read_text(encoding="utf-8"))
        self.assertEqual(packet["batch"]["generator_version"], "thai-synthetic-v8")
        self.assertEqual(packet["batch"]["original_batch_count"], 7)
        self.assertTrue(all(s["review"]["decision"] == "pending" for s in packet["subjects"]))
        self.assertIn("ngưỡng độ dài đã ghi", packet["criteria"]["full_name"])
        result = self.evaluate(path, g.sha256_file(path), require_complete=False)
        self.assertEqual(result.report["status"], "pending")
        for filename in ("queue.txt", "provenance.jsonl"):
            (self.root / filename).write_bytes(b"previous data")
        before = {p.name: p.read_bytes() for p in self.root.iterdir()}
        for options in ({"require_native_review": True},
                        {"require_native_review": True, "native_review_path": path,
                         "native_review_sha256": g.sha256_file(path)}):
            with self.subTest(options=options), self.assertRaises(g.GenerationError):
                self.save(**options)
            self.assertEqual(before, {p.name: p.read_bytes() for p in self.root.iterdir()})

    def test_complete_test_fixture_saves_without_upgrading_source_claims(self):
        packet, _ = self.certificate()
        path, pin = self.write(packet)
        report = self.evaluate(path, pin).report
        self.assertEqual(report["status"], "complete")
        self.assertIs(report["language_reviewed_complete_batch"], True)
        for key in ("reviewer_identity_authenticated_by_generator", "legal_name_verified",
                    "postal_delivery_verified"):
            self.assertIs(report[key], False)
        self.save(require_native_review=True, native_review_path=path, native_review_sha256=pin)
        queue, provenance = self.root / "queue.txt", self.root / "provenance.jsonl"
        g.validate_queue_pair(queue, provenance, expected_total=7, context=self.context)
        self.assertEqual(len(queue.read_text(encoding="utf-8").splitlines()), 49)
        for line in provenance.read_text(encoding="utf-8").splitlines():
            record = json.loads(line)
            self.assertEqual(record["generator_version"], "thai-synthetic-v8")
            self.assertIs(record["name"]["language_reviewed"], False)
            self.assertIs(record["name"]["legal_name_verified"], False)
            self.assertIs(record["location"]["postal_delivery_verified"], False)

    def test_numeric_render_surname_and_source_context_cannot_reuse_certificate(self):
        packet, _ = self.certificate()
        path, pin = self.write(packet)
        for changes in ({"numeric_style": "ascii"}, {"address_profile": "detailed"},
                        {"surname_min_codepoints": 14}):
            changed = replace(self.context, config=replace(self.context.config, **changes))
            records = self.generate(changed)
            with self.subTest(changes=changes):
                self.assertNotEqual(changed.fingerprint, self.context.fingerprint)
                with self.assertRaises(g.GenerationError):
                    self.evaluate(path, pin, records=records, context=changed)
                with self.assertRaises(g.GenerationError):
                    self.evaluate(path, pin, context=changed)
        changed_source = replace(self.context,
            name_corpus=replace(self.context.name_corpus, source_sha256="0" * 64))
        with self.assertRaises(g.GenerationError):
            self.evaluate(path, pin, context=changed_source)

    def test_packet_metadata_content_and_evidence_tampering_are_rejected(self):
        packet, proof = self.certificate()
        mutations = (
            lambda p: p.update(scope="different_scope"),
            lambda p: p["batch"].update(numeric_style="ascii"),
            lambda p: p["batch"]["source_hashes"].update(name_corpus_sha256="0" * 64),
            lambda p: p["records"][0].update(block_sha256="0" * 64),
            lambda p: p["subjects"][0]["content"].update(text="changed test token"),
            lambda p: p.update(packet_sha256="0" * 64),
        )
        for index, mutation in enumerate(mutations):
            altered = deepcopy(packet)
            mutation(altered)
            path, pin = self.write(altered)
            with self.subTest(index=index), self.assertRaises(g.GenerationError):
                self.evaluate(path, pin)
        path, pin = self.write(packet)
        proof.write_text("TEST FIXTURE ONLY changed evidence\n", encoding="utf-8")
        with self.assertRaises(g.GenerationError):
            self.evaluate(path, pin)

    def test_review_evidence_and_protected_exports_are_never_overwritten(self):
        packet, proof = self.certificate()
        path, pin = self.write(packet)
        for protected in (path, proof):
            for role in ("queue", "provenance"):
                before = {p.name: p.read_bytes() for p in self.root.iterdir()}
                with self.subTest(protected=protected.name, role=role), self.assertRaises(g.GenerationError):
                    self.save(output=protected if role == "queue" else self.root / "other.txt",
                        provenance=protected if role == "provenance" else self.root / "other.jsonl",
                        require_native_review=True, native_review_path=path, native_review_sha256=pin)
                self.assertEqual(before, {p.name: p.read_bytes() for p in self.root.iterdir()})
        before = path.read_bytes()
        with self.assertRaises(g.GenerationError):
            g.export_native_language_review(self.records, self.seed, self.context, path)
        self.assertEqual(path.read_bytes(), before)
        destination = self.root / "protected_not_yet_created.json"
        with self.assertRaises(g.GenerationError):
            g.export_native_language_review(self.records, self.seed, self.context, destination,
                                            additional_protected_paths=(destination,))
        self.assertFalse(destination.exists())


if __name__ == "__main__":
    unittest.main()
