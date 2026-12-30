# Báo cáo Phase 5 · GoLogin Operator

## Phase 5 · CURRENT_PHASE 5 · PHASE_STATUS COMPLETE_OFFLINE

**FINDING_STATUS** P5-A, P5-B, P5-C, P5-D, P5-E, P5-F và P5-G đều FIXED_OFFLINE. Kiểm tra độc lập đã kết thúc. Đủ điều kiện đưa vào Final Audit năm phase khi được giao. Chưa chạy Final Audit hoặc xác minh production.

**BASELINE_STATUS và REGRESSION_CLASSIFICATION** Thư mục không có Git. Đối chiếu với bản sao trước sửa ở work/p5/base. Phase 4 ghi wide 1148 đạt, 3 lỗi nạp. Lượt này lọc ca dùng browser và process thật nên mẫu khác. Ba lỗi cùng tên và dependency còn nguyên. Lỗi mới 12 job đã sửa. Không còn regression mới đã biết thuộc phạm vi đã chạy.

**TEST_RESULTS** Theo thứ tự PASS / FAIL / SKIP / CANCELLED, Phase 5 đạt 151/0/0/0, gate 1–3 đạt 777/0/0/0, Phase 4 đạt 217/0/0/0, extension và evidence đạt 43/0/0/0, Uzebekistan đạt 315/0/0/0, wide 1129/3/0/0. Typecheck và ba syntax check trả 0. Các tập có giao nhau.

**ROOT_CAUSES và COMPLETED_CHANGES** Sửa cách đọc inventory thiếu dữ liệu, phát hiện PID dùng lại, chặn xác nhận khởi động thiếu process, kiểm tra owner trước thao tác, lưu ý định trước khi gửi Stop, kiểm tra lại sau restart và giới hạn dữ liệu chẩn đoán. Đây là lỗi hoặc rủi ro trong mã. Chưa quy được nguyên nhân cho từng sự cố cũ.

**INVARIANTS và ARCHITECTURE_DECISIONS** Chỉ tác động lên đúng owner hiện tại. Giữ slot và receipt nếu kết quả chưa rõ. REJECTED_APPROACHES gồm nhận diện theo tên, PID hoặc cổng đơn lẻ, suy diễn từ ACK và phát lại khi timeout. PROCESS_EVIDENCE_MODEL phân biệt running, stopped, unknown. PROCESS_IDENTITY_RULES ràng buộc ID, thư mục chuẩn, PID, thời điểm tạo và quyền hiện tại. FAILURE_CLASSIFICATION chỉ thử lại có giới hạn với CommandLine không đọc được.

**SUBAGENT_FINDINGS** Đã sửa kiểm tra PID ngoài nhóm browser, rotation recovery và xác minh lại từng đích placement. Review cuối không còn phát hiện chặn offline. PRIVACY_VERIFICATION đã qua các ca canary tại JSONL, sink và console. TEST_COMMANDS và danh sách suite đầy đủ ở phụ lục AUTO_CREATE_PHASE_5_REPORT.md.

**KNOWN_LIMITATIONS và BLOCKERS** Ba trial thiếu noi-native-owner-bind.js. Chưa kiểm chứng CIM, GoLogin, cửa sổ và hành vi thoát thật. Cache tự động vẫn bị khóa. Không có blocker còn lại cho phạm vi offline Phase 5.

**REMAINING_TASKS và NEXT_EXACT_ACTION** Dừng ở nghiệm thu offline. Khi được giao Final Audit, bắt đầu tại src/core/autoCreateSupervisor.ts, hàm reconcileNoiCleanup. Đối chiếu claim và receipt qua restart với productionProcessChecks, chạy autoCreateNineProcesses.test.ts và autoCreateSupervisorP5.test.ts. Yêu cầu chỉ hai Stop đúng đích trong mỗi hoán vị, không replay, đủ chín receipt và giữ các slot 4–9.

## Kết quả theo hạng mục và thay đổi trạng thái

| Hạng mục | Trước sửa hoặc rủi ro thấy trong mã | Hành vi đã kiểm tra sau sửa | Bằng chứng chính |
|---|---|---|---|
| A · Inventory | Dữ liệu thiếu có thể bị hiểu là không có candidate | Kiểm tra kết quả provider, count, từng record, đường dẫn tuyệt đối và switch. Từ chối JSON hỏng, dòng trùng, lệnh mơ hồ | autoCreateProcessOwnership, ca 64–78 trong focused |
| B · Lỗi quan sát | Thử lại ở nhiều lớp có thể đánh mất nguyên nhân | Quét mới một lần với CommandLine không đọc được, so sánh hai lần và tôn trọng hủy | focused 58–61, 79–85 |
| C · Danh tính | PID cũ có thể chuyển sang executable khác. Cổng và HWND cũng tái sử dụng được | Giữ PID mong đợi trong truy vấn, kiểm tra creation ticks, process chính, listener và đích chuyển cửa sổ | focused 63, 77–78, 87, 115–120 và windowProfilePlacementLimits |
| D · Phân loại | Startup có thể ghi thành công khi chưa tìm thấy thư mục | Lấy thư mục và identity từ cùng quan sát hợp lệ, đối chiếu UI và process. Thiếu bằng chứng thì dừng xác nhận | autoCreateProductionProcess, focused 88–101 |
| E · Stop và release | ACK có thể đến trước lúc process thoát, dòng UI có thể đổi | Kiểm tra đúng dòng ở lúc click, ghi claim trước gửi, xác minh vắng mặt và owner trước giải phóng | chatgptLoginVerificationClose, autoCreateSupervisorP5, autoCreateNineProcesses |
| F · Khởi động lại | Dữ liệu cũ có thể bị dùng lại làm quyền thao tác | Đọc lại checkpoint, không gửi lại lệnh chưa rõ kết quả. Đọc settings chỉ đọc, đối chiếu route, process và owner hai phía | autoCreateNoiRegistry, automationCoordinator, focused 97–110 |
| G · Chẩn đoán | Lỗi provider có thể mất nguyên nhân hoặc mang dữ liệu nhạy cảm | Chỉ xuất mã hữu hạn, ID phạm vi hẹp hoặc UNBOUND. Kiểm tra dữ liệu đã tuần tự hóa và lỗi sink | autoCreateDiagnostics, focused 95 và mô hình chín profile |

### BROWSER_COMMAND_UNAVAILABLE và bốn sự cố cũ

Review cũ ghi nhận bốn lỗi do người dùng cung cấp. Mã có thể gặp browser mà CommandLine trống, kể cả browser chưa xác định được liên quan tới slot nào. Khi đó không thể loại trừ việc process dùng thư mục đích. Một process như vậy có thể ảnh hưởng nhiều lần kiểm kê. Bốn lỗi chưa chứng minh có bốn process khác nhau. Mã cũ đã có một lượt thử lại và giới hạn 15 giây mỗi lần gọi PowerShell. Vấn đề còn lại là phân biệt bằng chứng sau lần quét mới và tránh báo thành công khi chưa gắn được process.

Test giả lập được các trường hợp thông tin xuất hiện trở lại, tiếp tục thiếu, PID đổi thời điểm tạo và record biến mất. Không có chuỗi quan sát đã khử nhạy cảm gắn với từng incident, nên chưa xác định được quyền đọc, thời điểm thoát, lỗi provider hay nguyên nhân khác. Cũng chưa biết từng lỗi xảy ra trước hay sau tác dụng phía nhận proxy. Nếu điều tra sau này, cần đối chiếu build, thời gian có múi giờ, generation, attempt, mã bước, loại lỗi và receipt bằng ID giả nhất quán. Không cần lưu lệnh thô.

## Mô hình bằng chứng

| Quan sát | Phạm vi kết luận | Hành động |
|---|---|---|
| running | Một browser chính khớp chính xác thư mục và identity hiện tại | Đối chiếu thêm owner, generation, operation, UI và quyền thao tác tại thời điểm sử dụng |
| stopped | Lượt đọc hoàn chỉnh không còn bằng chứng sử dụng thư mục, không có mâu thuẫn | Có thể xét release khi đủ các điều kiện nghiệp vụ và lưu trạng thái thành công |
| unknown | Thiếu dữ liệu, chỉ còn process con dùng thư mục, mâu thuẫn hoặc bị hủy | Giữ quyền đang có và chờ đối soát, không cấp quyền mutation |
| Claim may_have_run | Lệnh có thể đã tới receiver, kể cả khi thiếu ACK | Đọc lại trạng thái thực tế, không tự động gửi lại |
| Registry cũ thiếu identity | Chỉ có thông tin lịch sử | Có thể chứng minh vắng mặt bằng lần đọc mới. Không dùng bản ghi cũ để Stop |

### Phân loại lỗi và xử lý

| Nhóm | Phân biệt | Quyết định |
|---|---|---|
| Không đọc được lệnh | PERSISTENT, RECOVERED, DISAPPEARED, PID_REUSED hoặc UNCONFIRMED | Chỉ dùng snapshot mới nếu đủ bằng chứng. Biến mất sau lỗi đọc chưa chứng minh đã thoát |
| Provider | ACCESS_DENIED, TIMEOUT, EXECUTABLE_MISSING, OTHER | Không coi là danh sách rỗng. Giữ mã nguyên nhân, không retry như lỗi CommandLine |
| Nội dung | JSON sai, output thiếu, count sai, PID trùng, creation time thiếu | Từ chối kết luận từ dữ liệu một phần |
| Danh tính | Nhiều process chính, sai path, đổi PID/ticks, listener hoặc route | Không chọn candidate đầu tiên, không Stop hoặc cấp quyền nhầm |
| Hủy, đổi owner, storage lỗi | Kết quả cũ hoặc chưa commit | Bỏ kết quả cũ, chặn dispatch nếu claim không lưu được và đối soát khi chưa rõ |

## Kiểm thử lỗi và phục hồi

- PID reuse được kiểm tra với cùng PID khác thời điểm tạo, đổi thư mục, chuyển sang executable ngoài browser và đổi owner cùng cổng CDP. Lock cũ được kiểm tra cả khi probe lỗi hoặc kết quả tới sau khi operation thay đổi.
- Fault injection bao gồm provider từ chối quyền, timeout, JSON thiếu, hủy trong lúc chờ, ghi claim lỗi, mất ACK, chậm thoát, đổi generation, thay process và route trong lúc đọc. Registry roundtrip và canary ở sink đã có kết quả đỏ trước sửa. Các ca mới khác được xác nhận trên bản cuối, không giả định mọi ca đều đã chạy đỏ trên baseline.
- Restart trong mô hình dùng registry tuần tự hóa rồi tạo supervisor mới. Mất ACK Stop hoặc xóa cache không dẫn tới phát lại. Cache chỉ dùng receiver giả cho ca mất ACK. autoCreateProfileCleanup.ts vẫn từ chối thao tác thật kể cả khi profile đã dừng. Đây là giới hạn có chủ đích được giữ từ trước.
- Không thay đổi schema bắt buộc của slot cũ. Các trường mới lưu lịch sử và trạng thái dispatch phải qua kiểm tra khi có mặt. Không dùng thời gian lưu đơn lẻ để trao quyền.

### Chín profile chạy đồng thời

Bốn tổ hợp đảo thứ tự dòng và callback đều qua. Mỗi lượt có 10 quan sát bị giữ cùng lúc do slot 3 được gọi hai lần. Snapshot và receiver là giả lập. Bộ này dùng adapter kiểm tra thư mục giả, còn parser CIM và tích hợp kiểm tra process được kiểm thử riêng.

| Slot | Tình huống | Kết quả sau restart và đối soát |
|---|---|---|
| 1 | Process hợp lệ | Một Stop đúng identity, giải phóng sau khi vắng mặt |
| 2 | Đã thoát | Không Stop, giải phóng |
| 3 | Đang thoát, mất ACK và gọi trùng | Một Stop, giữ qua restart, chỉ giải phóng khi quan sát mới xác nhận đã thoát |
| 4 | Không đọc được lệnh | Giữ |
| 5 | PID dùng lại | Giữ, không tác động lên process thay thế |
| 6 | Thư mục thuộc slot khác | Giữ |
| 7 | Thay owner khi đang chờ | Giữ owner mới |
| 8 | Callback cũ sau đổi revision | Giữ |
| 9 | Inventory thiếu | Giữ |

Mỗi lượt ghi đúng hai tác dụng tại receiver cho 1 và 3 với claim đã lưu. Không mutation ngoài dự kiến, không mất chín receipt, không phát lại khi restart, không thấy canary hoặc switch thư mục trong chẩn đoán. Các slot 4–9 vẫn được giữ.

## Review độc lập và giới hạn

Reviewer phát hiện recoverInterruptedProfile có thể đọc cấu hình của profile trùng tên và thiếu chế độ chỉ đọc cho hàng đang chạy. Đã xác nhận ở autoCreateProduction.ts và advancedSettings.ts. verifyRotationReadback hiện kiểm tra đúng route, owner và process trước và sau đọc. Năm ca gồm sai ID, đổi route, đổi owner, thay process và thành công đều qua.

Wide trung gian đạt 1123 và lỗi 4. Giới hạn một profile trong chatgptLoginBatchService.ts làm hỏng batch 12 job. Đã tái hiện đơn lẻ, thay bằng ánh xạ từng profile, từ chối identity trùng, giữ các assertion cũ và kiểm tra thêm cả 12 ánh xạ. Reviewer đọc lại diff 27 file sau sửa, không còn phát hiện chặn offline. Main agent xác nhận lại bằng các lượt cuối dưới đây.

Kiểm thử không chứng minh Windows luôn trả mọi record khi provider âm thầm bỏ sót dữ liệu. Kiểm tra trước thao tác không tạo giao dịch nguyên tử giữa CIM, GoLogin và hệ điều hành. Chưa đo thời gian thực với nhiều browser, quyền Windows, hành vi DOM click thật hoặc mất điện thật. Khi không thể xác minh, giữ slot có thể làm giảm công suất. Không suy ra độ ổn định production từ các số liệu này.


## Kết quả hồi quy cuối

| Tập | PASS | FAIL | SKIP | CANCELLED |
|---|---:|---:|---:|---:|
| Phase 5 | 151 | 0 | 0 | 0 |
| Gate Phase 1–3 | 777 | 0 | 0 | 0 |
| Phase 4 | 217 | 0 | 0 | 0 |
| Extension VM và evidence | 43 | 0 | 0 | 0 |
| Operator wide offline | 1129 | 3 | 0 | 0 |
| Uzebekistan | 315 | 0 | 0 | 0 |

Phase 1 kiểm tra ownership, lease và receipt. Phase 2 kiểm tra dispatch, ACK và recovery. Phase 3 giữ PENDING chưa kết thúc và chống replay sau restart. Phase 4 kiểm tra lý do, tiến trình, capability và quyền riêng tư. Không thấy regression mới trong các tập trên. Tập VM gồm cả evidence nên không tính 43 ca như 43 phiên browser.

Wide trả 1. noiScopedCommandsTrial.test.ts, noiScopedOwnerBindIntegration.test.ts và noiWorkerCommandSignerTrial.test.ts đều thiếu `../../../noi-helper-integration-trial/extension/noi-native-owner-bind.js` khi nạp. Không thực thi assertion của ba suite này. Không tạo module giả thay thế. Các tập còn lại trả 0. Không đưa noiWindowsPeerTrial và tám file khởi chạy Chromium vào wide. Các file ngoài danh sách không nằm trong số SKIP của TAP.

### Lệnh tái lập

Trong thư mục Operator, đặt $files bằng danh sách đường dẫn tương đối của từng tập bên dưới. Dùng Node trực tiếp để tránh giới hạn chiều dài lệnh của tsx.cmd.

```powershell
node --import tsx --test --test-timeout=90000 --test-reporter=tap --test-concurrency=2 $files
npm run typecheck
node --check extensions/chatgpt-login-helper/content.js
node --check extensions/chatgpt-login-helper/noi-bootstrap.js
node --check extensions/chatgpt-login-helper/noi-bootstrap-worker.js
```

Typecheck và cả ba kiểm tra cú pháp trả 0. Trong Uzebekistan, dùng SAF_NATIVE_HOST_EXE trỏ đến work/testhost.exe của phiên và chạy `node --test --test-reporter=tap --test-concurrency=2 tests/*.test.js` với fixture. Không chạy browser canary.

## FILES_CHANGED · Mã nguồn

- `src/core/autoCreateProcessOwnership.ts`
- `src/core/autoCreateProduction.ts`
- `src/core/autoCreateRegistry.ts`
- `src/core/autoCreateSupervisor.ts`
- `src/core/autoCreateTypes.ts`
- `src/core/automationCoordinator.ts`
- `src/core/chatgptLoginBatchService.ts`
- `src/core/profileBrowserCdp.ts`
- `src/core/rotateProxyService.ts`
- `src/core/windowArrangerService.ts`
- `src/gologin/advancedSettings.ts`
- `src/gologin/profileRuntime.ts`
- `src/utils/autoCreateDiagnostics.ts`
- `src/utils/logger.ts`

### TESTS_ADDED · File kiểm thử thêm hoặc cập nhật

- `src/automationCoordinator.test.ts`
- `src/chatgptLaunchHoldBatch.test.ts`
- `src/chatgptLoginVerificationClose.test.ts`
- `src/core/autoCreateNineProcesses.test.ts`
- `src/core/autoCreateNoiRegistry.test.ts`
- `src/core/autoCreateProcessOwnership.test.ts`
- `src/core/autoCreateProductionProcess.test.ts`
- `src/core/autoCreateSupervisor.test.ts`
- `src/core/autoCreateSupervisorP5.test.ts`
- `src/core/profileBrowserCdp.test.ts`
- `src/core/rotateProxyService.process.test.ts`
- `src/utils/autoCreateDiagnostics.test.ts`
- `src/windowProfilePlacementLimits.test.ts`

Hai tài liệu dự án gồm AUTO_CREATE_PHASE_5_REPORT.md và AUTO_CREATE_FIX_PROGRESS.md. Không sửa mã extension hoặc Uzebekistan trong diff Operator.

## Danh sách regression theo tập

<details>
<summary>Phase 5 · 15 file</summary>

```text
src/core/autoCreateNineProcesses.test.ts
src/core/autoCreateProcessOwnership.test.ts
src/core/autoCreateProductionProcess.test.ts
src/core/autoCreateSupervisorP5.test.ts
src/core/autoCreateNoiRegistry.test.ts
src/core/autoCreateCapacitySafety.test.ts
src/core/autoCreateProfileCleanup.test.ts
src/core/profileBrowserCdp.test.ts
src/core/rotateProxyService.process.test.ts
src/automationCoordinator.test.ts
src/windowProfilePlacementLimits.test.ts
src/utils/autoCreateDiagnostics.test.ts
src/chatgptLoginVerificationClose.test.ts
src/gologinProxyRetry.test.ts
src/chatgptLaunchHoldBatch.test.ts
```

</details>

<details>
<summary>Gate Phase 1–3 · 54 file</summary>

```text
src/core/autoCreateCapabilities.test.ts
src/core/autoCreateCapacitySafety.test.ts
src/core/autoCreateControlStore.test.ts
src/core/autoCreateDetachedRegistry.test.ts
src/core/autoCreateEvidence.test.ts
src/core/autoCreateEvidenceStorage.test.ts
src/core/autoCreateFreshStart.test.ts
src/core/autoCreateLoginDrain.test.ts
src/core/autoCreateLoginReceiptStore.test.ts
src/core/autoCreateNineProcesses.test.ts
src/core/autoCreateNoiCancel.test.ts
src/core/autoCreateNoiClosedObservation.test.ts
src/core/autoCreateNoiDetachedStart.test.ts
src/core/autoCreateNoiPipeline.test.ts
src/core/autoCreateNoiProductionBridge.test.ts
src/core/autoCreateNoiRegistry.test.ts
src/core/autoCreatePaymentSuccess.test.ts
src/core/autoCreatePendingLifecycle.test.ts
src/core/autoCreateProcessOwnership.test.ts
src/core/autoCreateProductionConfirmation.test.ts
src/core/autoCreateProductionProcess.test.ts
src/core/autoCreateProfileCleanup.test.ts
src/core/autoCreateProfilePolicy.test.ts
src/core/autoCreateProxyPool.test.ts
src/core/autoCreateState.test.ts
src/core/autoCreateStopSafety.test.ts
src/core/autoCreateSupervisor.test.ts
src/core/autoCreateSupervisorP5.test.ts
src/core/autoCreateTiming.test.ts
src/core/autoCreateTransport.test.ts
src/core/noiBootstrapJoinIntegration.test.ts
src/core/noiBootstrapPort.test.ts
src/core/noiBootstrapScopeTrial.test.ts
src/core/noiBootstrapStatus.test.ts
src/core/noiBootstrapWorker.test.ts
src/core/noiBoundOwnerSchedulerTrial.test.ts
src/core/noiCdpProxyBridgeTrial.test.ts
src/core/noiExtensionProxyBridge.test.ts
src/core/noiLoginDocumentClaim.test.ts
src/core/noiNavigationJournalTrial.test.ts
src/core/noiPendingEvidence.test.ts
src/core/noiPendingIntegration.test.ts
src/core/noiProxyReadyWait.test.ts
src/core/noiReadinessDiagnostic.test.ts
src/noiRotationBinding.test.ts
src/noiRotationIntegration.test.ts
src/noiRotationReceipt.test.ts
src/noiVerifiedAttempt.test.ts
src/chatgptExtensionBridge.test.ts
src/chatgptConfigBootstrap.test.ts
src/chatgptAutoCreateOfferGate.test.ts
src/chatgptOfferRotationStorage.test.ts
src/helperPageCrashGuard.test.ts
src/core/chatgptLoginUiHandoff.test.ts
```

</details>

<details>
<summary>Phase 4 · 10 file</summary>

```text
src/core/autoCreateEvidence.test.ts
src/core/autoCreateEvidenceStorage.test.ts
src/core/autoCreateTiming.test.ts
src/core/autoCreateCapabilities.test.ts
src/core/autoCreateSupervisor.test.ts
src/core/noiPendingEvidence.test.ts
src/desktop/autoCreateIpcSession.test.ts
src/desktop/renderer/autoCreateControls.test.ts
src/utils/autoCreateDiagnostics.test.ts
src/chatgptNativeAuthLifecycle.test.ts
```

</details>

<details>
<summary>Extension VM và evidence · 3 file</summary>

```text
src/chatgptSignupTriggerCleanup.test.ts
src/chatgptLoginLaunchGate.test.ts
src/core/autoCreateEvidence.test.ts
```

</details>

<details>
<summary>Operator wide offline · 98 file</summary>

```text
src/core/autoCreateCapabilities.test.ts
src/core/autoCreateCapacitySafety.test.ts
src/core/autoCreateControlStore.test.ts
src/core/autoCreateDetachedRegistry.test.ts
src/core/autoCreateEvidence.test.ts
src/core/autoCreateEvidenceStorage.test.ts
src/core/autoCreateFreshStart.test.ts
src/core/autoCreateLoginDrain.test.ts
src/core/autoCreateLoginReceiptStore.test.ts
src/core/autoCreateNineProcesses.test.ts
src/core/autoCreateNoiCancel.test.ts
src/core/autoCreateNoiClosedObservation.test.ts
src/core/autoCreateNoiDetachedStart.test.ts
src/core/autoCreateNoiPipeline.test.ts
src/core/autoCreateNoiProductionBridge.test.ts
src/core/autoCreateNoiRegistry.test.ts
src/core/autoCreatePaymentSuccess.test.ts
src/core/autoCreatePendingLifecycle.test.ts
src/core/autoCreateProcessOwnership.test.ts
src/core/autoCreateProductionConfirmation.test.ts
src/core/autoCreateProductionProcess.test.ts
src/core/autoCreateProfileCleanup.test.ts
src/core/autoCreateProfilePolicy.test.ts
src/core/autoCreateProxyPool.test.ts
src/core/autoCreateState.test.ts
src/core/autoCreateStopSafety.test.ts
src/core/autoCreateSupervisor.test.ts
src/core/autoCreateSupervisorP5.test.ts
src/core/autoCreateTiming.test.ts
src/core/autoCreateTransport.test.ts
src/core/noiBootstrapJoinIntegration.test.ts
src/core/noiBootstrapPort.test.ts
src/core/noiBootstrapScopeTrial.test.ts
src/core/noiBootstrapStatus.test.ts
src/core/noiBootstrapWorker.test.ts
src/core/noiBoundOwnerSchedulerTrial.test.ts
src/core/noiCdpProxyBridgeTrial.test.ts
src/core/noiExtensionProxyBridge.test.ts
src/core/noiLoginDocumentClaim.test.ts
src/core/noiNavigationJournalTrial.test.ts
src/core/noiPendingEvidence.test.ts
src/core/noiPendingIntegration.test.ts
src/core/noiProxyReadyWait.test.ts
src/core/noiReadinessDiagnostic.test.ts
src/core/noiScopedCommandsTrial.test.ts
src/core/noiScopedOwnerBindIntegration.test.ts
src/core/noiWorkerCommandSignerTrial.test.ts
src/noiRotationBinding.test.ts
src/noiRotationIntegration.test.ts
src/noiRotationReceipt.test.ts
src/noiVerifiedAttempt.test.ts
src/chatgptAccountParser.test.ts
src/chatgptAutoCreateLifecycle.test.ts
src/chatgptAutoCreateOfferGate.test.ts
src/chatgptConfigBootstrap.test.ts
src/chatgptEmailFocusRetry.test.ts
src/chatgptExtensionBridge.test.ts
src/chatgptExtensionStateDetector.test.ts
src/chatgptExtensionSyncService.test.ts
src/chatgptFastStart.test.ts
src/chatgptInputDiagnostic.test.ts
src/chatgptInputLease.test.ts
src/chatgptInputLeaseWorker.test.ts
src/chatgptInvalidCredentialVisibility.test.ts
src/chatgptLaunchHoldBatch.test.ts
src/chatgptLoginArrangeOrder.test.ts
src/chatgptLoginCompletion.test.ts
src/chatgptLoginControlDiagnostic.test.ts
src/chatgptLoginLaunchGate.test.ts
src/chatgptLoginLease.test.ts
src/chatgptLoginPointerSubmit.test.ts
src/chatgptLoginPostPasswordFocus.test.ts
src/chatgptLoginRecovery.test.ts
src/chatgptLoginRoutingRegression.test.ts
src/chatgptLoginSessionDiagnostic.test.ts
src/chatgptLoginStallDiagnostics.test.ts
src/chatgptLoginStartupFocus.test.ts
src/chatgptLoginUntilStopped.test.ts
src/chatgptLoginUrlWatchdog.test.ts
src/chatgptLoginVerificationClose.test.ts
src/chatgptMfaRevealReadiness.test.ts
src/chatgptNativeAuthLifecycle.test.ts
src/chatgptOfferRotationStorage.test.ts
src/chatgptPasswordDiagnostics.test.ts
src/chatgptPaymentClassification.test.ts
src/chatgptPaymentSuccessReport.test.ts
src/chatgptPersistentNativeTransport.test.ts
src/chatgptRegistrationAccountStore.test.ts
src/chatgptRegistrationGpm.test.ts
src/chatgptRegistrationMfaOverlay.test.ts
src/chatgptRegistrationRecovery.test.ts
src/chatgptRegistrationSmallWindow.test.ts
src/chatgptSignupTriggerCleanup.test.ts
src/chatgptSmallWindow.test.ts
src/chatgptStateDetector.test.ts
src/chatgptTotpReadinessRetry.test.ts
src/chatgptTotpRejectedRetry.test.ts
src/chatgptTrustedInput.test.ts
```

</details>
