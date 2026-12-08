import json
import sys
import tempfile
import unittest
from pathlib import Path


PROJECT_ROOT = Path(__file__).resolve().parents[1]
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

import country_queue_helper


class CountryQueueProvenanceTests(unittest.TestCase):
    def setUp(self):
        self.temporary_directory = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary_directory.name)
        self.original_base_dir = country_queue_helper.BASE_DIR
        country_queue_helper.BASE_DIR = self.root
        self.config = {
            "file_name": "UZBEKISTAN.txt",
            "provenance_file_name": "address_pattern_log.txt",
        }
        self.block = [
            "Thailand",
            "กิตติ ปาลกะวงศ์ ณ อยุธยา",
            "ปทุมธานี",
            "ลำลูกกา",
            "บ้านเลขที่ ๔๘๒/๑๗, ซอย บึงทองหลางพัฒนา ๘, ถนน ประชาร่วมใจ",
            "ตำบล บึงทองหลาง",
            "12150",
        ]

    def tearDown(self):
        country_queue_helper.BASE_DIR = self.original_base_dir
        self.temporary_directory.cleanup()

    def write_provenance(self, block_hash=None, **overrides):
        item = {
            "schema_version": 2,
            "data_kind": "synthetic_consistent",
            "record_id": "syn-0123456789abcdef-00001",
            "block_sha256": block_hash
            or country_queue_helper.address_block_sha256(self.block),
            "seed": "12345",
            "sequence": 1,
            "pattern": "U2_UNIT_SOI_ROAD",
            "location_code": "130605",
            "catalog_sha256": "b" * 64,
        }
        item.update(overrides)
        (self.root / "address_pattern_log.txt").write_text(
            json.dumps(item) + "\n", encoding="utf-8"
        )

    def test_accepts_matching_one_to_one_provenance(self):
        self.write_provenance()
        path, newline, lines = country_queue_helper.read_and_validate_provenance(
            self.config, self.block
        )
        self.assertEqual(self.root / "address_pattern_log.txt", path)
        self.assertIn(newline, ("\n", "\r\n"))
        self.assertEqual(1, len(lines))

    def test_rejects_mismatched_hash(self):
        self.write_provenance("0" * 64)
        with self.assertRaisesRegex(
            country_queue_helper.QueueError,
            "does not match the first seven-line address block",
        ):
            country_queue_helper.read_and_validate_provenance(
                self.config, self.block
            )

    def test_rejects_provenance_count_drift(self):
        self.write_provenance()
        with self.assertRaisesRegex(
            country_queue_helper.QueueError,
            "expected 2 for the address queue",
        ):
            country_queue_helper.read_and_validate_provenance(
                self.config, self.block + self.block
            )

    def test_rejects_unsupported_data_kind(self):
        self.write_provenance(data_kind="unknown_kind")
        with self.assertRaisesRegex(
            country_queue_helper.QueueError,
            "Unsupported provenance data_kind",
        ):
            country_queue_helper.read_and_validate_provenance(
                self.config, self.block
            )

    def write_transaction_journal(self, before_billing, before_provenance,
                                  after_billing, after_provenance):
        journal = {
            "schema_version": 1,
            "billing_file": "UZBEKISTAN.txt",
            "provenance_file": "address_pattern_log.txt",
            "billing_newline": "\n",
            "provenance_newline": "\n",
            "before_billing": before_billing,
            "before_provenance": before_provenance,
            "after_billing": after_billing,
            "after_provenance": after_provenance,
        }
        (self.root / country_queue_helper.QUEUE_TRANSACTION_JOURNAL).write_text(
            json.dumps(journal), encoding="utf-8"
        )

    def test_transaction_recovery_rolls_back_one_file_commit(self):
        before_billing = self.block + self.block
        before_provenance = ["first", "second"]
        after_billing = self.block
        after_provenance = ["second"]
        country_queue_helper.write_country_file(
            self.root / "UZBEKISTAN.txt", before_billing, "\n"
        )
        country_queue_helper.write_country_file(
            self.root / "address_pattern_log.txt", after_provenance, "\n"
        )
        self.write_transaction_journal(
            before_billing, before_provenance, after_billing, after_provenance
        )

        self.assertTrue(country_queue_helper.recover_queue_transaction())
        self.assertEqual(
            before_billing,
            country_queue_helper._read_queue_lines(self.root / "UZBEKISTAN.txt"),
        )
        self.assertEqual(
            before_provenance,
            country_queue_helper._read_queue_lines(
                self.root / "address_pattern_log.txt"
            ),
        )
        self.assertFalse(
            (self.root / country_queue_helper.QUEUE_TRANSACTION_JOURNAL).exists()
        )

    def test_transaction_recovery_keeps_fully_committed_pair(self):
        before_billing = self.block + self.block
        before_provenance = ["first", "second"]
        after_billing = self.block
        after_provenance = ["second"]
        country_queue_helper.write_country_file(
            self.root / "UZBEKISTAN.txt", after_billing, "\n"
        )
        country_queue_helper.write_country_file(
            self.root / "address_pattern_log.txt", after_provenance, "\n"
        )
        self.write_transaction_journal(
            before_billing, before_provenance, after_billing, after_provenance
        )

        self.assertTrue(country_queue_helper.recover_queue_transaction())
        self.assertEqual(
            after_billing,
            country_queue_helper._read_queue_lines(self.root / "UZBEKISTAN.txt"),
        )
        self.assertEqual(
            after_provenance,
            country_queue_helper._read_queue_lines(
                self.root / "address_pattern_log.txt"
            ),
        )


if __name__ == "__main__":
    unittest.main()
