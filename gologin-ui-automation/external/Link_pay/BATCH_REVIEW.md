# Đối chiếu batch sau khi chuyển sang mô hình trọng số

Ngày kiểm tra: 25/11/2026. File nguồn có **46 link đang học, 27 thành công / 19 thất bại**; tổng lịch sử có 48 ID, gồm hai ID đã loại khỏi tập học. Snapshot nguồn SHA-256: `edeac836e88253979a77a131de74d69a6e3af82ccdb9bed4fcba99d7872388c8`.

## Kết quả thực tế đã ghi nhận

Sau khi phát hành chính sách `lr20-v2`, có **14 ID mới được chấm lúc tiếp nhận**, với nhãn mới nhất là **6 thành công / 8 thất bại (42,9%)**. Dự đoán trung bình là 53,9%.

| Nhóm theo xác suất được lưu lúc tiếp nhận | Thành công | Tỷ lệ thực tế | Ước tính trung bình |
|---|---:|---:|---:|
| Trên 50% | 5/9 | 55,6% | 58,5% |
| Trên 60% | 3/5 | 60,0% | 62,8% |
| Trên 65% | 0 mẫu | Chưa có kết quả | Chưa có dữ liệu |

Vì vậy ngưỡng 50% chưa phải căn cứ để kỳ vọng tỷ lệ thành công 80–90%. Các nhóm rất ít mẫu: khoảng Wilson mô tả 95% cho nhóm trên 50% là khoảng 26,7–81,1%, cho nhóm trên 60% là khoảng 23,1–88,2%. Những khoảng này còn giả định các quan sát có thể được xem như độc lập; dữ liệu hiện là các link được người dùng chọn thử.

Không dùng bảng này để nói người dùng đã chọn link dưới 50%. Các xác suất được lưu **lúc hệ thống nhận kết quả từ file**, có thể khác số đã hiển thị trước khi thanh toán. Nhật ký cũ chưa lưu các lần yêu cầu dự đoán trên giao diện.

## So sánh mô hình trên cùng tập mẫu

| Phương pháp | Brier trên 14 ID sau nâng policy ↓ | Brier trên đủ 24 ID kiểm tra lịch sử ↓ |
|---|---:|---:|
| Logistic | 0,23503 | 0,23582 |
| Tỷ lệ chung | 0,24592 | 0,24785 |
| V4 | 0,17352 | 0,25855 |

V4 có kết quả tốt hơn trên batch mới này, nhưng kém hơn khi tính toàn bộ lịch sử. Khoảng bootstrap mô tả của chênh lệch logistic–V4 trên 14 ID còn chứa 0. Chưa đủ căn cứ để đổi qua lại thuật toán theo mô hình thắng từng batch hoặc tự nâng ngưỡng chọn.

## Nhãn được bổ sung muộn

Cả 14 kết quả mới đều được tiếp nhận ban đầu dưới dạng không X, tức FAIL theo định dạng hiện tại. Sáu ID sau đó được bổ sung X cho cùng một lần thử. Những phiên bản mô hình trung gian đã học các nhãn có sẵn ở thời điểm đó.

Điều này làm thay đổi xác suất trong quá trình vận hành, nhưng không chứng minh nó là nguyên nhân duy nhất của tỷ lệ thành công thấp. Khi mô phỏng hồi cứu việc cung cấp nhãn cuối cùng ngay, sai số không tốt hơn trong batch này. Không thay các xác suất lịch sử bằng kết quả mô phỏng.

Nếu chưa có kết quả, dùng `PENDING` hoặc `?` **trước lần lưu đầu**, hoặc chỉ append sau khi thử xong. Không X vẫn là FAIL để giữ tương thích; hệ thống không tự suy đoán một dòng không nhãn là đang chờ.

## Thay đổi lần này

- Giữ nguyên thuật toán, đặc điểm và mức regularization; không tuyên bố đã tăng độ chính xác từ batch này.
- Bổ sung nhật ký **dự đoán đầu tiên được tạo khi gửi yêu cầu trên giao diện**, gồm phiên bản, mô hình đang xem, ngưỡng và các xác suất.
- Chỉ nhận vào cohort mới khi ID chưa từng có outcome lịch sử và snapshot nguồn hợp lệ chưa có kết quả hoàn tất cho ID đó. Nếu file có kết quả nhưng watcher chưa học, dự đoán vẫn bị loại khỏi cohort trước kết quả.
- Ghi cả các dự đoán dưới ngưỡng, không chỉ phần được lọc. Hỏi lại cùng ID không thay bản ghi đầu tiên. Xem dự đoán không huấn luyện hay tự tạo kết quả.
- Chấm khi outcome được tiếp nhận, giữ nhãn lúc tiếp nhận và nhãn mới nhất riêng biệt. Cohort giao diện mới bắt đầu từ 0; không backfill bằng dự đoán lúc ingestion trước đây.
- Nhật ký chỉ chứng minh mốc trước khi kết quả hoàn tất xuất hiện trong file. Không xác nhận lúc thanh toán thực tế, người dùng đã thử link hay cách xem nào được chọn sau response.

Số liệu đầy đủ và mã tái lập: [new_batch_diagnosis.json](scratch/new_batch_diagnosis.json), [new_batch_diagnosis.py](scratch/new_batch_diagnosis.py). Không file nguồn hoặc lịch sử dự đoán cũ nào bị sửa trong quá trình phân tích.

## Kiểm tra bản cập nhật

Đã qua **132 kiểm tra tự động** và kiểm tra giao diện Edge với backend thật trên desktop/mobile, gồm ghi dự đoán đầu tiên, hỏi lại không thay bản ghi, file có kết quả trước khi watcher xử lý, PENDING rồi hoàn tất nhãn, lỗi ghi nhật ký và sửa/xóa/khôi phục outcome.

Trạng thái đã nâng lên schema 4, có backup SQLite nhất quán trước nâng cấp. Mô hình vẫn **v32, 46 mẫu active / 27 thành công / 19 thất bại**; các bản ghi mô hình, dự đoán, lô, nhãn và membership cũ giữ nguyên. Nhật ký giao diện mới có **0 mẫu**, không chuyển dữ liệu cũ sang. Ứng dụng đang tắt được giữ nguyên trạng thái tắt; lần mở BAT tiếp theo bắt đầu ghi nhật ký mới.
