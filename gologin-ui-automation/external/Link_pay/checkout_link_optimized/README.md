# Link Pay — bản xếp hạng theo bằng chứng

Bản sửa dựa trên gói `chatgpt-checkout-link-list.zip` và kết quả hiện tại của bạn. Bốn trang gồm dự đoán, kiểm chứng, thống kê vị trí và dữ liệu kết quả.

## Mở ứng dụng

- Mở `dist/index.html` bằng Chrome hoặc Edge để dùng độc lập. File đã chứa snapshot 108 kết quả tại thời điểm đóng gói, gồm 39 thành công và 69 thất bại. Chọn **Đọc kết quả từ TXT** để thay bằng file mới nhất.
- Trong thư mục Link Pay đã được cập nhật tại máy này, nháy đúp `run_link_pay.bat`. Giao diện mới mở ở `http://127.0.0.1:8765/` và tự theo dõi dữ liệu mà Python nhận từ `link_result.txt`. Đóng cửa sổ BAT để dừng.
- Giao diện V6 cũ vẫn truy cập được tại `http://127.0.0.1:8765/classic`.

Khi dùng độc lập, trình duyệt không tự đọc một file TXT bị thay đổi bên ngoài. Chọn lại file để nạp kết quả mới. Khi chạy qua BAT, chế độ theo dõi file tự làm việc này. Nếu chọn TXT hoặc bộ mẫu ZIP thủ công trong chế độ BAT, bấm **Theo dõi file Link Pay** để quay lại đồng bộ.

## Điều chỉnh mô hình và hạng

Luật xếp hạng cũ học các ký tự “tốt/xấu” từ toàn bộ 104 link rồi chấm lại cùng dữ liệu. Khi ẩn từng link và học lại danh sách ký tự, nhóm S/A có 0/3 thành công, so với 37/37 khi chấm lại tập đã dùng tạo luật. Bốn kết quả mới ngoài ZIP vẫn đều thuộc S/A, nhưng chỉ hai thành công.

Bản mới dùng hai phương pháp hữu hạn, tỷ lệ chung có làm trơn và logistic L2 với `C=0.1`. Logistic dùng 16 biến mã hóa ký tự thứ 6 cùng 4 tiêu chí phụ. Kiểm tra chéo chỉ dùng phần huấn luyện để chọn phương pháp. Khi mức cải thiện Brier chưa vượt một sai số chuẩn của chênh lệch, ứng dụng dùng tỷ lệ chung. Đây là quy tắc hạn chế độ phức tạp được chọn cho bản này, chưa bảo đảm phương pháp tốt nhất.

Trang kiểm chứng tính đánh giá ngoài bằng nested cross-validation, với việc chọn phương pháp nằm trong từng fold huấn luyện. Kết quả này là chẩn đoán hồi cứu trên các link đã được chọn thử. Với 108 mẫu, Brier của quy trình khoảng 0,2292, còn tỷ lệ chung khoảng 0,2307. Lợi ích nhỏ và cần theo dõi trên dữ liệu phát sinh sau đó.

Hạng mới dùng các nhóm xác suất cố định 0–20%, 20–40%, 40–60%, 60–80% và 80–100%. Chỉ kết quả trong **nhật ký dự đoán đầu tiên** của cùng thuật toán và cùng họ mô hình mới được dùng cấp hạng. Phải có ít nhất 20 kết quả đã biết trong nhóm, với cận dưới Wilson 95% đạt 60% cho A hoặc 80% cho S. Đây là tiêu chuẩn kiểm chứng thận trọng do ứng dụng đặt, không phải ngưỡng pay đã được chứng minh. Khoảng Wilson phụ thuộc giả định các quan sát đủ độc lập.

Khi chưa đạt điều kiện, giao diện ghi **Chưa đủ bằng chứng**. Phần trăm vẫn là ước tính của mô hình. Bộ lọc **Vượt ngưỡng ước tính** cho phép xếp thứ tự thử theo điểm, còn bộ lọc **Hạng A/S có bằng chứng** chỉ hiện nhóm đạt tiêu chuẩn nêu trên.

## Kết quả và nhật ký

Mỗi dòng TXT là một link hoặc ID. `X` / `SUCCESS` là thành công, `FAIL` / `0` hoặc không nhãn là thất bại, `PENDING` / `?` là chưa hoàn tất. File có nhãn mâu thuẫn trên cùng ID bị từ chối. Link nhập để dự đoán không được học như một kết quả.

Dự đoán đầu tiên cho ID chưa có kết quả được ghi trong `localStorage` của trình duyệt đang dùng. Các nhật ký của V6 được giữ trong SQLite cũ, không chuyển thành dữ liệu kiểm chứng của thuật toán mới. Đổi trình duyệt, đổi địa chỉ mở file hoặc xóa dữ liệu trình duyệt có thể tạo kho nhật ký mới.

Khi nạp kết quả sau này, ứng dụng ghép nhãn mới nhất với dự đoán đã lưu. Xóa dòng khỏi tập học không xóa kết quả đã ghép trong nhật ký. Nhãn được cập nhật là kết quả cuối cùng của cùng ID. Dự đoán trên bảng giữ đúng mô hình và phiên bản lúc bấm tính, kể cả dữ liệu học vừa thay đổi. Giao diện sẽ nhắc tính lại khi có dữ liệu mới.

Khi chạy cùng Python, trước khi ghi nhật ký ứng dụng kiểm tra file nguồn hiện tại để tránh nhận một kết quả đã ghi nhưng watcher chưa kịp học. Mốc này xác nhận trạng thái file, không xác nhận thời điểm thanh toán ngoài ứng dụng hoặc người dùng đã thử mọi link đã xem.

## Chạy kiểm tra hoặc build mã nguồn

Node.js 24 dùng cho kiểm thử TypeScript trực tiếp. Các dependency được khóa trong `package-lock.json`.

```powershell
npm ci --ignore-scripts
npm run check
npm test
npm run build
```

Đầu ra là một file `dist/index.html`, không yêu cầu truy cập dịch vụ bên ngoài để tính dự đoán. Dữ liệu nhúng trong file là kết quả riêng do bạn cung cấp, nên cần lưu giữ tương ứng với phạm vi chia sẻ mong muốn.
