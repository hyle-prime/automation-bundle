# Bộ sinh Thái V11: ba cấu trúc tên và ưu tiên đa dạng

Mặc định giữ 10.000 bản, 50% tên ba từ, 50% tên hai từ.

| Cấu trúc | Metadata | Số bản mặc định |
|---|---|---:|
| Tên riêng + họ đơn | two_word | 5.000 |
| Danh xưng + tên riêng + họ đơn | title_given_family | 2.250 |
| Tên riêng + tên đệm + họ đơn | given_middle_family | 2.250 |
| Tên riêng + nguyên họ hai cụm | given_compound_family | 500 |

Danh xưng chỉ gồm นาย và นางสาว, chọn từ phân loại male/female của nguồn,
không chứng nhận giới tính/marital status của ai. Cả hai trường hợp đều ghi
trường title riêng và không coi danh xưng là tên đệm. Dòng họ tên có danh
xưng được xuất theo lựa chọn hiện tại của người dùng; không đổi số dòng.
Tên đệm là token tên nguồn được gán vai trò giả lập, không phải tên đệm pháp lý
được nguồn xác nhận. Nguồn chỉ cung cấp token, không chứng nhận tổ hợp.
Họ hai cụm như ณ นคร giữ nguyên; không nối nhiều họ hoặc sửa corpus.

“Distinctive” có nghĩa kiểm được: ưu tiên thành phần dài theo số mã Unicode
NFC, xáo trộn các mục cùng độ dài theo seed, dùng hết chu kỳ trước khi lặp.
Không chế âm tiết, thêm hậu tố hay khẳng định tên hiếm trong dân số. Kho họ
đơn dùng chung giữa ba layout liên quan để giảm lặp. Hai khóa chống trùng là
name (đã render) và identity_name (bỏ danh xưng), trong phạm vi một lô.
Không dùng thay danh xưng để làm hai tên cốt lõi giống nhau thành “khác nhau”.

```powershell
python -X utf8 gen_thai.py --count 10000 --seed 42 --three-token-percent 50 --check-only
python -X utf8 gen_thai.py --count 10000 --seed 42 --three-token-percent 0 --check-only
python -X utf8 gen_thai.py --count 10000 --seed 42 --three-token-percent 100 --check-only
python -X utf8 gen_thai.py --count 10000 --seed 42 --surname-min-codepoints 14 --three-token-percent 0 --check-only
```

Bỏ --check-only sẽ ghi hai file mặc định UZBEKISTAN.txt, address_pattern_log.txt;
--output/--provenance-output cho phép dùng đường dẫn khác. Mỗi bản đúng 7 dòng:
Thailand; họ tên; tỉnh; huyện/quận; Address 1; xã/phường; postal 5 số ASCII.
Các profile/address/nguồn địa lý giữ V9. Tỷ lệ tên 3 từ nhận [0,100] hữu hạn.
n3=floor(N*p/100), compound=n3//10, title=(n3-compound)//2, middle=n3-compound-title.
Với ngưỡng14 và lô lớn, nhóm họ 2 cụm rỗng nên chọn phần trăm0 hoặc giảm ngưỡng.
Nếu không đủ tổ hợp duy nhất thì báo lỗi, không xuất trùng cho đủ count.
Cùng seed/config/nguồn/phiên bản cho cùng bytes, vì vậy chạy lại cùng seed
cố ý tái tạo tên cũ. Không có ledger chống trùng giữa các lần chạy khác seed.

```powershell
python -X utf8 -m unittest discover -s tests -p "test_thai_v11_names.py" -v
```

V10/V9/V8/legacy được đọc theo module đóng băng, semantic=True.
Native review V11 có tên đầy đủ, title riêng, vai trò middle/name_layout và
đúng chuỗi7dòng; hồ sơ xuất mới đều pending. Xem NATIVE_LANGUAGE_REVIEW.md.
THAI_V10_README.md và THAI_V9_README.md là ghi chú lịch sử.
