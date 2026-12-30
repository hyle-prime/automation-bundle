> Trạng thái lượt mới nhất là STOPPED_SAFETY_REVIEW. Các thay đổi vận hành vừa thử đã được thu hồi. Xem mục Xác nhận cuối sau thu hồi và work/success-handoff-login-20261229-000900/rollback-verification.json. Typecheck snapshot và source khôi phục cùng FAIL TS2561. Các bước triển khai trong checkpoint cũ không còn là bước tiếp theo của lượt này.

# Sổ lỗi hồi quy và yêu cầu nghiệm thu GoLogin Operator

Tài liệu được lập ngày 23/12/2026 và được duy trì xuyên các lần sửa. Các kết quả kiểm thử chỉ có giá trị trong phạm vi đã ghi.

## 1. Yêu cầu người dùng và tiêu chí nghiệm thu

Yêu cầu mới nhất của người dùng quyết định hành vi đích. Test hoặc báo cáo cũ không được dùng để phủ quyết yêu cầu mới. Trạng thái yêu cầu và trạng thái kiểm thử phải ghi riêng.

| ID | Yêu cầu đích | Kiểm tra nghiệm thu cần có | Trạng thái |
| --- | --- | --- | --- |
| UR-001 | Khi bấm Stop, giải phóng toàn bộ slot, tiến trình, phiên và runtime registry thuộc Auto Create của batch, kể cả profile còn mở, sẵn sàng nhận batch mới. | Stop trong mọi giai đoạn, thao tác Native đang pending, lỗi persistence, callback muộn, batch mới bắt đầu, kiểm tra không còn tài nguyên của batch cũ và không tác động tài nguyên ngoài phạm vi. | PARTIAL — BUG-025 đã qua kiểm thử offline. Còn trường hợp giữ owner và chưa xác minh đầy đủ thu hồi phiên thật. |
| UR-002 | Khi một profile đóng vì bất kỳ nguyên nhân nào, nhanh chóng thu hồi slot, tiến trình, phiên và runtime registry riêng của profile đó, không để Native pending chặn việc thu hồi và cấp lượt mới. | Đóng bình thường/crash/đóng tay, nhận đóng lặp, callback muộn, Native không trả lời, các profile còn lại vẫn chạy, lượt mới được nhận mà không nhận nhầm callback cũ. | PARTIAL — local cleanup có test, thu hồi phiên/process remote đầy đủ chưa được chứng minh. |

“Ngay” và “nhanh chóng” là yêu cầu của người dùng, chưa có giới hạn mili giây/giây được thống nhất. Phải đo các mốc profile đóng → phát hiện → slot rảnh → lượt mới, không tự đặt thời hạn rồi coi là nghiệm thu.

### Phạm vi dọn và dữ liệu phải bảo toàn

- Runtime registry, slot, lease, phiên và tiến trình được dọn trong phạm vi batch/profile do Auto Create quản lý. “Tất cả” không có nghĩa là dừng tiến trình không liên quan hoặc xóa dữ liệu ngoài phạm vi.
- Không suy diễn yêu cầu dọn runtime thành yêu cầu xóa kết quả đã lưu, tài khoản, hồ sơ, chứng cứ hoặc báo cáo. Không đổi cách lưu hay nội dung lưu vì người dùng đã yêu cầu giữ nguyên.
- Callback của batch/profile đã giải phóng không được làm sống lại slot cũ hoặc sửa owner mới. Cơ chế bảo vệ cụ thể phải được thiết kế và test theo hợp đồng mới, không để sổ này mặc nhiên bắt giữ runtime registry cũ mãi.
- Các mục BUG-014/015/016/018/019 có ngữ nghĩa lịch sử giữ owner khi UNKNOWN cần được đối chiếu lại với UR-001/UR-002. Chúng là bằng chứng lịch sử, không là quy tắc có ưu tiên cao hơn yêu cầu mới.

### Các yêu cầu và chỉ dẫn trước đây có nguồn hội thoại

| ID | Nguồn chat trực tiếp | Nội dung và tiêu chí hồi quy | Giới hạn/ưu tiên |
|---|---|---|---|
| UR-003 | CHAT-EXIT — “khi tôi bấm stop hoặc Operator bị tắt đi thì sẽ xóa mọi registry để lần sau có thể start được” | Đóng ứng dụng rồi mở lại không để runtime batch cũ chặn batch mới, kiểm tra graceful shutdown và kill/crash riêng. Callback từ instance cũ không ảnh hưởng run mới. | Lưu như yêu cầu người dùng, không khẳng định có thể chạy cleanup đồng bộ khi process bị kill. Cần hợp đồng recovery thực tế. |
| UR-004 | CHAT-SESSION — “các phiên phải thu hồi khi thu hồi slot chứ”, “mỗi khi trả slot thì sẽ thu hồi phiên luôn” | Kiểm tra cả session phía companion/native, không chỉ xóa slot trên UI hoặc registry local. Không để session cũ làm cạn khả năng cấp proxy cho batch sau. | Không chấp nhận ACK/local deletion làm bằng chứng session đã mất. Cách bảo đảm không cản UR-001/002 phải do implementation đáp ứng, không tự giữ slot vô hạn. |
| UR-005 | CHAT-REFILL — “batch hiện tại đang chạy dù đã trống slot nhiều rồi nhưng không tạo thêm profile mới để chạy” | Khi còn input hợp lệ, batch RUNNING và slot đã free, scheduler tiếp tục cấp công việc. Không có orphan task, mutex/lease cũ hoặc vòng reconcile bị chết âm thầm. | Không suy ra phải chạy khi Pause/Stop hoặc đã hết input. |
| UR-006 | CHAT-ARRANGE — “2 profile được tạo không còn sắp xếp lại 3x3 nữa ... kiểm tra ... sửa” và nhiều phản ánh cửa sổ chồng nhau | Cửa sổ profile mới trong batch có cấu hình arrange 3x3 phải vào ô tương ứng, kiểm tra startup chậm, nhiều cửa sổ xuất hiện cùng lúc và thay profile trong slot. | Không suy ra user muốn thay slot limit/policy. Không thay đổi renderer/selector trong nhiệm vụ viết tài liệu này. |
| UR-007 | CHAT-SUCCESS — profile 10914 success nhưng không đóng, lặp “Đã nhận URL thành công nhưng chưa lưu được thẻ, đang thử lại.” | Success phải đi qua lưu kết quả và cleanup đúng luồng, không loop lỗi vô hạn hoặc chiếm slot lâu vì lỗi lưu. Giữ phân biệt thành công quan sát được và kết quả lưu bền vững. | Đã là triệu chứng user báo, không tự gán root cause hoặc FIXED. |
| UR-008 | CHAT-STORAGE — “chỉ được sửa về lỗi thôi còn việc lưu thế nào thì để nguyên”, “vẫn giữ nguyên số thẻ” | Sửa lỗi ghi không tự đổi format/nội dung kết quả hay cơ chế lưu ngoài phạm vi. Regression so sánh dữ liệu tổng hợp trước/sau theo contract cũ. | Không đưa số thẻ/token/account thật vào ledger, fixture, log hoặc artifact. Không coi điều này là quyền làm lộ dữ liệu. |
| UR-009 | CHAT-PERF — “không được ảnh hưởng tới luồng như hiện tại ... đã đạt yêu cầu về output ... tốc độ chậm thôi” | Tối ưu phát hiện đóng và trả slot phải giữ kết quả, phân loại outcome, owner isolation và không duplicate side effect. Test đối chiếu output trước/sau, concurrent cleanup/completion, callback muộn. | Đây là hard constraint rõ ràng, test latency không thay thế test correctness. |
| UR-010 | CHAT-TRANSPORT — lỗi AC_START_NOI_TRANSPORT_UNAVAILABLE, “hãy sửa để tôi chạy batch tiếp theo” | Bản đóng gói intended phải có transport Nối cần thiết và startup check phản ánh capability thật, trường hợp unavailable phải chẩn đoán đúng, không tạo profile dở dang. | “Input retained” nằm trong thông báo lỗi được dán, không phải yêu cầu người dùng riêng đã chốt. |
| UR-011 | CHAT-INPUT — “cứ khởi động lại đi, tôi tự đưa dữ liệu vào lại” | Đây là cho phép nhập lại dữ liệu cho lần restart cụ thể. | Không nâng thành yêu cầu xóa input mọi lần, cũng không suy ra yêu cầu luôn giữ input. Cần ledger ghi input policy hiện tại là contract cần kiểm chứng, không quy cho người dùng. |
| UR-012 | CHAT-OVERLAY — user dán dialog tiếng Thái có nút เข้าใจแล้ว và yêu cầu tự đóng lớp phủ sau đăng nhập để kiểm tra nhánh | Dismiss đúng onboarding dialog hỗ trợ rồi tiếp tục phân loại, không click tùy tiện vào dialog không nhận diện hoặc xác nhận hành động khác. Kiểm thử locale và dialog vắng. | Không tuyên bố hiện đã sửa chỉ từ yêu cầu. |
| UR-013 | CHAT-RESTART — nhiều lần “build bản mới và khởi động lại Operator” | Khi một tác vụ build/restart được yêu cầu, kiểm tra artifact vừa build là artifact được chạy, báo thực tế build và launch riêng. | Là yêu cầu thao tác theo từng lượt, không phải tự động restart mọi lần chỉnh tài liệu hoặc tự chạy batch thật. |
| UR-014 | CHAT-REGRESSION — “viết ... 1 file liệt kê các lỗi ... đã xác nhận là sửa rồi ... mỗi khi sửa ... xem coi có gặp lại ... lỗi đã từng gặp không” | Ledger có ID ổn định, triệu chứng, nguyên nhân có chứng cứ, file/test, tiêu chí không tái phát, lệnh và giới hạn xác minh. Yêu cầu mới phải nằm cùng hệ thống kiểm tra. | Không hứa tuyệt đối không có lỗi tương lai. Phân biệt đã sửa lịch sử, xác minh hiện tại, chưa kiểm chứng và test còn thiếu. |
| UR-015 | CHAT-AUDIT — final audit yêu cầu offline, fake clock/storage/process, không account thật, không chạy GoLogin thật và không xóa assertion để PASS | Dùng fault injection và kiểm tra persisted state/receiver thật trong mô hình, không xác nhận PASS cho suite không chạy hoặc thiếu dependency. | Những giới hạn của audit là nguồn rõ ràng, yêu cầu live thao tác ở lượt khác không tự chuyển thành quyền trong lượt tài liệu này. |

Lịch sử còn có yêu cầu đổi proxy tối đa bốn lần khi gặp offer_upgrade. Ghi nhận đây là yêu cầu nghiệp vụ đã từng được nói, không phải tiêu chí triển khai trong tác vụ tài liệu/cleanup hiện tại. Không mở rộng hoặc tối ưu cơ chế thay proxy để tìm ưu đãi. Các audit phase cũng đã ghi rõ giới hạn không mở rộng hành vi đó.


## 2. Cách đọc bằng chứng

- VERIFIED_OFFLINE: test được ghi nhận chạy đạt trong phạm vi cụ thể, không tương đương đã chạy batch thật hoặc đã triển khai.
- HISTORICAL_REPORTED: báo cáo trước nói đã sửa, cần giữ nguồn và phạm vi thay vì tự suy ra trạng thái hiện tại.
- PARTIAL/UNVERIFIED: chưa có kiểm tra trực tiếp cho hợp đồng đang xét.
- CONFLICT_WITH_REQUIREMENT: test/hành vi cũ mâu thuẫn yêu cầu mới, cần quyết định và regression theo yêu cầu mới trước khi xác nhận hoàn tất.

Các artifact dùng để kiểm chứng gồm [result.json](work/fixed-bug-ledger-20261223/result.json), [regression.log](work/fixed-bug-ledger-20261223/regression.log), [test-files.json](work/fixed-bug-ledger-20261223/test-files.json), [typecheck.log](work/fixed-bug-ledger-20261223/typecheck.log). Kết quả của 84 file là **1.140 PASS / 0 FAIL / 0 SKIP / 0 CANCELLED**, testExit=0, typecheckExit=0. Lượt chạy 2026-12-23T07:51:12.193Z đến 07:51:59.542Z. Đây là bằng chứng được đọc từ artifact, không phải toàn bộ repo, không phải kiểm chứng live, không chứng minh UR-001/UR-002 đã đạt.

## 3. Danh mục lỗi lịch sử

Số BUG được giữ ổn định theo danh sách nguồn [ledger-rows.json](work/ledger/ledger-rows.json). Đây là các cơ chế lỗi lịch sử có nguồn, không khẳng định mỗi triệu chứng của từng batch đều có cùng root cause.

| ID | Lỗi | Coverage hiện tại |
| --- | --- | --- |
| BUG-001 | Profile đã đóng nhưng slot vẫn bị giữ do chờ Native | VERIFIED_OFFLINE trong phạm vi suite được chọn |
| BUG-002 | Tác vụ đăng nhập vẫn sống sau khi đóng profile | VERIFIED_OFFLINE trong phạm vi suite được chọn |
| BUG-003 | Bản ghi closed, detached và review cũ tiếp tục chiếm chỗ sau restart | VERIFIED_OFFLINE trong phạm vi suite được chọn |
| BUG-004 | Callback đến muộn tác động lên owner hoặc slot thay thế | VERIFIED_OFFLINE trong phạm vi suite được chọn |
| BUG-005 | Phiên Native tích lũy làm cạn capacity qua nhiều lượt chạy | VERIFIED_OFFLINE trong phạm vi suite được chọn |
| BUG-006 | Theo dõi Native nhầm tiến trình khi PID được tái sử dụng hoặc observation đến muộn | VERIFIED_OFFLINE trong phạm vi suite được chọn |
| BUG-007 | Không đọc được process bị hiểu nhầm thành profile đã đóng | VERIFIED_OFFLINE trong phạm vi suite được chọn |
| BUG-008 | Parser command line cấp nhầm quyền Stop hoặc CDP | VERIFIED_OFFLINE trong phạm vi suite được chọn |
| BUG-009 | Proxy kẹt PENDING vì đọc lại trạng thái đã cache | VERIFIED_OFFLINE trong phạm vi suite được chọn |
| BUG-010 | Trang bootstrap chờ extension hoặc xác nhận proxy vô hạn | VERIFIED_OFFLINE trong phạm vi suite được chọn |
| BUG-011 | Chờ Windows hoặc login quá hạn tiếp tục giữ công việc | VERIFIED_OFFLINE trong phạm vi suite được chọn |
| BUG-012 | Lỗi ghi checkpoint làm rơi owner hoặc mất theo dõi đăng nhập | VERIFIED_OFFLINE trong phạm vi suite được chọn |
| BUG-013 | Receipt lịch sử bị dùng như xác nhận thành công hiện tại | VERIFIED_OFFLINE trong phạm vi suite được chọn |
| BUG-014 | Archive hoặc giải phóng owner khi chưa đủ bằng chứng | VERIFIED_OFFLINE cho semantics cũ, CẦN ĐỐI CHIẾU UR-001/002 |
| BUG-015 | Phát lại Create, Stop hoặc handoff khi kết quả trước chưa rõ | VERIFIED_OFFLINE cho semantics cũ, CẦN ĐỐI CHIẾU UR-001/002 |
| BUG-016 | Completion bị mất hoặc ghi nhầm khi Stop, restart hay thay owner | VERIFIED_OFFLINE cho semantics cũ, CẦN ĐỐI CHIẾU UR-001/002 |
| BUG-017 | Success mâu thuẫn với MFA hoặc manual action vẫn bị coi là thành công | VERIFIED_OFFLINE trong phạm vi suite được chọn |
| BUG-018 | Pause, Resume và Stop lệch phiên hoặc làm mất cấu hình arrange ban đầu | VERIFIED_OFFLINE cho semantics cũ, CẦN ĐỐI CHIẾU UR-001/002 |
| BUG-019 | Start đã xếp hàng vẫn thay đổi trạng thái sau Stop | VERIFIED_OFFLINE cho semantics cũ, CẦN ĐỐI CHIẾU UR-001/002 |
| BUG-020 | Start hoặc Resume chọn transport không khả dụng và làm mất input | VERIFIED_OFFLINE trong phạm vi suite được chọn |
| BUG-021 | Snapshot công khai làm lộ dữ liệu hoặc cho sửa settings qua tham chiếu | VERIFIED_OFFLINE trong phạm vi suite được chọn |
| BUG-022 | operationId dạng token bị lộ qua status dù qua kiểm tra cú pháp | VERIFIED_OFFLINE trong phạm vi suite được chọn |
| BUG-023 | Log mất giai đoạn lỗi lưu tài khoản sau thành công | VERIFIED_OFFLINE trong phạm vi suite được chọn |
| BUG-024 | Hủy handoff giữ cờ reservation và chặn job độc lập tiếp theo | HISTORICAL_REPORTED — chưa có file test ánh xạ trong lượt 84 file |
| BUG-025 | Stop giữ slot Nối thiếu ID, Start báo AC_START_NOI_RECONCILE | VERIFIED_OFFLINE cho lỗi trước khi nhận ID, xem UR-001 |
| BUG-026 | Auto Create bỏ qua Try dots for free khi ô soạn tin chưa tải | VERIFIED_OFFLINE khi đã nhận diện nút tài khoản |
| BUG-027 | Hộp thoại EPIPE khi Operator ghi log sau khi trình khởi chạy thoát | VERIFIED_OFFLINE, đã kiểm tra listener thật sau restart |
| BUG-028 | Profile 11381 có tín hiệu Success nhưng không chuyển sang Stop, slot 7 còn LOGIN_UNCONFIRMED | PARTIALLY_FIXED — đã sửa các race tái hiện, thiếu bằng chứng owner cho 11381 |
| BUG-029 | Profile 11392 hiển thị Try dots for free, không nhận được callback sau TOTP | OPEN — nhánh nhận diện URL sau TOTP FIXED_OFFLINE; nguyên nhân reload/callback live chưa xác minh |
| BUG-030 | 11804 có kết quả đã lưu nhưng thiếu xác nhận đóng | OPEN · 201 nhóm có cảnh báo, chưa xác nhận tình trạng tiến trình cuối cùng |
| BUG-031 | Logger chung có thể để lọt dữ liệu nhạy cảm trong trường lồng nhau, chuỗi lỗi và giá trị do serializer tạo | FIXED_OFFLINE · phạm vi các mẫu đã kiểm tra |
| BUG-032 | Khóa __proto__ có thể đưa trường kế thừa vào chẩn đoán | FIXED_OFFLINE · ngăn kế thừa qua khóa __proto__ |

### BUG-001 — Profile đã đóng nhưng slot vẫn bị giữ do chờ Native

**Triệu chứng**

Profile đã đóng thực tế nhưng Auto Create còn chờ phản hồi dọn Native, có thể chờ vô hạn.

**Hợp đồng chống tái phát đã ghi nhận**

Sau khi xác nhận đúng profile đã đóng, dọn dữ liệu cục bộ và giải phóng slot. Native được dọn nền. Native không trả lời, từ chối hoặc ném lỗi không được giữ slot. Lỗi ghi storage cục bộ vẫn phải hiện rõ và có đường thử lại.

**Nguồn bằng chứng**

work/closed-immediate-tests.log

**Trạng thái**

VERIFIED_OFFLINE trong phạm vi suite được chọn. Không suy ra đã xác minh binary đang chạy hoặc mọi biến thể ngoài test.

**Regression liên quan**



- [src/core/autoCreateClosedResources.test.ts](src/core/autoCreateClosedResources.test.ts) — có trong lượt 84 file
- [src/core/autoCreateClosedDiscard.test.ts](src/core/autoCreateClosedDiscard.test.ts) — có trong lượt 84 file

### BUG-002 — Tác vụ đăng nhập vẫn sống sau khi đóng profile

**Triệu chứng**

Profile đã đóng nhưng tác vụ đăng nhập vẫn chờ kết quả cũ và giữ tài nguyên.

**Hợp đồng chống tái phát đã ghi nhận**

Hủy đúng attempt ngay khi đã xác nhận đóng, trước lần ghi registry đầu tiên. Thu hồi queue, lease nhập liệu, reservation và binding thuộc attempt đó. Không hủy tác vụ của profile khác.

**Nguồn bằng chứng**

work/closed-immediate-tests.log

**Trạng thái**

VERIFIED_OFFLINE trong phạm vi suite được chọn. Không suy ra đã xác minh binary đang chạy hoặc mọi biến thể ngoài test.

**Regression liên quan**



- [src/core/autoCreateClosedDiscard.test.ts](src/core/autoCreateClosedDiscard.test.ts) — có trong lượt 84 file
- [src/core/autoCreateProductionRecovery.test.ts](src/core/autoCreateProductionRecovery.test.ts) — có trong lượt 84 file
- [src/desktop/noiClosedProfileRelease.test.ts](src/desktop/noiClosedProfileRelease.test.ts) — có trong lượt 84 file

### BUG-003 — Bản ghi closed, detached và review cũ tiếp tục chiếm chỗ sau restart

**Triệu chứng**

Các owner đã đóng còn nằm trong registry hoặc review và tiếp tục làm đầy số slot khi tải lại.

**Hợp đồng chống tái phát đã ghi nhận**

Đối soát và dọn owner cũ đã có bằng chứng đóng hợp lệ. Ca 64 owner cũ và ca gộp 65 lần release vẫn phải qua. Giữ nguyên owner đang hoạt động. Ghi thất bại phải giữ đủ thông tin để lần sau dọn tiếp.

**Nguồn bằng chứng**

work/closed-immediate-tests.log

**Trạng thái**

VERIFIED_OFFLINE trong phạm vi suite được chọn. Không suy ra đã xác minh binary đang chạy hoặc mọi biến thể ngoài test.

**Regression liên quan**



- [src/core/autoCreateClosedDiscard.test.ts](src/core/autoCreateClosedDiscard.test.ts) — có trong lượt 84 file
- [src/core/autoCreateNoiReviewCleanup.test.ts](src/core/autoCreateNoiReviewCleanup.test.ts) — có trong lượt 84 file
- [src/core/autoCreateDetachedRegistry.test.ts](src/core/autoCreateDetachedRegistry.test.ts) — có trong lượt 84 file

### BUG-004 — Callback đến muộn tác động lên owner hoặc slot thay thế

**Triệu chứng**

Kết quả proxy, login hoặc workflow cũ có thể quay về sau khi đóng profile, Stop, đổi document hoặc thay owner.

**Hợp đồng chống tái phát đã ghi nhận**

Kiểm tra quyền sở hữu hiện hành quanh các bước bất đồng bộ. Callback của attempt đã bị hủy không được tạo lại owner đã dọn, ghi receipt đăng nhập mới cho nó, mở connectivity hoặc làm thay đổi slot thay thế. Receipt đã cam kết trước đó được xử lý theo vòng đời riêng.

**Nguồn bằng chứng**

AUTO_CREATE_FINAL_AUDIT.md · FA02 và work/closed-immediate-tests.log

**Trạng thái**

VERIFIED_OFFLINE trong phạm vi suite được chọn. Không suy ra đã xác minh binary đang chạy hoặc mọi biến thể ngoài test.

**Regression liên quan**



- [src/core/autoCreateClosedDiscard.test.ts](src/core/autoCreateClosedDiscard.test.ts) — có trong lượt 84 file
- [src/core/autoCreateProductionRecovery.test.ts](src/core/autoCreateProductionRecovery.test.ts) — có trong lượt 84 file
- [src/core/noiPendingEvidence.test.ts](src/core/noiPendingEvidence.test.ts) — có trong lượt 84 file
- [src/core/autoCreatePendingLifecycle.test.ts](src/core/autoCreatePendingLifecycle.test.ts) — có trong lượt 84 file

### BUG-005 — Phiên Native tích lũy làm cạn capacity qua nhiều lượt chạy

**Triệu chứng**

Browser đã kết thúc nhưng phiên Native không được thu hồi đúng vòng đời, khiến lượt sau thiếu capacity.

**Hợp đồng chống tái phát đã ghi nhận**

Thu hồi đúng phiên đã kết thúc và cho phép tái sử dụng capacity. Ca 80 phiên liên tiếp phải chạy qua trong khi một phiên khác vẫn sống. Admission cũ hoặc claim không khớp không được release phiên mới.

**Nguồn bằng chứng**

work/native-session-lifecycle-tests.log

**Trạng thái**

VERIFIED_OFFLINE trong phạm vi suite được chọn. Không suy ra đã xác minh binary đang chạy hoặc mọi biến thể ngoài test.

**Regression liên quan**



- [src/desktop/noiNativeSessionRelease.test.ts](src/desktop/noiNativeSessionRelease.test.ts) — có trong lượt 84 file
- [src/desktop/noiNativeSessionLifetime.test.ts](src/desktop/noiNativeSessionLifetime.test.ts) — có trong lượt 84 file
- [src/desktop/noiNativeCapacity.test.ts](src/desktop/noiNativeCapacity.test.ts) — có trong lượt 84 file

### BUG-006 — Theo dõi Native nhầm tiến trình khi PID được tái sử dụng hoặc observation đến muộn

**Triệu chứng**

Thông tin tiến trình hoặc kết quả quan sát cũ có thể không còn đại diện cho browser đã đăng ký.

**Hợp đồng chống tái phát đã ghi nhận**

Ràng buộc observation với định danh tiến trình và phiên đã chụp. Không dùng PID đơn lẻ. Timeout, hủy và observation cũ không được release owner thay thế. Dữ liệu không đọc được giữ UNKNOWN.

**Nguồn bằng chứng**

work/native-session-lifecycle-tests.log và work/native-session-lifecycle-windows-smoke.log

**Trạng thái**

VERIFIED_OFFLINE trong phạm vi suite được chọn. Không suy ra đã xác minh binary đang chạy hoặc mọi biến thể ngoài test.

**Regression liên quan**



- [src/desktop/noiNativeSessionLifetime.test.ts](src/desktop/noiNativeSessionLifetime.test.ts) — có trong lượt 84 file
- [src/desktop/noiNativeSessionRelease.test.ts](src/desktop/noiNativeSessionRelease.test.ts) — có trong lượt 84 file

### BUG-007 — Không đọc được process bị hiểu nhầm thành profile đã đóng

**Triệu chứng**

Lỗi inventory, CommandLine không đọc được hoặc kết quả thiếu có thể bị diễn giải là không còn browser, dẫn tới dọn nhầm.

**Hợp đồng chống tái phát đã ghi nhận**

Phân biệt running, stopped và unknown. Giữ nguyên mã lỗi của provider. Chỉ retry có giới hạn cho nguyên nhân phù hợp. Quan sát theo batch phải giữ định danh từng owner và không coi bảng thiếu hoặc lỗi là bằng chứng vắng.

**Nguồn bằng chứng**

AUTO_CREATE_PHASE_5_REPORT.md và work/native-session-lifecycle-tests.log

**Trạng thái**

VERIFIED_OFFLINE trong phạm vi suite được chọn. Không suy ra đã xác minh binary đang chạy hoặc mọi biến thể ngoài test.

**Regression liên quan**



- [src/core/autoCreateProductionProcess.test.ts](src/core/autoCreateProductionProcess.test.ts) — có trong lượt 84 file
- [src/core/autoCreateProcessBatch.test.ts](src/core/autoCreateProcessBatch.test.ts) — có trong lượt 84 file
- [src/core/autoCreateNoiClosedObservation.test.ts](src/core/autoCreateNoiClosedObservation.test.ts) — có trong lượt 84 file
- [src/desktop/noiNativeSessionLifetime.test.ts](src/desktop/noiNativeSessionLifetime.test.ts) — có trong lượt 84 file

### BUG-008 — Parser command line cấp nhầm quyền Stop hoặc CDP

**Triệu chứng**

Chuỗi switch tách rời và đối số thư mục kế tiếp từng được nhận như bằng chứng sở hữu hợp lệ.

**Hợp đồng chống tái phát đã ghi nhận**

Parser dùng để cấp quyền phải kiểm tra đúng định dạng và canonical user-data directory. Command không hợp lệ trả UNKNOWN hoặc INVALID_COMMAND, không cho Stop, xóa cache hay kết nối CDP. Giữ đối chứng hợp lệ để tránh chặn toàn bộ.

**Nguồn bằng chứng**

AUTO_CREATE_FINAL_AUDIT.md · FA01

**Trạng thái**

VERIFIED_OFFLINE trong phạm vi suite được chọn. Không suy ra đã xác minh binary đang chạy hoặc mọi biến thể ngoài test.

**Regression liên quan**



- [src/core/autoCreateProcessOwnership.test.ts](src/core/autoCreateProcessOwnership.test.ts) — có trong lượt 84 file
- [src/core/autoCreateProductionProcess.test.ts](src/core/autoCreateProductionProcess.test.ts) — có trong lượt 84 file
- [src/core/profileBrowserCdp.test.ts](src/core/profileBrowserCdp.test.ts) — có trong lượt 84 file

### BUG-009 — Proxy kẹt PENDING vì đọc lại trạng thái đã cache

**Triệu chứng**

Adapter hoặc worker trả PENDING đã lưu thay vì quan sát mới. Mất ACK hoặc restart worker có thể làm mất đường đọc kết quả.

**Hợp đồng chống tái phát đã ghi nhận**

Phát lệnh một lần rồi đọc trạng thái bằng UUID cũ. Worker mới được nhận lại quyền đọc hợp lệ. PENDING không ghi đè terminal. Trạng thái sai UUID, document hoặc attempt không mở bước tiếp theo.

**Nguồn bằng chứng**

AUTO_CREATE_PHASE_3_REPORT.md · F03

**Trạng thái**

VERIFIED_OFFLINE trong phạm vi suite được chọn. Không suy ra đã xác minh binary đang chạy hoặc mọi biến thể ngoài test.

**Regression liên quan**



- [src/core/noiPendingEvidence.test.ts](src/core/noiPendingEvidence.test.ts) — có trong lượt 84 file
- [src/core/noiPendingIntegration.test.ts](src/core/noiPendingIntegration.test.ts) — có trong lượt 84 file
- [src/core/noiBootstrapStatus.test.ts](src/core/noiBootstrapStatus.test.ts) — có trong lượt 84 file
- [src/core/autoCreatePendingLifecycle.test.ts](src/core/autoCreatePendingLifecycle.test.ts) — có trong lượt 84 file

### BUG-010 — Trang bootstrap chờ extension hoặc xác nhận proxy vô hạn

**Triệu chứng**

Extension không trả lời hoặc proxy không xác nhận khiến trang bootstrap và Operator tiếp tục đợi.

**Hợp đồng chống tái phát đã ghi nhận**

Mỗi lượt chờ và toàn bộ quá trình xác nhận phải có hạn theo cấu hình hiện hành. Hết hạn phải thu hồi attempt và đi vào đường xử lý tương ứng. APPLIED đến sau hạn không được mở connectivity hoặc login. Định danh bản build của các thành phần phải nhất quán khi triển khai.

**Nguồn bằng chứng**

docs/noi-proxy-wait-recovery-20261221.md và work/lifecycle-targeted-final.log

**Trạng thái**

VERIFIED_OFFLINE trong phạm vi suite được chọn. Không suy ra đã xác minh binary đang chạy hoặc mọi biến thể ngoài test.

**Regression liên quan**



- [src/core/noiProxyReadyWait.test.ts](src/core/noiProxyReadyWait.test.ts) — có trong lượt 84 file
- [src/core/noiBootstrapWorker.test.ts](src/core/noiBootstrapWorker.test.ts) — có trong lượt 84 file
- [src/core/noiExtensionProxyBridge.test.ts](src/core/noiExtensionProxyBridge.test.ts) — có trong lượt 84 file
- [src/core/autoCreatePendingLifecycle.test.ts](src/core/autoCreatePendingLifecycle.test.ts) — có trong lượt 84 file

### BUG-011 — Chờ Windows hoặc login quá hạn tiếp tục giữ công việc

**Triệu chứng**

Lượt đọc trạng thái không settle, chờ Windows liên tục hoặc login quá hạn có thể làm công việc treo.

**Hợp đồng chống tái phát đã ghi nhận**

Deadline phải có hiệu lực cả khi lời gọi đang chờ và khi đồng hồ hoặc event loop bị trì hoãn. Hủy đúng owner, ghi rõ timeout, chặn callback muộn và giữ đường đối soát nếu chưa chứng minh trạng thái vật lý. Các owner khác vẫn tiến triển.

**Nguồn bằng chứng**

work/lifecycle-targeted-final.log

**Trạng thái**

VERIFIED_OFFLINE trong phạm vi suite được chọn. Không suy ra đã xác minh binary đang chạy hoặc mọi biến thể ngoài test.

**Regression liên quan**



- [src/core/autoCreatePendingLifecycle.test.ts](src/core/autoCreatePendingLifecycle.test.ts) — có trong lượt 84 file
- [src/core/autoCreateNoiLoginDeadline.test.ts](src/core/autoCreateNoiLoginDeadline.test.ts) — có trong lượt 84 file
- [src/core/autoCreateDeadlineObservation.test.ts](src/core/autoCreateDeadlineObservation.test.ts) — có trong lượt 84 file
- [src/core/autoCreateDeadlineRetry.test.ts](src/core/autoCreateDeadlineRetry.test.ts) — có trong lượt 84 file
- [src/core/autoCreateNoiSchedulerProgress.test.ts](src/core/autoCreateNoiSchedulerProgress.test.ts) — có trong lượt 84 file

### BUG-012 — Lỗi ghi checkpoint làm rơi owner hoặc mất theo dõi đăng nhập

**Triệu chứng**

Sau PENDING, connectivity hoặc login thất bại nhưng không còn checkpoint đúng bước. Lần ghi LOGIN_PENDING thứ hai có thể lỗi sau LOGIN_DISPATCHED và trước khi gắn Promise theo dõi.

**Hợp đồng chống tái phát đã ghi nhận**

Lưu ý định bền vững trước tác dụng phụ, gắn kết quả với LOGIN_DISPATCHED đã cam kết và giữ đúng bước để đối soát. Task kết thúc không đủ để giải phóng slot. Storage lỗi không được làm mất ý định hoặc phát lại login.

**Nguồn bằng chứng**

AUTO_CREATE_PHASE_3_REPORT.md · F04

**Trạng thái**

VERIFIED_OFFLINE trong phạm vi suite được chọn. Không suy ra đã xác minh binary đang chạy hoặc mọi biến thể ngoài test.

**Regression liên quan**



- [src/core/autoCreatePendingLifecycle.test.ts](src/core/autoCreatePendingLifecycle.test.ts) — có trong lượt 84 file
- [src/core/autoCreateProductionRecovery.test.ts](src/core/autoCreateProductionRecovery.test.ts) — có trong lượt 84 file
- [src/core/autoCreateControlStore.test.ts](src/core/autoCreateControlStore.test.ts) — có trong lượt 84 file

### BUG-013 — Receipt lịch sử bị dùng như xác nhận thành công hiện tại

**Triệu chứng**

Mất cờ historical, mất hàng trạng thái hoặc gửi lại UUID đã ACK từng khiến bằng chứng cũ được dùng để xác nhận yêu cầu mới.

**Hợp đồng chống tái phát đã ghi nhận**

Tách việc tính tác dụng vào bộ đếm khỏi xác nhận hiện hành. Receipt lịch sử chỉ được tính một lần và không tự mở ACK. Kiểm tra session, tab, document và attempt. UUID đã tiêu thụ không được trở thành APPLIED mới.

**Nguồn bằng chứng**

AUTO_CREATE_PHASE_3_REPORT.md · F09

**Trạng thái**

VERIFIED_OFFLINE trong phạm vi suite được chọn. Không suy ra đã xác minh binary đang chạy hoặc mọi biến thể ngoài test.

**Regression liên quan**



- [src/noiRotationReceipt.test.ts](src/noiRotationReceipt.test.ts) — có trong lượt 84 file
- [src/noiRotationIntegration.test.ts](src/noiRotationIntegration.test.ts) — có trong lượt 84 file
- [src/noiRotationBinding.test.ts](src/noiRotationBinding.test.ts) — có trong lượt 84 file

### BUG-014 — Archive hoặc giải phóng owner khi chưa đủ bằng chứng

**Triệu chứng**

Registry stopped, stage hoặc receipt mâu thuẫn, còn dispatch hay thiếu event nhưng đường archive từng cho dọn quá sớm.

**Hợp đồng chống tái phát đã ghi nhận**

Không suy diễn đóng từ trạng thái logic, ACK hay task đã kết thúc. Với running hoặc unknown phải giữ quyền và đường đối soát phù hợp. Khi đã xác nhận đúng profile đóng, áp dụng BUG-001 đến BUG-003 để dọn và nhả slot.

**Nguồn bằng chứng**

AUTO_CREATE_FINAL_AUDIT.md · FA05 và work/closed-immediate-tests.log

**Trạng thái**

VERIFIED_OFFLINE cho semantics cũ, CẦN ĐỐI CHIẾU UR-001/002. Không suy ra đã xác minh binary đang chạy hoặc mọi biến thể ngoài test.

**Regression liên quan**



- [src/core/autoCreateFreshStart.test.ts](src/core/autoCreateFreshStart.test.ts) — có trong lượt 84 file
- [src/core/autoCreateStopSafety.test.ts](src/core/autoCreateStopSafety.test.ts) — có trong lượt 84 file
- [src/core/autoCreateClosedDiscard.test.ts](src/core/autoCreateClosedDiscard.test.ts) — có trong lượt 84 file

**Đối chiếu yêu cầu mới**

nội dung trên mô tả hợp đồng lịch sử. Không áp dụng việc giữ runtime owner/slot hoặc chặn Start vô thời hạn như quy tắc ưu tiên hơn UR-001/UR-002. Phải giữ chống duplicate/mutation sai owner và bằng chứng đã lưu bằng hợp đồng mới có test production wiring, không chỉ đổi assertion cho xanh.

### BUG-015 — Phát lại Create, Stop hoặc handoff khi kết quả trước chưa rõ

**Triệu chứng**

Timeout, mất ACK, Stop và restart có thể để lại ý định chưa đối soát, tạo nguy cơ phát lại tác dụng phụ.

**Hợp đồng chống tái phát đã ghi nhận**

Lưu checkpoint và receipt theo đúng owner. Đối soát ý định cũ trước quyết định tiếp theo. ACK không đồng nghĩa workflow hoàn tất. Không tự phát lại chỉ vì timeout hoặc instance mới không còn RAM của instance cũ.

**Nguồn bằng chứng**

AUTO_CREATE_PHASE_3_REPORT.md · Kiểm toán Phase 1 và 2, AUTO_CREATE_PHASE_5_REPORT.md

**Trạng thái**

VERIFIED_OFFLINE cho semantics cũ, CẦN ĐỐI CHIẾU UR-001/002. Không suy ra đã xác minh binary đang chạy hoặc mọi biến thể ngoài test.

**Regression liên quan**



- [src/core/autoCreateProductionRecovery.test.ts](src/core/autoCreateProductionRecovery.test.ts) — có trong lượt 84 file
- [src/core/autoCreateFreshStart.test.ts](src/core/autoCreateFreshStart.test.ts) — có trong lượt 84 file
- [src/core/autoCreateStopSafety.test.ts](src/core/autoCreateStopSafety.test.ts) — có trong lượt 84 file
- [src/core/autoCreateSuccessHandoff.test.ts](src/core/autoCreateSuccessHandoff.test.ts) — có trong lượt 84 file

**Đối chiếu yêu cầu mới**

nội dung trên mô tả hợp đồng lịch sử. Không áp dụng việc giữ runtime owner/slot hoặc chặn Start vô thời hạn như quy tắc ưu tiên hơn UR-001/UR-002. Phải giữ chống duplicate/mutation sai owner và bằng chứng đã lưu bằng hợp đồng mới có test production wiring, không chỉ đổi assertion cho xanh.

### BUG-016 — Completion bị mất hoặc ghi nhầm khi Stop, restart hay thay owner

**Triệu chứng**

Completion có thể đến sau chuyển generation hoặc trong lúc lưu trạng thái lỗi, khiến bằng chứng kết quả bị mất hoặc gắn vào owner mới.

**Hợp đồng chống tái phát đã ghi nhận**

Completion còn hợp lệ phải gắn với owner và attempt đã nhận, lưu bền vững qua instance mới, bảo toàn receipt đã cam kết và chống writer cũ xóa owner thay thế. Attempt đã bị disposal do đóng vật lý phải tuân thủ BUG-004.

**Nguồn bằng chứng**

AUTO_CREATE_PHASE_3_REPORT.md · F06/F10 và work/closed-immediate-tests.log

**Trạng thái**

VERIFIED_OFFLINE cho semantics cũ, CẦN ĐỐI CHIẾU UR-001/002. Không suy ra đã xác minh binary đang chạy hoặc mọi biến thể ngoài test.

**Regression liên quan**



- [src/core/autoCreateProductionRecovery.test.ts](src/core/autoCreateProductionRecovery.test.ts) — có trong lượt 84 file
- [src/core/autoCreateLoginReceiptStore.test.ts](src/core/autoCreateLoginReceiptStore.test.ts) — có trong lượt 84 file
- [src/core/autoCreateCompletionCleanupRace.test.ts](src/core/autoCreateCompletionCleanupRace.test.ts) — có trong lượt 84 file
- [src/core/autoCreateStopSafety.test.ts](src/core/autoCreateStopSafety.test.ts) — có trong lượt 84 file

**Đối chiếu yêu cầu mới**

nội dung trên mô tả hợp đồng lịch sử. Không áp dụng việc giữ runtime owner/slot hoặc chặn Start vô thời hạn như quy tắc ưu tiên hơn UR-001/UR-002. Phải giữ chống duplicate/mutation sai owner và bằng chứng đã lưu bằng hợp đồng mới có test production wiring, không chỉ đổi assertion cho xanh.

### BUG-017 — Success mâu thuẫn với MFA hoặc manual action vẫn bị coi là thành công

**Triệu chứng**

Chuẩn hóa lý do lạ từng làm mất tín hiệu manual_action khi cùng xuất hiện success.

**Hợp đồng chống tái phát đã ghi nhận**

Giữ tín hiệu cần can thiệp, đánh dấu bằng chứng mâu thuẫn và để auth ở trạng thái chưa xác nhận. Thiếu callback hoặc subtype lạ không được tự biến thành kết quả chắc chắn. Storage roundtrip phải giữ phân loại.

**Nguồn bằng chứng**

AUTO_CREATE_PHASE_4_REPORT.md · F08, AUTO_CREATE_FINAL_AUDIT.md · FA06

**Trạng thái**

VERIFIED_OFFLINE trong phạm vi suite được chọn. Không suy ra đã xác minh binary đang chạy hoặc mọi biến thể ngoài test.

**Regression liên quan**



- [src/core/autoCreateEvidence.test.ts](src/core/autoCreateEvidence.test.ts) — có trong lượt 84 file
- [src/core/autoCreateEvidenceStorage.test.ts](src/core/autoCreateEvidenceStorage.test.ts) — có trong lượt 84 file

### BUG-018 — Pause, Resume và Stop lệch phiên hoặc làm mất cấu hình arrange ban đầu

**Triệu chứng**

Pause đang ghi gặp Stop, ghi thất bại hoặc Resume có thể dùng sai target và không khôi phục đúng arrange ban đầu.

**Hợp đồng chống tái phát đã ghi nhận**

Giữ supervisor và target đã nhận, kiểm tra runId và generation, xử lý chuyển trạng thái tuần tự và giữ arrange gốc qua Resume. Từ chối thao tác nhầm target. Pause chặn nhận việc mới theo semantics hiện hành.

**Nguồn bằng chứng**

AUTO_CREATE_FINAL_AUDIT.md · FA04, AUTO_CREATE_PHASE_4_REPORT.md · F11-A

**Trạng thái**

VERIFIED_OFFLINE cho semantics cũ, CẦN ĐỐI CHIẾU UR-001/002. Không suy ra đã xác minh binary đang chạy hoặc mọi biến thể ngoài test.

**Regression liên quan**



- [src/desktop/autoCreateIpcSession.test.ts](src/desktop/autoCreateIpcSession.test.ts) — có trong lượt 84 file
- [src/desktop/renderer/autoCreateControls.test.ts](src/desktop/renderer/autoCreateControls.test.ts) — có trong lượt 84 file
- [src/core/autoCreateCapabilities.test.ts](src/core/autoCreateCapabilities.test.ts) — có trong lượt 84 file

**Đối chiếu yêu cầu mới**

nội dung trên mô tả hợp đồng lịch sử. Không áp dụng việc giữ runtime owner/slot hoặc chặn Start vô thời hạn như quy tắc ưu tiên hơn UR-001/UR-002. Phải giữ chống duplicate/mutation sai owner và bằng chứng đã lưu bằng hợp đồng mới có test production wiring, không chỉ đổi assertion cho xanh.

### BUG-019 — Start đã xếp hàng vẫn thay đổi trạng thái sau Stop

**Triệu chứng**

Start chờ khóa, Stop hoàn tất rồi Start được chạy tiếp và tắt arrange bằng quyền đã cũ.

**Hợp đồng chống tái phát đã ghi nhận**

Kiểm tra lại quyền trong lượt thực thi được cấp, trước mọi thay đổi. Start cũ bị từ chối. Stop chỉ thực hiện theo đúng phiên và arrange không bị tắt muộn.

**Nguồn bằng chứng**

AUTO_CREATE_FINAL_AUDIT.md · FA09

**Trạng thái**

VERIFIED_OFFLINE cho semantics cũ, CẦN ĐỐI CHIẾU UR-001/002. Không suy ra đã xác minh binary đang chạy hoặc mọi biến thể ngoài test.

**Regression liên quan**



- [src/desktop/autoCreateIpcSession.test.ts](src/desktop/autoCreateIpcSession.test.ts) — có trong lượt 84 file
- [src/core/autoCreateStopSafety.test.ts](src/core/autoCreateStopSafety.test.ts) — có trong lượt 84 file

**Đối chiếu yêu cầu mới**

nội dung trên mô tả hợp đồng lịch sử. Không áp dụng việc giữ runtime owner/slot hoặc chặn Start vô thời hạn như quy tắc ưu tiên hơn UR-001/UR-002. Phải giữ chống duplicate/mutation sai owner và bằng chứng đã lưu bằng hợp đồng mới có test production wiring, không chỉ đổi assertion cho xanh.

### BUG-020 — Start hoặc Resume chọn transport không khả dụng và làm mất input

**Triệu chứng**

Giao diện hoặc snapshot cũ có thể cho chọn Nối khi dịch vụ không hoạt động, hoặc dùng lựa chọn mới ghi đè transport của run đang pause.

**Hợp đồng chống tái phát đã ghi nhận**

Kiểm tra capability hiện hành trước parse tài khoản và tác dụng phụ. Run pause giữ transport đã cam kết. Preflight thất bại giữ input. Status và Stop vẫn dùng được. Supervisor nhận biết dịch vụ mất và hồi phục.

**Nguồn bằng chứng**

work/lifecycle-targeted-final.log

**Trạng thái**

VERIFIED_OFFLINE trong phạm vi suite được chọn. Không suy ra đã xác minh binary đang chạy hoặc mọi biến thể ngoài test.

**Regression liên quan**



- [src/core/autoCreateTransport.test.ts](src/core/autoCreateTransport.test.ts) — có trong lượt 84 file
- [src/core/autoCreateTransportRecovery.test.ts](src/core/autoCreateTransportRecovery.test.ts) — có trong lượt 84 file
- [src/desktop/renderer/autoCreateStartInput.test.ts](src/desktop/renderer/autoCreateStartInput.test.ts) — có trong lượt 84 file
- [src/desktop/renderer/autoCreateStartError.test.ts](src/desktop/renderer/autoCreateStartError.test.ts) — có trong lượt 84 file

### BUG-021 — Snapshot công khai làm lộ dữ liệu hoặc cho sửa settings qua tham chiếu

**Triệu chứng**

URL riêng, dữ liệu account/proxy và chuỗi legacy từng đi thẳng ra status. Đối tượng settings trả ra có thể còn tham chiếu tới nội bộ.

**Hợp đồng chống tái phát đã ghi nhận**

Tạo projection độc lập, che dữ liệu riêng tư, chuẩn hóa evidence và thời gian. Người nhận sửa snapshot không được đổi settings nội bộ. Alias dùng cho điều khiển vẫn phải khớp run.

**Nguồn bằng chứng**

AUTO_CREATE_FINAL_AUDIT.md · FA08

**Trạng thái**

VERIFIED_OFFLINE trong phạm vi suite được chọn. Không suy ra đã xác minh binary đang chạy hoặc mọi biến thể ngoài test.

**Regression liên quan**



- [src/core/autoCreateFreshStart.test.ts](src/core/autoCreateFreshStart.test.ts) — có trong lượt 84 file
- [src/core/autoCreateStopSafety.test.ts](src/core/autoCreateStopSafety.test.ts) — có trong lượt 84 file
- [src/utils/autoCreateDiagnostics.test.ts](src/utils/autoCreateDiagnostics.test.ts) — có trong lượt 84 file

### BUG-022 — operationId dạng token bị lộ qua status dù qua kiểm tra cú pháp

**Triệu chứng**

operationId legacy chỉ chứa ký tự hợp lệ vẫn có thể mang dữ liệu nhạy cảm và lọt ra trạng thái công khai.

**Hợp đồng chống tái phát đã ghi nhận**

Dùng định danh công khai đã biến đổi theo cơ chế hiện hành. Không trả nguyên operationId nội bộ ra snapshot. Storage nội bộ và khóa giao diện vẫn phải nhất quán theo mục đích riêng.

**Nguồn bằng chứng**

AUTO_CREATE_FINAL_AUDIT.md · FA10

**Trạng thái**

VERIFIED_OFFLINE trong phạm vi suite được chọn. Không suy ra đã xác minh binary đang chạy hoặc mọi biến thể ngoài test.

**Regression liên quan**



- [src/core/autoCreateStopSafety.test.ts](src/core/autoCreateStopSafety.test.ts) — có trong lượt 84 file
- [src/core/autoCreateFreshStart.test.ts](src/core/autoCreateFreshStart.test.ts) — có trong lượt 84 file

### BUG-023 — Log mất giai đoạn lỗi lưu tài khoản sau thành công

**Triệu chứng**

Allowlist thiếu success_account_save_failed nên lỗi lưu tài khoản không xuất hiện với đúng stage.

**Hợp đồng chống tái phát đã ghi nhận**

Giữ stage success_account_save_failed trong JSONL, console và sink, đồng thời bảo toàn lọc trường nhạy cảm. Lỗi sink hoặc exception giả không được làm sai luồng nghiệp vụ.

**Nguồn bằng chứng**

AUTO_CREATE_FINAL_AUDIT.md · FA07

**Trạng thái**

VERIFIED_OFFLINE trong phạm vi suite được chọn. Không suy ra đã xác minh binary đang chạy hoặc mọi biến thể ngoài test.

**Regression liên quan**



- [src/logger.test.ts](src/logger.test.ts) — có trong lượt 84 file
- [src/utils/autoCreateStopLog.test.ts](src/utils/autoCreateStopLog.test.ts) — có trong lượt 84 file

### BUG-024 — Hủy handoff giữ cờ reservation và chặn job độc lập tiếp theo

**Triệu chứng**

Trong extension checkout của Uzebekistan, hủy handoff đã có reservation rồi bắt đầu job khác vẫn bị cờ dùng chung chặn.

**Hợp đồng chống tái phát đã ghi nhận**

Chỉ nhả cờ sau teardown handoff, giữ receipt cũ, cho job độc lập tiếp theo chạy và ngăn job đã hủy điều hướng lại.

**Nguồn bằng chứng**

AUTO_CREATE_FINAL_AUDIT.md · FA03, AUTO_CREATE_PHASE_4_REPORT.md · bộ Uzebekistan

**Trạng thái**

HISTORICAL_REPORTED — chưa có file test ánh xạ trong lượt 84 file. Không suy ra đã xác minh binary đang chạy hoặc mọi biến thể ngoài test.

**Coverage còn thiếu**

chưa ánh xạ file test Uzebekistan thực sự được chạy trong lượt hiện tại. Báo cáo lịch sử không được chuyển thành PASS hiện tại.


### BUG-025 — Stop giữ slot Nối thiếu ID và chặn Start

**Triệu chứng và cách tái hiện** (UR-001, UR-003, BUG-014 đến BUG-016)

Ngày 23/12/2026, sau khi Nối báo `noi_proxy_request_failed`, slot ở `CLEANUP_PENDING` với `CREATE_MAY_HAVE_RUN`, tài khoản `discarded_exhausted`, chưa có tên hay ID profile. Người dùng bấm Stop, rồi Start báo `AC_START_NOI_RECONCILE` và giữ input. Thử lại bằng fixture `failedUnboundCreate()` trong [autoCreateProductionRecovery.test.ts](src/core/autoCreateProductionRecovery.test.ts).

**Nguyên nhân và thay đổi**

Trước sửa, `retireStoppedRuntime()` trong [autoCreateSupervisor.ts](src/core/autoCreateSupervisor.ts) chỉ xét profile có tên và ID. Stop chuyển sang `owner-reconciliation`, còn Start chặn Create chưa xác định. Sau sửa, Stop chờ tác vụ kết thúc, kiểm tra đúng intent `NOI_PROXY_FAILURE_STOP`, lưu chứng cứ vào `auto-create-history` và đối chiếu lease, completion cùng callback muộn trước khi gỡ slot đủ điều kiện. Registry vẫn giữ generation để phân biệt batch. Không gửi lệnh đóng profile thiếu ID và không tự phát lại Create.

**Hồi quy và giới hạn**

- Bấm Stop đồng thời hai lần phải cho một bản lịch sử, `complete`, 0 slot sau khi mở lại và Start mới thành công. Sai intent, lease còn hoạt động, completion chờ, Create về muộn, lỗi đọc, ghi hoặc lưu lịch sử phải giữ bằng chứng. Create đang dở chưa có kết luận vẫn phải đối soát.
- Chạy lại bằng `node --import tsx --test src/core/autoCreateProductionRecovery.test.ts`. Xem [lỗi trước sửa](work/stop-unbound-20261223/red.log), [kiểm tra bản sao](work/stop-unbound-20261223/replay.log) và [kết quả 105 tệp](work/stop-unbound-20261223/final.log). Lượt ngày 23/12 đạt 1.268 PASS, 0 FAIL, 0 SKIP. Lệnh build và lịch sử sửa mock ở nhật ký cuối sổ ngày 23/12.
- **VERIFIED_OFFLINE** cho trường hợp trên. Cần kiểm tra Stop rồi Start trên Operator đã nạp bản mới và đối chiếu phiên Native. Chưa xác nhận mọi trường hợp UR-001 hoặc profile từ xa đã đóng.

### BUG-026 — Auto Create bỏ qua Try dots for free khi ô soạn tin chưa tải

**Triệu chứng và nguyên nhân** (UR-014, BUG-015, BUG-017)

Người dùng thấy nút sau đăng nhập nhưng không thấy luồng Ctrl+Shift+9. Tái hiện trong Chrome ngoại tuyến khi trang có nút tài khoản, đúng một nút Try dots for free khả dụng, chưa có ô soạn tin. Hàm nhận diện gói thấy nút, nhưng detectState() trả unknown trước khi finishLoggedIn() có thể gửi yêu cầu. [Test trước sửa](work/stop-unbound-20261223/dots-fix/red.log) xác nhận biến thể này. Chưa có bản ghi DOM của phiên thật.

**Hành vi sau sửa và kiểm tra**

[Login Helper](extensions/chatgpt-login-helper/content.js) nhận nhãn chính xác trên nút gói của Auto Create khi có nút tài khoản và đúng trang được hỗ trợ. Xác minh lại trạng thái, vật cản và nút trước khi gửi. Không được gửi chỉ vì thấy quảng cáo, khi còn form đăng nhập, MFA, mất quyền, nút trùng, ẩn hay bị vô hiệu hóa. ACK không khớp không được báo thành công.

Chạy `node --import tsx --test src/chatgptDotsOffer.test.ts` với [18 biến thể DOM](src/chatgptDotsOffer.test.ts), kiểm tra đúng một yêu cầu ở ca hợp lệ bằng bên nhận giả. [Kết quả sau sửa](work/stop-unbound-20261223/followup/dots.log). VERIFIED_OFFLINE cho khâu gửi yêu cầu, chưa xác minh extension nhận thật hoặc kết quả cuối.

### BUG-027 — EPIPE trong tiến trình chính khi ghi log sau restart

**Triệu chứng và nguyên nhân** (UR-013, UR-014)

Operator 16268 do phiên lệnh tạm mở với stdout kế thừa. Khi đầu đọc đóng, Logger.appendRecord vẫn gọi console.log sau khi ghi tệp và chuyển tới UI. Hộp thoại thực tế báo EPIPE tại out/main/main.js dòng 6171 trên bản cũ. Windows listener có thể lặp lỗi dù không chạy batch.

**Hợp đồng và kiểm tra hồi quy**

[Logger](src/utils/logger.ts) bỏ bước in console khi chạy Electron. File, UI, thứ tự ghi, lỗi lưu và console CLI vẫn giữ nguyên. [Test](src/logger.test.ts) giả lập EPIPE ở console, kiểm tra hai loại logger và CLI. Chạy node --import tsx --test src/logger.test.ts. Khi mở từ tiến trình ngắn hạn dùng detached với stdio ignore như [launcher](work/epipe-20261223/relaunch.mjs), giữ nguyên hai cờ Companion và Safety. Kiểm tra cửa sổ sau khi launcher thoát và listener ghi sự kiện mới.

### BUG-028 — Profile 11381 có tín hiệu Success nhưng chưa Stop

**PARTIALLY_FIXED · UR-007 · 23/12/2026 · giờ Việt Nam**

Người dùng báo profile 11381 đã hiện Success nhưng còn mở. Đã đối chiếu cùng profileId trong registry và nhật ký 2026-12-23T12-32-07-823Z-auto-create.jsonl (generation 3, slot 7, bản main 3BE3446D). Không lưu thông tin tài khoản vào sổ.

| Giờ | Bằng chứng |
| --- | --- |
| 19:46:44.558 | Dòng 17845 ghi login_completed. |
| 19:46:44.844 | Dòng 17864–17865 cho thấy supervisor nhận kết quả unknown, reasonCode failed, chuyển LOGIN_PENDING sang LOGIN_UNCONFIRMED. Control store đã commit kết quả unknown. |
| 19:46:58.375 | Dòng 18444 ghi login_manual_action. |
| 19:49:20.767 | Dòng 22306 ghi success_payment_observed, status started. Hai bản ghi Stop lúc 19:49:27 thuộc profile khác. |
| 19:53:33 | Sau hơn 4 phút, slot vẫn reserved, needsReview, không có workflowLeaseId hay closeIntentId. Chưa thấy success_wait_started, success_stop_started hoặc profile-stop của 11381. |

**Điểm nghẽn và giới hạn kết luận**

[chatgptLoginBatchService.ts](src/core/chatgptLoginBatchService.ts) ghi nhận sự kiện trước khi kiểm tra điều kiện chuyển tiếp. deliverPaymentSuccess yêu cầu xác nhận workflow của đúng lần chạy. [autoCreateProduction.ts](src/core/autoCreateProduction.ts) còn kiểm tra quyền xử lý của lần chạy trong schedulePaymentSuccess. Chưa thấy đi vào finalizeAutoCreatePaymentSuccess ở [autoCreatePaymentSuccess.ts](src/core/autoCreatePaymentSuccess.ts), nơi ghi success_wait_started trước khi chờ 30 giây. Chuỗi bằng chứng dừng trước khi lập lệnh Stop. Chưa xác định nhánh nào đã chặn tín hiệu, tại sao completion ban đầu là unknown, hoặc kết quả đã được lưu bền vững chưa. Không kết luận Stop UI hay lưu tệp thất bại.

**Kết quả kiểm tra ngoại tuyến ngày 23/12**

Đã tái hiện lỗi giữ vĩnh viễn lần xác nhận owner thất bại và mất tín hiệu chờ. [Batch](src/core/chatgptLoginBatchService.ts) giữ thông báo trong phiên, chỉ thử xác nhận lại khi có yêu cầu prepare độc lập từ bridge. Khi thành công chuyển tiếp một lần. [Logger](src/utils/logger.ts) lọc bốn mã cảnh báo mới. [Supervisor](src/core/autoCreateSupervisor.ts) bảo vệ trạng thái đã tiến khi completion unknown đến muộn, ghi lý do cần xem xét khi chưa có bằng chứng, và khôi phục bước lập intent từ terminal_success bền vững khớp owner, profile, lease và revision. Không đóng từ thông báo đơn lẻ.

Bổ sung 10 ca trong [handoff](src/core/autoCreateSuccessHandoff.test.ts), [lifecycle](src/core/autoCreateSuccessLifecycle.test.ts), [log](src/utils/autoCreateStopLog.test.ts). Bao gồm thất bại rồi xác nhận lại, đảo thứ tự, hủy phiên, workflow đang hoạt động, đã kết thúc hoặc đang cleanup, thiếu hoặc lệch lease, và chống lập intent trùng. Snapshot ở work/incident-11381-20261223/event và lifecycle. Diff đã rà trong work/incident-11381-20261223/round2. Chạy node --import tsx --test --test-concurrency=3 với [18 file](work/incident-11381-20261223/round2/suite.txt), [314 PASS, 0 FAIL, 0 SKIP](work/incident-11381-20261223/round2/final.log). npm.cmd run typecheck, node --import tsx work/incident-11381-20261223/round2/build-main.ts và node --check cho main/main.js trong thư mục đó cùng Helper content.js đều đạt. Không thay bản đang chạy hoặc restart.

Chưa chứng minh nguyên nhân ban đầu của 11381. Không thấy lease hoặc receipt cùng operation khi đọc control store. Chưa chứng minh kết quả đã lưu. Không có prepare mới thì thông báo vẫn chờ, không tự cấp quyền. Cần đối chiếu bằng chứng của workflowCallbacks và prepareFinalizationOwner trong phiên được phép kiểm thử, không dùng email hay tên đơn lẻ làm bằng chứng.

### BUG-028 — 11411, ngày 23/12/2026, PARTIALLY_FIXED

Generation 5, slot 9. [Log](logs/2026-12-23T13-20-01-873Z-auto-create.jsonl) dòng 17137 và 17275 ghi nhận missing_callback rồi LOGIN_UNCONFIRMED (payment_confirmation). Dòng 22606–22607 lúc 20:46:12 giờ Việt Nam ghi success_payment_observed và success_waiting_for_owner. Không thấy xác nhận lưu. Dòng 23095–23106 ghi nhận slot_expired/slot_deadline lúc 20:55:17, yêu cầu Stop lúc 20:55:19, SLOT_RELEASED 20:55:25, stop_ui_stopped 20:55:30, sau đó INVENTORY_UNKNOWN CANCELLED và close_unconfirmed. expireOwnedSlot dùng tuổi slot 20 phút. Không suy ra trạng thái lưu từ việc cửa sổ đóng.

ROOT_CAUSES / INVARIANTS. Notification nằm trong bộ nhớ chờ prepare độc lập. Trước sửa không có giới hạn thời gian báo review. Không đủ bằng chứng kết luận vì sao không nhận được prepare. Không tự cấp lease, không suy ra đã lưu, không thay đổi hạn slot. Giới hạn chờ 15 giây là lựa chọn cảnh báo của bản sửa. Khi listener dừng sớm cũng báo review nếu chưa abort. Callback qua quickCreateService và production, reviewUnboundSuccess chỉ cập nhật review đang tồn tại của đúng attempt Nối LOGIN_UNCONFIRMED, trước khi có lease hoặc lệnh đóng. UI ưu tiên lý do mới hơn evidence cũ. Xác nhận độc lập đến muộn vẫn được xử lý. Ngoài nhánh này có thể chỉ có log. Crash trước khi ghi review vẫn có thể mất pending, review không phải journal để tự phát lại.
FILES_CHANGED / TESTS_ADDED. src/core/autoCreateSuccessHandoff.test.ts, src/core/chatgptLoginBatchService.ts, src/desktop/renderer/pages/AutoCreate.tsx, src/core/autoCreateProduction.ts, src/core/autoCreateRegistry.ts, src/utils/autoCreateStopLog.test.ts, src/core/autoCreateSuccessLifecycle.test.ts, src/core/autoCreateSupervisor.ts, src/core/autoCreateTypes.ts, src/autoCreateUi.test.ts, src/utils/logger.ts, src/core/quickCreateService.ts. Kiểm tra timer, trùng lặp, hủy, callback muộn, lỗi ghi, thay owner, đọc lại registry, UI và lọc log. Snapshot và diff tại work/incident-11411-20261223/integration và handoff. Test đỏ ban đầu trong red.log, lần đầu tích hợp lỗi fixture thiếu noiRequestId và kiểu profileName, đã hiệu chỉnh dữ liệu test.
TEST_COMMANDS / TEST_RESULTS. node --import tsx --test --test-concurrency=3 với 75 file trong [suite.txt](work/incident-11411-20261223/integration/suite.txt). [Kết quả](work/incident-11411-20261223/integration/regression.log) pass 1098, fail 0, cancelled 0, skipped 0, exit 0. npm.cmd run typecheck exit 0. node --check content.js, input_diagnostic.js exit [0, 0]. Không build, restart, chạy profile hay sửa dữ liệu thật.
NEXT_EXACT_ACTION. Đối chiếu vòng đời prepare trong chatgptLoginBatchService.ts, workflowCallbacks trong autoCreateProduction.ts và autoCreateSuccessHandoff.test.ts với bằng chứng độc lập cho đúng attempt. Cần kiểm tra live có cho phép trước khi kết luận hết lỗi. Không xác nhận kết quả 11411 đã lưu.

### BUG-029 — Profile 11392 hiển thị Try dots for free, không có callback kết thúc

**OPEN · 23/12/2026 · giờ Việt Nam · liên quan BUG-026**

Nhật ký 2026-12-23T12-32-07-823Z-auto-create.jsonl, generation 3, slot 9. Helper kết nối lúc 19:55:03.689 (27026), báo đã gửi TOTP lúc 19:55:27.467 (27109). Lúc 19:58:01.030 (28348) slot chuyển từ LOGIN_PENDING sang STALE_ISOLATED với missing_callback. Chưa thấy login_completed, offer_unconfirmed, login_manual_action hoặc bằng chứng đợi ACK. Tín hiệu gửi TOTP không chứng minh trang đã chấp nhận. Không đồng nhất lỗi này với BUG-028.

Helper 0.1.211 trên đĩa trùng nguồn. Console do người dùng cung cấp có ba snapshot cùng tài liệu và phiên. Lúc 19:57:12.390 chưa thấy nút trong 15 controls. Lúc 20:00:58.980 có đúng một button Try dots for free được render và không disabled, cũng được liệt kê trong candidateControls. Hai lần ghi không phải hai nút. Chưa thể định thời điểm nút hiện so với deadline 19:58:01. SAF báo No pending command tại một thời điểm, chưa thấy lỗi Extension context invalidated. Cảnh báo chính sách script chưa chứng minh liên quan. Không lưu nội dung Console vào dự án.

Người dùng không refresh thủ công, thấy trang tự tải lại nhiều lần và nút xuất hiện sau khi tải xong. Cả ba snapshot cùng tài liệu bắt đầu 19:57:09.084. Helper có watchdog sau 30 giây URL và trạng thái đứng yên, tối đa ba lần mỗi bộ đếm theo job và origin trong sessionStorage. Còn có tải lại sau áp dụng proxy và rotation. Chưa xác định nhánh gây ra các lần tải lại này.

BUG-029 OPEN. Đã tái hiện lỗi thiếu chẩn đoán và bổ sung ba test. src/core/chatgptLoginBatchService.ts và src/utils/logger.ts ghi login_reload_planned_1..3 cho state/unknown, lọc trùng theo nonce và stage. Có thể hủy trước khi reload hoặc mất tín hiệu. extensions/chatgpt-login-helper/input_diagnostic.js chỉ thêm navigationType từ danh sách cố định, không sao chép URL hay dữ liệu server. Không suy ra tác nhân chỉ từ loại điều hướng.

Chạy node --import tsx --test --test-concurrency=3 với [21 file](work/incident-11392-20261223/refresh/suite.txt). [Kết quả](work/incident-11392-20261223/refresh/suite.log) pass 341, fail 0, cancelled 0, skipped 0. Mã thoát suite, npm.cmd run typecheck và node --check cho input_diagnostic.js, content.js lần lượt là [0, 0, 0, 0]. Snapshot và diff ở work/incident-11392-20261223/refresh. Không build, triển khai, restart hoặc thay đổi deadline, logic đăng nhập hay reload. Chưa xác minh live. NEXT_EXACT_ACTION đối chiếu login_reload_planned_* từ autoCreateLoginDiagnosticStage với navigationType và startedAt trong buildSnapshot của tài liệu kế tiếp khi có phiên được phép kiểm tra, so với scheduleNoiLoginDeadlines trong src/core/autoCreateSupervisor.ts. Kiểm tra src/chatgptLoginUrlWatchdog.test.ts và src/core/autoCreateNoiLoginDeadline.test.ts trước khi đổi hành vi.


#### BUG-029 — 11435 · 23/12/2026 · OPEN

Log 2026-12-23T14-39-23-039Z-auto-create.jsonl, giờ Việt Nam. Cùng profileId và tên ở 7495, 8082, 8824, 9397 và 11028. Ba thông báo dự kiến reload đến trước khi slot 6 generation 1 bị cách ly lúc 21:45:55.079 (9764). Lúc 21:48:46.600 xuất hiện login_manual_action (11028). Dòng 11036–11037 ghi payment_confirmation và chuyển STALE_ISOLATED sang LOGIN_UNCONFIRMED. Không kết luận callback mất vĩnh viễn. Không suy ra ai mở giao diện thanh toán hay việc bàn giao tự động đã xảy ra.

Chạy node work/incident-11435/dom/probe.mjs. Chrome offline ở 612 và 1280 px với nút ưu đãi và ô soạn tin. detectState trả unknown khi nút tài khoản ẩn hoặc thiếu. Khi nút tài khoản hiển thị thì trả logged_in. Đổi chiều rộng đơn thuần không gây lỗi trong fixture. Đây là biến thể giả lập, chưa xác định cây DOM thật. bridge_ok và kế hoạch reload không xác nhận ACK bàn giao. Không nới điều kiện xác nhận đăng nhập.

Chạy node --import tsx --test với [danh sách](work/incident-11435/suite.txt). [Kết quả](work/incident-11435/suite.log) pass 39, fail 0, cancelled 0, skipped 0, exit 0. Kiểm tra deadline 180 giây, đúng hạn, muộn, trùng và unknown muộn. Mô phỏng kết quả đã phân loại, không mô phỏng thanh toán thật. [Thử DOM](work/incident-11435/dom/probe.log). Chỉ thêm fixture và tài liệu. Không thay đổi production, build, restart hoặc tác động phiên thật.
NEXT_EXACT_ACTION đối chiếu detectState trong extensions/chatgpt-login-helper/content.js và probe.mjs với bằng chứng hiển thị nút tài khoản, ô soạn tin, trạng thái chờ và mốc điều hướng của cùng tài liệu trước hạn. Không thu thập nội dung trang, URL hoặc token.

## 4. Audit hợp đồng Stop và profile đóng hiện hành

Nguồn đối chiếu gồm [audit yêu cầu](work/ledger/user-requirements-audit.md) và [audit source/test Stop–close](work/ledger/stop-close-contract-audit.md). Bảng sau là kết quả đọc source/test, chưa phải kiểm chứng live. Số dòng là tại thời điểm audit, có thể dịch chuyển sau sửa, ưu tiên symbol và source mới.

| Hạng mục | Bằng chứng | Trạng thái so với yêu cầu |
| --- | --- | --- |
| Stop production | `createAutoCreateProductionSupervisor`, `src/core/autoCreateProduction.ts:629–669` dùng registry bền, bật `discardClosedProfiles` nhưng không bật `sessionOnly` hay `finishSessionStop`, `stopOnce`, `src/core/autoCreateSupervisor.ts:2388–2540` giữ owner/detached và trả `owner-reconciliation`. | **UR-001 CHƯA ĐẠT** theo wiring đã đọc. |
| IPC Stop | `auto-create:stop`, `src/desktop/ipc.ts:643–670` giữ supervisor khi `stopIncomplete`, không có cleanup độc lập xóa runtime registry trong đoạn được xét. | Không chứng minh Stop sẵn sàng batch mới. |
| Fixture sessionOnly | `autoCreateStopSafety.test.ts:1090–1098` bật `sessionOnly` trực tiếp, không đại diện wiring production, nhánh sessionOnly vẫn có drain và điều kiện incomplete. | Bật một flag hoặc PASS fixture không đủ sửa UR-001. |
| Profile đã đóng | `discardClosedOwner`, `autoCreateSupervisor.ts:665–703`: exact owner → hủy runtime → CLOSE_OBSERVED → release → bỏ row → SLOT_RELEASED. `forgetClosedRuntime:551–592`, `stripClosedOwner:534–548` dọn đúng identity. | **UR-002 PARTIAL**, có bằng chứng local và fencing. |
| Native pending | `finishClosedProfileResources`, `autoCreateProduction.ts:260–269`, `discardClosedProfile:640–657`: release Native chạy nền, local cleanup vẫn được đợi. | Native treo không chặn local, chưa chứng minh phiên remote đã thu hồi. |
| Lỗi ghi local | `releaseClosedResources`, `discardClosedOwner` có thể giữ CLOSE_OBSERVED khi ghi lỗi. | Chưa được báo registry sạch nếu chưa ghi được, cần test failure/recovery và trạng thái UI đúng. |

### Kết quả kiểm tra bổ sung

Ba file `autoCreateClosedResources.test.ts`, `autoCreateClosedDiscard.test.ts`, `autoCreateStopSafety.test.ts`: **89 PASS / 0 FAIL / 0 SKIP / 0 CANCELLED**, exit 0, chạy bằng `node --import tsx --test` theo audit. Không cộng 89 vào 1.140 vì các file giao nhau. 89 test chứng minh semantics hiện hành, không chứng minh UR-001 đạt.

### Test cũ có xung đột hoặc giới hạn cần giữ rõ

- `autoCreateStopSafety.test.ts:840–858`: cooperative Stop kỳ vọng còn một reserved slot, đây là policy cũ, không phải yêu cầu mới.
- Cùng file `:940–954`: detached evidence chỉ được coi phù hợp yêu cầu mới khi tách khỏi runtime và không chặn batch mới.
- Cùng file `:782–817`: worker không dừng khiến Start/Resume bị STOP_UNCONFIRMED, xung đột mục tiêu Stop tuyệt đối. Cần fencing worker cũ và kiểm tra mutation, không đơn giản xóa assertion.
- `autoCreateClosedDiscard.test.ts:93–111`: giữ owner khi lỗi ghi local khác với Native remote treo, phải mô tả đúng failure boundary.

### Ma trận nghiệm thu còn cần bổ sung

| Trường hợp | Quan sát bắt buộc | Liên quan |
| --- | --- | --- |
| Stop qua production factory và IPC, chín slot ở các checkpoint, browser còn mở | Không tự bật sessionOnly trong fixture, runtime slots/reservation/lease/queue/registry đúng đích được thu hồi, supervisor mới nhận batch mới. | UR-001/003/004/005 |
| Worker bỏ qua abort, callback cũ sau Start mới | Không sửa owner mới, không làm sống lại slot cũ, không gửi side effect bằng quyền cũ. | BUG-004/015/016/019 |
| Native never-settle/reject, mất ACK sau revoke, revoke lặp | Local progress không bị giữ, fake receiver chứng minh remote revocation riêng, không release replacement session khác operation/generation. | UR-002/004, BUG-001/005 |
| Inventory có process ngoài batch, PID tái sử dụng | Chỉ xử lý process đúng ownership, không dùng PID đơn lẻ hoặc bảng lỗi làm bằng chứng closed. | BUG-006/007/008 |
| Storage lỗi trước/sau intent, receipt, lease hoặc registry delete | Khởi tạo lại từ serialized state, không báo đã sạch giả, không mất output đã lưu. | UR-003/008, BUG-012/016 |
| Close bởi success, fail, đóng tay hoặc crash, không còn task theo dõi | Dọn đúng profile, các owner còn lại tiếp tục, completion/cleanup race không tái chiếm slot. | UR-002/005/009 |
| Quan sát đóng tới SLOT_RELEASED và admission kế tiếp | Lịch event cố định, timestamp từng mốc, số đo latency, không tự đặt SLA hoặc thêm sleep che race. | UR-002/005/009 |
| Build đã chạy và nguồn hiện hành khác nhau | Báo artifact/build identity riêng, không dùng source/test PASS để khẳng định bản đang mở đã vá. | UR-013 |

Chưa kiểm chứng live, latency thực, mọi registry phụ và thu hồi native process/session tuyệt đối. Việc tạo ledger này không triển khai bản vá hay thay đổi policy runtime.

## 5. Checklist cho mỗi lần sửa

### Trước sửa

- Đọc yêu cầu người dùng mới nhất, tài liệu này, AGENTS áp dụng và progress.
- Xác định BUG/UR bị tác động, ghi hành vi đích và dữ liệu phải bảo toàn.
- Kiểm tra trạng thái workspace, tạo baseline/diff phù hợp, không ghi đè thay đổi đồng thời.
- Tái hiện bằng test hoặc trace hiện hành, ghi rõ khi chỉ có báo cáo lịch sử.
- Đối chiếu test hiện có với yêu cầu mới, không giữ nguyên assertion sai chỉ vì trước đây đã PASS.

### Sau sửa

- Chạy regression trực tiếp cùng các đường có chung owner, cleanup, storage, scheduler và IPC.
- Kiểm tra positive/negative, duplicate/late callback, restart, lỗi ghi và Native pending tại ranh giới bị ảnh hưởng.
- Với UR-001/UR-002, kiểm tra trạng thái receiver và registry/slot thực tế, không chỉ số mock Promise hoặc lời gọi cleanup.
- Ghi từng lệnh, danh sách file, PASS/FAIL/SKIP/CANCELLED và dependency thiếu. Không cộng các nhóm trùng nhau.
- Chạy typecheck/syntax/build phù hợp, review diff, đảm bảo không làm yếu test để lấy màu xanh.
- Ghi rõ source đã sửa, build đã tạo, đã triển khai hay chưa, và live đã kiểm chứng hay chưa.
- Cập nhật mục BUG/UR liên quan và AUTO_CREATE_FIX_PROGRESS.md, lỗi mới có ID mới, không đổi số ID lịch sử.

## 6. Cách thêm mục và duy trì coverage

Mỗi mục mới cần ghi đầy đủ ID ổn định, triệu chứng, điều kiện tái hiện, root cause có bằng chứng hoặc ghi chưa xác định, hợp đồng chống tái phát, nguồn, file test tồn tại, trạng thái trước/sau, lượt kiểm thử, giới hạn, yêu cầu người dùng liên quan. Không dùng số dòng cũ như bằng chứng duy nhất.

Nếu một test đã đổi tên hoặc chuyển file, cập nhật đường dẫn và lịch sử thay đổi. Nếu module thiếu, đánh dấu chưa chạy, không ghi PASS. Nếu yêu cầu thay đổi, lưu mô tả lịch sử và ghi rõ hợp đồng thay thế. Chỉ đánh dấu sửa xác nhận trong phạm vi thực sự có bằng chứng, không hứa lỗi sẽ không bao giờ tái diễn.


## 7. Lệnh chạy lại regression offline

Chạy PowerShell tại gốc dự án, nơi có package.json và node_modules đã được cài. Bộ 84 file dưới đây tái lập phạm vi baseline được ghi trong sổ. Khi sửa phạm vi khác, bổ sung test tương ứng. Các assertion về Stop phải được đối chiếu UR-001/UR-002 trước khi dùng kết quả để nghiệm thu.

### Kiểm tra nhanh cleanup và Stop

```powershell
& node.exe --import tsx --test src/core/autoCreateClosedResources.test.ts src/core/autoCreateClosedDiscard.test.ts src/core/autoCreateStopSafety.test.ts
if ($LASTEXITCODE -ne 0) { throw "Regression cleanup/Stop thất bại" }
```

Ba file trên nằm trong bộ 84 file. Kết quả 89 test của chúng không được cộng thêm vào tổng 1.140 test.

### Chạy lại bộ 84 file và typecheck

```powershell
$testFiles = @(
    'src/autoCreateUi.test.ts'
    'src/autoCreateWorkflowEvent.test.ts'
    'src/chatgptLoginLaunchGate.test.ts'
    'src/core/autoCreateBatchDrain.test.ts'
    'src/core/autoCreateCapabilities.test.ts'
    'src/core/autoCreateCapacitySafety.test.ts'
    'src/core/autoCreateCleanupJournalIdentity.test.ts'
    'src/core/autoCreateCleanupJournalProgress.test.ts'
    'src/core/autoCreateCleanupJournalRecovery.test.ts'
    'src/core/autoCreateClosedDiscard.test.ts'
    'src/core/autoCreateClosedResources.test.ts'
    'src/core/autoCreateCompletionCleanupRace.test.ts'
    'src/core/autoCreateControlStore.test.ts'
    'src/core/autoCreateDeadlineObservation.test.ts'
    'src/core/autoCreateDeadlineRetry.test.ts'
    'src/core/autoCreateDetachedRegistry.test.ts'
    'src/core/autoCreateEvidence.test.ts'
    'src/core/autoCreateEvidenceStorage.test.ts'
    'src/core/autoCreateFinalNine.test.ts'
    'src/core/autoCreateFreshStart.test.ts'
    'src/core/autoCreateLoginDrain.test.ts'
    'src/core/autoCreateLoginReceiptStore.test.ts'
    'src/core/autoCreateNineProcesses.test.ts'
    'src/core/autoCreateNoiCancel.test.ts'
    'src/core/autoCreateNoiClosedObservation.test.ts'
    'src/core/autoCreateNoiDetachedStart.test.ts'
    'src/core/autoCreateNoiLoginDeadline.test.ts'
    'src/core/autoCreateNoiPipeline.test.ts'
    'src/core/autoCreateNoiPlacementSafety.test.ts'
    'src/core/autoCreateNoiProductionBridge.test.ts'
    'src/core/autoCreateNoiRegistry.test.ts'
    'src/core/autoCreateNoiReviewCleanup.test.ts'
    'src/core/autoCreateNoiReviewSchema.test.ts'
    'src/core/autoCreateNoiSchedulerProgress.test.ts'
    'src/core/autoCreateNoiSessionRelease.test.ts'
    'src/core/autoCreatePaymentSuccess.test.ts'
    'src/core/autoCreatePendingLifecycle.test.ts'
    'src/core/autoCreateProcessBatch.test.ts'
    'src/core/autoCreateProcessOwnership.test.ts'
    'src/core/autoCreateProductionConfirmation.test.ts'
    'src/core/autoCreateProductionProcess.test.ts'
    'src/core/autoCreateProductionRecovery.test.ts'
    'src/core/autoCreateProductionStopClaim.test.ts'
    'src/core/autoCreateProfileCleanup.test.ts'
    'src/core/autoCreateProfilePolicy.test.ts'
    'src/core/autoCreateProxyPool.test.ts'
    'src/core/autoCreateState.test.ts'
    'src/core/autoCreateStopSafety.test.ts'
    'src/core/autoCreateSuccessCleanupStore.test.ts'
    'src/core/autoCreateSuccessHandoff.test.ts'
    'src/core/autoCreateSuccessLifecycle.test.ts'
    'src/core/autoCreateSuccessWatcher.test.ts'
    'src/core/autoCreateSupervisor.test.ts'
    'src/core/autoCreateSupervisorP5.test.ts'
    'src/core/autoCreateTiming.test.ts'
    'src/core/autoCreateTransport.test.ts'
    'src/core/autoCreateTransportRecovery.test.ts'
    'src/core/chatgptLoginUiHandoff.test.ts'
    'src/core/noiBootstrapStatus.test.ts'
    'src/core/noiBootstrapWorker.test.ts'
    'src/core/noiExtensionProxyBridge.test.ts'
    'src/core/noiPendingEvidence.test.ts'
    'src/core/noiPendingIntegration.test.ts'
    'src/core/noiProxyReadyWait.test.ts'
    'src/core/profileBrowserCdp.test.ts'
    'src/desktop/autoCreateIpcSession.test.ts'
    'src/desktop/autoCreateReset.test.ts'
    'src/desktop/noiClosedProfileRelease.test.ts'
    'src/desktop/noiCompanionDrain.test.ts'
    'src/desktop/noiNativeCapacity.test.ts'
    'src/desktop/noiNativeDrain.test.ts'
    'src/desktop/noiNativeSessionLifetime.test.ts'
    'src/desktop/noiNativeSessionRelease.test.ts'
    'src/desktop/renderer/autoCreateControls.test.ts'
    'src/desktop/renderer/autoCreatePendingCounts.test.ts'
    'src/desktop/renderer/autoCreateStartError.test.ts'
    'src/desktop/renderer/autoCreateStartInput.test.ts'
    'src/logger.test.ts'
    'src/noiRotationBinding.test.ts'
    'src/noiRotationIntegration.test.ts'
    'src/noiRotationReceipt.test.ts'
    'src/utils/autoCreateDiagnostics.test.ts'
    'src/utils/autoCreateStopLog.test.ts'
    'src/windowProfilePlacementLimits.test.ts'
)
$missingFiles = @($testFiles | Where-Object { -not (Test-Path -LiteralPath $_ -PathType Leaf) })
if ($missingFiles.Count -gt 0) { throw ("Thiếu file test. Cập nhật ledger trước khi chạy. " + ($missingFiles -join ", ")) }
& node.exe --import tsx --test @testFiles
if ($LASTEXITCODE -ne 0) { throw "Bộ regression thất bại" }
& npm.cmd run typecheck
if ($LASTEXITCODE -ne 0) { throw "Typecheck thất bại" }
```

Các lệnh này không build, restart Operator hoặc mở profile thật. BUG-024 vẫn cần ánh xạ bộ test của extension tương ứng. Khi test thất bại, ghi nguyên kết quả và nguyên nhân đã xác minh. Không xóa assertion hoặc bỏ test để giữ con số PASS.

## 8. Đối chiếu yêu cầu với mục lỗi

| Yêu cầu | Mục lỗi hoặc coverage liên quan | Điểm cần kiểm tra thêm |
| --- | --- | --- |
| UR-001 | BUG-001–008, BUG-014–019 | Production Stop, mọi registry runtime, process và phiên thực tế, Start batch mới và callback muộn. CHƯA ĐẠT. |
| UR-002 | BUG-001–007, BUG-011–012, BUG-016 | Thu hồi remote session/process và đo thời gian từ đóng profile đến lượt mới. PARTIAL. |
| UR-003 | BUG-003, BUG-012, BUG-014, BUG-016, BUG-018–019 | Tách graceful exit khỏi kill/crash và kiểm tra recovery từ state lưu bền. |
| UR-004 | BUG-001, BUG-005–006 | Local cleanup không đủ chứng minh receiver đã thu hồi phiên. |
| UR-005 | BUG-001, BUG-003, BUG-009, BUG-011, BUG-019, BUG-024 | Batch còn input tiếp tục cấp việc khi slot trống, không bị task hoặc lease cũ chặn. |
| UR-006 | windowProfilePlacementLimits.test.ts trong bộ 84 file | Test constraints cửa sổ chưa đủ chứng minh toàn luồng arrange 3x3 trong batch thật. |
| UR-007 | BUG-001, BUG-011–012, BUG-023, BUG-028 | Kiểm tra lưu kết quả và cleanup sau success, lỗi ghi không gây loop giữ slot vô hạn. |
| UR-008 | BUG-023 và contract lưu kết quả hiện hành | Bổ sung so sánh dữ liệu tổng hợp trước/sau theo format cũ, không dùng dữ liệu tài khoản thật. |
| UR-009 | BUG-001–007, BUG-011–012, BUG-016 | Đo latency cùng kiểm tra tính đúng đắn, duplicate side effect và owner isolation. |
| UR-010 | BUG-020 và các test bootstrap/transport | Kiểm tra capability thực tế của artifact khi có yêu cầu build/triển khai. |
| UR-011 | BUG-020 và test input trong renderer | Chỉ là cho phép nhập lại dữ liệu ở một lần restart, không tự suy thành policy xóa input. |
| UR-012 | `src/chatgptAutoCreateOfferGate.test.ts` và `src/chatgptLoginPointerSubmit.test.ts` | Memory tiếng Thái chờ nút sẵn sàng, xác minh lại trước khi bấm, chỉ thử lại một lần khi chắc chắn chưa gửi. Chờ dialog và lớp phủ biến mất ổn định 300 ms trước khi đọc offer. Kiểm tra đổi DOM, modal lạ, mất ACK, hủy và hết hạn. `node_modules/.bin/tsx.cmd --test src/chatgptAutoCreateOfferGate.test.ts src/chatgptLoginPointerSubmit.test.ts` đạt 32/32. Chromium offline với DOM mẫu đạt 14/14. Kiểm tra cú pháp content.js và kiểu riêng file test offer đạt. Chưa build hoặc kiểm thử trên profile thật. |
| UR-013 | Checklist build và triển khai | Chỉ thực hiện build/restart khi tác vụ hiện tại yêu cầu. |
| UR-014 | Toàn bộ ledger cùng AGENTS.md và README.md | Duy trì ID ổn định, bằng chứng thực tế và đường dẫn còn tồn tại. |
| UR-015 | Bộ regression offline cùng audit Stop/close | Ghi rõ phạm vi mock/fake và phần chưa kiểm chứng live. |

Các phép ánh xạ giúp chọn phạm vi kiểm tra. Chúng không tự xác nhận yêu cầu đã đạt.

## Kết quả tích hợp sau lượt sửa của 15 nhóm

**Chưa nghiệm thu toàn bộ.** 10 nhóm sửa mã ứng dụng, 1 nhóm bổ sung kiểm thử cách ly và 4 nhóm đối chiếu bằng chứng. Các kết quả dưới đây bổ sung cho trạng thái lịch sử ở trên.

| Nhóm | Mục liên quan | Kết quả và giới hạn |
|---|---|---|
| 01 | UR-001, BUG-014/018 | Stop từng bỏ qua lỗi đồng bộ hoặc Promise bị từ chối khi chờ tác vụ production kết thúc. Nay báo drain chưa hoàn tất và cho thử lại. Batch hỗn hợp chỉ dọn profile xác nhận đã dừng. Profile còn chạy hoặc không rõ trạng thái vẫn có thể chặn Start. |
| 02, 07 | UR-002/004, BUG-001/004/005 | Lỗi nhả một phiên từng ngắt vòng dọn. Gateway nay thử đủ các mục độc lập. Nếu lỗi xảy ra trước khi xóa thì receiver giả vẫn còn một mục. Test callback muộn bảo vệ slot thay thế chèn trực tiếp, chưa chứng minh cấp lượt thực tế hay thu hồi phiên phía companion. |
| 03 | UR-005/007/009, BUG-016 | Còn mở. Bộ xử lý chung chờ A nên B có sẵn hoặc đến muộn vẫn chờ sau 8 tick giả. Probe AB và late-B thất bại, BA và A-only-error đạt. Cả hai kết quả được ghi sau khi mở chặn A. Chưa thấy mất dữ liệu. Xem [báo cáo 03](work/batch-audit-15/fix/03/report.md). |
| 04 | UR-003, BUG-003/014/015 | Start từng bị chặn cả khi chưa có tác động Create. Cho lưu trữ bốn trạng thái trước Create khi không còn bằng chứng tác vụ, profile, lease hay kết quả chờ. Giữ chặn khi tác động chưa rõ. |
| 05 | UR-007/008, BUG-016 | Tệp hợp lệ không có LF cuối và tiền tố đang ghi có thể giống nhau ở cả hai lần đọc. 6/6 ca mô phỏng đạt. Chưa chứng minh writer thật để lộ mảnh ghi dở. Giữ nguyên định dạng. Xem [báo cáo 05](work/batch-audit-15/fix/05/report.md). |
| 06, 10, 11 | UR-010/011, BUG-019/020 | Ngăn Start cũ dùng hoặc xóa input mới sau Stop và bỏ snapshot muộn. Kiểm tra lại kết nối trước khi nhận việc kế tiếp. Giữ chính sách input sau preflight như cũ. |
| 08 | BUG-006/007/008 | Lệnh mơ hồ hoặc PID tái sử dụng với command không đọc được không đủ để khẳng định quyền sở hữu hoặc tách owner. |
| 09 | BUG-011 | Giới hạn chờ đọc completion, xử lý abort và bỏ kết quả quá hạn. Không khởi tạo đọc trùng khi lần trước còn treo. GoLogin vẫn có thể bỏ qua đối soát owner khác khi kho chưa sẵn sàng. |
| 12, 15 | BUG-012/016/017 | Nhận diện thêm hai mã manual. Kiểm tra lại sự kiện theo ID tại kho production. Khi có xung đột, chặn ghi đè sự kiện cách ly bằng ACK muộn. Không hoàn tác được tác động đã gửi. Coordinator kiểm tra lại owner khi lỗi nhả khóa, thử thêm một lần và báo lỗi nếu vẫn thất bại. |
| 13 | UR-006 | Tín hiệu sớm và kết quả cuối đều kiểm tra đúng handle và thời gian ổn định. Chưa kiểm tra bố cục trên cửa sổ thật. |
| 14 | BUG-024, UR-005 | Còn mở theo [log và phân tích 14](work/batch-audit-15/fix/14/review.md). Hủy toàn cục khi rảnh vẫn chặn job mới. Chưa có bằng chứng tác động lặp cùng job. Không sửa extension ngoài dự án. |

### Kiểm chứng tích hợp ngoại tuyến

Lượt đầu ghi nhận 7 mục lỗi, gồm một tiến trình test bị dừng khi chờ quá lâu. Việc kiểm tra xung đột bằng toàn bộ danh sách pending không tương thích với kho giả và việc so tham chiếu registry loại nhầm kết quả khi slot khác được dọn. Đã chuyển sang đọc riêng sự kiện khi adapter hỗ trợ và kiểm tra generation cùng danh tính owner. Giữ nguyên các assertion hồi quy. Chạy lại nhóm tập trung đạt 103/103.

Từ gốc dự án, chạy PowerShell theo danh sách [96 tệp](work/batch-audit-15/fix/integration.json).

~~~powershell
$files = (Get-Content work/batch-audit-15/fix/integration.json -Raw | ConvertFrom-Json) | Where-Object { $_ -like 'src/*' }
node --import tsx --test --test-timeout=25000 --test-concurrency=3 @files
node node_modules/typescript/bin/tsc --noEmit --pretty false
~~~

[Log cuối](work/batch-audit-15/fix/regression-final.log) ghi 1.202/1.202 đạt, không bỏ qua, không hủy. TypeScript trả mã 0. Phạm vi này không gồm probe ngoài src, không thay thế kiểm chứng Native thật, graceful shutdown, crash hoặc batch thật. Chưa build, restart hay chạy live.

### UR-013 — Build theo yêu cầu sau lượt tích hợp

Ngày 2026-12-23 18:05:02 theo đồng hồ máy, npm run build và npm run ui:build đều trả mã 0. Đã kiểm tra cú pháp mã supervisor trong dist, main, preload và JS renderer, đồng thời xác minh JS và CSS tham chiếu từ index.html có dữ liệu. Bundle main có thông báo giới hạn chờ đọc completion mới. SHA-256 của out/main/main.js là 78D503CE7F19941B0A3E73E3114DAF8E0AFF0ACEC34449E760FE97C1D66373A6. Vite cảnh báo JS renderer 770,58 kB vượt ngưỡng 500 kB. Xem [log TypeScript](work/batch-audit-15/fix/build-ts.log) và [log Electron](work/batch-audit-15/fix/build-ui.log). Chưa restart Operator, chưa chạy batch thật. Các giới hạn nghiệm thu phía trên vẫn còn hiệu lực.

## Đối chiếu build sau 15 lượt rà soát và 11 nhóm xử lý

**Chưa nghiệm thu toàn bộ.** Kiểm tra offline với dữ liệu giả. Không khởi động lại Operator, không chạy batch thật, không xác minh bản cài hay trạng thái máy chủ. Bản Electron out/main/main.js có SHA256 C2E1673F6A134FB554486445D6FF359D690C1CAAB0BBDCEA9D54490CCF825011.

| Yêu cầu | Kết luận và giới hạn |
|---|---|
| UR-001 | Đã sửa trường hợp Stop giữ slot chỉ vì profile còn mở hoặc chưa rõ trạng thái. Với 0, 1, 9 profile giả và ba trạng thái, cả 9 trường hợp đều về 0 slot và Start lại được. Lưu bằng chứng trước khi bỏ quyền quản lý. Chưa chứng minh mọi tiến trình đã thoát. Nếu Nối chưa xác nhận trả phiên thì Stop vẫn báo chưa hoàn tất. |
| UR-002, UR-004 | Tách dọn cục bộ khi đã đóng khỏi thao tác Native và thử lại có giới hạn. Lỗi tạm thời đã có test. Mô phỏng Native không trả lời hoặc luôn lỗi vẫn còn 8/8 phiên giả ở phía nhận. Không coi dọn local là bằng chứng trả phiên. |
| UR-003 | Đã sửa thứ tự chờ Stop rồi đóng bridge khi thoát. Khi mở lại, bốn trạng thái trước Create không còn chặn Start. CREATING thiếu danh tính vẫn bị giữ vì chưa rõ thao tác đã tạo profile hay chưa. Chưa xác minh kill thật. |
| UR-005, UR-009 | Tách xử lý kết quả theo chủ sở hữu để tránh chặn chéo. Thử cả hai thứ tự và lỗi một bên. Chưa có số đo tải thật. BUG-024 vẫn mở tại extension ngoài Operator, hủy toàn cục khi rảnh từng chặn công việc kế tiếp. Test riêng ở Operator không chứng minh extension đã sửa. |
| UR-006 | Đã bổ sung kiểm tra khi cửa sổ đổi handle trong lúc xếp 3×3. Chờ xác minh Windows thực tế. |
| UR-007, UR-008 | Có kiểm thử lỗi lưu, tiếp nhận kết quả và cleanup. Chưa xác minh lại với profile thật. |
| UR-010 | Kiểm tra đúng transport đang dùng và khả năng của extension. Có test khi mất kết nối. Chưa xác minh gói cài kết nối thành công. |
| UR-011 | Có kiểm thử đầu vào khi Start. Không tự nhập lại dữ liệu hay khởi động phiên thật. |

### Kiểm chứng và bàn giao

- npm.cmd run typecheck, npm.cmd run build, npm.cmd run ui:build thành công. Có cảnh báo kích thước bundle. node --check qua ở main, preload và renderer. Đã kiểm tra đường dẫn asset trong HTML.
- Lượt tích hợp đầu 1229/1232 qua. Ba test shutdown tìm main.ts dưới dist. Đã sửa đường dẫn trong operatorShutdown.test.ts, build lại và chạy hai lượt đều 1233 PASS, 0 FAIL, 0 SKIP, gồm thêm ca Stop Nối chưa trả phiên rồi retry. Đây là 103 tệp chọn lọc, một số test dùng mã nguồn hoặc giả lập Electron.
- Chạy tại gốc dự án bằng PowerShell. $files = Get-Content work/build-review-15/root/files2.txt rồi node --test --test-concurrency=3 --test-timeout=30000 @files. Log trong work/build-review-15/root/verified.log. Đối chiếu 01.log đến 04.log với after-01.log đến after-04.log cùng thư mục. Kết quả từng nhóm trong work/build-review-15/repair.
- Các phần chính đã rà gồm autoCreateSupervisor.ts, autoCreateProduction.ts, autoCreateRegistry.ts, autoCreatePaymentSuccess.ts, windowArrangerService.ts, main.ts, ipc.ts, ipcDisposal.ts, noiTransportReadiness.ts và cấu hình build. Test mới gồm autoCreateStopRetirement, autoCreateClosedNativeDrain, autoCreateIndependentCompletion, operatorShutdown, noiTransportReadiness, windowPlacementHandleChange. Đã sửa kiểm thử chạy từ dist và đối chiếu đầu ra biên dịch.
- Bước tiếp theo cho BUG-024 là cô lập trường hợp idle-global trong tests/graded_checkout.test.js ở dự án extension, đối chiếu với idle-targeted và xác minh công việc thứ hai. Với Native, kiểm tra trạng thái phía nhận sau khi khôi phục kết nối quá thời hạn thử lại. Giữ nguyên bằng chứng khi thao tác Create chưa rõ kết quả.

### 2026-12-23 — Orbita 159 cùng 156 · UR-001/002/004 · BUG-001/005/006

- **Đã kiểm chứng offline, chưa kích hoạt.** GoLogin đã nhận lựa chọn Chrome 159 trong test. Bản cũ chỉ xác minh đường dẫn 156 ở Native Host và khi theo dõi phiên. Gói mới giữ receipt v2 cho bản nền 156 và xác minh riêng đường dẫn cùng SHA-256 của Orbita 159.0.8154.58. Mã băm của helper và ASAR chứa thông tin này nằm trong receipt đã ký. Chỉ áp dụng cho trình duyệt, không mở rộng quyền của app, broker hoặc signer.
- src/desktop/noiReleaseGate.mjs, noiReleaseGate.d.mts, noiNativeGateway.ts, noiNativeSessionLifetime.ts và work/native-session-activation/orbita159/native/NoiNativeHost.cs. Duy trì PID, thời điểm tạo tiến trình và tệp thực thi của từng phiên. Thiếu 159 hoặc sai đường dẫn, quyền, loại tệp hay hash thì chỉ dùng 156. Thiếu bản nền 156 hoặc sai chữ ký thì từ chối. Không đổi Stop, registry, dữ liệu đã lưu hoặc phiên bản mặc định.
- node --import tsx --test src/desktop/noiOrbita159.test.ts trước sửa 3 qua, 7 lỗi, sau sửa 10 qua. Có kiểm tra hai phiên bản cùng lúc, giả lập PID tái sử dụng, phiên khác, bản 158 và sai chữ ký. Native Host biên dịch với NOI_TEST rồi chạy --self-test đạt. Lỗi ban đầu về đường dẫn biên dịch C# và khai báo TypeScript đã xử lý. npm.cmd run typecheck, npm.cmd run build, node --check và build Electron cô lập đạt.
- $files=@(Get-Content work/build-review-15/root/files2.txt)+@("dist/desktop/noiOrbita159.test.js"); node --test --test-concurrency=3 --test-timeout=30000 @files đạt 1243/0/0/0 (qua/lỗi/bỏ qua/hủy). Nhóm NativeAdmission, NativeSession, Orbita159, CompanionDrain, NativeCapacity, NativeDrain đạt 69/0/0/0 riêng, có trùng phạm vi. Reviewer độc lập không thấy lỗi chặn bước build. Bằng chứng trong work/native-session-activation/orbita159/ gồm red.log, regression.log, focused.log, typecheck.log, tsc.log, package.log, verified.log.
- Build cô lập qua node work/native-session-activation/orbita159/release/build-candidate.mjs. node work/native-session-activation/orbita159/verify-staged.mjs xác nhận gói prod-noi-vault-01-portable-20261223T114600Z, receipt, helper, ASAR và hai tệp trình duyệt. Không chạy profile, không thay phần mềm đang mở. Khi triển khai cần cập nhật đồng bộ Operator và Companion qua quy trình có backup trong thư mục release khi không còn tác vụ. Chỉ sau khi kiểm tra kết nối và thu hồi phiên thật mới kết luận live. Không suy ra toàn bộ UR đã đạt. Nếu Chrome thay đổi tệp thực thi cần duyệt lại hash và phát hành lại.

### 2026-12-23 — Kích hoạt Orbita 159 và khôi phục trang tùy chọn
Theo yêu cầu người dùng, đã chạy verify-staged.mjs, activate-candidate.mjs --prepare và --install, launch-activated.mjs operator trong work/native-session-activation/orbita159. Đã xác minh candidate(true), verifyCompanionInstallation, listener ready, Operator 15576 phản hồi và Companion 23416 BACKGROUND_READY. Bản sao lưu trong C:\Users\HuyHaySuy\Noi-Release-Staging-67aca65c\activation-session-a1ILIH. Đã khôi phục bốn tệp tĩnh noi-status bị thiếu theo extension-repair.json trong Uzebekistan gkgbxpjswuixphmiltbsohcdinthxstx, so khớp SHA-256, node --check hai JS đạt. Không đổi manifest hay thư mục Nối. Chưa mở profile thật và chưa kiểm chứng GoLogin tạo thêm thư mục.

### 2026-12-23T19:00:49 — UR-001, AC_START_NOI_RECONCILE
Theo yêu cầu xóa registry, chuyển auto-create-registry.json sang bản .before-user-reset cùng thư mục, đối chiếu byte và kiểm tra lại sau 4 giây. Không sửa control, receipts, kết quả, không restart hay chạy Start. Thao tác dữ liệu cục bộ, chưa kiểm chứng phiên từ xa hoặc kết luận lỗi đã sửa.

### 2026-12-23 UR-001 · BUG-025 — Stop khi Nối lỗi trước lúc nhận ID
Đã sửa retireStoppedRuntime trong autoCreateSupervisor.ts. Chỉ Stop sau drain, đúng intent NOI_PROXY_FAILURE_STOP, không còn identity hoặc công việc bền mới lưu bản cũ trong auto-create-history rồi loại slot lỗi khỏi registry hoạt động. Start không tự bỏ Create chưa rõ kết quả. Không kết luận profile từ xa đã đóng. Test trong autoCreateProductionRecovery.test.ts và chatgptAutoCreateOfferGate.test.ts. Lần đầu 1250 qua 1 lỗi do mock ghi nhầm dependencies thay vì saveRegistry đã được constructor giữ. Đã sửa test và chạy lại node --test --test-concurrency=3 --test-timeout=30000 theo files2.txt cộng Orbita159 và offer gate (loại trùng). ℹ pass 1268 ℹ fail 0 ℹ cancelled 0 ℹ skipped 0. npm.cmd run typecheck, npm.cmd run build, build riêng main và node --check đạt. replay.mjs dùng bản sao lỗi 19h, xác minh Stop complete và restart 0 slots. Backup, diff và log trong work/stop-unbound-20261223. Đã thay out/main/main.js cho lần mở tiếp theo, không can thiệp batch đang mở. Chưa kiểm chứng live. Bước tiếp theo sau khi thoát và mở Operator là kiểm Stop trên lỗi tương ứng và Start mới.

### 2026-12-23 — BUG-025 và BUG-026

Đã đưa lỗi Stop vào danh mục riêng. Lượt kiểm tra mới dùng thư mục work/stop-unbound-20261223/followup. Chạy node --import tsx --test src/core/autoCreateProductionRecovery.test.ts đạt 16/16. Chạy node --import tsx --test --test-concurrency=3 với các tệp trong helper-files.txt đạt 278/278, thêm chatgptDotsOffer.test.ts đạt 1/1. Tổng 295 PASS, 0 FAIL, 0 SKIP. npm.cmd run typecheck và node --check extensions/chatgpt-login-helper/content.js đạt. Đã rà diff. Không build lại Operator trong lượt này, không restart hoặc chạy tài khoản thật. Khi xác minh live cần phân biệt Helper gửi gla_verified_handoff với receiver xác nhận yêu cầu.

### 2026-12-23T19:22:45 — UR-013, BUG-025, BUG-026
Đã đồng bộ đúng content.js của 117 bản Helper 0.1.211, đối chiếu SHA-256 trước và sau restart. Bản sao chung và danh sách đích ở work/stop-unbound-20261223/deploy-20261223-192231. Đóng Operator 15576, chạy electron.exe . với NOI_USE_VERIFIED_COMPANION và AUTO_CREATE_SAFETY_V2 bật, PID 16268 phản hồi. out/main/main.js khớp bản Stop đã build. Registry stopped, 0 slot. Không chạy batch hoặc kiểm tra ACK thật.

### 2026-12-23 — BUG-027, UR-013
Trước sửa 1 lỗi EPIPE và 1 test CLI qua. Sau sửa node --import tsx --test --test-concurrency=3 theo work/epipe-20261223/tests.txt đạt 36 PASS, 0 FAIL, 0 SKIP. npm.cmd run typecheck, node --import tsx work/epipe-20261223/build-main.ts và node --check bản build đạt. Diff main chỉ thay một dòng console. Đã cài bản mới, PID 43760 phản hồi và ghi 2 sự kiện noi:windows-listener thành công tại thời điểm kiểm tra. Không chạy batch, chưa kiểm tra mọi đường ghi stderr. Backup, diff, log và thông tin khởi chạy ở work/epipe-20261223.


#### BUG-029 — Hai luồng login, nhận diện URL sau TOTP — FIXED_OFFLINE trong phạm vi này
Đã sửa login thường và Auto Create dùng detector chung. Sau TOTP của đúng job còn quyền chạy, hai URL https://chatgpt.com/ và https://chatgpt.com/?mweb_fallback=1 xác nhận logged_in dù nút Profile vắng, ẩn hoặc chưa render. Trang email-verification sau TOTP vẫn trả manual_action_required với reason email_verification_after_totp. Auto Create vẫn phải qua offer gate, verified handoff và ACK của receiver.

Root cause đã xác minh ở code là detector vẫn phụ thuộc UI tài khoản và dấu TOTP trong document/sessionStorage không đi qua origin mới. Checkpoint mới ở chrome.storage.local có nonce, tab, document, token và expiry. Prepare trước dispatch, commit sau dispatch xác nhận, rollback khi chắc chắn chưa dispatch. Trusted input được worker commit trước khi giao phản hồi về document, giúp document mới phục hồi sau navigation hoặc reload worker. Stop, nonce thay đổi, expiry, frame/document cũ, storage lỗi và kết quả dispatch không chắc chắn không sinh bằng chứng thành công. Tái kiểm tra quyền từ bridge sau ACK storage. Không lưu mã TOTP, mật khẩu hoặc nội dung trang.

Đã thêm src/chatgptLoginAfterTotpUrl.test.ts, cập nhật chatgptLoginUrlWatchdog.test.ts và chatgptDotsOffer.test.ts. Fixture chatgptLaunchHoldBatch.test.ts nay thay đúng inspectStartupProfile và dùng đường dẫn Windows tuyệt đối. Production process checks giữ nguyên. Bộ 59 file đạt 598 PASS / 0 FAIL / 0 SKIP. Probe Chrome headless offline đạt 36/36 tổ hợp route, trạng thái UI, trước/sau TOTP và viewport. Typecheck cùng node --check content.js và service_worker.js PASS. Đã review diff so với snapshot.

Bằng chứng mới nhất nằm trong work/incident-11435/url-after-totp/affected-final.log, dom-routes.log, typecheck-final.log, code-review.diff và final-review.diff. Các log checkpoint trước đó được giữ để truy vết lỗi fixture.

Giới hạn còn lại gồm crash process sau input nhưng trước commit bền và DOM fallback bị hủy document trước commit. Những trường hợp thiếu receipt không tự suy thành công. Tại checkpoint 598 test, bản sửa còn ở nguồn. Bản cài đã được đồng bộ trong cập nhật triển khai bên dưới. Chưa restart Operator hoặc chạy profile/tài khoản thật trong lượt triển khai này. Vì vậy BUG-029 tổng thể vẫn OPEN cho nguyên nhân reload/callback ở 11392/11435 và bằng chứng live. Lượt này chỉ chốt nhánh nhận diện URL ở hai luồng login.

#### BUG-029 — Đã đồng bộ Helper 0.1.212, tổng thể vẫn OPEN

Ngày 2026-12-23 đã phát hành bản sửa nhận diện URL sau TOTP vào 117/117 bản Helper trong thư mục user-extensions của GoLogin. Gói nâng lên 0.1.212 và đổi background entry sang noi-free-worker.js để worker được nạp mới. Probe Chromium đã tái hiện cache cũ khi giữ nguyên entry. Wrapper cũ chỉ import loader này, extension key, HELPER_VERSION và contract bridge được giữ nguyên.

Đã đối chiếu 5.967 file, chỉ content.js, service_worker.js và manifest.json được phép thay đổi. Các file Nối và cấu hình riêng giữ nguyên byte. Lần sync tiếp theo xác nhận 117 already_current, 0 copied, 0 failed và kiểm chứng lại 5.967 file.

Bộ 66 file test cuối đạt 633 PASS / 0 FAIL / 0 SKIP. Typecheck và bốn syntax checks PASS. Regression mới kiểm tra cache worker qua restart, giữ identity và chrome.storage.local. Fixture startup bootstrap được sửa để đọc CRLF. Nhánh Chromium cấu hình sẵn cũng PASS khi cache mặc định chưa tồn tại. Đã review diff và xác minh backup cho cả ba file triển khai.

Bằng chứng và snapshot nằm tại work/incident-11435/url-after-totp/deploy-20261223-223423. Dùng regression.log, checks-final.json, verified.json, idempotence.json, deployment-changes.json và final-review.diff. latest-deploy.txt trong thư mục cha trỏ tới checkpoint này.

Đây là hoàn tất đồng bộ trên đĩa. Không mở profile thật hoặc restart Operator. BUG-029 tổng thể vẫn OPEN cho nguyên nhân reload/callback ở 11392/11435 và kiểm chứng live của hai luồng login.

## 2026-12-24 · Kiểm tra hồi quy offline
FINDING_STATUS = F01 F06 F10 F02 F05 F07 giữ FIXED_OFFLINE. BUG-028 cần đối chiếu owner, BUG-029 OPEN. Không đóng toàn bộ BUG/UR bằng kết quả tổng.
COMPLETED_CHANGES = Giới hạn dọn file, xuất report atomic, giữ backup và tách thư mục tạm, bảo vệ chọn hàng bulk, tuần tự hóa lưu settings, bảo toàn kết quả đã có khi Stop, giảm ghi và quét lặp, giới hạn hai IPC đọc đồng thời cho mỗi màn hình, sửa fixture kiểm tra Helper.
TEST_COMMANDS = node --import tsx --test --test-concurrency=2 --test-timeout=120000 --test-reporter=tap với danh sách regression.txt và supplement.txt. Ba biến GLA_CANARY_CHROMIUM, GLA_CANARY_EXTENSION_CHROMIUM, TRUSTED_INPUT_TEST_BROWSER dùng Chromium 1228 trong cache Playwright. npm.cmd run typecheck. node --check từng JS cấp đầu Helper. node --import tsx work/safe-audit-20261224-005647/build.mts với output riêng.
TEST_RESULTS = 2075 PASS / 0 FAIL / 1 SKIP / 0 CANCELLED trên 204 file. Bộ chính 2029 PASS và 1 SKIP, bổ sung 58 PASS, đã trừ 12 ca appStore lặp. Không cộng focus. src/desktop/noiLatencyStore.test.ts bỏ qua rejects linked file or directory without modifying content trên Windows theo điều kiện sẵn có. Typecheck PASS. 34 JS PASS. Build main, preload và renderer PASS, cảnh báo chunk renderer trên 500 kB.
DIFF_REVIEW = So với before/ và baseline.json trong work/safe-audit-20261224-005647. Danh sách unique.txt, log regression.log supplement.log typecheck-final.log build.log syntax.json, diff final-review.diff, chỉ mục final-files.json. Các kiểm tra liên quan BUG-018/019/023/027 và UR-001/003/006/009/014/015 không thay thế xác minh live.
KNOWN_LIMITATIONS = Fixture và benchmark cục bộ. Không chứng minh mất điện, thay thư mục đồng thời giữa các process, popup GoLogin thực, tốc độ batch hoặc callback sau reload. Hai invoke treo vĩnh viễn chặn poll mới đến khi mở lại màn hình. Không chờ dispatch vô hạn sau Stop. Ảnh cũ không có dấu nhận diện được giữ.
NEXT_EXACT_ACTION = Trên fixture kiểm chứng src/gologin/bulkActions.ts prepareSelection và selectionSnapshot với DOM bảng ảo hóa, chạy src/bulkActions.test.ts. Đối chiếu src/desktop/ipc.ts saveSettingsWithAutoArrangeRuntime với src/desktop/settingsWriter.test.ts và src/desktop/autoCreateIpcSession.test.ts trước phát hành.

## 2026-12-24 · Xác nhận cổng Phase 2 và trạng thái cuối
CURRENT_PHASE = Phase 2 · PHASE_STATUS COMPLETE_OFFLINE, chưa chuyển sang Phase 3.
FINDING_STATUS = F01 FIXED_OFFLINE, F02 FIXED_OFFLINE, F05 FIXED_OFFLINE, F06 FIXED_OFFLINE, F07 FIXED_OFFLINE, F10 FIXED_OFFLINE. Giữ finding BUG-029 OPEN cho login/reload thực tế. Phase gate là offline, không đồng nghĩa xác nhận trên GoLogin đang chạy.
ROOT_CAUSES = Phase 2 các fix có bằng chứng receiver/owner, durable receipt, admission và thao tác Stop idempotent trong snapshot/progress cùng regression. Rà lượt này phát hiện riêng nguy cơ ngoài main finding về retention, crash consistency report và race UI. Đã sửa và thêm ca theo từng failure boundary.
INVARIANTS = Phase 1 invariants owner, attempt, claim, receipt, UNKNOWN và không replay được giữ trong 204 file test. Phase 3 chưa bắt đầu.
COMPLETED_CHANGES = Lượt audit offline bổ sung phần atomic report, retention, log append, bulk selection, settings watcher, Stop result, IPC poll và renderer metric. Không sửa Uzbekistan extension trong lượt này.
FILES_CHANGED = Danh sách 39 mục ở work/safe-audit-20261224-005647/final-files.json. Diff gồm cả cập nhật hai file tiến độ.
TESTS_ADDED = Các ca integrity/recovery, concurrent retention, parse/path safety, overlap/out-of-order, UI stale response, identity selection, draft, performance và compatibility.
TEST_COMMANDS = node --import tsx --test --test-concurrency=2 --test-timeout=120000 --test-reporter=tap theo unique.txt (204 file). npm.cmd run typecheck. 34 node --check trong extensions/chatgpt-login-helper. Build dùng scripts/build-ui-direct.ts với script tạm build.mts và thư mục output trong work.
TEST_RESULTS = Bộ regression: 2029 PASS, 0 FAIL, 1 SKIP. Bổ sung: 58 PASS, 0 FAIL, 0 SKIP. Đã trừ 12 test appStore lặp giữa hai danh sách, tổng duy nhất 2075 PASS / 0 FAIL / 1 SKIP / 0 CANCELLED trên 204 file. Skip duy nhất là kiểm tra linked file/directory trong src/desktop/noiLatencyStore.test.ts bị skip trên Windows theo điều kiện của test. Typecheck, 34 JavaScript syntax checks và build main/preload/renderer đều PASS. Build chỉ báo chunk renderer trên 500 kB.
DIFF_REVIEW = Đã tạo work/safe-audit-20261224-005647/final-review.diff so với snapshot before; final-files.json có hash cuối. Không có Git. Snapshot đầy đủ ở work/safe-audit-20261224-005647/before.
KNOWN_LIMITATIONS = Kiểm thử offline/fake không chứng minh crash mất điện, GoLogin DOM, extension callback sau reload hoặc chia sẻ đồng thời nhiều process. BUG-029 cùng 11381, 11392 và 11435 cần kiểm thử có cấp phép trên môi trường thật. Không phát hành extension, restart Operator hoặc chạy batch.
BLOCKERS = Không có blocker offline. Thiếu kiểm chứng live cho sự cố login/callback; điều đó không chặn Phase 2 COMPLETE_OFFLINE.
REMAINING_TASKS = Phase 2 exit gate hoàn tất. Kiểm chứng thực tế còn mở, gồm login thường/Auto Create, Nối handoff và callback sau reload. Các bước ấy thuộc hậu kiểm vận hành, không tự chuyển sang Phase 3.
NEXT_EXACT_ACTION = Không có việc Phase 2 offline còn chặn. Lượt kế tiếp nếu người dùng yêu cầu live verification thì chọn một profile test được cấp phép, đối chiếu helper worker receipt với Operator/Uzebekistan trước khi mở login, không chạy profile thật khi chưa được yêu cầu.

## 24/12/2026 · Hậu kiểm cục bộ trên Windows đã hoàn thành
CURRENT_PHASE = Phase 2. PHASE_STATUS = COMPLETE_OFFLINE trong phạm vi hồi quy liên quan. Không chuyển Phase 3.
FINDING_STATUS = F01, F06, F10, F02, F05, F07 giữ FIXED_OFFLINE theo mốc trước cùng hồi quy hiện tại. BUG-029 tổng thể vẫn OPEN. Không đóng thêm BUG hoặc UR vận hành bằng bằng chứng offline.
ROOT_CAUSES = Lỗi chưa lọc đi tới UI. CSV dựa vào dòng đầu. Cleanup theo đường dẫn và từng tệp bỏ sót alias và quan hệ PNG/JSON. Lỗi close lấn lỗi sync. Phản hồi lỗi sau commit không cho biết cấu hình đã lưu.
INVARIANTS = Bảo toàn lỗi ghi đầu tiên và nội dung đã commit. Bảo vệ log hoạt động qua alias. Không dùng trạng thái watcher để suy ra preference hoặc để phản hồi cũ ghi đè lần lưu mới. Không thay giao thức owner, attempt, receipt và chống phát lại của Phase 1/2.
COMPLETED_CHANGES = Lọc lỗi và bí mật đã đăng ký trước khi gửi về UI, hợp cột CSV, bỏ qua thư mục chuyển hướng, gom cặp ảnh, kiểm tra hạn mức, cảnh báo tệp tạm còn sót và đọc lại cấu hình sau lỗi lưu. Hardlink và junction Windows được kiểm tra bằng fixture.
FILES_CHANGED = src/core/jobRunner.ts, src/utils/logger.ts, src/utils/retention.ts, src/utils/screenshots.ts, src/utils/atomicFile.ts, src/desktop/ipc.ts, src/desktop/reportExport.ts, src/desktop/renderer/store/appStore.ts, 6 tệp test trong focused.txt và hai sổ Markdown.
TESTS_ADDED = 16 ca mới và bật ca hardlink/junction trên Windows. Bao gồm dữ liệu giả trong log, event, kết quả, lỗi mở log, object bị thu hồi, cột CSV thưa, alias, NaN, giới hạn ảnh, ảnh lỗi, sync+close, close, toggle và save lỗi sau commit, phản hồi cũ.
TEST_COMMANDS = node --import tsx --test --test-concurrency=2 --test-timeout=120000 --test-reporter=tap với các đường dẫn trong regression.txt, npm.cmd run typecheck, node --check cho từng tệp JS cấp gốc extensions/chatgpt-login-helper, node --import tsx work/local-integrity-16-20261224/build.mts.
TEST_RESULTS = 2092 PASS / 0 FAIL / 0 SKIP / 0 CANCELLED trên 204 tệp. Không cộng lại 44 test tập trung. Typecheck, 34 JS và build main/preload/renderer PASS. Vite cảnh báo chunk lớn và module import cả tĩnh và động. Đính chính mốc 2075 trước đó dùng regression.txt và supplement.txt trừ 12 test trùng. Lần này chạy trực tiếp danh sách duy nhất.
DIFF_REVIEW = Snapshot before, final-review.diff, final-files.json, results.json, syntax.json và log ở work/local-integrity-16-20261224. Không có Git. Đã soát diff source, test, nhánh hủy xuất, maskSecrets trước CSV, kiểm tra mã băm. Build chỉ ghi trong thư mục kiểm chứng. Start GoLogin Operator.bat gọi npm run ui:dev sau bước Native. out chính cũ hơn source, không thay build đang chạy.
KNOWN_LIMITATIONS = Chưa thử mất điện, hoán đổi thư mục giữa kiểm tra và xóa, lỗi dọn ảnh sau crash, symlink tệp Windows, mọi dạng bí mật tự do, đóng gói, UI hoặc profile thật. Không kết luận cho các tệp ngoài 204 tệp đã chạy. Không restart, triển khai, chạy batch hoặc sửa extension trong lượt hậu kiểm.
BLOCKERS = Không còn blocker trong tập hồi quy trên. Chưa có bằng chứng live cho BUG-029.
REMAINING_TASKS = Hậu kiểm môi trường thật riêng khi có phép, gồm reload, callback và handoff.
NEXT_EXACT_ACTION = Nếu cần tái kiểm offline, chạy node --import tsx --test src/desktop/renderer/store/appStore.test.ts src/retentionSafety.test.ts để đối chiếu saveSettings, setAutoArrangeEnabled và enforceRetention với focused-final.log. Nếu có yêu cầu nghiệm thu live riêng thì đối chiếu BUG-029 trên profile thử nghiệm được cấp phép.


## 2026-12-24T01:42:08 · Reset registry theo yêu cầu người dùng
Đã đóng Operator bằng CloseMainWindow, chuyển auto-create-registry.json vào C:\Users\HuyHaySuy\AppData\Local\GoLogin UI Automation\registry-reset-20261224-014201\auto-create-registry.json, xác minh SHA-256 và mở lại Operator PID 44676. Registry trước thao tác stopped, 0 slot. Không sửa source, profile, account-assignment-secret.json, account-assignments.json, control-v2 hay receipts. Sổ account-assignments.json vẫn còn 167 liên kết và giữ nguyên SHA-256.
BLOCKER = AC_START_OWNER_UNRESOLVED phát sinh từ sổ phân công riêng. Chỉ xóa registry chưa đủ gỡ chặn tài khoản đã có assignment. Sổ dùng chung với Quick Create, chưa có yêu cầu rõ ràng reset toàn bộ 167 liên kết.
NEXT_EXACT_ACTION = Xác nhận phạm vi reset account-assignments.json. Nếu người dùng cho phép, sao lưu file, giữ secret và lịch sử receipts, chỉ bỏ các liên kết trong phạm vi cho phép rồi mở lại Operator. Chưa chạy batch.


## 2026-12-24T01:46:31 · Reset toàn bộ phân công đã được xác nhận
Người dùng xác nhận reset cả 167 liên kết và yêu cầu không sao lưu. Đã đóng Operator bình thường, dùng atomicUpdateJson với kiểm tra trạng thái và khóa file để đặt assignments thành object rỗng, tăng revision 1508 lên 1509. Không tạo bản sao lưu mới. Giữ nguyên 105 receipts, secretFingerprint và file account-assignment-secret.json. Không sửa source, profile, kết quả đã lưu hoặc xóa lịch sử receipts.
VERIFICATION = Reader production readAssignmentLedgerForTest xác nhận schema hợp lệ, assignments 167 → 0, receipts và secret giữ nguyên. Sau mở lại Operator PID 37832, kiểm tra vẫn có 0 assignment và 105 receipts, cửa sổ phản hồi và cổng 38477 thuộc đúng PID. Registry đã được reset ở lượt trước.
BLOCKERS = Đã gỡ các liên kết cũ gây OWNER_UNRESOLVED trong phạm vi reset. Chưa thực hiện Start hoặc tạo batch thật.
KNOWN_LIMITATIONS = Reset cho phép tài khoản đã chạy trước đó được cấp vào profile mới. Không chứng minh profile cũ đã đóng. Cơ chế phân công và kiểm tra duplicate trong source vẫn giữ nguyên.
NEXT_EXACT_ACTION = Người dùng chạy batch mới như dự định. Nếu còn AC_START_OWNER_UNRESOLVED, đọc nhánh prepareAccounts tại src/core/autoCreateSupervisor.ts và đối chiếu reviewRecords/closedNoiReviews cùng account-assignments.json mới, không tự chạy lại hoặc xóa thêm dữ liệu.


## 2026-12-24T02:21:22+07:00 · Stop reset account assignments hoàn tất offline
CURRENT_PHASE = Bổ sung Stop reset và audit batch theo yêu cầu mới nhất.
PHASE_STATUS = COMPLETE_OFFLINE.
FINDING_STATUS = Stop reset FIXED_OFFLINE. F02/F05/F07 giữ trạng thái đã ghi trước lượt này. Không chuyển Phase 3.
ROOT_CAUSES = Stop trước đây dọn registry nhưng không gỡ liên kết trong assignment ledger. Các liên kết tiếp tục gây OWNER_UNRESOLVED. Reset thiếu bằng chứng batch hoặc hàng rào bền vững có thể xóa liên kết ngoài phạm vi hoặc cho callback muộn dựng lại liên kết. Nhánh sessionOnly cần tuân thủ cùng điều kiện reset.
INVARIANTS = Chỉ reset batch đã dừng và đã giải quyết owner, late creation, offer receipt. Intent được lưu trước thao tác. Xóa liên kết của batch và ghi nhận run đã nghỉ trong cùng cập nhật ledger có khóa. Commit ledger trước khi bỏ intent trong registry. Retry sau crash phải idempotent. Giữ secret, receipts lịch sử, Quick Create và batch khác. Dữ liệu legacy cần operationId đối chiếu, không suy đoán chủ.
COMPLETED_CHANGES = Truyền autoCreateRunId qua hai đường tạo profile. Thêm resetStoppedAssignments, assignmentResetPending, hàng rào run đã nghỉ và validation. Stop thường và sessionOnly dùng reset có bằng chứng, giữ trạng thái incomplete khi chưa đủ điều kiện hoặc lưu thất bại. Cập nhật tooltip Stop. Review độc lập tìm được thiếu sót sessionOnly, đã sửa và thêm regression.
FILES_CHANGED = AUTO_CREATE_FIX_PROGRESS.md, BUG_REGRESSION_LEDGER.md, src/accountAssignmentLedger.test.ts, src/core/accountAssignmentLedger.ts, src/core/autoCreateProduction.ts, src/core/autoCreateProductionRecovery.test.ts, src/core/autoCreateRegistry.ts, src/core/autoCreateStopAssignments.test.ts, src/core/autoCreateSupervisor.ts, src/core/autoCreateTypes.ts, src/core/quickCreateService.ts, src/desktop/renderer/pages/AutoCreate.tsx
TESTS_ADDED = 23 ca mới, gồm 22 ca trong src/core/autoCreateStopAssignments.test.ts và 1 ca production wiring trong src/core/autoCreateProductionRecovery.test.ts. Kiểm tra reset hợp lệ, phạm vi batch, bảo toàn receipt, legacy, callback muộn, lỗi lưu, retry, sessionOnly và owner chưa giải quyết. Sửa đồng bộ test legacy binding hiện có bằng barrier ledgerPath, assert.rejects gắn ngay, atomic rename secret và finally trả khóa. Assertion yêu cầu đúng lỗi identity changed.
TEST_COMMANDS = python work\stop-assignment-reset-20261224-015153/run-regression.py. Runner dùng node --import tsx --test --test-concurrency=2 --test-timeout=120000 --test-reporter=tap với danh sách regression.txt, npm.cmd run typecheck, build.mts và node --check cho JS extension cùng JS/CJS build.
TEST_RESULTS = 2115 PASS / 0 FAIL / 0 SKIP / 0 CANCELLED trên 205 tệp. Focused 223 PASS không cộng lại vào tổng. Typecheck PASS. Build main/preload/renderer PASS. Syntax 37 tệp PASS. Các mốc lỗi trước được giữ trong pre-receipt-fixture-* và pre-harness-fix-*.
DIFF_REVIEW = Đã soát diff source và test, thứ tự commit ledger/registry, dữ liệu giữ lại, nhánh sessionOnly, guard receipt/late creation và đường retry. Mã băm source/test không đổi trong lượt kiểm chứng cuối. Snapshot before, final-review.diff, diff-summary.json, final-files.json, results.json và log nằm trong work\stop-assignment-reset-20261224-015153. Build ghi vào out trong thư mục kiểm chứng.
LIVE_AUDIT = Xem agent-audit.txt. Quan sát 01:55:21 UTC+7, trước thông báo chạy batch mới, cho thấy registry/control không còn owner đang giữ slot, ledger 0 assignment và 105 receipts lịch sử. Native log cuối ghi used=0/pending=0 lúc 01:52:37.212. Success đến trả slot 169.050 giây, Native về 0 sau đó 0.857 giây. Hai lần kiểm tra process theo tên không thấy Chrome/Orbita. Không dùng quan sát này làm bằng chứng tính năng mới đã chạy live.
KNOWN_LIMITATIONS = Chưa nghiệm thu Stop reset mới trên batch thật, restart độc lập hay mất điện thật. Legacy không có runId và không còn operationId đối chiếu được giữ nguyên. Native audit dựa trên log cuối và process theo tên, chưa đọc bộ nhớ hoặc đối chiếu identity từng profile. Build còn cảnh báo Vite chunk lớn và import tĩnh/động. Không chủ động restart Operator hoặc can thiệp batch mới của người dùng. Chưa xác nhận Operator đang mở đã nạp source mới.
REMAINING_TASKS = Không còn việc offline trong phạm vi này. Nghiệm thu live tách riêng khi được yêu cầu.
BLOCKERS = Không có blocker offline.
NEXT_EXACT_ACTION = Khi được yêu cầu nghiệm thu live, dùng Stop tại src/core/autoCreateSupervisor.ts và resetStoppedAssignments trong src/core/accountAssignmentLedger.ts với một batch thử được cho phép. Đối chiếu assignmentResetPending, ledger chỉ mất liên kết của batch đó, giữ receipts và thử Start bằng input mới. Ca đối chiếu offline nằm trong src/core/autoCreateStopAssignments.test.ts.


### 2026-12-24T14:40:54 — Khôi phục trang tùy chọn Uzbekistan bị thiếu
- Người dùng báo GoLogin không tải được noi-status/index.html tại extension tithjsmawxjmutqctjkomrqoduiblkop.
- Đã xác minh manifest của bản đang lỗi giống bản nguồn C:/New_folder/Code/python/Uzebekistan, nhưng thiếu toàn bộ thư mục noi-status.
- Chỉ bổ sung index.html, ready.js, view.js, view.css từ đúng bản nguồn. Kiểm tra byte và SHA-256 khớp. Đưa cả thư mục vào sau khi sao chép và xác minh xong. Manifest và toàn bộ tệp có sẵn giữ nguyên, không đụng dữ liệu tài khoản, kết quả hoặc Native.
- Build-extension.ps1 và sync-gologin-extension.ps1 của nguồn đã có đủ bốn tệp trong danh sách. Đã build mới 29 tệp trình duyệt vào thư mục kiểm thử riêng, không thay bản build nguồn. Chưa xác định bước trước đó đã làm thiếu thư mục ở bản GoLogin này, không kết luận đã ngăn mọi lần tái phát.
- Kiểm tra offline đạt 10 PASS / 0 FAIL. Bao gồm tài nguyên manifest/HTML của bản cài và gói mới, node --check cho hai JS ở cả hai bản, đối chiếu byte, thử bỏ index.html trong fixture để bảo đảm phát hiện đúng lỗi rồi khôi phục, kiểm tra 123 extension có trang tùy chọn đều có tệp đích.
- Không chạy full suite hoặc typecheck vì không sửa TypeScript hay logic ứng dụng. Không mở batch, đóng hay khởi động lại profile, chưa xác minh nạp lại trong trình duyệt thật.
- Bằng chứng tại work/extension-options-repair-20261224-143936/repair.json và verification.json.


### BUG-030 — Chưa xác nhận đóng sau khi lưu thành công
Liên quan UR-002/004/007/008, BUG-023/028. Trong logs/2026-12-24T10-21-05-812Z-auto-create.jsonl các dòng 49840, 49937, 49963 và 50103 lần lượt ghi nhận tín hiệu, lưu, yêu cầu Stop và cảnh báo cho 11804. Không đồng nhất lưu thành công với đã đóng. Không đồng nhất cảnh báo với tiến trình vẫn tồn tại. Chưa biết nguyên nhân, không xác định được click hoặc kết quả vật lý từ log. Mục này chỉ ghi nhận bằng chứng.

### BUG-031 — Ranh giới dữ liệu trong Logger chung
Liên quan BUG-023/027 và UR-014/015. Trên bản trước sửa, test loggerPrivacyBoundary phát hiện thiếu nhãn bí mật và chuỗi lỗi dạng key kèm dấu hai chấm. loggerAuditBoundary phát hiện JSON do serializer tạo sau khi đã lọc. Phải che giá trị trước khi ghi đĩa, phát cho sink, in console hoặc trả publicError, giữ metadata vô hại. Không có bằng chứng lộ dữ liệu thật từ fixture.

### BUG-032 — Dữ liệu kế thừa trong bản ghi
Liên quan BUG-023 và UR-014/015. Test loggerAuditBoundary tái hiện việc gán khóa __proto__ vào object có prototype khiến logger đọc getter kế thừa. Chỉ cho phép trường dữ liệu riêng, không cho phép tình trạng thành công dựa trên getter. Hai tệp test mới chạy chung trước sửa đạt 1 PASS, 14 FAIL, 0 SKIP, 0 CANCELLED, xem work/defensive-log-review-20261224-1929/red-privacy.log.


## Kiểm tra bằng chứng tối 24/12/2026

Mốc cắt là trước 19h27 giờ Việt Nam. Danh sách nguồn và SHA-256 của các dòng được tính nằm trong [counts.json](work/defensive-log-review-20261224-1929/counts.json). Dữ liệu này có thể thay đổi theo chính sách lưu log. Thống kê đã tách log dịch vụ và log kiểm thử.

- BUG-030 OPEN. Trong 27 tệp JSONL có 441.089 dòng. 212 nhóm Stop theo tệp, profileId và jobId thuộc 212 profileId. Dấu mốc cuối gồm 201 close_unconfirmed, 10 stop_process_absent và 1 stop_not_dispatched. Trong 201 nhóm cảnh báo, 199 có stop_ui_stopped trước đó. Không có sự kiện tiếp theo ghép được bằng đúng cặp profileId và jobId trong dữ liệu đã đọc. Toàn bộ 453 dòng SLOT_RELEASED dùng bí danh khác, không thể ghép chắc chắn với từng cảnh báo. Không suy diễn số tiến trình còn tồn tại từ số cảnh báo.
- 11804 thuộc hai trường hợp chưa thấy stop_ui_stopped trước cảnh báo. Log ghi lưu lúc 18 giờ 15 phút 08,434 giây, yêu cầu Stop lúc 18 giờ 15 phút 14,235 giây và cảnh báo lúc 18 giờ 15 phút 50,388 giây. Chưa có bằng chứng trạng thái tiến trình cuối cùng. Không đồng nhất với BUG-028. Không thay đổi UR-001/002/004/007/008.
- BUG-031 FIXED_OFFLINE trong phạm vi mẫu đã kiểm tra. [Logger](src/utils/logger.ts) lọc trường lồng nhau, che từ giá trị nhạy cảm đầu tiên đến hết chuỗi lỗi và lọc lại dữ liệu JSON thuần do serializer tạo. Không thay đổi dữ liệu kết quả. Không tuyên bố nhận diện mọi văn bản, bí mật thiếu nhãn hoặc mọi kiểu mã hóa.
- BUG-032 FIXED_OFFLINE. dataFields dùng đối tượng không có prototype để chỉ lấy thuộc tính dữ liệu riêng. Getter kế thừa không được gọi, trạng thái thành công không được xác thực bằng trường kế thừa. Hai test mới [privacy](src/utils/loggerPrivacyBoundary.test.ts) và [audit](src/utils/loggerAuditBoundary.test.ts) kiểm tra cả metadata hợp lệ, JSONL, sink, console, publicError và số lần gọi serializer.
- UR-014/015, BUG-023/027 được đối chiếu trong phạm vi log. Lệnh node --import tsx --test --test-reporter=tap --test-concurrency=1 cùng [danh sách 13 tệp](work/defensive-log-review-20261224-1929/defensive-files.txt) đạt [84 PASS, 0 FAIL, 0 SKIP, 0 CANCELLED](work/defensive-log-review-20261224-1929/defensive-final.log). npm run typecheck đạt. node --check đạt 9 tệp JS trong src. So sánh với baseline bằng difflib, giữ nguyên test cũ. Không chạy full suite toàn dự án, build, triển khai, restart hay thử tài khoản hoặc thanh toán thật. Không thay đổi kết luận các phase đã ghi trước đây.



### 2026-12-25T02:55:10.025561+07:00 — Khôi phục trang tùy chọn Uzbekistan tại vcygnzduqqilhjsizqomdqlwetocdazp
- Manifest của bản lỗi khớp byte với nguồn Uzbekistan, khai báo noi-status/index.html nhưng thiếu cả thư mục noi-status.
- Bổ sung index.html, ready.js, view.js, view.css từ nguồn. Xác minh byte và cú pháp JS trước khi đưa thư mục hoàn chỉnh vào vị trí. Manifest và tệp có sẵn giữ nguyên.
- 6 kiểm tra PASS, 0 FAIL. Kiểm tra 125 bản cài có trang tùy chọn, không còn trang đích bị thiếu. Bằng chứng tại work/extension-options-repair-20261225-025509/repair.json.
- Không sửa logic ứng dụng, không cần build Operator. Chưa xác minh reload trong browser. Chưa xác định thao tác tạo bản GoLogin đã bỏ thư mục con nên chưa kết luận ngăn mọi lần tái phát.


### 2026-12-26T03:52:49.4988197+07:00 — Khôi phục trang tùy chọn Uzbekistan tại hkrkbjlrgzdpzgimoihecpngihinhocc
- Bản cài Uzebekistan 1.0.82 trong ảnh thiếu thư mục noi-status. Manifest trùng SHA-256 với bản nguồn. Đây là ID khác với lần sửa trước.
- Chỉ bổ sung index.html, ready.js, view.js và view.css. Get-FileHash xác nhận cả 4 tệp khớp nguồn và 8 bản cài cùng manifest. Giữ nguyên manifest và các tệp có sẵn.
- node.exe --check cho ready.js và view.js đều đạt. Kiểm tra đường dẫn bằng Node tìm đủ 14 tài nguyên của bản cài. Quét GoLogin bằng PowerShell thấy đủ 131/131 trang noi-status/index.html tại thời điểm kiểm tra.
- Chưa xác định vì sao bản cài mới thiếu thư mục con. Chưa xác nhận tải lại trong trình duyệt. Không sửa mã nguồn, build Operator, chạy bộ test ứng dụng hay khởi động lại profile.




## 2026-12-26T17:44:56 · Hoàn tất sửa cuộn popup sau login
CURRENT_PHASE = Focused login popup scroll
PHASE_STATUS = COMPLETE_OFFLINE
FINDING_STATUS = UR-012 popup scrolling follow-up FIXED_OFFLINE
ROOT_CAUSES = Code cũ chỉ đưa nút vào giữa viewport một lần, không cuộn vùng nội dung riêng. Nút disabled bị loại trước bước chuẩn bị cuộn. DOM activation tự scrollIntoView lần nữa có thể đổi vị trí vừa chuẩn bị. Chưa chờ layout ổn định và đối chiếu đáy vùng cuộn trước dispatch.
INVARIANTS = Chỉ popup Memory đúng chữ/FAQ/form đã nhận diện được cuộn. Không tự bỏ disabled hoặc phát scroll event giả. Đợi 300 ms ổn định, kiểm tra lại identity, hình học, đáy và khả năng bấm sau await. Giữ timeout, Stop, retry có bằng chứng chưa dispatch và observe-only khi ACK không rõ. Các caller khác giữ activation mặc định.
COMPLETED_CHANGES = Cuộn các scroller nội dung/dialog/wrapper fixed theo thứ tự trong ra ngoài, kiểm tra lại khi nội dung tăng chiều cao. Cho phép nhận diện nút disabled để cuộn nhưng chỉ click sau khi trang tự bật nút. DOM click riêng popup giữ vị trí đã chuẩn bị.
FILES_CHANGED = extensions/chatgpt-login-helper/content.js; src/chatgptAutoCreateOfferGate.test.ts; src/chatgptLoginPopupScroll.test.ts; AUTO_CREATE_FIX_PROGRESS.md; BUG_REGRESSION_LEDGER.md
TESTS_ADDED = 21 browser cases trong src/chatgptLoginPopupScroll.test.ts, 22 tests tính cả parent. Bao gồm panel/dialog/nested/fixed wrapper/short với DOM và browser pointer, native/ARIA disabled, tải thêm hai lần, reflow sau authorization/transport, dialog lạ/trùng nút/bị che/nút luôn disabled/deadline/Stop. Fixture HTTPS được route.fulfill nội bộ, mọi request khác bị chặn.
TEST_COMMANDS = Xem verification.json. tsx --test chạy 7 file liên quan. tsc --noEmit. node --check extensions/chatgpt-login-helper/content.js.
TEST_RESULTS = 122 PASS / 0 FAIL / 0 SKIP. Typecheck PASS. JavaScript syntax PASS. Đã chạy riêng browser suite hai lần thành công sau chỉnh fixture HTTPS. Baseline code cũ tái hiện 9 ca fail riêng biệt.
DIFF_REVIEW = Đã đối chiếu snapshot vì không có Git. Diff implementation chỉ gồm nhận diện, chuẩn bị/cuộn/kiểm tra popup và tùy chọn giữ vị trí cuộn cho caller này. Test cũ chỉ bổ sung mock geometry/getComputedStyle. Không có trailing whitespace. Xem final-source.diff.
KNOWN_LIMITATIONS = Kết quả offline trên Chrome headless. Các boundary IPC/authorization dùng stub, browser pointer dùng page.mouse.click thật. Chưa kiểm chứng popup trên tài khoản GoLogin thật, native bridge hoặc timing production. Không build/restart Operator, không reload/copy extension vào các profile đang mở.
BLOCKERS = Không còn blocker offline trong phạm vi popup.
REMAINING_TASKS = Kiểm chứng popup Memory dài trên profile thật ở cửa sổ nhỏ sau khi profile tải source extension đã sửa.
NEXT_EXACT_ACTION = Khi kiểm thử thật, dùng profile được người dùng cho phép và helper content.js bản đã sửa, kiểm tra dismissThaiMemoryNuxDialog cuộn hết popup, nút chỉ bấm một lần và reason memory_nux_dismissed. Nếu layout khác fixture, thêm ca vào src/chatgptLoginPopupScroll.test.ts. Không reset account ledger hoặc chạy batch tự động.
EVIDENCE = C:\Users\HuyHaySuy\Downloads\gologin-ui-automation\work\login-popup-scroll-20261226-173622

### UR-012 · cập nhật theo yêu cầu mới về reload sau đăng nhập
Áp dụng cho Auto Create, thay hướng dẫn cuộn/bấm Memory ở các mục lịch sử. Khi xác minh đúng popup Memory tiếng Thái, yêu cầu reload cùng tab, tối đa 3 lần cho lượt đăng nhập. Không click, không phân loại header bị che. Trang mới đợi tải xong và vắng popup 1,5 giây rồi kiểm tra lại. Nếu vẫn có popup sau giới hạn, gặp dialog lạ hoặc không lưu được bộ đếm thì chuyển kiểm tra thủ công. Không tự xử lý bước xác minh bảo mật.
Kiểm tra offline trên 27 file, tests 302, suites 0, pass 302, fail 0, cancelled 0, skipped 0, todo 0. Chrome headless dùng trang giả lập, reload thật. Chưa kiểm tra profile thật. Bằng chứng trong work\login-popup-reload-20261226-232439.

### 27/12/2026 · UR-001, UR-003, BUG-025 · Dọn thủ công một batch đã dừng
Sau khi đóng Operator, 9 slot CREATING chưa có profileId vẫn tồn tại ở generation 45. Đối chiếu operationIds với snapshot trước khi đóng. Chạy resetAccountAssignmentsForStoppedRun cho đúng run, kiểm tra các assignment khác và receipts không đổi, ghi nguyên tử registry đã kiểm tra bằng registryForDisk. Mở lại Operator bằng Electron hiện có, kiểm tra file stopped, 0 slot và không còn assignmentResetPending. Không build Operator hoặc chạy batch mới. Chưa xác minh session từ xa hoặc sửa tự động Stop. Khôi phục bốn file noi-status thiếu ở một bản GoLogin 1.0.83 từ build/extension. node --test tests/extension_packaging.test.js đạt 5/5, chưa mở profile thật.

Lần mở lại trực tiếp thiếu biến môi trường đã gặp EADDRINUSE ở 38476 do Nối companion đang sử dụng. Đã dừng đúng instance lỗi, giữ nguyên companion và mở lại với AUTO_CREATE_SAFETY_V2=1, NOI_USE_VERIFIED_COMPANION=1 như launcher. Log lần mở lại ở work/restart-20261227-210227.*.log.


## 2026-12-28 · Auto Create · Số dòng thành công và vị trí email (UR-005/008/011)

Hai chỉ số chỉ đọc. Đếm dòng có dữ liệu trong success_accounts.txt sau mỗi 2 giây khi mở tab. Vị trí lớn nhất được cấp slot theo thứ tự nhập gốc, giữ qua Pause và retry, không lưu hàng đợi sau khi thoát. Không sửa định dạng kết quả. Bộ kiểm thử ban đầu phát hiện lỗi phạm vi biến, fixture IPC, hook và độ chính xác thanh tiến độ. Đã sửa và chạy lại.

node_modules\.bin\tsx.cmd --test --test-concurrency=4 src/core/autoCreateSupervisor.test.ts src/core/autoCreatePaymentSuccess.test.ts src/desktop/autoCreateSuccessCount.test.ts src/desktop/autoCreateIpcSession.test.ts src/desktop/renderer/autoCreateControls.test.ts src/desktop/renderer/autoCreateMetrics.test.ts src/desktop/renderer/autoCreatePendingCounts.test.ts src/desktop/renderer/autoCreateStartError.test.ts src/desktop/renderer/autoCreateStartInput.test.ts src/desktop/renderer/autoCreateStatusPoll.test.ts

ℹ tests 182 ℹ suites 0 ℹ pass 182 ℹ fail 0 ℹ cancelled 0 ℹ skipped 0 ℹ todo 0 ℹ duration_ms 85379.3742

npm run typecheck và npm run ui:build PASS. Diff và log trong work\queue-stats-20261228-093335. Chưa chạy batch thật. Không thay đổi trạng thái nghiệm thu các lỗi cũ.


## 2026-12-28 · Giao diện Auto Create

Thiết kế lại phần chỉ số, hàng đợi, cấu hình và hoạt động. Phần trăm biểu thị vị trí trong hàng đợi. Giữ nguyên điều kiện điều khiển và luồng IPC. Đã sửa ký tự xuống dòng thừa phát hiện ở lần chụp đầu. Hai vòng npm run ui:build, mở lại Operator và chụp cửa sổ khi dừng. Ảnh và diff tại work/auto-layout-review. npm run typecheck PASS. Chạy tsx --test src/desktop/autoCreateSuccessCount.test.ts và các file src/desktop/renderer/autoCreate*.test.ts, 27 PASS, 0 FAIL. Không khởi chạy batch thật.


## Cleanup queue performance · 2026-12-29
Liên quan UR-002, UR-009 và cơ chế bảo vệ BUG-004, BUG-007, BUG-014, BUG-015, BUG-019.
Đã thêm ưu tiên cho stop-owned và delete-cache. Sau tối đa 3 lượt cleanup, cấp lượt cho tác vụ thường đang chờ. Không đổi kiểm tra process hoặc giao thức lưu kết quả.
Kiểm chứng trực tiếp gồm 199 PASS / 0 FAIL / 0 SKIP trong 14 file được liệt kê ở result.json. Sáu test mới bao phủ thứ tự ưu tiên, công bằng, hủy/hết hạn, drain chưa kết thúc, lỗi nhả khóa và mapping production. Coordinator trước sửa thất bại 4 test thứ tự.
Typecheck toàn dự án còn TS2561 tại quickCreateService.ts dòng 1131. Đối chứng compiler với hai file production trước sửa tái hiện cùng lỗi. Không sửa phần đó trong nhiệm vụ này.
Đã review source.diff, build main và kiểm tra JavaScript đạt. Đã sao lưu main cũ và cài main mới cho lần mở Operator tiếp theo. Chưa restart Electron hoặc chạy batch thật. Benchmark tổng hợp giảm trung vị chờ lượt từ 402,97 ms xuống 10,23 ms, không đại diện thời gian cleanup thật.
Không nâng trạng thái các BUG lịch sử khác từ bằng chứng này.

Bằng chứng [result.json](work/cleanup-priority-20261229-145537/result.json).


## 2026-12-29 · UR-001/002, BUG-009/010/011 · Giới hạn Auto Create
Mặc định 20 proxy mỗi lượt cho Nối, 711Proxy và Auto Create. Giữ cấu hình thủ công, thời gian sticky và tối đa ba lượt của 711Proxy. Khi đủ 15 phút từ createdAt, supervisor xét Stop theo đúng owner trong lần kiểm tra kế tiếp. Chưa xác minh được profile thì vẫn giữ owner. Không sửa chính sách Stop hoặc cleanup.
Đã kiểm thử ranh giới 15 phút, proxy mặc định, tùy chỉnh, hai và ba lượt đo, đóng profile, callback trễ và Stop. Chạy node --import tsx --test --test-concurrency=3 với danh sách trong .audit-snapshots/limits-20261229-162931/suites.txt. Sau khi sửa kỳ vọng mẫu test cũ, kết quả 463 PASS, 0 FAIL, 0 SKIP. npm run typecheck, npm run ui:build và node --check out/main/main.js, out/preload/preload.cjs đều PASS. Diff và snapshot cùng thư mục. Chưa restart, chưa chạy live hoặc đo proxy thật.


## 2026-12-29 · Nối Orbita 159 · BUG-001/005/006 · UR-001/002/004
CURRENT_PHASE = Batch 18 WAIT_WINDOWS. PHASE_STATUS = VERIFIED_INSTALLED. FINDING_STATUS = Khắc phục sai mã băm, chưa xác nhận phiên extension thực.
ROOT_CAUSES = Bản Orbita 159 có chữ ký Windows hợp lệ của Scalehat Technologies Limited. Tệp mới có SHA-256 97ae4ea8201d4b0fd8a383ce31356ed1a7edd61eb6cf5f6f473cf5dc59765ca0. Helper và ASAR cũ chỉ nhận cc17c1e5… tại đường dẫn 159. Native kiểm tra StandardPeer trước khi liên hệ broker. Listener vẫn có thể ready. Phát hiện riêng lúc đóng gói về quyền kế thừa của component, chưa có bằng chứng đó là nguyên nhân lỗi -101.
INVARIANTS = Giữ đường dẫn và hash chính xác, receipt, ACL, phiên và process identity, không nới quyền, không sửa slot hay kết quả. 156 vẫn được xác minh từ receipt. Cập nhật trình duyệt thay đổi file cần xác minh lại.
FILES_CHANGED / COMPLETED_CHANGES = src/desktop/noiReleaseGate.mjs, noiOrbita159.test.ts, noiCompiledReleaseTrust.ts sinh theo bản cài, out và work/native-session-activation/orbita159-refresh gồm native/NoiNativeHost.cs, release/*.mjs, verify-staged.mjs, snapshot baseline, changes.diff và log. Đã khôi phục quyền kế thừa theo thư mục cha trên 184 mục component ở 19 thư mục của 156 và 159. Đã lưu SDDL tại component-acls-before.json, đối chiếu hash các file dữ liệu. Giữ 38 tệp extension và sao lưu bản cài cũ tại C:/Users/HuyHaySuy/Noi-Release-Staging-67aca65c/activation-session-cakQqQ/previous-installed.
TESTS_ADDED / TEST_COMMANDS / TEST_RESULTS = node --import tsx --test src/desktop/noiOrbita159.test.ts xác minh pin mới và từ chối bản cũ, trước sửa 8 qua 3 lỗi, sau sửa 11 qua. node --import tsx --test --test-concurrency=3 với 30 tệp trong suites.txt đạt 343 PASS, 0 FAIL, 0 SKIP, 0 CANCEL, gồm 11 ca trên. npm run typecheck, csc /define:NOI_TEST rồi --self-test, node --check gate, script release, main và preload qua. Đã review diff thay đổi và đối chiếu inventory.
BUILD = Lần đầu physical-audits chặn ACL. Sau khôi phục kế thừa và sửa lệnh gọi Node, release/build-candidate.mjs, verify-staged.mjs, release/activate-candidate.mjs --prepare rồi --install và release/launch-activated.mjs operator thành công. Gói prod-noi-vault-01-portable-20261229T094638Z. Đã kiểm tra không có Orbita, queryDrain trước khi đóng. Đóng Operator tăng generation 19 lên 20 qua Stop, kiểm tra lại khi đã dừng. Sau cài đối chiếu candidate(true), verifyTransaction, receipt, helper, ASAR, browser 156 và 159, verifyCompanionInstallation, listener ready và queryDrain khớp. Operator 10348 phản hồi.
KNOWN_LIMITATIONS / BLOCKERS = Không khởi chạy batch hay thử tài khoản, không xác minh proxy thật. Lần kiểm tra sau mở lại còn 5 slot CREATING trong registry stopped, đã có trước cài. Không tự xóa hay tự resume.
REMAINING_TASKS / NEXT_EXACT_ACTION = Trong lần chạy được phép tiếp theo, kiểm tra admission log của Companion và sự kiện auto-create:noi-proxy ở src/core/autoCreateSupervisor.ts trước expireProxyWait, xác minh profile 159 được nhận và rời WAIT_WINDOWS. Nếu không được nhận, kiểm tra lại SHA-256 mới và chạy src/desktop/noiOrbita159.test.ts trước khi điều tra transport.

## 2026-12-29 · Nối · Chỉ dùng Cliproxy · BUG-001/005/006 · UR-001/002
CURRENT_PHASE = Cliproxy only. PHASE_STATUS = IN_PROGRESS. ROOT_CAUSES = Cấu hình Companion v4 thiếu noiProxy, nhánh mặc định chọn 711 và từ chối trước lần đo đầu. Bản cài cũ đã xác minh. INVARIANTS = Giữ Stop, session, registry, kết quả, quyền truy cập và khóa Cliproxy. Snapshot work/native-session-activation/cliproxy-only/baseline. NEXT_EXACT_ACTION = Bỏ nhánh nhà cung cấp trong ipc.ts tại createNoiLatencyBridge, kiểm tra settingsDraft và noiLatencyBridge.test.ts.
COMPLETED_CHANGES / FILES_CHANGED = ipc.ts nối thẳng rankCliproxy, types.ts bỏ cấu hình cũ, Settings.tsx và settingsDraft.ts bỏ bộ chọn và mật khẩu, gỡ sevenElevenSettings và sevenElevenProxyService cùng test riêng, bỏ tham số auth trên manualCliproxyLatency.ts. TESTS_ADDED = settingsDraft.test.ts, manualCliproxyLatency.test.ts, noiNativeDrain.test.ts. Trước sửa 11 qua 3 lỗi, sau sửa hai file đầu 14 qua. NEXT_EXACT_ACTION = chạy suites.txt với node --import tsx --test --test-concurrency=3, npm run typecheck và xác minh candidate trước khi cài.
TEST_RESULTS = 407 qua 1 lỗi fixture Native dùng chuỗi backslash-n thay vì xuống dòng, typecheck qua. Đã sửa fixture, chạy lại 43 file và build mới. Bản đang chạy dùng cấu hình tương thích provider cliproxy cho cả hai thư mục, đối chiếu các trường khác không đổi. Không cài đè khi Orbita hoạt động.

PHASE_STATUS = VERIFIED_OFFLINE / PREPARED. FINDING_STATUS = Đã bỏ 711 khỏi mã dùng cho Nối. TEST_RESULTS = 408 PASS, 0 FAIL, 0 SKIP, 0 CANCEL trên 43 tệp, gồm 8 test Native. Typecheck và node --check qua. Đã đối chiếu snapshot và diff 12 tệp trong work/native-session-activation/cliproxy-only/changes.diff. BUILD = prod-noi-vault-01-portable-20261229T100856Z đã kiểm tra candidate, verifyTransaction, ASAR, receipt, app/helper và hai trình duyệt. Gói đầu bỏ qua vì fixture test cũ. Chưa cài bản mới. Cả hai settings.json bản hiện tại đã đọc lại và chọn cliproxy. Kiểm tra chính xác gateway global.rotgb.trustsource.live. as.rotgbapi.trustsource.live thuộc bộ lấy proxy riêng của Auto Create. Không chỉnh profile, kết quả hoặc registry. KNOWN_LIMITATIONS = Chưa gọi nhà cung cấp thật hoặc chạy batch. BLOCKERS = 8 phiên Orbita tại lần kiểm tra. REMAINING_TASKS / NEXT_EXACT_ACTION = Khi các phiên đã đóng và Operator cùng Companion đã thoát an toàn, kiểm tra lại registry stopped và candidate() trong work/native-session-activation/cliproxy-only/release/guard.mjs, sau đó chạy node work/native-session-activation/cliproxy-only/release/activate-candidate.mjs --install rồi node work/native-session-activation/cliproxy-only/release/launch-activated.mjs operator. Xác minh listener và kiểm tra sự kiện Nối ở batch được phép tiếp theo.
2026-12-29 • Cliproxy only • PHASE_STATUS = VERIFIED_INSTALLED. Đã chạy release/activate-candidate.mjs --install trong work/native-session-activation/cliproxy-only, bản prod-noi-vault-01-portable-20261229T100856Z. Sau khi thoát Operator cũ, generation 3, stopped, 9 slot. Sao lưu ở %LOCALAPPDATA%\GoLogin UI Automation\registry-reset-20261229-oscTnG\auto-create-registry.json, thay registry batch bằng emptyAutoCreateRegistry qua atomicUpdateJson, không đổi receipt. Đã chạy release/launch-activated.mjs operator, PID 16984, Responding True, mode stopped, slots 0, generation 0. Companion ban đầu broker-missing, đã xác minh lại ready và queryDrain sau khởi động. Chưa chạy batch thật. NEXT_EXACT_ACTION = Khi người dùng chạy batch, đối chiếu /v1/status trong noiLatencyBridge.ts và log Native để xác minh proxy Cliproxy thật.

### UR-006 • 2026-12-29 • Auto Create 6 slot
ROOT_CAUSES = autoCreateProduction.ts cố định 3 hàng ở bốn điểm đặt cửa sổ. INVARIANTS = 6 slot dùng 2 hàng × 3 cột theo targetSlots của batch, giữ nguyên ô theo slot, mọi cấu hình khác giữ 3 hàng. TESTS_ADDED = src/core/autoCreateSupervisor.test.ts, 2 test đã qua sau khi thêm AutoCreateSupervisor.placementRows và dùng trong create, Nối, retry và rotate. Snapshot và log tại work/auto-create-six-grid. Chưa restart batch đang chạy.
UR-006 cập nhật cho yêu cầu 6 slot • VERIFIED_OFFLINE. Số slot cấu hình 6 dùng 2 hàng, mỗi hàng 3 cửa sổ, các cấu hình khác giữ lưới trước đây. FILES_CHANGED = src/core/autoCreateSupervisor.ts, src/core/autoCreateProduction.ts, src/core/autoCreateSupervisor.test.ts và out/main/main.js. TEST_COMMANDS = node --import tsx --test --test-concurrency=3 (Get-Content work/auto-create-six-grid/suites.txt), npm.cmd run typecheck, node --import tsx work/auto-create-six-grid/build.ts và node --check out/main/main.js. TEST_RESULTS = Hai test mới thất bại trước khi thêm getter, sau sửa 257 PASS 0 FAIL 0 SKIP trên 12 tệp. Typecheck, build và cú pháp đạt. Đã kiểm tra changes.diff, compiled.diff và đối chiếu toàn bộ out, chỉ main.js thay đổi. Không thay Companion/ASAR, không ghi registry, không khởi động lại khi batch chạy. KNOWN_LIMITATIONS / NEXT_EXACT_ACTION = Sau khi Operator được mở lại, kiểm tra arrangeOwnedProfile trong autoCreateProduction.ts và quan sát vị trí slot 1, 4, 6 khi bật Auto Create 6 slot và khi bù slot. Chưa kiểm chứng bố cục mới trên cửa sổ thật.

## 2026-12-30 · UR-001/002, BUG-009/010/011 · Thời hạn slot Auto Create 20 phút

Theo yêu cầu mới, src/core/autoCreateLimits.ts đổi thời hạn mỗi slot từ 15 lên 20 phút kể từ createdAt. Giữ nguyên chờ proxy Nối 480 giây và điều kiện xác minh owner. Cập nhật autoCreateSupervisor.test.ts và autoCreateStopSafety.test.ts. Test mới phát hiện bản cũ đóng ở phút 15. Sau sửa, giữ slot tại phút 15 và 19 phút 59,999 giây, xét Stop từ đúng 20 phút. Diff, baseline và logs ở work/auto-create-slot-20m. Chạy node --import tsx --test --test-concurrency=3 với các tệp trong suites.txt. Kết quả 999 đạt, 1 lỗi trước khi kết thúc tiến trình test bị treo trong autoCreateCompletionCleanupRace.test.ts. Chạy riêng node --import tsx --test --test-timeout=5000 trên cả hai bản cùng tái hiện 17 đạt, 1 lỗi, 1 hủy ở hai test saved success. Không sửa luồng đó. Chạy lại Supervisor, StopSafety, DeadlineObservation, DeadlineRetry, NoiReviewCleanup, StopLog đạt 243, 0 lỗi. npm.cmd run typecheck, node --import tsx work/auto-create-slot-20m/build.ts và node --check main, preload, renderer đạt. Đã cập nhật out, giữ asset cũ cho phiên đang mở. Chưa restart hay chạy batch thật. Lần mở Operator tiếp theo nạp giới hạn mới.
## 2026-12-30 · UR-006, BUG-006/007/015 · Chờ xác minh tiến trình trước khi xếp cửa sổ
Sau Run, nếu lần quét thứ hai không tìm thấy trình duyệt chính và một tiến trình chưa đọc được đã biến mất hoặc đọc được trở lại, waitForPlacementProcess tiếp tục quét trong giới hạn 25 giây cũ. Chỉ áp dụng ở src/core/chatgptLoginBatchService.ts. Không suy ra đã đóng, không chạy Run lại, không đổi điều kiện Stop hoặc cấp quyền. Log 04-08-05-276Z ghi 5 placement_failed UNCONFIRMED trong 95 lệnh Run đầu, không ghi chi tiết để phân biệt hai trường hợp. Hai test mô phỏng ở src/chatgptLaunchHoldBatch.test.ts tái hiện lỗi trước sửa. Thêm kiểm tra hết hạn và PID được dùng lại.
Tại work/placement-startup-20261230 có baseline, before.log, changes.diff, compiled.diff, suites.txt và regression.log. Đã chạy node --import tsx --test --test-concurrency=3 (Get-Content work/placement-startup-20261230/suites.txt) trên 13 tệp, 193 đạt, 0 lỗi, 0 bỏ qua. npm.cmd run typecheck, node --import tsx work/placement-startup-20261230/build.ts, node --check out/main/main.js đạt. Đã đối chiếu bản build chỉ đổi một dòng điều kiện, cập nhật out/main/main.js cho lần mở sau. Chưa chạy toàn bộ test dự án hay xác minh live, giữ nguyên phiên đang chạy. Sau khi mở lại, đối chiếu các run_dispatched với placement_verified, placement_failed và PLACEMENT_PROCESS_TIMEOUT trong log mới.


## 2026-12-30 — Missing Uzbekistan noi-status prevention (IN_PROGRESS)

ROOT_CAUSES = Source/installed copies previously lacked the declared options page. GoLogin installed copy implementation is recursive. No proof of which historical writer deleted the directory. Uzbekistan sync was stuck at 1.0.82 with a separate stale asset list; Operator only reconciled Login Helper.
INVARIANTS = Preserve manifest/key/version and all non-status resources when restoring Uzbekistan. Do not copy Helper-specific JavaScript into Uzbekistan. Missing assets repaired before Auto Create creation; unexpected existing bytes are retained and reported.
COMPLETED_CHANGES = Shared packaging asset list; sync version follows source; status recovery resources bundled into Operator.
TEST_RESULTS = Pending.
BLOCKERS = None for offline changes. Historical deleting writer unknown.
NEXT_EXACT_ACTION = Implement and test syncUzebekistanNoiStatus from existing GoLogin extension synchronization, then package tests and typecheck/build.
EVIDENCE = C:\Users\HuyHaySuy\Downloads\gologin-ui-automation\work\noi-status-permanent-20261230-200627


## 2026-12-30 — NOI-STATUS-RECURRENCE offline verification complete, activation pending

FINDING_STATUS = FIXED_OFFLINE for missing-asset preflight and stale packaging/sync inventory. Historical deleting writer remains UNCONFIRMED.
ROOT_CAUSES = Uzbekistan source/copies previously lacked the declared options page. GoLogin copy source is recursive, so a claim that GoLogin discards nested folders is unsupported. Operator pre-create synchronization repaired only Login Helper. Uzbekistan standalone sync expected 1.0.82 and had diverged from the current package asset list.
INVARIANTS = Restore absent Uzbekistan options assets only when manifest name, stable key and options_ui.page match. Preserve manifest, worker, profile metadata and unknown existing bytes. Publish each complete file atomically without replacing a concurrent winner. Repeated calls and partial-publication recovery preserve the same result.
COMPLETED_CHANGES = Bundled four approved Uzbekistan-specific resources into Operator. Added pre-create reconciliation through syncChatGptExtensionToGoLoginUserExtensions, which existing Auto Create auto-login and registration flows await. Shared extension-assets.json for build and standalone sync. Standalone sync uses source version, prevalidates all resources and copies manifest last. Windows 8.3 path and PowerShell 5 compatibility verified.
FILES_CHANGED = Operator src/core/chatgptExtensionSyncService.ts, src/core/uzebekistanNoiStatusAssets.ts (new), src/core/uzebekistanNoiStatusSync.ts (new), src/uzebekistanNoiStatusSync.test.ts (new), src/chatgptExtensionSyncService.test.ts; Uzbekistan extension-assets.json (new), build-extension.ps1, sync-gologin-extension.ps1, tests/extension_packaging.test.js, tests/test_extension_package.py; progress documents and compiled out/main/main.js.
TESTS_ADDED = 9 restoration tests, 1 existing GoLogin synchronization integration test, 4 standalone packaging/sync tests.
TEST_RESULTS = 27 focused Operator tests PASS; 239 affected regression tests PASS; 9 package/sync tests PASS; 5 Python package/syntax tests PASS. Total 280 PASS / 0 FAIL / 0 SKIP. Initial development failures were fixed and these are final successful reruns.
TEST_COMMANDS = node --import tsx --test src/uzebekistanNoiStatusSync.test.ts src/chatgptExtensionSyncService.test.ts; node --test C:/New_folder/Code/python/Uzebekistan/tests/extension_packaging.test.js; python -m unittest discover -s C:/New_folder/Code/python/Uzebekistan/tests -p test_extension_package.py -v; node --import tsx --test --test-concurrency=3 src/quickCreate.test.ts src/quickCreateAssignmentBinding.test.ts src/core/autoCreateProduction.test.ts src/core/autoCreateProductionAdapters.test.ts src/core/autoCreateFreshStart.test.ts src/core/autoCreateStopSafety.test.ts src/core/autoCreateCapabilities.test.ts src/chatgptRegistrationAccountStore.test.ts src/chatgptRegistrationRecovery.test.ts.
BUILD_RESULTS = Staged main build PASS and installed byte-for-byte to out/main/main.js after confirming previous main had not changed since snapshot. Existing Operator process was left running. Built Uzbekistan ZIP includes exactly 31 approved relative paths; every archived file matches source bytes. node --check on main, changed JS test and two options-page scripts PASS. Built-in Python test also checks packaged JS.
DIFF_REVIEW = Reviewed snapshot diff. Existing business workers, manifests, keys, proxy configuration, registry and running profile state unchanged by these changes. No standalone full-extension --Apply run against live profiles.
LIVE_AUDIT = 23 matching-key Uzbekistan copies checked, all four status assets match approved source, 0 additional repairs needed.
KNOWN_LIMITATIONS = Existing process still has previous main loaded. Reconciliation is at existing pre-create sync gate for auto-login/registration, not a filesystem watcher and not a guarantee against an external deletion or remote overwrite after that gate. Complete unknown newer/custom asset contents are deliberately retained and reported instead of overwritten. No new paid proxy request, profile/account creation or cloud upload was executed as validation. Atomic file publication is process-crash retry safety, not proof of durability under sudden machine power loss.
BLOCKERS = Activation/runtime verification needs an Operator restart while an active 9-slot batch exists. Latest observed slots include CREATING, WORKFLOW_ACTIVE, LOGIN_PENDING and cleanup/review states. Do not kill or clear this batch to activate a build without user authorization.
REMAINING_TASKS = Obtain authorization for orderly stop/restart or wait for user-chosen idle window; then launch existing Operator with new out/main/main.js and verify a real subsequent Auto Create preparation log and options-page loading. Historical source of removed resources remains unproven.
NEXT_EXACT_ACTION = Check current registry mode and active slots without printing account data. Once restart is authorized/safe, orderly-stop via Operator controls, restart through existing launcher, confirm bundled syncUzebekistanNoiStatus executes in Auto Create and recheck installed noi-status files. Do not rewrite registry or start a paid batch for this verification without authorization.

EVIDENCE = C:\Users\HuyHaySuy\Downloads\gologin-ui-automation\work\noi-status-permanent-20261230-200627

FINAL_TYPECHECK = PASS, node node_modules/typescript/bin/tsc --noEmit, final run completed without diagnostics.

## 31/12/2026 · BUG-030, BUG-023, UR-001/002/007/008/015 · Hồi quy offline

Đã tái hiện hai lỗi quyền xóa và ba lỗi kiểm thử cleanup sau khi tách chờ reducer. Xóa yêu cầu stopped, không còn slot, không có workflow chờ và tệp còn đúng phiên bản khi giữ khóa. Terminal success được xếp lịch riêng sau khi lưu intent. Một completion hợp lệ sau claim không chặn Stop. Owner thay đổi hoặc mất ACK không cho phép Stop trùng. Chưa xác minh nguyên nhân sự cố live BUG-030.
Bằng chứng tại work/success-view-20261231-014914. Chạy node --import tsx --test với operator-final.txt và extra-gate.txt, có hook resolve-trial.cjs nạp verifier thật. Chạy lại autoCreateCompletionCleanupRace.test.ts đạt 34/34, chỉ tính thêm 1 ca mới. node --test với uz-final.txt đạt 122/122. Tổng 1.560 PASS, 0 FAIL, 0 SKIP, 0 CANCELLED. Các lệnh và danh sách thay đổi ở cuối AUTO_CREATE_FIX_PROGRESS.md.
npm.cmd run typecheck, npm.cmd run ui:build, node --check 44 tệp và node work/success-view-20261231-014914/preview.cjs post đều đạt. Cảnh báo kích thước JS renderer. Chưa kích hoạt build trong tiến trình thật, chưa kiểm chứng trên GoLogin, Native và clipboard thật. Không xóa dữ liệu thật.


## 31/12/2026 · Auto Create · Giao diện hai chỉ số và thanh điều khiển

Liên quan UR-001/002 và các luồng xem kết quả, Pause, Resume, Start, Stop. Chỉ đổi phần hiển thị trong AutoCreate.tsx, styles.css, images/autoCreateSummit.svg và images/autoCreateFlight.svg cùng kiểm thử autoCreateMetrics.test.ts. Giữ cách đếm, vị trí email theo danh sách gốc, điều kiện bật nút và callback. Giữ tỷ lệ nguyên làm tròn xuống trên nhãn, dùng giá trị chi tiết cho thanh tiến độ và aria-valuenow. Không cập nhật trạng thái các lỗi vận hành.
Bằng chứng trong work/auto-create-header-1798659587911. Đặt $w='work/auto-create-header-1798659587911'. Chạy npm.cmd run ui:build, npm.cmd run typecheck và node "$w/preview.cjs" final. Chạy $targets=Get-Content "$w/tests.txt" rồi node --import tsx --test --test-concurrency=3 --test-reporter=tap @targets. Đạt 49/49, 0 lỗi. Build có cảnh báo về kích thước chunk renderer. Đã xem diff so với bản trước trong before.
Các lần thử ban đầu báo lỗi bố cục ở số 999. Đã sửa cấu trúc hai thẻ, tách dòng mô tả và sửa phép đo scrollWidth/clientWidth để đọc từ phần tử DOM. Lần cuối đạt kiểm tra Electron trên bản build tách biệt, gồm trạng thái trống, đang chạy, nút thao tác, hộp thoại và số 3–8 chữ số. Đã chụp các ảnh final-*.png và đối chiếu cùng 15 đánh giá độc lập. Dữ liệu, IPC và clipboard trong preview là mô phỏng. Chưa chạy batch thật hay khởi động lại Operator đang dùng.
