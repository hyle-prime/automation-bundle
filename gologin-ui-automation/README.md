# GoLogin UI Automation

[Sổ lỗi hồi quy và yêu cầu nghiệm thu](BUG_REGRESSION_LEDGER.md) lưu các lỗi lịch sử, yêu cầu Stop/đóng profile, test liên quan và những điểm chưa được kiểm chứng. Đọc trước khi sửa các luồng liên quan.

GPM MCP DevTools (Console, DOM/CSS, Sources, storage, profiling and debugger): [setup and supported operations](docs/gpm-devtools.md).

Ung dung Electron + React + TypeScript dieu khien GoLogin Desktop qua giao dien local va CDP. Core automation dung Playwright; renderer khong truy cap truc tiep filesystem hoac Playwright.

Cong cu khong goi GoLogin API/token truc tiep, khong sua thu muc profile noi bo va khong vuot gioi han tai khoan.

## Cai dat

```powershell
cd C:\Users\HuyHaySuy\Downloads\gologin-ui-automation
npm install
```

Neu package Electron thieu binary tren Windows:

```powershell
node node_modules\electron\install.js
```

## Chay desktop UI

```powershell
npm run ui:dev
```

Build va preview:

```powershell
npm run ui:build
npm run ui:preview
```

Quick Create khong can command line, CSV/JSON hay typed confirmation:

1. Mo `Create`.
2. Nhap so luong tu 1 den gioi han UI hien tai.
3. Bam `Create`.
4. Theo doi planned name, creating va ket qua tung profile.

Quick Create tu dong:

- Chon ten trong dau tien theo dang `profile-001`, `profile-002`, ...
- Dung `Without proxy`.
- Giu folder, tag va cac setting khac theo default cua GoLogin.
- Dat Canvas, Client Rects va WebGL Image thanh Noise; WebRTC thanh Off.
- Sau khi GoLogin nhan tao profile va quay ve danh sach/success, Quick Create dung ngay; khong mo lai profile de verify.
- Hien elapsed time, average/profile, estimated remaining, current item va verification mode.

Tren tai khoan Trial da validate, `Add multiple profiles` bi GoLogin khoa sau paywall va Default Profile Settings khong co Canvas, Client Rects, WebGL Image hoac WebRTC. Quick Create vi vay dung sequential per-profile create, nhung bo post-create verification de tiet kiem thoi gian. Scan ten profile duoc cache mot lan tu virtual table de tranh trung ten va giam thao tac UI.

Workflow config tuy chinh:

1. Mo `Config`, chon hoac keo tha CSV/JSON.
2. Xem preview, loi theo row/field va password da mask.
3. Mo `Dry-run`, chay ke hoach an toan.
4. Xem Default, native Bulk, Advanced, batch va uoc luong thoi gian.
5. Chuyen top bar sang real mode khi can.
6. Cac thao tac that ngoai Quick Create yeu cau nhap dung `RUN REAL JOB`.
7. Theo doi log, trang thai profile, screenshot loi va export report.

## GoLogin Create với ChatGPT Auto Login

GoLogin Create mở đủ các profile của batch, dùng Window Arrange để sắp xếp và xác minh đúng cửa sổ, rồi mới cho phép đăng nhập song song. Grid dùng 3 cột cho tối đa 9 profile, 4 cột từ 10 profile. Nếu thiếu cửa sổ, sắp xếp lỗi hoặc bị Stop, helper giữ chặn thao tác đăng nhập và không cấp thông tin tài khoản. Thời hạn đăng nhập bắt đầu khi sắp xếp hoàn tất.

Live Log ghi các mốc `window-arrange-waiting`, `window-arrange-plan`, `windows_arranged`, `login-admitted` và các bước helper. Log chẩn đoán chỉ lưu metadata đã lọc; mật khẩu, TOTP và nội dung chat không được ghi vào log.

## GPM trong Quick Create

`Create` hỗ trợ chọn GoLogin hoặc GPM. GPM dùng Local API trên `127.0.0.1:9495`; không cần mở GoLogin cho luồng này.

1. Mở GPM, bật Local API, rồi vào `Settings` kiểm tra kết nối. Chọn nhóm thực tế hoặc `GPM default group`; không nhập `all` làm ID nhóm. Có thể chọn phiên bản Chromium từ danh sách API.
2. Trong `Create`, chọn `GPM`, số lượng và nguồn proxy: Direct, pasted, NovProxy, Cliproxy hoặc mixed.
3. Muốn đăng nhập tự động, bật `ChatGPT Auto Login` và nhập mỗi tài khoản thành một dòng `email<TAB>password<TAB>TOTP secret`. Chọn giới hạn đăng nhập đồng thời.
4. Helper `ChatGPT Login Helper` phải được cài và bật trong GPM. Operator đồng bộ bản helper đi kèm vào thư mục extension GPM Global mặc định trước khi đăng nhập, giữ lại marker GPM. Nếu cài GPM tại cấu trúc khác, cần kiểm tra đường dẫn extension khi có lỗi đồng bộ. API báo helper đang bật chỉ xác nhận cấu hình; kết quả đăng nhập phải đến từ helper của phiên trình duyệt được gán nonce.
5. Theo dõi kết quả tạo và đăng nhập riêng. `Stop job` ngăn các bước tiếp theo, giữ lại profile đã tạo. `Retry login` dùng đúng ID profile đang chọn và đóng/mở lại profile đó; không tạo profile mới.

Khi create trả lỗi mạng hoặc dữ liệu không rõ, Operator đối chiếu danh sách profile trước khi kết luận và không tự gửi lại POST create. Trạng thái `unknown` cần được kiểm tra trước lần tạo tiếp theo. GPM có thể không trả dữ liệu fingerprint qua API; giao diện giữ trạng thái fingerprint `unverified`.

Register hỗ trợ tạo profile bằng GoLogin hoặc GPM. Advanced Edit, Bulk Actions, Extensions và Arrange hiện vẫn dùng luồng GoLogin. Tùy chọn sắp xếp trong batch đăng nhập GPM truyền tọa độ/kích thước qua API start của GPM.

Proxy có tài khoản được gửi tới GPM dưới dạng `socks5://host:port:username:password` (tương tự với giao thức được chọn). Trên GPM Global 5.0.9 đã kiểm thử, dạng `socks5://username:password@host:port` có thể được lưu trong API nhưng trình duyệt vẫn chạy trực tiếp. Vì vậy, read-back cấu hình không đồng nghĩa đã xác minh đường mạng; kiểm tra IP đầu ra trong chính profile khi cần xác nhận proxy.

Tài liệu API: https://api-docs.gpmloginapp.com/

## Cac man hinh

- `Dashboard`: discovery, trang thai GoLogin, login, profile count va last run.
- `Config`: import CSV/JSON, normalize, validate va mask proxy password.
- `Dry-run`: execution plan, batch, default/bulk/Advanced classification.
- `Create`: Quick Create chi can nhap so luong, tu dong dat ten, direct proxy va fingerprint baseline bat buoc.
- `Register`: tao profile GoLogin hoac GPM moi va dang ky ChatGPT, voi email/OTP tu nha cung cap da chon.
- `Advanced Edit`: mapping field, canh bao fingerprint-sensitive va ket qua tung profile.
- `Bulk Actions`: capability matrix va bulk JSON.
- `Extensions`: cleanup extension theo ten chinh xac, mac dinh `Avira`.
- `Arrange`: scan va sap xep cac cua so GoLogin/Orbita profile dang mo bang `window-arranger`.
- `Results`: summary, profile table, log, screenshot va export CSV/JSON.
- `Settings`: executable path, loopback CDP, timeout, retry, artifact folder va batch size.

## Sap xep cua so profile

Trang `Arrange` tich hop tool co san tai:

```text
C:\New_folder\Code\python\Uzebekistan\window-arranger
```

Nut `Scan` chi doc danh sach cua so GoLogin/Orbita profile dang mo. Nut `Arrange` di chuyen cac cua so do vao grid theo keyword, so cot, gioi han man hinh chinh, gap va margin. Neu can giao dien WinForms goc, bam `Open classic arranger`.

## Dang ky ChatGPT bang GoLogin hoac GPM

Workflow `Register` dung browser-first. Moi job tao mot profile moi bang provider da chon, roi de browser quan ly cookie, CSRF, OAuth, redirect va cac state bao mat. Voi GoLogin, job xac nhan profile dang `stopped`, tam thoi them mot CDP port chi bind vao `127.0.0.1`, va read-back Start URL/Launch arguments goc de khoi phuc. Voi GPM, job dung Local API da cau hinh va khong phu thuoc trang GoLogin.

1. Tao `.env.local` tu `.env.example` va dat `OTPGMAIL_API_KEY`. Khong commit file nay.
2. Chay `Start GoLogin Operator.bat`. Launcher tu tao `python\.venv` va cai dung dependency cua registration worker neu can.
3. Mo `Register`, chon GoLogin hoac GPM, bam `Check provider`, sau do chon dung service code OpenAI/ChatGPT do `GET /v1/services` tra ve. Ung dung khong tu doan service code.
4. Chon `Direct` (mac dinh), proxy da paste, NovProxy hoac Cliproxy. Dien password, ten, ngay sinh va nhap `RUN REAL JOB`; proxy neu co duoc gan ngay trong luc tao profile moi.
5. Theo doi state/log. Password, API key va ma OTP khong duoc ghi vao log/result.

Registration luon chay browser visible (`headless=false`). Neu trang yeu cau CAPTCHA, Cloudflare/human verification, phone verification hoac security review, worker dung tai `HUMAN_CHECKPOINT`; no khong co logic bypass. Mot job chi dung mot BrowserContext va khong blind-retry cac form thay doi state.

Ket qua idempotent theo `run_id` duoc luu tai `artifacts/registration-results.json`. Screenshot loi va DOM diagnostic da redact nam trong thu muc `artifacts/screenshots/registration/`.

Mac dinh keyword la `profile`, phu hop voi cac cua so ten `profile-001`, `profile-002`, ... Chuc nang nay chi sap xep cua so desktop local, khong tao/sua/xoa profile GoLogin.

## Safety

- Dry-run bat mac dinh.
- Real job tu config can typed confirmation va dry-run receipt cua dung config.
- Quick Create la ngoai le co chu dich: chay that ngay sau click, co canh bao ro tren trang Create va khong reopen profile de verify sau khi tao.
- Desktop UI co the chay real job voi file JSON van co `dryRun:true`, nhung chi sau typed confirmation va exact-file receipt. CLI van bat buoc `dryRun:false`.
- Chi bind debug host `127.0.0.1`; `0.0.0.0` bi tu choi o UI, IPC va launcher.
- Khong chay nhieu job cung luc.
- Stop job huy cac buoc tiep theo sau khi UI action hien tai ket thuc.
- Khong restart GoLogin khi dang co Orbita/profile browser chay.
- Khong log password, token, cookie, session hoac authorization.
- Ket qua khong doc lai duoc duoc danh dau `unknown`, khong bao success gia.
- Quick Create bao `success` sau khi GoLogin chap nhan thao tac tao profile; khong doc lai settings sau khi tao. Cac workflow config cu van co strict verification khi chay real job.
- Screenshot chi duoc renderer doc qua IPC tu artifact folder cho phep.
- Extension cleanup chi chap nhan card co ten khop chinh xac.

## CLI

CLI van dung chung core services voi desktop UI:

```powershell
npm run discover
npm run dry-run -- --config examples/profiles.json
npm run apply-defaults -- --config examples/defaults.json
npm run create-profiles -- --config examples/profiles.json
npm run edit-profiles -- --config examples/profiles.json
npm run bulk-edit -- --config examples/bulk.json
npm run remove-extension -- --extension "Avira"
```

CLI real job can `dryRun:false`, exact dry-run receipt va `--execute`.

## Config

Config mau:

- `examples/profiles.csv`
- `examples/profiles.json`
- `examples/defaults.json`
- `examples/bulk.json`

CSV va JSON duoc normalize ve cung schema. Cac field Advanced khong ton tai trong GoLogin UI hien tai se ghi warning va tiep tuc job neu `stopOnError` tat.

## Artifact

- Log JSONL: `logs/`
- Screenshot va DOM snapshot: `artifacts/screenshots/`
- Dry-run receipt SHA-256: `artifacts/dry-run-receipts/`
- UI audit screenshots: `artifacts/ui-audit-dashboard.png`, `artifacts/ui-audit-dry-run.png`
- Final validation: `artifacts/final-ui-1366.png`, `artifacts/final-quick-create-results.png`, `artifacts/final-independent-profile-005-verify.png`

GoLogin Create tự bật log chi tiết cho mỗi lượt chạy. Đường dẫn tệp đầy đủ xuất hiện trong `Live log`; có thể đổi thư mục tại `Settings > Log folder`. Nhấn một dòng log để xem JSON của sự kiện. Giao diện giữ các mốc chính; tệp JSONL giữ cả các sự kiện `debug` chi tiết.

Mỗi thao tác giao diện có hai sự kiện `gologin:create-action` với `stage: start/end`, cùng `operationId`, thứ tự `sequence`, `jobId`, profile, attempt, giai đoạn, phương thức, control được nhận diện hoặc mã target, vị trí gọi trong code và thời gian thực hiện. Các phép dò ghi kết quả boolean/count; lỗi ghi nhóm lỗi, chẳng hạn `timeout`. Bản tổng kết ghi số thao tác, số lỗi, thao tác chưa kết thúc và lỗi ghi log. Auto Login tiếp tục ghi state, receipt và telemetry nhập liệu của helper trong cùng tệp.

Log không ghi giá trị nhập, selector tùy ý, nội dung trang, cookie hoặc exception thô của các thao tác chi tiết. Mật khẩu, TOTP secret và thông tin xác thực proxy được che. Tệp của job hiện tại không bị cắt số dòng; các tệp cũ áp dụng chính sách dọn log hiện có (14 ngày/50 MB).

## Kiem tra

```powershell
npm run typecheck
npm test
npm run canary:registration-ui
npm run test:registration-python
npm run build
npm run ui:build
npm audit --omit=dev
```

`npm audit --omit=dev` sach. Full audit hien canh bao toolchain dev cua Vite/electron-vite; npm de xuat Vite 8 trong khi `electron-vite@5` chi support Vite 5-7. Khong dung `--force` de pha peer dependency.

## Canh bao nghiep vu

- Cau hinh Advanced truoc khi dung profile de dang nhap tai khoan.
- Khong nen thay doi thuong xuyen OS, User-Agent, Canvas, WebGL, CPU/RAM hoac resolution tren profile da dung lau.
- Timezone, language, geolocation va WebRTC nen khop proxy.
- GoLogin app van giao tiep voi server khi automation click Save/Create.
- Moi gioi han plan va workspace cua GoLogin van ap dung.
- Cong cu khong bypass CAPTCHA, bao mat hoac han muc ben thu ba.

## Taste Skill

`gpt-taste` da duoc cai tai `.agents/skills/gpt-taste`. UI ap dung Geist, emerald accent, hierarchy ro, command-center layout, motion vua du va khong dung landing-page AIDA/GSAP vi xung dot voi product brief.
