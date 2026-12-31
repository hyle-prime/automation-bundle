# Nối 1.3.8 cho Windows x64

Gói Target dành cho máy đã có C:\AutomationBundle ở main b1a032d2491ad51ca0c1be33a060d9cbf7e3a6b6. Giữ checkout đó nguyên trạng. Cần Git có quyền đọc kho, Node 24 LTS x64 trong Program Files, Windows PowerShell 5.1, tar của Windows và Orbita 156 hoặc 159 có hash được hỗ trợ. Chạy bằng tài khoản Windows của người sử dụng.

## Tải vào thư mục riêng bằng PowerShell

    git clone --depth 1 --single-branch --branch noi-target-v1 https://github.com/hyle-prime/Automation-Bundle.git "$env:USERPROFILE\Noi-Target-v1"
    Set-Location -LiteralPath "$env:USERPROFILE\Noi-Target-v1"
    Get-FileHash .\Noi-Target.zip -Algorithm SHA256
    node .\cai-noi.cjs --check

Đối chiếu commit và SHA-256 qua kênh độc lập trước khi chạy. Nếu thư mục tải đã tồn tại, xác minh đúng commit và không có thay đổi cục bộ. Cờ --check-package chỉ kiểm tra gói. Mặc định --check giải nén vào thư mục tạm mới, kiểm tra gói và điều kiện cài đặt trên máy. Nếu đã có cài đặt hoàn chỉnh, chương trình sẽ xác minh bản đang có. Không tự đóng chương trình.

## Cấp riêng cho từng máy

Chỉ tiếp tục sau PREFLIGHT_OK. Đọc HUONG-DAN.md. Người phát hành mở PHAT-HANH.cmd tại máy phát hành, dùng một thư mục trao đổi mới, trống, riêng và chỉ cho hai máy đọc ghi. Thay đường dẫn ví dụ bằng đường dẫn thực đã được xác nhận và chạy tại thư mục vừa tải.

    node .\cai-noi.cjs --install "\\MAY-PHAT-HANH\ThuMucPhien"

Cờ --install chạy lại kiểm tra trước khi cấp. Xác nhận mã hai bên và tạo danh tính trên chính máy đích. Không đưa dữ liệu của phiên lên Git. Khi thấy INSTALL_VERIFIED, mở lại Operator và chạy lệnh sau.

    node .\cai-noi.cjs --verify

Kiểm tra bắt tay trên profile thử như trong HUONG-DAN.md. Nếu có cài đặt dở dang, giữ lại trạng thái và dừng. ZIP này chưa chứa bản kích hoạt riêng cho bất kỳ máy nào. Các PE thử chưa ký Authenticode. Chữ ký giao thức được cấp riêng theo phiên.