# Bộ sinh Thái V12 — chỉ địa chỉ postal 71160

Entrypoint `gen_thai.py` chỉ chọn địa danh có postal_code `71160` trong
catalog đã pin; không sửa mã bưu chính của địa chỉ thuộc nơi khác.

| Tỉnh | Huyện/quận | Xã/phường | Mã xã | Postal |
|---|---|---|---|---|
| กาญจนบุรี | บ่อพลอย | บ่อพลอย | 710301 | 71160 |
| กาญจนบุรี | บ่อพลอย | หนองกุ่ม | 710302 | 71160 |
| กาญจนบุรี | บ่อพลอย | หลุมรัง | 710305 | 71160 |
| กาญจนบุรี | บ่อพลอย | ช่องด่าน | 710308 | 71160 |

Province, City, Address 2 và Postal Code lấy nguyên từ cùng dòng catalog.
Các số nhà/đường/tòa vẫn là mô phỏng. Không khẳng định địa chỉ có người ở.
Mặc định coverage_first dùng đủ 4 xã trước khi lặp. Lô 10.000 bản phân bố
2.500 bản mỗi xã. Lựa chọn mueang_quota cũ có thể báo lỗi do phạm vi cố định
không có đủ nhóm Mueang/non-Mueang; không nới ra ngoài 71160 để đáp ứng quota.

```powershell
python -X utf8 gen_thai.py --count 10000 --seed 42 --check-only
python -X utf8 gen_thai.py --count 10000 --seed 42 --output work/thai_qa/UZBEKISTAN.txt --provenance-output work/thai_qa/address_pattern_log.txt
```

Tên file mặc định vẫn `UZBEKISTAN.txt`, `address_pattern_log.txt`; mỗi bản
đúng 7 dòng UTF-8: Thailand, họ tên, tỉnh, huyện/quận, Address 1, xã/phường,
postal 5 chữ số ASCII. Giữ tên V11: 50% tên 3 từ với 3 cấu trúc, 50% tên 2 từ; không
trùng họ tên hoặc tên cốt lõi bỏ danh xưng trong một lô. Chưa có duyệt bản ngữ.
Các profile natural/compact/detailed và kiểu số thai/ascii vẫn dùng được.

V12 có fingerprint mới bao gồm target_postal_code và scope địa danh. Các
module V11/V10/V9/V8/legacy giữ byte, public validator chọn đúng reader theo
provenance, hỗ trợ suffix liên tiếp đến cuối lô. Queue cũ có postal khác vẫn
đọc theo phiên bản cũ; chỉ dữ liệu mới bị giới hạn 71160. Catalog gốc không sửa.
Nếu location/catalog đầu vào không còn địa danh 71160, báo lỗi trước ghi,
không fallback tỉnh khác và không viết queue mới với provenance cũ.

```powershell
python -X utf8 -m unittest discover -s tests -p "test_thai_v12_postal.py" -v
```

THAI_V11_README.md và các tài liệu phiên bản trước là ghi chú lịch sử về
bộ sinh toàn quốc. Dùng V12 để tạo lô mới chỉ 71160.
