# Rà soát tiêu chí học và dự đoán Link Pay

Rà soát ngày 25/11/2026. Dữ liệu tại thời điểm phân tích: **33 link đang học, 21 thành công / 12 thất bại**; 34 link trong lịch sử, gồm 1 link đã loại khỏi tập học. Có 10 ID mới có dự đoán được lưu ở lần tiếp nhận trước khi học, với nhãn mới nhất là 5 thành công / 5 thất bại.

SHA-256 file nguồn: `23a3fd4a8a3204a985743a18d3718df4fd6b0531fcf48222221c42aa17c5d94b`. Báo cáo số liệu đầy đủ: [full_feature_audit.json](scratch/full_feature_audit.json); mã chạy lại: [full_feature_audit.py](scratch/full_feature_audit.py). Các số dưới đây là ảnh chụp của lần audit, không tự thay đổi theo dữ liệu sau này.

## Quyết định triển khai

1. Chuyển mặc định từ thống kê riêng ký tự thứ 6 sang **logistic 20 biến với L2, C = 0,1**, vốn đã được khai báo và chấm song song trước các mẫu mới.
2. Giữ cả 4 tiêu chí phụ và 16 biến mã hóa ký tự thứ 6. Trọng số được học từ dữ liệu, không cộng điểm thủ công hoặc buộc các tiêu chí cùng đúng.
3. Không đưa tất cả vị trí ID vào mô hình; không chuyển từ vị trí thứ 6 sang vị trí thắng hồi cứu; không tăng C theo điểm tốt nhất của chính tập nhỏ này.
4. Giữ V4, tỷ lệ chung và logistic tham chiếu để đối chiếu. Chính sách mặc định mới có key riêng `primary_lr20_v2` và bắt đầu đếm mẫu kiểm tra từ đợt dữ liệu tiếp theo; không sao chép 10 điểm cũ sang dòng này.
5. Giữ cơ chế sửa nhãn, loại/khôi phục link, snapshot ổn định, chống trùng và transaction. Thêm version policy/đặc điểm vào snapshot và refit khi đổi policy ngay cả khi file không đổi.

## Bằng chứng từ các dự đoán đã lưu

Bảng chấm đúng các xác suất đã lưu, đối chiếu với nhãn mới nhất của **đủ 10 ID lịch sử**, gồm link thất bại đã bị loại khỏi tập học. Không tái huấn luyện rồi thay xác suất quá khứ.

| Phương pháp | Số mẫu | Ước tính trung bình | Thực tế thành công | Brier ↓ | Log loss ↓ | Nhóm trên 60% |
|---|---:|---:|---:|---:|---:|---:|
| Tỷ lệ chung | 10 | 59.83% | 50.0% | 0.25056 | 0.69419 | 3/5 |
| V4 theo ký tự 6 | 10 | 69.57% | 50.0% | 0.37758 | 1.00825 | 4/9 |
| Logistic 20 biến, C=0,1 | 10 | 57.33% | 50.0% | 0.23693 | 0.66588 | 2/2 |

Logistic có sai số thấp hơn V4 trên các trường hợp này. Khoảng bootstrap mô tả 95% của chênh lệch Brier (logistic − V4) là **[−0,26129; −0,02219]**. Với logistic − tỷ lệ chung, khoảng là **[−0,04335; +0,01420]**, vẫn chứa 0. Bootstrap giả định các trường hợp có thể lấy mẫu lại như quan sát độc lập, điều chưa được chứng minh cho các link do cùng một quy trình chọn thử. Không diễn giải khoảng này thành bảo đảm mô hình tốt hơn trên mọi link.

## Từng đặc điểm và trọng số

Bốn biến phụ đều là 0 hoặc 1. Các hệ số là đóng góp vào **log-odds**, không phải điểm phần trăm thành công. Các hệ số trong bảng được fit trên 33 mẫu hiện tại; các lần học sau sẽ thay đổi chúng.

| Tiêu chí phụ | Hệ số hiện tại | Brier khi bỏ tiêu chí | Đánh giá |
|---|---:|---:|---|
| Ký tự đầu là số | +0.216684 | 0.21645 | Giữ, với L2 |
| 8 ký tự đầu có 6–7 số | +0.258100 | 0.21855 | Giữ, với L2 |
| Ký tự cuối thuộc 9, c, e, f | +0.131564 | 0.21266 | Giữ, với L2 |
| Cụm số dài nhất có 5–7 ký tự | +0.143095 | 0.21247 | Giữ, với L2 |

Brier kiểm tra chéo của cả 4 tiêu chí + ký tự 6 là **0.21184**, so với **0.22943** khi chỉ giữ ký tự 6. Việc thêm từng tiêu chí phụ cải thiện mô tả trên các fold này; việc bỏ từng tiêu chí khỏi mô hình đầy đủ làm điểm hơi kém hơn. Đây là kiểm tra hồi cứu trên cùng 33 trường hợp, không phải chứng minh quan hệ nhân quả hoặc ưu thế tương lai.

| Ký tự thứ 6 | Số mẫu nhóm | Thành công | Hệ số logistic |
|---|---:|---:|---:|
| `0` | 5 | 5 | +0.157188 |
| `1` | 2 | 0 | -0.126452 |
| `2` | 5 | 4 | +0.071049 |
| `3` | 2 | 2 | +0.064488 |
| `4` | 3 | 3 | +0.110918 |
| `5` | 1 | 0 | -0.068887 |
| `6` | 1 | 0 | -0.051568 |
| `7` | 5 | 3 | -0.028689 |
| `8` | 2 | 1 | -0.022180 |
| `9` | 1 | 0 | -0.051568 |
| `a` | 1 | 0 | -0.059931 |
| `b` | 0 | 0 | +0.000000 |
| `c` | 2 | 1 | -0.013817 |
| `d` | 0 | 0 | +0.000000 |
| `e` | 1 | 0 | -0.051568 |
| `f` | 2 | 2 | +0.071018 |

Hệ số nền (intercept): **+0.114293**. Nhóm `b`, `d` chưa có mẫu riêng; không coi hệ số 0 hoặc tỷ lệ nền là bằng chứng đã đo trên nhóm đó. Một nhóm chỉ 1–5 mẫu không được coi là xác suất đã được hiệu chỉnh.

## Rà soát 32 vị trí và nguy cơ tìm quy tắc trong nhiễu

Vị trí 13 luôn là `4`, không thể phân biệt kết quả trong tập hiện tại. Vị trí 17 chỉ có `8/9/a/b`; hình dạng này phù hợp cấu trúc UUID v4. Đây là nhận xét về định dạng, chưa chứng minh nhà cung cấp sinh ID ngẫu nhiên hoặc bất kỳ ký tự nào có quan hệ nhân quả với thanh toán.

| Vị trí | Brier leave-one-out của mô hình nhóm theo vị trí ↓ |
|---|---:|
| 1 | 0.26580 |
| 2 | 0.31472 |
| 3 | 0.28750 |
| 4 | 0.29830 |
| 5 | 0.22621 |
| 6 | 0.23158 |
| 7 | 0.23723 |
| 8 | 0.26419 |
| 9 | 0.26972 |
| 10 | 0.27907 |
| 11 | 0.28803 |
| 12 | 0.31842 |
| 13 | Không dùng: hằng số |
| 14 | 0.32584 |
| 15 | 0.30113 |
| 16 | 0.28514 |
| 17 | 0.23639 |
| 18 | 0.27541 |
| 19 | 0.24404 |
| 20 | 0.22303 |
| 21 | 0.25571 |
| 22 | 0.26684 |
| 23 | 0.28796 |
| 24 | 0.29425 |
| 25 | 0.24094 |
| 26 | 0.20639 |
| 27 | 0.26851 |
| 28 | 0.31955 |
| 29 | 0.23165 |
| 30 | 0.25515 |
| 31 | 0.25647 |
| 32 | 0.27503 |

Vị trí 26 có điểm đẹp nhất trong lần quét này, nhưng khi lặp lại **toàn bộ việc quét** trên 500 hoán vị nhãn, p sau điều chỉnh theo cả quá trình tìm vị trí là khoảng **0,719**. Không đủ bằng chứng để đuổi theo vị trí này. Mô hình mã hóa mọi vị trí biến thiên cũng có Brier khoảng 0,233, gần mốc tỷ lệ chung 0,233.

## Chọn độ phức tạp và regularization

Đã so sánh 17 cấu hình hữu hạn: tỷ lệ chung, V4, pooling theo nhóm, logistic theo ký tự 6, logistic 20 biến, 4 biến nhị phân, 5 đặc điểm liên tục, và mọi vị trí ID với regularization mạnh. Chọn cấu hình/đặc điểm biến thiên chỉ được thực hiện trong phần huấn luyện của mỗi fold.

| Phương pháp kiểm tra trên 33 mẫu active | Brier trung bình ↓ |
|---|---:|
| Logistic 20 biến C=0,1 cố định | 0.21184 |
| Logistic 20 biến C=0,3 cố định (kết quả thấy sau khi thử) | 0.19603 |
| Tỷ lệ chung | 0.23336 |
| Nested CV chọn cấu hình có loss thấp nhất | 0.23963 |
| Nested CV chọn đơn giản theo one-standard-error | 0.23166 |
| Nested CV trộn xác suất với nhiệt độ cố định | 0.21740 |

C=0,3 trông tốt nếu chỉ nhìn cấu hình đó sau khi thử, nhưng cả quy trình tự chọn cấu hình trong nested CV kém ổn định hơn C=0,1 đã được đặt từ trước. Vì vậy chưa tăng C hoặc đưa bộ tự tìm quy tắc vào production. Các lần lặp tạo 99 dự đoán cho **33 trường hợp phân biệt**, không phải 99 trường hợp độc lập.

## Các tiêu chí vận hành và đánh giá

| Tiêu chí | Kết luận / cách xử lý |
|---|---|
| Nhãn X / không X / PENDING | Không X vẫn là FAIL; chỉ PENDING hoặc ? biểu thị kết quả chưa hoàn tất. Pending không được ép thành thất bại. Người dùng xác nhận X được bổ sung cho cùng lần thử; chỉ lưu một kết quả cuối cùng/ID và audit nhãn thay đổi. |
| Dòng chưa hoàn tất, file rỗng tạm thời | Giữ chờ hoặc giữ mô hình cũ, tránh học nhầm/xóa hết. Không suy ra thời điểm thanh toán từ lúc lưu file. |
| ID lặp, xung đột, sửa nhãn | Không đếm trùng; xung đột cùng snapshot bị báo lỗi; sửa nhãn được huấn luyện lại có lịch sử. |
| Xóa/khôi phục link | Chỉ tập active tham gia học; báo cáo vẫn giữ mọi dự đoán lịch sử. Khôi phục không tạo mẫu kiểm tra mới. |
| Học trước / kiểm tra sau | Không dùng. Luôn chấm batch bằng snapshot có trước, rồi mới học. |
| Ngưỡng 60% | Chỉ là ngưỡng chọn/lọc, không phải đặc điểm hay tiêu chí huấn luyện. Không tối ưu nó trên chính 10 kết quả đã xem. |
| Chỉ đếm phân loại đúng | Chưa đủ. Dùng Brier/log loss cùng xác suất trung bình, tỷ lệ thực tế, số mẫu và coverage. |
| Calibration | Chưa đủ mẫu để fit calibrator đáng tin. Không gắn khoảng Beta của V4 cho logistic; không tuyên bố 80% đã kiểm chứng. |
| Thay policy mà dữ liệu không đổi | Thêm model-only version có lý do nâng policy; số mẫu/batch kiểm tra không tăng. Snapshot cũ vẫn suy luận theo feature/policy cũ. |
| Mẫu có sẵn trong huấn luyện | Có nhãn đã biết trên UI; không tính thành kiểm chứng mới. |
| Link người dùng đã xem dự đoán | Hiện chưa có nhật ký query bền vững; báo cáo chỉ phản ánh dự đoán tự chấm lúc nhận kết quả, không chứng minh đúng số đã hiển thị trước khi pay. |
| Tham số URL và domain | `source` và `promo_campaign` chỉ có một giá trị mỗi trường trong tập hiện tại; domain/đường dẫn cũng theo cùng một dạng. Không thêm biến không có khả năng phân biệt trên tập này. |
| Thông tin ngoài ID | File không ghi tuổi link, thời gian thanh toán thực tế hoặc ngữ cảnh tài khoản/lần thử. Không bịa các trường này hoặc gán trọng số cho chúng khi chưa có dữ liệu. |
| Cân bằng lớp | Giữ huấn luyện không thêm trọng số cân bằng lớp khi chưa có căn cứ; mục tiêu là sai số xác suất trên các trường hợp đã quan sát, không ép tỷ lệ hai lớp thành 50/50. |
| Giảm trọng số dữ liệu cũ theo thời gian | Chưa áp dụng: 10 link mới vừa ít, vừa được chọn theo điểm cao và có nhãn bổ sung muộn. Chưa thể tách thay đổi thực của quy trình khỏi chọn mẫu và độ trễ nhãn. |

## Giới hạn và bước đo tiếp theo

Có thay đổi phù hợp hơn với bằng chứng hiện có: dùng trọng số L2 thay vì đặt toàn bộ xác suất chính vào một ký tự. Tuy nhiên, chưa thể xác nhận đây là mô hình tối ưu hoặc xác suất đã hiệu chỉnh. Nhiều link cùng được chọn theo điểm cao và 5/10 nhãn đã được cập nhật sau lần đầu tiếp nhận. Một số mô hình lịch sử đã học những nhãn có sẵn ở thời điểm đó; không thể sửa quá khứ bằng cách thay các xác suất đã lưu.

Những kết quả tiếp theo sẽ được chấm cho chính sách `lr20-v2` bằng snapshot có trước khi học. Cần so sánh trên cùng tập mẫu có dự đoán, giữ số mẫu mỗi policy, không loại thất bại khỏi báo cáo và không thay đổi thuật toán chỉ vì một lô có tỷ lệ đẹp.

## Kiểm tra và áp dụng

Đã qua **103 kiểm tra tự động** và kiểm tra giao diện Edge với backend thật ở kích thước desktop/mobile. Các kiểm tra gồm policy upgrade không tạo mẫu kiểm chứng giả, tính lại cùng batch bằng snapshot cũ, bảo toàn lịch sử, fallback một lớp, PENDING rồi hoàn tất nhãn, sửa/xóa/khôi phục link, xuất CSV và đóng/mở cửa sổ BAT.

Đã áp dụng phiên bản mô hình **v16**, policy `lr20-v2`, trên **33 mẫu active, 21 thành công / 12 thất bại**. Dòng policy chính mới bắt đầu ở **0 mẫu đánh giá**; ba phương pháp tham chiếu vẫn có **10 mẫu lịch sử**. Kiểm tra checksum xác nhận file nguồn và hai file tham chiếu người dùng cung cấp không bị sửa; các bản ghi lịch sử cũ giữ nguyên. Đã tạo backup SQLite nhất quán trước nâng policy trong `.link_pay/backups/`.

Số kiểm tra phần mềm cho biết hệ thống thực hiện đúng luồng đã định; chúng không đo hoặc bảo đảm độ chính xác thanh toán tương lai.

Nguồn phương pháp: [scikit-learn về nested CV](https://scikit-learn.org/1.8/auto_examples/model_selection/plot_nested_cross_validation_iris.html), [data leakage](https://scikit-learn.org/1.8/common_pitfalls.html#data-leakage), [calibration](https://scikit-learn.org/1.8/modules/calibration.html), [RFC 9562 UUID v4](https://www.rfc-editor.org/rfc/rfc9562.html#name-uuid-version-4).
