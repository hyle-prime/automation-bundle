# Plan điều tra và sửa Register bị dừng ở OTP email

Ngày lập: 06/09/2026, múi giờ Asia/Saigon (UTC+7).

Phạm vi: lô 12 profile TH-5790–TH-5801; chờ email, nhận OTP, bàn giao cho extension, xử lý lỗi và hiển thị trạng thái từng profile. Đây là tài liệu bàn giao cho AI triển khai. Chưa có bản sửa production trong lượt điều tra này.

## 1. Kết luận cần đọc trước khi sửa

[FACT] Hai profile TH-5791 và TH-5793 kết thúc với `PROVIDER_ORDER_TERMINAL`, thông báo `Email provider order entered terminal status cancelled.`. Chúng đã vào trang OTP nhưng không có sự kiện `registration:otp-received` hoặc `totp_released` trong log của lô này.

[FACT] Đọc lại đúng hai đơn bằng GET API lúc 06:46:29–06:46:30 ngày 06/09 xác nhận HTTP 200, `status=cancelled`, `otp=[]`. Order ID và email khớp kết quả lưu của từng profile. Không có bằng chứng trong dữ liệu đã thu rằng API trả OTP nhưng ứng dụng bỏ qua ở hai trường hợp này.

[FACT] Code hiện tại coi tình trạng trên là lỗi terminal, kết thúc worker, gỡ job khỏi bridge và để browser mở. Vì vậy browser còn nằm ở form OTP không có nghĩa job vẫn đang đợi.

[UNKNOWN] Ai/hệ thống nào hủy hai đơn, vì sao hủy và OTP người dùng nhìn thấy trên web có thuộc chính hai đơn này không. Snapshot API không có `cancelledAt`, tác nhân hủy hoặc lịch sử thay đổi trạng thái. Không được kết luận ứng dụng đã tự hủy đơn chỉ từ sự kiện cleanup.

[FACT] Cùng lô có chín kết quả SUCCESS và một profile TH-5790 kẹt trước OTP. Không gộp cả ba profile còn lại vào một lỗi nhập OTP.

[STRONG INFERENCE] Vấn đề người dùng thấy gồm hai lớp: nguồn OTP không cung cấp mã cho job đã kết thúc; trạng thái kết thúc không được thể hiện rõ trên browser/UI khi một worker khác vẫn còn chạy. Tăng thời gian gõ hoặc tăng toàn bộ timeout không giải quyết được một đơn đang bị API đánh dấu cancelled.

**Mục tiêu sửa:** job có OTP hợp lệ trong thời gian được phép phải tiếp tục đúng profile; lỗi mạng tạm thời phải có khả năng hồi phục; đơn hết hiệu lực phải dừng rõ lý do, không treo giả và không báo SUCCESS. Không thể cam kết tự điền một OTP mà provider chưa cung cấp.

## 2. Artifact và phạm vi bằng chứng

Repo: `C:/Users/HuyHaySuy/Downloads/gologin-ui-automation`.

- [Log lô 12 profile](C:/Users/HuyHaySuy/Downloads/gologin-ui-automation/logs/2026-09-05T23-09-35-772Z-register-chatgpt.jsonl): đã đọc toàn bộ 1.000 dòng có sẵn ở lần chụp phân tích. File vẫn có thể được nối thêm; mốc cuối của snapshot là `2026-09-05T23:43:24.188Z`.
- [Kết quả từng run](C:/Users/HuyHaySuy/Downloads/gologin-ui-automation/artifacts/registration-results.json): đối chiếu các entry có `profile_name` tương ứng, không xuất email hoặc credential.
- Helper được log xác nhận: `v0.1.103 build 20260905-register-rerender-recovery`. Input telemetry ghi `Chrome/150.0.0.0`.
- Snapshot API: chỉ GET ba đơn hiện có, gồm hai đơn lỗi và TH-5794 làm đối chứng. Không tạo/hủy đơn, không gửi lại OTP, không thao tác browser.
- Đối chiếu sáu log Register gần nhất: 57 sự kiện cấp email, không thấy một order ID được cấp cho nhiều profile trong phạm vi đó. Kết quả này không chứng minh mọi dạng race condition đều đã được loại trừ.
- Hai lô trước đó có thêm bảy kết quả `PROVIDER_ORDER_TERMINAL` với thông báo cancelled: TH-5736, TH-5737, TH-5738, TH-5747, TH-5748, TH-5749, TH-5753. Đây là dấu hiệu lặp lại; chưa đọc API từng đơn cũ.

JSON pointer dùng để tìm lại hai kết quả lỗi, không phụ thuộc thứ tự hiển thị:

| Profile | JSON pointer trong registration-results.json |
| --- | --- |
| TH-5791 | `/runs/3aa281e8-929c-4073-b221-a8193c150295` |
| TH-5793 | `/runs/75e3fc9f-3ee7-4681-b427-a57e08cac4b6` |

### 2.1. Bảng toàn bộ lô

Thời gian trong bảng là giờ Việt Nam, ngày 06/09/2026. “Chờ OTP” đo từ sự kiện browser vào OTP đến lúc Operator nhận mã, hoặc đến lúc worker kết thúc nếu không nhận được. Đây không phải toàn bộ thời gian giao email.

| Profile | Browser vào OTP | Operator nhận OTP | Chờ OTP | Kết quả theo artifact | Dòng log quan trọng |
| --- | --- | --- | --- | --- | --- |
| TH-5790 | Chưa ghi nhận | Chưa ghi nhận | Không áp dụng | Đang quan sát password_choice ở cuối snapshot | 717, 750, 984–1000 |
| TH-5791 | 06:16:49.895 | Không ghi nhận | 11 phút 07.095 giây | PROVIDER_ERROR / cancelled lúc 06:27:56.993 | 467, 679, 991–992 |
| TH-5792 | 06:17:00.414 | 06:17:01.864 | 1.450 giây | SUCCESS | 705, 710, 979 |
| TH-5793 | 06:16:56.382 | Không ghi nhận | 10 phút 57.420 giây | PROVIDER_ERROR / cancelled lúc 06:27:53.804 | 465, 691, 989–990 |
| TH-5794 | 06:16:38.394 | 06:16:45.914 | 7.520 giây | SUCCESS | 661, 672, 907 |
| TH-5795 | 06:16:58.385 | 06:17:00.185 | 1.800 giây | SUCCESS | 697, 703, 969 |
| TH-5796 | 06:17:03.537 | 06:17:04.693 | 1.156 giây | SUCCESS | 722, 726, 964 |
| TH-5797 | 06:16:55.158 | 06:16:56.826 | 1.668 giây | SUCCESS | 687, 692, 916 |
| TH-5798 | 06:17:07.909 | 06:17:08.751 | 0.842 giây | SUCCESS | 733, 735, 953 |
| TH-5799 | 06:17:00.994 | 06:17:06.022 | 5.028 giây | SUCCESS | 708, 728, 983 |
| TH-5800 | 06:16:58.161 | 06:16:59.579 | 1.418 giây | SUCCESS | 696, 700, 967 |
| TH-5801 | 06:17:03.309 | 06:17:04.392 | 1.083 giây | SUCCESS | 719, 724, 976 |

SUCCESS ở đây là kết quả do ứng dụng ghi nhận, không phải một lần kiểm thử browser độc lập của lượt điều tra này. Log cũng có chín sự kiện `registration:account-record-persisted`.

### 2.2. Snapshot API đã làm sạch

| Thuộc tính | TH-5791 | TH-5793 | TH-5794 đối chứng |
| --- | --- | --- | --- |
| HTTP | 200 | 200 | 200 |
| status | cancelled | cancelled | completed |
| otp.length | 0 | 0 | 1 |
| Order ID khớp kết quả local | Có | Có | Có |
| Email khớp kết quả local | Có | Có | Có |
| createdAt | 06:15:31 | 06:15:32 | 06:15:32 |
| codeDeadlineAt | 06:45:31 | 06:45:32 | 06:45:32 |
| rentExpiresAt | 06:15:31 ngày 07/09 | 06:15:32 ngày 07/09 | 06:15:32 ngày 07/09 |
| receivedAt của mã | Không có | Không có | 06:16:43 |

Schema phản hồi: `success`, `data`; trong data có `orderId`, `service`, `email`, `status`, `price`, `otp`, `codeDeadlineAt`, `rentExpiresAt`, `createdAt`. Entry OTP của đơn đối chứng có `code`, `receivedAt`.

[FACT] Hai worker lỗi kết thúc khoảng 17 phút rưỡi trước `codeDeadlineAt` hiện trả về. Lỗi được lưu là cancelled, không phải `OTP_TIMEOUT`. Không đổ lỗi cho giới hạn 15 phút của Python worker trong lô này.

[UNKNOWN] Deadline trong snapshot hiện tại có từng thay đổi hay không. Không suy ngược toàn bộ lịch sử provider từ một lần GET muộn.

## 3. Đường đi lỗi trong code hiện tại

### 3.1. Chuỗi đã xác định

```text
Browser báo registration_otp_step
  → Operator gọi waitForRegistrationEmailOtp
  → nhánh OtpGmail chạy Python email-wait
  → GET order trả cancelled, không có candidate OTP được chấp nhận
  → ProviderError(PROVIDER_ORDER_TERMINAL, retryable=false)
  → Python trả WorkerError, exit 2
  → TypeScript ném lại lỗi
  → Register ghi nhận failed / PROVIDER_ERROR
  → cleanup được đánh giá, log cancelled=false
  → clearNonce + disposeRegistrationFlowRuntime
  → profile vẫn mở ở trang OTP
```

Thứ tự source cần đọc:

| Vị trí | Vai trò và điều phải giữ đúng |
| --- | --- |
| [registrationEmailProviderService.ts:67](C:/Users/HuyHaySuy/Downloads/gologin-ui-automation/src/core/registrationEmailProviderService.ts:67) | Router provider. Lô này dùng otpgmail; không suy đoán Gmail94 là nguồn lỗi. |
| [chatgptRegistrationService.ts:861](C:/Users/HuyHaySuy/Downloads/gologin-ui-automation/src/core/chatgptRegistrationService.ts:861) | Bắt đầu provider wait sau OTP stage; first notBefore lấy từ orderCreatedAt. |
| [otpGmailService.ts:105](C:/Users/HuyHaySuy/Downloads/gologin-ui-automation/src/core/otpGmailService.ts:105) | Chia deadline dài thành các worker window tối đa 900.000 ms; chỉ chuyển window khi OTP_TIMEOUT đủ thời lượng. |
| [email_provider.py:514](C:/Users/HuyHaySuy/Downloads/gologin-ui-automation/python/chatgpt_registration/email_provider.py:514) | Poll, chọn candidate theo index/timestamp, rồi mới kiểm tra terminal status và deadline. |
| [cli.py:206](C:/Users/HuyHaySuy/Downloads/gologin-ui-automation/python/chatgpt_registration/cli.py:206) | WorkerError hiện chỉ có category, message, retryable; không mang checkpoint hay lý do deadline chi tiết. |
| [chatgptRegistrationService.ts:955](C:/Users/HuyHaySuy/Downloads/gologin-ui-automation/src/core/chatgptRegistrationService.ts:955) | Lỗi provider thoát vòng orchestration và trở thành kết quả terminal. |
| [chatgptRegistrationService.ts:1022](C:/Users/HuyHaySuy/Downloads/gologin-ui-automation/src/core/chatgptRegistrationService.ts:1022) | Cleanup, xóa job và bỏ listener. `keepOpen` trong outcome không đồng nghĩa window thực sự bị đóng. |
| [chatgptExtensionBridge.ts:597](C:/Users/HuyHaySuy/Downloads/gologin-ui-automation/src/core/chatgptExtensionBridge.ts:597) | clearNonce xóa job và scrub dữ liệu; không tự giữ một kết quả terminal để helper đọc lại. |
| [content.js:1287](C:/Users/HuyHaySuy/Downloads/gologin-ui-automation/extensions/chatgpt-login-helper/content.js:1287) | requestRegistrationOtp đổi mọi response không hợp lệ thành null. |
| [content.js:3048](C:/Users/HuyHaySuy/Downloads/gologin-ui-automation/extensions/chatgpt-login-helper/content.js:3048) | Nhánh OTP gặp null thì đợi rồi poll tiếp, không phân biệt provider pending với job đã mất. |

### 3.2. Điểm dễ kết luận nhầm

- [FACT] `registration:profile-left-open` dùng `status=success` để diễn tả việc để cửa sổ mở. Trong cùng event, `details.terminalStatus=failed`. Không tính event này thành đăng ký thành công.
- [FACT] `registration:provider-cleanup` ở hai profile ghi `cancelled=false`. Error cancelled đã được nhận ở nhánh polling trước cleanup. Với source hiện tại, cleanup không phải lời giải thích trực tiếp cho lần lỗi này.
- [FACT] Provider chọn candidate trước khi kiểm tra terminal status. Không đề xuất “đưa kiểm tra OTP lên trước cancelled” như một bản sửa mới: code đã làm vậy.
- [FACT] `registrationWaitBudget` chặn mọi wait bởi deadline gốc, mặc định 60 phút. Cơ chế này không làm đơn provider đã hủy tự sống lại.
- [FACT] Lô này không có `registration:otp-received` tại hai profile lỗi; chưa đi tới nhánh gõ OTP. Sửa tốc độ nhập hoặc selector không xử lý được nguyên nhân upstream đã xác nhận.

## 4. Danh mục vấn đề và độ chắc chắn

| ID | Kết luận | Bằng chứng | Mức ưu tiên |
| --- | --- | --- | --- |
| R01 | [FACT] Hai đơn lỗi đang cancelled và API không có OTP | Kết quả local + ba GET đối chứng | P0: làm rõ với provider và hiển thị đúng |
| R02 | [FACT/source] Lỗi terminal làm gỡ worker/bridge trong khi cửa sổ vẫn mở | service.ts:955–1051 | P0: trạng thái cuối phải tới UI/helper |
| R03 | [FACT/source] Pending, mất bridge và terminal bị gộp thành null ở hàm lấy OTP | content.js:1287–1299, 3078–3082 | P0: phân loại response |
| R04 | [FACT/reproduced] Ba lỗi GET retryable liên tiếp có thể làm worker thoát dù còn OTP ở response kế tiếp | Mock trên source hiện tại + wrapper test | P1: hồi phục lỗi GET trong deadline |
| R05 | [FACT/source] Mọi lần wait đều xét codeDeadlineAt; chưa tách nhận mã đầu và nhận mã tiếp theo | email_provider.py:568–570 | P1: xác minh hợp đồng và phân loại deadline |
| R06 | [FACT/source] Error từ Python không trả lease/cursor cập nhật; đổi worker có thể mất tiến độ quan sát | cli.py:206–214, otpGmailService.ts:WorkerError | P1: checkpoint không chứa OTP |
| R07 | [FACT/source] Retry-After/status HTTP không đi hết qua WorkerError tới coordinator | ProviderError có field; WorkerError chưa có | P1: giữ chỉ dẫn retry qua boundary |
| R08 | [FACT/source] Sáu lần release OTP dùng chung bộ đếm; code helper chưa sử dụng receiptId để phân biệt giao mã với submit | bridge.ts:1571–1582; content.js:3078–3111 | P2: regression khác, chưa gây lỗi lô này |
| R09 | [FACT/source] Bảng kết quả Register dùng lastResult; kết quả batch tổng hợp sau runWorkerPool | service.ts:1712–1789; RegisterChatGpt.tsx:143–148 | P1: cập nhật từng item ngay |
| R10 | [FACT/log] TH-5790 kẹt password_choice, activation có ok=true nhưng clicks=0, rồi action_replay=blocked | Log 717, 750, 984–1000 | Tách nhánh chẩn đoán riêng |

Không đánh dấu R04–R08 là nguyên nhân đã xảy ra ở TH-5791/5793. Chúng là rủi ro liên quan cần regression khi sửa hệ thống chờ OTP muộn.

## 5. Invariant bắt buộc của bản sửa

1. Giữ happy path hiện có: email → password → OTP → profile → callback/onboarding → MFA → persistence. Không viết lại luồng chỉ vì một lỗi polling.
2. Giữ timing hiện tại, profile/proxy assignment, window arrange, provider lựa chọn và các cài đặt account của người dùng.
3. Một run sở hữu một profile và một email order đã cấp. Không tạo đơn mới khi GET lỗi; không đổi email giữa transaction đang chạy.
4. Giữ song song giữa các profile. Mỗi profile chỉ có một bộ điều phối và một action đang chạy trên document của nó.
5. Deadline gốc không được gia hạn mỗi lần poll, reload, reopen hoặc đổi worker. Phân biệt deadline job, worker window, provider first-code và rental.
6. Pending và lỗi mạng retryable không phải terminal. Cancelled xác nhận, credential lỗi, order mismatch và hết quyền thuê không được retry vô hạn.
7. Profile không bị tự đóng trên success, failure, timeout hoặc retry. Người dùng giữ quyền đóng/mở thủ công.
8. Mã được nhìn thấy, được giao cho helper, được điền, được submit và được website chấp nhận là các mốc riêng.
9. Không ghi OTP, password, TOTP secret, bearer key, raw nonce vào log, fixture, plan hoặc ảnh chẩn đoán. Giữ nguyên cơ chế lưu account hiện có, không mở hay sửa TXT credential để điều tra lỗi OTP.
10. Chỉ báo SUCCESS khi các điều kiện hiện có, gồm ghi tài khoản thành công, đều đã được xác nhận. Lỗi provider cần được hiển thị trung thực.

## 6. Kế hoạch triển khai theo thứ tự

### P0-A — Khóa bằng chứng, tái hiện đúng lỗi trước

File chính: tests provider, tests service coordinator; chưa đổi DOM.

1. Đọc lại log và hai JSON pointer ở phần 2; xác minh phiên bản source bằng hash ở cuối tài liệu.
2. Tạo fixture đã làm sạch từ schema quan sát: order đúng profile, `waiting_code → cancelled`, `otp=[]`, code deadline/rental còn hiệu lực khi lỗi được quan sát.
3. Viết test coordinator chứng minh kết quả per-profile kết thúc rõ `PROVIDER_ORDER_TERMINAL`, cửa sổ còn mở, sibling đang chạy không bị abort.
4. Thêm test UI/result cho trường hợp 9 success, 2 provider terminal, 1 pending. Không được hiển thị cả 12 như còn đang làm việc; cũng không yêu cầu terminal provider phải success.
5. Kiểm tra log không có POST cancel trước sự kiện provider terminal của fixture. Cancellation cleanup phải có nguồn gọi rõ ràng.

Điều kiện qua bước: có test tái hiện đúng “job đã failed nhưng nhìn browser tưởng đang treo”, không gán nhầm thành “code nhập OTP bị lỗi”.

### P0-B — Xác minh khác biệt webmail/dashboard và API

Đây là nhánh thu thập bằng chứng, không phải giả định có thể sửa local để provider trả mã.

1. Với chính TH-5791 và TH-5793, ánh xạ email/order local vào đơn đang hiển thị trên provider dashboard bằng đối chiếu tại máy. Trong tài liệu trao đổi chỉ giữ tên profile hoặc alias order.
2. Cần ghi: nguồn trang đang xem, order khớp hay không, trạng thái, số mã, receivedAt, thời điểm người dùng nhìn thấy; không cần giá trị mã.
3. Nếu dashboard có mã còn GET cùng đơn vẫn `otp=[]`, ghi nhận API/dashboard mismatch. Gửi provider metadata hai phía và timestamp; không đoán endpoint webmail nội bộ.
4. Cần provider xác nhận nguồn hủy, thời điểm hủy, có tự hủy/refund hay thao tác từ dashboard/API khác, và mã có thể xuất hiện sau cancelled hay không.
5. Xác minh semantics `codeDeadlineAt`: hạn nhận mã đầu tiên hay hạn mọi mã. Xác minh rental 24h sau lần nhận đầu tiên và trạng thái đơn cho phép nhận thêm mã.
6. Nếu provider vẫn xác nhận cancelled và không có mã: bản sửa đúng là kết thúc rõ lý do. Không tự mua lại, hồi sinh đơn, đổi order ID hoặc bỏ qua terminal status.

Nếu chưa có các câu trả lời trên, vẫn triển khai được P0-C, P0-D và kiểm thử bằng fixture. Không được tuyên bố đã giải quyết nguồn OTP thiếu của hai đơn này.

### P0-C — Trả trạng thái có phân loại từ Operator tới helper

File chính: `chatgptExtensionBridge.ts`, `content.js`, các type liên quan và tests bridge.

1. Giữ hình dạng response hiện có khi có OTP; bổ sung cách phân biệt ít nhất: pending, available, transport unavailable, provider terminal, deadline expired, wrong/unknown job, helper version mismatch.
2. Không đổi tất cả response lỗi thành null. Hàm requestRegistrationOtp phải trả kết quả có loại rõ, bao gồm reason an toàn và khả năng retry. Không đưa provider raw message vào DOM không qua làm sạch.
3. `pending`: tiếp tục chờ với cadence hiện có và deadline gốc.
4. `transport unavailable`: giữ phase hiện tại, backoff có giới hạn; dùng cơ chế reconnect hiện có. Không xem đó là mã sai, không tiêu ngân sách submit/resend.
5. `terminal`: hiển thị lý do, dừng yêu cầu mã cho run đó; không để helper chỉ hiện `registration_otp_step` vô thời hạn.
6. Worker kết thúc cần ghi/báo outcome trước khi gỡ listener. Nếu cần helper đọc terminal sau cleanup, dùng bản ghi terminal ngắn hạn chỉ chứa mã lỗi, profile/run correlation và expiry; không giữ code hay credential trong bản ghi này.
7. Giới hạn thời gian/số lượng bản ghi terminal; tránh leak bộ nhớ. Unknown nonce thực sự vẫn bị từ chối và không bị biến thành job có thể resume.
8. Khi job còn active nhưng transport mất, cho phép reconnect. Khi job thật sự terminal, reload/reopen phải giải thích vì sao không tiếp tục; không tự tạo run mới.
9. Cả kiểu response cũ/mới phải được kiểm thử trong quá trình cập nhật extension. Mismatch version cần thông báo rõ thay vì loop.

Điều kiện qua bước: helper hiển thị terminal hoặc reconnecting có lý do; không còn vòng null-poll không phân biệt trạng thái sau khi worker chết.

### P0-D — Làm rõ log và trạng thái từng profile

File chính: `chatgptRegistrationService.ts`, `otpGmailService.ts`, `cli.py`, UI Register/store nếu cần.

1. Phát `registration:profile-terminal` ngay khi từng run kết thúc, với outcome thật: success/failed/stopped, state, errorCategory và phase cuối. Đừng chờ toàn batch kết thúc.
2. `profile-left-open` chỉ là lifecycle browser. UI/reducer không dùng event đó để suy ra account success.
3. Ghi provider outcome trước cleanup: providerStatus, observedOtpCount, lastSuccessfulPollAt, pollElapsedMs, deadlineReason, retryable, HTTP status nếu có, cancellationOrigin nếu ứng dụng gọi cancel.
4. `otpCount` ở cleanup hiện lấy lease TypeScript cũ. Không hiển thị nó như số mã vừa được server xác nhận. Tách `cachedOtpCount` và `observedOtpCount`, có `observedAt`.
5. Error khi đánh giá cleanup đang bị `.catch(() => undefined)` che mất. Ghi lỗi cleanup đã làm sạch, giữ nguyên lỗi chính; không đổi lỗi polling thành lỗi cleanup.
6. Trong thời gian pending, phát heartbeat tiết chế (gợi ý 15–30 giây, không đổi nhịp GET): profile, phase, thời gian chờ, lần GET thành công cuối, nextPollAt, thời hạn còn lại. Ghi ngay khi trạng thái đổi.
7. Các Python event cần được chuyển tiếp bằng callback/logger có context profile/run. Nhánh `email-wait` hiện không truyền logger và không stream trạng thái poll hữu ích; chỉ thêm field vào Python mà không nối TypeScript/UI sẽ chưa đủ.
8. Per-profile UI cập nhật bằng run ID/batch ID, không theo chỉ số dòng hoặc cửa sổ đang focus. Một profile pending không trì hoãn hiển thị failed/success của profile khác.
9. Giữ UI đơn giản: “Đang chờ mã”, “Mất kết nối provider, đang thử lại”, “Đơn đã hủy”, “Hết thời gian”, “Đã nhận mã, đang chờ trang sẵn sàng”. Chỉ hiện hành động phục hồi thực sự được hỗ trợ.

### P1-A — Hồi phục GET lỗi tạm thời trong thời gian được phép

File chính: `email_provider.py`, `otpGmailService.ts`, `cli.py`. Không nới retry cho POST create/cancel.

[FACT] `_request_json` retry một GET tối đa ba lần. Nếu cả ba thất bại, `wait_for_new_otp` ném lỗi ra ngoài; wrapper TypeScript chỉ xử lý OTP_TIMEOUT. Vì vậy flag retryable chưa giúp job sống qua outage dài hơn một cụm retry.

1. Chọn một tầng chịu trách nhiệm retry dài hạn; ưu tiên vòng poll Python để giữ cursor/lease của chính nó. TypeScript chỉ quản lý worker window hoặc child bị lỗi theo contract rõ ràng. Tránh hai tầng cùng nhân số retry.
2. Sau cụm GET lỗi retryable, nếu job và lease còn hiệu lực: giữ cùng order, chuyển provider-retrying, chờ backoff rồi GET lại.
3. Backoff phải tôn trọng Retry-After. Nếu Retry-After vượt thời gian còn lại, kết thúc bằng lý do phù hợp; không gửi sớm để “kịp deadline”.
4. Deadline phải kiểm tra trước GET, trước retry delay và sau response. Tránh một HTTP request/retry budget riêng kéo dài qua deadline tổng mà không được phân loại.
5. Stop/abort phải ngắt cả sleep và child process; không chờ hết window 15 phút mới phản hồi. Không biến CancelledError thành network retry.
6. 401/403, order mismatch, unknown schema và terminal confirmed phải được xử lý riêng. Không gom tất cả exception vào retry.
7. Giữ cadence 3–5 giây và rate limit provider; không tăng tần suất do chạy nhiều profile. Retry scheduler/cooldown chung nếu thật sự cần chỉ phối hợp giới hạn provider, không khóa toàn bộ browser worker.
8. Test hiện tại `OtpGmail preserves non-timeout provider failures without retrying` bao gồm cả retryable=true. Đổi/viết lại test để phân biệt terminal với transient theo contract mới; không chỉ xóa test đang cản bản sửa.

Điều kiện qua bước: fixture trả nhiều GET lỗi rồi OTP vẫn tiếp tục đúng order trong deadline; lỗi terminal vẫn dừng; request rate không tăng đột biến.

### P1-B — Phân biệt các deadline và giữ cursor giữa các window

1. Thiết kế reason timeout riêng, hoặc một trường `deadlineReason`, cho: worker window, job deadline, first-code deadline, rental expiry, transport timeout. Không đoán lý do bằng thời gian lỗi xuất hiện sớm/muộn.
2. Giữ worker window tối đa 900 giây nếu còn cần theo contract Python. Hết window đơn thuần phải trả checkpoint để window sau nối tiếp cùng run/order.
3. Checkpoint gồm trạng thái provider mới nhất, lastSeenOtpCount, các index đã quan sát/chọn/giao, các deadline và thời gian quan sát. Không có raw OTP, password hoặc bearer key.
4. Khi lỗi hoặc window hết, CLI hiện không trả lease cập nhật. Sửa IPC schema có kiểm tra type để TypeScript không quay về cursor cũ rồi coi mã trước đó là mới.
5. Phân biệt poll purpose: FIRST_CODE, RESEND và MFA_EMAIL_VERIFICATION. Chỉ thêm behavior deadline sau khi đã xác minh hợp đồng provider ở P0-B.
6. FIRST_CODE: giữ hạn nhận mã đầu tiên được provider áp dụng. Hết hạn phải báo đúng lý do; không mặc định rental 24h là quyền chờ mã đầu vô hạn.
7. Lần mã tiếp theo: nếu provider xác nhận đơn đã nhận mã đầu được dùng tiếp trong rental, không áp first-code deadline như hạn của mọi resend. Vẫn bị giới hạn bởi rental và deadline job gốc.
8. Candidate có sẵn phải được đánh giá theo index, ownership và thời gian hợp lệ trước khi kết luận “không có mã”. Code hiện đã ưu tiên candidate trước terminal/deadline; giữ behavior có kiểm chứng này, không hợp thức hóa mọi mã trong đơn đã hủy.
9. Nếu danh sách OTP co lại hoặc schema đổi: ghi lỗi integrity rõ, không reset cursor về 0 để dùng lại mã cũ.

Điều kiện qua bước: OTP tới sau một worker window còn được nhận đúng; resend trong rental theo contract được xử lý; không tiếp tục quá hạn hoặc mất cursor.

### P1-C — Bàn giao OTP muộn cho đúng trạng thái browser

1. Khi đang đợi provider, browser có thể reload, người dùng hoàn tất thủ công hoặc chuyển trang. Phải kiểm tra run/profile/phase còn phù hợp trước khi release và trước khi điền mã.
2. Giữ dữ liệu OTP tạm thời trong cơ chế bộ nhớ hiện có của run active; không viết mã ra log hay extension local storage để “chống mất”.
3. Phân biệt identity của mã theo order + index/receipt; giá trị mã giống lần trước vẫn có thể là entry mới. Một receipt được tải lại không đồng nghĩa một lần verify mới.
4. Cần có trạng thái available → delivered → input_confirmed → submit_dispatched → verified/rejected, tối thiểu bằng metadata. `usedOtpIndexes` hiện biểu thị chọn mã từ provider, không chứng minh website đã chấp nhận; đừng dùng tên này để kết luận success.
5. Khi chờ OTP đầu mà người dùng nhấn Resend: phải ghi được resend epoch và xác định waiter đang chờ lần nào. Orchestrator hiện chủ yếu đợi resend event sau khi đã nhận một receipt; không được bỏ mất event đến sớm. Đồng thời code bridge hiện coi resend không có receipt trước đó là duplicate; cần test rõ tình huống đầu tiên này trước khi đổi.
6. `notBefore` của mã đầu giữ từ orderCreatedAt như hiện tại. Sau resend, chỉ dùng thời điểm resend đã được xác nhận; không lấy thời gian dựng lại DOM làm nguồn để loại mã hợp lệ.
7. Trước thao tác OTP cần re-query input và submit theo DOM hiện tại, đặc biệt sau chờ dài/delay. Nếu thay selector, phải thu live DOM theo skill UI verification trước; tài liệu này không cung cấp selector thay thế từ phỏng đoán.
8. Nếu input rerender giữa lúc nhận mã và nhập, chỉ khôi phục thao tác field khi chứng minh chưa submit. Không click lại một form đã gửi chỉ vì navigation chậm.
9. Khi đã ghi submit-dispatched mà outcome chưa biết, tiếp tục quan sát hoặc yêu cầu kiểm tra thủ công. Không auto-resend/retype chỉ dựa trên timeout của một lần chờ DOM.
10. Đừng tăng `MAX_REGISTRATION_OTP_REQUESTS_PER_NONCE` từ 6 lên số lớn để che lỗi. Nếu sửa R08, tách transport delivery attempts khỏi verify/resend attempts, giữ ngân sách hữu hạn cho mỗi loại và có lý do khi dừng.
11. Sau clear terminal hoặc Stop, late response của provider không được hồi sinh run, không được điền sang profile khác và không được nối TXT account.

### P1-D — Quyết định cleanup và khôi phục phải nhất quán

1. Tách ba khái niệm trong policy: cửa sổ được giữ mở; job còn hoạt động; provider order còn hiệu lực. Không tái sử dụng một biến keepOpen cho cả ba ý nghĩa.
2. Lỗi retryable: không đi vào cancellation cleanup của một terminal failure; giữ waiter/lease theo deadline gốc.
3. Terminal provider thật: ghi rõ nguyên nhân, dừng job, scrub secret và giữ metadata kết quả. Việc cửa sổ mở là để người dùng xử lý, không phải lời hứa auto-resume.
4. Không gọi cancel chỉ vì một worker window hết, một GET timeout, profile tạm đóng, bridge mất hoặc chưa render OTP. Với explicit stop/cancel, dùng eligibility đã xác nhận từ GET hiện tại.
5. Cancellation response bất định phải được reconcile bằng đọc lại trạng thái, không POST lặp mù. Ghi cancellationOrigin của các thao tác do ứng dụng phát ra.
6. Không tự tạo đơn/profile mới khi restore. Profile reopen của job còn active dùng đúng context hiện có; job terminal hiển thị lý do terminal.
7. Nếu muốn hỗ trợ tiếp tục thủ công bằng mã người dùng cung cấp, coi đó là tính năng riêng cần quyết định rõ về quyền sở hữu và state; không âm thầm thêm vào bản sửa bug này.

### P2 — TH-5790 phải được chẩn đoán riêng

[FACT] Log ghi một activation ok=true nhưng không ghi click nào, sau đó ở cùng password_choice ít nhất 26 phút. Điều này không chứng minh transport đã click đúng control; cũng chưa chứng minh selector sai.

1. Giữ case này trong báo cáo per-profile để toàn batch không bị hiểu nhầm là lỗi email.
2. Muốn sửa: lấy DOM live read-only của đúng trang đang kẹt, xác minh control duy nhất, enabled, visibility, form relationship và state trước/sau activation.
3. Phân biệt transport command đã gửi, DOM event đã xảy ra và transition đã xác nhận. Telemetry ok chỉ là một phần bằng chứng.
4. Không tháo chặn action_replay trên mọi bước. Nếu cần retry bước điều hướng an toàn, phải chứng minh hành động trước chưa tạo side effect; nếu outcome bất định, báo checkpoint rõ.
5. Làm thành patch riêng sau các sửa OTP để không thay happy path cũ ngoài phạm vi cần thiết.

## 7. Hợp đồng quan sát trạng thái đề xuất

Tên dưới đây là đề xuất, chưa phải enum đã tồn tại. Có thể map vào enum hiện có để giảm diff, nhưng phải giữ được sự phân biệt.

```text
WAITING_OTP_PROVIDER
  ├─ mã mới đúng order → OTP_AVAILABLE
  │    ├─ browser phù hợp → OTP_INPUT_PENDING
  │    │    → OTP_INPUT_CONFIRMED → OTP_SUBMIT_PENDING → bước tiếp theo
  │    ├─ browser đang tải → WAITING_BROWSER_READY (giữ receipt trong RAM)
  │    └─ run đã terminal/Stop → bỏ response muộn
  ├─ GET retryable → PROVIDER_RETRYING → WAITING_OTP_PROVIDER
  ├─ worker window hết → chuyển window cùng run/cursor
  ├─ provider terminal → PROVIDER_BLOCKED, hiển thị lý do
  ├─ job/provider deadline hết → EXPIRED, hiển thị deadlineReason
  └─ Stop → STOPPED
```

Metadata log tối thiểu:

| Nhóm | Field cần có | Quy tắc |
| --- | --- | --- |
| Correlation | batchId, runId, profileName, provider, orderAlias | Không dùng raw nonce/bearer key; alias nhất quán giữa event |
| Provider | status, observedOtpCount, lastSuccessfulPollAt, httpStatus, retryable | Không in response body/OTP |
| Thời gian | startedAt, elapsedMs, nextPollAt, jobExpiresAt, deadlineReason | Phân biệt UTC lưu trữ và giờ local hiển thị |
| Receipt | receiptAlias, otpIndex, receivedAt, observedAt, deliveryState | Không log giá trị hoặc hash của OTP ít entropy |
| Browser | observedState, expectedState, pagePath, helperVersion, controlCount, actionOutcome | Loại query/hash chứa secret; không chụp QR/MFA |
| Cleanup | requested, cancellationOrigin, eligibility, confirmedOutcome | cancelled=false không có nghĩa đơn active |

Một record lỗi đủ để trả lời: profile nào, đang chờ bước nào, GET gần nhất ra sao, còn deadline nào, vì sao không tiếp tục, có thể thử lại hay đã terminal.

## 8. Ma trận regression bắt buộc

Ưu tiên fake transport, fake clock và local DOM fixture. Dùng mã giả, email `.invalid` và order ID giả; không fixture dữ liệu thật.

| ID | Tình huống | Kết quả cần kiểm tra |
| --- | --- | --- |
| T01 | FIRST_CODE waiting_code nhiều lần rồi mã tới muộn trước deadline | Nhận mã đúng order, không create/cancel mới |
| T02 | Hai đơn cancelled + [] như TH-5791/5793 | Terminal có lý do; helper/UI hết pending giả; profile còn mở |
| T03 | Dashboard báo mã, API fixture chưa có | Hiển thị chưa nhận qua API; không tự dựng OTP hoặc false success |
| T04 | Mã tồn tại trong response trước kiểm tra deadline/status | Giữ thứ tự candidate đã có; ownership và policy hợp lệ vẫn phải kiểm tra |
| T05 | GET lỗi mạng ba lần rồi response có OTP | Vượt cụm retry, cùng lease, trong budget; không rơi terminal vì lỗi transient |
| T06 | HTTP 429 với Retry-After kéo dài | Không GET trước thời hạn; không retry storm giữa nhiều worker |
| T07 | 401/403 hoặc order ID trả về không khớp | Dừng đúng lỗi, không retry loop và không giao mã |
| T08 | Worker window 900s hết, mã tới ở window tiếp | Cursor/phase còn nguyên, original job deadline không đổi |
| T09 | codeDeadlineAt hết khi chưa có OTP đầu | Reason first-code-expired; không hứa chờ 24h vô điều kiện |
| T10 | Sau mã đầu, resend muộn trong rental đã xác minh | Không áp sai first-code deadline; không dùng lại index cũ |
| T11 | Rental hoặc job deadline hết | Ngắt retry/sleep/worker đúng, profile còn mở |
| T12 | Hai receipt khác index nhưng cùng value | Entry mới vẫn được nhận; không so sánh chỉ theo value |
| T13 | Reload helper và nhận lại cùng receipt | Không nhầm thành resend/verify mới; không double-submit |
| T14 | OTP input bị thay DOM trong thời gian chờ | Re-query; không điền nhầm, không tiêu hết ngân sách release trong hot loop |
| T15 | Browser đã qua OTP do thao tác thủ công khi mã API mới tới | Không nhập vào profile/name/MFA field khác |
| T16 | Provider terminal sau thời gian pending | Outcome chuyển rõ, không bị null-poll vô hạn |
| T17 | Người dùng Stop đúng lúc GET trả mã | Abort thắng cho run đã stopped; late response không hồi sinh |
| T18 | Đóng rồi mở lại profile của run còn active | Giữ đúng order/phase/deadline; sibling không ảnh hưởng |
| T19 | Mở lại profile của run đã terminal | Hiển thị terminal/no active job, không tự đăng ký lại |
| T20 | Resend khi vẫn đang đợi mã đầu hoặc event resend bị lặp | Không mất event thực, không tăng retry do duplicate, epoch đúng |
| T21 | OTP history co lại hoặc kiểu otp đổi | Lỗi schema/integrity rõ, không reset cursor và phát lại mã |
| T22 | Cleanup GET lỗi hoặc cancel response timeout | Lỗi chính được giữ; cleanup outcome riêng; không POST lặp mù |
| T23 | 12 worker fixture: 9 nhanh, 2 OTP muộn, 1 mạng chậm | Các job tiến triển độc lập; mã không trao chéo; không global lock kéo dài |
| T24 | 12 worker fixture: 9 success, 2 terminal, 1 pending | UI cập nhật từng row ngay, không chờ pending để hiện lỗi hai row |
| T25 | Chuyển từ OTP signup sang MFA email OTP | Receipt/index/purpose không lẫn; giữ completion/persistence gate hiện có |
| T26 | TXT ghi lỗi sau MFA | Không SUCCESS; lỗi OTP sửa không làm bỏ gate ghi file |
| T27 | Extension/server khác version lúc cập nhật | Báo reload/version mismatch, không loop hoặc dùng contract sai |
| T28 | Provider error chứa dữ liệu nhạy cảm | Log/UI đã làm sạch; raw message không rò qua WorkerError |

Với test thời gian dài, dùng clock điều khiển được; không sleep 30–60 phút trong unit test. Thêm assert về số GET/POST, số worker active, số submit, lifetime listener/child process và thời điểm update UI, không chỉ assert enum cuối.

## 9. Kiểm thử đã thực hiện trong lượt lập plan

### 9.1. Test hiện có

- `node --import tsx --test src/otpGmailService.test.ts`: PASS 6/6.
- Python unittest `test_email_provider.py`: PASS 11/11, với PYTHONPATH trỏ thư mục python.

Các test xanh chưa chứng minh case người dùng đã được sửa. Test hiện có còn mô tả behavior fail-fast với provider error retryable.

### 9.2. Năm probe chạy offline trên source hiện có

| Probe | Kết quả thực tế |
| --- | --- |
| cancelled + otp=[] | 1 GET giả lập → PROVIDER_ORDER_TERMINAL, retryable=false |
| cancelled + candidate OTP | 1 GET giả lập → trả receipt trước khi xét terminal |
| completed + candidate + codeDeadlineAt đã qua | 1 GET giả lập → trả receipt |
| completed + [] + codeDeadlineAt đã qua, rental còn | 1 GET giả lập → OTP_TIMEOUT |
| 3 network errors rồi response chứa OTP | Thoát sau 3 GET lỗi; response thứ 4 chưa đọc; PROVIDER_NETWORK_ERROR, retryable=true |

Không gọi website đăng ký hoặc tạo email order trong các probe này. Không sửa source để tái hiện. Không có real browser E2E/canary trong lượt lập plan.

## 10. Trình tự patch và kiểm thử cho AI triển khai

1. Patch 1: regression case terminal + log outcome/cancellation provenance + kết quả từng profile. Đo được lỗi trước, giữ behavior provider terminal.
2. Patch 2: typed provider/helper outcomes và terminal notification; kiểm tra reconnect/unknown job không bị đánh đồng.
3. Patch 3: retry GET theo deadline + truyền Retry-After/error context + checkpoint worker. Không đổi POST create/cancel.
4. Patch 4: deadline theo purpose nếu hợp đồng provider đã xác minh; giữ limit gốc của job.
5. Patch 5: receipt handoff/DOM recovery chỉ khi regression chứng minh cần, có live DOM trước khi đổi selector. TH-5790 là patch riêng.
6. Sau từng patch, chạy nhóm test tương ứng và review diff. Không gom thành refactor toàn bộ Register/Login.

Các nhóm test/kiểm tra sẵn có để dùng theo file bị tác động:

```powershell
node --import tsx --test src/otpGmailService.test.ts src/gmail94Service.test.ts
node --import tsx --test src/chatgptExtensionBridge.test.ts src/chatgptRegistrationRecovery.test.ts
node --import tsx --test src/chatgptTrustedInput.test.ts src/chatgptRegistrationAccountStore.test.ts src/workerPool.test.ts
npm run test:registration-python
npm run typecheck
npm run build
npm run ui:build
```

Nếu sửa IPC/schema, thêm integration test JSON-lines thực sự; mock một hàm đã resolve không đủ chứng minh Python error checkpoint đi tới coordinator. Nếu sửa UI, kiểm tra event reducer và trạng thái từng row khi batch chưa kết thúc.

Canary sau khi sửa:

1. Bắt đầu bằng local fixture có thể điều khiển thời điểm OTP, provider failure và navigation. Kiểm tra đầy đủ đường đi của một receipt.
2. Với kiểm thử dịch vụ thật trong môi trường được phép, dùng một run được xác định rõ; ghi build/helper version, state trước/sau và thời điểm có OTP. Việc lập plan này không tạo thêm quyền mua email hay tạo batch mới.
3. Chỉ thử đóng/mở lại profile theo thao tác người dùng; chương trình không tự đóng window. Kiểm tra deadline không được reset.
4. Kiểm tra OTP đến muộn hợp lệ thực sự dẫn tới bước tiếp theo, rồi giữ gate MFA/persistence của flow hiện có. Không tính chỉ “đã gõ mã” là flow thành công.
5. Kiểm tra case provider terminal cho kết quả failed rõ ràng. Mục tiêu là không treo và không false success, không phải ép 12/12 thành công bất chấp provider.
6. Chạy concurrency bằng 12 worker fixture trước. Chỉ tăng kiểm thử thật khi phạm vi sử dụng đã được cho phép; không dùng tài khoản/email mới để che regression trên run cũ.
7. Nếu canary hỏng, tách patch gây regression và quay về baseline đã biết; không nối thêm fallback click/typing cho tới khi mất dấu nguyên nhân.

## 11. Exit criteria và phần chưa thể cam kết

- [ ] TH-5791/5793 được thể hiện đúng provider terminal, không lẫn với input failure.
- [ ] Có log lý do kết thúc, timestamp và trạng thái provider trước cleanup cho từng run.
- [ ] Pending, reconnecting, terminal và expired có đường xử lý khác nhau trong helper/UI.
- [ ] Lỗi mạng có thể hồi phục trong deadline bằng cùng order, không mua/cancel thay thế.
- [ ] Worker window rollover giữ cursor và deadline gốc.
- [ ] Hợp đồng first-code deadline/rental/resend đã được xác minh, hoặc phần phụ thuộc còn được ghi rõ là chưa triển khai.
- [ ] OTP hợp lệ đến muộn được nhận, giao và xác nhận đúng profile; duplicate delivery không double-submit.
- [ ] Reload/reopen của active run không mất phase/lease; terminal run không bị hồi sinh.
- [ ] 12 fixture worker hoạt động độc lập; một worker chậm không chặn hiển thị kết quả các worker khác.
- [ ] Profile không bị tự đóng.
- [ ] Happy path, timing, login, proxy, arrange và persistence không có regression ngoài phạm vi thay đổi.
- [ ] Có live proof cho thay đổi DOM/waits/retries; ghi rõ phần chưa kiểm thử thật.
- [ ] Không có secret trong log, fixture, bản báo cáo hoặc diff.

**Không thể cam kết từ bằng chứng hiện tại:** tìm được tác nhân hủy đơn; lấy mã đang chỉ xuất hiện trên dashboard nhưng API không trả; hoàn tất đăng ký trên một transaction/đơn đã hết hiệu lực. Những phần đó cần đối chiếu provider, không được thay bằng phỏng đoán hoặc retry vô hạn.

## 12. Baseline source để tránh sửa nhầm phiên bản

SHA-256 đo trong lượt điều tra. Nếu khác lúc triển khai, đọc lại source/diff trước khi áp dụng số dòng và kế hoạch; không ghi đè công việc của AI/người dùng khác.

| File | SHA-256 |
| --- | --- |
| src/core/otpGmailService.ts | 6550ac7b98a92b3468721cf70b8c334937c9e8ef5505f506baa20b14f1eeb355 |
| src/core/chatgptRegistrationService.ts | bc6d1819edea20dc9247720211e0dfe7afcf7a5cfb44a583dae77f55d41c1b78 |
| src/core/chatgptExtensionBridge.ts | ddc755600a6052bea3e83b543f9ab7c4d5a79999f71f402620a8db4ef22d9509 |
| python/chatgpt_registration/email_provider.py | 834e1979918eaa26821fa2752a1436033c963a657c24ceb882f34bacb1bb0cfa |
| extensions/chatgpt-login-helper/content.js | 74527a806cbaa40df9a1966fe2fe439ca87235b08bb18f217cfa60324f3844af |

Tài liệu này chỉ đưa bằng chứng và kế hoạch. Trạng thái bàn giao: đã xác định nguyên nhân terminal của hai profile; đã tái hiện các rủi ro chờ OTP bằng mock; chưa sửa production và chưa xác định nguyên nhân provider hủy đơn.
