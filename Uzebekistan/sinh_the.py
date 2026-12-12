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
    # TIER 1: Zero OU qua toàn bộ log 01-09/12, active liên tục cả sáng lẫn tối 09/12
    ("62628000", 30),  # 8521/8522/8523/8524/8525/8527/8528/8529 all active, zero OU
    ("6262780201", 0),  # 2510-2519 dense activity 09/12, zero OU, success history
    ("6262780200", 0),
    ("6262780209", 0),
]

N = 110

YEAR_WEIGHTS = [
    (2027, 100),
    (2028, 0),
    (2027, 0),
]

MONTH_WEIGHTS = [
    (3, 30),
    (12, 28),
    (1, 20),
    (2, 16),
    (4, 12),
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