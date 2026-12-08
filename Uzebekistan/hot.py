from collections import Counter

def analyze_hot_digits(file_path):
    hot_digits = []
    with open(file_path, 'r', encoding='utf-8') as f:
        for line in f:
            card = line.strip().replace(" ", "")
            if len(card) >= 9:
                # lấy số thứ 9 (index 8)
                digit = card[8]
                hot_digits.append(digit)
                
    counts = Counter(hot_digits)
    
    print("--- PHÂN TÍCH MICRO-CLUSTERING ---")
    print("Các số thứ 9 có tỷ lệ SUCCESS cao nhất:")
    for digit, count in counts.most_common(10):
        print(f"Hot Digit: {digit} | Tần suất pass: {count} lần")
        
    print("\n--- CẤU HÌNH GENERATOR TỐI ƯU ---")
    top_digits = [digit for digit, count in counts.most_common(3)]
    print(f"Nạp các digit sau vào OpenBullet (kèm BIN gốc): {top_digits}")

from portable_paths import module_file
analyze_hot_digits(module_file("success_card.txt"))
