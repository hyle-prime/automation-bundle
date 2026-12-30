# Automation Bundle

**Cài mới, bỏ qua chuyển dữ liệu cũ** — làm theo [hướng dẫn từng bước](CAI-MOI-TUNG-BUOC.md).

Bộ công cụ Windows gồm Operator, Login Helper, Uzbekistan, Nối/Companion, Card Results và các thành phần liên quan.

## Tải và cài trên máy mới

Đọc **[CAI-MOI-TUNG-BUOC.md](CAI-MOI-TUNG-BUOC.md)** trước khi cài. Phương án chuyển thêm dữ liệu cũ được giữ trong [NEW-MACHINE-SETUP.md](NEW-MACHINE-SETUP.md).

1. Dùng DOWNLOAD-ON-NEW-MACHINE.cmd để tải checkout đầy đủ và Git LFS vào thư mục mới.
2. Chạy CHECK-NEW-MACHINE.cmd để kiểm tra file và prerequisites.
3. Chạy INSTALL-TOOLS.cmd để chuẩn bị dependencies và build. INSTALL-ON-NEW-MACHINE.cmd cũng trỏ đến luồng này.
4. Cấu hình máy đích, đăng ký native host, provision Nối và kiểm thử nhỏ theo hướng dẫn cài mới.

Bộ cài hiện không tự nhập Release state ngày 08/12 và không tự khởi chạy batch. Build thành công vẫn cần cấu hình và kiểm chứng trên máy mới.

## Mã nguồn và dữ liệu chuyển máy

Repo đã được xác minh là private trong lượt kiểm tra này. Nó có các snapshot vận hành từ những đợt đồng bộ trước. Hạn chế quyền truy cập và không đổi repo sang public khi chưa kiểm kê dữ liệu.

GitHub source ZIP có thể chứa Git LFS pointer. Dùng Git LFS để tải payload thật. Snapshot hoặc Release lịch sử không thay thế cho lần chụp offline mới của máy nguồn.

Công cụ scripts/portable/transfer.py hỗ trợ kiểm tra writer, chụp nhóm root, kiểm tra checksum và stage vào thư mục mới. Nó không giải mã DPAPI, không import Registry và không kích hoạt state cũ.

## Cập nhật những lần sau

Giữ thay đổi local, chạy test và kiểm tra diff trước khi đồng bộ. Không dùng force-push hoặc reset để làm mất thay đổi. Không thêm snapshot plaintext mới vào Git theo mặc định. Chỉ chuyển dữ liệu riêng tư qua phương thức được chủ sở hữu chấp thuận.

Xem PORTABLE-MIGRATION-PROGRESS.md để biết bằng chứng và phần chưa hoàn tất.
