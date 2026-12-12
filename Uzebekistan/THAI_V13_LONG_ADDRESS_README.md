# Cấu hình hiện tại V13: địa chỉ dài, toàn quốc và nhất quán

Mặc định `--address-profile detailed`, 10.000 bản, coverage_first, numeric-style
thai, ngưỡng họ 1, 50% tên 3 từ. Không giới hạn một postal. Hai file mặc định
vẫn UZBEKISTAN.txt và address_pattern_log.txt, mỗi bản đúng 7 dòng UTF-8.

Address 1 mở bằng บ้านเลขที่, dùng nhãn dự án/tòa đầy đủ, số tòa nếu có,
ชั้นที่ N จากทั้งหมด T ชั้น và ห้องเลขที่ khi là căn hộ. Giữ nguyên số nhà
kể cả nhánh /, số phòng kể cả -, Moo/làng đã xử lý, soi và tên/số đường.
Không tạo thêm thành phần chỉ để tăng độ dài. Nhà ít thành phần vẫn ngắn hơn
căn hộ có nhiều chi tiết. Không nối nguyên Address 2 vào Address 1.

Address 2 ghi các thành phần từ đúng một dòng catalog:

- Bangkok: แขวง + xã/phường, เขต + quận, กรุงเทพมหานคร, รหัสไปรษณีย์ + postal, ประเทศไทย.
- Tỉnh khác: ตำบล + xã, อำเภอ + huyện, จังหวัด + tỉnh, รหัสไปรษณีย์ + postal, ประเทศไทย.

Việc lặp huyện/tỉnh/postal trong Address 2 là chủ ý của yêu cầu làm dài này;
không thay dữ liệu ở các dòng 3/4/7. Chữ số của hai dòng địa chỉ theo lựa chọn
thai/ascii, kể cả bản sao postal trong Address 2. Postal ở dòng 7 luôn ASCII.
Country dòng 1 luôn Thailand. City dòng 4 vẫn là huyện/quận amphoe/khet.

```powershell
python -X utf8 gen_thai.py --count 10000 --seed 42 --check-only
python -X utf8 gen_thai.py --count 10000 --seed 42 --output work/thai_qa/UZBEKISTAN.txt --provenance-output work/thai_qa/address_pattern_log.txt
python -X utf8 gen_thai.py --count 1000 --seed 42 --address-profile detailed --numeric-style ascii --check-only
python -X utf8 gen_thai.py --count 1000 --seed 42 --address-profile natural --check-only
python -X utf8 gen_thai.py --count 1000 --seed 42 --address-profile compact --check-only
```

natural/compact giữ cách hiển thị V11 cũ (Address 2 chỉ xã/phường). Đổi profile
không đổi số nhà/tòa/phòng, tên đường, địa danh, tên người hay semantic key.
Presentation mới thai-address-presentation-v13-long-v1 được ràng buộc vào
config, fingerprint nguồn và provenance. Mô hình thành phần V9 giữ nguyên;
chỉ cách trình bày được tách riêng trong thai_address_profiles_v13.py.

Public reader hỗ trợ V13 và queue V12/V11/V10/V9/V8/legacy theo module đóng
băng. Dữ liệu/manifest/curation cũ giữ byte. Hồ sơ ngôn ngữ V13 chứa đúng hai
dòng dài; hồ sơ cũ không tự áp dụng. Chưa có quyết định duyệt bản ngữ thực tế.

```powershell
python -X utf8 -m unittest discover -s tests -p "test_thai_v13_long_address.py" -v
```

Tài liệu V11/V12 và các đoạn cũ trong NOTICE là lịch sử. Số nhà/đường/tòa vẫn
là giả lập; địa danh và postal nhất quán catalog, không chứng minh nơi cư trú.
