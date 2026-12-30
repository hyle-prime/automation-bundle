# V16 — postal 3xxx0, tên hai từ, địa chỉ tách trường

Bộ sinh mới chỉ chọn dòng catalog có Postal Code gồm đúng 5 chữ số ASCII,
bắt đầu bằng 3 và kết thúc bằng 0. Quy tắc chính xác: `3[0-9]{3}0` với fullmatch.
Ví dụ hợp mẫu: 30000, 30110, 37000, 39350. Không khẳng định mọi chuỗi khớp mẫu
đều có trong catalog; chỉ các dòng nguồn thực có được chọn. Không đổi một
postal khác thành 3xxx0 và không sửa byte catalog/manifest.

Catalog đã pin hiện có 1.433 xã/phường, 165 huyện/quận, 10 tỉnh thuộc phạm vi này.
coverage_first mặc định phủ đủ 1.433 địa danh rồi mới lặp. Tỉnh, City=huyện/quận,
xã/phường và postal luôn từ cùng một dòng catalog. Kho làng/Moo vẫn giữ nguồn
đầy đủ để xác minh quan hệ; chỉ lịch chọn địa danh mới được thu hẹp.

Giữ V15: chỉ tên 2 từ (một tên riêng + một họ đơn nguồn), không danh xưng/tên
đệm. Giữ cách tách V14: Address 1=nhà/Moo/làng/ngõ/đường;
Address 2=dự án/tòa/tầng/phòng khi có rồi xã/phường. Không lặp tỉnh/huyện/
postal/quốc gia trong hai dòng địa chỉ. Chữ số theo thai/ascii đã chọn,
nhưng Postal Code dòng 7 luôn ASCII và giữ dạng chuỗi.

```powershell
python -X utf8 gen_thai.py --count 10000 --seed 42 --check-only
python -X utf8 gen_thai.py --count 10000 --seed 42 --output work/thai_qa/UZBEKISTAN.txt --provenance-output work/thai_qa/address_pattern_log.txt
```

Không cần thêm flag postal; V16 cố định quy tắc 3xxx0. Count 10000, ngưỡng họ 1,
detailed, coverage_first, numeric-style thai là mặc định. Hai file vẫn
UZBEKISTAN.txt/address_pattern_log.txt; mỗi bản đúng 7 dòng UTF-8. Nếu location
đầu vào không có dòng phù hợp, báo lỗi trước ghi thay vì chọn sai phạm vi.
API cho phép tập con thuộc phạm vi; khi save/validate tập con cần context
location_codes tương ứng như các phiên bản trước.

V16 có generator version/fingerprint riêng, config chứa postal_code_pattern.
Reader public vẫn nhận V15/V14/V13/V12/V11 và legacy theo module đóng băng;
queue cũ không phải khớp 3xxx0. Hồ sơ review V16 dùng đúng bản đã render và
vẫn pending; chưa có quyết định bản ngữ thực tế. Không xác minh nơi cư trú
hoặc phát bưu phẩm cho nhà/đường/tòa giả lập.

```powershell
python -X utf8 -m unittest discover -s tests -p "test_thai_v16_postal_pattern.py" -v
```
