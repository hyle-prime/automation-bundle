Cấu hình hiện tại V16 — chỉ postal bắt đầu3, kết thúc0 (2026-12-13)
================================================================
Chỉ chọn dòng catalog có postal5sốASCII khớp 3[0-9]{3}0 (3xxx0).
Không thay postal của địa danh khác. Catalog hiện có1433xã/phường,
165huyện/quận,10tỉnh phù hợp. Province/City/Address2/Postal cùng dòng nguồn.
Giữ chỉ tên2từ, địa chỉ tách trườngV14,7dòngUTF-8 và hai tên file mặc định.
V16 có fingerprint/review riêng gồm postal_code_pattern và phạm vi đã lọc.
Các moduleV15 và trước đó giữ byte để đọc queue cũ, không áp filter mới
lên dữ liệu lịch sử. Không có địa danh phù hợp thì báo lỗi trước ghi.
Xem THAI_V16_POSTAL_PATTERN_README.md. Các đoạn bên dưới là lịch sử.

Cấu hình hiện tại V15 — chỉ tên hai từ (2026-12-13)
=================================================
Mỗi tên gồm một tên riêng nguồn + đúng một khoảng trắng ASCII + một họ
nguồn đơn nguyên vẹn. Không có danh xưng, tên đệm hoặc họ hai cụm trong
lô sinh mới. --three-token-percent mặc định 0 và chỉ chấp nhận 0.
Giữ phong cách ưu tiên token nguồn dài/đa dạng và chống trùng họ tên trong
lô. Giữ curation, ngưỡng họ1, toàn quốc và cách tách Address1/Address2 V14.
Output vẫn UZBEKISTAN.txt, address_pattern_log.txt và mỗi bản7dòngUTF-8.
V15 có fingerprint/review riêng; module V14 và các reader cũ giữ byte để
đọc lô có tên3từ lịch sử. Không tự chuyển tên trong queue đang dùng.
Xem THAI_V15_TWO_WORD_NAMES_README.md. Các đoạn bên dưới là lịch sử.

Cấu hình hiện tại V14 — tách địa chỉ theo trường biểu mẫu (2026-12-12)
=================================================================
Không lặp tỉnh/huyện/postal/quốc gia trong Address 1/2 vì đã có trường riêng.
Address 1 chỉ số nhà, Moo/làng đã xử lý, ngõ và đường. Address 2 chỉ dự án,
tòa/số tòa/tầng/phòng nếu có rồi xã/phường của đúng địa danh catalog.
Chi tiết tòa/phòng không bị lặp sang Address 1. Không ghi tổng số tầng hoặc
nhãn dài không cần thiết để ép độ dài. Nhà ít thành phần có Address 2 ngắn.
Vẫn 7 dòng UTF-8, Thailand dòng 1, Province/City dòng3/4, Postal Code dòng7
ASCII. Address 1/2 dùng kiểu số đã chọn. Tên V11 và độ phủ toàn quốc giữ nguyên.
Khóa chống trùng hiển thị dùng cả Address 1 và Address 2 trong địa danh;
cùng số nhà/đường nhưng khác phòng vẫn được phân biệt. Khóa semantic vẫn
là thành phần địa chỉ, độc lập profile/chữ số. V13 và module lịch sử giữ byte.
Xem THAI_V14_FORM_ADDRESS_README.md. Nội dung V13/V12 ở dưới là lịch sử.

Cấu hình hiện tại V13 — Address 1 và Address 2 dài (2026-12-12)
============================================================
Mặc định --address-profile detailed. Address 1 dùng nhãn đầy đủ cho các
thành phần thực có: nhà, dự án, tòa, tầng/tổng tầng, phòng, Moo/làng,
ngõ và đường. Không thêm Moo, phòng hoặc dự án ngoài metadata.
Address 2 ghi xã/phường, huyện/quận, tỉnh, postal và ประเทศไทย từ cùng
dòng catalog. Thông tin hành chính được lặp chủ ý ở dòng này theo yêu
cầu làm dài hiện tại; không nối nguyên Address 2 vào cuối Address 1.
Giữ toàn quốc, tên V11, semantic identity, nguồn gốc và hợp đồng 7 dòng.
Chữ số Address 1/2 theo numeric-style; postal ở dòng 7 luôn 5 số ASCII.
--address-profile natural hoặc compact vẫn trả dạng ngắn như trước.
V13 có phiên bản trình bày/fingerprint/hồ sơ duyệt riêng. Các module cũ
không bị sửa byte; public reader tiếp tục đọc queue V11/V12 và legacy.
Xem THAI_V13_LONG_ADDRESS_README.md và THAI_CURRENT_README.md. Các đoạn
ở dưới là ghi chú lịch sử, không phải mặc định hiện tại của V13.

Cấu hình hiện tại — khôi phục địa chỉ đa dạng toàn quốc (2026-12-08)
=================================================================
Entrypoint gen_thai.py dùng lại nguyên bộ sinh V11 trên toàn bộ catalog.
Đã bỏ giới hạn 71160; không thay postal hay địa danh nguồn. Mỗi record lấy
Province/City/Address 2/Postal từ cùng dòng catalog và được semantic validation.
coverage_first mặc định phủ 77 tỉnh, 928 huyện/quận, 7.436 xã/phường ở lô 10.000.
Giữ nguyên cấu hình tên V11 và các profile địa chỉ/số, 7 dòng UTF-8, tên file mặc định.
Các module V11/V12 giữ byte. Public reader vẫn nhận queue V12 từng chỉ 71160,
cùng V11/V10/V9/V8/legacy. V12 chỉ giữ làm reader lịch sử, không là mặc định.
Xem THAI_CURRENT_README.md. Các đoạn V12/V11 bên dưới là ghi chú lịch sử.

Phiên bản hiện tại V12 — chỉ postal 71160 (2026-12-08)
=====================================================
Bộ sinh mới chỉ chọn dòng catalog có postal_code == "71160". Không thay
postal của địa danh khác. Catalog hiện có 4 mã xã 710301,710302,710305,710308,
đều thuộc tỉnh กาญจนบุรี, huyện บ่อพลอย. Province/City/Address 2/Postal vẫn
đến từ cùng dòng catalog. coverage_first nay phủ luân phiên trong 4 địa danh,
không còn mục tiêu phủ 77 tỉnh của phiên bản toàn quốc lịch sử.
Cấu hình tên V11 giữ nguyên: 50% tên ba từ, các layout 2250/2250/500 khi count 10000,
ưu tiên thành phần nguồn dài và chống trùng họ tên trong lô. Địa chỉ vẫn 7 dòng,
Country Thailand, UZBEKISTAN.txt và address_pattern_log.txt. Không thêm chế độ
đổi postal cho lần sửa này. Thiếu địa danh 71160 thì báo lỗi trước khi ghi.
V12 có fingerprint nguồn/config/phạm vi mới; module V11 và reader lịch sử
được giữ byte để đọc queue cũ. --check-only không sửa file đích.
Xem THAI_V12_README.md. Các đoạn V11/V10/V9 bên dưới là lịch sử.

Phiên bản hiện tại V11 — 2026-12-07
===================================
Mặc định vẫn 50% tên có 3 từ. Nhóm này gồm cả ba cấu trúc đã chọn:
danh xưng + tên riêng + họ; tên riêng + tên đệm + họ; tên riêng + họ hai từ.
Với 10.000 bản, quota tương ứng 2.250 / 2.250 / 500, cộng 5.000 tên hai từ.
Rounding: n3=floor(N*p/100), compound=n3//10, title=(n3-compound)//2,
middle=n3-compound-title. Đây là chính sách mô phỏng, không phải tỷ lệ dân số.
Danh xưng นาย/นางสาว tách thành field title trong provenance, chỉ có tại
layout title_given_family. Nó được thêm ở đầu dòng họ tên theo yêu cầu test;
không bị coi là given_name hoặc additional_name. Phân loại male/female
trong corpus chỉ phục vụ chọn danh xưng cho bản giả lập, không xác minh giới tính.
Tên đệm có field additional_name và vai trò riêng: token tên nguồn được gán
cho vai trò tên đệm giả lập, không tuyên bố là tên đệm đăng ký của người thật.
Họ hai cụm giữ nguyên nguồn, không ghép/cắt. Không thay checksum corpus.
Phong cách distinctive ưu tiên token nguồn dài trước trong từng chu kỳ,
xáo trộn ổn định giữa token cùng độ dài. Không suy ra tên hiếm ngoài đời.
Kho họ đơn được chia sẻ giữa các layout để tăng đa dạng họ. Chống trùng cả
chuỗi hiển thị và identity_name bỏ danh xưng trong phạm vi một lô.
Không cam kết không trùng giữa những lần chạy khác seed; cùng seed vẫn tái lập.
V10 và thai_name_schedule_v10.py, thai_language_review_v10.py giữ nguyên byte.
V11 có fingerprint và hồ sơ duyệt riêng, mặc định pending. Các mục chưa
được người bản ngữ duyệt vẫn chưa được duyệt; không tự nâng evidence.
Hợp đồng 7 dòng, Thailand, UZBEKISTAN.txt, address_pattern_log.txt, natural,
coverage_first, numeric-style thai, City=huyện/quận đều được giữ.
Xem THAI_V11_README.md. Các đoạn V10/V9 bên dưới là lịch sử.

Phiên bản hiện tại V10 — bổ sung ngày 2026-12-06
================================================
Mặc định --three-token-percent 50: 50% họ tên có 3 từ, 50% có 2 từ.
Tên 3 từ = một tên riêng nguồn + nguyên họ nguồn gồm hai cụm (9 họ ณ ...).
Không thêm tên đệm, không ghép nhiều họ. additional_name vẫn rỗng.
Dùng --three-token-percent 0 để chỉ sinh tên hai từ; 100 để chỉ ba từ.
Số tên ba từ = floor(count * percent / 100). Các lịch họ riêng được xáo
trộn theo chu kỳ; tên riêng vẫn dùng chu kỳ chung. Tổ hợp họ tên không trùng.
Kho họ hai cụm chỉ có 9 mục nên lặp nhiều hơn. Ngưỡng Unicode áp lên cả họ
nguyên vẹn, kể cả khoảng trắng; 9 họ có độ dài 5–11, nên ngưỡng 14 phải đi
kèm --three-token-percent 0. Code không tự kéo dài hoặc cắt họ cho đủ ngưỡng.
Giữ 7 dòng, Thailand, UZBEKISTAN.txt, address_pattern_log.txt, natural,
coverage_first, chữ số Thái, ngưỡng họ mặc định 1. City vẫn là huyện/quận.
Curation và dữ liệu gốc không thay đổi. Chưa có duyệt bản ngữ thực tế.
V10 dùng fingerprint mới và thai_language_review_v10.py. Các module V9 và
thai_language_review.py được giữ byte để semantic=True đọc được queue V9.
Xem THAI_V10_README.md ở thư mục gốc. Các ghi chú V9 dưới đây là lịch sử;
quy tắc chỉ nhận phần trăm 0 thuộc V9, không phải hành vi V10 hiện tại.

# Địa chỉ Thái V9: natural, compact và detailed

Entrypoint `gen_thai.py` mặc định: 10.000 bản, `natural`, `coverage_first`,
`numeric-style thai`, ngưỡng họ **1**, tên riêng + họ nguồn nguyên vẹn.
`--surname-min-codepoints 14` là cấu hình **thử họ dài**, không phải mặc định.
Hai file mặc định đúng tên `UZBEKISTAN.txt` và `address_pattern_log.txt`.
Có thể thay bằng `--output` và `--provenance-output`.

Mỗi bản đúng **7 dòng** liên tiếp, không tiêu đề/dòng trắng: `Thailand`,
họ tên, tỉnh, City = **huyện/quận amphoe/khet**, Address 1, Address 2,
postal code 5 chữ số ASCII. Province/City/subdistrict/postal cùng một dòng catalog.

Mô hình `thai-address-components-v9.0` chọn thành phần trước, render sau:

| Profile | Address 1 | Address 2 |
|---|---|---|
| natural (mặc định) | Mở đầu bằng số nhà hoặc เลขที่, chọn ổn định từ thành phần; dự án/tòa/tầng/phòng/Moo/làng/ngõ/đường khi có | แขวง + phường Bangkok; ตำบล + xã ở tỉnh khác |
| compact | Số nhà trực tiếp, หมู่ gọn; giữ nhánh /, tòa, tầng/phòng, đường/ngõ và Moo; lược nhãn làng | Như natural |
| detailed | บ้านเลขที่, หมู่ที่, nhãn tòa/tầng/phòng và làng đã xử lý | Như natural |

Với cùng thành phần minh họa, số ASCII: `12/3 หมู่ 4 ถนนสุขใจ` là compact;
`บ้านเลขที่ 12/3 หมู่ที่ 4 บ้านกลาง ถนนสุขใจ` là detailed. Chữ số Thái giữ
cấu trúc như `๑๒/๓`; mã bưu chính luôn ASCII. Render không lấy số ngẫu nhiên.
Không nối nguyên Address 2 vào Address 1. Không tự sinh Moo khi catalog thiếu
quan hệ. Các căn hộ khác phòng/tòa vẫn là các địa chỉ khác dù cùng đường.

Tên đường là 180 cụm Thái minh họa, không khẳng định tồn tại ở địa bàn.
Mục tiêu QA do dự án chọn: ít nhất 144 tên cơ sở, ít nhất 120 tên xuất hiện
trong 10.000 bản seed 42. Số ngõ/đường, tiền tố và đổi chữ số không tăng số tên.
Không có chứng nhận phát bưu phẩm, tên người thật hay duyệt bản ngữ tự động.

```powershell
python -X utf8 gen_thai.py --count 10000 --seed 42 --check-only
python -X utf8 gen_thai.py --count 1000 --seed 42 --address-profile compact --numeric-style ascii --check-only
python -X utf8 gen_thai.py --count 1000 --seed 42 --address-profile detailed --numeric-style thai --check-only
```

Không có `--check-only` sẽ ghi cặp file; dùng đường dẫn test riêng khi kiểm thử.
Fingerprint V9 ràng buộc kho đã lọc, quy tắc hiển thị, nguồn đường, mô hình,
config, code và nguồn catalog. Cùng seed/nguồn/config/phiên bản cho cùng bytes.

## Lịch sử được bảo toàn

V8.4/V8.3 và legacy v5/v6/v7 có renderer/fingerprint riêng trong các module
lịch sử giữ nguyên byte. Các profile detailed cũ từng lặp hành chính; reader
vẫn tái dựng đúng chuỗi cũ, không áp cách render V9 để đọc queue lịch sử.
Suffix liên tiếp giữ sequence/count ban đầu. Không di trú queue đang dùng.
Hồ sơ ngôn ngữ cũ chỉ có hiệu lực cho đúng nội dung/phiên bản đã duyệt.
