import os
import random
from collections import Counter
from portable_paths import results_card_file

# =============================================================================
# CẤU HÌNH
# =============================================================================

BIN_WEIGHTS = [
    ("62628000", 30),
    ("6262780201", 0),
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
# LUHN
# =============================================================================
def luhn_checksum_digit(partial: str) -> int:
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
    if len(card_number) < 2:
        return False
    body = card_number[:-1]
    return card_number[-1] == str(luhn_checksum_digit(body))


# =============================================================================
# HELPER
# =============================================================================
def has_adjacent_same(seq):
    return any(seq[i] == seq[i + 1] for i in range(len(seq) - 1))


def count_unique(seq):
    return len(set(seq))


def has_repeated_digit(seq):
    return any(v > 1 for v in Counter(seq).values())


# =============================================================================
# KIỂM TRA ĐIỀU KIỆN MỚI
# =============================================================================
def satisfies_all(x: list[int]) -> bool:
    """
    x = 8 chữ số cuối [x1..x8]
    Quy luật:
    - Đúng 16 chữ số (được đảm bảo bởi cấu trúc)
    - 8 chữ số đầu = 62628000 (được đảm bảo)
    - Luhn (kiểm tra sau)
    - Phần đuôi có ít nhất một chữ số xuất hiện nhiều lần
    - Phần đuôi chỉ có từ 4–6 chữ số khác nhau
    - Chữ số cuối khác 0
    - Phần đuôi có cặp giống nhau liền kề
    """
    if len(x) != 8:
        return False

    # Chữ số cuối khác 0
    if x[7] == 0:
        return False

    # Có ít nhất một chữ số xuất hiện nhiều lần
    if not has_repeated_digit(x):
        return False

    # Chỉ có từ 4–6 chữ số khác nhau
    uniq = count_unique(x)
    if not (4 <= uniq <= 6):
        return False

    # Có cặp giống nhau liền kề
    if not has_adjacent_same(x):
        return False

    return True


# =============================================================================
# SINH THẺ
# =============================================================================
def generate_card_number(bin_str: str, max_attempts: int = 200000) -> str | None:
    """
    Tạo số thẻ 16 chữ số:
    - 8 số đầu = BIN (phải là 8 chữ số)
    - 8 số cuối thỏa điều kiện mới + Luhn
    """
    if len(bin_str) != 8:
        raise ValueError("BIN phải đúng 8 chữ số")

    for _ in range(max_attempts):
        # Sinh 7 chữ số ngẫu nhiên, chữ số thứ 8 sẽ được tính từ Luhn
        body7 = [random.randint(0, 9) for _ in range(7)]
        partial = bin_str + "".join(str(d) for d in body7)
        check = luhn_checksum_digit(partial)
        full_digits = body7 + [check]

        if not satisfies_all(full_digits):
            continue

        full_card = partial + str(check)
        if is_luhn_valid(full_card):
            return full_card

    return None


def generate_cvv():
    return f"{random.randint(0, 999):03d}"


def generate_expiry():
    month = random.choices(_MONTH_VALS, weights=_MONTH_WEIGHT_VALS, k=1)[0]
    year = random.choices(_YEAR_VALS, weights=_YEAR_WEIGHT_VALS, k=1)[0]
    return f"{month:02d}", str(year)


# =============================================================================
# MAIN
# =============================================================================
def main():
    output_dir = os.path.dirname(OUTPUT_PATH)
    if output_dir:
        os.makedirs(output_dir, exist_ok=True)

    lines = []
    total_requested = 0
    total_generated = 0

    for bin_str, weight in BIN_WEIGHTS:
        card_count = weight * N
        total_requested += card_count
        print(f"BIN {bin_str:<12} (weight {weight:2d}): target {card_count} cards")

        generated = 0
        attempts = 0
        while generated < card_count and attempts < card_count * 30:
            attempts += 1
            card_number = generate_card_number(bin_str)
            if card_number is None:
                continue
            cvv = generate_cvv()
            exp_month, exp_year = generate_expiry()
            line = f"{card_number}|{exp_month}|{exp_year}|{cvv}"
            lines.append(line)
            generated += 1
            total_generated += 1
            if generated % 20 == 0:
                print(f"  ... {generated}/{card_count}")

        print(f"  -> got {generated} cards after {attempts} attempts")

    random.shuffle(lines)

    with open(OUTPUT_PATH, "w", encoding="utf-8") as f:
        for line in lines:
            f.write(line + "\n")

    print("\n" + "=" * 55)
    print(" CODE UPDATED — NEW CONSTRAINT SET")
    print(f" - Requested           : {total_requested}")
    print(f" - Actually generated  : {total_generated}")
    print(" - Rules enforced      :")
    print("   • 16 digits")
    print("   • BIN 62628000")
    print("   • Luhn valid")
    print("   • Tail has repeated digit")
    print("   • Tail unique digits 4-6")
    print("   • Last digit != 0")
    print("   • Tail has adjacent same pair")
    print(f" - Output              : {OUTPUT_PATH}")
    print("=" * 55 + "\n")


if __name__ == "__main__":
    main()