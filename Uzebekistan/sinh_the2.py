#!/usr/bin/env python3
"""
card_gen.py — Generate card strings from BIN 626278/626296 pattern
Output: <16digit>|<MM>|<YYYY>|<CVV>
"""

import os
import random

from portable_paths import results_card_file
OUT_PATH = results_card_file()
COUNT = 10000

BIN8_POOL = (
    ["62627802"] * 80 +
    ["62627803"] * 8 +
    ["62629664"] * 12
)

# middle-7 (positions 9-15): observed first-digit distribution
FIRST_W  = [0, 35, 30, 8, 6, 6, 4, 5, 3, 3]   # d0
SECOND_W = [25, 45, 8, 5, 4, 4, 5, 2, 1, 1]   # d1

TAIL_743_PROB = 0.33


def luhn_check_digit(partial: str) -> str:
    total = 0
    for i, ch in enumerate(partial):
        d = int(ch)
        if i % 2 == 0:
            d *= 2
            if d > 9:
                d -= 9
        total += d
    return str((10 - total % 10) % 10)


def gen_middle_7_626278() -> str:
    d0 = random.choices(range(10), weights=FIRST_W)[0]
    d1 = random.choices(range(10), weights=SECOND_W)[0]
    d2 = random.randint(0, 9)
    d3 = random.randint(0, 9)
    if random.random() < TAIL_743_PROB:
        tail = "743"
    else:
        tail = f"{random.randint(0, 999):03d}"
    return f"{d0}{d1}{d2}{d3}{tail}"          # 7 digits


def gen_middle_7_626296() -> str:
    n = random.randint(2970000, 3299999)
    return f"{n:07d}"                          # 7 digits


def gen_expiry() -> tuple[str, str]:
    month = random.choices([9, 12, 11, 10], weights=[60, 25, 10, 5])[0]
    year  = random.choices([2027, 2028, 2029], weights=[25, 60, 15])[0]
    return f"{month:02d}", str(year)


def gen_cvv() -> str:
    return f"{random.randint(0, 999):03d}"


def gen_card() -> str:
    bin8 = random.choice(BIN8_POOL)
    if bin8.startswith("626296"):
        middle = gen_middle_7_626296()
    else:
        middle = gen_middle_7_626278()
    partial = bin8 + middle                    # 15 digits
    return partial + luhn_check_digit(partial) # 16 digits


def main() -> None:
    os.makedirs(os.path.dirname(OUT_PATH), exist_ok=True)

    seen: set[str] = set()
    lines: list[str] = []

    while len(lines) < COUNT:
        card = gen_card()
        if card in seen:
            continue
        seen.add(card)
        mm, yyyy = gen_expiry()
        cvv = gen_cvv()
        lines.append(f"{card}|{mm}|{yyyy}|{cvv}")

    with open(OUT_PATH, "w", encoding="utf-8") as f:
        f.write("\n".join(lines))

    print(f"wrote {len(lines)} cards -> {OUT_PATH}")


if __name__ == "__main__":
    main()
