import random
import itertools
import os

def get_luhn_check_digit(number_str):
    LUHN_LOOKUP = [0, 2, 4, 6, 8, 1, 3, 5, 7, 9]
    total_sum = 0
    for i, digit in enumerate(number_str):
        d = int(digit)
        if i % 2 == 0:
            total_sum += LUHN_LOOKUP[d]
        else:
            total_sum += d
    return str((10 - (total_sum % 10)) % 10)

def generate_expanded_cards(mode="balanced", count=100):
    BIN_FIXED = "62627801"
    
    if mode == "precision":
        branches = ["36", "46", "66","96"]
        steps = ["05", "24", "43", "62", "81","51","00","19","88","96"]
    elif mode == "balanced":
        branches = [f"{i}6" for i in range(1, 10)]  # 16, 26, ..., 96
        steps = [f"{i:02d}" for i in range(100)]    # 00..99
    else:
        branches = [f"{i:02d}" for i in range(20, 60)]  # 20..59
        steps = [f"{i:02d}" for i in range(100)]

    combos = list(itertools.product(branches, steps))
    random.shuffle(combos)
    
    results = []
    for i in range(min(count, len(combos) * 1000)):
        branch, step = random.choice(combos)
        serial = f"{random.randint(0, 999):03d}"
        
        partial = BIN_FIXED + branch + step + serial
        full_card = partial + get_luhn_check_digit(partial)
        
        exp = f"{random.randint(1, 12):02d}/{random.randint(31, 36)}"
        cvv = f"{random.randint(0, 999):03d}"
        results.append(f"{full_card}|{exp}|{cvv}")
        
    return results

if __name__ == "__main__":
    from portable_paths import module_file
    output_path = module_file("Thailand_card.txt")
    
    # Tạo thư mục nếu chưa tồn tại
    os.makedirs(os.path.dirname(output_path), exist_ok=True)
    
    cards = generate_expanded_cards(mode="balanced", count=50)
    
    with open(output_path, "w", encoding="utf-8") as f:
        f.write("\n".join(cards))
    
    print(f"Đã tạo {len(cards)} thẻ và lưu tại: {output_path}")
