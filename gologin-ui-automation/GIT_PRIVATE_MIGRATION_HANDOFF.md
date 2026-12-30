# Bàn giao Git private và chuyển máy cho Auto Create

Ngày kiểm tra 2026-12-30. Phạm vi gồm Operator, Login Helper, Nối, Uzbekistan, native hosts, dữ liệu và các phụ thuộc bên ngoài project.

## Kết luận hiện tại

Cây source của Operator và Uzbekistan chưa đủ để dựng lại toàn bộ hệ thống trên máy khác. Có phụ thuộc ngoài project, dữ liệu riêng tư, đăng ký Native Messaging trong Windows Registry và cấu hình định danh gắn với máy.

Người dùng yêu cầu đưa cả dữ liệu riêng tư cần thiết vào kế hoạch Git private. Danh sách này giữ các nhóm đó. Lượt kiểm tra này chỉ tạo tài liệu và metadata, chưa sao chép payload bí mật, chưa commit hoặc push.

Clone repository hiện tại chưa được chứng minh có thể chạy ngay trên máy mới. Phần Nối có đường dẫn cố định, release receipt, DPAPI và ACL cần thiết lập hợp lệ cho máy đích. Bản đang chạy chưa được restart để nạp bản sửa options-page mới nhất. Chi tiết activation còn tồn tại trong AUTO_CREATE_FIX_PROGRESS.md.

## Đọc bộ hồ sơ

- docs/git-migration-20261230/inventory/TREE.txt là cây file đã liệt kê theo từng root.
- inventory/files.csv có đường dẫn tuyệt đối, đường dẫn tương đối, nhóm xử lý, dung lượng, thời điểm sửa và cờ file từ 100 MiB.
- inventory/roots.json ghi từng root đã tìm thấy hoặc đang thiếu.
- inventory/extension-manifests.json ghi tên, phiên bản, ID suy ra từ public manifest key và SHA-256 của manifest.
- inventory/native-host-registrations.json ghi đăng ký HKCU của các host liên quan đã tìm thấy.
- inventory/source-path-references.json ghi file và dòng có literal đường dẫn Windows trong source hiện tại. Đây là phép tìm tĩnh, có thể gồm test fixture hoặc đường dẫn ví dụ. Đường dẫn ghép động cần đối chiếu source.
- inventory/environment-variable-names.json chỉ chứa tên biến process.env dạng truy cập tĩnh. Không chứa giá trị bí mật và không phải danh sách đầy đủ mọi biến Python, C# hoặc truy cập động.
- inventory/omitted-subtrees.json ghi từng subtree không duyệt, gồm dependency có thể cài lại, cache, symlink và profile browser đang hoạt động.
- inventory/issues.json ghi lỗi hoặc root chưa tìm thấy. Không được bỏ qua file này khi đóng gói.
- inventory/summary.json ghi thời gian, số lượng, dung lượng và danh sách file lớn.

Inventory là metadata tại thời điểm quét. Nội dung dữ liệu đang chạy chưa được chụp nhất quán hoặc băm toàn bộ. Các nhãn category hỗ trợ review, không phải lệnh xóa hoặc bộ lọc Git được phê duyệt tự động.

## Cấu trúc repository đề xuất

Giữ Operator tại operator/ và Uzbekistan tại external/Uzebekistan/. Lưu dependency ngoài project tại external/ hoặc release-support/. Lưu dữ liệu riêng tư tại private-data/ theo từng nguồn. Đặt manifest ánh xạ đường dẫn nguồn và đường dẫn khôi phục tại migration/.

Đây là bố trí đề xuất cho AI thực hiện Git. Chưa di chuyển project hiện tại. Các launcher, đường dẫn tương đối theo cwd và literal Windows phải được cập nhật, build và test trước khi dùng bố trí mới.

Operator hiện không có .git. Uzbekistan có thư mục .git rỗng và git rev-parse không nhận diện được repository. Giữ nguyên hiện trạng này khi bàn giao, đối chiếu repository đích trước khi khởi tạo hoặc nối remote. Bảo toàn các sửa đổi sẵn có và tránh push đè lịch sử.

## 1. Operator cần giữ

Root hiện tại là C:\Users\HuyHaySuy\Downloads\gologin-ui-automation.

| Nhóm | Nội dung và lý do |
| --- | --- |
| Source và cấu hình build | src/, scripts/, package.json, package-lock.json, tsconfig*, electron.vite.config.*, cấu hình test và các file build đang có |
| Login Helper | Toàn bộ extensions/chatgpt-login-helper/, gồm manifest, worker, content scripts, native bridge client và noi-status/ |
| Native relay | extensions/chatgpt-login-helper/native-host/, gồm GlaChatGptNativeRelay.cs, binary và các manifest thường/Auto Create |
| Các extension đi kèm | Toàn bộ extensions/ để bảo toàn tài nguyên và các nhánh chức năng, đối chiếu version trước khi chọn bản triển khai |
| Test và tài liệu | Các test trong src/, verification/, scripts/, tài liệu thiết kế, AGENTS.md, AUTO_CREATE_FIX_PROGRESS.md, BUG_FIX_LEDGER.md và README liên quan |
| Cấu hình riêng tư | .env.local, .env hoặc file cấu hình thực tế đang sử dụng. .env.local hiện khai báo CLIPROXY_KEY, OTPGMAIL_API_KEY, GMAIL94_API_KEY |
| Kết quả tài khoản | artifacts/chatgpt-registration-accounts.txt nếu có, cùng các output riêng tư cần giữ |
| Bằng chứng release | Những phần work/ phục vụ native build, release provenance, migration và bản sửa chưa có trong source chuẩn |

Không bỏ toàn bộ artifacts/ theo một quy tắc chung. Tệp tài khoản đăng ký có thể chứa email, mật khẩu và TOTP. Cũng không bỏ toàn bộ work/ vì có source và công cụ native release đang được tham chiếu.

node_modules/ có thể dựng lại từ lockfile. Giữ binary release đã kiểm chứng hoặc gói release riêng khi cần chạy đúng bản cũ. out/, dist/ và các bản snapshot phải phân biệt với source hiện tại, tránh để AI build nhầm bản lịch sử.

## 2. Uzbekistan cần giữ

Root hiện tại là C:\New_folder\Code\python\Uzebekistan.

Giữ toàn bộ source và tài nguyên gốc, bao gồm manifest.json, extension-assets.json, background/content scripts, các adapter Nối, noi-status/, build-extension.ps1, sync-gologin-extension.ps1, tests/, các công cụ Python, native C# và window-arranger/.

Giữ stripe_autofill_native_host.cs, stripe_autofill_native_host.exe, stripe_autofill_native_host.json và install-stripe-native-host-user.bat. Manifest và Registry sẽ cần đường dẫn máy đích. Giữ manifest key của extension để duy trì ID mà Native Messaging allowed_origins sử dụng.

Các nhóm dữ liệu riêng tư phải được kiểm tra và mang theo khi hiện diện gồm những mục sau.

- UZBEKISTAN.txt, metadata provenance, transaction journal và backup liên quan tới hàng đợi địa chỉ.
- thai_addresses.sqlite3, các database/cấu hình khác được source hoặc môi trường tham chiếu.
- kho_outlook.txt, Student_info.txt và dữ liệu đầu vào người dùng còn cần.
- success_accounts.txt, success/pending/bindings của Auto Create, nhật ký attempt và các file kết quả thanh toán.
- Các file cấu hình Google Sheet, OAuth/API credential, dữ liệu thẻ và kết quả sử dụng còn cần đối soát.
- apps-script/ hoặc script dịch vụ ngoài có trong cây nguồn, cùng deployment ID và cấu hình đã triển khai.

Không ghép state giao dịch từ những thời điểm khác nhau. Giữ journal và file pending để kiểm tra recovery. Không tự xóa vì tên file có pending, tmp hoặc backup.

Source Uzbekistan hiện là 1.0.83. Máy đang có cả các bản cài 1.0.82 và 1.0.83. Chọn source hiện tại để build và kiểm tra đồng bộ có chủ đích, không lấy ngẫu nhiên một thư mục profile làm bản chuẩn.

window-arranger/ có arrange-orbita-gui.ps1, list-windows.ps1, Open Window Arranger.bat và Open Window Arranger.vbs. Operator dùng WINDOW_ARRANGER_DIR hoặc đường dẫn mặc định tới thư mục này.

## 3. Nối và Companion ngoài project

| Nguồn | Vai trò và xử lý |
| --- | --- |
| C:\Users\HuyHaySuy\Noi-Desktop-Verified-02 | Package Companion đang được source tham chiếu. Giữ toàn bộ package để bảo toàn runtime và tài nguyên |
| resources/app.asar | Code đã đóng gói, cần khớp release được kiểm chứng |
| resources/noi-native/NoiNativeHost.exe | Native broker |
| resources/noi-native/com.noi.orbita_session.json | Manifest Native Messaging |
| resources/noi-native/noi-native-pins.json | Metadata release cần bảo toàn cùng package |
| C:\Users\HuyHaySuy\Noi-Release-Staging-67aca65c | Source/công cụ release, provisioning và retained session nằm ngoài hai project |
| %LOCALAPPDATA%\NoiIdentityVault-01\private.dpapi | Kho định danh riêng tư gắn với môi trường Windows |
| %USERPROFILE%\.gologin\extensions\user-extensions | Các bản extension đã cài, cần inventory để chọn đúng release và giữ key/ID |

src/desktop/noiProofAdapter.mjs tham chiếu retained session tại Noi-Release-Staging-67aca65c/release-tools/provision-final/ProvisionPack-USckYH/packages/gologin-ui-automation-win32-x64/provision-runtime/session. Đây là dependency được kiểm chứng từ source, không được suy đoán staging chỉ chứa file tạm.

Những phần release-support cần giữ để AI dựng lại gồm deployment-source/, app-build/source hoặc src/ tương ứng, release-tools/ cùng package-lock.json, vendor runtime, vault-rollout-source/, các script tạo package/provision, metadata inventory và source native đang dùng dưới work/native-session-activation/. Có nhiều bản baseline/candidate. Lưu provenance và đối chiếu script build trước khi chọn bản.

Không sửa tay receipt, bỏ kiểm tra chữ ký, vô hiệu hóa pin hoặc dùng fixture identity để làm package chạy trên máy mới. Cần quy trình cài đặt/provisioning hợp lệ cho máy đích, giữ nguyên các kiểm tra bảo vệ.

Manifest kiểm tra trên máy có 24 bản Nối 1.3.8 mang ID oelcilnmihgpeihnmngcabdaolmcfdpj, cùng các bản cũ khác. Dùng inventory/extension-manifests.json để truy về đường dẫn. Tên folder ngẫu nhiên của GoLogin không phải extension ID.

Lưu ý quan trọng, extensions/Noi-Proxy-1.2.0/Noi/manifest.json trong project hiện ghi phiên bản 1.3.3 và không có manifest key. Vì vậy chỉ commit folder Nối trong Operator sẽ chưa mang theo đúng bản 1.3.8 đang sử dụng. Một bản 1.3.8 đã tìm thấy tại C:\Users\HuyHaySuy\.gologin\extensions\user-extensions\adzrzjufsjwzozophpaznbtiyjbwzudn. AI đóng gói cần giữ source/tài nguyên của release đã chọn từ nguồn thực tế, kiểm tra inventory/active-noi-release-candidates.json và bảo toàn key. Chưa tự thay thế folder Nối cũ trong lượt audit này.

## 4. Dữ liệu ngoài source cần đưa vào kế hoạch

| Root | Cách mang theo |
| --- | --- |
| %LOCALAPPDATA%\GoLogin UI Automation | Durable registry, control store, receipts, cleanup store, account assignment ledger và secret đi kèm, profile ledger, proxy/fingerprint state |
| %APPDATA%\gologin-ui-automation | settings.json và dữ liệu người dùng của Operator |
| %APPDATA%\gologin-ui-automation-noi-service | Cấu hình và dữ liệu riêng của Companion |
| %USERPROFILE%\.gologin | Browser runtime, extension cài đặt, metadata và cấu hình provider |
| %APPDATA%\GoLogin | Cấu hình provider và profile state nếu cần chuyển profile |
| C:\New_folder\Code\python\Link_pay | Công cụ và link_result.txt được native host tham chiếu |
| C:\New_folder\Code\python\chkrr\chrome-extension-project | results.txt và tài nguyên liên quan |
| %USERPROFILE%\Documents\GPMLogin | setting.dat và cấu hình của nhánh GPM nếu sử dụng |

account-assignment-secret.json và account-assignments.json phải được bảo toàn thành cặp cùng epoch dữ liệu. Secret này liên kết các correlation ID. Không tạo secret mới rồi ghép với ledger cũ.

Registry Auto Create chỉ lưu các trường tài khoản được chọn để persistence, không phải bản sao toàn bộ email/password/TOTP mà người dùng đã nhập. Danh sách tài khoản chỉ có trong UI hoặc bộ nhớ cần có tệp đầu vào riêng. Không coi việc sao chép registry là đã sao chép đủ tài khoản.

Các đường dẫn ngoài nguồn nêu trên mới là những dependency đã kiểm tra. Nếu người dùng chọn thêm file CSV, JSON, tài khoản, proxy hoặc tài liệu qua hộp thoại, AI đóng gói phải bổ sung file thực tế đã chọn. Inventory filesystem không khôi phục được input chỉ tồn tại trong bộ nhớ.

## 5. Bí mật và dữ liệu gắn với máy

Repository private vẫn có thể lưu dữ liệu nhạy cảm lâu dài trong lịch sử. Theo yêu cầu người dùng, đưa các tệp cần thiết vào phạm vi bàn giao và kiểm tra .gitignore để chúng không bị loại ngoài ý muốn. Chưa được đăng tải nội dung bí mật trong chat, log kiểm tra hoặc CI artifact.

DPAPI/safeStorage phụ thuộc môi trường Windows. Việc có private.dpapi, Local State hoặc encrypted settings trong Git không chứng minh máy mới giải mã được.

Đối với API key, mật khẩu, TOTP và OAuth, cần nguồn cấu hình hợp lệ có thể nhập lại hoặc cơ chế export được ứng dụng hỗ trợ trên máy nguồn. Đối với định danh Nối, cần cài/provision hợp lệ trên máy đích và cập nhật release theo quy trình của dự án. Không coi ciphertext sao chép từ máy cũ là định danh đã hoạt động.

Không mang PID, process creation time, HWND, mutex, pipe, port runtime và lease của máy cũ sang làm bằng chứng ownership trên máy mới. Các file lock được tái tạo theo vòng đời process. Các giao dịch chưa hoàn tất được giữ làm bằng chứng và xử lý qua recovery, không tự biến thành success hoặc chưa dùng.

## 6. Các thay đổi môi trường bắt buộc phải kiểm tra

- src/desktop/noiCompanionRuntime.mjs, noiCompiledReleaseTrust.ts, noiReleaseGate.mjs và noiProofAdapter.mjs chứa đường dẫn cụ thể của máy hiện tại.
- src/core/windowArrangerService.ts, autoCreatePaymentSuccess.ts và studentVerificationRuntime.ts có đường dẫn mặc định ngoài project.
- Native host Uzbekistan có đường dẫn tới Link_pay và chkrr. SAF_RESULTS_CARD_FILE và SAF_THAI_ADDRESS_DB cần đối chiếu với code ở máy đích.
- Native host manifests và Registry HKCU phải được đăng ký lại cho đường dẫn mới.
- Native student queue đang gọi đích danh C:\Users\HuyHaySuy\miniconda3\python.exe từ extensions/gologin-student-workspace-v1.0.0/native-queue-host/launch-queue-host.cmd. Cài Python vào một chỗ khác và chỉ cập nhật PATH sẽ chưa sửa launcher này.
- Orbita mà release trust hiện tham chiếu là orbita-browser-156/chrome.exe. Không suy ra browser mới nhất được cài là browser được release chấp nhận.
- Những đường dẫn theo process.cwd() yêu cầu launcher khởi chạy đúng working directory.
- SID, ACL, OS secret storage và package integrity phải kiểm tra trên máy mới.
- Cloud deployment, Google Sheet/Apps Script, provider account, browser license, API access và trạng thái dịch vụ ngoài không được tạo chỉ bằng git pull.

## 7. Những chỗ đang thiếu hoặc chưa chứng minh

1. %APPDATA%\GPMLogin không có tại thời điểm audit. Documents/GPMLogin có tồn tại. Nhánh GPM phải đối chiếu lại đường dẫn runtime nếu cần dùng.
2. Native host com.local.document_bridge được đăng ký nhưng root C:\Users\HuyHaySuy\Documents\ChatGPT\VER STUDENT\transcript_tool chưa tìm thấy. Không được đánh dấu nhánh document/student đầy đủ. Cần khôi phục source/package thật hoặc xác nhận nhánh này không thuộc chức năng triển khai.
3. Chưa có snapshot nhất quán của batch đang chạy. Chưa export input chỉ nằm trong bộ nhớ hoặc giải mã/export bí mật bằng ứng dụng.
4. Chưa build/cài trên một Windows user hoặc máy mới. Chưa chứng minh provisioning Nối và đăng nhập dịch vụ ngoài trên máy đích.
5. Những thư mục profile đang hoạt động được ghi rõ trong omitted-subtrees.json. Chúng cần provider export/sync hoặc snapshot khi đã ngừng ghi.
6. Cây source có nhiều snapshot và binary lịch sử. Inventory liệt kê chúng để đối chiếu, chưa xác nhận tất cả đều cần commit.

Các thiếu hụt của nhánh phụ không tự động chứng minh Auto Create chính bị lỗi. Tuy nhiên, không được tuyên bố toàn hệ thống đã portable khi những mục này chưa được giải quyết.

## 8. Checklist cho AI đưa lên Git private

1. Đọc tài liệu này, progress hiện tại, roots.json, issues.json và omitted-subtrees.json.
2. Đối chiếu scope repository đích. Chưa có URL repository được lưu trong bộ tài liệu này.
3. Giữ source hiện tại, lockfile, tests và tài nguyên đã sửa. Giữ nguồn native và release-support ngoài project.
4. Lập private-data manifest theo đường dẫn nguồn, đường dẫn khôi phục, loại dữ liệu và cách nhập/export. Bao gồm .env.local, tài khoản, TOTP, dữ liệu thẻ, cấu hình Sheet và durable state còn cần theo yêu cầu người dùng.
5. Với hệ thống đang chạy, chỉ chuẩn bị source/manifest. Chụp durable state sau khi các writer đã dừng ghi hoặc dùng snapshot/export có tính nhất quán được hệ thống hỗ trợ. Không tự dừng batch chỉ để hoàn tất tài liệu.
6. Phân biệt chạy batch mới với chuyển tiếp batch cũ. Giữ lịch sử chống dùng lại tài khoản. Chuyển tiếp batch cũ cần reconcile ownership và các side effect với provider, không resume bằng PID cũ.
7. Kiểm tra file lớn từ summary.json trước commit. Dùng Git LFS hoặc private release artifact theo giới hạn của dịch vụ đích. Xác minh binary/LFS object thật đã được tải lên, không chỉ pointer.
8. Kiểm tra git status, git diff, git check-ignore -v với từng file riêng tư bắt buộc. Không dùng git add -f toàn bộ thư mục lớn một cách mù quáng.
9. Tạo checksum của gói đã chụp nhất quán, kèm manifest phiên bản và nguồn. Inventory hiện tại chỉ băm extension manifest.
10. Sau commit/push được người dùng giao, thử clone sạch và kiểm tra đủ LFS object, cấu hình riêng tư và release-support trước khi tuyên bố bàn giao xong.

Lần quét đầu ghi nhận 52 file từ 100 MiB, trong đó thai_addresses.sqlite3 hơn 1 GB. Các bản database lịch sử và nhiều browser version làm dung lượng tăng đáng kể. Số lượng file trong inventory không phải số lượng bắt buộc commit. Kiểm tra quota LFS/release của dịch vụ Git riêng tư trước khi chọn phương thức lưu.

## 9. Checklist chạy trên máy mới

1. Cài môi trường build phù hợp package/lockfile. Máy nguồn được quan sát có Node 24.22.3, npm 11.19.1, Python 3.14.0 và Git 2.53.0.windows.2. Đây là version quan sát, không phải yêu cầu tối thiểu đã chứng minh.
2. Restore layout hoặc sửa đường dẫn qua cấu hình/source được kiểm thử. Cài dependency Operator bằng npm ci tại root Operator đã chọn.
3. Khôi phục dữ liệu riêng tư theo manifest, kiểm tra schema, secret-ledger pairing và nguồn tài khoản. Nhập lại secret không thể chuyển trực tiếp.
4. Build Operator theo scripts trong package.json. Build Uzbekistan bằng build-extension.ps1 và kiểm tra ZIP theo extension-assets.json.
5. Build/cài các native host bằng quy trình hiện có, đăng ký Native Messaging cho user hiện tại, kiểm tra path và allowed_origins. Không chạy script provisioning lịch sử mà chưa đọc điều kiện và scope.
6. Cài browser/provider, extension có key đúng và Companion release hợp lệ. Thiết lập định danh Nối cho máy đích theo quy trình được dự án hỗ trợ.
7. Chạy typecheck, test regression liên quan, native test và packaging test. So sánh với kết quả trong progress, ghi lại kết quả thực của máy mới.
8. Mở Operator, kiểm tra health/handshake, extension options-page, native relay, đường dẫn tài khoản/dữ liệu và nhận sự kiện. Chỉ bắt đầu thao tác tạo tài khoản, profile hoặc proxy có phí khi được giao.
9. Chạy smoke test đầu-cuối có kiểm soát và ghi kết quả. Chỉ kết luận máy mới hoạt động sau bằng chứng này.

## Kiểm tra lại inventory

Chạy từ root Operator bằng lệnh python -X utf8 docs/git-migration-20261230/audit_inventory.py --output docs/git-migration-20261230/inventory.

Script chỉ ghi metadata vào output. Không stop/start process, không sửa Registry, không copy payload bí mật, không cập nhật profile và không push Git. Nếu chạy khi batch hoạt động, kết quả vẫn là inventory không nhất quán theo thời gian của dữ liệu live.

Hai tệp bổ sung active-noi-release-candidates.json và python-environment-observed.json là bằng chứng thu thập riêng trong lượt audit này. Lệnh audit_inventory.py không tái tạo hai tệp đó. Cần thu thập lại nếu source Nối hoặc môi trường Python thay đổi.

## Kết quả kiểm tra bộ bàn giao

- Inventory hoàn tất lúc 2026-12-30T13:41:31Z, ghi nhận 84.686 file riêng biệt trên 18 root được khai báo, với 16 root tồn tại.
- 332 subtree được ghi nhận là không duyệt. Bốn junction đều trỏ về source/tài nguyên đã nằm trong root Operator. Hai subtree profile live cần export hoặc snapshot nhất quán.
- 52 file từ 100 MiB. Dung lượng metadata thống kê khoảng 29,53 GB, gồm nhiều bản lịch sử và browser runtime.
- Cả 24 candidate Nối 1.3.8 đã kiểm tra có cùng tree digest. Chi tiết từng file nằm trong active-noi-release-candidates.json.
- 17 PASS / 0 FAIL / 0 SKIP cho test của script inventory. Python syntax PASS. Đã đối chiếu số dòng CSV, tính duy nhất đường dẫn và 52 tham chiếu đường dẫn Windows trong source.
- Đã review code/tài liệu bổ sung và diff progress. Nội dung progress cũ được giữ nguyên theo kiểm tra prefix byte.
- Không chạy lại typecheck hoặc regression suite của Operator trong lượt audit tài liệu này. Không sửa runtime source, không restart/cài extension và không commit/push.
