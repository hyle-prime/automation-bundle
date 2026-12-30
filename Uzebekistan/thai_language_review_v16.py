"""Local, evidence-bound native-language review of an exact synthetic batch.

This module prepares work for a human. It never performs or invents a native
review, authenticates a person's identity, or edits source spellings. Review
decisions live outside the existing seven-line payload and v5/v6 provenance.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import unicodedata
from collections import Counter, defaultdict
from dataclasses import asdict, dataclass
from datetime import date
from pathlib import Path
from typing import Sequence


REVIEW_SCHEMA = 1
REVIEW_PROFILE = "thai_native_language_review_v1"
REVIEW_SCOPE = "exact_complete_batch_strings_only"
DECISIONS = ("pending", "approve", "reject", "needs_source_check")
CRITERIA = {
    "given_name_token": "Duyệt chính tả token tên riêng nguyên vẹn; không xác nhận tên pháp lý.",
    "family_name_token": "Duyệt chính tả token họ nguyên vẹn; không tự sửa token trong nguồn.",
    "full_name": "Duyệt cả cách viết và độ tự nhiên của họ tên ghép trong dữ liệu test tổng hợp. "
                 "Tên ba phần có additional_name tổng hợp, không phải middle name pháp lý đã xác minh. "
                 "Nếu không tự nhiên, chọn reject; không duyệt chỉ vì các token riêng lẻ hợp lệ.",
    "location_labels": "Duyệt cách viết/nhãn tỉnh, Amphoe/Khet và Tambon/Khwaeng theo mã đã ghi. "
                       "Không xác nhận địa giới hiện hành hoặc phạm vi phát bưu chính.",
    "address_lines": "Duyệt cách viết/độ tự nhiên của dòng địa chỉ trong ngữ cảnh địa bàn và pattern. "
                     "Số nhà/tòa/phòng là tổng hợp. Vắng dữ liệu Moo nghĩa là chưa rõ nguồn chi tiết. "
                     "Placeholder/source_variants không phải tên canonical hay alias đã duyệt. "
                     "Không xác nhận nhà có thật, đường/soi, hoặc khả năng phát thư.",
}


class NativeReviewError(ValueError):
    """Invalid, incomplete, or untrusted review input."""


def _json(value: object) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def _digest(value: object) -> str:
    return hashlib.sha256(_json(value).encode("utf-8")).hexdigest()


def _file_hash(path: Path) -> str:
    try:
        with path.open("rb") as handle:
            digest = hashlib.sha256()
            for chunk in iter(lambda: handle.read(1024 * 1024), b""):
                digest.update(chunk)
            return digest.hexdigest()
    except OSError as error:
        raise NativeReviewError(f"Không đọc được bằng chứng duyệt {path}: {error}") from error


def _hash_input(value: object, field: str) -> str:
    if not isinstance(value, str) or re.fullmatch(r"[0-9a-fA-F]{64}", value) is None:
        raise NativeReviewError(f"{field} phải là SHA-256 gồm 64 ký tự hex.")
    return value.lower()


def _text(value: object, field: str) -> str:
    if (not isinstance(value, str) or not value or value != value.strip()
            or value != unicodedata.normalize("NFC", value)
            or any(unicodedata.category(c).startswith("C") or c in "\u2028\u2029" for c in value)):
        raise NativeReviewError(f"{field} phải là chuỗi NFC không rỗng, trim, không control/newline ẩn.")
    return value


def _exact_keys(value: object, keys: set[str], field: str) -> dict:
    if not isinstance(value, dict) or set(value) != keys:
        raise NativeReviewError(f"{field} thiếu field, có field lạ hoặc sai kiểu.")
    return value


def _no_duplicate_keys(pairs: list[tuple[str, object]]) -> dict:
    result = {}
    for key, value in pairs:
        if key in result:
            raise NativeReviewError(f"JSON có key lặp: {key}.")
        result[key] = value
    return result


def _immutable(packet: dict) -> dict:
    return {
        key: ([{k: v for k, v in subject.items() if k != "review"}
               for subject in packet["subjects"]] if key == "subjects" else packet[key])
        for key in ("schema_version", "profile", "scope", "criteria", "batch", "subjects", "records")
    }


def build_review_packet(records: Sequence, seed: int, context: object) -> dict:
    """Every used token, full name, location and address is included; no sampling."""
    if (not records or type(seed) is not int or seed < 0
            or records[0].batch is None or records[0].batch.original_count != len(records)
            or records[0].batch.seed != seed
            or records[0].batch.context_fingerprint != context.fingerprint
            or any(r.batch != records[0].batch for r in records)):
        raise NativeReviewError("Chỉ xuất/duyệt lô đầy đủ đúng seed/context; suffix không phải lô mới.")
    subjects: dict[str, dict] = {}
    record_refs = []
    payload_hash = hashlib.sha256()

    def add(kind: str, content: dict) -> str:
        identity = {"kind": kind, "content": content}
        subject_id = _digest(identity)
        if subject_id not in subjects:
            subjects[subject_id] = {
                "subject_id": subject_id, **identity,
                "review": {"decision": "pending", "orthography_ok": None,
                           "natural_for_synthetic_context": None, "reason": "",
                           "suggested_text": None},
            }
        return subject_id

    for sequence, record in enumerate(records, 1):
        block = ("\n".join(record.to_lines()) + "\n").encode("utf-8")
        payload_hash.update(block)
        ids = [add("given_name_token", {"text": record.given_name,
                   "pool_role": "given_or_synthetic_additional"}),
               add("family_name_token", {"text": record.family_name, "pool_role": "family"})]
        if record.additional_name:
            ids.append(add("given_name_token", {"text": record.additional_name,
                           "pool_role": "given_or_synthetic_additional"}))
        if record.title:
            ids.append(add("name_title", {"text": record.title, "pool_role": "title_not_given_name",
                "basis": "pinned_source_asset_category_synthetic_not_verified_identity"}))
        ids.append(add("full_name", {
            "text": record.name, "given_name": record.given_name,
            "title":record.title,"name_layout":record.name_layout,"identity_name":record.identity_name,
            "additional_name": record.additional_name, "family_name": record.family_name,
            "token_count": len(record.name.split()), "combination_is_synthetic": True,
        }))
        location = record.location
        labels = {"province_code": location.province_code, "district_code": location.district_code,
                  "subdistrict_code": location.subdistrict_code, "province_th": location.province_th,
                  "city_th": location.city_th, "address2_th": record.to_lines()[5]}
        ids.append(add("location_labels", labels))
        ids.append(add("address_lines", {
            **labels, "address1": record.address1, "postal_code_for_context_only": location.postal_code,
            "metadata": asdict(record.address_metadata),
            "detail_level": record.address_metadata.detail_level,
            "house_number_and_site_are_synthetic": True,
        }))
        record_refs.append({"sequence": sequence, "block_sha256": hashlib.sha256(block).hexdigest(),
                            "subject_ids": ids})
    packet = {
        "schema_version": REVIEW_SCHEMA, "profile": REVIEW_PROFILE, "scope": REVIEW_SCOPE,
        "criteria": {**CRITERIA, **({"full_name":
            "Duyệt cả cách viết và độ tự nhiên của tên hai phần: tên riêng + họ dài nguyên vẹn "
            "trong dữ liệu test tổng hợp; additional_name rỗng. Không chứng nhận tên đăng ký của người thật. "
            "Nếu không tự nhiên, chọn reject; không duyệt chỉ vì các token riêng lẻ hợp lệ."}
            if context.generator_version == "thai-synthetic-v7" else
            {"full_name": "Duyệt chính tả và độ tự nhiên của tên hai phần: tên riêng + họ nguồn nguyên vẹn "
             "theo ngưỡng độ dài đã ghi trong cấu hình; additional_name rỗng. Tổ hợp là synthetic, "
             "không chứng nhận tên đăng ký của người thật. Không duyệt chỉ vì token riêng lẻ hợp lệ."}
            if context.generator_version in ("thai-synthetic-v8", "thai-synthetic-v9") else
            {"full_name": "Duyệt tên riêng và nguyên họ nguồn: tên có hai hoặc ba từ; họ nguồn có một hoặc hai cụm. additional_name rỗng; không ghép tên đệm, không chứng nhận người thật."}
            if context.generator_version == "thai-synthetic-v10" else
            {"full_name": "Duyệt cấu trúc được ghi rõ: danh xưng+tên+họ, tên+tên đệm+họ, hoặc tên+nguyên họ hai cụm. Danh xưng không phải tên riêng; tên đệm có vai trò riêng. Tổ hợp test giả lập, không chứng nhận tên đăng ký hay độ hiếm ngoài đời.",
             "name_title": "Duyệt danh xưng tách riêng và sự phù hợp với dữ liệu tổng hợp; phân loại nguồn không chứng nhận giới tính thực tế."}
            if context.generator_version in ("thai-synthetic-v11", "thai-synthetic-v13", "thai-synthetic-v14") else
            {"full_name": "Duyệt tên hai từ: một tên riêng nguồn và một họ nguồn nguyên vẹn. Không có danh xưng, tên đệm hoặc họ nhiều cụm. Tổ hợp giả lập, chưa chứng nhận tên đăng ký/độ hiếm ngoài đời."}
            if context.generator_version in ("thai-synthetic-v15", "thai-synthetic-v16") else {})},
        "batch": {**records[0].batch.to_dict(), "seed": str(seed),
                  "batch_fingerprint": records[0].batch.fingerprint,
                  "context_fingerprint": context.fingerprint,
                  "generator_version": context.generator_version,
                  "source_hashes": context.source_hashes,
                  "seven_line_payload_sha256": payload_hash.hexdigest()},
        "subjects": list(subjects.values()), "records": record_refs,
        "reviewer": None, "observed_on": None, "evidence_file": None,
        "evidence_sha256": None,
    }
    packet["packet_sha256"] = _digest(_immutable(packet))
    return packet


def export_review_packet(records: Sequence, seed: int, context: object, destination: Path,
                         *, protected_paths: Sequence[Path] = ()) -> dict:
    """Create a new file exclusively; never overwrite an existing review/source/queue."""
    if not isinstance(destination, Path):
        raise NativeReviewError("Đường dẫn hồ sơ duyệt phải là Path.")
    resolved = destination.expanduser().resolve()
    for source in protected_paths:
        if resolved == Path(source).expanduser().resolve() or (
                destination.exists() and Path(source).exists() and os.path.samefile(destination, source)):
            raise NativeReviewError("Hồ sơ duyệt không được ghi đè queue/provenance/source.")
    packet = build_review_packet(records, seed, context)
    payload = json.dumps(packet, ensure_ascii=False, indent=2) + "\n"
    created = False
    try:
        destination.parent.mkdir(parents=True, exist_ok=True)
        with destination.open("x", encoding="utf-8", newline="\n") as handle:
            created = True
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())
    except OSError as error:
        if created:
            try:
                destination.unlink()
            except OSError as cleanup_error:
                error.add_note(f"Giữ file xuất chưa hoàn tất {destination}: {cleanup_error}")
        raise NativeReviewError(f"Không thể tạo hồ sơ mới {destination}: {error}") from error
    return {"profile": REVIEW_PROFILE, "status": "pending", "scope": REVIEW_SCOPE,
            "records": len(records), "subjects": len(packet["subjects"]),
            "subjects_by_kind": dict(Counter(s["kind"] for s in packet["subjects"])),
            "packet_sha256": packet["packet_sha256"], "language_reviewed_complete_batch": False}


@dataclass(frozen=True)
class NativeReviewResult:
    report: dict
    protected_paths: tuple[Path, ...]


def evaluate_native_review(records: Sequence, seed: int, context: object,
                           review_path: Path, expected_sha256: object,
                           *, require_complete: bool = True) -> NativeReviewResult:
    """Validate exact scope and user-pinned human attestation, not human identity."""
    if not isinstance(review_path, Path) or type(require_complete) is not bool:
        raise NativeReviewError("review_path phải là Path; require_complete phải là bool.")
    expected_hash = _hash_input(expected_sha256, "native_review_sha256")
    try:
        raw = review_path.read_bytes()
        if hashlib.sha256(raw).hexdigest() != expected_hash:
            raise NativeReviewError("Hồ sơ duyệt sai SHA-256 đã chỉ định; không tự lấy hash mới để duyệt.")
        packet = json.loads(raw.decode("utf-8"), object_pairs_hook=_no_duplicate_keys,
                            parse_constant=lambda value: (_ for _ in ()).throw(
                                NativeReviewError(f"JSON không cho phép {value}.")))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as error:
        raise NativeReviewError(f"Không đọc được hồ sơ duyệt {review_path}: {error}") from error
    expected = build_review_packet(records, seed, context)
    _exact_keys(packet, set(expected), "Hồ sơ duyệt")
    if not isinstance(packet["subjects"], list):
        raise NativeReviewError("subjects phải là list.")
    for subject in packet["subjects"]:
        _exact_keys(subject, {"subject_id", "kind", "content", "review"}, "subject")
    if _json(_immutable(packet)) != _json(_immutable(expected)) or packet["packet_sha256"] != expected["packet_sha256"]:
        raise NativeReviewError("Hồ sơ duyệt không khớp lô/seed/config/nguồn/nội dung nguyên vẹn.")
    counts: defaultdict[str, Counter] = defaultdict(Counter)
    decided = 0
    for subject in packet["subjects"]:
        review = _exact_keys(subject["review"],
            {"decision", "orthography_ok", "natural_for_synthetic_context", "reason", "suggested_text"}, "review")
        decision = review["decision"]
        if not isinstance(decision, str) or decision not in DECISIONS:
            raise NativeReviewError("decision phải là pending/approve/reject/needs_source_check.")
        for key in ("orthography_ok", "natural_for_synthetic_context"):
            if review[key] is not None and type(review[key]) is not bool:
                raise NativeReviewError(f"{key} phải là bool hoặc null, không dùng 0/1.")
        if not isinstance(review["reason"], str):
            raise NativeReviewError("reason phải là chuỗi.")
        if review["reason"]:
            _text(review["reason"], "reason")
        if review["suggested_text"] is not None:
            _text(review["suggested_text"], "suggested_text")
        if decision != "pending":
            decided += 1
            _text(review["reason"], "reason của quyết định đã duyệt")
        if decision == "approve" and (review["orthography_ok"] is not True
                or review["natural_for_synthetic_context"] is not True or review["suggested_text"] is not None):
            raise NativeReviewError("approve cần hai check true và không có đề nghị thay chữ chưa xử lý.")
        counts[subject["kind"]][decision] += 1
    protected = [review_path]
    if decided or packet["reviewer"] is not None:
        reviewer = _exact_keys(packet["reviewer"],
            {"reviewer_id", "display_name", "native_language", "native_speaker_attested", "method", "attestation"}, "reviewer")
        for key in ("reviewer_id", "display_name", "attestation"):
            _text(reviewer[key], key)
        if (reviewer["native_language"] != "th" or reviewer["native_speaker_attested"] is not True
                or reviewer["method"] != "human_native"):
            raise NativeReviewError("Chỉ human_native có lời xác nhận bản ngữ th được tính là duyệt; AI không thay người Thái.")
        try:
            observed = date.fromisoformat(_text(packet["observed_on"], "observed_on"))
        except ValueError as error:
            raise NativeReviewError("observed_on phải là ngày YYYY-MM-DD hợp lệ.") from error
        if observed.isoformat() != packet["observed_on"] or observed > date.today():
            raise NativeReviewError("observed_on phải là ngày ISO đã quan sát, không phải ngày tương lai.")
        evidence_name = _text(packet["evidence_file"], "evidence_file")
        if "://" in evidence_name:
            raise NativeReviewError("evidence_file phải là file bằng chứng cục bộ, không tự tải URL.")
        evidence = Path(evidence_name)
        if not evidence.is_absolute():
            evidence = review_path.parent / evidence
        if evidence.resolve() == review_path.resolve() or (evidence.exists() and os.path.samefile(evidence, review_path)):
            raise NativeReviewError("File quyết định không được tự làm bằng chứng cho chính nó.")
        if _file_hash(evidence) != _hash_input(packet["evidence_sha256"], "evidence_sha256"):
            raise NativeReviewError("File bằng chứng duyệt không khớp hash; không tự sửa checksum.")
        protected.append(evidence)
    elif any(packet[key] is not None for key in ("observed_on", "evidence_file", "evidence_sha256")):
        raise NativeReviewError("Metadata duyệt thiếu reviewer; không nâng pending thành đã duyệt.")
    totals = sum(counts.values(), Counter())
    ready = totals["approve"] == len(packet["subjects"])
    status = "complete" if ready else "rejected" if totals["reject"] else "partial" if decided else "pending"
    report = {
        "schema_version": REVIEW_SCHEMA, "profile": REVIEW_PROFILE, "scope": REVIEW_SCOPE,
        "status": status, "records": len(records), "subjects": len(packet["subjects"]),
        "decisions": dict(totals), "decisions_by_kind": {kind: dict(values) for kind, values in counts.items()},
        "review_file_sha256": expected_hash, "packet_sha256": packet["packet_sha256"],
        "batch_fingerprint": packet["batch"]["batch_fingerprint"],
        "reviewer": packet["reviewer"], "observed_on": packet["observed_on"],
        "evidence_sha256": packet["evidence_sha256"],
        "language_reviewed_complete_batch": ready,
        "evidence_level": "user_pinned_human_native_attestation" if decided else "pending_no_native_evidence",
        "reviewer_identity_authenticated_by_generator": False,
        "legal_name_verified": False, "postal_delivery_verified": False,
    }
    if require_complete and not ready:
        raise NativeReviewError(f"Chưa đủ duyệt bản địa: {totals['approve']}/{len(packet['subjects'])} mục approve; "
                                f"pending={totals['pending']}, reject={totals['reject']}, "
                                f"needs_source_check={totals['needs_source_check']}. Không lưu queue.")
    return NativeReviewResult(report, tuple(protected))
