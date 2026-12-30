import random
import os

def luhn_check_digit(partial: str) -> str:
    """
    Tính chữ số Luhn cho chuỗi số (cần có độ dài 15).
    """
    digits = [int(d) for d in partial]
    for i in range(len(digits) - 1, -1, -2):
        doubled = digits[i] * 2
        digits[i] = doubled - 9 if doubled > 9 else doubled
    total = sum(digits)
    return str((10 - (total % 10)) % 10)

def generate_card(prefix: str) -> str:
    """
    prefix: chuỗi số đầu (có thể 11, 12, 13... nhưng tối đa 15)
    Hàm tự tính số chữ số cần thêm để đủ 15 số trước Luhn.
    """
    # Số lượng số cần sinh thêm để có 15 số
    needed = 15 - len(prefix)
    if needed < 0:
        raise ValueError(f"Prefix quá dài ({len(prefix)} > 15), không thể tạo thẻ 16 số.")
    random_part = ''.join(str(random.randint(0, 9)) for _ in range(needed))
    partial = prefix + random_part  # đủ 15 số
    check = luhn_check_digit(partial)
    return partial + check

def generate_batch(prefix: str, count: int = 50) -> list:
    cards = []
    for _ in range(count):
        card_number = generate_card(prefix)
        month = str(random.randint(4, 12)).zfill(2)
        year = str(random.randint(34, 34))
        cvv = str(random.randint(600, 999)).zfill(3)
        cards.append(f"{card_number}|{month}/{year}|{cvv}")
    return cards

if __name__ == "__main__":
    # Prefix 11 số
    BIN_PREFIX = "626230"
    output_path = r"C:\New_folder\Code\python\stripe-autofill-reuse-billing\Myanmar_card.txt"
    
    os.makedirs(os.path.dirname(output_path), exist_ok=True)
    
    card_list = generate_batch(BIN_PREFIX, count=50)
    
    with open(output_path, "w", encoding="utf-8") as f:
        f.write("\n".join(card_list))
    
    print(f"Đã tạo {len(card_list)} thẻ với prefix {BIN_PREFIX} (độ dài {len(BIN_PREFIX)})")
    print(f"Lưu tại: {output_path}")
