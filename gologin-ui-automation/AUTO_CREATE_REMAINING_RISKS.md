# Rủi ro còn lại sau kiểm toán Auto Create

**OFFLINE_AUDIT_PASSED_WITH_LIMITATIONS** · 20/12/2026 · Chỉ áp dụng cho mã và lịch sự kiện đã kiểm tra. Không phê duyệt triển khai.

| ID và phân loại | Ảnh hưởng nếu xảy ra | Bằng chứng còn thiếu và điều kiện đóng |
| --- | --- | --- |
| R01 · ENVIRONMENT_LIMITATION · Cao | Sai ràng buộc owner hoặc phạm vi lệnh ở native trial có thể không bị phát hiện | Cần ba module gốc T1–T3 theo inventory, đúng phiên bản và bố cục. Chạy lại cả ba tệp, kiểm tra assertion dương và âm thực sự chạy. Hiện có 3 lỗi nạp. |
| R02 · INSUFFICIENT_EVIDENCE · Cao | Windows có thể trả inventory thiếu hoặc PID thay đổi sau lần đọc cuối. Lệnh ngoài ứng dụng có thể tác động khác mô hình. | Chưa đo CIM, quyền truy cập, quoting thực, CDP, native peer, thời điểm đóng và cache thật. Cần môi trường riêng được phép, đối chiếu PID + thời điểm tạo + thư mục tại receiver. Không dùng kết quả offline để cho phép Stop ngoài mô hình. |
| R03 · DESIGN_RISK · Cao | Mất ACK có thể giữ slot lâu. Crash ngay sau dispatch không phân biệt được chưa gửi và đã thực hiện. | Giữ may_have_run, receipt và owner. Không phát lại theo timeout. Cần chứng cứ độc lập về process đã vắng và đối chiếu receipt. Test JSON không mô phỏng mất điện, fsync, file lock hoặc hai tiến trình cùng ghi. |
| R04 · DESIGN_RISK · Trung bình | Cancel theo tab sau service worker restart phải đọc storage khi ownedTabs trống. Cancel toàn cục lúc không có run có thể giữ cờ chặn handoff. | graded-checkout-background.js 514–535. Chưa có đặc tả xác nhận khi nào được bỏ cờ nếu chưa có reservation. Kiểm tra restart, Cancel và Start đồng thời, gồm trường hợp không có run. Không xóa cờ vô điều kiện vì có thể cho lệnh cũ chạy lại. |
| R05 · TEST_GAP · Trung bình | Lịch VM khác Electron, timer nền và coordinator thực. Lỗi đồng bộ có thể xuất hiện ở trình tự chưa thử. | Cần trace IPC hai chiều trong môi trường cô lập, kiểm tra thay supervisor, shutdown và trạng thái sau khi queue rỗng. Đối chiếu tệp ngoài nhóm ở inventory, không chạy nguyên glob có thao tác thật. |
| R06 · INSUFFICIENT_EVIDENCE · Trung bình | Identifier dạng chuẩn và digest ổn định vẫn cho phép liên kết sự kiện. Dump hệ điều hành hoặc đường xuất ngoài ứng dụng có thể giữ dữ liệu. | Mẫu canary chỉ bao phủ đầu ra đã thử. Chưa chứng nhận dump, giữ log dài hạn, bộ thu bên thứ ba hoặc payload tùy ý giả dạng ID hợp lệ. Cần kiểm tra artifact trong sandbox với dữ liệu tổng hợp. |
| R07 · DESIGN_RISK · Trung bình | Cú pháp tách rời user-data-dir hợp lệ ở một số launcher có thể khiến app giữ slot để đối soát. | Chỉ nhận bằng chứng switch gắn giá trị khi xác minh. Cần fixture đã xác nhận hợp đồng launcher trước khi mở rộng parser. |
| R08 · TEST_GAP · Thấp | Số ca lịch sử Uzebekistan lệch một ngay trước sửa. | Cần snapshot đúng bản đóng gói và lệnh kỳ trước để quy nguyên nhân. Hiện so sánh 316 → 318, không quy cả ba ca tăng từ 315 cho lần sửa này. |

Ưu tiên khép R01 trước khi kết luận về tích hợp native. R02 và R03 giới hạn mọi suy diễn về an toàn khi vận hành. Không có bước nào trong báo cáo này tự cấp phép chạy thật.
