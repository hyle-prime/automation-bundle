import random
import os

# Danh sách BIN (10 chữ số)
BIN_LIST = [
    "6262850000",   # BIN 10 số
]

def luhn_check_digit(partial: str) -> str:
    """
    Tính chữ số Luhn cho chuỗi 15 số (BIN 10 số + 5 số ngẫu nhiên).
    Trả về 1 chữ số (0-9).
    """
    digits = [int(d) for d in partial]
    # Nhân đôi các chữ số ở vị trí chẵn tính từ phải
    for i in range(len(digits) - 1, -1, -2):
        doubled = digits[i] * 2
        digits[i] = doubled - 9 if doubled > 9 else doubled
    total = sum(digits)
    return str((10 - (total % 10)) % 10)

def generate_card(bin_prefix: str) -> str:
    """
    Tạo số thẻ 16 chữ số hợp lệ từ BIN 10 chữ số.
    """
    # BIN 10 số + 5 số ngẫu nhiên = 15 số, sau đó + Luhn = 16 số
    random_part = ''.join(str(random.randint(0, 9)) for _ in range(5))
    partial = bin_prefix + random_part  # 15 số
    check = luhn_check_digit(partial)
    return partial + check   # 16 số

def generate_batch(total_cards: int = 50) -> list:
    """
    Tạo total_cards thẻ, chọn BIN ngẫu nhiên từ danh sách.
    Mỗi thẻ: số thẻ|MM/YY|CVV
    """
    cards = []
    for _ in range(total_cards):
        bin_choice = random.choice(BIN_LIST)
        card_number = generate_card(bin_choice)
        month = str(random.randint(1, 12)).zfill(2)
        year = str(random.randint(31, 36))   # 2027-2034
        cvv = str(random.randint(0, 999)).zfill(3)
        cards.append(f"{card_number}|{month}/{year}|{cvv}")
    return cards

if __name__ == "__main__":
    from portable_paths import module_file
    output_path = module_file("Singapore_card.txt")
    
    # Tạo thư mục nếu chưa tồn tại
    os.makedirs(os.path.dirname(output_path), exist_ok=True)
    
    card_data = generate_batch(50)   # Sinh 50 thẻ
    with open(output_path, "w", encoding="utf-8") as f:
        f.write("\n".join(card_data))
    
    print(f"Đã tạo {len(card_data)} thẻ từ {len(BIN_LIST)} BIN")
    print(f"Lưu tại: {output_path}")
