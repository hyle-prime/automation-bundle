# Bộ sinh Thái V10: 50% tên ba từ

Mặc định 10.000 bản gồm 5.000 tên hai từ và 5.000 tên ba từ.
Tên ba từ lấy **một tên riêng + nguyên họ nguồn hai cụm**, ví dụ họ
`ณ เชียงใหม่`, `ณ นคร`. Không dùng thêm tên riêng làm tên đệm.
Có 9 họ nguồn hai cụm; lịch dùng hết kho trước khi lặp. Họ này lặp nhiều
hơn kho 9.805 họ một từ. Giữ tên riêng khác nhau khi count <= 11.832.
Giữ chống trùng họ tên và curation 5 tên đã cách ly.

```powershell
python -X utf8 gen_thai.py --seed 42
python -X utf8 gen_thai.py --seed 42 --three-token-percent 50 --check-only
python -X utf8 gen_thai.py --seed 42 --three-token-percent 0 --check-only
python -X utf8 gen_thai.py --seed 42 --three-token-percent 100 --check-only
python -X utf8 gen_thai.py --seed 42 --surname-min-codepoints 14 --three-token-percent 0 --check-only
```

Tỷ lệ nhận số hữu hạn từ 0 đến 100, kể cả số thập phân. Số tên ba từ là
floor(count*percent/100); số lẻ còn lại là tên hai từ. Mặc định ngưỡng họ 1.
Họ nhiều cụm có 5–11 mã Unicode NFC tính cả khoảng trắng; ngưỡng 14 không
có họ hai cụm hợp lệ nên phải chọn tỷ lệ 0 hoặc giảm ngưỡng.

Tên file mặc định vẫn UZBEKISTAN.txt và address_pattern_log.txt.
Mỗi bản vẫn 7 dòng: Thailand; họ tên; tỉnh; huyện/quận; Address 1;
xã/phường; postal 5 số ASCII. Có --output và --provenance-output.
Không dùng lệnh ghi mặc định khi queue đang được consumer sử dụng.
Natural/compact/detailed và catalog địa chỉ giữ cách hoạt động V9.

V10 có fingerprint riêng. Đọc V9/V8/legacy bằng semantic=True chọn đúng
module lịch sử, không đổi renderer/kho/hồ sơ duyệt cũ. Các quyết định mới
vẫn pending; dùng thai_language_review_v10.py để xuất/đọc hồ sơ đúng chuỗi.

Kiểm hồi quy:

```powershell
python -X utf8 -m unittest discover -s tests -p "test_thai_v10_names.py" -v
```

Xem NOTICE.txt để biết nguồn/giấy phép. THAI_V9_README.md và báo cáo V9 cũ
mô tả phiên bản trước khi thêm yêu cầu 50% tên ba từ.
