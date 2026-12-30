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

# Duyệt ngôn ngữ bản địa cho dữ liệu Thái tổng hợp

Bước này chuẩn bị hồ sơ và kiểm quyết định của **người Thái bản ngữ**. Code
không tự thực hiện một cuộc duyệt của con người. Hiện chưa có quyết định bản
ngữ thực tế được cung cấp; các hồ sơ xuất ra đều bắt đầu ở `pending`.

## Cấu hình hiện tại V9

Mặc định `natural`, ngưỡng họ **1**, `coverage_first`, chữ số địa chỉ Thái;
`UZBEKISTAN.txt` và `address_pattern_log.txt`, mỗi bản **7 dòng**.
City là huyện/quận. Address 2 chỉ xã/phường; detailed không lặp hành chính.
Ngưỡng **14** chỉ là cấu hình thử họ dài. Curation v2 cách ly đúng 5 tên,
giữ 72 mục cần đối chiếu từng mục, không tự coi chúng đã duyệt. Giữ quyết
định v1 cho `หาเเก้ว`. Tên đường và số nhà/tòa/phòng là thành phần giả lập.
Hồ sơ V9 lấy đúng chuỗi đã render và fingerprint mới; quyết định cho V8/legacy
không tự áp dụng. Các fixture reviewer trong test là dữ liệu giả.

## 1. Xuất toàn bộ lô để duyệt

Chạy từ `C:\New_folder\Code\python\Uzebekistan`:

```powershell
python -X utf8 gen_thai.py --count 10000 --seed 42 --surname-min-codepoints 1 --location-policy coverage_first --export-native-review work/native_language_review_2026_09_30/pending_seed_20260930.json
```

Lệnh xuất hồ sơ **không ghi queue/provenance**, kể cả khi không có
`--check-only`. File đã tồn tại sẽ bị từ chối; hãy dùng tên mới cho lô mới.
Hồ sơ gắn với seed, ngưỡng họ đã chọn, policy, số lượng ban đầu, nguồn, fingerprint và
hash của đúng 70.000 dòng. Giữ nguyên các tham số khi kiểm hoặc lưu sau duyệt.

Hồ sơ có đủ từng token tên riêng được dùng ở given (additional rỗng ở V9), từng token họ,
từng họ tên ghép, từng địa bàn và từng cặp dòng địa chỉ của lô. Các token
trùng giữa record chỉ cần một quyết định cho cùng phạm vi; `records` liên kết
các mục bằng `subject_ids` và hash từng block. Không lấy mẫu rồi chứng nhận
toàn lô, không chứng nhận các token chưa xuất hiện trong lô hoặc lô khác.

## 2. Người bản ngữ ghi quyết định và bằng chứng

Người duyệt đọc `criteria`, `content` và ngữ cảnh trong từng mục `subjects`.
Chỉ sửa `review` và các trường phiên duyệt ở đầu file. Không sửa nội dung,
source hash, `packet_sha256`, danh sách mục hay danh sách record.

Các trường phiên duyệt:

| Trường | Nội dung thực tế cần ghi |
|---|---|
| `reviewer.reviewer_id` | Mã người duyệt ổn định, không rỗng |
| `reviewer.display_name` | Tên người duyệt dùng trong hồ sơ |
| `reviewer.native_language` | `th` |
| `reviewer.native_speaker_attested` | Boolean `true` sau khi người duyệt xác nhận là bản ngữ |
| `reviewer.method` | `human_native`; AI hoặc người không phải bản ngữ không đủ điều kiện này |
| `reviewer.attestation` | Lời xác nhận thực tế của người duyệt về vai trò và phạm vi đã đọc |
| `observed_on` | Ngày duyệt thực tế theo `YYYY-MM-DD`, không dùng ngày tương lai |
| `evidence_file` | File bằng chứng cục bộ riêng, đường dẫn tương đối so với hồ sơ hoặc tuyệt đối |
| `evidence_sha256` | SHA-256 của file bằng chứng được giữ nguyên |

`reviewer` ban đầu là `null`; thay bằng object có **đúng sáu trường** ở bảng.
Bằng chứng có thể là bản nhận xét/xác nhận lưu từ người duyệt, nêu phạm vi,
quyết định và ngày; không dùng một file do AI tự tạo rồi nói là người Thái
đã duyệt. Code chỉ kiểm file và hash, **không xác thực danh tính hay tác giả**.
Người sử dụng phải kiểm nguồn bằng chứng trước khi tin cậy và pin hồ sơ.
Không dùng chính file quyết định làm bằng chứng cho chính nó.

Trong mỗi `review`:

| Trường | Giá trị và ý nghĩa |
|---|---|
| `decision` | `pending`, `approve`, `reject` hoặc `needs_source_check` |
| `orthography_ok` | Boolean hoặc `null`; `approve` cần `true` |
| `natural_for_synthetic_context` | Boolean hoặc `null`; `approve` cần `true` |
| `reason` | Nhận xét có căn cứ của người duyệt, bắt buộc với mọi quyết định khác `pending` |
| `suggested_text` | Chuỗi đề nghị sửa hoặc `null`; mục được `approve` phải là `null` |

Không dùng số `0/1` thay boolean. Chuỗi phải NFC, trim và không chứa newline
hay ký tự điều khiển ẩn. Nếu cần sửa, chọn `reject` và ghi đề nghị. Đề nghị
không tự sửa token, corpus hay địa chỉ; sửa code/curation cần quyết định nguồn
riêng rồi xuất lô mới và duyệt lại. `needs_source_check` cũng chặn lưu.

Duyệt token riêng không duyệt họ tên ghép. Mọi tên mới ở V9 có đúng hai
phần: tên riêng + họ nguồn nguyên vẹn; `additional_name` rỗng. Mỗi tổ hợp đầy
đủ vẫn cần quyết định riêng. Không đổi ngưỡng họ hoặc bỏ mục bị bác để đạt
đủ duyệt. Hồ sơ v5/v6 lịch sử giữ nguyên; phải xuất hồ sơ mới cho batch V9. Họ `หาเเก้ว` vẫn được quarantine theo
`curation_v1.json`; không tự sửa thành `หาแก้ว`, không mở quarantine bằng cách
duyệt một lô vốn không sử dụng token đó.

Với địa chỉ, duyệt cách viết và cách diễn đạt trong profile test. Duyệt không
chứng minh số nhà/tòa/phòng tồn tại, dữ liệu làng đầy đủ, ranh giới còn hiệu
lực hoặc postal code áp dụng cho tuyến phát cụ thể. Không nâng placeholder
Moo hoặc `source_variants` thành tên canonical/alias.

## 3. Kiểm và lưu có điều kiện

Sau khi **đã kiểm nguồn hồ sơ của người duyệt**, lấy hash của đúng file quyết
định đã hoàn tất. Không lấy hash mới chỉ để hợp thức hóa một file bị thay đổi:

```powershell
$nativeReviewHash = (Get-FileHash -Algorithm SHA256 -LiteralPath 'work/native_language_review_2026_09_30/pending_seed_20260930.json').Hash.ToLowerInvariant()
python -X utf8 gen_thai.py --check-only --count 10000 --seed 42 --surname-min-codepoints 1 --location-policy coverage_first --require-native-review --native-review work/native_language_review_2026_09_30/pending_seed_20260930.json --native-review-sha256 $nativeReviewHash
```

Lệnh sẽ thất bại khi còn bất kỳ mục chờ duyệt/bị bác/cần đối chiếu nguồn,
thiếu người bản ngữ/bằng chứng, hash sai, hoặc nội dung/cấu hình/nguồn khác.
Chỉ khi đầy đủ mới trả `language_reviewed_complete_batch=true` trong báo cáo
`native_language_review` ngoài payload. Mức bằng chứng là
`user_pinned_human_native_attestation`, không phải danh tính được code xác thực.

Để lưu vào **thư mục test riêng** sau khi kiểm đạt, dùng cùng tham số, bỏ
`--check-only`, thêm đường dẫn output và provenance tường minh:

```powershell
python -X utf8 gen_thai.py --count 10000 --seed 42 --surname-min-codepoints 1 --location-policy coverage_first --require-native-review --native-review work/native_language_review_2026_09_30/pending_seed_20260930.json --native-review-sha256 $nativeReviewHash --output work/native_language_review_2026_09_30/reviewed_batch/queue.txt --provenance-output work/native_language_review_2026_09_30/reviewed_batch/provenance.jsonl
```

API có các hàm `export_native_language_review`,
`validate_native_language_review(..., require_complete=False)` để xem trạng
thái từng loại mục, và `save_queue(..., require_native_review=True,
native_review_path=Path(...), native_review_sha256=...)`. Cung cấp hồ sơ cho
`save_queue` luôn kích hoạt kiểm đầy đủ, kể cả khi không bật flag yêu cầu.
Mọi kiểm định chạy trước khi staging hay chạm file đích; hồ sơ/bằng chứng
được bảo vệ khỏi việc bị chọn làm output.

## 4. Phạm vi chứng nhận và tương thích

Không có hồ sơ thì cách sinh hiện tại được giữ để tạo dữ liệu test chưa duyệt.
Muốn bắt buộc duyệt phải bật `--require-native-review` hoặc tham số API tương
ứng. Không bật cờ này không có nghĩa đã qua duyệt bản địa.

Chứng nhận duyệt nằm trong **file quyết định riêng** và báo cáo kiểm gắn với
đúng hash của payload. Giữ file quyết định và bằng chứng cùng lô. JSONL v5/v6
vẫn mô tả kiểm định tại bước sinh; `name.language_reviewed=false` trong JSONL
không bị đổi ngầm sau một bước duyệt ngoài generator. Đánh giá sau duyệt đọc
thêm chứng nhận riêng. `legal_name_verified` và `postal_delivery_verified`
luôn không được nâng bởi bước ngôn ngữ.

Queue/provenance cũ, kể cả suffix đã tiêu thụ, đọc theo profile cũ. Không xuất
suffix để giả làm lô mới được duyệt, không migrate queue đang dùng. Chứng nhận
toàn lô mới không tự chứng nhận queue cũ hoặc suffix không có hồ sơ tương ứng.
Bảy dòng và schema 2 được giữ. V9 có fingerprint riêng; reader lịch sử giữ nguyên fingerprint/renderer cũ.
Không thêm dependency, ledger liên lô, kiểm online hoặc gửi dữ liệu cho người
bên ngoài. Các reviewer/bằng chứng trong unit test là fixture giả được ghi rõ,
không được tính vào số mục duyệt thực tế.
