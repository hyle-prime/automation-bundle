# GoLogin Student Workspace · 1.0.0

Extension Chromium Manifest V3, mặc định mở trong thanh bên cạnh trang đang dùng; vẫn có tab đầy đủ tùy chọn. Cần Chromium 116+ cho cách mở thanh bên này. Mỗi Chromium profile giữ một assignment hiện tại. Không có content script tự động, quyền `<all_urls>`, CDN, analytics hoặc mã từ xa. Chỉ gắn PDF vào trang khi người dùng chủ động chọn thao tác đó.

## Bắt đầu

1. Trong từng profile GoLogin/Chromium, mở `chrome://extensions`, bật **Developer mode**, chọn **Load unpacked** và trỏ tới:
   `C:\Users\HuyHaySuy\Downloads\gologin-ui-automation\extensions\gologin-student-workspace-v1.0.0`
2. Xác nhận tên **GoLogin Student Workspace**, version **1.0.0**. Copy **ID** trên thẻ extension. ID đã quan sát trong Chromium thử nghiệm là **`lobomkiobipjkcmlmnafkdlpmidlhmmk`**. Public key trong manifest giữ ID ổn định giữa các profile; đây không phải secret.
3. Cần Python 3.9+ có `sqlite3` (không cần pip). Chạy PowerShell dưới cùng tài khoản Windows sử dụng các profile:

   ```powershell
   & 'C:\Users\HuyHaySuy\Downloads\gologin-ui-automation\extensions\gologin-student-workspace-v1.0.0\scripts\install-queue-host.ps1' -ExtensionId 'lobomkiobipjkcmlmnafkdlpmidlhmmk'
   ```

   Nếu `python.exe` trong PATH không đúng, thêm `-PythonPath 'C:\duong-dan\python.exe'`. Không cần quyền Administrator. Script chỉ đăng ký **Queue Bridge** dưới HKCU cho Chrome, Chromium và Edge, tạo launcher và manifest của chính Queue Bridge. Bước cài không đọc/claim file sinh viên và không sửa PDF Bridge.
4. GoLogin có thể sử dụng nhánh NativeMessagingHosts riêng tùy bản phát hành/cấu hình. Nếu Queue Bridge không tìm thấy, lấy **nhánh registry chính xác từ quản trị viên GoLogin** rồi thêm `-AdditionalRegistryRoots 'HKCU:\Software\TEN_DA_XAC_MINH\NativeMessagingHosts'`. Script không tự tìm/quét profile hoặc cài đặt khác. Chưa xác nhận nhánh riêng trên GoLogin thực tế.
5. Đang ở trang cần làm việc, bấm icon extension: workspace mở ở thanh bên, giữ nguyên trang/tab đang dùng và tự gửi `get_or_claim_current`. Bấm icon lại vẫn giữ một giao diện/thông tin hiện tại. Nút **Mở trong tab** là tùy chọn; tab và thanh bên cùng state/assignment. Nếu biến thể GoLogin không hỗ trợ API thanh bên, extension dùng tab dự phòng.

## Dùng PDF ngay trên trang

Sau khi cập nhật mã, mở `chrome://extensions`, bấm **Reload** trên **GoLogin Student Workspace**. Nếu trình duyệt yêu cầu chấp nhận quyền mới, xác nhận cho extension. Không xóa/cài lại extension hoặc reset storage; ID và lịch sử PDF giữ nguyên. Không cần cài lại Queue Bridge.

1. Mở trang web cần tải file trong đúng profile rồi bấm icon extension. Thanh bên sẽ hiện cạnh trang; không cần chuyển sang tab workspace.
2. Đánh dấu **Chọn Transcript**, **Chọn Enrollment Verification** hoặc cả hai trên các thẻ PDF, rồi bấm **Đưa file đã chọn lên trang (1/2)** một lần. Cặp mới nhất được chọn sẵn cả hai. Bỏ hết lựa chọn thì nút khóa. Chọn file từ lượt cũ sẽ bỏ lựa chọn của lượt khác, tránh ghép nhầm bộ. Nút Đưa lên trang trên mỗi thẻ vẫn chuyển riêng file đó.
3. Trên thẻ nổi chứa danh sách 1 hoặc 2 tên file, bấm **Chọn ô tải lên**, rồi bấm ô upload hoặc nhãn của trang **một lần**. Hai file được gắn cùng lúc vào một FileList, chỉ phát một cặp sự kiện `input`/`change`. Nếu chọn cả hai, ô của website phải có khả năng chọn nhiều file (`multiple`); ô chỉ nhận một file sẽ báo rõ và không gắn một phần. Không ghi đè ô đã có file, không sửa thuộc tính multiple của website, vẫn kiểm tra `accept`. Trang có thể tự tải file lên ngay khi nhận; extension không bấm nút Submit/Hoàn tất của website. Với website có hai ô riêng, chọn từng PDF cho từng ô.
4. Enter khi focus tên file trên thẻ cũng bắt đầu chọn ô; Escape hoặc nút × đóng và xóa cache tạm. Thẻ tự đóng sau 2 phút hoặc khi điều hướng. Chỉ hỗ trợ input file ở khung chính; iframe khác nguồn, trang đặc biệt, input trong shadow root đóng hoặc website từ chối sự kiện lập trình có thể cần chọn file thủ công.
5. Nếu muốn kéo file thật, bấm **Lưu & mở thư mục**, chọn nơi lưu, đợi tải hoàn tất rồi kéo file từ Explorer vào vùng tải lên của trang. Giữ thanh bên/workspace mở trong lúc tải. File tải xuống nằm ở nơi bạn chọn và không bị xóa khi Hoàn tất bộ.

**Giới hạn kéo thả đã kiểm chứng:** trong Chromium 149, kéo bằng chuột thật từ một thẻ HTML chứa `File` do JavaScript tạo cho kết quả `drop.files` rỗng. Vì vậy bản này không khẳng định kéo Blob trực tiếp sẽ upload được. Payload `DownloadURL` trên thẻ PDF vẫn giữ để dùng với Chromium/đích hỗ trợ, nhưng cách chính trong trang là **Chọn ô tải lên**, hoặc kéo file thật đã tải xuống. Kiểm thử save/reveal gọi đúng API, nhưng không mở Explorer/lưu PDF thật trong môi trường test.

Quyền bổ sung: `sidePanel` để hiển thị giao diện, `activeTab` và `scripting` để chèn helper đóng gói sẵn chỉ sau thao tác người dùng. Không có quyền host dài hạn hay content script tự chạy. Nếu báo cần quyền trang, bấm icon extension ngay tại trang cần dùng rồi thử lại; đổi sang nguồn khác có thể làm hết quyền tạm. Dữ liệu chỉ chuyển đến đúng document đã chọn; khi trang điều hướng, việc chuyển chunk dừng thay vì gửi sang trang mới.

### Bấm Đưa lên trang nhưng không thấy thẻ

Kết quả thao tác nhóm hiện ngay dưới **Đưa file đã chọn lên trang**; thao tác riêng hiện **ngay dưới các nút của PDF vừa bấm**, kể cả khi thanh bên đã cuộn xuống cuối. Trong khi chạy, nút báo đang đưa và khóa lựa chọn/Generate/Hoàn tất ở các giao diện cùng profile. Khi lỗi, vùng này có mã cụ thể và cách xử lý; thông báo ở đầu giao diện chỉ là bản bổ sung. Nếu giao diện mới đang nối phần chạy nền cũ, nút nhóm khóa và hiện hướng dẫn Nạp lại extension; chỉ bật sau khi worker xác nhận attachmentProtocolVersion:2.

- `ATTACH_PERMISSION_REQUIRED`: quay về tab upload và bấm **icon extension trên thanh công cụ browser**, rồi thử lại. Mở thanh bên từ menu riêng hoặc giữ thanh bên sau khi chuyển nguồn có thể chưa cấp activeTab cho tab hiện tại.
- `ATTACH_WEBPAGE_REQUIRED`: tab đang chọn là trang đặc biệt/tab trống/trang extension; cần mở website upload HTTP(S).
- `ATTACH_HELPER_HIDDEN`, `ATTACH_HELPER_REMOVED`: thẻ bị ẩn/gỡ/hết hạn. Thử tạo lại; bản này dùng popover lớp trên cùng khi trình duyệt hỗ trợ và kiểm tra vị trí hiển thị trước khi báo thành công.
- `ATTACH_PAGE_CHANGED`, `ATTACH_DOCUMENT_ID_UNAVAILABLE`: mất tài liệu hoặc bản Chromium không cung cấp document ID cần thiết. Không bỏ cơ chế ghim document; dùng Lưu & mở thư mục nếu bản GoLogin không hỗ trợ.
- `ATTACH_CHUNK_REJECTED`, `ATTACH_SIZE_MISMATCH`, `ATTACH_TRANSFER_ERROR`: chưa xác nhận file được chuyển đầy đủ. Thử lại và gửi **mã lỗi** nếu vẫn còn; không cần gửi PDF, base64 hoặc nội dung sinh viên.
- `ATTACH_SELECTION_INVALID`: chỉ được chọn một PDF hoặc hai file cùng owner/record/request ID, gồm Transcript và Enrollment Verification; không ghép file của các lượt/bộ khác nhau.

Khi kênh message tới helper không nhận được xác nhận, extension dùng kênh executeScript dự phòng trong **chính documentId đó**. Mỗi file có bộ đếm/buffer riêng theo file_index; chunk chỉ replay nếu giống hệt chunk vừa nhận của file đó, tránh cộng byte hai lần hoặc trộn file. Chỉ khi đủ cả nhóm mới bật Chọn ô tải lên. Thiếu/lỗi file thứ hai hủy thẻ và buffer của cả nhóm, không gắn riêng file thứ nhất. Không tự chuyển sang document mới và không tăng quyền. Chẩn đoán chỉ dùng mã kỹ thuật, không in payload hay lỗi nguyên văn có thể chứa dữ liệu trang.

## Sử dụng

### Đã Generate nhưng vẫn chỉ thấy một PDF

Một giao diện mới có thể vẫn kết nối với phần chạy nền cũ đang mở. Nhãn mới hoặc trạng thái **Sẵn sàng** không đủ để xác nhận luồng nhận hai file. Bản hiện tại kiểm tra `pdfProtocolVersion:2` từ chính service worker; chỉ sau xác nhận này mới bật Generate. Dưới nút phải có **Chế độ 2 PDF đã sẵn sàng.** Nếu thiếu khả năng đó, hiện cảnh báo và nút **Nạp lại extension**; nút gọi chrome.runtime.reload(), không xóa storage/assignment/PDF. Thanh bên có thể đóng; bấm icon để mở lại. Không nạp lại khi đang Generate/Hoàn tất.

Mỗi lượt có thông báo ngay dưới Generate: đang nhận/kiểm tra, **Lượt vừa rồi đã lưu đủ 2 PDF**, hoặc lỗi có mã. File cũ còn trong lịch sử không phải xác nhận một lượt mới thành công. Nếu host chỉ trả response một file, lượt mới báo PDF_PAIR_REQUIRED và không lưu thêm file; không báo thành công. Nếu mất xác nhận giao tiếp, đối chiếu lịch sử trước khi thử lại, không tự gửi request mới. Cần reload đúng extension từ chrome://extensions sau cập nhật file; nếu giao diện đã mới nhưng nền chưa mới, dùng nút Nạp lại extension bên trong giao diện.

- **Copy**: chỉ giá trị của trường đó; nhãn đổi thành `Đã copy ✓` trong khoảng 1,2 giây. Có fallback khôi phục selection/focus khi Clipboard API thất bại.
- **Copy 6 dòng**: School, First name, Last name, Birth month, Birth day, Birth year. Không có email, nhãn trường hoặc dòng trống cuối. Clipboard Windows có thể chuẩn hóa LF thành CRLF.
- Email **mặc định** tạo từ họ/tên bằng NFKD, bỏ dấu, đổi `đ` thành `d`, bỏ ký tự ngoài `a-z0-9`, rồi ghép `firstname.lastname@usm.edu`. Không dùng legacy email. Tên không thể tạo phần ASCII hợp lệ sẽ báo `NAME_NOT_ASCII_CONVERTIBLE`, không bịa tên/email.
- **Sửa email → nhập email → Áp dụng email → GENERATE PDF**: host đã được người dùng xác nhận hỗ trợ `input.email`. Extension gửi đúng email đã áp dụng trong request chung cho cả hai PDF, giữ dấu chấm, `+alias`, chữ hoa/thường; không lowercase/bỏ dấu chấm/cắt alias hoặc trim. Kiểm tra địa chỉ ASCII hợp lệ (tối đa 254 ký tự, local part tối đa 64, domain đầy đủ); khoảng trắng/email sai báo tại ô và không áp dụng. **Dùng email mặc định** khôi phục giá trị từ họ tên. Copy Email copy giá trị đã áp dụng; Copy 6 dòng vẫn không chứa email.
- Email chỉ thay cho **bộ hiện tại**, đồng bộ giữa tab/thanh bên qua worker RAM. Nếu giao diện khác đã sửa, bản chỉnh cũ báo xung đột thay vì ghi đè. Trong lúc mở ô sửa, Generate/Hoàn tất của giao diện đó khóa đến khi Áp dụng hoặc Hủy/Escape. Khi Generate đang chạy, không thể đổi email từ giao diện khác; request giữ một snapshot cho cả hai file. Sửa email không thay đổi PDF cũ: cần Generate mới. Email sửa không ghi vào file nguồn, Queue DB, storage.local/session hoặc metadata IndexedDB; PDF opaque có thể chứa email theo hợp đồng host. Reload trang/thanh bên cùng worker và nhận lại cùng assignment giữ email; nhận bộ mới/collision/mất record sẽ bỏ override. **Reload toàn extension, worker khởi động lại hoặc browser khởi động lại sẽ trở về mặc định** vì override chỉ ở RAM. Kiểm tra email trước Generate sau các trường hợp đó.
- **GENERATE PDF**: gửi bộ hiện tại một lần và nhận đủ **Transcript + Enrollment Verification**. Có thể tạo nhiều lần; mỗi lần thành công thêm hai PDF, không đổi bộ và không tự hoàn tất. Hai nút Generate/Hoàn tất khóa khi đang chạy. Timeout tuyệt đối 180 giây, không tự retry PDF. Thiếu/lỗi một file thì cả lượt thất bại, không lưu file đơn lẻ.
- Mặc định hiện **hai PDF của lượt mới nhất** của danh tính profile hiện tại; PDF đơn từ bản cũ vẫn xem được. **Xem file cũ / Ẩn file cũ** điều khiển lịch sử. Mỗi thẻ có loại, số trang **do host khai báo**, record ID/request ID chung của cặp, Đưa lên trang, Mở, Tải xuống, Lưu & mở thư mục, Copy tên file, và DownloadURL khi Chromium hỗ trợ. Số PDF đếm file: hai lần Generate thành công là bốn PDF. Blob URL được thu hồi khi danh sách đổi, preview đóng, tải kết thúc/hủy hoặc workspace đóng. Giữ workspace/thanh bên mở khi đang xem/tải bằng Blob URL.
- **HOÀN TẤT BỘ HIỆN TẠI**: xác nhận xóa vĩnh viễn bộ khỏi hàng đợi/file nguồn; PDF vẫn giữ nguyên. Escape hoặc Quay lại hủy. Chỉ response thành công mới thay bộ. Khi mất response, **Kết nối lại Queue Bridge** gửi lại cùng operation_id đã lưu; không bấm một thao tác hoàn tất mới.
- Khi hết record khả dụng: **Đã hết dữ liệu**. Record đang thuộc profile khác không được giành lại. Phiên đóng không tự hoàn tất; profile mở lại vẫn nhận assignment cũ.

## PDF Bridge chưa được cấp quyền

Chỉ dùng host có sẵn **`com.local.document_bridge`** và hợp đồng `request_pdf`. Không có thao tác ping được định nghĩa, vì vậy trạng thái ban đầu là **Chưa kiểm tra**; lần Generate đầu tiên mới xác nhận khả năng kết nối.

Nếu hiển thị **PDF Bridge chưa được cấp quyền**, gửi quản trị viên **Extension ID hiện trên workspace** và tên host trên; nhờ quản trị viên cấp quyền theo quy trình riêng của dịch vụ. Extension và bộ cài này không sửa allowlist, Native Messaging manifest, launcher hay cấu hình PDF. Sau khi quản trị viên xử lý, bấm Generate để thử lại. Mỗi lần bấm là request_id mới; lỗi giao tiếp có thể xảy ra sau khi dịch vụ đã làm việc, nên không có retry tự động.

### Adapter nhận hai file

Luồng chính trong service worker gọi `DocumentPdfBridge.requestPdfs(input)` qua **extension_adapter.js**. Chỉ **pdf-bridge-client.js** giao tiếp Native Messaging. Request vẫn là `{action:"request_pdf", request_id, input}`; không thêm action không có trong hợp đồng.

Hợp đồng công khai bổ sung do người dùng xác nhận ngày 17/10/2026: **input.email** được host nhận và giữ nguyên gồm dấu chấm/+alias. Extension luôn thêm email hiệu lực (mặc định hoặc đã áp dụng) vào input cùng sáu trường hiện có. Không lấy lại legacy email từ queue response hoặc file nguồn. Request không có endpoint mới và không sửa native host. Kiểm thử transport/host nhận thành công không phải kiểm tra nội dung PDF.

`complete.files` phải có đúng hai mục với `file_index:0, kind:"transcript"` và `file_index:1, kind:"enrollment_verification"`. Mỗi mục cung cấp `filename`, `pages` (lần lượt 4 và 1), `byte_count`, `chunk_count`, `sha256`; `content_type`/`contentType` nếu có phải là `application/pdf`. Tên file cũng chấp nhận `file_name` hoặc `fileName`. Các chunk có `request_id`, `file_index`, `chunk_index`, `chunk_count`, `data`. Có thể đến xen kẽ/ngược thứ tự, kể cả trước complete; mỗi file dùng map riêng. Giới hạn **mỗi file** 256 MiB/65.536 chunk, chỉ số bắt đầu từ 0.

Adapter trả `{files, transcript, enrollmentVerification, request_id, createdAt}`; mỗi file có `kind, filename, contentType, pages, sha256, bytes, blob` và metadata kỹ thuật. Kiểm tra độc lập số byte, số chunk và SHA-256 trước khi trả kết quả. Tên hai file phải khác nhau. Thiếu/trùng/sai request ID/chunk, sai hash/size/pages hoặc host ngắt kết nối trước khi trả kết quả đều hủy cả lượt. `requestPdf()` giữ tương thích response đơn cũ; nếu host trả cặp mới, hàm cũ chỉ trả Transcript **sau khi cả cặp đã hợp lệ**.

Hai Blob được lưu trong **một transaction IndexedDB** cùng owner/record/request ID. Nếu lưu file thứ hai lỗi, rollback file thứ nhất. Không persist Uint8Array/base64/input bên cạnh Blob; không đổi hoặc xóa lịch sử PDF cũ. Không đọc/parse nội dung PDF để đếm trang hoặc đối chiếu tên, Campus ID, ngày sinh, email, học kỳ. Số trang là metadata host; tính nhất quán nội dung cần người dùng/quản trị viên nghiệm thu riêng. Extension chỉ xác minh cả hai thuộc cùng input/request và record. Không có endpoint ngoài hợp đồng.

## Queue Bridge và dữ liệu

### Tự làm việc với file nguồn đã thay đổi

**Từ bản cập nhật 20/10/2026, Queue tự đồng bộ file nguồn hợp lệ trước mỗi request**, kể cả heartbeat. Không cần xác nhận hoặc chạy lệnh quản trị sau từng lần thay file. Đây là thay đổi theo yêu cầu người dùng; các lần xử lý thủ công bên dưới chỉ là lịch sử/công cụ quản trị tùy chọn.

- Thêm/xóa/sửa record, đổi thứ tự hoặc thay toàn bộ nguồn đều được nhập lại trong một transaction dưới khóa Queue/nguồn. Không viết lại nguồn khi đồng bộ; chỉ Hoàn tất hợp lệ mới xóa đúng block bằng atomic replace.
- Record khớp duy nhất sáu trường giữ nguyên ID/assignment/token dù đổi dòng trống, BOM, xuống dòng hoặc legacy email. Nếu có nhóm trùng sáu trường, chỉ giữ occurrence phân biệt được bằng raw hash duy nhất; occurrence mơ hồ được coi là record mới. Không đoán theo số dòng/vị trí.
- Record đã đổi sáu trường/bị xóa/mơ hồ mất assignment; record mới có ID AUTOINCREMENT mới. Mọi profile chỉ nhận một record khả dụng, theo thứ tự **file hiện tại**, không theo ID cũ. Không tái sử dụng ID để gắn nhầm PDF lịch sử. Nếu đưa lại dữ liệu từng hoàn tất vào nguồn, đó là dữ liệu khả dụng mới theo nguồn đang chọn.
- Heartbeat đối chiếu ID hiện tại, nhận lại bộ khi cần. Generate kiểm tra assignment với Queue ngay trước khi gửi PDF: bộ cũ hết hiệu lực thì chỉ cập nhật UI và nhắc kiểm tra/bấm Generate lại, không tự tạo PDF cho bộ thay thế. Email tùy chỉnh chỉ giữ khi assignment/record vẫn là bộ cũ.
- Hoàn tất từ capability cũ đã bị thu hồi **không xóa record mới**; backend ghi nhận operation đã hủy/nhận lại record hiện tại, retry cùng operation_id không xóa thêm. Nếu crash có intent pending rồi nguồn thay đổi khác hẳn, intent cũ bị hủy cùng transaction đồng bộ; không replay deletion vào file mới. Pending cũ đã superseded/mismatch ở extension được bỏ sau phản hồi backend, rồi claim lại, không tạo deletion khác.
- PDF lịch sử giữ nguyên; tên/PDF của bộ cũ không tự đổi thành của bộ mới. Record ID/token và source_order tách riêng trong SQLite; migration giữ ID/token đang có. Chỉ giữ kỹ thuật ID/client/token-hash cho assignment bị thu hồi và tổng số lượng sync cuối, không archive fields đã xóa.

**Nạp một lần:** tại **tất cả profile đang mở dùng extension này**, mở chrome://extensions → Reload GoLogin Student Workspace → mở lại workspace → Kết nối lại nếu còn thông báo cũ. Việc này đóng Native Queue port cũ để host mới được nạp; không cần cài lại host hoặc xóa SQLite/storage. Chỉ tải lại trang/thanh bên có thể giữ process host cũ. Sau lần Reload này, thay đổi nguồn hợp lệ tiếp theo tự đồng bộ qua request/heartbeat, không cần Reload sau mỗi lần sửa file.

**Giới hạn file đang ghi:** vẫn cần đúng cấu trúc nguồn 8 dòng/bộ (EOF cuối cho phép như mô tả dưới). File sai/truncated trả SOURCE_FORMAT, file bị khóa trả SOURCE_LOCKED, hoặc snapshot đổi trong transaction trả SOURCE_UPDATING; không ghi đè Queue bằng nội dung lỗi. Lưu xong rồi Kết nối lại, heartbeat cũng thử lại. Một file đang ghi dở nhưng tình cờ là nguồn hợp lệ không thể phân biệt với một lần xóa có chủ ý chỉ từ byte file: nên lưu qua file tạm + atomic replace hoặc hoàn tất việc lưu trước khi thao tác. Snapshot được khóa, kiểm tra lại hash/file identity trước commit; không vô hiệu hóa kiểm tra an toàn để báo thành công.

### Công cụ quản trị và lịch sử xử lý thủ công

Không xóa SQLite hoặc chỉ đổi meta.hash để bỏ lỗi. Công cụ **native-queue-host/reconcile_queue.py** chỉ dành cho quản trị sau khi đã đối chiếu và được phép chấp nhận **một record bị xóa bên ngoài**. Không được Native Messaging tự gọi. Nó yêu cầu hash nguồn/hash SQLite dự kiến, đúng record ID cần bỏ, danh sách ID được đổi raw hash và số assignment dự kiến; dùng khóa Queue + khóa nguồn + BEGIN IMMEDIATE. Chỉ cho đổi raw hash khi sáu trường/thứ tự còn lại khớp, không có record trùng gây mơ hồ hoặc operation pending. Xóa đúng row/assignment đã cho phép, giữ mọi assignment/token/profile/operation khác; không ghi nguồn, không tự claim kế tiếp. Audit tối thiểu chỉ IDs/hashes/count, không PII. Replay cùng audit không xóa thêm record. Bất kỳ sai khác ngoài kế hoạch đều dừng/rollback; đây không phải công cụ import/reset hoặc tự hợp nhất mọi thay đổi.

Ngày 17/10/2026 đã được người dùng cho phép bỏ STU-000005 thiếu khỏi nguồn, giữ 22 assignment khác; đã thực hiện thành công và đối chiếu hash/fields/foreign keys. STU-000018/000019 chỉ cập nhật raw hash sau xác minh sáu trường không đổi. Bấm Kết nối lại Queue Bridge nếu UI còn giữ lỗi; không cần cài lại. Các thay đổi ngoài khác cần đối chiếu/ủy quyền riêng, không chạy lại lệnh cũ với hash mới để ép đồng bộ.

**Thay toàn bộ nguồn:** công cụ có chế độ quản trị riêng `--replace-all`, cần người dùng/quản trị viên cho phép hủy mọi assignment cũ. Phải cung cấp chính xác source-hash, database-hash, expected-records và expected-assignments từ đối chiếu hiện tại; không chạy tự động hoặc thêm vào Native Messaging. Khóa Queue/nguồn và BEGIN IMMEDIATE, từ chối pending/staging/hash/count lệch, validate toàn bộ nguồn trước khi xóa; thay rows/assignments trong một transaction, giữ profiles và technical operations, không reset sqlite_sequence. ID mới luôn lớn hơn mọi ID đã dùng; ID/token cũ không xóa được record mới hoặc gắn nhầm với PDF lịch sử. Không ghi file nguồn, không tạo archive PII, chỉ audit hash/count/IDs. Replay cùng lần thay không xóa assignment mới. Ngày 18/10/2026 người dùng đã cho phép thay 9.828 record và hủy 23 assignment; ID mới từ STU-009865 đến STU-019692, PDF lịch sử giữ nguyên. Bấm Kết nối lại Queue Bridge để nhận bộ mới, không bấm Hoàn tất trên dữ liệu cũ. Nếu còn giao dịch Hoàn tất cũ được lưu ở extension, backend sẽ từ chối capability cũ; không reset toàn bộ storage/database để xử lý.

- Host: **`com.local.student_queue_bridge`**, chỉ stdio Native Messaging, không mở cổng mạng. Kiểm tra origin khớp chính xác duy nhất ID trong manifest. Launcher ban đầu fail closed; phải chạy script cài trước.
- Nguồn sản xuất duy nhất: `C:\New_folder\Code\python\Uzebekistan\Student_info.txt`. Định dạng UTF-8 (chấp nhận BOM), mỗi record có 7 dòng dữ liệu và dòng thứ 8 trống; riêng record cuối được phép kết thúc ngay tại EOF sau dòng legacy email, không cần dòng trống cuối. Các dấu phân cách ở giữa vẫn bắt buộc. Không tự thêm/sửa byte của nguồn. Legacy email không giải mã/hiển thị/sử dụng. Giữ byte của các record còn lại khi xóa. Chấp nhận tháng số hoặc tên/tháng viết tắt tiếng Anh; kiểm tra ngày hợp lệ.
- SQLite/state: `%LOCALAPPDATA%\GoLoginStudentWorkspace\QueueBridge\`. Không nằm cạnh unpacked extension. Các profile cùng tài khoản Windows chia sẻ hàng đợi này. WAL, busy_timeout 30 giây, foreign_keys, synchronous FULL, secure_delete; cấp phát dùng BEGIN IMMEDIATE và ràng buộc UNIQUE cho cả record/profile.
- Heartbeat 30 giây; lease **300 giây**, dài hơn timeout PDF. Nếu clone cùng client ID còn phiên đang hoạt động, backend trả IDENTITY_COLLISION trước khi trả fields. Extension đổi client ID đúng một lần trong phiên, yêu cầu lại; collision tiếp theo dừng. Session ID dùng `chrome.storage.session` từ Chromium 102. Nếu API này thiếu, session chỉ trong worker; worker restart có thể tạo session mới và kích hoạt collision, không bảo đảm nhận diện cả phiên browser trên bản cũ đó.
- Record ID tăng ổn định trong database. Hoàn tất xóa hàng records và assignment cũ, không có archive PII. Chỉ giữ ID/hash/operation kỹ thuật; checkpoint TRUNCATE loại WAL chứa bản cũ. Không tuyên bố xóa pháp chứng trên SSD/backup hệ điều hành.
- Khóa OS dùng chung giữa các host; khóa byte-range độc quyền trên file nguồn trong cập nhật; xác minh hash toàn file và từng block trước xóa. Ghi file staging tạm **`.Student_info.txt.student-queue.tmp`** cạnh nguồn để atomic replace cùng volume, fsync, rồi `ReplaceFileW` trên Windows. Staging chỉ chứa record còn lại; xóa file staging còn sót tại request tiếp theo dưới khóa. Đây là file phụ duy nhất tại thư mục nguồn, cần cho atomic replace; không quét thư mục đó.
- SQLite và file không có transaction chung: intent chỉ chứa ID/hash được commit trước atomic replace; request sau crash phục hồi bằng old_hash/new_hash rồi hoàn tất database/cấp tiếp một lần. Không trả trạng thái thành công ở giữa. Replay cũ sau khi đã hoàn tất bộ tiếp theo trả OPERATION_SUPERSEDED và không xóa thêm dữ liệu.
- **Nguồn hợp lệ thay đổi được tự đồng bộ** như phần trên. Writer bên ngoài cần hoàn tất/atomic-save; khóa và kiểm tra snapshot bảo vệ mỗi transaction. Không xóa database để “sửa lỗi”, vì sẽ mất assignment/idempotency. SOURCE_CHANGED chỉ còn là phát hiện snapshot/ánh xạ không khớp ở bước xóa, không phải chế độ cố định dừng mọi thay đổi file.
- chrome.storage.local chỉ giữ client ID, cờ collision và pending operation với IDs/token; không lưu sáu fields/email/PDF. Fields hiện tại chỉ trong RAM, không cache vào storage.session. PDF Blob và metadata lưu IndexedDB theo **owner client ID + record ID**. Khi clone bị đổi danh tính, không hiển thị PDF thuộc danh tính cũ; dữ liệu PDF đó không bị xóa. Sau hoàn tất, xóa fields khỏi state/UI; giữ lịch sử PDF theo yêu cầu.

## Gỡ đăng ký Queue Bridge

Chạy `scripts\uninstall-queue-host.ps1` (thêm cùng AdditionalRegistryRoots nếu đã dùng). Chỉ bỏ đăng ký của chính thư mục cài này; giữ SQLite, assignment và PDF, không chạm PDF Bridge. Không di chuyển/xóa extension khi Native Messaging đang chạy.

## Kiểm thử

Xem **TEST_RESULTS.md** cho kết quả thực tế, **tests/MANUAL_CHECKLIST.md** cho phần GoLogin/PDF thật chưa xác minh và **FILES.md** cho danh sách file chính xác.

```powershell
# Chỉ thư viện chuẩn Python + Node; luôn hash file thật trước/sau.
& .\tests\run-tests.ps1

# Có Playwright và Chromium hỗ trợ unpacked extension:
& .\tests\run-tests.ps1 -Browser -PlaywrightModule 'C:\duong-dan\node_modules\playwright' -ChromiumPath 'C:\duong-dan\chromium\chrome.exe'
```

Test Python dùng TemporaryDirectory và fixture tự tạo, không khởi tạo QueueStore với nguồn thật. Bộ test mặc định/browser dùng profile Chromium tạm và thay connectNative bằng cầu nối fixture trước khi mở workspace, không đăng ký host thật, không gọi PDF Bridge. Bytes kiểm thử là bytes mờ đục tùy ý cho kiểm tra truyền tải, không phải thuật toán/mẫu PDF. Profile test và fixture được dọn sau chạy; không ghi PDF vào thư mục sản phẩm. Không thu thập log/payload thật.

**tests/native-pdf.smoke.mjs** là kiểm thử riêng, chỉ chạy khi chủ động đặt `RUN_NATIVE_PDF_SMOKE=1` và các biến `PLAYWRIGHT_MODULE`/`CHROMIUM_PATH` như môi trường trên. Script gọi **host PDF thật** với dữ liệu giả trong Chromium cô lập, thay Queue bằng fixture; không claim/xóa dữ liệu thật, không đọc/mở/lưu PDF ra filesystem. Host có thể tạo đầu ra theo hành vi riêng của dịch vụ. Báo cáo chỉ chứa các kết quả kiểm tra kỹ thuật; không ghi tên file hoặc student fields. Script không nằm trong runner mặc định. Kết quả thực tế ngày 17/10/2026 nằm đầu TEST_RESULTS.md.

Tài liệu API đối chiếu: [Native Messaging](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging), [Storage](https://developer.chrome.com/docs/extensions/reference/api/storage), [Service worker lifecycle](https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle), [Playwright extensions](https://playwright.dev/docs/chrome-extensions), [CDP Extensions.triggerAction](https://github.com/ChromeDevTools/devtools-protocol/blob/master/pdl/domains/Extensions.pdl).

API cho cập nhật thanh bên: [Side Panel](https://developer.chrome.com/docs/extensions/reference/api/sidePanel), [activeTab](https://developer.chrome.com/docs/extensions/develop/concepts/activeTab), [Scripting](https://developer.chrome.com/docs/extensions/reference/api/scripting), [Downloads.show](https://developer.chrome.com/docs/extensions/reference/api/downloads#method-show).

Hiển thị helper phía trên lớp phủ: [HTMLElement.showPopover](https://developer.mozilla.org/en-US/docs/Web/API/HTMLElement/showPopover).
