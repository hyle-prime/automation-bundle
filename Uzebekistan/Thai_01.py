import random
import itertools
from pathlib import Path


OUTPUT_PATH = Path(r"C:\New_folder\Code\python\chkrr\chrome-extension-project\results.txt")

def get_luhn_check_digit(number_str):
    LUHN_LOOKUP = [0, 2, 4, 6, 8, 1, 3, 5, 7, 9]
    total_sum = 0
    for i, digit in enumerate(number_str):
        d = int(digit)
        if i % 2 == 0:
            total_sum += LUHN_LOOKUP[d]
        else:
            total_sum += d   # <-- sửa chỗ này
    return str((10 - (total_sum % 10)) % 10)

def generate_expanded_cards(mode="balanced", count=100):
    BIN_FIXED = "62627801"
    
    if mode == "precision":
        # Chế độ bắn tỉa (10,000 thẻ - Tỉ lệ Success cao nhất)
        branches = ["36", "46"]
        steps = ["05", "24", "43", "62", "81"]
    elif mode == "balanced":
        # Chế độ cân bằng (200,000 thẻ - Quét hệ sinh thái đuôi 6)
        branches = [f"{i}6" for i in range(1, 10)] # 16, 26, ..., 96
        steps = [f"{i:02d}" for i in range(100)]    # 00, 01, ..., 99
    else:
        # Chế độ vét cạn (2,000,000 thẻ - Mở rộng toàn bộ Sub-BIN)
        branches = [f"{i:02d}" for i in range(20, 60)] # Các đầu từ 20 đến 59
        steps = [f"{i:02d}" for i in range(100)]

    # Tạo tổ hợp và xáo trộn để tránh trùng lặp
    combos = list(itertools.product(branches, steps))
    random.shuffle(combos)
    
    results = []
    for i in range(min(count, len(combos) * 1000)):
        # Chọn combo và thêm serial ngẫu nhiên
        branch, step = random.choice(combos)
        serial = f"{random.randint(0, 999):03d}"
        
        partial = BIN_FIXED + branch + step + serial
        full_card = partial + get_luhn_check_digit(partial)
        
        # Giả lập Exp và CVV
        exp = f"{random.randint(1, 12):02d}/{random.randint(27, 34)}"
        cvv = f"{random.randint(0, 999):03d}"
        results.append(f"{full_card}|{exp}|{cvv}")
        
    return results

# Chạy thử với chế độ "balanced" để có dải rộng hơn nhưng vẫn chất lượng
if __name__ == "__main__":
    cards = generate_expanded_cards(mode="balanced", count=500)
    OUTPUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    OUTPUT_PATH.write_text("\n".join(cards) + "\n", encoding="utf-8")
    print(f"Đã ghi {len(cards)} kết quả vào: {OUTPUT_PATH}")
