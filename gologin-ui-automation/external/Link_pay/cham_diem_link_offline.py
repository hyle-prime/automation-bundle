#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Chấm điểm HÌNH THỨC cho ID oaics_...; không truy cập mạng hoặc thanh toán.

Dữ liệu đầu vào (.txt): mỗi dòng là 1 URL chứa oaics_<32 ký tự hex>.
Nếu dòng kết thúc bằng ' X' thì nhãn quan sát là thành công.
Nếu muốn đánh dấu thất bại, thêm ' FAIL' hoặc ' 0' ở cuối dòng.
Dòng không có nhãn được coi là CHƯA BIẾT, không mặc định thất bại.

Ví dụ:
  python cham_diem_link_offline.py links.txt -o ket_qua.csv
"""
from __future__ import annotations

import argparse
import csv
import re
from collections import defaultdict
from pathlib import Path

# Giữ dấu '?' nếu URL có tham số; xác thực ID 32 ký tự hex.
ID_RE = re.compile(r"oaics_([0-9a-fA-F]{32})(?![0-9a-fA-F])")
LABEL_RE = re.compile(r"\s+(X|FAIL|0)\s*$", re.IGNORECASE)

# (mã quy tắc, điểm, mô tả) — mỗi quy tắc chỉ được cộng/trừ MỘT LẦN.
RULES = {
    "R01": (+3, "Có ít nhất một cặp ff / 88 / fc / f7 / aa"),
    "R02": (+3, "Đầu 4/5/7/8 và đuôi 1/5/7/9/f"),
    "R03": (+2, "Vị trí 13–14 là 4a / 40 / 4e / 42"),
    "R04": (+2, "Bốn ký tự đầu là số HOẶC dạng số-chữ-số-chữ, mở đầu 1/2/6"),
    "R05": (+1, "Ký tự vị trí 2 là 4/6/9/c/f"),
    "R06": (-5, "Có ít nhất một cặp ee / bd / da"),
    "R07": (-3, "Đầu b/c/d/e và đuôi 0/4/6/8/a/d"),
    "R08": (-2, "Ký tự vị trí 2 hoặc 3 là e/d"),
    "R09": (-2, "Có ít nhất 4 chữ e HOẶC ít nhất 4 chữ d"),
}


def calculate_score(uid: str) -> dict:
    """Áp dụng 9 quy tắc có trọng số đã cho; đây KHÔNG phải xác suất thành công."""
    s = uid.lower()
    if not re.fullmatch(r"[0-9a-f]{32}", s):
        raise ValueError("ID phải có đúng 32 ký tự hex.")

    first4 = s[:4]
    numeric_letter_alternating = (
        first4[0] in "126"
        and first4[1] in "abcdef"
        and first4[2] in "0123456789"
        and first4[3] in "abcdef"
    )
    conditions = {
        "R01": any(pair in s for pair in ("ff", "88", "fc", "f7", "aa")),
        "R02": s[0] in "4578" and s[-1] in "1579f",
        "R03": s[12:14] in ("4a", "40", "4e", "42"),
        "R04": first4.isdigit() or numeric_letter_alternating,
        "R05": s[1] in "469cf",
        "R06": any(pair in s for pair in ("ee", "bd", "da")),
        "R07": s[0] in "bcde" and s[-1] in "0468ad",
        "R08": s[1] in "ed" or s[2] in "ed",
        "R09": s.count("e") >= 4 or s.count("d") >= 4,
    }
    hits = [code for code in RULES if conditions[code]]
    score = sum(RULES[code][0] for code in hits)
    group = "DIEM_CAO" if score >= 4 else "DIEM_TRUNG_BINH" if score >= 1 else "DIEM_THAP"
    return {
        "score": score,
        "group": group,
        "matched_rule_codes": hits,
        "details": [f"{code} ({RULES[code][0]:+d}): {RULES[code][1]}" for code in hits],
    }


def extract_rows(path: Path, unmarked_failed: bool = False) -> tuple[list[dict], list[str]]:
    output = []
    warnings = []
    for line_number, raw in enumerate(path.read_text(encoding="utf-8-sig").splitlines(), 1):
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        found = ID_RE.search(line)
        if not found:
            warnings.append(f"Dòng {line_number}: Không thấy oaics_ với ID hex 32 ký tự; bỏ qua.")
            continue
        uid = found.group(1).lower()
        label_match = LABEL_RE.search(line)
        label = ("THANH_CONG" if label_match.group(1).upper() == "X" else "THAT_BAI") if label_match else ("THAT_BAI" if unmarked_failed else "CHUA_BIET")
        original_url = line[:label_match.start()].strip() if label_match else line
        result = calculate_score(uid)
        output.append({
            "input_line": line_number,
            "url": original_url,
            "id": uid,
            "observed": label,
            "score": result["score"],
            "group": result["group"],
            "rules": ", ".join(result["matched_rule_codes"]),
            "reasons": " | ".join(result["details"]),
        })
    return output, warnings


def main() -> None:
    parser = argparse.ArgumentParser(description="Chấm điểm hình thức cho chuỗi oaics (offline).")
    parser.add_argument("file", type=Path, help="File TXT: một URL mỗi dòng, thêm ' X' hoặc ' FAIL' khi có nhãn.")
    parser.add_argument("-o", "--output", type=Path, default=Path("ket_qua_cham_diem.csv"))
    parser.add_argument("--unmarked-failed", action="store_true",
                        help="Mặc định mọi dòng không có X/FAIL là chưa biết; bật cờ này khi danh sách không có X = thất bại.")
    args = parser.parse_args()

    rows, warnings = extract_rows(args.file, unmarked_failed=args.unmarked_failed)
    for w in warnings:
        print("LƯU Ý:", w)
    if not rows:
        parser.error("Không có link hợp lệ trong tệp nhập.")
    rows.sort(key=lambda row: (-row["score"], row["input_line"]))

    with args.output.open("w", newline="", encoding="utf-8-sig") as out:
        writer = csv.DictWriter(out, fieldnames=list(rows[0].keys()))
        writer.writeheader()
        writer.writerows(rows)

    print(f"Đã chấm {len(rows)} link và lưu vào: {args.output}")
    print("Lưu ý: điểm chỉ thể hiện quy tắc CHUỖI, KHÔNG đo tỷ lệ thanh toán thành công.")
    print("Dòng | ID (rút gọn)        | Điểm | Nhóm              | Nhãn quan sát")
    print("-" * 80)
    for row in rows:
        short_id = f"{row['id'][:8]}...{row['id'][-6:]}"
        print(f"{row['input_line']:>4} | {short_id:<20} | {row['score']:>4} | {row['group']:<17} | {row['observed']}")

    # Thống kê mô tả trên dữ liệu đã gắn nhãn, không gọi là dự đoán.
    labeled = [r for r in rows if r["observed"] != "CHUA_BIET"]
    if labeled:
        stats = defaultdict(lambda: [0, 0])  # [total, thành công]
        for row in labeled:
            stats[row["group"]][0] += 1
            stats[row["group"]][1] += (row["observed"] == "THANH_CONG")
        print("\nThống kê *trong mẫu đã biết*, không có ý nghĩa dự báo:")
        for group in ("DIEM_CAO", "DIEM_TRUNG_BINH", "DIEM_THAP"):
            n, yes = stats[group]
            if n:
                print(f"  {group}: {yes}/{n} link được gắn nhãn thành công ({yes / n:.1%})")
        print("Cảnh báo: Chỉ nhìn trên dữ liệu đã chọn quy tắc sẽ gây quá khớp (overfitting).")


if __name__ == "__main__":
    main()
