# V14 — hai dòng địa chỉ không lặp các trường riêng của biểu mẫu

Mặc định detailed, toàn quốc, coverage_first, numeric-style thai. Tên và số
lượng mặc định 10.000 vẫn giữ cấu hình hiện tại: 50% tên 3 từ theo 3 cấu trúc.
Tên file vẫn UZBEKISTAN.txt, address_pattern_log.txt; mỗi bản đúng 7 dòng.

| Trường | Nội dung |
|---|---|
| Country | Thailand |
| Full Name | Theo các layout tên hiện tại |
| Province | Tỉnh từ catalog |
| City | Huyện/quận từ cùng dòng catalog |
| Address 1 | Số nhà, Moo/làng đã xử lý, ngõ, đường |
| Address 2 | Dự án/tòa/số tòa/tầng/phòng khi có, rồi xã/phường |
| Postal Code | 5 chữ số ASCII từ cùng dòng catalog |

Address 1 không chứa tòa/phòng/dự án đã chuyển sang Address 2. Address 2
không chép lại số nhà/Moo/ngõ/đường. Không nối tỉnh/huyện/postal/quốc gia vào
hai dòng địa chỉ. Các tên đường/làng có thể trùng một phần tên địa phương
ngẫu nhiên; kiểm theo ranh giới trường, không loại bằng substring mù quáng.

Độ dài theo thành phần có thật trong metadata. Nhà đơn giản có thể chỉ có
xã/phường ở Address 2; không bịa tòa/phòng hoặc thêm nhãn cho dài. Giữ số
nhà có nhánh /, phòng có -, số tòa/tầng/phòng đúng metadata. Không ghi tổng
số tầng để làm dài. Không có Moo khi nguồn thiếu quan hệ. Các thành phần
số nhà/đường/tòa vẫn là mô phỏng, chưa chứng minh người cư trú/phát bưu phẩm.

Bangkok dùng แขวง, nơi khác dùng ตำบล cho xã/phường. Địa danh và postal luôn
cùng catalog. Chống trùng bằng cả semantic key lẫn tuple địa danh + Address 1
+ Address 2; căn hộ khác phòng có cùng Address 1 vẫn là địa chỉ khác nhau.

natural/compact/detailed đều tách trường như trên. detailed dùng บ้านเลขที่;
natural dùng số trực tiếp hoặc เลขที่ ổn định; compact dùng số trực tiếp,
หมู่ gọn và lược nhãn làng. Dự án/tòa/phòng luôn giữ trong Address 2.
Đổi profile/kiểu số không đổi căn hộ/nhà hoặc tên người/địa danh.

```powershell
python -X utf8 gen_thai.py --count 10000 --seed 42 --check-only
python -X utf8 gen_thai.py --count 10000 --seed 42 --output work/thai_qa/UZBEKISTAN.txt --provenance-output work/thai_qa/address_pattern_log.txt
```

API `format_address2(location, metadata=address_metadata, ...)` lấy chi tiết
tòa/phòng từ metadata. Nếu không truyền metadata, hàm chỉ có thể trả xã/phường.
SyntheticRecord.to_lines và đường chạy CLI luôn truyền metadata. Bộ kiểm đọc
lại đủ 7 dòng và so chính xác cả hai trường với metadata/provenance.

V14 có presentation/fingerprint/review riêng. Reader tiếp tục đọc V13/V12/V11
và legacy bằng module lịch sử giữ byte. Không tự áp cách render V14 lên queue
cũ. Hồ sơ duyệt V14 dùng đúng hai dòng đã tách; chưa có duyệt bản ngữ thực tế.

```powershell
python -X utf8 -m unittest discover -s tests -p "test_thai_v14_split_address.py" -v
```
