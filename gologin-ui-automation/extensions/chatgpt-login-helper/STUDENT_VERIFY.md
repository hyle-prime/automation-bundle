# Xác minh sinh viên bằng Ctrl+Shift+3

Chức năng nằm trong ChatGPT Login Helper, phiên bản 0.1.134. Giữ GoLogin Operator mở để extension truy cập hàng đợi TXT và Gmail API qua native host. Không cần nhập GPM profile ID hay tài khoản ChatGPT.

## Chuẩn bị

1. Mở Operator, tab Verify student. OAuth Desktop client đã được import cho hộp thư `rueamcseawe@gmail.com`; lần đầu nhấn phím tắt sẽ mở Google để chủ tài khoản cấp quyền đọc Gmail.
2. Nạp hoặc reload ChatGPT Login Helper trong profile. Kiểm tra phím `Ctrl+Shift+3` tại `chrome://extensions/shortcuts` nếu trình duyệt chưa gán.
3. Điền hồ sơ thật vào `C:\New_folder\Code\python\Uzebekistan\Student_info.txt`. Mỗi hồ sơ đúng 7 dòng giá trị, không thêm tên field, số thứ tự hoặc ghi chú. Giữa hai hồ sơ có một dòng trống.

Thứ tự: trường, tên, họ, tháng sinh (1–12), ngày sinh, năm sinh, email điền form. Ví dụ minh họa, không dùng để gửi xác minh:

```text
Example University
Demo
Student
7
3
2004
demo@school.example.edu
```

## Chạy và theo dõi

Nhấn `Ctrl+Shift+3` trong từng profile. Luồng lấy một hồ sơ và xóa ngay 7 dòng đó khỏi hàng đợi TXT trước khi điều khiển trình duyệt. Một bản giữ chỗ riêng chỉ chứa đúng hồ sơ vừa lấy được lưu cạnh TXT để phục hồi an toàn. Sau đó luồng mở trang sinh viên, vào form (có thể bấm Try again một lần trước khi gửi), điền và kiểm tra các field, gửi một lần, tìm thư đúng phiên, mở link một lần rồi theo dõi kết quả. Nếu liên kết email hiện đúng thông báo `We couldn't continue your verification`, luồng đóng các tab do lượt cũ tạo và chạy lại từ đầu bằng cùng hồ sơ đã giữ nhưng phiên xác minh mới. Số lượt chạy tối đa mặc định là 51; có thể đổi từ 1 đến 1001 trong tab Verify student của Operator. Lượt đầu tính là 1 từ lúc nhấn phím tắt; mỗi lần mở lại toàn bộ luồng tăng thêm 1. Thành công thì dừng ngay. Popup extension hiển thị trạng thái, đủ 7 dòng đang dùng, nút sao chép cả 7 dòng và nút hủy tác vụ. Tab Verify của Operator lưu lịch sử để xem kết quả.

Khi trang hiện `Verification Limit Exceeded` hoặc phản hồi xác minh trả HTTP 429, luồng chờ 2,5 giây rồi đóng các tab của lượt cũ và chạy lại từ đầu bằng cùng hồ sơ đã giữ. Áp dụng cả lúc mở form, điền, gửi, mở thư và upload tài liệu. Những lần chạy lại này dùng chung bộ đếm `Số lượt chạy tối đa` với lỗi liên kết email và lỗi tải/điền form trước khi gửi. Đặt 1 để chỉ chạy lượt đầu. UI Operator và popup hiển thị `Lượt chạy: x / N` cùng lý do thực tế. Hết N lượt thì dừng; hồ sơ chưa gửi được trả lại TXT, hồ sơ đã gửi được giữ để kiểm tra. Cấu hình cũ 50 lần chạy lại tương đương 51 lượt tổng cộng. Có thể hủy trong lúc chờ; không mở form tiếp sau khi hủy. Các lỗi HTTP khác hoặc mất kết nối chưa rõ kết quả vẫn dừng để đối chiếu.

Nếu vào thẳng form SheerID, luồng điền ngay. Nếu trang `chatgpt.com/students/claim` hiện “We couldn’t verify your eligibility”, luồng bấm đúng nút `Try again` đang bật một lần rồi chờ form. Sau chuyển trang, mã chương trình và mã phiên được đọc lại từ frame hiện tại. Nút `Contact support` không được bấm. Mỗi lần mở form chỉ bấm `Try again` tối đa một lần, tính cả trang ChatGPT và cổng vào SheerID; không bấm lại nếu mất phản hồi hoặc trang không chuyển. Các trạng thái từ chối khác của phiên SheerID vẫn dừng luồng.

Khi tab mới đang tải và chưa có URL, luồng chờ trong thời hạn mở form hiện có trước khi đọc địa chỉ và bấm Claim. Lỗi thao tác được ghi bằng mã hữu hạn trước khi gửi phản hồi về Operator và hiện trong popup; không lưu URL, dữ liệu form hoặc nội dung lỗi thô vào thông báo.

Các lỗi form phục hồi được trước khi gửi sẽ tự chạy lại trong giới hạn tổng lượt. Nếu hết số lượt, lỗi không thể phục hồi hoặc bị hủy trước khi gửi form, hồ sơ được trả lại TXT và bản giữ chỗ được xóa khi hoàn trả thành công; popup cho biết kết quả. Sau khi đã ghi ý định gửi form, hồ sơ tiếp tục nằm ngoài TXT dù kết quả bị mất kết nối hoặc chưa rõ, để profile khác không thể gửi trùng. Nếu TXT trống, popup yêu cầu thêm hồ sơ; nếu hồ sơ cuối vừa được profile khác lấy và tác vụ đó vẫn hoạt động, popup yêu cầu chờ. Các hồ sơ trùng hoàn toàn trong cùng TXT bị từ chối trước khi cấp cho profile.

Operator tự gia hạn thông tin kết nối native khi còn mở. Nếu popup báo kết nối đã hết hạn (ví dụ sau khi máy ngủ lâu), đóng rồi mở lại Operator và nhấn phím tắt. Popup phân biệt lỗi hết hạn, thiếu thông tin kết nối, native host không liên lạc được và Operator chưa sẵn sàng; lỗi khởi động không tự gửi lại yêu cầu hay thực hiện thao tác trên form.

Mỗi profile có mã phiên extension riêng. Nhấn lại khi đang chạy không tạo thêm tác vụ. Hàng đợi, journal và việc xóa hồ sơ được ghi tuần tự; các profile thực hiện công việc trình duyệt độc lập. Gmail giới hạn hai yêu cầu đọc đồng thời và chia sẻ một lần refresh token. Đã kiểm thử bằng fixture với 2, 8 và 32 profile; tốc độ trên dịch vụ thật còn phụ thuộc Gmail, SheerID và máy. Tối đa 100 transport đang hoạt động.

## Gmail alias và chống lẫn thư

Gmail API kết nối hộp thư gốc `rueamcseawe@gmail.com`. Dòng email trong từng hồ sơ là địa chỉ người nhận chính xác, ví dụ `rueamcseawe+profile11@gmail.com` nếu form chấp nhận địa chỉ đó. Giữ nguyên dấu chấm và phần `+alias`; chỉ bỏ khác biệt chữ hoa/chữ thường khi so sánh.

Một thư chỉ được dùng khi đồng thời khớp người gửi SheerID, địa chỉ trong header To, chương trình, verificationId và thời điểm sau gửi form. `Delivered-To` trỏ về hộp thư gốc không đủ để chọn thư của alias khác. Thư cũ, sai alias, sai phiên hoặc có link mâu thuẫn sẽ không được mở. Email trường được chuyển tiếp về Gmail cũng cần giữ đúng To và mã phiên.

Luồng dùng đúng địa chỉ email ở dòng thứ 7 của TXT và không tự giới hạn tên miền email. Việc website chấp nhận hay từ chối địa chỉ đó được xác định bằng trạng thái thực tế của form.

## Dữ liệu và kết quả

Nếu trang yêu cầu upload documents, extension gọi adapter `DocumentPdfBridge` qua `com.local.document_bridge` với đúng trường, tên, họ và ngày sinh của hồ sơ hiện tại (sáu giá trị, không gửi email). Kết nối này độc lập với `com.gla_chatgpt_login_bridge`. PDF chỉ nằm trong bộ nhớ; phải nhận đủ chunk, khớp kích thước/SHA-256 và bắt đầu bằng `%PDF-` mới chuyển vào ô chọn file. Extension chờ tên PDF xuất hiện trong danh sách và nút đổi sang Submit rồi mới bấm gửi. Form có thể xóa ô file gốc sau khi nhận file; không coi việc đó là lỗi.

Upload xong chưa phải xác minh thành công. Extension tiếp tục chờ trạng thái review, tối đa 30 phút mỗi lượt. Khi trang trả lại bước docUpload sau pending và cho phép nộp tiếp, extension yêu cầu PDF mới bằng request_id mới với cùng sáu giá trị rồi gửi lại; tối đa 3 lần trong một phiên. Popup hiển thị số lần upload và request_id gần nhất. PDF cũ không được dùng lại. Khi báo docReviewLimitExceeded hoặc tài liệu vẫn bị từ chối sau 3 lần, tác vụ dừng để kiểm tra; không tạo phiên mới để vượt giới hạn. Mất kết nối, hủy hoặc ý định chưa có kết quả sẽ không tự phát lại yêu cầu PDF/upload.

Mỗi hồ sơ được xóa khỏi hàng đợi ngay khi cấp phát. Bản `.reserved.bak` theo mã tác vụ giữ đúng 7 dòng của hồ sơ trong lúc chạy; kết quả rõ ràng được chuyển thành `.used.bak`. Không sửa TXT trong lúc có tác vụ đang chạy. Khi Operator khởi động lại, tác vụ bị ngắt trước khi gửi sẽ hoàn trả hồ sơ từ bản giữ chỗ; tác vụ đã có ý định gửi vẫn giữ hồ sơ ngoài hàng đợi và không phát lại lệnh gửi hoặc mở thư.

Tác vụ dừng khi bị từ chối, bao gồm `fraudRulesReject`; không tự đổi người hoặc tạo lại phiên để vượt từ chối. Không đọc email tài khoản ChatGPT và không lưu danh sách chặn theo tài khoản.

Kết quả SheerID xác minh thành công được hiển thị riêng với quyền lợi ChatGPT. Chỉ khi có bằng chứng quyền lợi mới được ghi là đã áp dụng; hiện chưa kiểm chứng hợp đồng trả về quyền lợi.

OAuth client và token được mã hóa bằng kho hệ điều hành. Không đưa secret vào TXT hay log. Nếu nhiều profile bắt đầu lúc chưa cấp quyền Gmail, chỉ mở một cửa sổ OAuth. Hủy profile đã mở cửa sổ trước khi nhận xác nhận mở sẽ khiến cả lượt khởi tạo dừng an toàn; sau xác nhận mở, hủy một tác vụ không hủy các tác vụ còn lại. Giữ profile đang cấp quyền cho đến khi hoàn tất.

## Phạm vi đã kiểm chứng

Bản 0.1.134 đã qua 102 kiểm thử liên quan, TypeScript và kiểm tra cú pháp JavaScript. Trong profile GPM thật, native host đã trả PDF 4 trang và từng lượt có request_id riêng. Giao diện mock chính thức của SheerID đã được dùng để xác nhận danh sách file sau khi ô file gốc bị xóa, nút Submit đổi nhãn và chỉ được bấm một lần; các request gửi thật bị chặn trong kiểm tra này. Trang fixture trong GPM kiểm tra ba lượt PDF, chờ pending, retry chỉ sau review và dừng khi giới hạn. Chưa kiểm chứng upload/review tài liệu thật trên SheerID.

Đã chạy unit/integration fixture cho phân bổ hồ sơ đồng thời, ghép alias, hủy độc lập, journal trước tác động và native relay trong hai browser context thật. Đăng ký phím tắt và handler đã được kiểm tra; người dùng đã thao tác phím tắt và cấp quyền Google trong profile. Gmail thật `rueamcseawe@gmail.com` đã kết nối, API profile/danh sách/chi tiết thư đều trả HTTP 200. Lượt thử với TXT có hồ sơ dừng khi mở trang do selector cũ thiếu “Claim free offer”; bản sửa đã qua fixture nhưng chưa thử lại toàn luồng trên website thật. Chưa xác nhận end-to-end bằng việc gửi hồ sơ thật.

Google có thể hiện cảnh báo ứng dụng chưa được xác minh vì OAuth client đang ở chế độ thử nghiệm. Sau khi chủ tài khoản cấp quyền, Operator còn phải nhận callback, đổi mã lấy token và kiểm tra hộp thư. Tab Verify hiển thị giai đoạn hiện tại và mã lỗi hữu hạn; không hiển thị token hoặc nội dung phản hồi nhạy cảm.
