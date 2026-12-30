# Auto Create · Kiểm kê kiểm thử ngoại tuyến

Phụ lục của `AUTO_CREATE_PHASE_5_REPORT.md` có 180 lượt ghi tên, 108 đường dẫn duy nhất. Wide gồm 98 tệp. Mười tệp còn lại thuộc các nhóm hẹp. Bài chín hồ sơ mới nằm riêng để giữ nguyên mốc so sánh. Các tập giao nhau nên chỉ cộng các hàng đã loại trùng.

## Đối chiếu theo nhóm

| Nhóm | Tệp | PASS | FAIL | SKIP | CANCEL | TODO | Lượt assert | PASS đầu kỳ | Assert đầu kỳ |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| P5 · Phase 5 | 15 | 155 | 0 | 0 | 0 | 0 | 815 | 151 | 805 |
| G13 · Gate Phase 1–3 | 54 | 790 | 0 | 0 | 0 | 0 | 4018 | 777 | 3967 |
| P4 · Phase 4 | 10 | 224 | 0 | 0 | 0 | 0 | 1325 | 217 | 1278 |
| VM · Extension và evidence | 3 | 44 | 0 | 0 | 0 | 0 | 276 | 43 | 268 |
| W · Wide | 98 | 1142 | 3 | 0 | 0 | 0 | 6812 | 1129 | 6761 |
| Hợp P5 | 108 | 1223 | 3 | 0 | 0 | 0 | 7251 | 1205 | 7173 |
| Mới · FinalNine | 1 | 4 | 0 | 0 | 0 | 0 | 248 | — | — |
| Operator đã loại trùng | 109 | 1227 | 3 | 0 | 0 | 0 | 7499 | — | — |
| Uzebekistan | 35 | 318 | 0 | 0 | 0 | 0 | 4005 | 316 | 3986 |

Mốc đầu kỳ dùng bản sao trước lượt kiểm toán này. Uzebekistan đầu kỳ đã có 316 PASS, so với 315 trong báo cáo Phase 5. Cột FAIL bao gồm lỗi tệp do Node không nạp được phụ thuộc. Ba tệp trial đều dừng trước khi chạy ca kiểm thử. Không có kết quả nghiệp vụ từ ba tệp này.

## Cách đọc và tái lập

Đường dẫn tương đối tính từ `C:/Users/HuyHaySuy/Downloads/gologin-ui-automation` hoặc `C:/New_folder/Code/python/Uzebekistan`. Nền tảng Windows, Node v24.22.3, Operator dùng tsx 4.22.4. Mỗi tệp chạy trong tiến trình riêng trên bản sao nguồn và fixture, tối đa hai tệp song song. Nhãn phụ thuộc nêu yêu cầu trực tiếp nổi bật ngoài Node và tsx. VM mô phỏng môi trường tiện ích. Relay và testhost chạy cục bộ với fixture. Không kiểm chứng hệ thống thực.

Bộ đếm preload chặn import hoặc require `node:assert/strict` từ chính tệp test và chuyển tiếp lời gọi cho hàm gốc. Đếm cả `assert(...)` và phương thức, kể cả vòng lặp, trước khi gọi hàm. Không đếm kiểm tra bằng throw, logic bên trong thư viện hoặc kiểm tra ở module phụ. Số lượt gọi có thể thay đổi theo nhánh thực thi. PASS là số ca TAP, gồm cả tệp script được Node tính như một ca. Kết quả tổng hợp chỉ giữ số đếm và cờ lỗi nạp.

Chạy từ `C:\Users\HuyHaySuy\Documents\Codex\2026-12-20\b-n-ang-ti-p-qu\work\final-audit\inv` với các bản sao và công cụ kiểm toán của phiên. `measure.mjs` lấy danh sách từ năm khối phụ lục rồi thêm FinalNine. `measureuz.mjs` dùng `SAF_NATIVE_HOST_EXE` trỏ tới `C:\Users\HuyHaySuy\Documents\Codex\2026-12-20\b-n-ang-ti-p-qu\work\testhost.exe`.

```powershell
node measure.mjs
node measureuz.mjs
node report.mjs
```

Lệnh con Operator dùng `node --import tsx --import <preload.mjs URL> --test --test-timeout=90000 --test-reporter=tap <file>`. Uzebekistan bỏ `--import tsx`. Mỗi hàng ghi PASS/FAIL/SKIP/CANCEL/TODO, mã thoát và số lần gọi assertion. Ký hiệu — là chưa đo.

## Phụ thuộc trial

| Mã | Đường dẫn trên máy | Dự án | Bản sao chạy |
| --- | --- | --- | --- |
| T1 | `C:/Users/HuyHaySuy/Downloads/noi-helper-integration-trial/extension/noi-native-owner-bind.js` | Thiếu | Thiếu |
| T2 | `C:/Users/HuyHaySuy/Downloads/noi-helper-integration-trial/extension/noi-native-command.js` | Thiếu | Thiếu |
| T3 | `C:/Users/HuyHaySuy/Downloads/noi-helper-integration-trial/extension/noi-native-scope.js` | Thiếu | Thiếu |

Cả ba tệp đều require T1 trước. T2 và T3 là phụ thuộc tiếp theo theo mã nguồn. Đường dẫn tính từ `src/core` đi lên ba cấp. Không dùng module giả.

## Operator · 109 tệp đã gọi

| Tệp | Nhóm | Phụ thuộc | PASS/FAIL/SKIP/CANCEL/TODO | Exit | Assert | Δ PASS | Δ assert |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `src/automationCoordinator.test.ts` | P5 | thư mục tạm, đọc tệp | 19/0/0/0/0 | 0 | 57 | 0 | 0 |
| `src/chatgptAccountParser.test.ts` | W | đọc tệp | 12/0/0/0/0 | 0 | 15 | 0 | 0 |
| `src/chatgptAutoCreateLifecycle.test.ts` | W | Node | 4/0/0/0/0 | 0 | 26 | 0 | 0 |
| `src/chatgptAutoCreateOfferGate.test.ts` | G13, W | VM, đọc tệp | 14/0/0/0/0 | 0 | 55 | 0 | 0 |
| `src/chatgptConfigBootstrap.test.ts` | G13, W | VM, đọc tệp | 2/0/0/0/0 | 0 | 10 | 0 | 0 |
| `src/chatgptEmailFocusRetry.test.ts` | W | VM, đọc tệp | 4/0/0/0/0 | 0 | 42 | 0 | 0 |
| `src/chatgptExtensionBridge.test.ts` | G13, W | relay, thư mục tạm | 62/0/0/0/0 | 0 | 405 | 0 | 0 |
| `src/chatgptExtensionStateDetector.test.ts` | W | VM, đọc tệp | 16/0/0/0/0 | 0 | 36 | 0 | 0 |
| `src/chatgptExtensionSyncService.test.ts` | W | thư mục tạm, đọc tệp | 14/0/0/0/0 | 0 | 382 | 0 | 0 |
| `src/chatgptFastStart.test.ts` | W | VM, đọc tệp | 31/0/0/0/0 | 0 | 402 | 0 | 0 |
| `src/chatgptInputDiagnostic.test.ts` | W | VM, đọc tệp | 1/0/0/0/0 | 0 | 13 | 0 | 0 |
| `src/chatgptInputLease.test.ts` | W | Node | 7/0/0/0/0 | 0 | 58 | 0 | 0 |
| `src/chatgptInputLeaseWorker.test.ts` | W | VM, đọc tệp | 2/0/0/0/0 | 0 | 8 | 0 | 0 |
| `src/chatgptInvalidCredentialVisibility.test.ts` | W | VM, đọc tệp | 2/0/0/0/0 | 0 | 3 | 0 | 0 |
| `src/chatgptLaunchHoldBatch.test.ts` | P5, W | VM, đọc tệp | 1/0/0/0/0 | 0 | 36 | 0 | 0 |
| `src/chatgptLoginArrangeOrder.test.ts` | W | Node | 17/0/0/0/0 | 0 | 70 | 0 | 0 |
| `src/chatgptLoginCompletion.test.ts` | W | VM, đọc tệp | 14/0/0/0/0 | 0 | 64 | 0 | 0 |
| `src/chatgptLoginControlDiagnostic.test.ts` | W | VM, đọc tệp | 6/0/0/0/0 | 0 | 78 | 0 | 0 |
| `src/chatgptLoginLaunchGate.test.ts` | VM, W | VM, đọc tệp | 9/0/0/0/0 | 0 | 95 | 0 | 0 |
| `src/chatgptLoginLease.test.ts` | W | Node | 4/0/0/0/0 | 0 | 154 | 0 | 0 |
| `src/chatgptLoginPointerSubmit.test.ts` | W | VM, đọc tệp | 6/0/0/0/0 | 0 | 24 | 0 | 0 |
| `src/chatgptLoginPostPasswordFocus.test.ts` | W | VM, đọc tệp | 7/0/0/0/0 | 0 | 17 | 0 | 0 |
| `src/chatgptLoginRecovery.test.ts` | W | VM, thư mục tạm, đọc tệp | 7/0/0/0/0 | 0 | 123 | 0 | 0 |
| `src/chatgptLoginRoutingRegression.test.ts` | W | VM, đọc tệp | 9/0/0/0/0 | 0 | 43 | 0 | 0 |
| `src/chatgptLoginSessionDiagnostic.test.ts` | W | VM, đọc tệp | 7/0/0/0/0 | 0 | 71 | 0 | 0 |
| `src/chatgptLoginStallDiagnostics.test.ts` | W | VM, đọc tệp | 7/0/0/0/0 | 0 | 36 | 0 | 0 |
| `src/chatgptLoginStartupFocus.test.ts` | W | VM, đọc tệp | 5/0/0/0/0 | 0 | 11 | 0 | 0 |
| `src/chatgptLoginUntilStopped.test.ts` | W | VM, đọc tệp | 5/0/0/0/0 | 0 | 27 | 0 | 0 |
| `src/chatgptLoginUrlWatchdog.test.ts` | W | VM, đọc tệp | 9/0/0/0/0 | 0 | 64 | 0 | 0 |
| `src/chatgptLoginVerificationClose.test.ts` | P5, W | Node | 11/0/0/0/0 | 0 | 30 | 0 | 0 |
| `src/chatgptMfaRevealReadiness.test.ts` | W | VM, đọc tệp | 6/0/0/0/0 | 0 | 98 | 0 | 0 |
| `src/chatgptNativeAuthLifecycle.test.ts` | P4, W | relay, thư mục tạm, đọc tệp | 6/0/0/0/0 | 0 | 42 | 0 | 0 |
| `src/chatgptOfferRotationStorage.test.ts` | G13, W | VM, đọc tệp | 13/0/0/0/0 | 0 | 46 | 0 | 0 |
| `src/chatgptPasswordDiagnostics.test.ts` | W | VM, đọc tệp | 1/0/0/0/0 | 0 | 8 | 0 | 0 |
| `src/chatgptPaymentClassification.test.ts` | W | VM, đọc tệp | 8/0/0/0/0 | 0 | 40 | 0 | 0 |
| `src/chatgptPaymentSuccessReport.test.ts` | W | VM, đọc tệp | 2/0/0/0/0 | 0 | 10 | 0 | 0 |
| `src/chatgptPersistentNativeTransport.test.ts` | W | relay persistent, VM, thư mục tạm, đọc tệp | 6/0/0/0/0 | 0 | 26 | 0 | 0 |
| `src/chatgptRegistrationAccountStore.test.ts` | W | thư mục tạm, đọc tệp | 3/0/0/0/0 | 0 | 5 | 0 | 0 |
| `src/chatgptRegistrationGpm.test.ts` | W | Node | 6/0/0/0/0 | 0 | 33 | 0 | 0 |
| `src/chatgptRegistrationMfaOverlay.test.ts` | W | VM, đọc tệp | 11/0/0/0/0 | 0 | 49 | 0 | 0 |
| `src/chatgptRegistrationRecovery.test.ts` | W | VM, đọc tệp | 19/0/0/0/0 | 0 | 194 | 0 | 0 |
| `src/chatgptRegistrationSmallWindow.test.ts` | W | VM, đọc tệp | 17/0/0/0/0 | 0 | 70 | 0 | 0 |
| `src/chatgptSignupTriggerCleanup.test.ts` | VM, W | VM, đọc tệp | 6/0/0/0/0 | 0 | 31 | 0 | 0 |
| `src/chatgptSmallWindow.test.ts` | W | VM, đọc tệp | 4/0/0/0/0 | 0 | 44 | 0 | 0 |
| `src/chatgptStateDetector.test.ts` | W | Node | 11/0/0/0/0 | 0 | 13 | 0 | 0 |
| `src/chatgptTotpReadinessRetry.test.ts` | W | VM, đọc tệp | 1/0/0/0/0 | 0 | 13 | 0 | 0 |
| `src/chatgptTotpRejectedRetry.test.ts` | W | VM, đọc tệp | 4/0/0/0/0 | 0 | 26 | 0 | 0 |
| `src/chatgptTrustedInput.test.ts` | W | VM, đọc tệp | 36/0/0/0/0 | 0 | 242 | 0 | 0 |
| `src/core/autoCreateCapabilities.test.ts` | G13, P4, W | Node | 11/0/0/0/0 | 0 | 49 | 0 | 0 |
| `src/core/autoCreateCapacitySafety.test.ts` | P5, G13, W | Node | 6/0/0/0/0 | 0 | 22 | 0 | 0 |
| `src/core/autoCreateControlStore.test.ts` | G13, W | thư mục tạm, đọc tệp | 15/0/0/0/0 | 0 | 42 | 0 | 0 |
| `src/core/autoCreateDetachedRegistry.test.ts` | G13, W | thư mục tạm, đọc tệp | 12/0/0/0/0 | 0 | 16 | 0 | 0 |
| `src/core/autoCreateEvidence.test.ts` | G13, P4, VM, W | Node | 29/0/0/0/0 | 0 | 150 | 1 | 8 |
| `src/core/autoCreateEvidenceStorage.test.ts` | G13, P4, W | thư mục tạm, đọc tệp | 2/0/0/0/0 | 0 | 7 | 0 | 0 |
| `src/core/autoCreateFreshStart.test.ts` | G13, W | đọc tệp | 95/0/0/0/0 | 0 | 330 | 5 | 15 |
| `src/core/autoCreateLoginDrain.test.ts` | G13, W | Node | 2/0/0/0/0 | 0 | 5 | 0 | 0 |
| `src/core/autoCreateLoginReceiptStore.test.ts` | G13, W | thư mục tạm, đọc tệp | 2/0/0/0/0 | 0 | 9 | 0 | 0 |
| `src/core/autoCreateNineProcesses.test.ts` | P5, G13, W | Node | 4/0/0/0/0 | 0 | 212 | 0 | 0 |
| `src/core/autoCreateNoiCancel.test.ts` | G13, W | Node | 16/0/0/0/0 | 0 | 46 | 0 | 0 |
| `src/core/autoCreateNoiClosedObservation.test.ts` | G13, W | Node | 9/0/0/0/0 | 0 | 31 | 0 | 0 |
| `src/core/autoCreateNoiDetachedStart.test.ts` | G13, W | Node | 12/0/0/0/0 | 0 | 36 | 0 | 0 |
| `src/core/autoCreateNoiPipeline.test.ts` | G13, W | Node | 14/0/0/0/0 | 0 | 69 | 0 | 0 |
| `src/core/autoCreateNoiProductionBridge.test.ts` | G13, W | Node | 4/0/0/0/0 | 0 | 3 | 0 | 0 |
| `src/core/autoCreateNoiRegistry.test.ts` | P5, G13, W | thư mục tạm, đọc tệp | 14/0/0/0/0 | 0 | 43 | 0 | 0 |
| `src/core/autoCreatePaymentSuccess.test.ts` | G13, W | thư mục tạm, đọc tệp | 6/0/0/0/0 | 0 | 15 | 0 | 0 |
| `src/core/autoCreatePendingLifecycle.test.ts` | G13, W | Node | 28/0/0/0/0 | 0 | 324 | 0 | 0 |
| `src/core/autoCreateProcessOwnership.test.ts` | P5, G13, W | Node | 37/0/0/0/0 | 0 | 88 | 1 | 3 |
| `src/core/autoCreateProductionConfirmation.test.ts` | G13, W | Node | 18/0/0/0/0 | 0 | 181 | 0 | 0 |
| `src/core/autoCreateProductionProcess.test.ts` | P5, G13, W | Node | 16/0/0/0/0 | 0 | 55 | 2 | 6 |
| `src/core/autoCreateProfileCleanup.test.ts` | P5, G13, W | Node | 1/0/0/0/0 | 0 | 1 | 0 | 0 |
| `src/core/autoCreateProfilePolicy.test.ts` | G13, W | Node | 3/0/0/0/0 | 0 | 20 | 0 | 0 |
| `src/core/autoCreateProxyPool.test.ts` | G13, W | Node | 10/0/0/0/0 | 0 | 27 | 0 | 0 |
| `src/core/autoCreateState.test.ts` | G13, W | thư mục tạm | 4/0/0/0/0 | 0 | 15 | 0 | 0 |
| `src/core/autoCreateStopSafety.test.ts` | G13, W | Node | 50/0/0/0/0 | 0 | 244 | 2 | 6 |
| `src/core/autoCreateSupervisor.test.ts` | G13, P4, W | Node | 139/0/0/0/0 | 0 | 759 | 0 | 0 |
| `src/core/autoCreateSupervisorP5.test.ts` | P5, G13, W | Node | 8/0/0/0/0 | 0 | 40 | 0 | 0 |
| `src/core/autoCreateTiming.test.ts` | G13, P4, W | thư mục tạm, đọc tệp | 8/0/0/0/0 | 0 | 49 | 0 | 0 |
| `src/core/autoCreateTransport.test.ts` | G13, W | Node | 9/0/0/0/0 | 0 | 27 | 0 | 0 |
| `src/core/chatgptLoginUiHandoff.test.ts` | G13 | thư mục tạm | 5/0/0/0/0 | 0 | 12 | 0 | 0 |
| `src/core/noiBootstrapJoinIntegration.test.ts` | G13, W | Node | 6/0/0/0/0 | 0 | 26 | 0 | 0 |
| `src/core/noiBootstrapPort.test.ts` | G13, W | tiến trình con | 2/0/0/0/0 | 0 | 2 | 0 | 0 |
| `src/core/noiBootstrapScopeTrial.test.ts` | G13, W | Node | 4/0/0/0/0 | 0 | 10 | 0 | 0 |
| `src/core/noiBootstrapStatus.test.ts` | G13, W | VM, đọc tệp | 5/0/0/0/0 | 0 | 46 | 0 | 0 |
| `src/core/noiBootstrapWorker.test.ts` | G13, W | VM, đọc tệp | 10/0/0/0/0 | 0 | 58 | 0 | 0 |
| `src/core/noiBoundOwnerSchedulerTrial.test.ts` | G13, W | Node | 6/0/0/0/0 | 0 | 29 | 0 | 0 |
| `src/core/noiCdpProxyBridgeTrial.test.ts` | G13, W | Node | 3/0/0/0/0 | 0 | 10 | 0 | 0 |
| `src/core/noiExtensionProxyBridge.test.ts` | G13, W | Node | 6/0/0/0/0 | 0 | 21 | 0 | 0 |
| `src/core/noiLoginDocumentClaim.test.ts` | G13, W | Node | 1/0/0/0/0 | 0 | 17 | 0 | 0 |
| `src/core/noiNavigationJournalTrial.test.ts` | G13, W | thư mục tạm, đọc tệp | 2/0/0/0/0 | 0 | 6 | 0 | 0 |
| `src/core/noiPendingEvidence.test.ts` | G13, P4, W | Node | 12/0/0/0/0 | 0 | 95 | 2 | 13 |
| `src/core/noiPendingIntegration.test.ts` | G13, W | VM, đọc tệp | 3/0/0/0/0 | 0 | 42 | 0 | 0 |
| `src/core/noiProxyReadyWait.test.ts` | G13, W | VM, đọc tệp | 3/0/0/0/0 | 0 | 20 | 0 | 0 |
| `src/core/noiReadinessDiagnostic.test.ts` | G13, W | VM, đọc tệp | 1/0/0/0/0 | 0 | 8 | 0 | 0 |
| `src/core/noiScopedCommandsTrial.test.ts` | W | T1, T2 | 0/1/0/0/0 | 1 | 0 | 0 | 0 |
| `src/core/noiScopedOwnerBindIntegration.test.ts` | W | T1, T3 | 0/1/0/0/0 | 1 | 0 | 0 | 0 |
| `src/core/noiWorkerCommandSignerTrial.test.ts` | W | T1, T2, T3 | 0/1/0/0/0 | 1 | 0 | 0 | 0 |
| `src/core/profileBrowserCdp.test.ts` | P5 | Node | 11/0/0/0/0 | 0 | 26 | 1 | 1 |
| `src/core/rotateProxyService.process.test.ts` | P5 | đọc tệp | 13/0/0/0/0 | 0 | 34 | 0 | 0 |
| `src/desktop/autoCreateIpcSession.test.ts` | P4 | VM, đọc tệp | 9/0/0/0/0 | 0 | 40 | 4 | 26 |
| `src/desktop/renderer/autoCreateControls.test.ts` | P4 | Node | 3/0/0/0/0 | 0 | 33 | 0 | 0 |
| `src/gologinProxyRetry.test.ts` | P5 | đọc tệp | 1/0/0/0/0 | 0 | 3 | 0 | 0 |
| `src/helperPageCrashGuard.test.ts` | G13 | VM, đọc tệp | 7/0/0/0/0 | 0 | 66 | 0 | 0 |
| `src/noiRotationBinding.test.ts` | G13, W | VM, đọc tệp | 13/0/0/0/0 | 0 | 25 | 0 | 0 |
| `src/noiRotationIntegration.test.ts` | G13, W | VM, đọc tệp | 2/0/0/0/0 | 0 | 11 | 0 | 0 |
| `src/noiRotationReceipt.test.ts` | G13, W | VM, đọc tệp | 22/0/0/0/0 | 0 | 77 | 0 | 0 |
| `src/noiVerifiedAttempt.test.ts` | G13, W | VM, đọc tệp | 2/0/0/0/0 | 0 | 6 | 0 | 0 |
| `src/utils/autoCreateDiagnostics.test.ts` | P5, P4 | thư mục tạm, đọc tệp | 5/0/0/0/0 | 0 | 101 | 0 | 0 |
| `src/windowProfilePlacementLimits.test.ts` | P5 | tiến trình con | 8/0/0/0/0 | 0 | 67 | 0 | 0 |
| `src/core/autoCreateFinalNine.test.ts` | Mới | Node | 4/0/0/0/0 | 0 | 248 | — | — |

## Uzebekistan · 35 tệp đã gọi

| Tệp | Nhóm | Phụ thuộc | PASS/FAIL/SKIP/CANCEL/TODO | Exit | Assert | Δ PASS | Δ assert |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `tests/address_state_resilience.test.js` | Uz | VM, đọc tệp, địa lý TH | 1/0/0/0/0 | 0 | 599 | 0 | 0 |
| `tests/apps_script_helpers.test.js` | Uz | VM, đọc tệp, Code.gs | 1/0/0/0/0 | 0 | 160 | 0 | 0 |
| `tests/attempt_audit_flow.test.js` | Uz | Node | 9/0/0/0/0 | 0 | 53 | 0 | 0 |
| `tests/attempt_audit_lifecycle.test.js` | Uz | testhost, thư mục tạm, đọc tệp | 10/0/0/0/0 | 0 | 179 | 0 | 0 |
| `tests/attempt_events_concurrency.test.js` | Uz | testhost, thư mục tạm, đọc tệp | 1/0/0/0/0 | 0 | 95 | 0 | 0 |
| `tests/auto_create_binding_pipeline.test.js` | Uz | testhost, VM, thư mục tạm, đọc tệp | 1/0/0/0/0 | 0 | 13 | 0 | 0 |
| `tests/auto_create_success_native.test.js` | Uz | testhost, thư mục tạm, đọc tệp | 5/0/0/0/0 | 0 | 92 | 0 | 0 |
| `tests/background_f9.test.js` | Uz | VM, đọc tệp, địa lý TH | 1/0/0/0/0 | 0 | 263 | 0 | 0 |
| `tests/billing_state_refresh.test.js` | Uz | VM, đọc tệp | 1/0/0/0/0 | 0 | 19 | 0 | 0 |
| `tests/browser_save_prompt.test.js` | Uz | VM, đọc tệp | 8/0/0/0/0 | 0 | 40 | 0 | 0 |
| `tests/checkout_grade_updated.test.js` | Uz | Node | 4/0/0/0/0 | 0 | 86 | 0 | 0 |
| `tests/checkout_tab_concurrency.test.js` | Uz | VM, đọc tệp | 11/0/0/0/0 | 0 | 35 | 0 | 0 |
| `tests/content_submit.test.js` | Uz | VM, đọc tệp | 1/0/0/0/0 | 0 | 590 | 0 | 0 |
| `tests/graded_checkout.test.js` | Uz | VM, đọc tệp | 40/0/0/0/0 | 0 | 239 | 2 | 19 |
| `tests/graded_hotkey_listener.test.js` | Uz | VM, đọc tệp | 6/0/0/0/0 | 0 | 18 | 0 | 0 |
| `tests/graded_popup.test.js` | Uz | VM, đọc tệp | 2/0/0/0/0 | 0 | 13 | 0 | 0 |
| `tests/graded_summary_readiness.test.js` | Uz | VM, đọc tệp | 6/0/0/0/0 | 0 | 92 | 0 | 0 |
| `tests/iframe_payment_dynamic.test.js` | Uz | VM, đọc tệp | 1/0/0/0/0 | 0 | 8 | 0 | 0 |
| `tests/legacy_route_assignment_process.test.js` | Uz | testhost, thư mục tạm, đọc tệp | 1/0/0/0/0 | 0 | 8 | 0 | 0 |
| `tests/multi_tab_f8.test.js` | Uz | VM, đọc tệp | 57/0/0/0/0 | 0 | 269 | 0 | 0 |
| `tests/multi_tab_f8_content.test.js` | Uz | Node | 9/0/0/0/0 | 0 | 48 | 0 | 0 |
| `tests/multi_tab_f8_start_integration.test.js` | Uz | VM, đọc tệp | 3/0/0/0/0 | 0 | 17 | 0 | 0 |
| `tests/no_python_fallback.test.js` | Uz | testhost, thư mục tạm, đọc tệp | 12/0/0/0/0 | 0 | 98 | 0 | 0 |
| `tests/oaics_retry.test.js` | Uz | Node | 18/0/0/0/0 | 0 | 91 | 0 | 0 |
| `tests/offer_unavailable.test.js` | Uz | Node | 13/0/0/0/0 | 0 | 83 | 0 | 0 |
| `tests/page_bridge_correlation.test.js` | Uz | VM, đọc tệp | 1/0/0/0/0 | 0 | 23 | 0 | 0 |
| `tests/plus_checkout_background_dom_click.test.js` | Uz | VM, đọc tệp | 29/0/0/0/0 | 0 | 142 | 0 | 0 |
| `tests/plus_checkout_ui.test.js` | Uz | VM, đọc tệp | 34/0/0/0/0 | 0 | 177 | 0 | 0 |
| `tests/plus_checkout_workflow.test.js` | Uz | VM, đọc tệp | 21/0/0/0/0 | 0 | 93 | 0 | 0 |
| `tests/popup_hotkeys.test.js` | Uz | VM, đọc tệp | 1/0/0/0/0 | 0 | 7 | 0 | 0 |
| `tests/popup_stop.test.js` | Uz | VM, đọc tệp | 1/0/0/0/0 | 0 | 18 | 0 | 0 |
| `tests/repeated_submit_result.test.js` | Uz | Node | 6/0/0/0/0 | 0 | 10 | 0 | 0 |
| `tests/timing_config.test.js` | Uz | Node | 1/0/0/0/0 | 0 | 71 | 0 | 0 |
| `tests/trusted_billing_address_sidecar.test.js` | Uz | VM, đọc tệp | 1/0/0/0/0 | 0 | 45 | 0 | 0 |
| `tests/trusted_billing_input.test.js` | Uz | VM, đọc tệp | 1/0/0/0/0 | 0 | 211 | 0 | 0 |

## Ngoài phạm vi chạy

Đã rà các tệp *.test.*, *.spec.*, test_*.py, *_test.py và canary trong src, extensions, scripts, python/tests, verification của Operator cùng thư mục tests và tên tệp cấp gốc liên quan của Uzebekistan. Loại thư mục phụ thuộc, bản dựng, bản sao và thư mục làm việc. Mỗi dòng dưới đây đều chưa chạy trong lượt đo, không cộng vào SKIP, số assertion chưa biết.

### Operator · 161 tệp

| Đường dẫn | Phụ thuộc | Lý do loại |
| --- | --- | --- |
| `extensions/gologin-student-workspace-v1.0.0/tests/browser-attachment.test.mjs` | thư mục tạm, browser | Khởi chạy hoặc cần trình duyệt |
| `extensions/gologin-student-workspace-v1.0.0/tests/browser.test.mjs` | thư mục tạm, browser | Khởi chạy hoặc cần trình duyệt |
| `extensions/gologin-student-workspace-v1.0.0/tests/extension.test.mjs` | đọc tệp | Bộ riêng của tiện ích khác |
| `extensions/gologin-student-workspace-v1.0.0/tests/pdf-pair.test.mjs` | Node | Bộ riêng của tiện ích khác |
| `extensions/gologin-student-workspace-v1.0.0/tests/test_queue.py` | Python | Ngoài bộ Node đã chọn |
| `python/tests/test_browser_worker.py` | Python | Ngoài bộ Node đã chọn |
| `python/tests/test_cli_email_wait.py` | Python | Ngoài bộ Node đã chọn |
| `python/tests/test_email_provider.py` | Python | Ngoài bộ Node đã chọn |
| `python/tests/test_manager.py` | Python | Ngoài bộ Node đã chọn |
| `python/tests/test_result_store.py` | Python | Ngoài bộ Node đã chọn |
| `python/tests/test_state_detector.py` | Python | Ngoài bộ Node đã chọn |
| `python/tests/test_state_machine.py` | Python | Ngoài bộ Node đã chọn |
| `scripts/canary-gpm-batch12.ts` | tsx | Canary hoặc công cụ tương tác ngoài fixture |
| `scripts/canary-gpm-crash-capture.ts` | tsx | Canary hoặc công cụ tương tác ngoài fixture |
| `scripts/canary-gpm-login-helper.ts` | thư mục tạm, browser, tsx | Canary hoặc công cụ tương tác ngoài fixture |
| `scripts/canary-gpm-login-reopen.ts` | tsx | Canary hoặc công cụ tương tác ngoài fixture |
| `scripts/canary-gpm-os-ui.ts` | browser, tsx | Canary hoặc công cụ tương tác ngoài fixture |
| `scripts/canary-login-e2e.ts` | đọc tệp, tsx | Canary hoặc công cụ tương tác ngoài fixture |
| `scripts/canary-native-login-pipeline.ts` | thư mục tạm, browser, tsx | Canary hoặc công cụ tương tác ngoài fixture |
| `scripts/canary-registration-e2e.ts` | tsx | Canary hoặc công cụ tương tác ngoài fixture |
| `scripts/canary-registration-ui-load.ts` | browser, tsx | Canary hoặc công cụ tương tác ngoài fixture |
| `scripts/canary-registration-ui.ts` | browser, tsx | Canary hoặc công cụ tương tác ngoài fixture |
| `scripts/gpm-mcp-canary.ts` | tsx | Canary hoặc công cụ tương tác ngoài fixture |
| `scripts/gpm-mcp-network-canary.ts` | tsx | Canary hoặc công cụ tương tác ngoài fixture |
| `src/accountAssignmentLedger.test.ts` | thư mục tạm, đọc tệp, tsx | Ngoài cả năm danh sách P5 |
| `src/atomicFile.test.ts` | thư mục tạm, đọc tệp, tsx | Ngoài cả năm danh sách P5 |
| `src/autoCreateUi.test.ts` | đọc tệp, tsx | Ngoài cả năm danh sách P5 |
| `src/autoCreateWorkflowEvent.test.ts` | tsx | Ngoài cả năm danh sách P5 |
| `src/autoWindowArrangeControl.test.ts` | tsx | Ngoài cả năm danh sách P5 |
| `src/autoWindowArrangeWatcher.test.ts` | tsx | Ngoài cả năm danh sách P5 |
| `src/backgroundPointer.test.ts` | thư mục tạm, đọc tệp, browser, tsx | Khởi chạy hoặc cần trình duyệt |
| `src/bulkActions.test.ts` | tsx | Ngoài cả năm danh sách P5 |
| `src/chatgptLoginCookieBootstrap.test.ts` | đọc tệp, browser, tsx | Khởi chạy hoặc cần trình duyệt |
| `src/chatgptLoginPasswordChoice.test.ts` | VM, đọc tệp, browser, tsx | Khởi chạy hoặc cần trình duyệt |
| `src/chatgptLoginSpeed.test.ts` | đọc tệp, browser, tsx | Khởi chạy hoặc cần trình duyệt |
| `src/chatgptLoginStartRecovery.test.ts` | browser, tsx | Khởi chạy hoặc cần trình duyệt |
| `src/chatgptLoginSubmitPreparation.test.ts` | VM, thư mục tạm, đọc tệp, browser, tsx | Khởi chạy hoặc cần trình duyệt |
| `src/chatgptPopupDiagnostic.test.ts` | đọc tệp, browser, tsx | Khởi chạy hoặc cần trình duyệt |
| `src/chatgptProfileMenuSelector.test.ts` | đọc tệp, browser, tsx | Khởi chạy hoặc cần trình duyệt |
| `src/chatgptResponsiveSidebar.test.ts` | đọc tệp, browser, tsx | Khởi chạy hoặc cần trình duyệt |
| `src/cliproxyFragmentation.test.ts` | thư mục tạm, đọc tệp, tsx | Ngoài cả năm danh sách P5 |
| `src/cliproxyService.test.ts` | thư mục tạm, tsx | Ngoài cả năm danh sách P5 |
| `src/cliproxyTopNImportRoundTrip.test.ts` | tsx | Ngoài cả năm danh sách P5 |
| `src/configService.test.ts` | thư mục tạm, tsx | Ngoài cả năm danh sách P5 |
| `src/core/chatgptLoginDomDiagnostic.test.ts` | đọc tệp, browser, tsx | Khởi chạy hoặc cần trình duyệt |
| `src/core/chatgptLoginManualAction.test.ts` | tsx | Ngoài cả năm danh sách P5 |
| `src/core/helperRelayRouting.test.ts` | VM, đọc tệp, tsx | Ngoài cả năm danh sách P5 |
| `src/core/trustSourceProxyService.test.ts` | tsx | Ngoài cả năm danh sách P5 |
| `src/createPastedProxyNoAuth.test.ts` | tsx | Ngoài cả năm danh sách P5 |
| `src/desktop/noiCompanionService.test.ts` | tsx | Ngoài cả năm danh sách P5 |
| `src/desktop/noiLatencyBridge.test.ts` | tsx | Ngoài cả năm danh sách P5 |
| `src/desktop/noiLatencyStore.test.ts` | thư mục tạm, đọc tệp, tsx | Ngoài cả năm danh sách P5 |
| `src/desktop/noiNativePeer.trial.test.ts` | tsx | Ngoài cả năm danh sách P5 |
| `src/desktop/noiPeerGatewaysTrial.test.ts` | tsx | Ngoài cả năm danh sách P5 |
| `src/desktop/noiPeerInstallerTrial.test.ts` | tsx | Ngoài cả năm danh sách P5 |
| `src/desktop/noiPeerLifecycleTrial.test.ts` | tsx | Ngoài cả năm danh sách P5 |
| `src/desktop/noiScopedEvidence.trial.test.ts` | tsx | Ngoài cả năm danh sách P5 |
| `src/desktop/noiWindowsPeerTrial.test.ts` | tiến trình con, tsx | Cần Windows peer thật |
| `src/desktop/noiWorkerProofCodec.test.mjs` | T1, T2, T3 | Ngoài cả năm danh sách P5 |
| `src/desktop/renderer/autoCreateStartError.test.ts` | VM, tsx | Ngoài cả năm danh sách P5 |
| `src/desktop/renderer/autoCreateStartInput.test.ts` | tsx | Ngoài cả năm danh sách P5 |
| `src/desktop/renderer/store/appStore.test.ts` | tsx | Ngoài cả năm danh sách P5 |
| `src/desktopUiResponsiveness.test.ts` | đọc tệp, tsx | Ngoài cả năm danh sách P5 |
| `src/electronSecurity.test.ts` | tsx | Ngoài cả năm danh sách P5 |
| `src/extensionWorkerUpgrade.test.ts` | thư mục tạm, đọc tệp, browser, tsx | Khởi chạy hoặc cần trình duyệt |
| `src/fingerprintMeasurementLifecycle.test.ts` | thư mục tạm, đọc tệp, tsx | Ngoài cả năm danh sách P5 |
| `src/fingerprintProbeGeneration.test.ts` | thư mục tạm, đọc tệp, tsx | Ngoài cả năm danh sách P5 |
| `src/fingerprintProbeUrl.test.ts` | tsx | Ngoài cả năm danh sách P5 |
| `src/fingerprintRuntimeErrors.test.ts` | tsx | Ngoài cả năm danh sách P5 |
| `src/fingerprintTransport.test.ts` | thư mục tạm, tsx | Ngoài cả năm danh sách P5 |
| `src/fingerprintVerification.test.ts` | thư mục tạm, đọc tệp, tsx | Ngoài cả năm danh sách P5 |
| `src/gmail94Service.test.ts` | thư mục tạm, tsx | Ngoài cả năm danh sách P5 |
| `src/goLoginLauncher.test.ts` | tiến trình con, tsx | Ngoài cả năm danh sách P5 |
| `src/gologinCreateFormReadiness.test.ts` | browser, tsx | Khởi chạy hoặc cần trình duyệt |
| `src/gologinCreateLabelLookup.test.ts` | browser, tsx | Khởi chạy hoặc cần trình duyệt |
| `src/gologinCreatePolicyControls.test.ts` | tsx | Ngoài cả năm danh sách P5 |
| `src/gologinCreatePolicyVerification.test.ts` | tsx | Ngoài cả năm danh sách P5 |
| `src/gologinCreationActionTrace.test.ts` | thư mục tạm, đọc tệp, browser, tsx | Khởi chạy hoặc cần trình duyệt |
| `src/gologinCreationPolicy.test.ts` | tsx | Ngoài cả năm danh sách P5 |
| `src/gologinCreationSubmission.test.ts` | thư mục tạm, browser, tsx | Khởi chạy hoặc cần trình duyệt |
| `src/gologinCreationUiDiagnostics.test.ts` | browser, tsx | Khởi chạy hoặc cần trình duyệt |
| `src/gologinLocationControls.test.ts` | browser, tsx | Khởi chạy hoặc cần trình duyệt |
| `src/gologinNavigator.test.ts` | browser, tsx | Khởi chạy hoặc cần trình duyệt |
| `src/gologinOverviewDrawer.test.ts` | browser, tsx | Khởi chạy hoặc cần trình duyệt |
| `src/gologinProxyDropdown.test.ts` | browser, tsx | Khởi chạy hoặc cần trình duyệt |
| `src/gologinProxyFinalization.test.ts` | tsx | Ngoài cả năm danh sách P5 |
| `src/gologinProxyReadback.test.ts` | tsx | Ngoài cả năm danh sách P5 |
| `src/gologinRunActionability.test.ts` | browser, tsx | Khởi chạy hoặc cần trình duyệt |
| `src/gologinRunningReadback.test.ts` | tsx | Ngoài cả năm danh sách P5 |
| `src/gologinSettingSpeed.test.ts` | browser, tsx | Khởi chạy hoặc cần trình duyệt |
| `src/gologinSettingsHandoff.test.ts` | tsx | Ngoài cả năm danh sách P5 |
| `src/gpmApiClient.test.ts` | thư mục tạm, đọc tệp, tsx | Ngoài cả năm danh sách P5 |
| `src/gpmDomCaptureContent.test.ts` | VM, đọc tệp, tsx | Ngoài cả năm danh sách P5 |
| `src/gpmDomDebuggerGuard.test.ts` | VM, đọc tệp, tsx | Ngoài cả năm danh sách P5 |
| `src/gpmExtensionPreflight.test.ts` | thư mục tạm, tsx | Ngoài cả năm danh sách P5 |
| `src/gpmQuickCreate.test.ts` | tsx | Ngoài cả năm danh sách P5 |
| `src/gpmRegistrationProfiles.test.ts` | tsx | Ngoài cả năm danh sách P5 |
| `src/jobRunner.test.ts` | thư mục tạm, đọc tệp, tsx | Ngoài cả năm danh sách P5 |
| `src/logger.test.ts` | thư mục tạm, đọc tệp, tsx | Ngoài cả năm danh sách P5 |
| `src/manualCliproxyLatency.test.ts` | tsx | Ngoài cả năm danh sách P5 |
| `src/mcpBrowser.test.ts` | thư mục tạm, browser, tsx | Khởi chạy hoặc cần trình duyệt |
| `src/mcpController.test.ts` | thư mục tạm, tsx | Ngoài cả năm danh sách P5 |
| `src/mcpDevtoolsController.test.ts` | thư mục tạm, đọc tệp, tsx | Ngoài cả năm danh sách P5 |
| `src/mcpDevtoolsLive.test.ts` | browser, tsx | Khởi chạy hoặc cần trình duyệt |
| `src/mcpDevtoolsSession.test.ts` | tsx | Ngoài cả năm danh sách P5 |
| `src/mcpNetwork.test.ts` | tsx | Ngoài cả năm danh sách P5 |
| `src/mcpProfileOwnership.test.ts` | tsx | Ngoài cả năm danh sách P5 |
| `src/mcpProtocol.test.ts` | thư mục tạm, tsx | Ngoài cả năm danh sách P5 |
| `src/mcpRuntime.test.ts` | thư mục tạm, đọc tệp, tsx | Ngoài cả năm danh sách P5 |
| `src/mcpTargetDom.test.ts` | thư mục tạm, browser, tsx | Khởi chạy hoặc cần trình duyệt |
| `src/noGoLoginScrolling.test.ts` | đọc tệp, tsx | Ngoài cả năm danh sách P5 |
| `src/novProxyService.test.ts` | đọc tệp, tsx | Ngoài cả năm danh sách P5 |
| `src/operationOutcome.test.ts` | tsx | Ngoài cả năm danh sách P5 |
| `src/operatorWindow.test.ts` | VM, đọc tệp, tsx | Ngoài cả năm danh sách P5 |
| `src/otpGmailService.test.ts` | thư mục tạm, tsx | Ngoài cả năm danh sách P5 |
| `src/planner.test.ts` | tsx | Ngoài cả năm danh sách P5 |
| `src/profileCreationPolling.test.ts` | thư mục tạm, đọc tệp, tsx | Ngoài cả năm danh sách P5 |
| `src/profileDebugSession.test.ts` | tsx | Ngoài cả năm danh sách P5 |
| `src/profileProxyCacheService.test.ts` | tsx | Ngoài cả năm danh sách P5 |
| `src/proxyExtractionService.test.ts` | tsx | Ngoài cả năm danh sách P5 |
| `src/proxyPortReservationService.test.ts` | thư mục tạm, đọc tệp, tsx | Ngoài cả năm danh sách P5 |
| `src/quickCreate.test.ts` | thư mục tạm, đọc tệp, tsx | Ngoài cả năm danh sách P5 |
| `src/quickCreateAssignmentBinding.test.ts` | thư mục tạm, tsx | Ngoài cả năm danh sách P5 |
| `src/retry.test.ts` | tsx | Ngoài cả năm danh sách P5 |
| `src/rotateProxyService.test.ts` | tsx | Ngoài cả năm danh sách P5 |
| `src/safety.test.ts` | thư mục tạm, tsx | Ngoài cả năm danh sách P5 |
| `src/settingsSecretStorage.test.ts` | tsx | Ngoài cả năm danh sách P5 |
| `src/studentFlowCounterIntegration.test.ts` | VM, thư mục tạm, đọc tệp, tsx | Ngoài cả năm danh sách P5 |
| `src/studentGmail.test.ts` | tsx | Ngoài cả năm danh sách P5 |
| `src/studentMessageDeliveryDiagnostics.test.ts` | VM, đọc tệp, tsx | Ngoài cả năm danh sách P5 |
| `src/studentOutlook.test.ts` | thư mục tạm, đọc tệp, tsx | Ngoài cả năm danh sách P5 |
| `src/studentPdfNativeAdapter.test.ts` | VM, đọc tệp, tsx | Ngoài cả năm danh sách P5 |
| `src/studentSchoolDomProbe.test.ts` | VM, đọc tệp, tsx | Ngoài cả năm danh sách P5 |
| `src/studentSchoolRebind.test.ts` | VM, đọc tệp, tsx | Ngoài cả năm danh sách P5 |
| `src/studentSchoolWords.test.ts` | VM, đọc tệp, tsx | Ngoài cả năm danh sách P5 |
| `src/studentVerificationBrowser.test.ts` | tsx | Ngoài cả năm danh sách P5 |
| `src/studentVerificationCoordination.test.ts` | VM, đọc tệp, tsx | Ngoài cả năm danh sách P5 |
| `src/studentVerificationData.test.ts` | tsx | Ngoài cả năm danh sách P5 |
| `src/studentVerificationExtension.test.ts` | VM, đọc tệp, tsx | Ngoài cả năm danh sách P5 |
| `src/studentVerificationExtensionBridge.test.ts` | VM, đọc tệp, tsx | Ngoài cả năm danh sách P5 |
| `src/studentVerificationRuntime.test.ts` | tsx | Ngoài cả năm danh sách P5 |
| `src/studentVerificationService.test.ts` | thư mục tạm, đọc tệp, browser, tsx | Khởi chạy hoặc cần trình duyệt |
| `src/windowArrangerGpm.test.ts` | tiến trình con, tsx | Ngoài cả năm danh sách P5 |
| `src/windowArrangerService.test.ts` | browser, tsx | Khởi chạy hoặc cần trình duyệt |
| `src/windowPlacementOutput.test.ts` | đọc tệp, tiến trình con, tsx | Ngoài cả năm danh sách P5 |
| `src/workerPool.test.ts` | tsx | Ngoài cả năm danh sách P5 |
| `verification/aud-cor-result-contract.test.ts` | tsx | Bộ verification riêng |
| `verification/aud-rel-001.test.ts` | tsx | Bộ verification riêng |
| `verification/aud-sec-001.browser.test.ts` | browser, tsx | Khởi chạy hoặc cần trình duyệt |
| `verification/aud-static-control-flow.test.ts` | đọc tệp, tsx | Bộ verification riêng |
| `verification/chatgpt-email-otp-submit.browser.test.ts` | đọc tệp, browser, tsx | Khởi chạy hoặc cần trình duyệt |
| `verification/chatgpt-mfa-classification.browser.test.ts` | đọc tệp, browser, tsx | Khởi chạy hoặc cần trình duyệt |
| `verification/chatgpt-mfa-isolated-world.browser.test.ts` | thư mục tạm, đọc tệp, browser, tsx | Khởi chạy hoặc cần trình duyệt |
| `verification/chatgpt-thai-onboarding.browser.test.ts` | đọc tệp, browser, tsx | Khởi chạy hoặc cần trình duyệt |
| `verification/chatgpt-thai-security.browser.test.ts` | đọc tệp, browser, tsx | Khởi chạy hoặc cần trình duyệt |
| `verification/chatgpt-trusted-input.browser.test.ts` | thư mục tạm, đọc tệp, browser, tsx | Khởi chạy hoặc cần trình duyệt |
| `verification/helper-worker-cache.browser.test.ts` | browser, tsx | Khởi chạy hoặc cần trình duyệt |
| `verification/student-claim-retry.browser.test.ts` | đọc tệp, browser, tsx | Khởi chạy hoặc cần trình duyệt |
| `verification/student-form-fill.browser.test.ts` | đọc tệp, browser, tsx | Khởi chạy hoặc cần trình duyệt |
| `verification/student-form-transport.test.ts` | VM, đọc tệp, tsx | Bộ verification riêng |
| `verification/student-form-trusted-input.browser.test.ts` | VM, đọc tệp, browser, tsx | Khởi chạy hoặc cần trình duyệt |

### Uzebekistan · 36 tệp

| Đường dẫn | Phụ thuộc | Lý do loại |
| --- | --- | --- |
| `gemcaptcha_test.py` | Python | Ngoài bộ Node đã chọn |
| `test_gen_pakistan.py` | Python | Ngoài bộ Node đã chọn |
| `tests/checkout_batch_browser_canary.js` | thư mục tạm, đọc tệp, tiến trình con, browser | Canary hoặc công cụ tương tác ngoài fixture |
| `tests/multi_tab_f8_browser_canary.js` | thư mục tạm, đọc tệp, tiến trình con, browser | Canary hoặc công cụ tương tác ngoài fixture |
| `tests/native_host_tests.cs` | C# / .NET | Ngoài tests/*.test.js |
| `tests/oaics_link_tests.cs` | C# / .NET | Ngoài tests/*.test.js |
| `tests/offer_unavailable_browser_canary.js` | thư mục tạm, đọc tệp, tiến trình con, browser | Canary hoặc công cụ tương tác ngoài fixture |
| `tests/test_country_queue_helper.py` | Python | Ngoài bộ Node đã chọn |
| `tests/test_gemcaptcha_test.py` | Python | Ngoài bộ Node đã chọn |
| `tests/test_gen_singapore.py` | Python | Ngoài bộ Node đã chọn |
| `tests/test_gen_thai.py` | Python | Ngoài bộ Node đã chọn |
| `tests/test_gen_thai_long_address.py` | Python | Ngoài bộ Node đã chọn |
| `tests/test_gen_thai_round3.py` | Python | Ngoài bộ Node đã chọn |
| `tests/test_gen_thai_two_long.py` | Python | Ngoài bộ Node đã chọn |
| `tests/test_gen_thai_v8.py` | Python | Ngoài bộ Node đã chọn |
| `tests/test_gen_uzbekistan.py` | Python | Ngoài bộ Node đã chọn |
| `tests/test_thai_address_profiles_v8.py` | Python | Ngoài bộ Node đã chọn |
| `tests/test_thai_compatibility_v83.py` | Python | Ngoài bộ Node đã chọn |
| `tests/test_thai_data_quality_v8.py` | Python | Ngoài bộ Node đã chọn |
| `tests/test_thai_language_review.py` | Python | Ngoài bộ Node đã chọn |
| `tests/test_thai_nationwide_restored.py` | Python | Ngoài bộ Node đã chọn |
| `tests/test_thai_native_v8.py` | Python | Ngoài bộ Node đã chọn |
| `tests/test_thai_revision_v9.py` | Python | Ngoài bộ Node đã chọn |
| `tests/test_thai_v10_names.py` | Python | Ngoài bộ Node đã chọn |
| `tests/test_thai_v11_names.py` | Python | Ngoài bộ Node đã chọn |
| `tests/test_thai_v12_postal.py` | Python | Ngoài bộ Node đã chọn |
| `tests/test_thai_v13_long_address.py` | Python | Ngoài bộ Node đã chọn |
| `tests/test_thai_v14_split_address.py` | Python | Ngoài bộ Node đã chọn |
| `tests/test_thai_v15_two_word_names.py` | Python | Ngoài bộ Node đã chọn |
| `tests/test_thai_v16_postal_pattern.py` | Python | Ngoài bộ Node đã chọn |
| `tests/test_uzbekistan_math.py` | Python | Ngoài bộ Node đã chọn |
| `tests/trusted_billing_browser_canary.js` | thư mục tạm, đọc tệp, tiến trình con, browser | Canary hoặc công cụ tương tác ngoài fixture |
| `tmp_gpm_checkout_fill_test.js` | Node | Canary hoặc công cụ tương tác ngoài fixture |
| `tmp_gpm_profile_smoke.js` | Node | Canary hoặc công cụ tương tác ngoài fixture |
| `tmp_gpm_three_profile_smoke.js` | Node | Canary hoặc công cụ tương tác ngoài fixture |
| `tmp_patch_background_test.py` | Python | Ngoài bộ Node đã chọn |

<!-- END INVENTORY -->

## Kiểm toán lịch sử và chất lượng test

Đếm theo đường dẫn dưới src với đuôi .test.ts để so cùng phạm vi, không trộn bộ JS bên ngoài. Theo thứ tự work/base, p3/base, p4/base, p5/base, final-audit/base và cây cuối có 201 → 213 → 217 → 225 → 229 → 230 tệp. Không có mốc tách riêng đủ để quy toàn bộ chênh 201 → 213 cho từng phase 1 và 2. 230 tệp không có nghĩa là 230 tệp an toàn để chạy. Các script tích hợp và tệp ngoài glob được liệt kê riêng phía trên.

Đối chiếu các dòng assert bị thay qua snapshot cho thấy những điểm cần đọc lại dưới đây.

* helperPageCrashGuard đổi kỳ vọng version manifest theo bản đóng gói. Kiểm tra version không chứng minh hành vi runtime.
* autoCreateNoiPipeline chuyển hai kỳ vọng RECONCILE_REQUIRED sang PROXY_PENDING. Đã có kiểm tra tiếp tục tới LOGIN_DISPATCHED và đúng một lần đổi. noiPendingIntegration chuyển assertion pulse sang helper và đo APP_NOT_READY, PENDING, APPLIED cùng request.
* autoCreateProcessOwnership bỏ kỳ vọng xác minh thành công sau bốn scan trong tình huống cũ. Test mới yêu cầu từ chối sớm hơn và kiểm tra số scan, lỗi inventory và đối chứng hợp lệ. chatgptLoginVerificationClose đổi chuỗi gọi khi thêm kiểm tra lại trước Stop. Không dùng số scan làm bằng chứng duy nhất về receiver.
* Trong Final Audit, hai so sánh ID thô trên snapshot ở FreshStart và StopSafety đổi sang digest chính xác. Vẫn so sánh ID gốc trong storage. Không bỏ ca cũ để làm xanh kết quả. So sánh dòng assert là kiểm tra cấu trúc, không chứng minh mọi nhánh có độ mạnh tương đương.

Trong 108 tệp có 28 tệp chứa setTimeout, 13 chứa Date.now, 36 chứa assert.rejects. Đây là chỉ báo cần xem lại, bao gồm cả timer giả. Không thấy test.skip hoặc test.only theo chuỗi trực tiếp. TAP cuối không ghi skip, cancelled, todo. Không có tệp chạy thành công với 0 lượt assert theo bộ đo. Không suy ra toàn bộ promise nền đã kết thúc từ việc tiến trình thoát. FinalNine dùng gate và Promise.all, kiểm tra cả negative receiver và dữ liệu đọc lại. IPC chạy thân handler thực được trích và transpile trong VM, không đo preload hoặc IPC Electron thật. Test timing có đồng hồ giả và biên -1/0/+1, không chứng minh độ trễ Windows.

Ba tệp trial nằm dưới src/core. noiScopedCommandsTrial.test.ts dòng 9/10 cần T1/T2, noiScopedOwnerBindIntegration.test.ts dòng 9/10 cần T1/T3, noiWorkerCommandSignerTrial.test.ts dòng 7/8/9 cần T1/T2/T3. Thiếu verifier ở đường dẫn yêu cầu và không có bản thay thế tương ứng được xác minh trong snapshot. Cả ba dừng trước assertion đầu tiên. Chưa kiểm chứng tính tương thích bind owner, scope và lệnh đã ký với verifier bên ngoài. Khi có bộ gốc cần giữ đúng bố cục thư mục anh em trong môi trường chạy cô lập.
