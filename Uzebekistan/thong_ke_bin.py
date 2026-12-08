from collections import Counter
import re

# Input file path
from portable_paths import module_file
FILE_PATH = module_file("success_card.txt")


def extract_card_number(line: str) -> str | None:
    """
    Extract the first continuous 16-digit card number from a line.
    Supports formats such as:
    6262 7803 8320 6619
    6262780383206619
    """
    # First try to find groups of digits separated by spaces
    groups = re.findall(r"\d+", line)

    if not groups:
        return None

    # Merge digit groups at the beginning until we have at least 16 digits.
    card_number = ""
    for group in groups:
        card_number += group
        if len(card_number) >= 16:
            break

    # A valid card number for this file is expected to have at least 16 digits
    if len(card_number) < 16:
        return None

    return card_number[:16]


def main():
    # Ask the user for the BIN prefix
    bin_input = input("Nhập BIN: ").strip()

    # Validate BIN
    if not bin_input.isdigit():
        print("BIN chỉ được chứa chữ số.")
        return

    # A BIN can have any number of digits.
    # We need BIN + exactly 2 additional digits.
    prefix_length = len(bin_input) + 2

    if prefix_length > 16:
        print("BIN quá dài. BIN + 2 chữ số không được vượt quá 16 chữ số.")
        return

    counter = Counter()
    total_matching_lines = 0

    try:
        with open(FILE_PATH, "r", encoding="utf-8", errors="ignore") as file:
            for line in file:
                card_number = extract_card_number(line)

                if card_number is None:
                    continue

                # Check whether the card starts with the entered BIN
                if card_number.startswith(bin_input):
                    # Take BIN + exactly 2 following digits
                    prefix = card_number[:prefix_length]
                    counter[prefix] += 1
                    total_matching_lines += 1

    except FileNotFoundError:
        print(f"Không tìm thấy file:\n{FILE_PATH}")
        return

    except Exception as e:
        print(f"Lỗi khi đọc file: {e}")
        return

    # Sort by occurrence count descending.
    # If counts are equal, sort the prefix numerically ascending.
    results = sorted(
        counter.items(),
        key=lambda x: (-x[1], x[0])
    )

    print("\n" + "=" * 45)
    print(f"BIN nhập vào : {bin_input}")
    print(f"Độ dài BIN  : {len(bin_input)}")
    print(f"Nhóm thống kê: {prefix_length} chữ số")
    print(f"Tổng số dòng khớp: {total_matching_lines}")
    print("=" * 45)

    if not results:
        print("Không tìm thấy dòng nào phù hợp.")
        return

    for prefix, count in results:
        print(f"{prefix}: {count}")


if __name__ == "__main__":
    main()
