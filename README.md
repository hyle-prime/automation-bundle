# Automation Bundle

Bộ script dành cho Windows, gồm Uzbekistan, GoLogin Operator và chkrr.

## Tải và cài trên máy mới

1. Trong repository, chọn **Code → Download ZIP** để tải toàn bộ mã, hoặc dùng Git theo lệnh bên dưới.
2. Giải nén hoàn toàn vào thư mục có đường dẫn ngắn, ví dụ `C:\AutomationBundle`.
3. Chạy **INSTALL-ON-NEW-MACHINE.cmd**. Bộ cài tự tải trạng thái mã hóa từ GitHub khi thư mục mã chưa có trạng thái, kiểm tra SHA-256, rồi kiểm tra/cài Node.js, Python, GoLogin và build ứng dụng.
4. Nhập mật khẩu transfer cũ khi được hỏi và làm theo hướng dẫn trên màn hình.
5. Đăng nhập GoLogin trên máy mới, đợi đồng bộ profile và đóng các cửa sổ profile khi bộ cài yêu cầu.
6. Khi cài xong, mở shortcut **Automation Bundle** trên Desktop.

Xem thêm `CAI-DAT-TREN-MAY-MOI.txt`. Máy đích cần Internet trong lần cài đầu. GPM và PDF Bridge là ứng dụng/dịch vụ riêng nếu bạn dùng các chức năng đó.

Nếu máy mới đã có Git, mở terminal tại nơi muốn lưu mã:

```powershell
git clone https://github.com/hyle-prime/automation-bundle.git
cd automation-bundle
.\INSTALL-ON-NEW-MACHINE.cmd
```

## Mã nguồn và gói chuyển máy

Repository chứa mã nguồn và các kiểm thử. Tệp ZIP ở **Releases** là bản cài chuyển máy được tạo từ phiên bản mã đã đánh dấu bằng tag. Gói dữ liệu riêng tư được mã hóa bằng mật khẩu transfer; lưu mật khẩu riêng để có thể khôi phục trên máy mới.

Mã tải bằng **Code → Download ZIP** không chứa key hoặc trạng thái dạng plaintext. Bộ cài tải riêng `private-state.saf` từ phiên bản Release đã ghim trong `github-transfer-state.json`; không cần tải gói chuyển máy ZIP thủ công. Trạng thái đã có trong thư mục cài được giữ lại. Gói ZIP chuyển máy v17 trong Releases vẫn là lựa chọn bổ sung.

## Cập nhật những lần sau

Sửa mã trong bản làm việc, chạy các kiểm thử liên quan, rồi cập nhật mã lên repository và tạo Release mới. Không commit key, tài khoản, log hay dữ liệu vận hành vào Git; `.gitignore` ở gốc đã loại các tệp đó. Tạo gói chuyển máy mới bằng `CREATE-TRANSFER-PACKAGE.cmd` ở một bản cài đã cấu hình.

Repository này công khai. Gói chuyển máy ở Releases có trạng thái riêng tư đã mã hóa; bất kỳ ai cũng có thể tải bản mã hóa. Không lưu mật khẩu transfer trong repository hoặc Release. Chủ sở hữu đã chọn công khai gói mã hóa; các bản sao đã tải xuống không thể thu hồi bằng việc xóa Release.

## Xác minh

Mỗi Release kèm checksum SHA-256 và mô tả những kiểm tra thực sự đã chạy. Kiểm thử trên máy nguồn không thay thế việc xác nhận cài đặt trên một máy Windows sạch.
