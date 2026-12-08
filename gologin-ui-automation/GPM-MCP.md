# GPM Login MCP

Server local `gpm-login-controller`, giao thức stdio, gồm 7 công cụ:

| Công cụ | Công dụng |
| --- | --- |
| `gpm_profiles` | Đọc profile, phân trang; không mở browser |
| `gpm_session` | Attach theo profile ID đã xác minh, status, release |
| `gpm_tabs` | Đọc metadata các tab; tạo/đóng tab thuộc phiên MCP |
| `gpm_snapshot` | Đọc DOM giới hạn và cấp tham chiếu phần tử |
| `gpm_action` | Navigate, fill, click, select, scroll, wait, keypress có điều kiện và kiểm tra kết quả |
| `gpm_network` | Start/read/stop quan sát Network thụ động, status/payload/response đã che bí mật, không headers |
| `gpm_job` | Workflow v1 navigate/wait/snapshot trên nhiều profile |

## Phạm vi hiện tại

Mặc định không mở/đóng profile; không có công cụ tạo/xóa profile. Attach trên Windows đối chiếu đường dẫn profile GPM, main browser PID, thời điểm tạo tiến trình, cổng debug và PID sở hữu listener loopback, rồi kiểm tra browser identity trước/sau kết nối. Không dùng `startProfile` để tìm cổng của profile đang chạy.

Chế độ hạn chế mặc định chỉ điều khiển tab MCP tạo trên origin được cho phép; tab có sẵn chỉ cung cấp metadata. `GPM_MCP_FULL_CONTROL=true` mở điều khiển DOM trên tab có sẵn và mọi origin HTTP(S), gồm ChatGPT/OpenAI. Cấu hình Codex trên máy này đã bật chế độ đó. Không có danh sách website được phép trong chế độ đầy đủ.

Tên full-control mô tả phạm vi website, chưa có nghĩa tương đương mọi thao tác thủ công. Hiện adapter đọc/thao tác DOM main frame, click synthetic, fill input/textarea; không điều khiển nội dung iframe/shadow DOM, canvas, upload/download, dialog, screenshot hoặc JavaScript do người gọi cung cấp. Iframe about:blank/srcdoc không chặn thao tác main frame. Keypress CDP có riêng `GPM_MCP_TRUSTED_INPUT`; cấu hình máy giữ false vì đường trusted input trên GPM chưa nghiệm thu. Không coi keypress gửi thành công là extension shortcut đã chạy.

Allowlist mặc định rỗng chỉ áp dụng khi full-control tắt. Ví dụ `GPM_MCP_ALLOWED_ORIGINS=["https://example.com"]` chỉ cho phép origin đó trong chế độ hạn chế. Fixture nghiệm thu còn dùng nonce để phân biệt đúng document. Việc xác minh profile/PID/debug listener và kiểm tra tham chiếu phần tử vẫn áp dụng trong cả hai chế độ.

## Sử dụng

1. `gpm_profiles` lấy `profileId`.
2. `gpm_session` với `operation:"attach"`, `profileId`, `requestId` duy nhất; giữ `sessionId` và `runtimeGeneration` trả về.
3. `gpm_tabs` với `operation:"list"` chọn tab hiện có trong full-control, hoặc `operation:"create"` để tạo tab mới. Đây là tạo **tab**, không phải tạo profile. Công cụ đóng tab vẫn chỉ đóng tab do phiên MCP tạo, giữ yêu cầu bảo toàn tab người dùng.
4. `gpm_snapshot` lấy `snapshotId` và `ref`; dùng đúng dữ liệu quan sát này cho action. Sau mutation hoặc navigation, lấy snapshot mới.
5. Mỗi mutation dùng `requestId` mới. Lặp đúng ID/payload chỉ phát lại kết quả; ID trùng với payload khác bị từ chối. `uncertain` yêu cầu quan sát lại, không tự bấm lần nữa.
6. Đóng tab kiểm tra khi vẫn xác minh được ownership. `gpm_session operation:"release",closeOwnedBrowser:false` chỉ detach, giữ browser chạy.

Một profile có hàng đợi tuần tự; các profile độc lập chạy song song theo giới hạn. Trong thời gian attach, MCP giữ mutex dùng chung với Operator. Release toàn bộ phiên trước khi dùng automation của Operator; bridge 38476 đang có chủ sở hữu sẽ khiến MCP từ chối attach.

Nhật ký có writer lock xuyên tiến trình và durable intent trước khi dispatch. Pending sau crash không được tự chạy lại. Nhật ký giới hạn 1.000 request: server từ chối request mới khi đầy, cần đối chiếu rồi lưu trữ nhật ký trước khi chuyển sang file mới; không tự xóa lịch sử chống lệnh trùng.

Nạp công cụ và đọc danh sách profile không giữ khóa nhật ký. Khóa chỉ được lấy khi dùng nhật ký lần đầu, nên nhiều kết nối discovery có thể khởi động cùng lúc. Sau mutation đầu tiên, một MCP process giữ quyền ghi tới khi kết nối đó đóng: hiện nên dùng một chat để điều khiển nhiều profile. Release session nhả mutex Operator nhưng chưa chuyển quyền ghi nhật ký sang chat khác. Tranh chấp khóa trả `writer_busy`, xác nhận chưa dispatch; sau khi chủ khóa đóng, cùng client có thể thử lại tường minh và nạp lịch sử mới. Lỗi load/persist khác tiếp tục chặn. Không xóa lock của process sống.

## Thu request checkout

Trên tab của session đã attach, gọi `gpm_network operation:"start"` cùng `requestId`, `urlContains:"checkout"`, `method:"POST"`, `maxRequests:1`. Công cụ trả `captureId` sau khi arm xong. Thực hiện đúng một thao tác được yêu cầu, rồi `operation:"read"` để lấy status code, payload và response. `operation:"stop"` detach observer và trả bản ghi cuối; session release cũng dừng mọi capture. Không cần mở DevTools hay đổi Preserve log: observer giữ các request đã thu trong bộ nhớ qua navigation của target trong cửa sổ tối đa 30 giây.

Mặc định lọc checkout; dùng filter rỗng và bỏ method để quan sát URL/phương thức khác. Không giới hạn domain dữ liệu. Observer không sửa/chặn/replay request, không đọc headers và không lưu response vào journal. JSON/form/plaintext che token, email, session và URL thanh toán; redaction dựa vào tên trường và các mẫu đã biết, không phải bảo đảm phát hiện mọi bí mật tùy ý. Body tối đa 64 KiB, số bản ghi tối đa 25. Request vượt giới hạn hoặc thiếu body được đánh dấu thay vì đoán dữ liệu. Capture hết thời hạn giữ bản ghi để đọc; gọi stop trước lần capture mới trên cùng tab.

Profile 206 được kiểm tra ngày 10/10/2026: browser PID 23648 đang chạy nhưng không có remote-debugging-port, listener CDP hay DevToolsActivePort. Cần mở lại riêng profile đó theo đường GPM API có cấp cổng trước khi attach; hiện chưa làm vì người dùng đã yêu cầu giữ nguyên profile đang chạy. Thiếu endpoint không được giải quyết bằng tắt kiểm tra ownership. Ctrl+Shift+8 của extension Uzebekistan khởi chạy checkout có hook sửa payload, không phải phím chẩn đoán. Thử Plus bình thường cần lần thử riêng sau khi xác minh hook đã được gỡ.

## Chạy và cấu hình

```powershell
npm run build
npm run mcp:gpm
# Canary trên hai profile hiện có, tạo hai tab loopback kiểm tra riêng:
npm run mcp:gpm:canary
```

Canary không gọi profile create/start/stop/delete. Không dùng lại các script quick-create cũ để nghiệm thu MCP.

| Biến môi trường | Mặc định |
| --- | --- |
| `GPM_MCP_API_VERSION` / `GPM_MCP_PORT` | `v3` / `19995` |
| `GPM_MCP_CONCURRENCY` | `1`; cấu hình đã nghiệm thu dùng `2` |
| `GPM_MCP_MAX_SESSIONS` | `2` |
| `GPM_MCP_MAX_QUEUED` | `50` |
| `GPM_MCP_RAM_RESERVE_MB` | `2048`, áp dụng khi mở profile được bật riêng |
| `GPM_MCP_ALLOWED_ORIGINS` | JSON array `[]` |
| `GPM_MCP_FULL_CONTROL` | `false`; cấu hình máy đã bật `true` |
| `GPM_MCP_TRUSTED_INPUT` | `false`; chưa bật trên GPM |
| `GPM_MCP_FIXTURE_NONCE` | Chỉ đặt cho fixture kiểm tra |
| `GPM_MCP_ALLOW_BROWSER_LIFECYCLE` | `false` |
| `GPM_MCP_JOURNAL_PATH` | `artifacts/gpm-mcp-requests.json` dưới thư mục làm việc |
| `GPM_MCP_LOCK_PATH` | Mutex Operator trong LocalAppData |

Cấu hình Codex dùng đường dẫn tuyệt đối tới Node, `dist/mcp/main.js` và nhật ký. Sau sửa source cần build lại. Nếu server báo writer lock, release/đóng kết nối MCP đang sở hữu thay vì xóa file lock của tiến trình sống. Nhận diện server bằng `codex mcp get gpm-login-controller --json`; lệnh này xác nhận cấu hình, không xác nhận host đang tải công cụ.

Tài liệu chính thức về [MCP trong Codex](https://learn.chatgpt.com/docs/extend/mcp?surface=cli) mô tả cấu hình dùng chung giữa CLI, IDE và desktop. Phiên chat đang chạy có thể cần mở phiên mới hoặc khởi động lại Codex để lấy inventory mới; không cần khởi động lại GPM.

## Bằng chứng

Sửa startup sau lần mở lại Codex ngày 10/10/2026: `artifacts/gpm-mcp-startup-fix-2026-10-10.md`. Ba client stdio khởi động đồng thời đã thấy đủ công cụ; host discovery của chat đang hoạt động vẫn cần xác minh bằng một lời gọi native MCP.

Bản nghiệm thu ngày 10/10/2026: `artifacts/gpm-mcp-implementation-2026-10-10.md`. Live canary hai profile đạt 22 submission; 43 test MCP đạt; full suite còn 15 lỗi ở các phần helper/preflight không sửa. Cấu hình đăng ký đã kiểm tra qua SDK, host discovery trong chat hiện tại chưa xác minh.

Kế hoạch ban đầu: `artifacts/gpm-mcp-plan-2026-10-10.md`. Bản này ghi ảnh chụp lịch sử; số profile hiện tại có thể khác.

Canary gần nhất ghi `artifacts/gpm-mcp-canary-latest.json`: p50/p95 của RPC DOM có kiểm tra kết quả, lượng submission fixture, hai job đang active, profile count và PID/target/URL của tab ban đầu. Các số này chưa bao gồm thời gian mô hình suy luận hay website/proxy thật; chưa chứng minh tải 12 profile hoạt động đồng thời.
