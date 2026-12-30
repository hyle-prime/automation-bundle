import os
import random
from portable_paths import results_card_file

# =============================================================================
# CẤU HÌNH — 3 PREFIX, WEIGHT ĐỀU 167, EXPIRY RANDOM TRONG 2028
#   prefix 10 số -> 5 random + Luhn = 16
#   prefix 11 số -> 4 random + Luhn = 16
# =============================================================================

PREFIX_WEIGHTS = [
    ("62628000429",  167),
    ("6262780202",  0),
    ("62628000428", 167),
]

N_CARDS = 5001   # tổng thẻ; với 501 thì mỗi prefix nhận 167

# -----------------------------------------------------------------------------
# EXPIRY — random tháng 1..12, năm 2028 (đều)
# -----------------------------------------------------------------------------
EXPIRY_YEAR = 2028
EXPIRY_MONTHS = list(range(1, 13))   # 01..12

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
# SINH THẺ
# =============================================================================
def generate_card_number(prefix: str) -> str:
    """prefix dài 10 hoặc 11. Sinh phần còn lại + 1 số Luhn = 16."""
    if len(prefix) >= 15:
        raise ValueError(f"prefix quá dài: '{prefix}' ({len(prefix)})")
    n_rand = 15 - len(prefix)
    random_part = f"{random.randint(0, 10**n_rand - 1):0{n_rand}d}"
    partial = prefix + random_part
    check = luhn_checksum_digit(partial)
    card = partial + str(check)
    if len(card) != 16:
        raise ValueError(f"card không đủ 16 số: {card}")
    return card


def generate_cvv() -> str:
    return f"{random.randint(0, 999):03d}"


def generate_expiry():
    """Random tháng 1..12, năm 2028."""
    month = random.choice(EXPIRY_MONTHS)
    return f"{month:02d}", str(EXPIRY_YEAR)


# =============================================================================
# PHÂN BỔ WEIGHT
# =============================================================================
def allocate_counts(total: int):
    """Chia total theo weight, largest-remainder."""
    wsum = sum(w for _, w in PREFIX_WEIGHTS)
    raw = [(p, total * w / wsum) for p, w in PREFIX_WEIGHTS]
    counts = {p: int(x) for p, x in raw}
    remainder = total - sum(counts.values())
    frac = sorted(
        [(p, x - int(x)) for p, x in raw],
        key=lambda t: t[1],
        reverse=True,
    )
    for i in range(remainder):
        counts[frac[i % len(frac)][0]] += 1
    return counts


# =============================================================================
# MAIN
# =============================================================================
def main():
    output_dir = os.path.dirname(OUTPUT_PATH)
    if output_dir:
        os.makedirs(output_dir, exist_ok=True)

    counts = allocate_counts(N_CARDS)

    print(f"{'prefix':<14} {'Weight':>7} {'Thẻ':>6} {'Độ dài':>7}")
    print("-" * 42)

    lines = []
    for prefix, weight in PREFIX_WEIGHTS:
        count = counts[prefix]
        print(f"{prefix:<14} {weight:>7} {count:>6} {len(prefix):>7}")

        for _ in range(count):
            card = generate_card_number(prefix)
            assert is_luhn_valid(card), f"Luhn fail: {card}"
            cvv = generate_cvv()
            m, y = generate_expiry()
            lines.append(f"{card}|{m}|{y}|{cvv}")

    random.shuffle(lines)

    with open(OUTPUT_PATH, "w", encoding="utf-8") as f:
        for line in lines:
            f.write(line + "\n")

    print("\n" + "=" * 60)
    print(" SINH THE — 3 PREFIX, EXPIRY RANDOM 2028")
    print(f" - Tổng thẻ        : {len(lines)}")
    print(" - Prefix 10 số    : 5 random + Luhn")
    print(" - Prefix 11 số    : 4 random + Luhn")
    print(" - Expiry          : tháng 01..12, năm 2028 (đều)")
    print(f" - File            : {OUTPUT_PATH}")
    print("=" * 60)


if __name__ == "__main__":
    main()