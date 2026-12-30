# Rà soát quy tắc Link Pay V6 — 25/11/2026

Đã khảo sát 1.927 quy tắc hình thức và 108 cấu hình trên dữ liệu được cung cấp. Ứng viên chọn bằng phần phát triển chưa vượt mô hình đang dùng ở phần kiểm tra giữ riêng. Quyết định: giữ chính sách chính `lr20-v2`, thêm bộ luật mới để chấm song song và kiểm chứng các link đến sau. Chưa có căn cứ khẳng định độ chính xác tương lai đã tăng.

## Dữ liệu được dùng

| Dữ liệu | Số lượng |
|---|---:|
| ID đang học | 47 |
| Thành công / thất bại trong tập học | 27 / 20 |
| ID lịch sử, kể cả đã loại | 49 |
| Phiên bản học lịch sử đã đối chiếu số mẫu và hash | 33 |
| Dự đoán được lưu trước khi học ID đó | 25 |
| Thành công / thất bại trong 25 ID này theo nhãn cuối | 11 / 14 |
| Phần phát triển, chọn ứng viên | 17 |
| Phần kiểm tra, 5 lô cuối (lô 16–20) | 8 |

47 mẫu đang học khác với 49 ID lịch sử vì hai ID đã bị loại. Những ID đó vẫn nằm trong đánh giá lịch sử. Dự đoán trên 25 ID được tạo trước khi đưa ID đó vào học; file không chứng minh chúng được tạo trước khi thanh toán thực tế. Nhật ký dự đoán từ yêu cầu giao diện hiện chỉ có một kết quả đã hoàn tất, nên chưa đủ để xác nhận xác suất thanh toán thực tế.

## Phạm vi tìm kiếm

Ngân hàng 1.927 đặc điểm gồm ký tự tại tất cả 32 vị trí; chữ/số và bit hex; quan hệ cặp liền nhau; số lần xuất hiện ký tự; số chữ số và độ đa dạng trong các đoạn; độ dài cụm số/chữ; ký tự lặp, số lần chuyển chữ/số, entropy; hai ký tự đầu/cuối; và các tiêu chí cũ. Đây là các đặc điểm để khảo sát, không phải 1.927 quy tắc đã được chứng minh có tác dụng.

108 cấu hình gồm tỷ lệ chung, V4 gốc, nhóm ký tự ở 32 vị trí với hai mức làm trơn, logistic với nhiều mức giới hạn trọng số, 512 biến ký tự, các thống kê tổng hợp, bộ luật L1/L2, cây nông, Naive Bayes, láng giềng theo ký tự, tổ hợp mô hình và ExtraTrees. Các dự đoán thử được lưu trong `reports/rule_audit_predictions.csv`; toàn bộ xếp hạng và kết quả từng cấu hình ở `reports/broad_rule_audit.json`.

`reports/rule_bank_audit.csv` liệt kê đủ 1.927 luật, định nghĩa, số thành công/thất bại trong nhóm khớp và không khớp, điều kiện đủ số mẫu và hệ số của các luật hiện được chọn. Đây là thống kê mô tả trên tập học, không phải xác suất dự đoán hay đánh giá độc lập.

Với bộ luật, mỗi phần học tự loại luật hằng, luật hiếm và luật trùng; yêu cầu ít nhất 3 mẫu khớp và 3 mẫu không khớp. Xếp luật bằng chênh lệch tỷ lệ thành công có làm trơn, giảm ưu tiên luật ít quan sát; chọn tối đa K luật và học trọng số logistic có giới hạn. Không dùng nhãn của ID đang được dự đoán để sàng lọc, chọn hoặc fit luật.

## Cách kiểm tra

Khôi phục chính xác tập học của từng phiên bản từ lịch sử tiếp nhận, sửa nhãn và loại/khôi phục ID. Mỗi tập khôi phục phải khớp số mẫu và hash đã lưu. Khi thử lại một lô, dùng cùng tập học trước lô đó cho mọi ứng viên, giữ nguyên cả những nhãn tạm thời đã tồn tại lúc ấy. Đánh giá theo nhãn cuối cùng. Không biến dự đoán tính lại thành bản ghi dự đoán thật của ứng dụng.

108 cấu hình được xếp theo Brier trên 17 ID đầu. Chọn người thắng và ứng viên đơn giản trong một sai số chuẩn chỉ từ phần này. Bộ luật L2 riêng được chọn là K=16, C=0,01. Sau khi cố định lựa chọn mới so sánh trên 8 ID cuối; không đổi ứng viên để chạy theo kết quả phần kiểm tra. Đây là kiểm tra theo quá trình học: mô hình của lô sau có thể học các kết quả đã đến ở lô trước, đúng hành vi ứng dụng; không học kết quả của chính lô đang được chấm.

Kiểm tra bổ sung dùng 4 phần phân tầng, lặp 12 cách chia trên 47 mẫu đang hoạt động. Mỗi lần chia đều sàng lọc đặc điểm và học lại bên trong phần học. 12 lần lặp dùng lại cùng dữ liệu, không phải 564 thử nghiệm độc lập.

## Kết quả

Brier là trung bình `(xác suất − kết quả 0/1)²`, càng thấp càng tốt; đây không phải tỷ lệ phần trăm đoán đúng.

| Mô hình | Phát triển: 17 | Giữ riêng: 8 | Toàn bộ hồi cứu: 25 |
|---|---:|---:|---:|
| Tỷ lệ chung | 0,24818 | 0,25872 | 0,25155 |
| Trọng số chính hiện tại | 0,24115 | **0,24225** | 0,24150 |
| Nhóm ký tự thứ 26, thắng phần phát triển | **0,20283** | 0,25252 | **0,21873** |
| Bộ luật L2 được chọn, K=16, C=0,01 | 0,24840 | 0,25632 | 0,25094 |

Tổng 25 mẫu khiến ký tự thứ 26 trông tốt, nhưng phần dùng để lựa chọn đã đóng góp vào con số này. Trên 8 mẫu không dùng xếp hạng, nó kém mô hình chính. Không lấy kết quả gộp làm bằng chứng đổi mô hình.

| Mô hình | Brier kiểm tra chéo trung bình trên 47 mẫu |
|---|---:|
| Tỷ lệ chung | 0,24465 |
| Trọng số chính hiện tại | 0,22611 |
| V4 gốc, ký tự thứ 6 | 0,22384 |
| Nhóm ký tự thứ 26 | 0,25707 |
| Bộ luật L2 được chọn | 0,24508 |

V4 nhỉnh hơn mô hình chính trong kiểm tra chéo này, nhưng các dự đoán lịch sử đã đóng băng trên cùng 25 ID cho Brier V4 = 0,27381, mô hình trọng số = 0,24150. Hai cách kiểm tra không cùng điều kiện; không chọn một con số thuận lợi để tuyên bố thắng.

Chênh lệch Brier bộ luật so với mô hình chính ở phần giữ riêng là +0,01408 (dương là kém hơn). Khoảng bootstrap mô tả theo lô là −0,02944 đến +0,03943; chỉ có 5 lô, tập học chồng lấn và dữ liệu chọn lọc, nên đây không phải chứng cứ chặt về lợi thế tương lai. Chỉ có 8 mẫu giữ riêng và tất cả dữ liệu đã tồn tại trước lần rà soát: kiểm tra này vẫn là hồi cứu, không phải xác nhận trên dữ liệu bên ngoài mới thu thập.

## Thay đổi trong ứng dụng

- Giữ chính sách chính và ngưỡng lọc hiện tại; không có ngưỡng nào được bảo đảm thành công.
- Thêm bộ luật K=16, C=0,01 chấm song song, xác suất theo sigmoid và giải thích từng đóng góp. Hệ số cộng vào log-odds, không phải cộng trực tiếp phần trăm.
- Chọn lại luật và học trọng số sau khi nhận kết quả mới; không tự động thay mô hình chính bằng người thắng của một vài lô.
- Lưu dự đoán của bộ luật trước khi học kết quả lô mới. Nhật ký giao diện mới cũng giữ xác suất đầu tiên. Không bổ sung giả dự đoán bộ luật cho 25 mẫu cũ hoặc sửa bản ghi cũ.
- Tạo một phiên bản bổ sung khi mở trạng thái cũ, không tạo lô kiểm chứng nếu không có ID mới. Schema SQLite vẫn là 4.

Xác suất được hiển thị là ước tính của mô hình, chưa được xác nhận hiệu chuẩn trên nhiều dự đoán được phát hành trước kết quả. Việc ép khớp 47/47 chỉ chứng minh khả năng nhớ dữ liệu. Với dữ liệu nhỏ và một phần đã chọn theo dấu hiệu cũ, thử thêm quy tắc dễ tăng cơ hội tìm trùng hợp; tăng số phép thử không tự làm dự đoán tốt hơn.

## Bảo toàn và kiểm tra kỹ thuật

File kết quả và SQLite được cung cấp không bị sửa. SHA-256 file nguồn: `d9e3bee53418bbaaafbe70682b87eb1c58d9afa3fd3def0034ed0944096bee18`. SHA-256 SQLite được cung cấp: `6f948dc912c4535138221b11bed267f89b78d4d56a719aea85ac474e21bf8b77`.

Đối chiếu 33 phiên bản × 49 ID = 1.617 trường hợp, các trường xác suất cũ không thay đổi. Phép khôi phục/fit lại logistic trong báo cáo so với dự đoán đã lưu lệch tối đa khoảng 6,9×10⁻¹⁴; V4 và tỷ lệ chung cũng được đối chiếu với dự đoán gốc.

15 kiểm tra `unittest` đã qua, gồm hồi quy dữ liệu, nâng phiên bản, nhật ký bất biến, sửa/xóa nhãn, đối chiếu công thức và luồng HTTP cục bộ với watcher. `node --check web/app.js` đã qua. Bộ kiểm tra Node gốc có 40 kiểm tra qua; chúng dùng dữ liệu mô phỏng và không thực hiện thanh toán. Không chạy được bộ pytest gốc vì môi trường thiếu pytest, kho gói không truy cập được; chưa kiểm tra hiển thị bằng Chromium vì thiếu bộ thực thi trình duyệt. Không coi kiểm tra cú pháp/HTTP là xác nhận hiển thị thực tế.

Môi trường rà soát: Python 3.12.14, scikit-learn 1.8.0, NumPy 2.3.5, SciPy 1.17.0. File yêu cầu gốc giữ nguyên. Chi tiết phiên bản thực tế còn lưu trong JSON báo cáo.

Để chạy lại bằng chứng đi kèm, không đọc hay sửa file kết quả/trạng thái đang dùng:

```powershell
python reports/broad_rule_audit.py --frozen
python -m unittest discover -s tests -p "*unittest.py" -v
node --check web/app.js
```

`reports/rule_audit_evidence.json` là ảnh chụp dữ liệu phục vụ tái lập phép kiểm tra, không phải dữ liệu đầu vào của ứng dụng. Các báo cáo cũ được giữ để tham khảo lịch sử; báo cáo này áp dụng cho dữ liệu mới nhất trong ZIP đã gửi.
