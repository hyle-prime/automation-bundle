# Kết quả kiểm thử · 18/10/2026 (Asia/Saigon)

## Cập nhật mới nhất: chấp nhận toàn bộ nguồn mới có ủy quyền

Đối chiếu readonly dưới khóa cho SOURCE_CHANGED mới: nguồn và SQLite cùng 9.828 record, nhưng không còn bản ghi khớp đủ sáu fields; mọi first_name/last_name đều khác, cả 23 assignment bị ảnh hưởng, pending=0. Không thể áp dụng cơ chế chấp nhận một deletion của ngày trước. Người dùng xác nhận **dùng file mới, thay hàng đợi và hủy 23 assignment cũ, giữ PDF lịch sử** trước mọi thay đổi.

Đã bổ sung replace_queue/--replace-all vào công cụ quản trị reconcile_queue.py, không thay native public dispatch. Kiểm tra hash nguồn `d1a598a1eb57dff9db6daa3b479bcfaa5eb7311cdb1e8950861b8de91d10ecb8`, hash SQLite trước `adb07c97926a2bfe0ad3ffc25d5f5d21c24543ee423e03eba5c686e7db8819ea`, 9.828 record/23 assignment/pending=0 và không có staging; dưới khóa Queue+nguồn/BEGIN IMMEDIATE, thay records/assignments trong một commit, giữ profiles/operations, không reset AUTOINCREMENT, kiểm định nguồn lại trước commit. Không ghi nguồn, không tự claim/complete, không tạo backup/archive PII. Audit chỉ kỹ thuật.

**Áp dụng thật thành công:** xóa 9.828 record cũ, hủy đúng 23 assignment; import 9.828 record mới. Previous max ID=9864; IDs mới **STU-009865–STU-019692**, assignment tại commit=0. Không sửa hoặc đọc PDF lịch sử/triển khai host PDF. Kiểm định độc lập readonly sau commit: tracked hash = source, toàn bộ raw hashes/fields/order khớp, không còn ID/assignment cũ, pending=0, foreign_key_check/quick_check PASS. Assignment đã thành **1** sau mở khóa do hoạt động request mới; không phải công cụ tự claim. Không khẳng định mọi màn hình profile đã hiển thị record mới; người dùng bấm Kết nối lại nếu cần.

**29/29 Queue + 43/43 JavaScript PASS, runner exit 0.** Bốn test replacement mới: ID tăng + profiles/operations giữ + stale capability/operation không xóa record mới + replay không reset assignment mới; từ chối sai hash/count; rollback rows/assignment/sequence khi lỗi trước commit; chặn pending completion/staging. Claim/delete test chỉ dùng TemporaryDirectory fixture. Nguồn thật chỉ hash trong runner, trước/sau giống nhau `D1A598A1EB57DFF9DB6DAA3B479BCFAA5EB7311CDB1E8950861B8DE91D10ECB8`; việc thay SQLite thật là thao tác quản trị đã được người dùng cho phép, không phải test destructive trên nguồn. Browser suite không chạy lại vì UI không đổi. Không PDF/DOCX/database/pyc/temp trong extension, 36 file giữ nguyên. Không dùng subagent theo giới hạn riêng tác vụ.

File sửa: native-queue-host/reconcile_queue.py, tests/test_queue.py, README.md, SECURITY_BOUNDARY.md, TEST_RESULTS.md. Không đổi version 1.0.0/ID/quyền hoặc extension lân cận. Cho phép lần này không áp dụng cho sự thay đổi nguồn tương lai.

## Cập nhật trước: đối chiếu và đồng bộ SOURCE_CHANGED có ủy quyền

Đối chiếu chỉ đọc ban đầu: file nguồn 9.830 record, SQLite 9.831, 23 assignment, 0 operation pending. STU-000005 đang được phân công nhưng thiếu khỏi nguồn; các record còn lại giữ thứ tự/sáu trường, không trùng fields; raw hash STU-000018/000019 khác nhưng sáu fields không đổi. Người dùng **xác nhận chấp nhận xóa STU-000005, bỏ assignment đó và giữ 22 assignment còn lại** trước mọi thay đổi.

Đã thêm native-queue-host/reconcile_queue.py, không gắn vào Native Messaging. Đã chạy dưới khóa độc quyền Queue/nguồn và BEGIN IMMEDIATE với hash nguồn `99b7bf7c3d28b7eb58d23034c41d6ee4b4ed9e57e16245b6251ff0a2c33e51c1`, hash SQLite trước `a0a6dba7e8518dfa32daed0b0f6c79b3dc285ffd86ced85fba55f04945050bb4`, deleted ID 5, changed hash IDs 18/19 và expected assignments 23. Kiểm tra lại toàn bộ fields/order/hash/uniqueness và không có pending trước commit. **Thành công:** xóa đúng row/assignment STU-000005, 9.830 records; giữ 22 assignment khác byte-for-byte client/record/token; profiles/operations không đổi; audit không PII; không viết Student_info.txt, không tự claim/complete record kế tiếp.

Kiểm định độc lập sau commit chỉ đọc: hash tracking = nguồn, tất cả raw hash và sáu fields khớp thứ tự, STU-000005/assignment không còn, 0 pending, foreign_key_check và quick_check PASS. **Tổng assignment tại kiểm định sau đã là 23**, cao hơn 22 tại commit: có hoạt động cấp phát mới sau khi mở khóa; không tuyên bố số assignment giữ nguyên 22 trong suốt phiên. Không ghi lại ID client/token/fields ra báo cáo.

Test fixture: **25/25 Queue** (thêm 4 test reconciliation: giữ assignment/source + replay, từ chối sai hash/ID/fields/count, rollback trước commit, chặn pending completion) và **43/43 JavaScript** PASS, runner exit 0. Hash nguồn thật trước/sau runner không đổi `99B7BF7C3D28B7EB58D23034C41D6EE4B4ED9E57E16245B6251FF0A2C33E51C1`. Không thử destructive claim/delete trên nguồn thật; thao tác quản trị thật chỉ là xóa row đã được người dùng cho phép và đối chiếu readonly. Không gọi/đọc/sửa PDF host; không chạy lại browser suite vì UI không thay đổi. Chưa trực tiếp xác minh màn hình GPM nhưng state Queue không còn lệch nguồn tại mốc kiểm định; UI có thể cần Kết nối lại.

File thêm: native-queue-host/reconcile_queue.py. File sửa: tests/test_queue.py, README.md, SECURITY_BOUNDARY.md, TEST_RESULTS.md, FILES.md. Tổng sản phẩm 36 file; không PDF/DOCX/database/pyc/temp trong sản phẩm, không sửa extension lân cận. Không dùng subagent theo giới hạn riêng tác vụ.

## Cập nhật trước: chỉnh email cho lần Generate tiếp theo

Người dùng đã xác nhận hợp đồng công khai host com.local.document_bridge nhận **input.email**, giữ nguyên gồm dấu chấm/+alias. Đã thêm Sửa email/Áp dụng/Hủy/Dùng email mặc định ngay tại trường Email. Chỉ sửa trường email cho bộ hiện tại; sáu trường còn lại chỉ đọc. Worker truyền giá trị đã áp dụng vào request chung cho hai PDF, không normalize/lowercase/strip alias. Email sai báo tại ô; worker validate lại, kiểm tra record ID/email trước đó và BUSY để không đổi nhầm, không ghi đè từ tab khác hoặc sửa trong lúc Generate. Email hiệu lực chia sẻ qua worker RAM, không persist override vào source/queue/storage/IDB metadata. Bộ mới mất override; PDF cũ giữ nguyên. Reload UI cùng worker giữ email, khởi động lại worker/extension sẽ reset mặc định.

**Runner đầy đủ, exit code 0:** 21/21 Queue + 43/43 JavaScript + 25/25 nhóm Chromium workspace + 28/28 nhóm side panel/attachment đều PASS. Kiểm tra email có dấu chấm/+alias/chữ hoa nguyên vẹn đến Native request, Copy đúng, Copy6 vẫn không email, invalid/CRLF/oversize bị chặn, Hủy/Escape, reset mặc định, sync hai tab, conflict không ghi đè, reload UI/reclaim cùng record giữ email, trong Generate khóa sửa và worker trả BUSY, hoàn tất fixture bộ mới về mặc định/draft rỗng, storage local/session/IDB không thêm email/input. Không console/page errors. Layout 900 px đã xem ảnh, sidebar 320/400 px không tràn ngang.

**Native host thật với email giả tùy chỉnh:** một lượt trong Chromium cô lập cùng extension ID, đi qua UI Sửa email → Áp dụng → Generate; báo cáo `emailSentUnchanged:true`. Nhận hai Blob, byte_count/SHA-256 riêng hợp lệ, cùng record/request ID, khác tên, pages host khai báo 4/1, hai thẻ UI. Không đọc/parse/mở PDF, không xem nguồn/template/config/manifest/process/log/filesystem host. **Chưa xác minh email bên trong nội dung PDF** hoặc reload/nghiệm thu GPM thật; hợp đồng email dựa vào xác nhận người dùng, kiểm thử thật chứng minh host trả thành công với input này, không chứng minh nội dung đã được đọc.

Nguồn thật SHA-256 trước/sau runner: `06103994E82DA814904F521BECD4AE6146EE0F675C3F8F1486147F19F86182F6` không đổi. Không claim/delete nguồn thật. Không PDF/DOCX/database/pyc/temp trong sản phẩm, tổng giữ 35 file. File sửa: core.js, service-worker.js, workspace.js, workspace.css, tests/extension.test.mjs, tests/browser.test.mjs, tests/native-pdf.smoke.mjs, README.md, SECURITY_BOUNDARY.md, tests/MANUAL_CHECKLIST.md, TEST_RESULTS.md. Không thêm quyền/version/ID, không sửa Queue/PDF host hoặc extension lân cận. Không dùng subagent theo giới hạn riêng tác vụ.

## Cập nhật trước: chọn một hoặc cả hai PDF để đưa lên trang một lần

Đã sửa trực tiếp thư mục sản phẩm hiện có, version 1.0.0 và ID lobomkiobipjkcmlmnafkdlpmidlhmmk giữ nguyên. Không thêm quyền, không sửa extension lân cận hoặc Queue/PDF host.

- Checkbox trên từng thẻ chọn Transcript, Enrollment Verification hoặc cả hai; cặp mới nhất chọn sẵn cả hai. Nút nhóm hiển thị số lượng, khóa khi không chọn. Chọn file từ lượt khác tự bỏ lựa chọn trước. Giữ thao tác đưa riêng từng file.
- Worker nhận place_pdfs với 1–2 ID, kiểm tra tất cả quyền sở hữu và cùng record/request ID/hai loại khi chọn cả hai. Một helper, một documentId, hai luồng chunk riêng, một finish chung. Cả nhóm đủ mới cho chọn ô upload.
- Ô multiple nhận cả FileList bằng một lần bấm, một cặp input/change; ô đơn từ chối cả nhóm và không phát sự kiện/gắn một phần. File sẵn có không bị ghi đè; không sửa multiple/accept, không tự Submit.
- attachmentBusy phát cho mọi workspace; Generate/Hoàn tất/lựa chọn khóa khi chuyển, chặn request trùng. Capability attachmentProtocolVersion:2 ngăn UI dùng tính năng nhóm với worker cũ. Lỗi/chunk thiếu hủy buffer của cả nhóm; exact-document fallback/replay giữ riêng từng file.

**Kết quả thực tế trong runner đầy đủ cuối, exit code 0:** 21/21 Queue, 41/41 JavaScript, 22/22 nhóm workspace và 28/28 nhóm side panel/attachment đều PASS. Đã thêm test giữ-transfer/chống bấm trùng; fixture chờ đến chunk trước khi release để tránh race trong phép thử. Chromium cô lập, website và bytes fixture; không gọi host PDF thật hoặc claim/delete nguồn thật trong cập nhật này. JavaScript syntax/manifest/path/version và kiểm tra không có artifact sinh ra trong sản phẩm đều PASS.

Các lượt end-to-end đã xác minh riêng Transcript, riêng Enrollment bằng Space bàn phím, bỏ hết lựa chọn, chọn cả hai (400.000 + 120.000 byte), từ chối ô đơn, nhận cả hai trong một lần click ô multiple với đúng input/change một lần, giữ file cũ, Escape dọn helper, lỗi file thứ hai không gắn một phần, mất ack file thứ hai không trộn/trùng bytes, request đồng thời trả BUSY và khóa UI, từ chối ghép request cũ/mới. Layout 320/400 px và 900 px không tràn ngang; đã xem ảnh ready 900 px. Console/page errors trống.

Hash nguồn thật ngay trước/sau runner: `CCB5DD6B7E59EFA4E99864A7F37EC69226FDEF3D03A478B3061CE8A1A2A059A8` ở cả hai mốc. Khác các mốc lịch sử; chỉ xác nhận không đổi trong khoảng kiểm thử, không hoàn nguyên hoặc điều tra nguồn ngoài phạm vi. Không có PDF/DOCX/database/pyc/temp trong sản phẩm; 35 file giữ nguyên. File sửa trong lượt này: core.js, service-worker.js, page-attachment.js, workspace.html, workspace.js, workspace.css, tests/extension.test.mjs, tests/browser-attachment.test.mjs, README.md, SECURITY_BOUNDARY.md, TEST_RESULTS.md, tests/MANUAL_CHECKLIST.md.

Chưa reload/nghiệm thu luồng upload nhóm trên profile GPM/website thật. Website phải có ô input file hỗ trợ multiple nếu muốn nhận cả hai cùng lúc; hai ô riêng hoặc trang không nhận input/change lập trình có thể vẫn cần đưa từng file/chọn thủ công. Không coi fixture là bằng chứng server thật đã nhận. Không dùng subagent theo giới hạn riêng tác vụ.

## Cập nhật trước: Generate báo sẵn sàng nhưng chỉ thấy một file

Người dùng xác nhận nút chuyển ĐANG TẠO PDF rồi Sẵn sàng, nhưng chỉ thấy một mục. Chưa xác minh được service worker trên profile thật: GPM profiles tiếp tục trả request_failed / retryAllowed:false. UI mới và PDF cũ trong ảnh không chứng minh phần chạy nền đã cập nhật. **Phần chạy nền cũ là giả thuyết, chưa phải nguyên nhân đã được xác nhận trên GPM.** Không thay đổi host/allowlist hoặc đọc nội dung PDF để điều tra.

Sau khi nạp bản kiểm tra mới, người dùng đã xác nhận trực tiếp thấy **Chế độ 2 PDF đã sẵn sàng.** trên profile thật. Đây là bằng chứng UI nhận capability hai-file từ worker; chưa phải bằng chứng lượt Generate mới đã lưu đủ hai file. Đã yêu cầu kiểm tra kết quả ngay dưới Generate của một lượt sau xác nhận này.

Đã thêm xác nhận giao thức hai file giữa UI và worker: worker gửi pdfProtocolVersion:2 / workerBuild:pdf-pair-20261017-r2. Khi thiếu xác nhận, UI khóa Generate và hiện cảnh báo/nút Nạp lại extension ngay dưới các nút, gọi runtime.reload() mà không xóa storage. Sau khi tạo, thông báo riêng ngay tại Generate phân biệt đang nhận, đã lưu đủ hai file và lỗi có mã; không suy luận thành công từ file cũ đang hiển thị. Metadata kết quả chỉ ở RAM, không thêm student fields/base64 vào log/storage. Không thay đổi version/ID/quyền hoặc quy trình Native Messaging.

Kiểm thử fixture toàn bộ, exit code 0: **21/21 Queue, 38/38 JavaScript, 22/22 nhóm Chromium workspace, 18/18 nhóm side panel/attachment đều PASS**. Hai regression mới: (1) giả lập UI mới kết nối worker cũ bằng cách bỏ capability ở cả port và sendMessage; Generate bị khóa, không gửi request PDF, nút reload gọi đúng API (stub để không nối queue thật); (2) host trả response đơn thì UI hiển thị PDF_PAIR_REQUIRED ngay cạnh Generate, phase là pdf_bridge_error, không lưu thêm file hoặc báo ready. Luồng bình thường vẫn lưu hai cặp/bốn file và hiện thông báo đã lưu đủ hai PDF. Đã xem ảnh ready 900 px, hai thẻ + thông báo rõ, không tràn ngang.

SHA-256 nguồn thật trước/sau vòng fixture: `3DD11E2F18FDBB66EC71B2EC8E78A2A49546F842DEB667531F7FD49C0486E389` ở cả hai mốc. Không claim/delete nguồn thật. Native host thật không được gọi lại trong thay đổi chẩn đoán này; lần kiểm tra host thật trước đó bên dưới vẫn là bằng chứng riêng cho luồng hai-file, không chứng minh đã sửa xong profile GPM hiện tại. Chưa reload/nghiệm thu GPM thực tế. Không có subagent theo giới hạn riêng của tác vụ.

File sửa: core.js, service-worker.js, workspace.html, workspace.js, workspace.css, tests/pdf-pair.test.mjs, tests/browser.test.mjs, README.md, TEST_RESULTS.md, tests/MANUAL_CHECKLIST.md. Không thêm file sản phẩm; tổng vẫn 35.

## Cập nhật trước: nhận đủ hai PDF qua adapter

Đã sửa **đúng thư mục extension** do người dùng xác nhận đang dùng trong GPM: `C:\Users\HuyHaySuy\Downloads\gologin-ui-automation\extensions\gologin-student-workspace-v1.0.0`. Giữ tên/version 1.0.0/ID `lobomkiobipjkcmlmnafkdlpmidlhmmk`, không thêm quyền, không sửa extension lân cận hoặc Queue/PDF host.

- Thêm extension_adapter.js; service worker gọi DocumentPdfBridge.requestPdfs(input), giữ requestPdf() tương thích. Một request/input snapshot cho cả cặp; action public vẫn request_pdf.
- Hai map chunk độc lập theo file_index; bắt buộc metadata byte_count/chunk_count/SHA-256 cho từng file. Lỗi/mất một file/ngắt kết nối hủy cả lượt. Kiểm tra pages host khai báo đúng 4/1 và tên file khác nhau.
- Ghi hai Blob một transaction IndexedDB cùng owner/record/request ID; không thêm input/student fields/Uint8Array/base64 vào storage. Mặc định hiện cả cặp mới nhất; lịch sử đơn cũ tương thích. Mỗi thẻ dùng được các thao tác hiện có.

**Kết quả chạy thực tế, exit code 0:**

| Bộ kiểm thử | Kết quả |
|---|---|
| Python Queue unit/integration | 21/21 PASS; fixture tạm, không claim/delete nguồn thật |
| JavaScript unit/transport/state | 36/36 PASS (25 cũ + 11 kiểm thử cặp) |
| Chromium workspace end-to-end, native ports fixture | 20/20 nhóm PASS |
| Chromium side panel/page attachment | 18/18 nhóm PASS |
| Native PDF host **thật**, input giả, profile Chromium cô lập | PASS: một request, hai Blob, hai tên khác nhau, cùng record/request ID, byte count/SHA-256 từng file hợp lệ, host khai báo pages [4,1], hai thẻ UI, không console/page errors |

Kiểm thử mới bao gồm xen kẽ/ngược thứ tự/chunk trước complete; trộn payload bị SHA phát hiện; thiếu/trùng chunk, sai request/file index/count/encoding; thiếu metadata, hash/size/pages sai; disconnect cả khi đang hash; timeout/busy; requestPdf cũ và mới; Generate hai lần giữ record/lưu bốn file; mặc định hai thẻ/lịch sử bốn thẻ; hash file thứ hai sai không lưu thêm file nào; lỗi lưu mục thứ hai rollback mục thứ nhất trong IndexedDB. Đã xem ảnh UI fixture 900 px, hai thẻ rõ ràng, không tràn ngang. Browser test đã cố định fixture mất kết nối đến khi retry thủ công để heartbeat phục hồi tự động không gây race cho phép kiểm tra này; hành vi heartbeat sản phẩm không thay đổi.

Native smoke (`tests/native-pdf.smoke.mjs`, opt-in RUN_NATIVE_PDF_SMOKE=1) chỉ gọi hợp đồng công khai com.local.document_bridge qua adapter/service worker, không đọc manifest/config/source/process/log/filesystem của host, không mở/parse/đọc nội dung PDF. Dữ liệu input giả được cấp bởi Queue fixture; không truy cập queue sản xuất. Blob được giữ trong IndexedDB profile thử nghiệm rồi profile tạm được dọn, không ghi PDF vào thư mục sản phẩm. Báo cáo chỉ có booleans/kind/pages/count và extension ID, không tên file hoặc thông tin sinh viên. Host thật không bị sửa.

**Giới hạn:** pages [4,1] là metadata host, không phải kết quả đếm trang trong PDF. Chưa đối chiếu tên/Campus ID/ngày sinh/email/học kỳ bên trong hai tài liệu; làm vậy sẽ vi phạm ranh giới không đọc/parse PDF. Liên kết input/record/request và SHA đúng đã được kiểm tra, không suy ra việc đã kiểm tra nội dung. Công cụ GPM trả request_failed, retryAllowed:false khi liệt kê profile; người dùng đã xác nhận thư mục/ID nhưng chưa thể reload service worker trên profile GPM hiện tại. Cần mở chrome://extensions tại profile đó và bấm Reload; không xóa/cài lại hoặc reset storage. Load unpacked/worker mới và host thật đã chạy trong Chromium 149.0.7827.55 cô lập, không được coi là đã reload/nghiệm thu GoLogin/GPM thật.

Hash Student_info.txt ngay trước và sau **các vòng runner** trong cập nhật này giống nhau:

```text
3DD11E2F18FDBB66EC71B2EC8E78A2A49546F842DEB667531F7FD49C0486E389
```

Hash này khác các mốc lịch sử ngày trước; không điều tra/hoàn nguyên nguồn đang được dùng. Chỉ khẳng định nguồn không đổi trong các khoảng kiểm thử đã hash. Không có log PII/PDF/base64, không output PDF/source fixture/SQLite/pyc/temp trong sản phẩm. Không dùng subagent theo yêu cầu riêng của tác vụ.

Các phần bên dưới là **lịch sử**; các số lượng/hành vi/chưa thực hiện ở những mốc cũ không thay thế kết quả cập nhật ở trên.

## Cập nhật trước: Đưa lên trang không hiện thẻ / thông báo bị khuất

Ảnh và phản hồi người dùng xác nhận đang ở tab upload, nhận thông báo chung “Không chuyển được file sang trang…”. Chưa xác định chính xác bước lỗi trên GoLogin thực tế vì bản cũ gộp nhiều lỗi; không tuyên bố đã tái hiện hoặc khắc phục dứt điểm trên phiên thật.

Đã sửa trực tiếp:

- Tiến trình, thành công hoặc mã lỗi hiện ngay dưới các nút của PDF đang bấm; vùng này tự cuộn vào tầm nhìn. Không còn phải tìm notice trên cùng. Nút có trạng thái Đang đưa… và khôi phục sau lỗi.
- Tách lỗi chèn mã, document ID thiếu, thẻ bị ẩn/gỡ, trang đổi, chunk/size và Blob. Chỉ hiện mã whitelist/cách xử lý, không log payload/lỗi thô.
- Khi tabs.sendMessage không có xác nhận, dùng executeScript dự phòng ghim vào đúng documentId ban đầu trong isolated world. Chunk replay giống hệt chunk vừa nhận chỉ được ack, không cộng byte lần hai; dừng khi document cũ không còn.
- Helper dùng popover manual khi trình duyệt hỗ trợ và style inline riêng để tránh CSS/lớp phủ che; kiểm tra visibility của chính helper trước báo thành công. Không gỡ/sửa overlay của website, không tăng quyền.
- Giữ version/ID/thư mục, lịch sử PDF và toàn bộ Native Messaging không đổi trong cập nhật này. Không truy cập triển khai PDF, không đọc/parse PDF.

**Kiểm thử cuối: 21/21 Queue Bridge + 25/25 JavaScript + 18/18 nhóm workspace + 18/18 nhóm attachment, đều PASS.** Chromium 149 cô lập, trang/bytes fixture. Đã thử file 450.000 byte qua nhiều chunk, mất receiver, mất ack sau chunk được xử lý, CSS cố ẩn helper và overlay z-index tối đa, mã lỗi tại chỗ khi thanh bên đã cuộn. Đã xem ảnh giao diện thông báo lỗi ở 400 px. JS syntax PASS. Chưa nghiệm thu lại GoLogin/website thật; lưu file/mở Explorer vẫn stub.

Hash nguồn thật ngay trước và sau vòng test đầy đủ: `6B3DAB1CCC141332A2B399B2F9B7A16C511E3A071D719142B6EEB81403F813CD` ở cả hai mốc. Không claim/complete nguồn thật để test và không tự hoàn nguyên các thay đổi ngoài phiên test.

Nạp bản sửa: chrome://extensions → Reload GoLogin Student Workspace → quay lại tab upload → bấm icon extension trên thanh công cụ browser → Đưa lên trang với PDF đã lưu. Nếu vẫn không có thẻ, gửi mã ATTACH_... ngay dưới nút; không gửi PDF/base64/thông tin sinh viên.

File sửa trong cập nhật này: core.js, page-attachment.js, workspace.js, workspace.css, tests/extension.test.mjs, tests/browser-attachment.test.mjs, README.md, SECURITY_BOUNDARY.md, tests/MANUAL_CHECKLIST.md, TEST_RESULTS.md. Tổng file sản phẩm vẫn 32.

Các phần dưới là lịch sử ở các mốc trước.

## Cập nhật trước: thanh bên và gắn PDF vào trang

Giữ tên/version 1.0.0, thư mục cài đặt và Extension ID `lobomkiobipjkcmlmnafkdlpmidlhmmk`.

- **21/21** test Queue Bridge, **21/21** JavaScript, **18/18** nhóm workspace Chromium: PASS.
- **13/13** nhóm side panel/page attachment Chromium: PASS, gồm action icon thật mở thanh bên không điều hướng website, không tạo tab mới, bấm lại không claim thêm, giao diện 320/400 px, chuyển Blob đúng owner thành File opaque, bỏ qua click giả, gắn vào đúng input do người dùng chọn, accept/input/change, không ghi đè file đã có, Enter, Escape/×, và chặn PDF owner khác.
- Lưu & mở thư mục: PASS kiểm tra gọi downloads.download(saveAs:true), chỉ reveal đúng ID sau state complete. Phần hộp thoại lưu/Explorer được stub, không mở Explorer hoặc tạo PDF thật trong test.
- Kéo chuột thật từ thẻ HTML chứa File tạo bằng JavaScript vào drop target trong Chromium **149.0.7827.55** cho kết quả **0 file**. Đây là giới hạn đã quan sát, không báo pass upload kéo Blob. Thay bằng Chọn ô tải lên hoặc lưu file thật rồi kéo từ Explorer. Payload DownloadURL vẫn giữ cho các đích hỗ trợ; kiểm tra payload không chứng minh upload.
- Không gọi PDF Bridge thật, không đọc/parse tài liệu PDF hoặc vùng bảo vệ; dữ liệu kiểm thử là bytes fixture tùy ý. Không claim/complete nguồn thật và không thay đổi Queue Bridge trong cập nhật này.
- Hash nguồn ngay trước/sau vòng test đầy đủ cập nhật: `E7FBC40DD9B4E3E792CAD4463013DBBA88B6EB6D4DA94685CAF0342874DB6F65` ở cả hai mốc. Khác các hash lịch sử ghi bên dưới; không suy luận nguyên nhân, không hoàn nguyên hoặc sửa nguồn.
- Sau vòng đầy đủ, test riêng được bổ sung Enter/đóng helper và kiểm tra 320 px: đã chạy lại 13 nhóm, PASS. Không thay đổi production code sau vòng đầy đủ.
- JS syntax: PASS cho mọi module. Giao diện 400 px đã được xem bằng ảnh; kiểm tra overflow 320/400 px bằng layout thật. Không console/pageerror trên trang fixture.

Phạm vi quyền mới được người dùng yêu cầu cho hiển thị/gắn file: sidePanel, activeTab, scripting. Không host_permissions, all_urls, content_scripts tự động. activeTab được cấp bằng bấm icon; helper chỉ chạy khi chọn Đưa lên trang, chỉ kiểm tra input gần phần tử người dùng click, ghim mọi chunk vào đúng documentId, tự dọn sau 2 phút/đóng/navigation. Không tự submit form; website có thể tự upload khi nhận input/change theo thao tác gắn file. Xem README và SECURITY_BOUNDARY.

**Chưa nghiệm thu GoLogin thực**, trang upload thực, iframe khác nguồn hoặc website chỉ chấp nhận sự kiện trusted. PDF Bridge/allowlist không được thay đổi. Tài liệu nghiệm thu trong tests/MANUAL_CHECKLIST.md.

### Các file thay đổi trong cập nhật này

- Thêm: `page-attachment.js`, `tests/browser-attachment.test.mjs`.
- Sửa: `manifest.json`, `service-worker.js`, `db.js`, `workspace.html`, `workspace.js`, `workspace.css`, `tests/extension.test.mjs`, `tests/browser.test.mjs`, `tests/run-tests.ps1`, `tests/MANUAL_CHECKLIST.md`, `README.md`, `SECURITY_BOUNDARY.md`, `TEST_RESULTS.md`, `FILES.md`.

Phần bên dưới là lịch sử kiểm thử của các mốc trước; kết quả/quyền/hành vi hiện tại dùng cập nhật mới nhất ở trên.

## Kết quả ban đầu trước các cập nhật

- **18/18** unit/integration Python Queue Bridge: PASS.
- **18/18** kiểm thử JavaScript/transport/state: PASS.
- **18/18** nhóm kiểm tra UI trong **Chromium 149.0.7827.55**, profile tạm: PASS.
- JavaScript syntax và PowerShell parser cho installer/uninstaller/runner: PASS.
- Load unpacked trực tiếp từ thư mục sản phẩm: PASS. Manifest V3, đúng tên/version và năm quyền đã yêu cầu.
- Extension ID quan sát: **`lobomkiobipjkcmlmnafkdlpmidlhmmk`**.
- Đã xem ảnh giao diện ready tại **900 px**, không tràn ngang; empty state/reload cũng được kiểm tra.
- Không có PDF, DOCX, database, pyc, source fixture hoặc file tạm sinh ra trong thư mục sản phẩm. Dữ liệu fixture được tạo tại TemporaryDirectory và dọn sau test.

Lệnh chạy cuối (exit code 0):

```powershell
& .\tests\run-tests.ps1 -Browser `
  -PlaywrightModule 'C:\Users\HuyHaySuy\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\node_modules\playwright' `
  -ChromiumPath 'C:\Users\HuyHaySuy\AppData\Local\ms-playwright\chromium-1228\chrome-win64\chrome.exe'
```

## Đối chiếu 15 yêu cầu kiểm thử

| # | Yêu cầu | Kết quả và phạm vi thực tế |
|---|---|---|
| 1 | Manifest/load unpacked | PASS trong Chromium thật, load chính thư mục đích; chưa load GoLogin. |
| 2 | Icon một workspace | PASS, kích hoạt action thật ba lần bằng CDP Extensions.triggerAction; chỉ một tab, có xử lý pendingUrl và focus. |
| 3 | Copy từng trường | PASS, đọc clipboard thật của môi trường test cho cả 7 trường; nhãn thành công và tự khôi phục; fallback giữ selection. |
| 4 | Copy 6 dòng | PASS, đúng sáu giá trị/thứ tự, không email; chuẩn hóa CRLF Windows khi đối chiếu. |
| 5 | Nhiều client không trùng | PASS, 18 request qua 6 process với 12 record: 12 ID khác nhau, 6 empty. |
| 6 | Một profile/hai tab | PASS, hai workspace Chromium cùng assignment, chỉ một claim; test backend 8 request/4 process cùng profile chỉ một token. |
| 7 | Identity collision | PASS backend không trả record khi collision; lease/heartbeat; UI đổi ID một lần, bỏ pending capability của danh tính cũ, collision tiếp che dữ liệu/dừng; PDF theo owner không lộ sau reset. |
| 8 | Generate hai lần | PASS với transport fixture: hai request_id khác nhau, hai Blob lưu IDB, record giữ nguyên; hai nút khóa và tab thứ hai không submit trùng. Không gọi dịch vụ PDF thật. |
| 9 | PDF mới nhất/lịch sử | PASS UI/IndexedDB; mặc định một mục, toggle hai mục, reload giữ lịch sử của owner. |
| 10 | Complete đúng một/cấp tiếp | PASS backend fixture và UI transport fixture; chỉ sau response thành công mới hiển thị bộ tiếp; Cancel/Escape không xóa; PDF vẫn giữ. |
| 11 | Retry cùng operation_id | PASS 6 complete đồng thời cùng ID, replay sau mất response, replay sau browser session mới hết lease; replay quá cũ không xóa thêm record. |
| 12 | Empty | PASS backend và UI khi hoàn tất record cuối; nút hành động khóa. |
| 13 | PDF lỗi/quyền | PASS bằng disconnect fixture: UI “PDF Bridge chưa được cấp quyền” kèm đúng ID; cho retry thủ công. Host thật/allowlist thật chưa được kiểm tra hoặc sửa. |
| 14 | Fixture và hash thật | PASS trong vòng kiểm thử cuối: hash ngay trước/sau giống nhau. **Có sai khác với hash đầu phiên**, ghi đầy đủ bên dưới. |
| 15 | Không log dữ liệu | PASS: không console statements trong module sản xuất, không page console/pageerror trong run cuối; host stdio chỉ protocol, stderr trống trong test; không log PII thật, secret hoặc PDF/base64. Public key manifest là khóa công khai. |

Ngoài ra: thiếu/trùng chunk, request ID sai, index/count/base64 sai, size/SHA mismatch, timeout tuyệt đối, disconnect và bounded retry; crash recovery sau intent, sau atomic replace, sau SQLite commit; hash file bị đổi bên ngoài; BOM/CRLF/record trùng nội dung; xác minh origin Native Messaging và framing stdio. Các test chỉ dùng bytes opaque tùy ý, không tạo, đọc hoặc parse tài liệu PDF.

Mở/Tải xuống/Copy tên file và drag được kiểm tra ở mức UI gọi API với Blob URL/filename/DownloadURL. **Lưu file thật và trình xem PDF thật được stub** để không đọc/ghi PDF trong quá trình phát triển. Không coi đây là kiểm tra đầu ra PDF thật.

## Hash nguồn thật: ghi nhận đầy đủ

Nguồn: `C:\New_folder\Code\python\Uzebekistan\Student_info.txt`.

Hash SHA-256 quan sát đầu phiên:

```text
C8C28DC26AC1B9768C4D7012D2A5B382CC5877DF5F0B4250C32944BE7924F3F1
```

Hash ngay trước **và** sau vòng kiểm thử đầy đủ cuối:

```text
35CF5733D69E16923BC6386C78F8043D3F80D22B42AEC07F68C9153FF5FE1998
```

Hai mốc đầu/cuối phiên khác nhau. Chưa xác định nguyên nhân và không điều tra process/log hoặc tự hoàn nguyên file. Các harness test được cấu hình với nguồn fixture tạm, không tạo QueueStore sản xuất; browser thay Native Messaging trước khi mở workspace. Không thể dùng kết quả vòng cuối để khẳng định file không thay đổi trong toàn bộ khoảng phát triển. Người quản trị nên đối chiếu nguồn trước khi dùng hàng đợi thật. Không in nội dung nguồn; kiểm định cấu trúc chỉ đọc được ghi riêng trong cập nhật SOURCE_FORMAT bên dưới.

## Chưa thực hiện

- Chưa chạy GoLogin hoặc kiểm tra nhánh registry riêng của GoLogin.
- Chưa chạy installer/uninstaller thật, chưa đăng ký Queue Bridge vào registry máy. Chỉ kiểm tra parser và host stdio trong fixture process.
- Chưa gọi PDF Bridge thật, chưa xác nhận quyền thật, chưa tạo/mở/đọc output PDF thật.
- Chưa nghiệm thu drag vào Explorer hoặc tải/xem PDF trên phiên GoLogin thực.
- Không có subagent/advisory review; tuân yêu cầu không gọi subagent.

Các bước nghiệm thu còn lại nằm trong `tests/MANUAL_CHECKLIST.md`. Không cần và không được truy cập vùng triển khai PDF để thực hiện xử lý lỗi trong extension.

## Cập nhật cài đặt Queue Bridge

Đã chạy installer cho Extension ID `lobomkiobipjkcmlmnafkdlpmidlhmmk`, dùng `C:\Users\HuyHaySuy\miniconda3\python.exe` (Python 3.13.12, sqlite3 sẵn có). Đã xác minh ba đăng ký HKCU Chrome/Chromium/Edge trỏ đúng manifest Queue Bridge. Launcher khởi động và thoát EOF với exit code 0, stdout/stderr đều 0 byte; không gửi request claim/complete và không thay đổi PDF Bridge. Chưa xác minh trạng thái kết nối trong workspace GoLogin; người dùng bấm “Kết nối lại Queue Bridge” để tiếp tục phiên thực tế.

## Cập nhật sửa SOURCE_FORMAT

Nguyên nhân thực tế: record cuối kết thúc sau legacy email, thiếu dòng phân cách trống cuối file. Parser nay chấp nhận dấu phân cách cuối ngầm định bằng EOF, không nới lỏng separator giữa các record, kiểm tra fields/ngày hoặc hash. Block raw vẫn giữ chính xác byte gốc; không sửa Student_info.txt và không thay đổi PDF Bridge.

Đã chạy 21/21 test Queue Bridge và 18/18 test JavaScript, đều PASS. Ba test bổ sung kiểm tra EOF với LF/CRLF/BOM, roundtrip byte/hash, complete idempotent và từ chối separator giữa bị thiếu hoặc fields cuối sai. Test claim/delete chỉ dùng fixture. Không chạy lại bộ UI Chromium trong cập nhật parser này; kết quả UI ở trên thuộc vòng nghiệm thu trước.

Đã kiểm định chỉ đọc nguồn thật: 9.864 record hợp lệ, ghép các block raw trả lại đúng byte gốc. Hash trước/sau kiểm định và trước/sau test đều là `35CF5733D69E16923BC6386C78F8043D3F80D22B42AEC07F68C9153FF5FE1998`. Không tạo QueueStore sản xuất để kiểm thử và không in thông tin sinh viên.

Để nạp mã native host mới: mở chrome://extensions, bấm Reload trên GoLogin Student Workspace, rồi bấm icon mở workspace lại. Không cần cài lại host. Chưa xác minh trạng thái ready trong GoLogin sau Reload.
