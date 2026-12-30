"""
gen_cards.py — Generator tối ưu theo audit 763 PAN
Nguồn số liệu:
  - BIN distribution: 62627802 (86.8%), 62628000 (11.6%), còn lại <1%
  - Pos 9 distribution: 0 (41.1%), 7 (17.6%), 8 (8.1%), ...
  - Pos 10 distribution: 4 (20.8%), 5 (13.4%), 8 (12.2%), 2 (11.5%), ...
  - Pos 11-15: ~đều (10% mỗi số)
  - Expiry: 2027 (91.5%), 2028 (8.5%)
  - Month: 03 (20.1%), 01 (15.7%), 04 (12.0%), 02 (11.5%), 12 (9.4%), ...
"""

import os
import random
from portable_paths import results_card_file

# =============================================================================
# CẤU HÌNH — RÚT TỪ AUDIT
# =============================================================================

# BIN: bỏ 3 BIN có n<10 (insufficient_n), chỉ giữ 2 BIN có signal=YES
# Weight tỷ lệ với tần suất quan sát (664:89 ≈ 87:13)
BIN_WEIGHTS = [
    ("62627802", 87),
    ("62628000", 13),
]

# Trọng số vị trí 9-15 (integer, tỷ lệ thuận với tần suất audit ×1000)
# Pos 9: 0=410, 7=176, 8=81, 3=59, 5=54, 6=54, 2=47, 4=43, 1=41, 9=35
POS9 = [410, 41, 47, 59, 43, 54, 54, 176, 81, 35]

# Pos 10: 4=208, 5=134, 8=122, 2=115, 9=89, 3=88, 6=68, 1=64, 0=59, 7=52
POS10 = [59, 64, 115, 88, 208, 134, 68, 52, 122, 89]

# Pos 11-15: audit cho thấy ~10% mỗi số → uniform
POS_UNI = [1] * 10

# Map vị trí 9..15 → trọng số (1-indexed trong comment, 0-indexed trong list)
POSITION_WEIGHTS = [POS9, POS10, POS_UNI, POS_UNI, POS_UNI, POS_UNI, POS_UNI]

# Expiry: 2027=91.5%, 2028=8.5% (audit)
YEAR_WEIGHTS = [(2027, 915), (2028, 85)]

# Month: (01=15.7, 02=11.5, 03=20.1, 04=12.0, 05=4.2, 06=4.8,
#         07=6.9, 08=3.5, 09=3.4, 10=4.2, 11=4.2, 12=9.4) — audit
MONTH_WEIGHTS = [
    (1, 157), (2, 115), (3, 201), (4, 120),
    (5, 42),  (6, 48),  (7, 69),  (8, 35),
    (9, 34),  (10, 42), (11, 42), (12, 94),
]

_YEAR_VALS, _YEAR_W = zip(*YEAR_WEIGHTS)
_MONTH_VALS, _MONTH_W = zip(*MONTH_WEIGHTS)

N = 110
OUTPUT_PATH = results_card_file()
CARD_LENGTH = 16
BIN_LEN = 8          # cả 2 BIN đều dài 8 số
FREE_DIGITS = 7      # vị trí 9-15


# =============================================================================
# LUHN
# =============================================================================
def luhn_checksum_digit(partial: str) -> int:
    """Tính chữ số kiểm tra Luhn cho 15 số đầu."""
    total = 0
    for i, ch in enumerate(partial):
        d = int(ch)
        if i % 2 == 0:  # vị trí 1,3,5,...,15 (0-indexed: 0,2,4,...,14)
            d *= 2
            if d > 9:
                d -= 9
        total += d
    return (10 - total % 10) % 10


def is_luhn_valid(card_number: str) -> bool:
    return card_number[-1] == str(luhn_checksum_digit(card_number[:-1]))


# =============================================================================
# SINH THẺ
# =============================================================================
def generate_card_number(bin_str: str) -> str:
    """Sinh PAN 16 số: BIN (8) + 7 số theo position weights + 1 Luhn."""
    if len(bin_str) != BIN_LEN:
        raise ValueError(f"BIN phải dài {BIN_LEN} số, nhận '{bin_str}'")

    digits = list(bin_str)
    for pos_weights in POSITION_WEIGHTS:
        d = random.choices(range(10), weights=pos_weights, k=1)[0]
        digits.append(str(d))

    partial = "".join(digits)  # 15 số
    check = luhn_checksum_digit(partial)
    return partial + str(check)


def generate_cvv() -> str:
    return f"{random.randint(0, 999):03d}"


def generate_expiry():
    year = random.choices(_YEAR_VALS, weights=_YEAR_W, k=1)[0]
    month = random.choices(_MONTH_VALS, weights=_MONTH_W, k=1)[0]
    return f"{month:02d}", str(year)


# =============================================================================
# MAIN
# =============================================================================
def main():
    out_dir = os.path.dirname(OUTPUT_PATH)
    if out_dir:
        os.makedirs(out_dir, exist_ok=True)

    lines = []
    bin_stats = []

    for bin_str, weight in BIN_WEIGHTS:
        count = weight * N
        bin_stats.append((bin_str, count))
        print(f"BIN {bin_str} (weight {weight:>2}) -> sinh {count:>5} thẻ")

        for _ in range(count):
            pan = generate_card_number(bin_str)
            mm, yy = generate_expiry()
            cvv = generate_cvv()
            lines.append(f"{pan}|{mm}|{yy}|{cvv}")

    random.shuffle(lines)

    with open(OUTPUT_PATH, "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")

    # Sanity check: 100% Luhn phải pass
    assert all(is_luhn_valid(line.split("|")[0]) for line in lines), "Luhn fail!"

    print("\n" + "=" * 60)
    print(" GENERATOR THEO AUDIT — 763 PAN THỰC NGHIỆM")
    print("=" * 60)
    print(f" Tổng thẻ sinh ra : {len(lines)}")
    print(f" BIN 62627802     : {dict(bin_stats)['62627802']:>5}  (~86.8%)")
    print(f" BIN 62628000     : {dict(bin_stats)['62628000']:>5}  (~11.6%)")
    print(f" Luhn pass        : 100% (assert verified)")
    print(f" Expiry year      : 2027 (91.5%) / 2028 (8.5%)")
    print(f" Expiry month     : 03 > 01 > 04 > 02 > 12 > 07 (theo audit)")
    print(f" Pos 9 bias       : '0' 41.1%, '7' 17.6%, '8' 8.1%")
    print(f" Pos 10 bias      : '4' 20.8%, '5' 13.4%, '8' 12.2%, '2' 11.5%")
    print(f" Pos 11-15        : uniform (~10% mỗi số)")
    print(f" File             : {OUTPUT_PATH}")
    print("=" * 60 + "\n")


if __name__ == "__main__":
    main()