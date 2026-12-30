# GoLogin Operator · Báo cáo Phase 3

**COMPLETE_OFFLINE** · F03, F04 và F09 đều **FIXED_OFFLINE**. Đủ điều kiện chuyển sang Phase 4 theo tiêu chí offline. Chưa bắt đầu Phase 4. Chưa xác nhận production.

Chạy lại 657 ca trọng tâm đều đạt. Bộ Operator rộng đạt 1.077 ca, còn ba lỗi nạp module trial, không có ca skip. Cả ba xảy ra trước khi chạy assertion, đã có ở baseline và cần bộ verifier thật bên ngoài dự án. Các đường xử lý của ba finding dùng adapter, bridge, worker, supervisor và receipt đã được kiểm tra độc lập với các module trial. Không suy rộng sang tính đúng đắn của verifier thiếu.

## Kết quả điều tra và sửa lỗi

### F03 · Trạng thái chờ và quyền đọc kết quả

**Đã tái hiện.** Adapter và worker có thể trả lại PENDING đã lưu thay vì lấy quan sát mới. Sau khi cấp lệnh một lần, mất ACK hoặc mất worker có thể khiến bên nhận không còn đường đọc trạng thái. Ca adapter đầu tiên lỗi 5/6, hai ca bổ sung lỗi và cả năm ca bootstrap mới lỗi trước sửa.

**Đã sửa.** Tách lần phát lệnh khỏi các lần đọc getRequestStatus theo UUID cũ. Bridge kiểm tra job, quyền, tài liệu và lần đăng nhập, giới hạn cấp lại quyền đọc cách nhau ít nhất 2,5 giây. Worker mới dùng quyền đọc được cấp lại. PENDING không hạ kết quả terminal. Chỉ bằng chứng hiện hành, khớp yêu cầu và còn hạn mới mở bước kiểm tra kết nối. Khi mất nguồn xác nhận hoặc adapter mất ngữ cảnh sau restart, giữ kết quả chưa rõ để đối chiếu. Không dùng ACK, timeout hoặc lịch sử để suy ra thành công.

**Bằng chứng.** noiPendingEvidence, noiBootstrapStatus và noiPendingIntegration kiểm tra cả số lần bắt đầu ở receiver, đọc lại sau restart, đổi tài liệu, thu hồi quyền, trạng thái sai UUID, trả kết quả ngược thứ tự và mất ACK. Hai ca qua nhiều thành phần chuyển từ lỗi sang đạt.

### F04 · Giữ slot và theo dõi đăng nhập

**Đã tái hiện.** Sau PENDING, đường cô lập chỉ nhận checkpoint proxy ban đầu. Khi tiến sang connectivity hoặc login rồi lỗi, task có thể kết thúc mà không để lại trạng thái xử lý phù hợp. Fixture vòng đời tái hiện 16 lỗi trong 26 ca. Reviewer còn phát hiện lần ghi LOGIN_PENDING thứ hai có thể thất bại sau LOGIN_DISPATCHED, trước khi gắn Promise theo dõi.

**Đã sửa.** Supervisor theo dõi checkpoint theo từng bước và đối chiếu owner, generation, operation, request, thời hạn và tín hiệu hủy quanh các lần await. Giữ ý định bền vững trước tác dụng phụ. Khi lỗi, giữ owner và chuyển sang đối chiếu đúng bước hoặc giữ checkpoint nếu storage tiếp tục lỗi. Không cấp lại slot dựa vào việc task kết thúc. Đường trực tiếp và đường qua PENDING ghi deadline cùng checkpoint đăng nhập và dùng lại checkpoint khi gắn completion.

**Bằng chứng.** autoCreatePendingLifecycle có 28 ca sau review. Fake receiver ghi nhận tác dụng connectivity và login. Chèn lỗi trước và sau commit tại CONNECTIVITY_PENDING, LOGIN_MAY_HAVE_RUN và LOGIN_DISPATCHED. Kiểm tra owner, dữ liệu phục hồi, số tác dụng, Stop khi đang chờ, poll trùng, quá hạn ngay trong await, mất quyền và callback cũ. Hai ca cuối dùng ID tài khoản khớp và Promise thật, xác nhận một lần ghi và một task nhận completion.

### F09 · Receipt lịch sử và trạng thái hiện hành

**Đã tái hiện.** Mất cờ historical hoặc chỉ dựa vào local storage có thể khiến kết quả lịch sử được dùng để xác nhận hiện tại. Trước sửa có năm lỗi trong nhóm receipt. Review bổ sung hai chuỗi gây lỗi khi mất hàng trạng thái ngay lần poll đầu và khi gửi lại UUID vừa ACK.

**Đã sửa.** Tách việc ghi nhận tác dụng vào bộ đếm khỏi xác nhận hiện hành. Kết quả lịch sử có thể được tính một lần nhưng không mở ACK. Kiểm tra session, tab, tài liệu và attempt theo giai đoạn. ACK hợp lệ đến từ tài liệu hiện hành sau reload. Nếu đã chuyển sang đọc trạng thái mà nhận NOT_SENT, giữ PREPARED và trả UNKNOWN. UUID đã tiêu thụ không được trả APPLIED mới. Không xóa receipt để phát lệnh khác.

**Bằng chứng.** noiRotationReceipt và noiRotationIntegration kiểm tra mất phản hồi, khởi động lại worker, hai yêu cầu đồng thời, storage lỗi trước dispatch, mất session dù khôi phục nonce và port, thay attempt, ACK muộn, UUID cũ, counter cũ và phục hồi bằng status. Đối chiếu số lần gọi, số tác dụng và bộ đếm sau reload. Receipt cũ thiếu dữ liệu session vẫn cần đối chiếu riêng.

## Kiểm toán Phase 1 và 2

Giữ kết luận COMPLETE_OFFLINE trước đó trong phạm vi kiểm tra lại. Phase 1 gồm F01, F06, F10. Phase 2 gồm F02, F05, F07. Đã chạy lại nhóm autoCreate, Nối, bridge, cấu hình, lưu kết quả, crash guard, UI handoff và bộ Uzbekistan. Kiểm tra lại quyền theo checkpoint, giữ owner chưa đối chiếu, chặn callback cũ và Stop chưa rõ kết quả, bảo toàn UNKNOWN và receipt, phân biệt ACK với kết thúc workflow. Không phát hiện hồi quy thuộc sáu finding trong các đường đã chạy. Kiểm tra archive/reset hợp lệ, không hợp lệ và dữ liệu cũ dựa vào suite hiện có. Không sửa cơ chế reset.

Bộ rộng cũ được báo cáo 1.012/18/0. Snapshot trước sửa lần này đạt 1.007/18/0. Một lỗi môi trường thay sáu ca bằng một lỗi nạp tệp. Vì vậy so theo tên, stack và nguyên nhân thay vì chỉ so tổng. Sau sửa, 14 lỗi fixture đã hết. Lỗi timer không lặp lại ở lượt cuối, vẫn có rủi ro phụ thuộc lịch chạy. Không sửa thời hạn production để làm test đạt.

## Điều tra 18 lỗi của Operator trước Phase 3

Các số thứ tự dưới đây trỏ tới bản ghi TAP, có thể thay đổi giữa các lượt chạy. Đối chiếu theo test, lỗi, stack và mã nguồn ở thời điểm chụp. Cột B dùng `work/baseline-wide.log` và riêng batch dùng `work/oldbatch.log` sau khi bổ sung phụ thuộc. Cột P2 dùng `work/final-wide.log` (1012 đạt, 18 lỗi, 0 bỏ qua). Cột P3 dùng `work/p3/before.log` (1007 đạt, 18 lỗi, 0 bỏ qua). Snapshot tương ứng là `work/base` và `work/p3/base`. Dấu gạch ngang nghĩa là không có lỗi cùng tên trong lượt đó. Không cộng các lượt.

| P2 | B | P3 | Phân loại | Bằng chứng ở thời điểm baseline |
|---|---|---|---|---|
| 169 | 1 | 169 | FIXTURE_ERROR | Batch 12 job. Cả ba lần MODULE_NOT_FOUND ở ./chatgptLoginUiHandoff.js. File TS có thật trong src/core. VM lấy createRequire từ src/chatgptLaunchHoldBatch.test.ts dòng 16, 72 nên fallback resolve ở src thay vì src/core. |
| 226 | 17 | 226 | FIXTURE_ERROR | Chờ queue dài. LoginLaunchGate dòng 77 → harness 62 → functionSource 10. B, P2 và P3 cùng lỗi ensureRun exists. |
| 227 | 18 | 227 | FIXTURE_ERROR | Hold hết hạn. LoginLaunchGate dòng 95 → harness 62 → functionSource 10. B, P2 và P3 cùng lỗi ensureRun exists. |
| 228 | 19 | 228 | FIXTURE_ERROR | Ticket hết hạn. LoginLaunchGate dòng 104 → harness 62 → functionSource 10. B, P2 và P3 cùng lỗi ensureRun exists. |
| 229 | 20 | 229 | FIXTURE_ERROR | Hủy ticket. LoginLaunchGate dòng 113 → harness 62 → functionSource 10. B, P2 và P3 cùng lỗi ensureRun exists. |
| 230 | 21 | 230 | FIXTURE_ERROR | Lỗi polling. LoginLaunchGate dòng 125 → harness 62 → functionSource 10. B, P2 và P3 cùng lỗi ensureRun exists. |
| 231 | 22 | 231 | FIXTURE_ERROR | Gate chưa sẵn sàng. LoginLaunchGate dòng 137 → harness 62 → functionSource 10. B, P2 và P3 cùng lỗi ensureRun exists. |
| 232 | 23 | 232 | FIXTURE_ERROR | Job không hold. LoginLaunchGate dòng 145 → harness 62 → functionSource 10. B, P2 và P3 cùng lỗi ensureRun exists. |
| 233 | 24 | 233 | FIXTURE_ERROR | Registration timeout. LoginLaunchGate dòng 156 → harness 62 → functionSource 10. B, P2 và P3 cùng lỗi ensureRun exists. |
| 234 | 25 | 234 | FIXTURE_ERROR | Arrangement gate. LoginLaunchGate dòng 168 → harness 62 → functionSource 10. B, P2 và P3 cùng lỗi ensureRun exists. |
| 263 | 32 | 263 | FIXTURE_ERROR | LoginRecovery dòng 244 chờ totp_bridge_temporarily_unavailable nhưng VM ném ReferenceError sendRuntimeBounded tại requestTotpCode dòng 3. Hàm ở content.js dòng 1765, không nằm trong VM. Cùng stack ở B, P2 và P3. |
| 349 | – | 349 | FLAKY_OR_TIMING | NativeAuthLifecycle dòng 78 so sánh tham chiếu timer. TTL 600 ms, bridge hẹn lại sau 200 ms và thay handle khi renew. P2 và P3 thấy timer cũ đã destroyed và timer mới, lượt riêng work/timer.log đạt 6/6. Chưa có bằng chứng hai timer hoạt động đồng thời. |
| 386 | 33 | 386 | FIXTURE_ERROR | ProfileMenuSelector dòng 36. Cả ba lượt page.evaluate ném ReferenceError tại detectState vì VM không đưa singleRenderedControlByText vào trang thử. Hàm tồn tại ở content.js dòng 1376. |
| 455 | 37 | – | FIXTURE_ERROR | SignupTriggerCleanup dòng 135. P2 và fixtures-red #12 thấy completed() false thay vì true. Chạy VM từ snapshot P3 cho thấy thiếu reportAutoCreatePaymentSuccess ở content.js dòng 6827. Cung cấp kết quả âm trong phép dò cô lập đưa completed() về true. B lỗi khác, SyntaxError do thiếu mốc main() tại fixture dòng 51. P3 chạy rộng lỗi môi trường trước test. |
| 496 | 58 | 491 | FIXTURE_ERROR | TrustedInput dòng 309. Điều kiện end > start thất bại vì tìm LF ở worker dùng CRLF. Trên cả hai snapshot, tìm trực tiếp trả -1, chuẩn hóa LF trả 8186. Lỗi xảy ra trước kiểm tra quyền. |
| 88 | 9 | 88 | MISSING_DEPENDENCY | noiScopedCommandsTrial dòng 9. Node không nạp được noi-native-owner-bind.js. Dòng 10 còn cần noi-native-command.js. |
| 89 | 10 | 89 | MISSING_DEPENDENCY | noiScopedOwnerBindIntegration dòng 9. Node không nạp được noi-native-owner-bind.js. Dòng 10 còn cần noi-native-scope.js. |
| 90 | 11 | 90 | MISSING_DEPENDENCY | noiWorkerCommandSignerTrial dòng 7. Node không nạp được noi-native-owner-bind.js. Dòng 8–9 còn cần command và scope. |

### Kiểm tra chéo

- Trong 17 tên trùng lỗi snapshot cũ, 16 có cùng nguyên nhân quan sát được. Lỗi signup đã thay đổi. Test timer thất bại khi chạy rộng. Nhóm chính gồm 14 FIXTURE_ERROR, 3 MISSING_DEPENDENCY và 1 FLAKY_OR_TIMING. Những nhãn này mô tả nguyên nhân trực tiếp, không suy ra mọi đường production đều đúng.
- Chín ca LoginLaunchGate cùng tìm chuỗi có hai dấu cách trước function main. Mã thực tế là async function main ở content.js dòng 6922. Hàm ensureRun tồn tại ở dòng 6773. Bộ tách nguồn dừng sớm trước khi gọi gate.
- Lỗi mới trước Phase 3 thuộc ENVIRONMENT_LIMITATION. #49 của before.log báo uv_os_get_passwd UNKNOWN trong tsx trước khi nạp SignupTriggerCleanup. Một lỗi cấp file thay cho sáu ca làm giảm mẫu số năm. Khi chạy lại có chọn lọc trong fixtures-red.log, #12 quay lại đúng assertion dòng 135. Việc trùng tổng số 18 không đồng nghĩa tập lỗi giống hệt nhau.
- Các tệp trial dùng đường dẫn tương đối tới thư mục cùng cấp dự án noi-helper-integration-trial/extension. Không tìm thấy thư mục đó hoặc ba verifier JS trong Downloads ở thời điểm khảo sát. Cả ba suite chết khi nạp module. Không dùng verifier giả và không coi các ca chưa chạy là đạt. Schema hoặc hành vi của verifier bên ngoài chưa được xác minh.
- Không có stack nào trong 18 lỗi trực tiếp chứng minh hồi quy F03, F04 hoặc F09. Batch, gate và auth có liên hệ gián tiếp tới khởi động login và bridge. Việc sửa fixture cần bảo toàn assertion và kiểm tra bằng lượt riêng lẫn lượt rộng. Bản so sánh này không thay thế kết quả sau sửa và kiểm thử chuyên biệt của từng finding.


### Thay đổi fixture

Sửa cơ sở phân giải require theo module batch, mốc async main, các helper thực bị thiếu khi tách content script, URL trong VM và chuẩn hóa xuống dòng khi đọc fixture. Không hạ assertion. Không sửa logic đăng nhập để khớp fixture. Test UI handoff được đưa vào lượt gate riêng.

## Review độc lập và kiểm chứng lại

Reviewer toàn bộ diff kiểm tra 17 tệp và phát hiện mất completion cùng lỗi NOT_SENT. Reviewer F09 xác nhận lỗi NOT_SENT và phát hiện replay UUID đã ACK. Các ca cũ dùng ID không khớp, thiếu Promise hoặc chỉ kiểm tra ở message sau. Bốn ca mới đều thất bại trước bản sửa bổ sung. Sau sửa, cả 52 ca chạy lại đạt. Lượt wide.log trung gian có bao gồm một ca đỏ đang bổ sung, đã được thay bằng wide-final.log để nghiệm thu. Review độc lập diễn ra trước bản sửa bổ sung, sau đó người tích hợp kiểm tra diff và chạy lại test.

## Kết quả từng lượt

Các lượt chồng lấn, không cộng dồn. Các log có hậu tố red là bằng chứng trước sửa. Lượt lifecycle-post có 26 ca trước khi thêm hai ca review. Snapshot và log nằm tại `C:/Users/HuyHaySuy/Documents/Codex/2026-12-20/b-n-ang-ti-p-qu/work/p3`.

| Log | PASS | FAIL | SKIP |
|---|---:|---:|---:|
| before.log | 1007 | 18 | 0 |
| fixtures-red.log | 46 | 4 | 0 |
| fixtures-final.log | 60 | 0 | 0 |
| adapter-red.log | 1 | 5 | 0 |
| adapter-extra-red.log | 6 | 2 | 0 |
| adapter-bundle.log | 75 | 0 | 0 |
| worker-red.log | 0 | 5 | 0 |
| worker-green.log | 15 | 0 | 0 |
| integration-red.log | 0 | 2 | 0 |
| integration-green.log | 2 | 0 | 0 |
| lifecycle-red4.log | 10 | 16 | 0 |
| lifecycle-post.log | 26 | 0 | 0 |
| f09red.log | 15 | 5 | 0 |
| f09green.log | 22 | 0 | 0 |
| rr-red.log | 46 | 4 | 0 |
| rr-green.log | 52 | 0 | 0 |
| gate.log | 657 | 0 | 0 |
| wide-final.log | 1077 | 3 | 0 |
| uz.log | 315 | 0 | 0 |

Typecheck đạt bằng `npm.cmd run typecheck` (tsc --noEmit). Cả hai tệp JavaScript thay đổi đều đạt node --check. Để tái lập từ thư mục Operator trong PowerShell, dùng các lệnh sau. Lượt gate tách riêng đúng ba module trial đã biết. Lượt rộng vẫn chạy cả ba.

```powershell
$t = 'node_modules/.bin/tsx.cmd'
& $t --test --test-reporter=tap --test-concurrency=3 src/core/autoCreate*.test.ts src/core/noi*.test.ts src/noi*.test.ts src/chatgpt*.test.ts
$core = Get-ChildItem src/core/autoCreate*.test.ts,src/core/noi*.test.ts,src/noi*.test.ts | Where-Object Name -NotMatch '^noi(ScopedCommandsTrial|ScopedOwnerBindIntegration|WorkerCommandSignerTrial)\.test'
& $t --test --test-reporter=tap --test-concurrency=2 $core.FullName src/chatgptExtensionBridge.test.ts src/chatgptConfigBootstrap.test.ts src/chatgptAutoCreateOfferGate.test.ts src/chatgptOfferRotationStorage.test.ts src/helperPageCrashGuard.test.ts src/core/chatgptLoginUiHandoff.test.ts
& $t --test --test-reporter=tap src/core/autoCreatePendingLifecycle.test.ts src/noiRotationReceipt.test.ts src/noiRotationIntegration.test.ts
npm.cmd run typecheck
node --check extensions/chatgpt-login-helper/noi-auto-offer-rotation.js
node --check extensions/chatgpt-login-helper/noi-bootstrap-worker.js
```

Uzebekistan chạy `node --test --test-reporter=tap --test-concurrency=2 tests/*.test.js` với SAF_NATIVE_HOST_EXE trỏ đến testhost.exe trong thư mục work của phiên này.

## Tệp đã thay đổi so với snapshot

- `src/chatgptLaunchHoldBatch.test.ts`
- `src/chatgptLoginLaunchGate.test.ts`
- `src/chatgptLoginRecovery.test.ts`
- `src/chatgptProfileMenuSelector.test.ts`
- `src/chatgptSignupTriggerCleanup.test.ts`
- `src/chatgptTrustedInput.test.ts`
- `src/noiRotationIntegration.test.ts`
- `src/noiRotationReceipt.test.ts`
- `src/core/autoCreatePendingLifecycle.test.ts`
- `src/core/autoCreateSupervisor.ts`
- `src/core/chatgptExtensionBridge.ts`
- `src/core/noiBootstrapStatus.test.ts`
- `src/core/noiExtensionProxyBridge.ts`
- `src/core/noiPendingEvidence.test.ts`
- `src/core/noiPendingIntegration.test.ts`
- `extensions/chatgpt-login-helper/noi-auto-offer-rotation.js`
- `extensions/chatgpt-login-helper/noi-bootstrap-worker.js`

Ngoài mã và test còn có AUTO_CREATE_FIX_PROGRESS.md được nối thêm và AUTO_CREATE_PHASE_3_REPORT.md. Không có Git trong thư mục dự án khi chụp baseline.

## Giới hạn và bước xác minh thực tế

- Bằng chứng offline dựa vào fake storage, VM, receiver và lịch chạy mô phỏng. Lỗi trước và sau commit mô phỏng ranh giới crash. Chưa chứng minh tính nguyên tử khi máy mất điện, transport treo vĩnh viễn hoặc các tiến trình chết đồng thời. Không kết luận exactly-once.
- Giả định thiết kế là nguồn status trả bằng chứng đúng với UUID và quyền hiện hành. Cần kiểm tra vòng đời service worker, chrome.storage.session, reload, mất kết nối native, Stop và restart Operator trên môi trường kiểm soát. Đối chiếu tác dụng thực, owner, deadline và bộ đếm sau mỗi lần gián đoạn. Chưa thực hiện các bước này.
- Ba suite trial chỉ có thể xác minh khi có đúng phiên bản noi-native-owner-bind.js, noi-native-command.js và noi-native-scope.js. Khôi phục bộ gốc ở thư mục ngang cấp rồi chạy lại ba suite và bộ rộng, kiểm tra cả lỗi mới sau khi module nạp được. Không dùng stub.
- Timer có thể thay handle hợp lệ khi renew. Nếu tái diễn, cần theo dõi số timer còn hoạt động và vòng đời lease bằng đồng hồ kiểm soát được. Một lượt xanh không chứng minh hết flaky.

**Kết luận.** Không còn blocker trực tiếp cho ba finding trong phạm vi offline. Xác minh verifier trial và triển khai thực tế còn thiếu. Dừng tại Phase 3.
