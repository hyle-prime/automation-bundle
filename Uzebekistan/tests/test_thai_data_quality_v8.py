"""Regression checks for the 2026-11-10 audit's display-only curation."""

from dataclasses import FrozenInstanceError
import hashlib
from pathlib import Path
import sys
import unittest

PROJECT_ROOT = Path(__file__).resolve().parents[1]
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))
import thai_data_quality as quality

# Frozen exact source labels from audit appendix A; no generator/queue imports.
AUDITED_DIRTY_LABELS = (
    ('130202', 5, 'หฒุ่ที่ 5'),
    ('130301', 6, 'หมูที่ 6'),
    ('130303', 3, 'หมูที่ 3'),
    ('140109', 5, 'บ้านวัดนางกุย (สำเภาล่ม))'),
    ('190111', 6, 'บ้านเขาไม้โค่น (โจกโห'),
    ('190113', 3, 'บ้านหนองกรุง (ห้วยลี่'),
    ('190206', 9, 'บ้านตลาดน้อย (ตาดน้อย'),
    ('300607', 13, 'บ้านกุดขี้เหล็ก, บ้านน้อย (โคก'),
    ('310112', 4, 'บ้านม่วงเหนือ (หนองม่'),
    ('311002', 10, 'บ้านศรีบุตาวงษ์ (หนอง'),
    ('311010', 6, 'บ้านหนองม่วง (หนองตาด'),
    ('311010', 9, 'บ้านกลาง(หนองขี้ตุ่น'),
    ('311010', 12, 'บ้านโคกซาด (ผไทรินทร์'),
    ('311704', 10, 'บ้านใหม่ไชยพจน์ (ก.ม.'),
    ('331607', 6, 'บ้านหนองพะตา (หลักป้า'),
    ('331902', 9, 'บ้านโนนสะแบง (กุดสมิง'),
    ('401204', 7, 'บ้านชัยประเสริฐ (บ้านกลุ่มเมือ'),
    ('451104', 11, 'ส้มโฮงเหนือ สำโ'),
    ('461106', 6, 'บ้านดงสวรรค์ (ดงจันทร'),
    ('461106', 7, 'บ้านไทยเจริญ (ดอนจันท'),
    ('501304', 7, 'บ้านศรีดอนชัย (ป่าลาน'),
    ('510104', 5, 'บ้านริมเหมืองเหนือ(เห'),
    ('510106', 4, 'บ้านเจดีย์ขาว (กู่ขาว'),
    ('510107', 8, 'บ้านล้องพระโปน (ป่ากล'),
    ('510110', 2, 'บ้านป่าตึงงาม (ป่าตึง'),
    ('510111', 4, 'บ้านแม่สารป่าขาม (ป่า'),
    ('510112', 5, 'บ้านสิงห์เคิ่ง (หนองเ'),
    ('510201', 13, 'บ้านทาทุ่งหลวง (ทุ่งห'),
    ('510202', 13, 'บ้านสบแม่สะป้วด (สบสะ'),
    ('510205', 6, 'บ้านสบเส้า (เกาะสบชัย'),
    ('510301', 16, 'บ้านแพะสันตับเต่า(สัน'),
    ('510405', 1, 'บ้านก้อหนอง (ก้อจัดสร'),
    ('510406', 7, 'บ้านแม่ป่าไผ่ (ป่าไผ่'),
    ('510601', 1, 'บ้านท่าต้นงิ้ว (ท่ากอ'),
    ('510603', 5, 'บ้านป่าข่าหลวง (ป่าข่'),
    ('510701', 9, 'บ้านสันมะนะ (ศรีดอนชั'),
    ('520108', 11, 'บ้านนิคมเขต 1 (วังศรี'),
    ('520113', 11, 'บ้านป่าขาม (ร่มโพธิ์ง'),
    ('520114', 3, 'บ้านเหล่า (ห้วยขี้นาก'),
    ('520117', 2, 'บ้านพระเจ้าทันใจ (หนอ'),
    ('520118', 1, 'บ้านนิคมเขต 2 (ชัยมงค'),
    ('520118', 2, 'บ้านนิคมเขต 3 (โชคชัย'),
    ('520118', 3, 'บ้านนิคมเขต 4 (ใหม่พั'),
    ('520118', 4, 'บ้านนิคมเขต 5 (คลองน้'),
    ('520118', 5, 'บ้านนิคมเขต 6 (วังทอง'),
    ('520204', 6, 'บ้านนาแขม (ห้วยรากไม้'),
    ('520607', 3, 'บ้านสวนดอกคำ (เก้าตื้'),
    ('520701', 6, 'บ้านห้วยกันทา (แพะใต้'),
    ('520702', 3, 'บ้านทุ่งเป้า (แพะดอยท'),
    ('520904', 5, 'บ้านทัพป่าเส้า (ห้วยเ'),
    ('530108', 5, 'บ้านชายเขา (ฝายต้นมะก'),
    ('530301', 1, 'บ้านท่าแฝก (สามร้อยเม'),
    ('530502', 7, 'บ้านหนองหัวนา (ฟากท่า'),
    ('530701', 6, 'บ้านคลองกะชี (ห้วยซึ้'),
    ('530702', 4, 'บ้านเกาะตะวันตก (ดารา'),
    ('530802', 3, 'บ้านต้นเกลือ (นอกด่าน'),
    ('530803', 5, 'บ้านเชียงแสน (ฝายหลวง'),
    ('530804', 3, 'บ้านม่อนป่างิ้ว (ฟากท'),
    ('540108', 2, 'บ้านกาซ้อง (แม่หล่ายก'),
    ('540108', 3, 'บ้านกาซ้อง (แม่หล่ายก'),
    ('540108', 4, 'บ้านเด่นเจริญ (แม่หล่'),
    ('540109', 8, 'บ้านทุ่งล้อม (ห้วยม้า'),
    ('540115', 1, 'บ้านนาแหลมใต้ (นาแหลม'),
    ('540115', 2, 'บ้านนาแหลมเหนือ (นาแห'),
    ('540201', 3, 'บ้านแม่ยางโพธิ์ (กาดผ'),
    ('540204', 5, 'บ้านปากทางร้องเข็ม (ป'),
    ('540205', 1, 'บ้านน้ำเลาเหนือ (น้ำเ'),
    ('540205', 3, 'บ้านไผ่ย้อย หางนา (ไผ'),
    ('540206', 3, 'บ้านบุญเริง (หัวฝาย,บ'),
    ('540208', 6, 'บ้านแม่ยางกวาว (แม่ยา'),
    ('540302', 7, 'บ้านแก่งหลวง (หัวตะกล'),
    ('540303', 7, 'บ้านศรีดอนไชย (ดอนชัย'),
    ('540304', 7, 'บ้านเหล่าศรีภูมิ (เหล'),
    ('540402', 11, 'บ้านกาศเหนือ (หนองช้า'),
    ('540406', 3, 'บ้านกวางใต้ (กวางใหม่'),
    ('540411', 3, 'บ้านโพธิสุนทร (ทองเกศ'),
    ('540501', 8, 'บ้านหนองน้ำเค็ม (ม่อน'),
    ('540502', 8, 'บ้านแม่จั๊วะ (ร่องบ้า'),
    ('540601', 4, 'บ้านศรีมูลเรือง (หล่า'),
    ('540603', 8, 'บ้านลูเหนือ (ลูนิเกตุ'),
    ('540705', 1, 'บ้านค้างคำปัน (ขุนห้ว'),
    ('540802', 4, 'บ้านหนองม่วงไข่ (ใหม่'),
    ('580401', 9, 'บ้านขุนแม่ต๊อบ (ตีนดอ'),
    ('580502', 3, 'บ้านแม่ปาง (ห้วยกูป๊ะ'),
    ('580503', 7, 'บ้านใหม่พัฒนา (ท่าผาป'),
    ('580601', 9, 'บ้านห้วยทีชะ (บ้านปู่'),
    ('610104', 7, 'บ้านท่าซุง (หนองปลามั'),
    ('610303', 3, 'บ้านเขาหินเทิน (วังหิ'),
    ('610407', 3, 'บ้านหนองหญ้าปล้อง (ยา'),
    ('610407', 14, 'บ้านทุ่งกระบือ (เนินส'),
    ('610704', 5, 'บ้านห้วยเปล้า (พงใหญ่'),
    ('640102', 2, 'บ้านหน้าโบสถ์ (คุ้งยา'),
    ('640108', 1, 'บ้านตาลเตี้ย (วัดขุนช'),
    ('640712', 8, 'บ้านเขาทอง (ถนนพระร่ว'),
    ('650610', 6, 'บ้านป่าสัก (ท้ายยาง))'),
    ('670401', 11, 'บ้านวังเวิน(หน้าโรงสี'),
    ('670403', 9, 'บ้านวังอ้อ (หนองหญ้าไ'),
    ('670406', 3, 'บ้านห้วยมะเขือ (ตะวัน'),
    ('670406', 4, 'บ้านห้วยมะเขือ (ตะวัน'),
    ('670406', 5, 'บ้านห้วยมะยม (ตะวันออ'),
    ('670406', 6, 'บ้านห้วยมะยม (ตะวันตก'),
    ('670408', 2, 'บ้านนาเกาะ(ห้วยน้ำพุง'),
    ('700405', 1, 'บ้านคลองหน้าศาลใหม่(รางตับเต่า'),
    ('740104', 3, 'บ้านวัดใหม่ (สถานีรถไ'),
    ('740104', 4, 'บ้านใหม่ท้องคุ้ง (แหล'),
    ('740115', 3, 'บ้านสุขาภิบาลบางปลา ('),
    ('740202', 6, 'บ้านโคกต้นกล้วย (ตลาด'),
    ('740202', 11, 'บ้านโรงหมู (บ้านศรีสำ'),
    ('740202', 12, 'บ้านปล่องเหลี่ยม(บ้าน'),
    ('740203', 13, 'บ้านนางสาว (คลองอ่อนใ'),
    ('740307', 4, 'บ้านกระโจมทอง (ปลายคล'),
    ('740307', 5, 'บ้านพัฒนา (เขื่อนขันธ'),
    ('740308', 5, 'บ้านดอนกระทือ (บางยาง'),
    ('740311', 2, 'บ้านสวนส้ม (ดำเนินสะด'),
    ('750302', 13, 'บ้านวัดยายพุ่ม (วรภูม'),
)


class ThaiDataQualityTests(unittest.TestCase):
    def test_all_115_audited_dirty_relations_are_suppressed(self):
        self.assertEqual(len(AUDITED_DIRTY_LABELS), 115)
        self.assertEqual(len({(code, moo) for code, moo, _ in AUDITED_DIRTY_LABELS}), 115)
        parenthesis_keys = set()
        trailing_keys = set()
        typo_keys = set()
        for code, moo, raw in AUDITED_DIRTY_LABELS:
            with self.subTest(code=code, moo=moo, raw=raw):
                decision = quality.curate_village_label(code, moo, raw)
                self.assertIsNone(decision.display_name)
                self.assertTrue(decision.reasons)
                if "malformed_parentheses" in decision.reasons:
                    parenthesis_keys.add((code, moo))
                if "trailing_prebase_vowel" in decision.reasons:
                    trailing_keys.add((code, moo))
                if "known_typo_moo_placeholder" in decision.reasons:
                    typo_keys.add((code, moo))
        self.assertEqual(len(parenthesis_keys), 111)
        self.assertEqual(len(trailing_keys), 7)
        self.assertEqual(len(parenthesis_keys & trailing_keys), 6)
        self.assertEqual(len(typo_keys), 3)

    def test_keeps_valid_numeric_parenthesized_and_moo_names(self):
        for raw in ("บ้านหมู่ไทย", "บ้านหมู่ใหญ่", "บ้านนิคมหมู่4 แปลง1",
                    "บ้านคลอง 5", "บ้านปล่องเหลี่ยม(บ้านโรงหมู)",
                    "บ้านกลาง (เก่า)", "บ้าน(กลาง(เก่า))", "123"):
            with self.subTest(raw=raw):
                decision = quality.curate_village_label("130202", 5, raw)
                self.assertEqual(decision.display_name, raw)
                self.assertEqual(decision.reasons, ())

    def test_typo_exceptions_require_exact_key_and_raw(self):
        for code, moo, raw in (("130202", 5, "หฒุ่ที่ 5"),
                               ("130301", 6, "หมูที่ 6"),
                               ("130303", 3, "หมูที่ 3")):
            self.assertIsNone(quality.curate_village_label(code, moo, raw).display_name)
            for altered in (("999999", moo, raw), (code, moo + 1, raw),
                            (code, moo, raw + " "), (code, moo, raw + " บ้าน")):
                with self.subTest(altered=altered):
                    self.assertEqual(quality.curate_village_label(*altered).display_name,
                                     altered[2])

    def test_number_only_labels_preserve_relation_and_signal_mismatch(self):
        for raw in ("หมู่ที่ 5", "หมู่ ๕", "บ้านหมู่ที่ 5", "บ้าน หมู่ ๕"):
            decision = quality.curate_village_label("130202", 5, raw)
            self.assertIsNone(decision.display_name)
            self.assertEqual(decision.name_kind, "number_only_label")
            self.assertNotIn("moo_placeholder_number_mismatch", decision.reasons)
            mismatch = quality.curate_village_label("130202", 6, raw)
            self.assertIsNone(mismatch.display_name)
            self.assertIn("moo_placeholder_number_mismatch", mismatch.reasons)

    def test_review_flags_do_not_repair_valid_labels(self):
        raw = "บ้านบ้านแขก  (โคกหม้อ)"
        result = quality.curate_village_label("180501", 9, raw)
        self.assertEqual(result.display_name, raw)
        self.assertEqual(result.reasons, ())
        self.assertEqual(result.review_flags,
                         ("repeated_ban_prefix", "doubled_interior_space"))
        with self.assertRaises(FrozenInstanceError):
            result.display_name = "changed"

    def test_parenthesis_prefix_depth_and_trailing_vowels(self):
        for raw in ("บ้าน)กลาง(", "บ้าน((กลาง)", "บ้านกลาง))"):
            self.assertIn("malformed_parentheses",
                          quality.display_label_rejection_reasons(raw))
        for vowel in "เแโใไ":
            self.assertIn("trailing_prebase_vowel",
                          quality.display_label_rejection_reasons("บ้านกลาง" + vowel))

    def test_controls_empty_and_non_nfc_are_not_silently_repaired(self):
        for raw in ("บ้าน\nกลาง", "บ้าน\u200bกลาง", "บ้าน\u2028กลาง", "บ้าน\ud800กลาง"):
            self.assertIn("forbidden_control_character",
                          quality.display_label_rejection_reasons(raw))
        self.assertIn("empty_label", quality.display_label_rejection_reasons("  "))
        self.assertIn("non_nfc_label", quality.display_label_rejection_reasons("e\u0301"))

    def test_profiles_describe_real_thresholds(self):
        self.assertEqual(quality.surname_profile(1), "full_curated_pool")
        for minimum in (2, 10, 12, 13):
            self.assertEqual(quality.surname_profile(minimum),
                             f"source_surnames_min_codepoints_{minimum}")
        for minimum in (14, 16, 20):
            self.assertEqual(quality.surname_profile(minimum), "long_source_surnames")

    def test_invalid_input_types_and_ranges_are_explicit(self):
        for minimum in (True, "1", 1.0, None):
            with self.assertRaises(TypeError):
                quality.surname_profile(minimum)
        for minimum in (0, -1):
            with self.assertRaises(ValueError):
                quality.surname_profile(minimum)
        for args, error in (((123456, 5, "บ้าน"), TypeError),
                            (("12345", 5, "บ้าน"), ValueError),
                            (("๑๒๓๔๕๖", 5, "บ้าน"), ValueError),
                            (("123456", True, "บ้าน"), TypeError),
                            (("123456", 0, "บ้าน"), ValueError),
                            (("123456", 100, "บ้าน"), ValueError),
                            (("123456", 5, None), TypeError)):
            with self.subTest(args=args), self.assertRaises(error):
                quality.curate_village_label(*args)

    def test_fingerprint_covers_actual_policy_source(self):
        expected = hashlib.sha256(Path(quality.__file__).read_bytes()).hexdigest()
        self.assertEqual(quality.policy_fingerprint(), expected)
        self.assertEqual(quality.policy_fingerprint(), quality.policy_fingerprint())


if __name__ == "__main__":
    unittest.main()
