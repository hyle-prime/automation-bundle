# Nối 1.3.8 trên Windows x64

Bộ cài thử cho checkout C:\AutomationBundle, nhánh main, commit b1a032d2491ad51ca0c1be33a060d9cbf7e3a6b6. Giữ nguyên bản v16. Bộ cài chỉ dành cho máy chưa có Nối Verified Companion. Mỗi máy dùng một phiên phát hành riêng.

1. Dùng Noi-Target.zip trong nhánh noi-target-v1 theo README.md. So sánh Get-FileHash .\Noi-Target.zip -Algorithm SHA256 với mã nhận riêng. Giải nén vào thư mục cục bộ. Cần Node.js x64 24 LTS trong Program Files, Git, Windows PowerShell 5.1 và tar của Windows. Dùng đúng tài khoản Windows thông thường.
2. Lưu công việc, đóng Operator, Companion và các profile Orbita trước khi cài. Chạy KIEM-TRA.cmd. Chỉ đi tiếp nếu thấy PREFLIGHT_OK. Nếu đã cài, dùng XAC-MINH.cmd. Không sửa ACL, key, hash hay registry để vượt kiểm tra.
3. Dùng thư mục chia sẻ trống, riêng, có quyền đọc ghi cho đúng hai bên, kết nối trực tiếp, không dùng đồng bộ đám mây. Mỗi bên nhập đường dẫn đầy đủ trên máy mình, không thêm ngoặc kép và không thêm dấu gạch cuối đường dẫn. Người phát hành chạy PHAT-HANH.cmd trước. Máy đích chạy CAI-NOI.cmd. Giữ cả hai cửa sổ mở. Nếu phiên đã dừng, không dùng lại thư mục đó.
4. Đối chiếu mã phiên trên hai màn hình qua kênh độc lập. Chỉ gõ YES khi khớp và đồng ý gửi tên Windows, SID, tên thư mục người dùng và hash phần mềm cho máy phát hành. Đối chiếu mã yêu cầu và SHA-256 PowerShell. Không đưa thông tin tài khoản vào chat.
5. Khi hiện hộp thoại Nối, kiểm tra tài khoản, userData, vault và mã duyệt rồi chọn Tạo danh tính trong 10 phút. Đóng hộp thoại kết quả. Đối chiếu toàn bộ fingerprint công khai và mã tệp cuối với người phát hành. Không chia sẻ private.dpapi hay Local State. Chờ INSTALL_VERIFIED. Đăng ký host đã nằm trong CAI-NOI.cmd.
6. Mở lại bằng Start GoLogin Operator.bat tại C:\AutomationBundle\gologin-ui-automation để nạp thay đổi nguồn. Dùng profile thử riêng có extension Nối đúng bản. Chạy XAC-MINH.cmd. Từ C:\AutomationBundle có thể chạy .\scripts\doctor.ps1 -Runtime trong PowerShell. Listener ready chỉ kiểm tra tiến trình. Cần thêm bằng chứng bắt tay ở bên dưới.

## Khi có lỗi

Dừng tại thông báo STOP. Không chạy lại trình tạo danh tính, không xóa thư mục hoặc khóa, không chép file của máy khác. Giữ nguyên %USERPROFILE%\NoiInstallV1, NoiLocalV1, NoiLocalV1Data và %LOCALAPPDATA%\NoiIdentityVault-02. Bản gốc của bốn tệp được lưu trong NoiInstallV1\before trước khi thay. Nếu có review.json nhưng chưa có installed.json, kiểm tra từng hash và trạng thái đăng ký trước khi quyết định khôi phục. Các bước ghi liên tệp và registry không phải một giao dịch nguyên tử. Nếu mất tiến trình phát hành giữa chừng, khóa phiên trong RAM không thể khôi phục từ thư mục trao đổi.

## Xác nhận runtime

Kiểm tra chrome://extensions trong đúng profile thử, ID oelcilnmihgpeihnmngcabdaolmcfdpj và phiên bản 1.3.8. Xác minh lần enroll mới qua com.noi.orbita_session, installationProof hợp lệ với SPKI của chính máy, /v1/ready có xác thực trả paired=true và epoch đúng. Mở popup để visibleReady kiểm tra cùng phiên và epoch, fingerprint khớp trong 30 giây. Chỉ lưu thời gian, phiên bản, kết quả đã che dữ liệu. HTTP /health trên 38477, Doctor và cổng 18479 riêng lẻ chưa chứng minh bắt tay. Không chạy /v1/start, batch, đăng nhập tài khoản thật hay giao dịch.
