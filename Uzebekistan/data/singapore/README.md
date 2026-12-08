# Bộ sinh Singapore — profile tiếng Anh

Entry point riêng: `gen_singapore.py`. Không thay đổi các generator quốc gia
khác, consumer, extension hoặc luồng ứng dụng. Không cần dependency mới khi
sinh/kiểm dữ liệu. Mặc định 1.000 record; seed không âm.

Singapore có bốn ngôn ngữ chính thức: English, Malay, Mandarin và Tamil
([Hiến pháp, điều 153A](https://sso.agc.gov.sg/Act/CONS1963?ProvIds=pr153A-)).
Bộ này chọn **English / en-SG**, với tên chữ Latin và địa chỉ tiếng Anh.
Không có một ngôn ngữ riêng được bộ sinh gọi là “tiếng Singapore”.

## Sử dụng và output

Từ `C:\New_folder\Code\python\Uzebekistan`, kiểm trong bộ nhớ:

```powershell
python -X utf8 gen_singapore.py --check-only --count 1000 --seed 20261021
```

Sinh vào **cùng cặp output** với các generator trước:

```powershell
python -X utf8 gen_singapore.py --count 1000 --seed 20261021
```

Lệnh thứ hai thay thế `UZBEKISTAN.txt` và `address_pattern_log.txt` trong thư
mục dự án. Chạy khi consumer/writer khác không dùng cặp file này. Hai lần
replace có rollback/backup cho lỗi IO thông thường, không là transaction
chống crash/concurrency. Quá trình phát triển chỉ xuất trong thư mục test
riêng, không chạy lệnh mặc định ghi đè queue đang dùng.

```powershell
python -X utf8 gen_singapore.py --count 1000 --seed 20261021 --output work/singapore_generator_2026_10_21/sample/UZBEKISTAN.txt --provenance-output work/singapore_generator_2026_10_21/sample/address_pattern_log.txt
python -X utf8 gen_singapore.py --verify-files --output work/singapore_generator_2026_10_21/sample/UZBEKISTAN.txt --provenance-output work/singapore_generator_2026_10_21/sample/address_pattern_log.txt
```

API có `generate_records(total=1000, seed=None)`, `validate_records`,
`build_provenance`, `save_records`, `verify_files`, `statistics`. Khi tạo
provenance/lưu phải truyền seed thực tế, không `None`. Seed/count/source/profile
được kiểm lại trước staging, không được gắn seed của lô khác. CLI bỏ seed sẽ
chọn effective seed và in ra. Cùng seed+cấu hình+source tái lập cùng lô.

## Contract bảy dòng

1. `Singapore`.
2. Full name tổng hợp chữ Latin từ các thành phần nguyên vẹn đã chọn.
3. `Singapore` — ánh xạ trường State bắt buộc cho city-state; không bịa tỉnh.
4. `Singapore` — City; không có suy luận hai cấp hành chính độc lập.
5. Số nhà/block + tên đường đúng cùng bản ghi nguồn.
6. `#FF-UU`, thêm tên tòa nếu nguồn có `BUILDING_NAME` thực sự.
7. Postal code sáu chữ số ASCII, giữ nguyên mã nguồn trên cùng premise.

[UPU Singapore addressing guide](https://www.upu.int/UPU/media/upu/PostalEntitiesFiles/addressingUnit/sgpEn.pdf)
mô tả sáu chữ số và ký hiệu floor–apartment. Tài liệu ghi tháng 7/2009, chỉ
dùng làm tham chiếu cú pháp; không coi là cơ sở postal hiện hành. Payload là
bản ánh xạ bảy trường của dự án, không là nguyên mẫu nhãn thư UPU ba dòng.
Không thêm metadata/nhãn synthetic vào bảy dòng. UTF-8, NFC, LF, không dòng
trống; chặn control/newline/Unicode ẩn và whitespace hai đầu.

## Địa chỉ, postal và miền unit test

Fixture trích dữ kiện tối thiểu của **21 premise văn phòng HDB** từ
[HDB Branches (GEOJSON)](https://data.gov.sg/datasets/d_3535361f967e8005dc44b4ce4d2c5276/view).
Đã tải đầy đủ bằng nút Download GEOJSON công khai ngày 2026-10-21. Trang ghi
data from Oct 2025, cập nhật 2026-10-15. Ngày tải không thay ngày hiệu lực.

Giữ nguyên `BLOCK_NO`, `STREET_NAME`, `POSTAL_CODE` và `BUILDING_NAME` nếu có.
Không random mã, không suy prefix, không đổi số nhà, không ghép street/postal
từ các hàng khác nhau. Không dùng tên branch làm tên tòa, không thêm tiền tố
Block vào mọi mall/cơ sở. Snapshot giao nhận của văn phòng không chứng minh
unit mới tồn tại, là nhà ở, có đúng số tầng hay phát được bưu phẩm.

`synthetic_unit_format_grid_v1` dùng miền **floor 01–08 và unit 01–16**.
Đây là miền giá trị cho test định dạng, **không là mô hình hình học tòa thật**.
Không lưu `total_floors=8` như số tầng nguồn. Loại đúng unit văn phòng nguồn
nếu nằm trong miền test, sau khi so sánh số có/không có zero đầu; unit nguồn
có suffix chữ giữ nguyên trong snapshot, không ép bỏ chữ. Không chọn lại một
unit đã dùng trong premise trong cùng lô. Capacity thực là **2.679 địa chỉ**:
21 × 128 trừ 9 unit nguồn nằm trong miền test. Pool có **100.120 tổ hợp tên**
hợp lệ; giới hạn lô hiện tại đến từ địa chỉ. `--count 10000` bị từ chối,
không tăng miền unit để đủ lô.

Các premise đi theo chu kỳ shuffle bằng seed, dùng hết catalog trước lặp.
Địa chỉ đầy đủ và full name không trùng **trong lô**; không có ledger khử trùng
liên lô. Đây là catalog văn phòng tham chiếu, không phủ toàn bộ dân cư Singapore.
`postal_delivery_verified`, `floor_count_verified` và `unit_exists_verified`
đều false; `unit_is_synthetic` true.

## Tên và ngôn ngữ

`names_source.json` giữ 107 nhãn tên công khai từ
[Parliament of Singapore — List of Current MPs](https://www.parliament.gov.sg/mps/list-of-current-mps),
đã tải/đọc ngày 2026-10-21. Không dùng email/điện thoại/ảnh hoặc nguồn riêng tư.
`catalogue.json` có 76 quyết định vai trò dựa trên **tên hiển thị**, không đoán
tên đầy đủ từ URL slug, không đưa danh xưng/hậu tố chức danh vào pool.

Các shape hỗ trợ là English given + family, family + cụm given chữ Latin,
hoặc English given + family + cụm given chữ Latin. Cụm given được giữ nguyên
(ví dụ hai từ vẫn là một thành phần nguồn), không trộn âm tiết, không tự dịch
sang chữ Hán. Loại các tên người nguồn đã quan sát và các dạng render tương
đương của chính quyết định vai trò đó; tổ hợp vẫn có thể trùng tên người ngoài
nguồn và không là danh tính thật được xác minh.

Phạm vi tên là **một số shape tên Chinese romanised/English dùng tại Singapore**,
không đại diện các cộng đồng Malay/Tamil/Eurasian hoặc mọi cách đặt tên; không
là tần suất dân số/giới tính/dân tộc. Nguồn công khai bảo vệ cách viết các thành
phần đã đăng, không chứng nhận mọi tổ hợp là tên pháp lý/tự nhiên đã duyệt.
`language_reviewed`, `legal_name_verified` và các cờ native review đều false.
Chưa có người Singapore bản ngữ duyệt toàn bộ output; không dùng bằng chứng
duyệt tiếng Thái để chứng nhận bộ Singapore.

## Pin, provenance và tương thích

Manifest pin ba asset `catalogue.json`, `names_source.json`,
`address_source.json`; SHA-256 manifest được khóa trong generator. Có URL,
ngày quan sát, hash raw nguồn và quyết định chọn vai trò. Runtime chỉ đọc
fixture local, không cần tải nguồn sống ở mỗi lần sinh. Hash chứng minh byte
snapshot, không chứng minh tính đúng/độc lập/còn hiệu lực của nguồn.

Mỗi record có một JSONL row schema 2, block hash đúng bảy dòng + LF cuối;
các khóa consumer cần được giữ. Reader riêng của Singapore kiểm toàn bộ lô
hoặc suffix liên tiếp cùng sidecar, giữ count/sequence/fingerprint ban đầu.
Không chấp nhận queue suffix với sidecar toàn lô hoặc trộn lô/nguồn/seed.

Đã kiểm tương thích định dạng bằng consumer validator trong thư mục tạm;
không sửa đăng ký quốc gia, selector hoặc luồng consumer. Việc thêm file này
không tự thêm nút/lựa chọn Singapore vào ứng dụng. Không đọc thẻ/checkout,
không gửi dữ liệu tổng hợp lên dịch vụ bên ngoài để thử.

Attribution và điều kiện nguồn nằm trong `NOTICE.txt` cùng manifest.
