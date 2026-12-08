# Bộ sinh dữ liệu test Uzbekistan — Uzbek Latin

Entry point mới là `gen_uzbekistan.py`, độc lập với file cũ viết sai tên
`gen_uzerbekistan.py`. Bộ mới dùng tiếng Uzbek ở các trường tên và địa chỉ;
không dùng mẫu tiếng Anh `House`, `Street`, `Apartment` hay tự tạo mã bưu chính.
`Uzbekistan` ở dòng quốc gia là nhãn tương thích consumer.

## Dùng và output

Từ `C:\New_folder\Code\python\Uzebekistan`, kiểm trong bộ nhớ:

```powershell
python -X utf8 gen_uzbekistan.py --check-only --count 10000 --seed 20261002
```

Sinh/lưu vào output dùng chung của các generator hiện có:

```powershell
python -X utf8 gen_uzbekistan.py --count 10000 --seed 20261002
```

Lệnh thứ hai thay thế cặp `UZBEKISTAN.txt` và `address_pattern_log.txt`. Chỉ
chạy khi writer/consumer đang ngừng dùng cặp file đó; đây không phải giao dịch
atomic chống crash hoặc chạy đồng thời. Việc thêm generator không tự đổi
entry point `UZBEKISTAN.py` của consumer hoặc sửa luồng ứng dụng.

Để lưu vào thư mục test riêng:

```powershell
python -X utf8 gen_uzbekistan.py --count 10000 --seed 20261002 --output work/uzbek_generator_2026_10_02/sample/UZBEKISTAN.txt --provenance-output work/uzbek_generator_2026_10_02/sample/address_pattern_log.txt
python -X utf8 gen_uzbekistan.py --verify-files --output work/uzbek_generator_2026_10_02/sample/UZBEKISTAN.txt --provenance-output work/uzbek_generator_2026_10_02/sample/address_pattern_log.txt
```

Nếu không chỉ định đường dẫn provenance, output mặc định dùng
`address_pattern_log.txt`; output tùy chỉnh dùng `<stem>_address_pattern_log.txt`
trong cùng thư mục. Mặc định count 10.000; seed không âm. CLI không có seed
sẽ tạo effective seed và in ra; API `generate_records(total, seed)` trả list
các tuple. Khi `save_records` hoặc `build_provenance` phải cung cấp seed
thực tế dùng để sinh, không truyền `None`. Cùng seed + source/profile tái lập
cùng lô. Capacity tên của fixture này là **12.826**; count vượt capacity bị
từ chối thay vì lặp tên hoặc ghép âm mới. Không bảo đảm khử trùng liên lô.

## Bảy dòng giữ nguyên

1. `Uzbekistan`
2. Tên riêng + họ, hai token nguyên vẹn từ cùng nhóm hình thái nguồn.
3. Tỉnh/đơn vị tương đương trong tiếng Uzbek.
4. Thành phố có nguồn; Toshkent city riêng với Toshkent region.
5. Tên phố có nguồn + số nhà tổng hợp, tùy chọn xonadon tổng hợp.
6. Ngữ cảnh huyện/locality có trong nguồn; khi thiếu dùng ngữ cảnh thành phố
   với `address2_role=city_reference`, không bịa mahalla hay huyện.
7. Postal code **6 chữ số ASCII**, lấy nguyên từ quan hệ nguồn được chọn.

UTF-8/NFC, LF, không dòng trống giữa các record; chặn control/newline/Unicode
ẩn. Metadata ở JSONL ngoài bảy dòng, schema 2 và hash từng block gồm LF cuối.
Mỗi record có một JSONL row. Đọc suffix yêu cầu cả queue và provenance cùng
được rút còn suffix liên tiếp, giữ `original_count` và sequence ban đầu.
Không chấp nhận queue bị rút nhưng sidecar vẫn giữ toàn bộ lô.

## Ngôn ngữ và các phần tổng hợp

[Luật bảng chữ cái Uzbek Latin trên LexUZ](https://www.lex.uz/uz/acts/-112286)
ghi bảng chữ cái theo sửa đổi năm 1995. Profile dự án chọn `oʻ/gʻ` bằng
U+02BB và tutuq trong từ bằng U+02BC. Đây là quy ước Unicode của generator,
không tuyên bố luật bắt buộc duy nhất hai codepoint này. Chuẩn hóa dấu nháy
chỉ trong ngữ cảnh sau chữ Latin, một lượt; không tự thêm dấu còn thiếu hoặc
sửa tên sai. Nguồn raw giữ nguyên trong snapshot tối thiểu.

Tên được lấy từ các trường first_name/last_name của
[API công khai Quốc hội, ngôn ngữ `uz`](https://parliament.gov.uz/api/v1/structure/deputy/alphabetical/)
và cột tên lãnh đạo trong bảng cơ quan giao thông. Giữ token nguyên vẹn;
không dùng patronymic để tạo họ mới. `male_form`/`female_form` chỉ là nhóm
hình thái theo họ và patronymic được ghi ở nguồn, không xác nhận giới tính,
dân tộc hoặc tỷ lệ dân số. Tên tổ hợp mới được trộn bằng seed, lấy trong
Cartesian pool hợp lệ; tỷ lệ nhóm chịu ảnh hưởng capacity, không là quota
đại diện dân số. Các cặp tên riêng–họ quan sát được ở nguồn đều bị loại khỏi
lô tổng hợp, nhưng tổ hợp vẫn có thể trùng tên người ngoài nguồn.

179 bản ghi tên nguồn, 174 dùng trong các nhóm, 5 loại/quarantine với lý do
trong catalog. Không sửa bản ghi API đảo given/family; không biến Cyrillic
`о` thành Latin `o` để hợp thức hóa họ; `Ulugbek` thiếu dấu bị để chờ duyệt,
khác token `Ulugʻbek` có nguồn. Các tên hiếm không bị loại chỉ vì thiếu từ điển.

Mẫu địa chỉ dùng cách biểu diễn Uzbek `{street}, {n}-uy` và tùy chọn
`{room}-xonadon`. Số nhà 1–2.999; tỷ lệ nhánh xonadon 35% là profile test.
Site cùng location+số nhà có geometry ổn định 2–6 tầng, 4–12 unit/tầng;
room = floor*100+unit, floor/unit phải nằm trong giới hạn. Không tái dùng
nguyên số nhà cơ quan tham chiếu. Không lấy các trọng số này làm thống kê nhà
ở thật; không thêm đường, mahalla, suffix tên hay số lớn để tạo cảm giác đa dạng.

## Nguồn địa bàn/postal và giới hạn

[Bảng của Transport Inspection](https://gov.uz/oz/uztn/sections/view/48465)
đã tải/đọc ngày 2026-10-02, trang ghi cập nhật 2026-01-09. Có 34 hàng địa chỉ
cơ quan; chỉ giữ 9 quan hệ rõ hơn thuộc 8 vùng và 8 thành phố:
Toshkent, Samarqand, Termiz, Fargʻona, Qoʻngʻirot, Qarshi, Navoiy, Urganch.
Nguồn tiếng Uzbek được giữ cùng quan hệ street–area–postal, không chọn từng
trường độc lập. Các hàng thiếu postcode, trộn chữ, postcode mâu thuẫn cho
cùng premise hoặc tọa độ/wording nghi vấn không được tự sửa để đưa vào pool.
Quyết định và lý do nằm ở `excluded_location_rows` trong catalog.

Postal chỉ có mức `source_office_reference_not_synthetic_delivery_verified`.
Nguồn chứng minh một cơ quan đã ghi phố/địa bàn/postcode đó; không chứng minh
toàn bộ số nhà tổng hợp trong phố cùng tuyến phát, mã còn hiệu lực hiện nay,
hoặc catalog bao phủ toàn Uzbekistan. Dòng postal vẫn luôn đúng 6 số và khớp
tuple catalog; không random suffix, suy prefix, fallback `999999` hay điền
postcode từ một địa bàn khác. Không có truy vấn online trong mỗi lần sinh.

## Attribution, pin và mức bằng chứng

`manifest.json` pin từng asset; SHA-256 manifest được khóa trong generator.
`catalogue.json` chứa pool được chọn; `names_source.json` và
`postal_source.json` giữ các trường dữ kiện tối thiểu, không ảnh/email/điện
thoại. URL, request language, ngày quan sát, ngày nguồn ghi cập nhật, scope,
raw-response hashes và giới hạn đều được lưu. Hash bảo vệ byte/version,
không chứng nhận đúng chính tả hoặc hiện trạng. Ngày truy xuất không thay
ngày có hiệu lực. Cần review trước khi thay pin; không tự sửa checksum.

Attribution: Oʻzbekiston Respublikasi Oliy Majlisi Qonunchilik palatasi và
Oʻzbekiston Respublikasi Transport vazirligi huzuridagi Transport nazorati
inspeksiyasi. Đây là trích xuất dữ kiện công khai cho test local; không tuyên
bố nguồn là corpus CC/open license. Xem
[điều kiện dùng lại của Transport Inspection](https://gov.uz/oz/uztn/pages/sayt-ma-lumotlaridan-foydalanish-shartlari)
và trang nguồn trước khi tái xuất bản bộ nguồn. Quyền tái phân phối rộng hơn
không được xác minh ở bước này.

`language_reviewed`, `native_name_review_completed`,
`native_address_review_completed`, `legal_name_verified` và
`postal_delivery_verified` đều false. Đã kiểm source role, chữ Latin Uzbek,
dấu nháy, quan hệ catalog, renderer/geometry và serialization; **chưa có người
Uzbek bản ngữ duyệt toàn bộ tổ hợp tên/mẫu địa chỉ**. Không áp dụng chứng nhận
ngôn ngữ Thái cho Uzbek. Muốn tuyên bố tự nhiên như cách viết thường ngày,
cần hồ sơ duyệt Uzbek thực tế theo đúng token/tổ hợp/template được dùng.

Không thay đổi generator Thai/Pakistan/Uzbek cũ, extension, thẻ, checkout,
consumer hoặc queue đang dùng trong quá trình phát triển/kiểm thử.
