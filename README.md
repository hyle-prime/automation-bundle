# Automation Bundle

Bộ script dành cho Windows, gồm Uzbekistan, GoLogin Operator và chkrr.

## Tải và cài trên máy mới

1. Mở https://github.com/hyle-prime/automation-bundle/releases/latest.
2. Mở **Releases**, chọn bản mới nhất và tải file `AutomationBundle-Transfer-...zip` trong **Assets**. Chọn gói này để có bộ cài cùng trạng thái chuyển máy.
3. Giải nén hoàn toàn vào thư mục có đường dẫn ngắn, ví dụ `C:\AutomationBundle`.
4. Chạy `INSTALL-ON-NEW-MACHINE.cmd`, nhập mật khẩu transfer và làm theo hướng dẫn trên màn hình.
5. Đăng nhập GoLogin trên máy mới, đợi đồng bộ profile và đóng các cửa sổ profile khi bộ cài yêu cầu.
6. Khi cài xong, mở shortcut **Automation Bundle** trên Desktop.

Xem thêm `CAI-DAT-TREN-MAY-MOI.txt`. Máy đích cần Internet trong lần cài đầu. GPM và PDF Bridge là ứng dụng/dịch vụ riêng nếu bạn dùng các chức năng đó.

## Mã nguồn và gói chuyển máy

Repository chứa mã nguồn và các kiểm thử. Tệp ZIP ở **Releases** là bản cài chuyển máy được tạo từ phiên bản mã đã đánh dấu bằng tag. Gói dữ liệu riêng tư được mã hóa bằng mật khẩu transfer; lưu mật khẩu riêng để có thể khôi phục trên máy mới.

Mã tải bằng **Code → Download ZIP** chỉ là mã nguồn, không chứa `migration/private-state.saf` hoặc dependency/build output. Dùng gói **Assets** của Releases để cài chuyển máy đầy đủ.

## Cập nhật những lần sau

Sửa mã trong bản làm việc, chạy các kiểm thử liên quan, rồi cập nhật mã lên repository và tạo Release mới. Không commit key, tài khoản, log hay dữ liệu vận hành vào Git; `.gitignore` ở gốc đã loại các tệp đó. Tạo gói chuyển máy mới bằng `CREATE-TRANSFER-PACKAGE.cmd` ở một bản cài đã cấu hình.

Repository này công khai. Gói chuyển máy ở Releases có trạng thái riêng tư đã mã hóa; bất kỳ ai cũng có thể tải bản mã hóa. Không lưu mật khẩu transfer trong repository hoặc Release. Chủ sở hữu đã chọn công khai gói mã hóa; các bản sao đã tải xuống không thể thu hồi bằng việc xóa Release.

## Xác minh

Mỗi Release kèm checksum SHA-256 và mô tả những kiểm tra thực sự đã chạy. Kiểm thử trên máy nguồn không thay thế việc xác nhận cài đặt trên một máy Windows sạch.
