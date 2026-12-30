# Hướng dẫn làm việc trong dự án

## Sổ lỗi và yêu cầu người dùng

Trước khi sửa Auto Create, Stop, xử lý profile đóng, scheduler, Native, registry, IPC hoặc lưu kết quả, đọc BUG_REGRESSION_LEDGER.md tại gốc dự án và đối chiếu yêu cầu mới nhất của người dùng.

- Xác định những BUG và UR chịu tác động, kiểm tra regression trực tiếp cùng các luồng dùng chung tài nguyên.
- UR-001 yêu cầu Stop giải phóng toàn bộ tài nguyên runtime thuộc Auto Create để nhận batch mới, kể cả khi profile còn mở. UR-002 yêu cầu dọn riêng từng profile ngay sau khi đóng. Tài liệu hiện ghi những phần chưa đạt, không được coi test policy cũ là bằng chứng đã đáp ứng yêu cầu mới.
- Bảo vệ tài nguyên của profile/batch khác và dữ liệu kết quả đã lưu. Kiểm tra callback muộn, restart, lỗi storage và Native pending tại ranh giới bị sửa.
- Sau khi sửa, cập nhật mục BUG/UR liên quan bằng kết quả thực tế. Ghi rõ lệnh, phạm vi chạy, test thất bại hoặc chưa chạy, trạng thái build và kiểm chứng live.
- Với thay đổi chỉ ở tài liệu, kiểm tra nội dung và liên kết. Không tự chạy batch thật, build hoặc restart ứng dụng chỉ vì sửa tài liệu.

Các hướng dẫn này không cấp quyền thao tác tài khoản hoặc gửi dữ liệu ra ngoài. Phạm vi thực hiện theo yêu cầu người dùng hiện tại.
