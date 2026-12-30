# Bộ sinh tên và địa chỉ Thái V9

Chỉ cần thư viện chuẩn; phiên bản Python đã kiểm được ghi trong báo cáo QA.
Giữ nguyên thư mục `data/`.
Entrypoint công khai là `gen_thai.py`.

```powershell
python -X utf8 gen_thai.py --seed 42
python -X utf8 gen_thai.py --count 10000 --seed 42 --check-only
python -X utf8 gen_thai.py --count 10000 --seed 43 --check-only
python -X utf8 gen_thai.py --count 10000 --seed 42 --surname-min-codepoints 14 --check-only
python -X utf8 gen_thai.py --count 1000 --seed 42 --address-profile compact --numeric-style ascii --check-only
python -X utf8 gen_thai.py --count 1000 --seed 42 --address-profile detailed --numeric-style thai --check-only
```

Lệnh đầu ghi `UZBEKISTAN.txt` và `address_pattern_log.txt` tại thư mục project.
Mặc định 10.000 bản, natural, coverage_first, chữ số địa chỉ Thái, ngưỡng họ 1,
two-token với `--three-token-percent 0`. Dùng 14 để thử họ dài. `--output` và
`--provenance-output` cho phép chọn file khác. Không ghi đè queue đang dùng khi thử.

Mỗi bản đúng 7 dòng UTF-8: `Thailand`, họ tên, tỉnh, City = huyện/quận,
Address 1, Address 2 = xã/phường, postal code 5 chữ số ASCII. Họ tên gồm một
tên riêng + một khoảng trắng ASCII + một họ nguồn nguyên vẹn.

`thai_generator_v9.py` dùng curation V2 và mô hình `thai-address-components-v9.0`.
Các module `thai_legacy.py`, `thai_generator_v8.py`, `thai_address_profiles.py`
và `thai_data_quality.py` giữ nguyên byte để đọc queue lịch sử. Không sửa chúng
để thay đổi chính sách mới. Validator công khai chọn phiên bản từ provenance,
kiểm cả payload, nguồn, config và chuỗi render. `semantic=True` là mặc định.

CSV audit chỉ được dùng để tạo các quyết định phiên bản đã pin. Chạy V9 không
cần CSV. Không sửa corpus gốc, manifest cũ hoặc hash lịch sử để cho kiểm thử qua.
72 tên riêng vẫn cần đối chiếu từng mục; không tự duyệt tên dựa vào việc có/không
có chuỗi นาย. Các tên đường là minh họa; chưa có quyết định bản ngữ thực tế.

Các số liệu `name_inventory` và `village_inventory` mô tả kho nguồn; các trường
`used_*` và `village_batch` mô tả lô thực tế. `visible_flags_by_reason` được đo
trên nhãn thật sự xuất hiện trong Address 1 cuối cùng. `label_review_flags`
giữ phép đếm đầu vào chính sách hiển thị (ưu tiên canonical override nếu có),
khác với `village_inventory.source_flagged_by_reason` đếm nhãn nguồn nguyên văn.

Chạy hồi quy và nghiệm thu (thư mục QA phải chưa tồn tại):

```powershell
python -X utf8 -m unittest discover -s tests -p "*thai*.py" -v
python -X utf8 verify_thai_revision.py --qa-dir work/thai_qa
```

Để kiểm cả lô gốc đã lưu, thêm `--baseline-dir qa/original` vào lệnh nghiệm thu.
Bộ nghiệm thu chạy CLI, so hash hai lần sinh seed 42, đọc lại 70.000 dòng và
10.000 JSON, kiểm suffix, giả lập lỗi ghi, hồ sơ pending và xuất mẫu đọc bằng mắt.
`qa/original` trong gói bàn giao là lô V8.4 thật được lưu trước sửa, không phải
fixture được dựng lại. Fixture V8.3 bổ sung trong test được ghi rõ là tái dựng
bằng reader lịch sử đã có; fixture v5/v6/v7 có sẵn giữ nguyên nguồn.

Xem giấy phép và nguồn trong `data/thai_names/NOTICE.txt`; quy tắc profile trong
`LONG_ADDRESS_PROFILE.md`; cơ chế duyệt thật trong `NATIVE_LANGUAGE_REVIEW.md`.
