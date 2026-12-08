import os
import random
from portable_paths import results_card_file

# =============================================================================
# CẤU HÌNH - TỐI ƯU HÓA THEO 60 THẺ SUCCESS THỰC CHIẾN
# =============================================================================

# -----------------------------------------------------------------------------
# 1. BIN & TRỌNG SỐ (Tập trung tối đa vào các đầu ăn thông)
# -----------------------------------------------------------------------------
BIN_WEIGHTS = [
    # TIER 1: success + ZERO OU — ưu tiên tối đa để tránh OU
    ("62627802046", 25),  # S=1 OU=0, 6 cards
    ("62627802050", 24),  # S=1 OU=0, 6 cards (2 decline gần đây nhưng không OU)
    ("62627802029", 22),  # S=1 OU=0, 5 cards
    ("62628000852", 20),  # S=1 OU=0, success 20:21 08/12
    ("62627802251", 19),  # S=1 OU=0, success 18:21 08/12
    ("62628000877", 18),  # S=1 OU=0
    ("62627803505", 17),  # S=1 OU=0, success 01:08 08/12

    # TIER 2: success + OU thấp (ratio < 0.5)
    ("62627802053", 15),  # S=4 OU=4, 18 cards, ratio 0.50
    ("62627802095", 13),  # S=1 OU=1, 5 cards, ratio 0.50
    ("62627802054", 12),  # S=2 OU=3, 11 cards, ratio 0.60, success mới 20:20

    # TIER 3: success + OU trung bình (ratio 0.5–0.7)
    ("62627802021", 10),  # S=3 OU=4, 7 cards, ratio 0.57
    ("62627802044", 8),   # S=3 OU=5, 21 cards, ratio 0.63 — OU mới 21:46
    ("62627802025", 7),   # S=1 OU=2, 9 cards, ratio 0.67
    ("62627802045", 6),   # S=1 OU=2, 6 cards, ratio 0.67

    # TIER 4: OU cao (ratio > 0.7) — hạn chế tối đa
    ("62627802016", 4),   # S=1 OU=3, 7 cards, ratio 0.75
    ("62627802746", 3),   # S=2 OU=5, 7 cards, ratio 0.71 — OU mới 21:41
    ("62627802028", 3),   # S=1 OU=4, 10 cards, ratio 0.80
    ("62627802043", 2),   # S=1 OU=5, 15 cards, ratio 0.83

    # TIER 5: OU ratio = 1.0 hoặc không success — tránh
    ("62627802049", 1),   # S=0 OU=4, ratio 1.0
    ("62627802091", 1),   # S=0 OU=2, ratio 1.0
    ("62627802782", 1),   # S=0 OU=1, ratio 1.0 — OU mới 21:53

    # TIER 6: chưa có OU/success trong log, giữ trung tính
    ("62627802780", 5),   # 7 cards, chưa gặp OU
    ("62627802786", 4),   # 7 cards, 1 decline mới
    ("62627802022", 5),   # 6 cards
    ("62627802059", 5),   # 6 cards
    ("62627802742", 5),   # 6 cards
    ("62627802030", 4),   # 6 cards, 1 decline mới
    ("62627802744", 4),   # 5 cards
    ("62627802748", 4),   # 5 cards
    ("62627802749", 4),   # 5 cards, 1 decline mới
    ("62627802042", 3),   # 5 cards, 1 decline mới
    ("62627802058", 3),   # 5 cards
]

N = 11

YEAR_WEIGHTS = [
    (2027, 100),
]

MONTH_WEIGHTS = [
    (3, 30),
    (12, 28),
    (1, 20),
    (2, 16),
    (4, 14),
    (5, 5),
    (7, 2),
]

_YEAR_VALS, _YEAR_WEIGHT_VALS = zip(*YEAR_WEIGHTS)
_MONTH_VALS, _MONTH_WEIGHT_VALS = zip(*MONTH_WEIGHTS)
OUTPUT_PATH = results_card_file()
CARD_LENGTH = 16


# =============================================================================
# THUẬT TOÁN LUHN (MOD 10)
# =============================================================================
def luhn_checksum_digit(partial: str) -> int:
    """Tính chữ số kiểm tra Luhn."""
    digits = [int(ch) for ch in partial[::-1]]
    total = 0
    for i, d in enumerate(digits):
        if i % 2 == 0:
            d *= 2
            if d > 9:
                d -= 9
        total += d
    return (10 - (total % 10)) % 10


def is_luhn_valid(card_number: str) -> bool:
    """Kiểm tra số thẻ hợp lệ theo Luhn."""
    if len(card_number) < 2:
        return False
    body = card_number[:-1]
    return card_number[-1] == str(luhn_checksum_digit(body))


# =============================================================================
# SINH DỮ LIỆU THẺ
# =============================================================================
def generate_card_number(bin_str: str) -> str:
    """Tạo số thẻ 16 chữ số chuẩn thuật toán Luhn."""
    prefix_len = len(bin_str)
    random_digit_count = CARD_LENGTH - prefix_len - 1
    if random_digit_count < 0:
        raise ValueError(
            f"BIN '{bin_str}' qua dai cho do dai the {CARD_LENGTH}"
        )

    random_part = str(random.randint(0, 10**random_digit_count - 1)).zfill(
        random_digit_count
    )
    partial = bin_str + random_part
    check_digit = luhn_checksum_digit(partial)
    return partial + str(check_digit)


def generate_cvv():
    """Sinh ngẫu nhiên CVV gồm 3 chữ số."""
    return f"{random.randint(0, 999):03d}"


def generate_expiry():
    """Sinh tháng/năm tập trung vào các tháng có tỉ lệ pass cao nhất."""
    month = random.choices(_MONTH_VALS, weights=_MONTH_WEIGHT_VALS, k=1)[0]
    year = random.choices(_YEAR_VALS, weights=_YEAR_WEIGHT_VALS, k=1)[0]
    return f"{month:02d}", str(year)


# =============================================================================
# GHI FILE
# =============================================================================
def main():
    output_dir = os.path.dirname(OUTPUT_PATH)
    if output_dir:
        os.makedirs(output_dir, exist_ok=True)

    lines = []

    for bin_str, weight in BIN_WEIGHTS:
        card_count = weight * N
        print(f"BIN {bin_str:<10} (Trong so {weight:2d}): se tao {card_count} the.")

        for _ in range(card_count):
            card_number = generate_card_number(bin_str)
            cvv = generate_cvv()
            exp_month, exp_year = generate_expiry()

            # Định dạng: SốThẻ|Tháng|Năm|CVV
            line = f"{card_number}|{exp_month}|{exp_year}|{cvv}"
            lines.append(line)

    # Xáo trộn toàn bộ tập thẻ
    random.shuffle(lines)

    with open(OUTPUT_PATH, "w", encoding="utf-8") as f:
        for line in lines:
            f.write(line + "\n")

    print("\n" + "=" * 55)
    print(" DA CAP NHAT CODE THEO 60 HIT SUCCESS THUC TE")
    print(f" - Tong so the tao ra  : {len(lines)}")
    print(" - Nam het han          : 100% nam 2027")
    print(" - Thang dot pha        : Tang manh T12 va T02")
    print(" - Thang da loai bo     : 11, 06, 08, 09, 10")
    print(f" - File luu tai         : {OUTPUT_PATH}")
    print("=" * 55 + "\n")


if __name__ == "__main__":
    main()