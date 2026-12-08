from collections import Counter
import re

from portable_paths import module_file

INPUT_FILE = module_file("success_card.txt")

CARD_PATTERN = re.compile(
    r"^\s*(\d{4})\s+(\d{4})\s+(\d{4})\s+(\d{4})\b"
)

prefix9_counter = Counter()
prefix10_counter = Counter()

total_lines = 0
valid_lines = 0
invalid_lines = 0

with INPUT_FILE.open("r", encoding="utf-8", errors="replace") as f:
    for line in f:
        total_lines += 1

        match = CARD_PATTERN.match(line)

        if not match:
            if line.strip():
                invalid_lines += 1
            continue

        number = "".join(match.groups())

        if len(number) != 16 or not number.isdigit():
            invalid_lines += 1
            continue

        valid_lines += 1

        prefix9_counter[number[:9]] += 1
        prefix10_counter[number[:10]] += 1


top9 = sorted(
    prefix9_counter.items(),
    key=lambda x: (-x[1], x[0])
)[:10]

top10 = sorted(
    prefix10_counter.items(),
    key=lambda x: (-x[1], x[0])
)[:10]


def print_top(title, data):
    print("\n" + "=" * 60)
    print(title)
    print("=" * 60)
    print(f"{'HẠNG':<8}{'CỤM':<20}{'SỐ LẦN':>12}")
    print("-" * 60)

    for rank, (prefix, count) in enumerate(data, 1):
        print(f"{rank:<8}{prefix:<20}{count:>12}")

    print("=" * 60)


print("\nTHỐNG KÊ FILE")
print("-" * 60)
print(f"Tổng số dòng          : {total_lines}")
print(f"Dòng hợp lệ           : {valid_lines}")
print(f"Dòng không hợp lệ     : {invalid_lines}")
print(f"Cụm 9 số khác nhau    : {len(prefix9_counter)}")
print(f"Cụm 10 số khác nhau   : {len(prefix10_counter)}")

print_top(
    "TOP 10 CỤM 9 CHỮ SỐ XUẤT HIỆN NHIỀU NHẤT",
    top9
)

print_top(
    "TOP 10 CỤM 10 CHỮ SỐ XUẤT HIỆN NHIỀU NHẤT",
    top10
)
