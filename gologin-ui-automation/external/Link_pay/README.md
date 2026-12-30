# Link Pay V6 — tự học và kiểm chứng bộ quy tắc mở rộng

## Giao diện xếp hạng đã tối ưu từ gói ZIP

Từ bản cập nhật ngày 26/11/2026, trang mặc định khi mở BAT dùng giao diện trong `checkout_link_optimized/dist/index.html`. Nó tự đọc tập đang học qua API cục bộ, kiểm tra chéo việc chọn giữa logistic L2 và tỷ lệ chung, đồng thời yêu cầu bằng chứng sau dự đoán trước khi cấp hạng A/S. Giao diện V6 trước đây truy cập tại `/classic`.

Có thể mở trực tiếp `chatgpt_checkout_optimized.html` để dùng độc lập và nạp TXT khi cần. Hướng dẫn về tiêu chuẩn hạng, phương pháp chọn mô hình, nơi lưu nhật ký và cách build nằm trong [README của bản tối ưu](checkout_link_optimized/README.md). Nhật ký mới của bản này lưu trong trình duyệt theo phiên bản thuật toán; các nhật ký SQLite cũ tiếp tục được lưu để đối chiếu.

## Cập nhật từ bản đang dùng

Đóng cửa sổ BAT hiện tại. Giải nén gói cập nhật, chép các file và thư mục bên trong `Link_pay` vào đúng thư mục chương trình cũ, cho phép thay các file chương trình, rồi mở lại `run_link_pay.bat`. Giữ nguyên `link_result.txt` và toàn bộ thư mục `.link_pay` của bạn. Gói cập nhật không chứa hai mục này, nên không ghi đè kết quả mới hoặc trạng thái đã học. Không chạy từ thư mục giải nén riêng khi muốn tiếp tục lịch sử cũ.

V6 đã khảo sát 1.927 quy tắc hình thức và 108 cấu hình. Các ứng viên chọn trên phần phát triển chưa vượt mô hình chính ở phần kiểm tra giữ riêng, nên V6 giữ chính sách chính và thêm bộ luật chấm song song. Xem [báo cáo kết quả và giới hạn](RULE_SEARCH_AUDIT.md). Đây là cải tiến về khả năng thử và kiểm chứng quy tắc; chưa có bằng chứng độ chính xác dự đoán tương lai tăng.

Ứng dụng chạy trên máy của bạn. Bạn tiếp tục append kết quả đã hoàn tất vào `link_result.txt`; giao diện chỉ để xem dự đoán khi cần. Không cần đưa mọi link qua giao diện trước. Chương trình không mở checkout hoặc thực hiện thanh toán.

## Chạy và dừng

1. Bấm đúp **`run_link_pay.bat`**. Giao diện mở tại **http://127.0.0.1:8765/** và cửa sổ chạy ứng dụng được giữ mở.
2. Giữ cửa sổ chạy đó mở để tiếp tục tự học. Có thể đóng tab trình duyệt; việc theo dõi file vẫn tiếp tục.
3. **Đóng cửa sổ chạy BAT để dừng ứng dụng**, hoặc dùng `stop_link_pay.cmd` / `Ctrl+C`.

Nếu đúng ứng dụng đang chạy nền, file BAT sẽ dừng phiên cũ và chạy lại trong cửa sổ hiện tại, giữ nguyên dữ liệu đã học. File `run_link_pay.cmd` cũ cũng chuyển tới BAT này. Khóa theo thư mục trạng thái ngăn hai bộ xử lý cùng chạy, kể cả khi chọn hai cổng khác nhau. Sau khi mở lại, chương trình tự nhận các kết quả được append lúc nó dừng.

Đóng cửa sổ console có thể kết thúc Python ngay, không bảo đảm chạy xong phần dọn dẹp. Dữ liệu đã commit được giữ trong SQLite; lần mở lại dùng lại lịch sử, không huấn luyện ban đầu lại. Cần để dòng kết quả hoàn chỉnh và lưu file trước khi đóng. Đóng tab trình duyệt riêng lẻ không dừng ứng dụng.

Chạy từ PowerShell, không phụ thuộc thư mục hiện tại:

```powershell
python "C:\New_folder\Code\python\Link_pay\pay_server.py" --open-browser
```

Nếu cần cổng khác:

```powershell
python "C:\New_folder\Code\python\Link_pay\pay_server.py" --port 8766 --open-browser
python "C:\New_folder\Code\python\Link_pay\pay_server.py" --port 8766 --stop
```

CLI mặc định mở lại phiên đang chạy. Thêm `--restart` nếu muốn chuyển đúng phiên đó sang tiến trình hiện tại, như cách file BAT hoạt động. Không dùng `--restart` cùng `--stop`.

Python 3.11 trở lên và các thư viện trong `requirements.txt` được yêu cầu. Nếu thiếu thư viện, chạy trong thư mục dự án:

```powershell
python -m pip install -r requirements.txt
```

File yêu cầu giữ các phiên bản của dự án được cung cấp. Phiên bản thư viện thực tế dùng khi kiểm tra V6 được ghi trong `RULE_SEARCH_AUDIT.md` và JSON báo cáo. Không cần cài thư viện mới nếu môi trường hiện tại đã đáp ứng.

## Append kết quả

- Mỗi dòng chứa một link hoặc ID đã có kết quả cuối cùng.
- Có dấu `X` cách bằng khoảng trắng ở cuối dòng: **thành công**.
- Không có dấu `X`: **thất bại**. Nếu nhãn được cập nhật sau đó (thêm hoặc bỏ `X`), hệ thống nhận nhãn hiện tại, lưu lịch sử thay đổi và học lại.
- Nếu ghi link khi **chưa hoàn tất kết quả**, thêm `PENDING` hoặc `?` trước lần lưu đầu. Link này chưa được học và không bị tính là thất bại. Khi xong, đổi thành `X`/`SUCCESS` hoặc `FAIL`/không đánh dấu. Đây vẫn là cùng một lần thử, không được đếm thành hai mẫu.
- Có thể để các dòng trống giữa các kết quả.
- Lưu UTF-8, hoàn thành cả dòng (gồm cả `X` nếu thành công), xuống dòng rồi lưu file.
- Không đưa link chưa thử vào file này. Giao diện có thể dự đoán link chưa thử mà không đưa nó vào dữ liệu học.

Ví dụ minh họa với ID giả:

```text
oaics_00000200000040008000000000000001 X
oaics_00000100000040008000000000000002
oaics_00000300000040008000000000000003 PENDING
```

Link đầy đủ cần là HTTPS, đúng tên miền `chatgpt.com` và đường dẫn `/checkout/openai_llc/oaics_` kèm 32 ký tự hex. Tham số truy vấn không được coi là một ID khác.

Chương trình chờ nội dung ổn định trước khi tiếp nhận. Dòng cuối chưa xuống dòng sẽ hiện trạng thái chờ và chưa được học. Việc chờ file ổn định không thể tự suy ra bạn đã ghi xong nhãn; hãy lưu sau khi hoàn tất cả dòng hoặc cả lô.

Chỉ nhãn `PENDING`/`?` biểu thị chưa có kết quả; một dòng không nhãn vẫn là `FAIL` theo định dạng cũ. Nếu đặt `PENDING` lên ID đã từng có kết quả, chương trình giữ nguyên toàn bộ snapshot trước và chờ bạn hoàn tất nhãn, không âm thầm đổi kết quả đã học thành chưa biết.

## Học và đánh giá

Lần đầu chạy, các mẫu hợp lệ hiện có dùng để huấn luyện ban đầu. Kết quả khớp các mẫu này **không được báo là kiểm chứng trên dữ liệu mới**.

Mỗi lô có ID mới được xử lý theo thứ tự:

1. Giữ cố định mô hình đang có, gồm các đặc điểm và hệ số.
2. Tính dự đoán cho toàn bộ lô, không đưa kết quả thực tế vào đặc điểm.
3. Đối chiếu dự đoán với kết quả, lưu xác suất, phiên bản và sai số.
4. Học lại từ toàn bộ dữ liệu hợp lệ đã tiếp nhận.
5. Lưu bản mô hình mới cùng ledger và lịch sử đánh giá trong một giao dịch SQLite.

Ví dụ: mô hình từ 24 mẫu chấm 10 mẫu mới, rồi mới học từ 34 mẫu. Mọi kết quả mới đều tham gia học dù bạn chưa xem dự đoán trên giao diện. Khi nhận bù dữ liệu sau thời gian dừng, tất cả ID mới trong snapshot đó được chấm bằng cùng mô hình đã lưu trước khi dừng.

Đây là đánh giá trên dữ liệu mới chưa dùng để huấn luyện. Không coi nó là bằng chứng dự đoán đã được phát hành trước lúc thanh toán; file hiện không có thời gian thanh toán thực tế. Các mốc thời gian trong lịch sử là thời điểm hệ thống tiếp nhận.

### Các mô hình và chính sách dự đoán

- **Mô hình chính — trọng số L2, chính sách `lr20-v2`:** dùng logistic với 16 biến ký tự thứ 6 và 4 đặc điểm nhị phân: ký tự đầu là số, 8 ký tự đầu có 6–7 số, ký tự cuối thuộc `9/c/e/f`, cụm số dài nhất có 5–7 ký tự. Các hệ số được học lại từ tập đang hoạt động sau mỗi lần dữ liệu thay đổi. Giữ `C=0.1`; không tăng trọng số thủ công để khớp các mẫu đã thấy.
- **Dự phòng tỷ lệ chung:** khi chỉ có một loại kết quả, chưa thể fit logistic; chính sách chính dùng `(tổng thành công + 1) / (tổng mẫu + 2)` và ghi rõ đang dự phòng. Không tạo hệ số logistic giả.
- **V4 — tham chiếu:** ước tính theo nhóm ký tự thứ 6 bằng `(thành công + 1) / (tổng mẫu nhóm + 2)`. Nhóm chưa có mẫu dùng tỷ lệ chung. Khoảng 95% là khoảng Bayes có điều kiện, chưa bao gồm sai lệch chọn mẫu/chọn quy tắc; khoảng này chỉ thuộc V4 (hoặc dự phòng Beta), không áp dụng cho logistic.
- **Trọng số tham chiếu:** cùng công thức logistic đã được theo dõi ở các phiên bản trước. Giữ riêng lịch sử này để đối chiếu; không chuyển các mẫu lịch sử thành điểm kiểm chứng của chính sách chính mới.
- **Bộ luật mới — chấm song song:** kiểm tra 1.927 đặc điểm hình thức; chỉ giữ luật có ít nhất 3 mẫu khớp và 3 mẫu không khớp, bỏ luật hằng/trùng trong tập học, chọn tối đa 16 luật rồi fit logistic L2 với `C=0.01`. Việc chọn luật và học trọng số chỉ dùng mẫu đã học, không dùng kết quả của link đang dự đoán. Giao diện hiển thị xác suất và đóng góp từng luật trong cột so sánh, cùng danh sách luật hiện tại ở mục **Bộ luật mới đang chạy song song · V6**. Bộ lọc, sắp xếp và sao chép vẫn theo mô hình bạn đang xem; bộ luật thử nghiệm chưa được chọn làm mặc định.

Lần chuyển mặc định trước đây sang logistic dựa trên rà soát 33 mẫu và 10 dự đoán trước khi học. Báo cáo cũ còn ở [MODEL_AUDIT.md](MODEL_AUDIT.md). Lần rà soát V6 dùng dữ liệu mới nhất trong ZIP: 47 mẫu đang học, 49 ID lịch sử và 25 dự đoán được lưu trước khi học. Trên 8 mẫu cuối giữ riêng để kiểm tra, Brier của mô hình chính là 0,24225; ứng viên theo ký tự thứ 26 là 0,25252; bộ luật mới là 0,25632. Brier thấp hơn tốt hơn. Vì vậy chưa thay mô hình chính bằng ứng viên mới. Số liệu và phương pháp đầy đủ ở [RULE_SEARCH_AUDIT.md](RULE_SEARCH_AUDIT.md).

Giao diện mặc định xem **mô hình chính**; các lựa chọn tham chiếu chỉ đổi số xác suất dùng để xem, sắp xếp, lọc, sao chép và xuất CSV. Chọn tham chiếu không sửa dữ liệu học hoặc thay chính sách đang chạy. Mô hình logistic chưa có khoảng bất định đã xác minh; giao diện không gắn khoảng của V4 cho nó.

### Nhật ký dự đoán tạo trên giao diện

Mỗi lần bấm **Xem dự đoán**, ứng dụng kiểm tra file nguồn và ghi dự đoán đầu tiên đủ điều kiện của từng ID chưa từng có kết quả trong lịch sử. Nhật ký gồm thời điểm, phiên bản, các xác suất, mô hình đang xem và ngưỡng lúc gửi yêu cầu. Việc ghi nhật ký **không huấn luyện mô hình**, không tự thêm kết quả vào file và không xác nhận bạn đã chọn hay thanh toán link đó. Đổi mô hình/ngưỡng sau khi nhận response không thay bản ghi đầu tiên.

- Nếu file đã có kết quả hoàn tất cho ID, không coi dự đoán đó là trước kết quả, kể cả watcher chưa học dòng mới.
- ID mới có `PENDING`/`?`, hoặc chưa có trong file nguồn hợp lệ, có thể được ghi. File lỗi, không đọc được hoặc còn dòng cuối chưa hoàn chỉnh làm trạng thái nhật ký chưa được xác minh; giao diện sẽ thông báo.
- Hỏi lại cùng ID không thay bản ghi đầu tiên. ID đã bị loại khỏi tập học vẫn là ID đã biết, không trở thành mẫu mới.
- Khi kết quả được tiếp nhận, khu vực **Đối chiếu với kết quả được ghi nhận sau đó** chấm xác suất đã ghi theo nhãn mới nhất. Cả kết quả đã loại khỏi tập học vẫn nằm trong lịch sử. Các trường hợp đang chờ kết quả không được tính là thất bại.
- Cohort nhật ký này bắt đầu từ 0 khi cập nhật; các dự đoán cũ lúc nhập kết quả không được chuyển sang. Việc chưa có nhãn trong file không chứng minh chưa từng thử thanh toán ngoài ứng dụng; đây chỉ là mốc kiểm chứng được từ file.

Nếu ghi link trước khi thử xong rồi mới thêm `X`, dòng không nhãn đã được học là thất bại trong thời gian chờ. Để tránh điều đó, dùng `PENDING` trước lần lưu đầu hoặc chỉ append dòng khi đã có kết quả cuối cùng. Không cần nhập tất cả link vào giao diện; chỉ những link bạn yêu cầu dự đoán mới có nhật ký giao diện, mọi kết quả hợp lệ trong file vẫn được học.

Snapshot lưu `policy_id`, schema và thứ tự đặc điểm, hệ số, ánh xạ lớp và mức regularization. Khi nâng policy mà file không đổi, ứng dụng tạo một phiên bản mô hình mới có lý do `policy_upgrade`, không tạo lô kiểm tra giả. Nếu vừa nâng policy vừa có ID mới, toàn bộ ID mới vẫn được chấm bằng snapshot cũ trước khi huấn luyện lại. Chính sách chính mới chỉ có số mẫu đánh giá từ các ID đến sau khi nó được phát hành; mẫu cũ không được backfill.

Ở V6, lần đồng bộ đầu tạo thêm một phiên bản có lý do `rule_registry_upgrade` nếu chưa có bộ luật. Chính sách chính vẫn là `lr20-v2`; không nâng schema SQLite. Nếu không có ID mới, không tạo lô kiểm tra. Đánh giá bộ luật mới bắt đầu từ 0: không ghi lại các dự đoán lịch sử bằng thuật toán mới. Với mỗi lô đến sau khi bộ luật khả dụng, hệ thống lưu dự đoán bằng phiên bản trước khi học kết quả lô đó. Nhật ký giao diện mới cũng đóng băng xác suất bộ luật; nhật ký cũ được giữ nguyên. Thay nhãn chỉ chấm lại xác suất đã lưu theo nhãn mới, không thay dự đoán gốc.

Brier score và log loss thấp hơn thể hiện sai số xác suất thấp hơn. Chỉ so sánh trên cùng tập mẫu; cột số mẫu của từng mô hình được giữ riêng nếu có mô hình chưa khả dụng. Bộ lọc mặc định lấy xác suất **trên 60%** và có thể chỉnh ngưỡng; tăng ngưỡng không bảo đảm tăng tỷ lệ thành công. Báo cáo đánh giá riêng nhóm có dự đoán đã lưu trên 60%, cùng xác suất trung bình và tỷ lệ thực tế. Các chỉ số theo nhãn ban đầu vẫn giữ ngưỡng tham chiếu 50% ở API để tương thích.

Tự cập nhật không bảo đảm độ chính xác tăng sau mỗi lô. Khả năng dự đoán từ ký tự ID vẫn cần được kiểm tra trên kết quả mới; các link đã thử không mặc nhiên đại diện cho toàn bộ link chưa thử.

## Dữ liệu lỗi và lịch sử

- Dòng lặp cùng ID và cùng kết quả không làm tăng số mẫu.
- Dòng sai định dạng hoặc một ID xuất hiện đồng thời với hai kết quả khác nhau sẽ chặn việc nhận snapshot mới. Mô hình đã lưu vẫn dùng được, kèm cảnh báo chưa đồng bộ. Sửa dòng bị lỗi để tiếp tục.
- **Xóa link khỏi file:** sau khi lưu file hợp lệ, link được loại khỏi tập học và mô hình được tính lại từ các link còn lại. Sự kiện loại link được lưu trong `dataset_events`; không xóa outcome, dự đoán hoặc các phiên bản mô hình cũ. Thêm lại cùng ID sẽ khôi phục nó vào tập học, không được tính thành một link kiểm tra mới.
- **Điểm đánh giá vẫn tính toàn bộ lịch sử**, gồm cả những link đã loại khỏi tập học. Vì vậy xóa một link thất bại không tự làm tăng độ chính xác báo cáo. Giao diện hiện số link đã loại và lịch sử loại/khôi phục riêng với lịch sử sửa nhãn.
- File bị thiếu, không đọc được, hoặc đang rỗng sau khi đã có dữ liệu học sẽ không tự xóa toàn bộ dữ liệu đã học. Snapshot có dòng cuối chưa hoàn chỉnh và có thay đổi tập link được giữ chờ; hãy hoàn thành dòng rồi lưu lại. Phiên bản này chưa có thao tác xóa hết dữ liệu học bằng file rỗng.
- **File là nguồn nhãn hiện tại:** khi nhãn của một ID đã học thay đổi, hệ thống ghi nhãn cũ/mới, hash file, thời điểm tiếp nhận và phiên bản trước/sau vào `outcome_revisions`, rồi huấn luyện lại trong cùng giao dịch. Không tính việc sửa nhãn thành một link hay mẫu đánh giá mới.
- Dự đoán, nhãn lúc tiếp nhận, điểm gốc từng lô và các mô hình cũ được giữ nguyên. Giao diện mặc định **chấm lại dự đoán đã lưu theo nhãn hiện tại**, đồng thời cho phép xem đánh giá theo nhãn lúc tiếp nhận. Việc chấm lại không sửa các xác suất lịch sử, không giả định mô hình cũ đã học nhãn mới và không phải một thử nghiệm độc lập mới.
- Một ID vẫn chỉ có một kết quả cuối cùng trong dữ liệu học. Nếu muốn theo dõi nhiều lần thử cùng link như các sự kiện riêng, cần bổ sung mã lần thử; đổi nhãn hiện tại không được xem là một lần thử độc lập.
- Dữ liệu học, phiên bản và lịch sử đánh giá nằm trong **`.link_pay/state.sqlite3`**. Không xóa thư mục này khi chỉ muốn khởi động lại; xóa nó sẽ mất lịch sử đánh giá và tạo một lần huấn luyện ban đầu mới.
- Thư mục trạng thái được gắn với file nguồn. Với file khác, dùng cả `--data-file` và một `--state-dir` khác.
- Khi nâng dữ liệu trạng thái lên schema 4, ứng dụng tự tạo bản sao nhất quán bằng SQLite backup API trong `.link_pay/backups/` trước khi thêm nhật ký dự đoán giao diện. Các trạng thái schema 1, 2 và 3 đều được hỗ trợ nâng cấp. Số schema là cấu trúc lưu trữ, khác số phiên bản mô hình. Không xóa bản sao hoặc trạng thái để sửa lỗi đồng bộ.

Các file dữ liệu được cung cấp giữ nguyên trong quá trình sửa. Bản HTML V4 cũ vẫn mở độc lập được nhưng không tự học; hãy dùng giao diện V6 qua địa chỉ cục bộ để nhận mô hình cập nhật.

## Kiểm tra mã nguồn

```powershell
python -m unittest discover -s tests -p "*unittest.py" -v
python -m pytest tests -q
node --check web/app.js
python tests/browser_check.py
python reports/broad_rule_audit.py --frozen
```

15 kiểm tra V6 bằng `unittest` đã qua, gồm chạy HTTP cục bộ với watcher, dự đoán trước khi học, cập nhật nhãn, nâng phiên bản và bảo toàn lịch sử. Kiểm tra cú pháp JavaScript đã qua. Bộ pytest cũ chưa chạy được ở môi trường sửa vì thiếu pytest và không tải được từ kho gói; trình duyệt Chromium cũng chưa có bộ thực thi nên chưa xác minh hiển thị bằng trình duyệt. Kiểm tra HTTP có xác nhận các tài nguyên giao diện được phục vụ và mọi ID được JavaScript tham chiếu tồn tại trong HTML; điều này không thay thế kiểm tra hiển thị.

Lệnh rà soát `--frozen` dùng bằng chứng lịch sử kèm gói, không đọc hay sửa kết quả/trạng thái đang dùng. Không có cờ này, lệnh đọc trạng thái hiện tại để tạo báo cáo mới. Các file trong `reports` chỉ phục vụ kiểm chứng; ứng dụng không nạp chúng thành kết quả học. Kiểm tra Playwright và pytest cần cài thêm công cụ kiểm tra, không phải thư viện bắt buộc để chạy ứng dụng.
