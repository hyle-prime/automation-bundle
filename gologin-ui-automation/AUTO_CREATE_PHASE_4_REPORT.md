# GoLogin Operator · Nghiệm thu Phase 4

**COMPLETE_OFFLINE** · F08 và F11-A/B/C/D đạt trong phạm vi kiểm thử cục bộ. Có thể lập kế hoạch Phase 5. Chưa triển khai, chưa chạy tài khoản thật và chưa xác nhận production. Ba suite trial thiếu dependency gốc từ trước vẫn chưa kiểm chứng được.

## Kết quả kiểm thử

| Lượt chạy | PASS | FAIL | SKIP | Hủy |
|---|---:|---:|---:|---:|
| Operator rộng trước sửa |1079|4|0|0|
| Operator rộng cuối |1148|3|0|0|
| Hồi quy Phase 1–3 và phần tích hợp Operator |718|0|0|0|
| Trọng tâm Phase 4 gồm privacy, IPC, renderer và storage |210|0|0|0|
| Hai VM extension và mapping sau sửa cuối |43|0|0|0|
| Uzebekistan |315|0|0|0|

Các tập giao nhau. Không cộng số ca. Typecheck npm run typecheck (tsc --noEmit) trả 0. node --check trả 0 cho content.js, noi-bootstrap.js và noi-bootstrap-worker.js. Bộ rộng chạy cả ba trial, mỗi suite lỗi nạp trước assertion. Không thay verifier bằng stub. Gate riêng giữ danh sách loại trừ công khai của Phase 3. Lỗi thứ tư ở baseline là xóa nonce cũ phụ thuộc lịch chạy. Test đã điều khiển lịch và qua trong lượt cuối. Các lượt trung gian có hủy hoặc bị dừng không tính là đạt.

## Kiểm tra chéo Phase 1–3 đầu Phase 4

- Uzbekistan đạt 315 PASS / 0 FAIL / 0 SKIP / 0 hủy. Chạy từ Uzebekistan với SAF_NATIVE_HOST_EXE trỏ tới work/testhost.exe của phiên, dùng `node --test --test-reporter=tap --test-concurrency=2 tests/*.test.js`. work/p4/uz.log chỉ lưu tên ca và thống kê TAP.
- Operator chạy lệnh gate trong AUTO_CREATE_PHASE_3_REPORT.md với concurrency 2 và danh sách loại trừ ba suite trial như cũ. Đạt 660 PASS / 0 FAIL / 0 SKIP. Đây là lượt giữa quá trình sửa. So với 657 ca của Phase 3, phát hiện thêm autoCreateCapabilities.test.ts trong tập glob. Không dùng số này làm baseline cố định hay thay lượt chạy cuối.
- Trước lượt gate, SHA-256 của autoCreateSupervisor.ts, chatgptExtensionBridge.ts, noiExtensionProxyBridge.ts và noi-auto-offer-rotation.js khớp work/p4/base. Hai dự án không có Git tại thời điểm kiểm tra.
- F01/F06/F10 kiểm tra lưu owner khi archive lỗi, completion trong lúc archive, callback bị reject sau Stop giữ UNKNOWN đúng owner, chặn archive khi chưa chứng minh tiến trình đã thoát. Archive chín owner vắng mặt hợp lệ đạt.
- F02/F05/F07 kiểm tra quyền theo checkpoint, Stop chưa rõ không được phát lại, phân biệt ACK với outcome. Supervisor giữ handoff_unconfirmed để đối chiếu ở cả nhánh trực tiếp và completion.
- F03 kiểm tra worker restart và đọc lại PENDING, từ chối UUID sai hoặc historical trước connectivity. F04 kiểm tra lỗi trước và sau ghi LOGIN_DISPATCHED, nhánh trực tiếp và nhánh sau PENDING đều gắn completion không cần ghi lần hai. Trong autoCreateSupervisor.ts đoạn committedNoiLogin kiểm lại checkpoint rồi mới gắn task.
- F09 kiểm tra mất hàng status ngay lần poll đầu và UUID đã ACK. Trong noi-auto-offer-rotation.js, readingStatus kết hợp NOT_SENT trả unknown, receipt consumed không được dùng lại làm APPLIED. Hai ca ở noiRotationReceipt.test.ts dòng 98 và 104.
- MISSING_DEPENDENCY. Thư mục Downloads/noi-helper-integration-trial/extension không tồn tại. Cả ba suite noiScopedCommandsTrial, noiScopedOwnerBindIntegration, noiWorkerCommandSignerTrial nạp noi-native-owner-bind.js trước, tiếp theo còn phụ thuộc noi-native-command.js hoặc noi-native-scope.js. Chưa xác minh được các assertion của ba suite. Không thêm stub.
- Không thấy hồi quy trong phạm vi gate đã chạy. Timer từng flaky chưa thể kết luận ổn định. Không kiểm chứng production, mất điện hoặc tiến trình thật.

## F08 · Bảo toàn bằng chứng

Nguồn cũ gộp lý do ở batch và adapter. Bản sửa tách outcome, reasonCode và authentication, chuẩn hóa khi ghi và đọc lại. Không dùng evidence làm khóa cấp quyền. Test lưu trữ kiểm tra mở lại registry, loại trường lạ, dedup inbox và dữ liệu mâu thuẫn. Snapshot cũ thiếu bằng chứng không tự có thêm xác nhận.

| Tình huống | Trước sửa | Sau sửa |
|---|---|---|
| Email hoặc manual action | Mất chi tiết ở batch | Giữ lý do cho phép, xác thực chưa rõ |
| Thiếu TOTP | Có thể giống mã sai | totp_code_unavailable và unknown |
| Báo success kèm yêu cầu thủ công | Có thể ghi nhận thành công | unknown và conflicting |
| Hết hạn hoặc thiếu callback | Gộp chậm hoặc unknown | Phân biệt page_timeout và missing_callback |
| Offer hoặc handoff | Dễ hiểu nhầm thành xác thực | Giữ riêng, không suy ra đăng nhập hoặc workflow hoàn tất |
| Mã lạ | Nội dung tự do khó kiểm soát | unrecognized, bỏ phần thô |

Riêng email_verification_after_totp, test helper kiểm tra dấu mốc qua điều hướng, không lưu nonce thô và dừng khi gặp lại yêu cầu email. Với completion thủ công đúng owner, test supervisor xác nhận đóng đúng một profile, không gọi cleanup dữ liệu, giữ tài khoản và cache, STALE_ISOLATED với lý do còn sau restart. Chỉ phân loại không phát lệnh mới. Nhận success mâu thuẫn là ca đỏ được tái hiện rồi sửa.

### Đối chiếu chi tiết luồng cũ

## Bảng F08 trước khi sửa và đích sau sửa

Nguồn quan sát là Helper → bridge → ChatGptLoginBatchService.resultFromEvent → production. Cột Nối ghi outcome sau bộ lọc executeNoiAccount.complete. Trạng thái lưu gồm outcome ở control store nếu bật và trạng thái slot trong registry. UI trước sửa dùng trạng thái slot, reviewReason hoặc lastError. Bảng mô tả đường completion hợp lệ khi không có chuyển trạng thái cạnh tranh.

| Nguồn và status | Reason hoặc dữ kiện | Production trước | Nối trước | Slot lưu và UI Nối trước | Mất thông tin và đích cần giữ bên cạnh outcome |
|---|---|---|---|---|---|
| Bridge login_success | logged_in có xác nhận | success | success | RUNNING hoặc WORKFLOW_ACTIVE | Xác thực thành công, chưa kết luận workflow hoàn tất |
| Bridge already_logged_in | phiên có sẵn | already_logged_in | giữ | như trên | Tách phiên có sẵn |
| Helper invalid_credentials | báo từ chối | invalid_credentials | giữ | CLEANUP_PENDING | Ghi riêng lỗi thông tin xác thực |
| Helper invalid_totp | code_rejected | invalid_totp | giữ | CLEANUP_PENDING | Ghi riêng mã bị từ chối |
| Helper invalid_totp | totp_code_unavailable | invalid_totp | giữ | CLEANUP_PENDING | Thiếu mã khác với mã sai, cần đối chiếu |
| Helper manual_action_required | manual_action:email_verification hoặc email_verification_password_link_unavailable | unknown | unknown | LOGIN_UNCONFIRMED | Batch làm mất lý do email, cần đối chiếu |
| Helper manual_action_required | thiếu, không biết hoặc lý do cụ thể | unknown | unknown | LOGIN_UNCONFIRMED | Tách thủ công và lý do an toàn |
| Helper manual_action_required | auto_create_offer_gate_upgrade | offer_upgrade | unknown | LOGIN_UNCONFIRMED | Lưu upgrade độc lập, không đưa vào nhánh đổi proxy |
| Helper manual_action_required | auto_create_offer_gate_unconfirmed | offer_unconfirmed | unknown | LOGIN_UNCONFIRMED | Điều kiện chưa rõ |
| Helper offer_missing | thiếu giao diện | offer_missing | unknown | LOGIN_UNCONFIRMED | Giữ thiếu điều kiện, không kết luận xác thực |
| Helper manual_action_required | auto_create_ctrl_shift_9_handoff_unconfirmed, exhausted, timeout | handoff_unconfirmed | unknown | LOGIN_UNCONFIRMED | Giữ từng lý do, không suy ra offer_verified hoặc terminal |
| Adapter offer_verified | chỉ enum nội bộ | unknown ở mapper batch | unknown | LOGIN_UNCONFIRMED | Chỉ ghi điều kiện, không suy ra login |
| Batch proxy_or_page_slow | quan sát chậm | proxy_or_page_slow | unknown | LOGIN_UNCONFIRMED | Giữ quan sát riêng |
| Batch page_timeout | hết hạn | proxy_or_page_slow | unknown | LOGIN_UNCONFIRMED | Tách hết hạn khỏi chậm |
| Production thiếu kết quả | không callback | unknown | unknown | LOGIN_UNCONFIRMED hoặc deadline | Giữ missing_callback, không suy ra mật khẩu sai |
| Production unknown hoặc enum lạ | thiếu căn cứ | unknown | unknown | LOGIN_UNCONFIRMED | Tách unknown và unrecognized, loại nội dung tự do |
| Batch failed hoặc extension_not_reloaded | lỗi kỹ thuật | failed | unknown | LOGIN_UNCONFIRMED | Giữ mã kỹ thuật, không suy ra login thất bại |

Nhánh cũ ngoài Nối có thể chuyển offer_upgrade và proxy_or_page_slow sang PROXY_SUSPECT hoặc CLEANUP_PENDING, offer_missing, offer_unconfirmed và handoff_unconfirmed sang STALE_ISOLATED. Không cấp quyền từ trường bằng chứng. Trạng thái email_verification_step đơn lẻ chỉ là stage. Cần result đã gắn đúng owner trước khi hiển thị như bằng chứng completion.

## F11-A · Pause và Resume

Core tính capability từ trạng thái đã cam kết. Renderer dùng kết quả này, IPC kiểm tra runId và generation. Kiểm tra lại khi thực thi để chống snapshot cũ. Tạm dừng chặn nhận việc, công việc đã nhận có thể tiếp tục.

| Trạng thái core | UI và quyết định |
|---|---|
| running, chưa Stop hay Pause | Cho Pause |
| Pause đang chờ hoặc Stop chưa xác nhận | Khóa thao tác xung đột |
| paused, đủ queue, không còn việc hay ràng buộc | Cho Resume |
| Mất transport cần thiết, owner còn giữ, cần đối soát | Chặn Resume và nêu lý do |
| Còn task hoặc mất queue sau restart | Chờ task hoặc báo thiếu queue |
| Trả lời cũ sau thay run | Không cho điều khiển run mới |

Test bao gồm ghi Pause thất bại, replay, IPC Start đầu tiên, Stop trong chuẩn bị, thay target và restart.

## F11-B · Đo thời gian

Dùng đồng hồ đơn điệu theo tiến trình. Coordinator đo queue, lock, execution. Login quan sát admission và callback. Tổng tính từ lúc tạo observer, không cộng hạn các lớp. Yêu cầu hủy và promise settle chưa chứng minh tác vụ bên ngoài dừng. Fake clock kiểm tra ngay trước, đúng và sau hạn, event loop chậm, hủy trong hàng đợi và callback đang chạy. Không tăng timeout nghiệp vụ.

### F11-B — Đối chiếu đồng hồ với mã nguồn

Bảng ghi nhận tĩnh trên source đầu Phase 4. P, S, L, B và C lần lượt là `src/core/autoCreateProduction.ts`, `autoCreateSupervisor.ts`, `chatgptLoginBatchService.ts`, `chatgptExtensionBridge.ts` và `automationCoordinator.ts`. H là `extensions/chatgpt-login-helper`, U là dự án Uzebekistan. Q và K chỉ thời gian đợi hàng đợi Operator và khóa file UI ban đầu. “Có thể” ở hai cột này nghĩa là đồng hồ chạy xuyên một lần xếp hàng hoặc lấy khóa khác nếu có. “Mất” nghĩa là timer trong bộ nhớ mất khi component sở hữu khởi động lại, không cấp quyền chạy lại. “Ngoài” cho biết sau hạn liệu công việc bên ngoài có thể còn chạy. Trạng thái trong bảng là kết quả cục bộ nếu không ghi rõ registry hoặc storage.

| Đồng hồ | Cấu hình | Nơi định nghĩa | Bắt đầu | Kết thúc | Phạm vi | Q | K | Restart | Hết hạn | Ngoài | Trạng thái ghi nhận | Bằng chứng |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Chờ UI | max(60 phút, settings.timeoutMs) | P 61,163 và C runExclusive | Trước waitForTurn | Có khóa hoặc bị ngắt | Hàng nội bộ rồi phần còn lại cho file lock | Có | Có | Mất, file có thể còn | Abort | Chủ trước có thể còn | Busy, chưa có kết quả task mới | signal và lock |
| Task UI | max(5 phút, settings.timeoutMs) | P 62,164 và C taskBudget | Sau lấy khóa | Task settle hoặc caller bị ngắt | Callback đang giữ khóa | Không | Không | Mất | Yêu cầu abort, giữ khóa tới khi settle | Có | Coordinator blocked khi còn nghi vấn | Promise settle và release khóa riêng |
| Launch Nối | 90 s | chatgptLoginUiHandoff.ts waitForNoiLaunch, autoCreateNoiProductionBridge.ts waitForNoiStartup | P sau gọi runQuickCreate trong khóa | uiReady, completion sớm, abort hoặc timer | Phần tạo còn lại, Run và placement trước bàn giao | Không | Không | Mất | Abort rồi còn await fullRun | Có | STARTUP_TIMEOUT khi đúng lỗi | uiReady chỉ chứng minh sẵn sàng |
| Retry trước Run | min(20 s, max(5 s, settings.timeoutMs)), 80 vòng, nghỉ 250 ms | L retryWindowMs | Vào vòng retry sau lượt đầu | Hết pending, vòng, hạn hoặc hủy | Chặn lượt mới trước dispatch, không cắt await | Có thể | Có thể | Mất | Dừng thử | Có | Kết quả từng dispatch | firstStartAt riêng |
| Đặt cửa sổ | 90 s, ổn định 750 ms | L watchAndPlaceProfileWindows và P 147 | Gọi watcher | Quan sát đủ, hủy hoặc hết hạn | Theo dõi placement, có thể chồng Run | Không | Không | Mất | Job thiếu placement không được admit | Có | admissionError nếu không release được | onPlaced từng profile |
| Kiểm lại dispatch | 5 s | L helperReconciliationDeadline | Sau vòng dispatch | Hết phần thời gian còn lại hoặc có bằng chứng | Chung cho batch | Không | Không | Mất | Chuyển sang đánh giá trạng thái | Có | Chưa chứng minh Helper sẵn sàng | Quan sát Helper |
| Watchdog Helper | 60 s rồi mốc 240 s, bước ≤250 ms | L startupTimeoutMs | firstStartAt trước lookup | Ready, hủy hoặc kiểm lại sau hạn | Gồm thời gian đã trôi trước khi vào watchdog | Có thể | Có thể | Mất | Kiểm lại readiness | Có | CHATGPT_EXTENSION_NOT_READY nếu thiếu | Presence, không chứng minh xác thực |
| Bootstrap | 120 lượt, ≤119 khoảng 500 ms, thành công nghỉ 800 ms | H/content.js 848–870 | Gọi presence | Có kết quả cho phép reload hoặc hết lượt | 59,5 s chỉ là tổng khoảng nghỉ giữa lượt | Không | Không | Document mới mất timer | Ngừng vòng | Có | Chưa xác nhận nếu thiếu phản hồi | Phản hồi từng callback |
| Kênh native | Control 12 s, slowUi và screenshot 30 s, idle 30 s | H/native_bridge_client.js pump | Sau dequeue và connect, trước post | Response, lỗi hoặc hạn | Mỗi kênh riêng, loại cả hàng đợi native | Không | Không | Mất | Vô hiệu thế hệ kênh, idle chỉ ngắt kết nối rảnh | Có | native_timeout | Chưa xác nhận bên nhận |
| Proxy ready | 65 s, poll 1 s | H/noi-proxy-worker-api.js waitReady | Sau serial và lock, trước getReady | READY hiện hành hoặc kiểm tra quá hạn | Không chặn cứng getReady đang chạy | Không | Không | Mất | Trả view gần nhất | Có | ready theo checkedAt và expiresAt | Chỉ là readiness |
| Proxy message | 6 s | H/noi-proxy-worker-api.js send | Mỗi sendMessage | Trả lời hoặc timer | Mỗi RPC | Không | Không | Mất | Trả null | Có | Thiếu ACK, phải xét receipt | Không chứng minh chưa gửi |
| Proxy result | 120 s, kẹp 1 ms–180 s, poll ≤250 ms | B waitForTrialNoiProxyResult | Sau kiểm tra ID | Có result kể cả PENDING, mất quyền, hủy hoặc hạn | Xét result trước remaining | Không | Không | Mất | Throw nếu thiếu | Có | PENDING hoặc chưa xác nhận | Job và request hiện hành |
| Proxy theo attempt | 120 s, kẹp như trên | B waitForTrialNoiProxyResultForAttempt | Sau kiểm tra attempt | Terminal, lỗi, mất owner hoặc hạn | Mỗi lần chờ con ≤2 s, nghỉ 250 ms sau PENDING | Không | Không | Mất | Có thể lỗi sớm nếu lần con thiếu result | Có | Chưa xác nhận | Kiểm lại attempt sau await |
| Quyền đọc proxy | 2,5 s | B noiNextStatusAt, S entry.nextAt | B cấp grant hoặc S nhận lại PENDING | Presence hoặc tick đủ điều kiện kế | Hai mốc độc lập, S có thể quan sát lần đầu ngay | Không | Không | Mất lịch RAM, giữ checkpoint | Cho phép kiểm tra nếu còn đúng owner | Có | PROXY_PENDING hoặc cô lập khi mất nguồn | H/noi-bootstrap-worker.js chỉ đọc một lần mỗi grant, không còn 90 lượt cũ |
| Gỡ hold | 8 lần, ≤7 khoảng 250 ms | L releaseTrialNoiNetworkHold | Bắt đầu xác minh | Đúng hoặc hết lượt | Chưa gồm thời gian mỗi await | Không | Không | Mất | Trả false | Có | Chưa gỡ hold qua đường này | Kết quả verifier |
| Login cũ | 3 phút | P autoCreateLoginDeadline | Khi bọc drain hoặc batchPromise | Promise settle hoặc timer | Hai nhánh cũ, Nối dùng fullRun.then | Có thể | Có thể | Mất | Abort và reject | Có | AUTO_CREATE_LOGIN_TIMEOUT | Không chứng minh sai thông tin |
| LOGIN_PENDING V2 | 3 phút | S AUTO_CREATE_LOGIN_PENDING_TIMEOUT_MS | Ghi deadlineAt | Completion hoặc reconcileSlots đủ điều kiện | Tick Nối return trước reconcileSlots | Có thể | Có thể | Giữ deadlineAt nếu đã lưu | Thiếu completion khi kiểm tra và không có task thì cô lập | Có | STALE_ISOLATED trên nhánh áp dụng | Registry và completedLogins |
| LOGIN_UNCONFIRMED | 2 phút | S AUTO_CREATE_UNCONFIRMED_RETRY_MS | updatedAt | Kiểm tra lại khi running | reconcileSlots ngoài Nối | Có thể | Có thể | Giữ updatedAt | Cô lập sau kiểm owner | Có | login_unconfirmed | Không tự đăng nhập lại |
| Chờ callback | 60 phút + 5 s | L resultWaiter.admit | admit sau placement, hoặc ngay khi không sắp cửa sổ | Event hợp lệ, abort hoặc timer | Listener đăng ký trước Run có thể settle trước admit | Có thể | Có thể | Mất | Reject waiter | Có | Thiếu event, không suy ra outcome | Predicate và trạng thái settled |
| TTL job | 60 phút thông thường | B register và isExpired, L ttlMs | Đăng ký | Xóa job hoặc hết TTL | loginUntilStopped miễn TTL này | Có thể | Có thể | Job RAM mất | Từ chối job hết hạn | Có | Mất quyền hiện hành | expiresAt, không phải thời hạn toàn luồng |
| Khôi phục thủ công | TTL mặc định tối đa 12 phút, listener riêng 60 phút | B retainForManualRecovery và L listenerExpiry | Khi giữ lại theo nhánh | Xóa nonce hoặc listener tương ứng | Mốc riêng, không gia hạn Promise đã settle | Không | Không | Mất | Dọn bộ nhớ | Có | Không tạo outcome thứ hai | Listener còn không chứng minh quyền |
| Input | Queue 20 s, lease 15 s, biên 500 ms | B LOGIN_INPUT_* và H/service_worker.js | Xếp hàng hoặc cấp lease | Hết hạn, mất quyền hoặc trả lease | Hàng input độc lập | Không | Không | B mất RAM | Từ chối khi sát hạn | Có | login_input_lease_lost ở worker | Không thu hồi input đã gửi |
| Bàn giao | min(now + 35 s, loginExpiresAt nếu có) | H/content.js requestAutoCreateCtrlShift9, H/service_worker.js gla_verified_handoff, U/graded-checkout-background.js start | Trước authorize | Receipt hợp lệ còn hạn hoặc timeout khi chờ phản hồi | Authorization tiêu ngân sách nhưng không được timer cắt ngang | Không | Không | Mất timer, receipt có thể còn | Không xác nhận, lỗi gửi chỉ hỏi queryOnly | Có | handoff_unconfirmed hoặc accepted | created hoặc same_run đúng owner và run, không chứng minh workflow xong. Không thấy cặp 250 ms và 30 s cũ trên đường này |
| Gia hạn native | TTL mặc định 12 phút, interval max(1 ms, min(60 s, TTL/3)) | B scheduleNativeAuthRenewal | Sau start hoặc lần ghi trước settle | Timer gọi ghi, stop hoặc đổi generation | Một chu kỳ mỗi lần, I/O có thể kéo dài | Không | Không | Timer mất, file có hạn riêng | Lỗi ghi cảnh báo, chu kỳ sau kiểm lại | Có | File chỉ cập nhật khi ghi được | Với TTL test 600 ms, thay handle sau 200 ms là hợp lệ |
| Tuổi slot | 20 phút | S slotExceededMaximumAge, scheduleNoiExpiryChecks | createdAt | Tick đủ điều kiện sau mốc | Không cắt cưỡng bức task đang chạy, có điều kiện loại trừ | Có | Có | Giữ createdAt | Thiếu danh tính thì cô lập, chỉ thử Stop theo guard và checkpoint | Có | slot_expired_unconfirmed hoặc may_have_run nếu đã đánh dấu | Chỉ giải phóng sau bằng chứng riêng |
| Stop | 5 s mặc định mỗi lần, tối thiểu 1 ms | S withinStopDeadline, withStateWriter | Từng chặng readiness, writer, drain, lưu completion | Settle hoặc hết ngân sách chặng | Không có một hạn tổng 5 s | Không | Không | Mất timer, giữ trạng thái đã lưu | Báo incomplete nếu thiếu bằng chứng | Có | Owner chưa rõ được giữ | Drain và persistence riêng |
| Kiểm kê process | 15 s mỗi lệnh | autoCreateProcessOwnership.ts 96,150 | Gọi PowerShell | Kết thúc hoặc timeout | Riêng mỗi truy vấn | Không | Không | Mất | Không xác minh được | Có | Thiếu bằng chứng process | Timeout không chứng minh process đã thoát |

Đo queue từ lúc xếp hàng tới lượt, đo lock từ lúc tới lượt tới khi lấy được khóa, đo execution từ khi task bắt đầu và đo callback từ khi admit. Tổng elapsed cần hai mốc cùng operation. Các khoảng có thể lồng nhau, không cộng các ngân sách. Timer có thể chạy muộn khi event loop bị chặn. Deadline đã qua, yêu cầu hủy và xác nhận đã hủy là ba sự kiện khác nhau. Không coi Promise bị reject hoặc signal aborted là bằng chứng tác dụng bên ngoài đã dừng. Bảng không xác nhận hành vi production hay thời gian thực tế của GoLogin.

## F11-C · Liên kết sự kiện

Dùng mã định danh đã che cho log và requestId riêng cho từng phép đo. BOUND cho biết có ngữ cảnh liên kết, UNBOUND báo thiếu liên kết. Đối chiếu owner, generation, operation và slot trước khi dùng kết quả. Không suy từ ACK sang hoàn thành. Khi mất ACK rồi gặp NOT_SENT, bridge phải giữ trạng thái chưa rõ. Test đã tái hiện phản hồi 200 thay vì 409 và kiểm tra lại sau sửa. Không dựa vào thứ tự dòng log để xác định owner.

## F11-D · Quyền riêng tư

Lọc trường và giá trị theo danh sách cho phép trước khi xuất. Test với dữ liệu giả kiểm tra dòng JSONL cuối, console, sink, getter thay đổi, định danh riêng, lỗi serialize và lỗi ghi. Không thấy canary bị lộ trên các đường đã thử. Test kiểm tra lần ghi tiếp theo vẫn dùng được. Auto Create từ chối screenshot trước giải mã. IPC và renderer dùng trạng thái rút gọn. Nhật ký TAP lưu tên test và thống kê. Không suy rộng kết quả sang crash dump hệ điều hành, công cụ ngoài hay dữ liệu cũ trên máy khác.

## Chín job đồng thời

Chín owner cùng LOGIN_PENDING. Callback xen kẽ qua Pause và Stop, tám receipt trước callback còn lại, cuối cùng đủ chín. Mỗi owner khớp đúng một receipt, đúng profile, đúng slot, một sự kiện BOUND, không lộ profileId thô. Ba nhóm success, unknown và failed được kiểm tra theo chỉ số. Khi Stop, số tài khoản thành công tại điểm kiểm tra vẫn bằng 0. Duplicate, restart, stale owner và thay thế được kiểm tra trong các ca riêng. Đây là mô phỏng, chưa đo tải chín trình duyệt thực.

## Review độc lập và giới hạn

Reviewer tìm các đường bỏ sót ở kết quả đồng bộ, xung đột manual, IPC lần đầu, phản hồi cũ, thời điểm admission, nối coordinator và Stop khi chuẩn bị. Đã sửa và chạy lại. Hai VM trích đoạn extension thiếu helper đánh dấu TOTP gây treo hoặc sai lifecycle. Đã nạp hàm thật và Web Crypto. Review cuối xác nhận giữ assertion và xử lý xung đột email sau TOTP. Không còn blocker mới trong phần đã review.

Ba suite noiScopedCommandsTrial, noiScopedOwnerBindIntegration và noiWorkerCommandSignerTrial cần bộ gốc tại ../noi-helper-integration-trial/extension. Khi có đủ dependency, chạy lại ba file *.test.ts trong src/core rồi chạy lại bộ rộng. Cần kiểm chứng riêng việc mất kết nối, khởi động lại tiến trình thực, khóa file, độ trễ, hành vi đóng profile và đầu ra log trên môi trường được phép. Khả năng quan sát xuyên tiến trình khi mất mọi định danh vẫn là giới hạn. Dừng tại Phase 4.

## Lệnh tái kiểm tra từ Operator

```powershell
$t='node_modules/.bin/tsx.cmd'
& $t --test --test-reporter=tap --test-concurrency=2 src/core/autoCreateEvidence*.test.ts src/core/autoCreateTiming.test.ts src/core/autoCreateCapabilities.test.ts src/core/autoCreateSupervisor.test.ts src/core/noiPendingEvidence.test.ts src/desktop/autoCreateIpcSession.test.ts src/desktop/renderer/autoCreateControls.test.ts src/utils/autoCreateDiagnostics.test.ts src/chatgptNativeAuthLifecycle.test.ts
$core = Get-ChildItem src/core/autoCreate*.test.ts,src/core/noi*.test.ts,src/noi*.test.ts | Where-Object Name -NotMatch '^noi(ScopedCommandsTrial|ScopedOwnerBindIntegration|WorkerCommandSignerTrial)\.test'
& $t --test --test-reporter=tap --test-concurrency=2 $core.FullName src/chatgptExtensionBridge.test.ts src/chatgptConfigBootstrap.test.ts src/chatgptAutoCreateOfferGate.test.ts src/chatgptOfferRotationStorage.test.ts src/helperPageCrashGuard.test.ts src/core/chatgptLoginUiHandoff.test.ts
& $t --test --test-timeout=90000 --test-reporter=tap --test-concurrency=2 src/core/autoCreate*.test.ts src/core/noi*.test.ts src/noi*.test.ts src/chatgpt*.test.ts
& $t --test src/chatgptSignupTriggerCleanup.test.ts src/chatgptLoginLaunchGate.test.ts src/core/autoCreateEvidence.test.ts
npm.cmd run typecheck
```

## Tệp khác snapshot đầu kỳ

So sánh theo nội dung, bao gồm thay đổi đồng thời trong workspace, không quy tác giả theo thời gian sửa. Hai tài liệu cập nhật là AUTO_CREATE_FIX_PROGRESS.md và AUTO_CREATE_PHASE_4_REPORT.md.

### Mã thực thi

- `extensions/chatgpt-login-helper/content.js`
- `extensions/chatgpt-login-helper/noi-bootstrap-worker.js`
- `extensions/chatgpt-login-helper/noi-bootstrap.js`
- `src/core/autoCreateCapabilities.ts`
- `src/core/autoCreateControlStore.ts`
- `src/core/autoCreateEvidence.ts`
- `src/core/autoCreateNoiPipeline.ts`
- `src/core/autoCreateProduction.ts`
- `src/core/autoCreateRegistry.ts`
- `src/core/autoCreateSupervisor.ts`
- `src/core/autoCreateTiming.ts`
- `src/core/autoCreateTypes.ts`
- `src/core/automationCoordinator.ts`
- `src/core/chatgptExtensionBridge.ts`
- `src/core/chatgptLoginBatchService.ts`
- `src/core/chatgptLoginTypes.ts`
- `src/core/noiExtensionProxyBridge.ts`
- `src/desktop/autoCreateIpcSession.ts`
- `src/desktop/ipc.ts`
- `src/desktop/preload.ts`
- `src/desktop/renderer/pages/AutoCreate.tsx`
- `src/gologin/profileRuntime.ts`
- `src/utils/autoCreateDiagnostics.ts`
- `src/utils/logger.ts`

### Regression tests

- `src/chatgptAutoCreateLifecycle.test.ts`
- `src/chatgptFastStart.test.ts`
- `src/chatgptLoginLaunchGate.test.ts`
- `src/chatgptLoginPasswordChoice.test.ts`
- `src/chatgptNativeAuthLifecycle.test.ts`
- `src/chatgptSignupTriggerCleanup.test.ts`
- `src/core/autoCreateCapabilities.test.ts`
- `src/core/autoCreateEvidence.test.ts`
- `src/core/autoCreateEvidenceStorage.test.ts`
- `src/core/autoCreateNoiPipeline.test.ts`
- `src/core/autoCreateSupervisor.test.ts`
- `src/core/autoCreateTiming.test.ts`
- `src/core/noiExtensionProxyBridge.test.ts`
- `src/core/noiPendingEvidence.test.ts`
- `src/core/noiPendingIntegration.test.ts`
- `src/desktop/autoCreateIpcSession.test.ts`
- `src/desktop/renderer/autoCreateControls.test.ts`
- `src/helperPageCrashGuard.test.ts`
- `src/utils/autoCreateDiagnostics.test.ts`

## Danh mục ca trọng tâm đã đạt

- idle bridge renews auth past its original TTL and the actual native relay still forwards
- repeated start keeps one renewal timer and restart renews again
- stop drains a pending renewal then removes auth without later recreation
- temporary renewal write failure reports no secrets and recovers next cycle
- persistNativeAuthState false never creates an auth file or renewal timer
- auth cleanup failure remains visible and does not prevent a successful restart
- Resume decision {"stopRequested":true}
- Resume decision {"retainedNoiOwners":true,"needsNoiTransport":true}
- Resume decision {"retainedNoiOwners":true,"noiTransportAvailable":true}
- Resume decision {"hasAccounts":false}
- Resume decision {"pendingTasks":true}
- Resume decision {"reconciliationRequired":true}
- Resume decision {"pauseRequested":true}
- Resume decision {"mode":"stopped"}
- a stale Start cannot become Resume and a stale Resume cannot become Start
- newer push survives a delayed poll, duplicate, stale command response and replaced run
- non-start IPC errors expose only fixed messages
- Missing MFA code cannot authorize terminal assignment or cleanup
- Batch result login_success / undefined keeps evidence separate from reducer permissions
- Batch result already_logged_in / already_logged_in_preexisting keeps evidence separate from reducer permissions
- Batch result invalid_credentials / undefined keeps evidence separate from reducer permissions
- Batch result invalid_totp / code_rejected keeps evidence separate from reducer permissions
- Batch result manual_action_required / manual_action:email_verification keeps evidence separate from reducer permissions
- Batch result manual_action_required / undefined keeps evidence separate from reducer permissions
- Batch result manual_action_required / auto_create_offer_gate_upgrade keeps evidence separate from reducer permissions
- Batch result manual_action_required / auto_create_offer_gate_unconfirmed keeps evidence separate from reducer permissions
- Batch result manual_action_required / auto_create_ctrl_shift_9_handoff_unconfirmed keeps evidence separate from reducer permissions
- Batch result manual_action_required / auto_create_ctrl_shift_9_exhausted keeps evidence separate from reducer permissions
- Batch result manual_action_required / auto_create_ctrl_shift_9_timeout keeps evidence separate from reducer permissions
- Batch result proxy_or_page_slow / undefined keeps evidence separate from reducer permissions
- Batch result page_timeout / undefined keeps evidence separate from reducer permissions
- Batch result offer_missing / undefined keeps evidence separate from reducer permissions
- Batch result extension_not_reloaded / undefined keeps evidence separate from reducer permissions
- Batch result undefined / undefined keeps evidence separate from reducer permissions
- Batch result unknown / undefined keeps evidence separate from reducer permissions
- Batch result unexpected / undefined keeps evidence separate from reducer permissions
- Batch result offer_verified / undefined keeps evidence separate from reducer permissions
- Batch result success / undefined keeps evidence separate from reducer permissions
- Batch result manual_login_observed / undefined keeps evidence separate from reducer permissions
- Batch result handoff_unconfirmed / undefined keeps evidence separate from reducer permissions
- Batch result email_verification / undefined keeps evidence separate from reducer permissions
- Absent callbacks, failed operations, slow pages and pending manual verification remain distinct
- Conflicting result is held, unknown reason and extensions do not leak into durable or UI records
- manual intervention conflicts with asserted success
- email verification after TOTP has a dedicated durable reason and unknown authentication
- evidence survives restart and registry discards extensions and inconsistent evidence
- completion inbox stores only normalized evidence and restart preserves deduplication
- supervisor creates sequentially to nine reserved slots and never a tenth
- pause blocks replenishment and cooperative Stop retains unverified ownership
- unknown runtime keeps its slot and cannot create a replacement
- invalid credentials clean the profile and advance to the next account
- invalid credentials always stop the owned browser before freeing a slot when cache deletion is off
- a drained batch persists stopped instead of idling in running with zero slots
- synchronous success finalization receives the exact operation effect context
- synchronous invalid finalization receives the exact operation effect context
- a synchronous profile start failure rotates through new proxies and exhausts cleanly
- an asynchronous failed browser start retries the same profile with a different proxy
- synchronous success retries the same durable effect after finalize fails once
- an unconfirmed offer preserves the profile for review without retrying
- Upgrade stops the owned profile, changes proxy, restarts once, then closes after a second Upgrade
- Upgrade proxy retry can recover on its second offer check
- closing a profile under offer review does not requeue the same account
- a completed offer verification can never requeue the same account after profile closure
- unclassified failed login result preserves the running profile
- unclassified unknown login result preserves the running profile
- a running unconfirmed login is isolated for review after its bounded recovery deadline
- a preserved unconfirmed profile entering closed grace is not retried immediately
- an observed closed profile no longer reserves a window placement slot
- a closed profile is detected before RESTARTING recovery can reopen it
- a preserved unconfirmed profile returning during closed grace stays unconfirmed
- concurrent ticks share one create pipeline
- production parallel mode reserves all nine vacancies while the shared proxy batch is still loading
- a blocked owner inspection cannot prevent six retained owners from reserving three proven vacancies
- a legacy suspect result is isolated after inspection without stopping or replaying an active workflow
- a late suspect inspection cannot isolate a newly active workflow
- an unchanged reconciliation does not immediately reschedule an inspect loop
- Start reclaims only unnamed pre-effect restart slots before filling capacity
- restart retains unnamed CREATE_INTENT without proof Create did not run
- restart retains unnamed CREATING without proof Create did not run
- cleanup transition and replacement reservation use the current persisted registry
- Pause during proxy acquisition releases the intent and Resume continues the same queue
- a failed cleanup remains reserved and is reconciled on a later tick
- a failing cleanup cannot block an independent queued account from filling remaining capacity
- failed slot removal persist keeps the owner until a later reconciled removal
- a profile closed during proxy rotation is detected instead of being restarted
- running rotation recovery still performs readback instead of assuming the pending proxy committed
- a pasted reserved account rebinds to its existing owned profile after app restart
- a preserved unconfirmed login rebinds after Operator restart without retrying or stopping
- a rebound pending account is queued again when its persisted profile is stopped
- orphaned legacy reserved assignment without an owned slot may enter a new queue
- terminal assignments without an active owned slot may be explicitly reused
- verified account reuse: active
- verified account reuse: closed
- verified account reuse: missing
- verified account reuse: wrong_id
- verified account reuse: wrong_name
- verified account reuse: old_job
- verified account reuse: wrong_account
- verified account reuse: duplicate_slot
- verified account reuse: duplicate_row
- verified account reuse: missing_id
- verified account reuse: failed
- verified account reuse: no_slot
- verified account reuse: no_ledger
- verified account reuse: wrong_receipt
- verified account reuse: not_running
- verified account reuse: stale
- verified account reuse: unknown_status
- verified account reuse: foreign_id
- verified account reuse: reserved_orphan
- verified account reuse: legacy_confirmed
- verified account reuse: legacy_ledger_id
- verified account reuse: legacy_no_binding
- verified account reuse: legacy_no_name
- verified account reuse: legacy_no_correlation
- verified account reuse: legacy_wrong_account
- verified account reuse: legacy_wrong_job
- verified account reuse: legacy_wrong_name
- verified account reuse: legacy_no_ledger
- verified account reuse: legacy_no_confirmed_id
- verified account reuse: legacy_wrong_id
- verified account reuse: legacy_duplicate_row
- verified account reuse: legacy_closed
- verified account reuse: legacy_failed
- verified account reuse: legacy_recovered
- verified account reuse: legacy_foreign_id
- proxy allocation failure before Create returns the account and slot to the queue
- a pre-intent Create failure releases its slot and account instead of creating a ghost owner
- a post-intent Create failure remains isolated for exact reconciliation
- restart retains an unnamed CREATE_UNKNOWN slot when receiver may already have created a profile
- restart converts a running STARTING owner without a receipt into bounded login recovery
- failed slot reservation persist rolls back capacity before the next tick
- pending login does not block creating another profile below the slot target
- a persisted LOGIN_PENDING slot without a live waiter is reconciled instead of blocking forever
- an asynchronous missing-offer result remains isolated for review
- an asynchronous Upgrade performs one proxy retry and closes after the second Upgrade
- a current-run isolated Upgrade is migrated into the proxy retry path
- workflow ownership cannot be granted while an Upgrade retry is stopping or editing a profile
- an Upgrade retry exception is isolated and never replays the proxy mutation
- a persisted second Upgrade is cleaned up even without an in-memory account
- a workflow lease arriving during second-Upgrade inspection wins over stale cleanup
- an active workflow lease is durably revoked before migrating an isolated Upgrade
- a profile exceeding the 20-minute slot lifetime is stopped, verified absent, and releases its slot
- a slot younger than 20 minutes remains owned
- an expired ambiguous slot retains its owner for reconciliation
- an asynchronous unclassified login failure preserves the running profile
- Stop retains an aborted login as unconfirmed without a durable completion store
- Stop bounds an uncooperative completion and preserves its unresolved owner
- transient finalize failure retains the completion and commits it on a later tick
- a first inbox write failure retains the completion payload until durable acceptance
- a crash between state transition and inbox ACK cannot apply one completion twice
- failed registry commit rolls back the in-memory completion marker before retry
- completion retry exhaustion isolates the owner and cannot resume on later ticks
- a login completion that never settles is isolated after its independent deadline
- an active workflow lease fences health rotation and records external owner loss
- terminal workflow success persists cleanup intent for retryable profile Stop
- workflow preparation atomically recovers a confirmed CREATE_UNKNOWN owner before granting its lease
- workflow preparation refuses ambiguous CREATE_UNKNOWN owners without recovery or a lease
- restart reconciles a durable active lease before any profile mutation
- restart rebinds a successful active workflow owner without requeue or Create
- restart hydration preserves the exact operation ID for ledger finalization
- restart restores a future completion retry as pending and cannot replay login
- recovery retry preserves the exact operation binding through strict v2 finalization
- a workflow lease granted while stop is queued fences the stop at its final mutation boundary
- a failed older transition cannot roll back a concurrently arriving workflow lease
- Stop serialized behind a failed transition remains durably stopped
- Stop returns bounded and keeps an admission barrier while the state writer is hung
- Stop remains bounded when its own stop-intent save never settles
- Stop remains bounded when stop-incomplete persistence never settles
- Stop remains bounded when stop-reset persistence never settles
- Stop aborts admission before a stalled registry readiness can resolve
- parallel admission claims 1 accounts once while the first pipeline persist is delayed
- parallel admission claims 2 accounts once while the first pipeline persist is delayed
- a reservation save failure rolls back the slot and account before another admission
- an error after reservation commit keeps the claim and pauses admission
- a reservation failure with unreadable commit state retains the claim and pauses
- Stop while a reservation save is blocked prevents dispatch after release
- control decisions match committed state, failed pause, replay and restart
- nine pending owners retain distinct receipts and diagnostic identities across Pause and Stop
- email verification after TOTP closes only the owned profile, retains account and cache across restart
- Stop aborts admission even if safety preparation settles after Stop completes
- admission deadline delta -1
- admission deadline delta 0
- admission deadline delta 1
- delayed event loop, overlapping cancellation and callback in progress do not imply external completion
- queued cancellation cannot execute and timing separates lock and execution
- Auto Create refuses screenshot before decoding image data
- protocol reason survives business result mapping without its private suffix
- one timing observer retains its request across cancellation and settlement
- pending status refreshes existing request without preparing another change
- status alone cannot initiate a request after restart or switch request IDs
- wrong request, historical receipt and abort while awaiting a result never unlock connectivity
- late PENDING cannot downgrade terminal success
- bridge grants only bounded read-only status after lost ACK and PENDING, then freezes APPLIED
- revocation after PENDING prevents late result, status or change
- a superseded bootstrap document cannot report or regain APPLIED
- malformed status tuples cannot poison a valid pending request
- retry a confirmed pre-dispatch failure using the same request identity
- ambiguous status cannot rearm change and late verified evidence can settle unknown
- fake IPC first Start admits the old target and starts replacement with a newly initialized registry
- fake IPC rejects stale admission before replacing or starting
- fake IPC Stop during replacement cancels pending Start
- fake IPC stale status from replaced supervisor never receives a newer revision
- Stop invalidates the admitted target before the replacement status settles
- rendered Resume availability agrees with core for every blocking condition
- rendered Pause follows core and in-flight controls are disabled
- creation trace labels are finite and validated at JSONL, sink and console
- changing accessor cannot bypass lifecycle allowlist and registered private IDs stay private
- structured final output uses opaque scoped IDs, bounded fields, and explicit unbound status
- serialization and sink errors are sanitized, surfaced and do not poison the next write
