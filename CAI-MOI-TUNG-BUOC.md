# Cài mới trên Windows, không chuyển dữ liệu máy cũ

Chủ sở hữu đã chọn bỏ qua snapshot 43,59 GB và cài công cụ trên máy mới. Dữ liệu gốc trên máy cũ được giữ nguyên.

## Phạm vi

Hướng dẫn chuẩn bị source, dependencies, Operator và hai native helper có source, rồi cấu hình trên máy đích. Profile trình duyệt, cookies, lịch sử batch và dữ liệu vận hành mới nhất chưa được chuyển. GPM không thuộc phạm vi cài đặt.

Nối/Verified Companion vẫn cần gói provision hợp lệ cho máy đích. Build thành công chưa xác nhận toàn bộ hệ thống hoạt động. Không tự nhập archive Release hoặc dữ liệu trong `private-data` để thay cho snapshot đã bỏ qua.

**Thực hiện các bước dưới đây trên máy mới**, bằng tài khoản Windows sẽ chạy ứng dụng.

## 1. Chuẩn bị

- Windows 64-bit, Internet và tài khoản GitHub có quyền đọc repo private `hyle-prime/Automation-Bundle`.
- Tài khoản GoLogin và quyền sử dụng các dịch vụ cần thiết.
- Thư mục cố định, ví dụ `C:\AutomationBundle`. Nếu dùng ổ khác, thay đường dẫn trong các lệnh. Tránh OneDrive và thư mục tạm.
- Dung lượng đủ cho checkout, Git LFS, dependencies, build và profile mới. Dung lượng cài sạch chưa được đo trên máy đích. Mốc 50 GB trước đây dành cho việc tạo snapshot cũ.
- Dùng tài khoản Windows thông thường. Installer có thể hiện UAC. Đăng ký native host trong HKCU của người dùng sẽ chạy trình duyệt.

## 2. Cài Git và Git LFS

Nếu có winget, mở PowerShell và chạy lần lượt.

```powershell
winget install --id Git.Git --exact --source winget
winget install --id GitHub.GitLFS --exact --source winget
```

Nếu không có winget, tải installer từ [Git](https://git-scm.com/downloads/win) và [Git LFS](https://git-lfs.com/).

Đóng PowerShell, mở cửa sổ mới và kiểm tra. Cả hai lệnh phải in phiên bản.

```powershell
git --version
git lfs version
```

## 3. Tải repo và Git LFS

Chọn vị trí mới hoặc thư mục trống. Không clone đè thư mục có dữ liệu.

```powershell
git clone --branch main --single-branch https://github.com/hyle-prime/Automation-Bundle.git C:\AutomationBundle
if ($LASTEXITCODE -ne 0) { throw 'Clone failed. Check GitHub access.' }
Set-Location C:\AutomationBundle
git lfs install --local
if ($LASTEXITCODE -ne 0) { throw 'Git LFS initialization failed.' }
git lfs pull
if ($LASTEXITCODE -ne 0) { throw 'Git LFS download failed.' }
git lfs fsck
if ($LASTEXITCODE -ne 0) { throw 'Git LFS verification failed.' }
git status --short
```

Git Credential Manager có thể mở trình duyệt để đăng nhập GitHub. Chọn tài khoản có quyền. Không đặt token trong URL hoặc gửi token vào log/chat.

Checkout vừa clone nên không có thay đổi local. Bộ cài từ chối sparse checkout và file còn là LFS pointer. GitHub Download ZIP có thể chứa pointer thay binary, nên dùng Git và Git LFS theo bước này.

Nếu đã có bộ bootstrap, có thể dùng `DOWNLOAD-ON-NEW-MACHINE.cmd` theo [hướng dẫn tổng quan](NEW-MACHINE-SETUP.md).

## 4. Kiểm tra và build

```powershell
Set-Location C:\AutomationBundle
.\CHECK-NEW-MACHINE.cmd
```

Preflight liệt kê runtime và file thiếu. Nếu checkout/LFS thiếu, sửa bước 3 trước. Sau đó chạy bộ cài.

```powershell
.\INSTALL-ON-NEW-MACHINE.cmd
```

Bộ cài chuẩn bị runtime khi cần, chạy `npm ci`, tạo Python virtual environment, cài requirements, typecheck, build UI và biên dịch hai native helper.

Chỉ tiếp tục khi không có lỗi và log kết thúc với `TOOLS_BUILT_CONFIGURATION_PENDING`. Đây là trạng thái đã build, còn cấu hình. Bộ cài không mở ứng dụng, nhập state cũ hoặc ghi Registry native host.

Nếu phải mở lại terminal sau installer, thực hiện rồi chạy lại. Không bỏ qua lỗi tải dependencies, typecheck, build hoặc compiler.

## 5. Cấu hình máy đích

Kiểm tra `.env.example`, `.env.local` nếu có, và các cấu hình trong giao diện Operator khi mở ứng dụng.

| Hạng mục | Thao tác |
|---|---|
| GoLogin | Cài GoLogin Desktop, đăng nhập, xác nhận executable |
| Tài khoản/API | Điền thông tin được phép dùng, đăng nhập lại khi cần |
| Input/output | Chọn thư mục tồn tại, có quyền đọc và ghi |
| Proxy | Cấu hình và thử kết nối |
| Python | Dùng venv do bộ cài tạo tại `gologin-ui-automation\python\.venv` |
| Native host | Manifest trỏ tới executable trong checkout hiện tại |
| Nối | Hoàn tất provision hợp lệ theo bước 7 |

Không giữ đường dẫn trỏ tới tài khoản Windows hoặc ổ đĩa máy cũ. Không commit mật khẩu, token, proxy credentials hoặc khóa riêng.

Để ứng dụng tạo state của người dùng hiện tại. Không chép registry Auto Create, lock, owner, PID, receipt hoặc queue cũ vào AppData mới. Nếu máy đích đã có dữ liệu, giữ nguyên và kiểm tra trước khi dùng.

## 6. Đăng ký hai native helper có source

Đóng bình thường trình duyệt và ứng dụng liên quan trên máy đích. Dùng PowerShell của cùng người dùng Windows sẽ chạy trình duyệt.

Lệnh dưới đây kiểm tra manifest/executable rồi đăng ký `com.stripe_autofill_new_site.data_import` và `com.gla_chatgpt_login_bridge` trong HKCU. Host Nối được xử lý riêng ở bước 7.

```powershell
$ErrorActionPreference = 'Stop'
Set-Location C:\AutomationBundle
. .\scripts\Bundle.Common.ps1
$layout = Get-BundleLayout -ScriptsDirectory (Join-Path (Get-Location).Path 'scripts')
$definitions = @(Get-NativeHostDefinitions -Layout $layout)
foreach ($definition in $definitions) {
    if (!(Test-Path -LiteralPath $definition.Executable -PathType Leaf)) {
        throw 'Native executable missing. Run the tool installer first.'
    }
    if (!(Test-Path -LiteralPath $definition.Manifest -PathType Leaf)) {
        throw 'Native manifest missing. Run the tool installer first.'
    }
    $manifest = Get-Content -LiteralPath $definition.Manifest -Raw | ConvertFrom-Json
    if ($manifest.name -ne $definition.Name -or
        [IO.Path]::GetFullPath($manifest.path) -ne [IO.Path]::GetFullPath($definition.Executable)) {
        throw 'Native manifest does not match this checkout.'
    }
    $expectedOrigin = 'chrome-extension://' + $definition.ExtensionId + '/'
    if ($manifest.type -ne 'stdio' -or @($manifest.allowed_origins).Count -ne 1 -or
        $manifest.allowed_origins[0] -ne $expectedOrigin) {
        throw 'Native manifest origin or transport is invalid.'
    }
}
foreach ($root in (Get-NativeMessagingRegistryRoots)) {
    foreach ($definition in $definitions) {
        $keyPath = Join-Path $root $definition.Name
        New-Item -Path $keyPath -Force | Out-Null
        Set-Item -Path $keyPath -Value ([IO.Path]::GetFullPath($definition.Manifest))
        Write-Host "Registered $($definition.Name) at $keyPath"
    }
}
```

Mở lại trình duyệt sau khi đăng ký. Giữ nguyên vị trí checkout. Nếu chuyển thư mục sau này, tạo lại manifest và đăng ký theo đường dẫn mới.

## 7. Provision Nối/Verified Companion

Bộ cài tools không tự tạo gói Nối hợp lệ cho máy mới.

1. Dùng quy trình phát hành/provision do chủ sở hữu Nối quản lý. Tài liệu lịch sử nằm tại `gologin-ui-automation/release-support/Noi-Release-Staging-67aca65c/release-tools/provision/README.md`. Người phát hành cần xác nhận quy trình phù hợp với release đang triển khai.
2. Cung cấp đường dẫn cài và identity của máy đích theo quy trình đó. Khóa ký giữ tại nơi phát hành, không đưa vào repo hoặc máy người dùng.
3. Cài gói đã cấp, đăng ký native host bằng công cụ đi kèm đúng release.
4. Kiểm tra release, chữ ký, identity và đường dẫn host.
5. Nếu bị từ chối pin/chữ ký/identity, lấy gói phát hành đúng cho đích. Không sửa hash, public key hoặc tắt xác minh để ép chạy.

Khi chưa có gói hợp lệ, có thể chuẩn bị công cụ và cấu hình nhưng chưa xác nhận Auto Create/Nối hoạt động.

## 8. Nạp extension

Trong đúng trình duyệt/profile cần dùng, mở `chrome://extensions`, bật Developer mode, chọn Load unpacked.

| Extension | Thư mục trong checkout |
|---|---|
| Login Helper | `gologin-ui-automation\extensions\chatgpt-login-helper` |
| Uzbekistan | `Uzebekistan` |
| Nối | Dùng extension đúng release đã xác nhận ở bước 7 |

Repo có `gologin-ui-automation\external\Noi-1.3.8`. Kiểm tra tương thích với Companion trước khi dùng. Không tự phối extension và host khác release.

Giữ nguyên `key` trong manifest. Đối chiếu extension ID với origin trong native manifest. Nếu không khớp, kiểm tra đúng thư mục/release, không mở rộng `allowed_origins` để bỏ qua lỗi.

Với GoLogin/Orbita, nạp extension vào đúng profile. Extension đã nạp ở Chrome thường chưa chứng minh nó có trong profile Orbita.

## 9. Khởi động và kiểm thử nhỏ

Mở GoLogin Desktop và đăng nhập. Hoàn tất provision Nối trước khi kiểm thử Auto Create. Dùng launcher Operator đi kèm.

```powershell
Set-Location C:\AutomationBundle\gologin-ui-automation
& '.\Start GoLogin Operator.bat'
```

Launcher thiết lập các cờ của dự án và gọi bước cài native host liên quan. Nếu báo lỗi Companion/host, xử lý trước khi tiếp tục. Không mở nhiều launcher cùng lúc.

Repo còn có `start.bat` cho các dịch vụ bundle. Không dùng nó để bỏ qua lỗi launcher Operator hoặc mở thêm instance. Nếu cần dịch vụ phụ như chkrr, kiểm tra luồng `scripts/start.ps1` và cấu hình tương ứng trước khi dùng.

Kiểm tra lần lượt.

- Operator mở được, hiển thị cấu hình máy mới.
- Login Helper kết nối, không báo thiếu host hoặc sai ID.
- Uzbekistan kết nối importer, đọc được input được chọn.
- Nối/Companion xác minh hợp lệ và giao tiếp được.
- Chạy một công việc nhỏ, đã được phép thực hiện, trên profile kiểm thử riêng.
- Kiểm tra hoàn tất một lần, không chạy trùng. Thử Stop/restart và kiểm tra công việc đã hoàn tất không tự chạy lại.
- Chỉ tăng số lượng sau khi kiểm tra nhỏ đạt yêu cầu.

Không dùng ngay batch lớn hoặc tự nhập batch cũ để thử cài đặt.

## 10. Xử lý lỗi

| Hiện tượng | Cách xử lý |
|---|---|
| Repo not found hoặc 403 | Đăng nhập GitHub bằng tài khoản có quyền |
| Thiếu binary/LFS pointer | Chạy lại `git lfs pull`, `git lfs fsck` và preflight |
| Sparse checkout refused | Clone đầy đủ theo bước 3 |
| Không tìm thấy runtime | Hoàn tất installer, mở terminal mới, chạy preflight |
| C# compiler missing | Cài .NET Framework Developer Pack phù hợp theo lỗi installer, build lại |
| Native host not found | Kiểm tra manifest, executable, HKCU đúng người dùng, mở lại trình duyệt |
| Extension ID không khớp | Nạp đúng extension/key gốc, tạo lại manifest đúng bản source |
| Nối bị từ chối pin/identity | Lấy gói provision đúng máy và release |
| Xuất hiện đường dẫn cũ | Sửa từng cấu hình liên quan, tránh thay hàng loạt trong source/dữ liệu lịch sử |
| Cookie/token cũ không dùng được | Đăng nhập lại, không giả định DPAPI chuyển được giữa máy |

## Điều kiện hoàn tất

Checkout/LFS đầy đủ, build và typecheck thành công, cấu hình đúng máy đích, host giao tiếp với extension, Nối được provision hợp lệ nếu sử dụng, và công việc kiểm thử nhỏ hoàn tất an toàn.

Các bước được đối chiếu với source và kiểm tra offline. Chưa thực hiện cài thực tế trên máy Windows mới trong lượt viết tài liệu này. Snapshot cũ đã được bỏ qua theo lựa chọn của chủ sở hữu, nên việc thiếu snapshot không chặn luồng cài mới.
