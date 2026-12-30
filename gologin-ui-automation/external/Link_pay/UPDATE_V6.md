# Cập nhật Link Pay V6

1. Đóng cửa sổ BAT đang chạy.
2. Giải nén gói cập nhật.
3. Chép **nội dung bên trong thư mục `Link_pay`** vào đúng thư mục Link Pay cũ, đồng ý thay các file chương trình.
4. Giữ nguyên **`link_result.txt`** và **toàn bộ `.link_pay`**, gồm `state.sqlite3`. Hai mục này không có trong gói cập nhật.
5. Mở lại **`run_link_pay.bat`**, làm mới tab trình duyệt nếu còn giao diện cũ.

Giao diện sẽ ghi V6. Tiếp tục thêm kết quả vào file như cũ: `X` là thành công, không dấu là thất bại; nếu chưa có kết quả thì dùng `PENDING` hoặc `?`.

Mở **Bộ luật mới đang chạy song song · V6** để xem luật và trọng số tự học. Khi nhập link để dự đoán, xác suất bộ luật hiện trong cột so sánh. Bộ luật thử nghiệm chưa được dùng cho bộ lọc chính vì chưa vượt mô hình hiện tại trong kiểm tra giữ riêng.

Lần chạy đầu bổ sung một phiên bản mô hình để chứa bộ luật, giữ nguyên dự đoán và lịch sử trước đó. Không tạo kết quả kiểm chứng giả. Xem `RULE_SEARCH_AUDIT.md` để biết phép thử 1.927 quy tắc và 108 cấu hình, cùng số liệu thực tế.
