# Kiểm toán độc lập Auto Create · GoLogin Operator

**OFFLINE_AUDIT_PASSED_WITH_LIMITATIONS** · 20/12/2026

## Tóm tắt điều hành

Không còn lỗi chặn đã xác nhận trong các đường chạy đã kiểm chứng sau sửa. Ba test trial không nạp được verifier. Chưa đủ bằng chứng kết luận an toàn với Windows, Electron, extension và GoLogin thật. Không triển khai. Không quy nguyên nhân sự cố trên máy từ kết quả giả lập.

Kết quả đáng chú ý nhất là fixture chín hồ sơ cũ đạt dù một đường đọc tham số process có thể cấp quyền sai. Ca bổ sung đi qua bộ kiểm tra production với inventory tổng hợp. Sau sửa, receiver chỉ nhận Stop cho 1 và 3 trong mỗi lịch, giữ chín receipt, không phát lại và giữ 4–9 sau khởi động lại. Hai lỗi tìm thêm khi review là Start đã xếp hàng vẫn có thể tắt arrange sau Stop và operationId dạng token có thể lọt ra status.

### Phạm vi và mốc so sánh

Gốc Operator ở C:/Users/HuyHaySuy/Downloads/gologin-ui-automation. Gốc extension ở C:/New_folder/Code/python/Uzebekistan. Đọc hướng dẫn, Review_Auto_Create_Noi_20261220.md trong Downloads, tiến độ, Bao-cao-Auto-Create.md, báo cáo 3–5, package và cấu hình test. Dùng mã nguồn và các ca tái hiện để xét lại kết luận cũ. Không có Git làm mốc. Thư mục bằng chứng trong phiên là work/final-audit, có base, uz và baseline.json. Kiểm tra lại SHA-256 của 678 mục trong bản sao, không có sai lệch. Các số dòng dưới đây theo cây cuối. Không đưa dữ liệu chạy thật vào báo cáo.

## Kết quả từng phase và ma trận invariant

Mỗi hàng ghi giới hạn của kết luận VERIFIED_CORRECT sau sửa với ca đối chứng. Tên test Operator mặc định dưới src/core, đuôi .test.ts. Mã FA dẫn tới bảng lỗi bên dưới.

| Phase | Invariant cần giữ | Bằng chứng và kết luận ngoại tuyến |
| --- | --- | --- |
| 1 · F01 | Một owner cho mỗi reservation | autoCreateNoiRegistry 40–82 từ chối legacy xung đột, kể cả detached và active. autoCreateNoiPipeline kiểm tra hai Create tranh reservation chỉ một được nhận. |
| 1 · F06 | Stop không làm mất completion | autoCreateStopSafety 82–320 thử ghi lỗi, ACK mất sau commit, callback tới lúc ghi Stop và identity tới muộn. Retry dùng receipt cũ. FA04 và FA09 khép lỗ hổng IPC. |
| 1 · F10 | Attempt, generation và revision vẫn đúng sau await | autoCreatePendingLifecycle 189 và FinalNine 109–128 thay owner giữa hai lần đọc. Dữ liệu owner mới giữ nguyên. FA02 bổ sung document. |
| 2 · F02 | Ghi intent thành công trước hiệu ứng | autoCreateNoiPipeline 182 và autoCreateSupervisorP5 90 chặn bước sau ghi lỗi. FinalNine 101 kiểm tra checkpoint đọc lại tại receiver. |
| 2 · F05 | Cleanup và completion không tranh quyền giải phóng | autoCreateNoiClosedObservation 77–83 giữ pending, ưu tiên receipt terminal trong grace. SupervisorP5 64–125 không coi ACK là bằng chứng vắng. |
| 2 · F07 | Handoff cần bằng chứng đúng job | tests/graded_checkout.test.js 578, 623–657 có mất ACK, hủy và job mới. FA03 giữ ledger để chặn phát lại. Còn R04. |
| 3 · F03 | PENDING và UNKNOWN không cấp lệnh mới | noiPendingEvidence 172–222 và noiPendingIntegration giữ request, chỉ nhận kết quả trễ còn quyền. FA02. |
| 3 · F04 | Không bỏ slot chưa đối soát | autoCreateFreshStart 499–568 và autoCreatePendingLifecycle 137–254. FA05 giữ slot khi checkpoint mâu thuẫn. |
| 3 · F09 | Lịch sử không xác nhận quyền hiện tại | autoCreateControlStore 49–58, 146–189 chống trùng event, cách ly sai account và revision cũ. FinalNine so sánh toàn bộ receipt sau restart trong khi một số slot vẫn bị giữ. |
| 4 · F08 | Mâu thuẫn hoặc thiếu dữ liệu không trở thành thành công hay thất bại chắc chắn | autoCreateEvidence 6–103 và autoCreateEvidenceStorage 11–32 kiểm tra MFA, manual, thiếu callback, lý do lạ và roundtrip. FA06. |
| 4 · F11-A | Pause, Resume, Stop cùng đích, giữ arrange gốc | src/desktop/autoCreateIpcSession.test.ts, autoCreateControls và FA04/09. Kiểm tra handler và mapping UI, chưa chạy renderer thật. |
| 4 · F11-B | Hết hạn chặn nhận việc mới, không suy ra hiệu ứng đã xong | autoCreateTiming 34–65 thử -1/0/+1, event loop trễ và hủy chồng nhau. PendingLifecycle chặn APPLIED sau khi clock nhảy. |
| 4 · F11-C | Chẩn đoán giữ đúng stage và tương quan | autoCreateDiagnostics, autoCreateTiming 105 và src/logger.test.ts 9. FA07 giữ mã giai đoạn, loại hậu tố tùy ý. |
| 4 · F11-D | Chỉ xuất trường công khai | FA08/10, StopSafety 1070 trở đi, FreshStart 569, logger và EvidenceStorage. Không coi registry nội bộ là dữ liệu công khai. |
| 5 · P5-A | Thư mục phải khớp chính xác | autoCreateProcessOwnership 209 và FA01 phân biệt parser từ vựng với bằng chứng được phép dùng. |
| 5 · P5-B | Inventory thiếu hoặc không đọc được phải giữ unknown | autoCreateProductionProcess và FinalNine 4, 9. Kiểm tra giới hạn retry và nguyên nhân. |
| 5 · P5-C | PID tái sử dụng không trao quyền | FinalNine 5 thay thời điểm tạo từ đầu, 6 thay ngay sát receiver. Không có Stop sai đích. |
| 5 · P5-D | Startup và CDP cần binding còn hiệu lực | productionProcessChecks dòng 160, autoCreateProductionProcess 136 và profileBrowserCdp 116 có cả đối chứng hợp lệ. |
| 5 · P5-E | Chỉ một claim Stop | reconcileNoiCleanup 2766–2806 kiểm tra witness, ghi may_have_run dưới khóa rồi kiểm tra lại. Hai lần reconcile slot 3 chỉ một tác dụng. |
| 5 · P5-F | Restart chỉ giải phóng sau quan sát mới | autoCreateSupervisorP5 64–125 thử ACK mất, cache, access và exit chậm. FinalNine dựng supervisor mới từ JSON. |
| 5 · P5-G | Không xuất câu lệnh thô | autoCreateProductionProcess, FinalNine và logger kiểm tra đầu ra có bản ghi và không có marker riêng tư. |

## Phát hiện xuyên phase và cách tái hiện

FA01–10 là CONFIRMED_DEFECT với độ tin cậy cao trong mô hình đã chạy, đã sửa và có regression test. Không có đủ lịch sử commit để gán thời điểm phát sinh cho một phase cụ thể. Mức độ xét theo ảnh hưởng có thể có. Không có bằng chứng đã xảy ra mất dữ liệu thật.

| ID · mức | File và hàm | Điều kiện, nguyên nhân và tác dụng trước sửa | Sau sửa và ca kiểm tra |
| --- | --- | --- | --- |
| FA01 · Cao | autoCreateProcessOwnership.ts browserArgs 125–136, profileBrowserCdp.ts parseDebugInventory 66, desktop/noiWindowsPeerTrial.ts comparePeerObservations 19 | Dùng switch tách rời và thư mục dạng đối số kế tiếp. Parser nhận diện chuỗi được dùng làm bằng chứng sở hữu. Receiver giả nhận Stop không đủ căn cứ. | verifiedUserDataDirectories dùng kiểm tra chặt. UNKNOWN/INVALID_COMMAND, không chứng minh vắng, CDP từ chối. Dạng gắn dấu bằng vẫn hợp lệ. proc-red có 3 ca đỏ, proc-green và inventory cuối đạt. Peer chỉ review source. |
| FA02 · Cao | chatgptExtensionBridge.ts handleHttpEndpoint 1564 trở đi | Phát lệnh, kết quả UNKNOWN, thay document rồi trả APPLIED cũ. Claim đổi nhưng quyền nhận bằng chứng chưa bị thu hồi. | Thu hồi quyền document, giữ dấu đã gửi. noiPendingEvidence 222 đỏ khi thay, xanh khi không thay, sau sửa cả hai đạt. |
| FA03 · Trung bình | Uzebekistan graded-checkout-background.js stop 143–155, start 449 | Hủy handoff đã có reservation, đợi teardown rồi bắt đầu job khác. Cờ dùng chung còn giữ, chặn cả job độc lập. | Chỉ nhả cờ sau teardown handoff, giữ receipt cũ. Hai ca cancellation 623, 643 ban đầu đều lỗi, sau sửa job sau được tạo, job cũ không điều hướng lại. |
| FA04 · Cao | src/desktop/ipc.ts handler start 520–578 và pause 591 trở đi | Giữ Pause ở bước ghi rồi gọi Stop cùng đích, làm ghi lỗi. Hoặc Pause/Resume khi arrange ban đầu bật. Kiểm tra phiên và lưu trạng thái ban đầu chưa nhất quán. | Giữ supervisor và target đã nhận, giữ arrange gốc qua Resume. Hai ca ui-red đạt sau sửa, target khác bị từ chối. |
| FA05 · Cao | autoCreateSupervisor.ts startRun 1480–1509 | Registry stopped với login chưa xác nhận, process vắng nhưng còn dispatch đóng, stage Create, thiếu event hoặc có cleanup dispatch. Kiểm tra cũ cho archive quá sớm. | Đòi đủ stage, receipt, event và không còn dispatch xung đột. FreshStart 553–568 có bốn biến thể, slot giữ nguyên, archive/Stop/Create đều 0. |
| FA06 · Cao | autoCreateEvidence.ts safeLoginReason 33 và classifyEvidence 49–73 | Kết hợp success với manual_action có subtype lạ, chuẩn hóa làm mất tín hiệu can thiệp. | Giữ manual_action_required, đánh dấu conflicting, auth unknown. autoCreateEvidence 103. |
| FA07 · Trung bình | src/utils/logger.ts AUTO_LIFECYCLE_STAGES 83–94, autoLogRecord 110 | Ghi lỗi lưu account sau thành công. Allowlist thiếu success_account_save_failed nên mất stage. | Bổ sung đúng mã, giữ bộ lọc trường. src/logger.test.ts 9 kiểm tra JSONL, console, sink và exception giả. |
| FA08 · Cao | autoCreateSupervisor.ts publicTarget, snapshot 2070–2095 | Cấu hình URL riêng hoặc legacy chứa text tùy ý. Chuyển tiếp settings và chuỗi nội bộ làm lộ canary, cho phép sửa settings qua tham chiếu. | Tạo projection riêng, che account/proxy, chuẩn hóa thời gian và evidence, alias run cũ khớp control. FreshStart 569, StopSafety 1070 kiểm tra serialization và Pause. |
| FA09 · Cao | src/desktop/ipc.ts SETUP 539–543 | Khóa coordinator, xếp Start, hoàn tất Stop rồi mở khóa. Kiểm tra quyền trước hàng đợi đã cũ, arrange bị tắt muộn. | Kiểm tra lại trong lượt được cấp trước thay đổi. autoCreateIpcSession kiểm tra Start bị từ chối, Stop một lần, arrange vẫn bật. |
| FA10 · Cao | autoCreateSupervisor.ts snapshot 2082 | Dùng operationId legacy là token chỉ có ký tự hợp lệ. Lọc theo cú pháp vẫn để lọt chuỗi. | Băm SHA-256 mọi operationId công khai. StopSafety so chính xác digest và ID gốc trong storage. AutoCreate.tsx 178 dùng làm React key. |

## Thử lỗi và kiểm tra mô hình chín process

Bắt đầu từ reconcileNoiCleanup và productionProcessChecks. Chạy lại autoCreateNineProcesses và autoCreateSupervisorP5 trên baseline được 12/0/0/0. Fixture cũ gọi helper với snapshot đã xử lý và kiểm tra receiver riêng. Nó không bắt buộc chạy bộ đọc JSON production. Slot 6 cũ có thư mục xung đột từ đầu nên chưa chứng minh thay identity sau quan sát. Đây là TEST_GAP. Giữ nguyên test cũ và thêm autoCreateFinalNine.test.ts 43 đến cuối.

Lịch xác định không dùng random. Lấy tích hai thứ tự hàng và hai thứ tự callback. Tạo chín slot với chín receipt, bỏ process 2, đặt 4 thiếu CommandLine, 5 khác thời điểm tạo, 9 inventory chưa hoàn chỉnh. Chặn mười lượt đọc gồm hai cho slot 3. Đổi owner 7 và revision 8, ghi lại, rồi mở gate. Slot 6 đổi identity sau quan sát trước kiểm tra tại receiver. Slot 3 chuyển exiting rồi ném lỗi mất ACK. Đọc JSON tại receiver để kiểm tra profile, operation, receipt và may_have_run. Đối chiếu sau khi dựng lại supervisor và khi 3 đã vắng.

Mỗi lịch có đúng hai Stop, đích 1 và 3. Không có lệnh khác. Slot 2 không cần Stop. Slot 3 không bị giải phóng theo ACK hoặc phát lại. Slot 6 giữ claim chưa rõ kết quả. Sau đối soát còn 4–9 và đủ chín receipt. Bốn ca có 248 lượt assert. productionProcessChecks và inspectProfileEvidence dùng provider giả, receiver giả, JSON trong bộ nhớ. Không kiểm tra thao tác hệ điều hành tại thời điểm cuối.

Các lịch bổ sung giữ callback trong khi ghi intent, lỗi trước và sau commit, ghi lặp thất bại, ACK mất sau hiệu ứng, rồi thử Stop hoặc khởi động lại. Xem PendingLifecycle 137–254, ControlStore 146–189, StopSafety 82–320 và SupervisorP5 64–125. Kiểm tra dữ liệu đọc lại, số lần nhận lệnh và quyền hiện tại. Không có chứng minh exactly-once cho hệ thống ngoài ứng dụng.

## Quyền riêng tư và kiểm toán độc lập lần cuối

Đối chiếu trường được phép ở logger, serialized status, evidence, IPC, diagnostic projection, file JSONL và console. Dùng marker tổng hợp thay cho thông tin xác thực, token, URL, chi tiết lỗi, payload và CommandLine. Kiểm tra đầu ra sau serialize và khả năng giữ mã lỗi hợp lệ. Không thấy đường crashReporter hoặc export riêng cho Auto Create trong src. Không tuyên bố đã thử từng loại mật khẩu, TOTP, cookie và bootstrap secret trên mọi sink. Log RED có thể chứa marker giả khi assertion thất bại. Không phát hành log thô. Xem R06.

Reviewer độc lập đã xem lại ownership, crash, lifecycle, process, test, privacy và diff sau sửa. Hai phản ví dụ bổ sung FA09–10 được tái hiện trước khi sửa. Review lại xác nhận guard sau queue, đối chiếu digest và ID gốc, không đổi quyền nội bộ. Kiểm tra source bổ sung cho cancellation và ledger. Không phát hiện thêm lỗi chặn có bằng chứng trong phần đã chạy. R04 vẫn cần lịch restart riêng. Không thay đổi quy tắc xác minh tài khoản hoặc chính sách giao dịch.

## Kết quả tái lập

Thứ tự PASS/FAIL/SKIP/CANCELLED. Không cộng hàng giao nhau. Mốc đầu là bản sao trước sửa trong lần audit này.

| Nhóm | Đầu kỳ | Cuối kỳ |
| --- | --- | --- |
| P5 | 151/0/0/0 | 155/0/0/0 |
| Gate 1–3 | 777/0/0/0 | 790/0/0/0 |
| P4 | 217/0/0/0 | 224/0/0/0 |
| Extension VM | 43/0/0/0 | 44/0/0/0 |
| Wide 98 | 1129/3/0/0 | 1142/3/0/0 |
| Hợp 108 | 1205/3/0/0 | 1223/3/0/0 |
| Operator kể cả FinalNine 109 | — | 1227/3/0/0 |
| Uzebekistan 35 | 316/0/0/0 | 318/0/0/0 |

main-red.txt 166/7/0/0 → main-green.txt 173/0/0/0. review-red.txt 152/2/0/0 → review-green.txt 154/0/0/0. Các ca bridge, proc, ui, logger, uz có bằng chứng đỏ riêng trong work/final-audit. TypeScript và node --check hai file JS đã sửa trả 0. Bộ đo cuối ghi 7.499 lượt assertion Operator và 4.005 Uzebekistan. Chênh lệch 315 trong báo cáo cũ với 316 đầu kỳ chưa quy nguyên nhân.

Ba lỗi nạp ban đầu và cuối kỳ đều do thiếu noi-native-owner-bind.js. Hai module cần tiếp là noi-native-command.js và noi-native-scope.js. Không tạo giả verifier. Xem AUTO_CREATE_TEST_INVENTORY.md để biết từng require, lệnh, tệp bị loại và cách đếm assertion. Xem AUTO_CREATE_REMAINING_RISKS.md cho R01–R08.

## Nghiệm thu

Chấp nhận có giới hạn trong phạm vi offline. Để mở lại phần trial cần bộ verifier gốc đúng phiên bản và chạy ba tệp trên fixture cô lập. Kết luận không bao hàm production, không cấp quyền chạy tài khoản hoặc tác động profile thật.
