# V18 — kho địa chỉ Thái Lan dùng chung trên Windows

## Sinh dữ liệu

Chạy tại thư mục project Uzbekistan.

```powershell
python -X utf8 gen_thai.py --count 10000 --seed 42
```

Lệnh mặc định ghi vào `thai_addresses.sqlite3` cạnh native host. V18 chọn địa danh trong 6.699 xã/phường có nguồn Moo thuộc đủ 77 tỉnh, giữ tỉnh, huyện/quận, xã/phường và postal của cùng một dòng catalog nguồn. Postal có 5 chữ số ASCII. Tên vẫn gồm một tên riêng và một họ. Address 1 luôn có số nhà, หมู่ที่, ซอย và ถนน. Address 2 của nhà riêng chỉ chứa ตำบล hoặc แขวง cùng tên xã/phường. Căn hộ dùng อาคาร … ชั้น … ห้อง … trước xã/phường. Ba lựa chọn presentation đều tuân theo cấu trúc này.

Kho có các bảng `provinces`, `province_aliases`, `addresses`, `receipts` và `batches`. Tỉnh ở bảng provinces luôn còn để popup hiển thị được cả tỉnh đã hết dữ liệu.

Sinh lại cùng batch hoặc cùng bộ dữ liệu không nạp lại bộ đang còn trong kho hoặc đã có receipt. Dùng seed khác để bổ sung một batch mới. Các module V11–V17 vẫn được giữ nguyên để đọc dữ liệu cũ. Khi chỉ định `--output` hoặc `--provenance-output`, đường xuất TXT/provenance tường minh vẫn được hỗ trợ.

## Bổ sung đủ 1.500 bộ mỗi tỉnh

Bấm `Bo_sung_moi_tinh_1500_bo.bat` trong thư mục project và đợi thông báo `HOAN TAT`. Công cụ kiểm tra đủ 77 tỉnh rồi sinh thêm phần thiếu để mỗi tỉnh có 1.500 bộ còn có thể cấp. Tỉnh đã đủ sẽ được bỏ qua, tỉnh đang có hơn 1.500 bộ giữ nguyên. Lần bấm tiếp theo chỉ bổ sung phần đã dùng. Tên và tiến độ từng tỉnh hiển thị trong cửa sổ, cửa sổ chờ bấm phím sau khi kết thúc để đọc kết quả.

Cần Python 3.10 trở lên. File BAT tự chuyển về thư mục chứa nó và dùng đúng `thai_addresses.sqlite3` cạnh native host. Có thể chạy từ thư mục bất kỳ. Lệnh tương đương là `python -u -X utf8 refill_thai_addresses.py --target 1500`.

Lần bổ sung ngày 27/12/2026 đã nâng kho từ 19.239 lên 115.500 bộ khả dụng. Cả 77 tỉnh có đúng 1.500 bộ, 761 receipt cũ được giữ nguyên. Chạy BAT lần hai đã xác nhận thêm 0 bộ. Chi tiết kiểm tra nằm trong `THAI_REFILL_PROGRESS.md`. Số lượng trên là tại thời điểm kiểm tra, có thể giảm khi profile tiếp tục lấy dữ liệu.

Receipt và dữ liệu đang có được giữ nguyên, dữ liệu mới theo V18 và nguồn địa danh hiện tại. Kiểm tra trần 1.500 diễn ra trong giao dịch SQLite nên các lần bổ sung đồng thời không nạp vượt mục tiêu. Mỗi tỉnh được commit riêng, có thể chạy lại sau khi bị ngắt. Khi các profile đang lấy dữ liệu, công cụ kiểm tra lại tối đa ba vòng và báo lỗi nếu vẫn còn tỉnh thiếu. Tạm dừng batch khi muốn chốt đủ số lượng cùng một thời điểm. Số bộ có thể giảm tiếp sau thông báo hoàn tất khi profile tiếp tục lấy dữ liệu.

## Ctrl+Shift+F8 theo tab

Mỗi tab gọi ipwho.is qua network context của extension trong profile trình duyệt đó. Native host chỉ đọc SQLite trên máy Windows.

- Có country Thailand, country_code TH và region khớp catalog thì cấp bộ thuộc tỉnh đó.
- API lỗi, timeout, dữ liệu thiếu hoặc không khớp tỉnh thì cấp ngẫu nhiên một bộ còn lại từ toàn kho Thái Lan.
- Nếu xác định đúng tỉnh nhưng tỉnh đó hết dữ liệu thì trả `province_empty`.
- Nếu toàn kho hết dữ liệu thì trả `store_empty`.
- Country, tỉnh và địa chỉ gửi vào tab đều lấy từ bộ đã cấp. Không dùng IP của máy Windows để thay cho IP trong profile.

Các tab có workflow và billing riêng. Các lần lấy bộ tiếp theo giữ country/region đã lưu của tab. Request UUID được lưu trước native message, nên retry sau mất phản hồi lấy lại đúng bộ qua receipt.

## Import từ popup

Popup có lựa chọn tỉnh và số bộ còn lại. Import lấy một bộ thuộc tỉnh đã chọn từ SQLite, cập nhật các ô để kiểm tra và dùng trong luồng thủ công.

## Tính nhất quán

Native host dùng winsqlite3.dll có sẵn trên Windows, BEGIN IMMEDIATE và synchronous FULL. Ghi receipt và xóa bộ khỏi bảng addresses được commit cùng nhau. Receipt giữ thông tin bộ đã cấp và provenance để retry, đối chiếu và ngăn nạp lại. Hai native process không cấp cùng một row cho hai request khác nhau.

Kho và mọi profile cần ở cùng máy, cùng đường dẫn host. Không hỗ trợ copy các bản SQLite độc lập rồi kỳ vọng chúng phối hợp cấp phát. Không xóa receipts để làm sạch kho vì thao tác đó làm mất lịch sử cấp phát.

## Build và sử dụng

`build-extension.ps1` đóng gói JavaScript/manifest vào `build/extension`. Native executable nằm cạnh database ở thư mục gốc project và được đăng ký bởi `install-stripe-native-host-user.bat`. Khi cập nhật source, build native executable và extension trước khi reload extension trong profile đang mở.

## Giới hạn kiểm chứng

Test offline dùng native executable thật và nhiều process SQLite, cùng mock Chrome API cho vòng đời service worker và tab. Việc ipwho.is thực sự đi qua proxy đúng profile, quyền nativeMessaging của mỗi bản trình duyệt và điền các trường trên checkout thật cần kiểm tra trong môi trường đang dùng. Test không thực hiện giao dịch thật.

## Bản đã build

Bản hiện tại là 1.0.83. Kho mặc định đã có 10.000 bộ, đủ 77 tỉnh, seed 42. Kết quả kiểm thử và giới hạn bằng chứng được ghi trong THAI_SQLITE_PROGRESS.md. Dữ liệu tổng hợp chưa xác minh giao nhận hoặc hoàn tất review bản ngữ.

## Thông báo Ctrl+Shift+F8

Sau khi phần hiển thị trên tab checkout sẵn sàng, extension tra ipwho.is rồi hiện thông báo xanh ở đầu trang với country và region. Khi nhận và lưu thành công bộ dữ liệu của tab, extension hiện thông báo xanh thứ hai. Mỗi thông báo tự ẩn sau 6 giây nếu trang vẫn mở.

API lỗi hoặc thiếu vị trí sẽ hiện cảnh báo. Nếu kho cấp dữ liệu dự phòng, thông báo thứ hai ghi rõ điều đó. Các status thông thường không đẩy hai thông báo xanh ra khỏi khung trước thời hạn, và lỗi vẫn có chỗ hiển thị. Thông báo không cản thao tác chuột, không mở hộp thoại và không chặn luồng khi tab mất kết nối.

Đã đồng bộ source, build/extension, ZIP 1.0.83 và thư mục extension GoLogin hiện tại. Profile đang mở cần reload extension và trang để nạp JavaScript mới. Native host và kho SQLite không thay đổi trong cập nhật này.

Ctrl+Shift+8 giữ chức năng tạo checkout và không tra IP hoặc cấp địa chỉ. Ctrl+Shift+F8 chuẩn bị dữ liệu trên tab hiện tại trước autofill. Ctrl+Shift+5 gọi F8 theo từng tab nên dùng cùng cơ chế cấp dữ liệu. Namespace lưu receipt cũ được giữ để retry an toàn, không cần reset database.


## Phạm vi địa chỉ V18

Moo được lấy từ quan hệ xã/phường trong catalog. Những xã/phường chưa có nguồn Moo được loại khỏi tập sinh mới. Bangkok còn 7 phường đủ điều kiện. Đây là lựa chọn để đáp ứng mẫu bắt buộc có Moo. Số ngõ là một định danh hợp lệ của ngõ Thái Lan.

Tên làng và tên dự án vẫn có thể có trong provenance, nhưng không được chèn vào hai dòng hiển thị. Tên xã/phường chính thức có dấu chấm hoặc dấu gạch nối được giữ nguyên. Phần tỉnh, huyện/quận và mã bưu chính vẫn nằm ở các trường riêng.

Các số nhà, tên đường, tòa nhà, tầng và phòng là dữ liệu tổng hợp dùng cho kiểm thử. Nguồn Moo không xác nhận nhà hay tuyến đường có thật, khả năng phát thư hoặc địa giới hiện hành.

## Chuyển đổi kho chưa cấp phát

migrate_thai_v18.py chuẩn bị dữ liệu mới ở một SQLite riêng, kiểm tra provenance và cấu trúc địa chỉ, sao lưu kho đang dùng bằng SQLite Backup API rồi thay những bộ V17 chưa cấp trong một giao dịch. Số bộ của từng tỉnh được xác định lại dưới khóa ghi. Receipt đã cấp được giữ nguyên để replay.

Công cụ từ chối thay kho nếu stage thiếu dữ liệu, source hash khác hoặc không tạo được bản sao lưu hợp lệ. Nếu bị ngắt khi chuẩn bị stage, giữ kho hiện tại và chuẩn bị lại với một tên stage mới. Không dùng stage chưa hoàn tất. Không ghi đè kho bằng backup sau khi đã phát sinh receipt mới.

Chi tiết lần chuyển đổi và vị trí backup được ghi trong THAI_V18_PROGRESS.md.

## Kết quả chuyển đổi V18 ngày 28/12/2026

Đã thay và kiểm tra toàn bộ 115.374 bộ chưa cấp thuộc 77 tỉnh. Cả 1.486 receipt đã cấp được giữ nguyên từng cột. Số bộ từng tỉnh được bảo toàn tại thời điểm đối chiếu. Bộ test liên quan đạt 48 PASS, 0 FAIL, 0 SKIP. Bản sao lưu trước chuyển đổi nằm trong work/thai-v18-20261228-003230/thai-before-v18.sqlite3. Không khôi phục đè bản này sau khi đã có receipt mới.
