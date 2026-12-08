GEN_PAKISTAN — HƯỚNG DẪN VÀ GIỚI HẠN DỮ LIỆU
Ngày xây dựng danh mục: 2026-09-25

1. Chạy script
Tại thư mục chứa gen_pakistan.py:
    python gen_pakistan.py
Mặc định hiện tại tạo 10.000 bộ trong UZBEKISTAN.txt cạnh script, kèm
address_pattern_log.txt (JSON Lines), đúng file trình nhập đang đọc. Chạy lại sẽ thay hai file này.
Không cần cài thư viện ngoài, không cần mạng khi chạy.
Giữ nguyên thư mục data/pakistan khi di chuyển script.

    python gen_pakistan.py --count 10000 --seed 42
    python gen_pakistan.py --count 10000 --seed 42 --check-only
    python gen_pakistan.py --count 500 --output sample.txt
    python gen_pakistan.py --output custom.txt --provenance-output custom_log.txt
    python -B -m unittest test_gen_pakistan -v

--check-only chỉ sinh, kiểm tra và in thống kê, không ghi queue/sidecar.
--seed giúp tái lập cùng batch với cùng phiên bản code, dữ liệu và Python.
Giới hạn mỗi lần chạy: 1–100.000 bộ. CLI mặc định dùng seed ngẫu nhiên và in seed.
generate_records(total=10000, seed=None) trả list các tuple 7 chuỗi.
save_records(records, file_path, provenance_path=None, seed=None) kiểm tra trước khi ghi.
Nếu gọi API với seed=None, sidecar ghi null, không giả vờ biết seed đã sử dụng.

2. Hợp đồng output: đúng 7 dòng/bộ, không dòng trống ngăn cách
1 Pakistan
2 Tên đủ 3 từ Urdu, phân cách bằng một dấu cách
3 Tỉnh/vùng bưu chính bằng Urdu, ánh xạ theo Pakistan Post
4 Thành phố bằng Urdu
5 Address1: مکان نمبر hoặc فلیٹ + منزل + عمارت, dùng chữ số Urdu
6 Address2: tên địa bàn/điểm phát bưu chính trong danh mục, bằng Urdu
7 Mã bưu chính phát thư gồm đúng 5 chữ số ASCII
UTF-8 không BOM, LF, có newline cuối file. Không nhét metadata vào 7 dòng.
Script cũ có dòng 3 là city, dòng 4 là area và postcode ngẫu nhiên.
Bản mới chủ ý dùng hợp đồng của bộ Thái: region/city/Address1/Address2/postcode.
Dòng 1 vẫn là Pakistan; dòng 7 vẫn là 5 chữ số ASCII. Dòng 2–6 không có chữ Latin.
Các nhãn metadata/CLI vẫn dùng tiếng Anh để giữ hợp đồng kỹ thuật.

3. Nguồn địa bàn và postcode
Nguồn: https://www.pakpost.gov.pk/postcodes.php
Bản chụp HTML gốc: postal_source.html; tải qua HTTPS ngày 2026-09-25.
catalogue.json lưu nguyên source_row cho từng mục để đối chiếu.
Chỉ lấy postcode của DELIVERY OFFICE, không lấy mã branch phụ hoặc non-delivery.
Mỗi lần chạy đối chiếu office/region/postcode với hàng nguồn tương ứng.
SHA256 của catalogue được ghim trong gen_pakistan.py để phát hiện thay đổi ngoài ý muốn.
Không tự cập nhật dữ liệu từ mạng; thay nguồn cần rà soát và cập nhật hash có chủ ý.

146 mục, 68 thành phố, 7 nhãn vùng bưu chính; đây là tập con được chọn,
không phải toàn bộ địa chỉ, thành phố, quận/huyện hoặc postcode Pakistan.
Tên city được xác định từ chính tên điểm phát có tên thành phố, với các chuẩn hóa
Karachi ... GPO -> Karachi, Lahore Cantt. GPO -> Lahore, Rawalkot -> Rawalakot.
Không dùng Account Office làm city: ví dụ Kamalia thuộc account T.T Singh nhưng
địa bàn phát trong danh mục vẫn là Kamalia.
Các mã khu dân cư bổ sung đã được chọn riêng ở Karachi, Lahore, Islamabad,
Rawalpindi, Hyderabad và Quetta; không tự lấy mọi postcode cùng một account office.
Nhãn gốc Latin giữ nguyên trong catalogue.json để đối chiếu nguồn.
Nhãn Urdu được tra từ bảng ánh xạ đầy đủ urdu.json trước khi sinh record.
GPO là điểm phát bưu chính, không phải một phường hay ranh giới khu dân cư đã xác minh.
Federal Capital, Azad Kashmir, Gilgit Baltistan được giữ theo nhãn bưu chính nguồn;
không diễn giải các nhãn này thành một hệ phân cấp hành chính đồng nhất.

4. Tên và sự đa dạng
Nguồn bằng chứng thành tố: https://www.na.gov.pk/en/all_members.php
Trích tên từ link hồ sơ công khai ngày 2026-09-25; chỉ giữ tên trong name_evidence.
Không lưu/sử dụng số điện thoại, địa chỉ liên hệ hay các trường cá nhân khác.
Chọn các tên có tiền tố Mr. và thành tố chữ Latin đơn; bỏ tiền tố và các từ phụ
thuộc cấu trúc như Abdul/Ghulam/Ul/Ud/Ullah, chức danh, từ viết tắt.
Rà soát thêm để loại một số thành tố không phù hợp kho given độc lập đã chọn.
Kho Latin gốc có 135 thành tố đầu/giữa và 98 thành tố cuối.
Sau chuyển sang Urdu và gộp các biến thể trùng chữ, còn 126 thành tố đầu/giữa,
92 thành tố cuối. Tên được chọn, cân bằng và kiểm tra trùng trực tiếp trên kho Urdu.
Mỗi vị trí chọn ngẫu nhiên trong nhóm ít được sử dụng nhất của riêng vị trí đó.
Không có từ giữa cố định. Không lặp từ trong một tên. Không trùng tên đủ trong batch.
Không xuất lại nguyên tên bằng chứng nguồn. Không thêm số/hậu tố giả để tạo tên mới.
Mỗi vị trí có thể lặp từ giữa các record; đây là điều tất yếu khi số record lớn
hơn kho từ. Kho tên không vô hạn và không ngang bằng độ lớn kho tên Thái.

Đây là profile tên nam, phần lớn theo truyền thống tên Muslim, lấy từ một mẫu
nghị sĩ có thiên lệch; không đại diện dân số, giới tính, tôn giáo hay vùng miền.
Tên được ghép mới; việc từng thành tố có thật không chứng minh mọi tổ hợp là tên
tự nhiên hoặc đã được sử dụng. Từ cuối không luôn là họ di truyền; không gán quan
hệ gia đình, dân tộc hoặc tôn giáo cho người giả lập từ từ cuối này.
Không tuyên bố tên bắt buộc có ba từ theo quy tắc Pakistan: ba từ là yêu cầu fixture.
Các biến thể Latin như Ahmad/Ahmed, Mohammad/Muhammad hay Chaudhary/Chaudhry
được gộp khi có cùng cách viết Urdu; không tính chúng thành tên khác nhau.
Ba từ là ba token phân cách bằng dấu cách, không chèn ký tự ẩn để làm khác tên.

5. Address1 và phân bố
Khoảng 75% House, 25% Flat theo xác suất, không phải tỷ lệ nhà ở thực tế.
مکان نمبر (nhà): số chính 1–5999; khoảng 20% có nhánh /1–/24.
فلیٹ (căn hộ): عمارت (tòa nhà) 1–9999; mỗi building có 2–6 tầng, 4–12 căn/tầng.
Cấu hình building xác định từ địa bàn và số building, không thay đổi giữa record.
Số căn khớp số tầng và giới hạn căn/tầng. Không bịa tên đường, tên dự án hay phase
rồi gán ngẫu nhiên sang thành phố khác. Không trùng Address1 trong cùng địa bàn.
Số nhà/building/căn đều là giả lập. Không xác minh địa chỉ có tồn tại hay nhận thư.
Địa bàn/postcode có nguồn chỉ chứng minh liên kết bưu chính trong danh mục.
Tên đủ và địa chỉ không gắn với một người thật trong nguồn.

Chọn city cân bằng, sau đó locality cân bằng trong từng city, thay vì để những
thành phố nhiều mục chiếm hết batch. Không mô phỏng phân bố dân số quốc gia.
Batch nhỏ không được bảo đảm phủ tất cả địa bàn; báo cáo thống kê là số thực sinh.

6. Kiểm tra và lưu file
Kiểm tra format, thành tố tên, tên/địa chỉ trùng, tuple region-city-locality-postcode,
giới hạn số nhà, căn/tầng/building trước khi ghi và sau khi đọc lại.
Sidecar có hash SHA-256 trên từng block 7 dòng kèm LF cuối, chỉ số, version,
catalog_sha256 và dấu giả lập, tương thích bộ kiểm tra provenance của trình nhập.
location_code chỉ là chỉ số danh mục 6 chữ số, KHÔNG là mã hành chính nhà nước.
pattern U1/U4 giữ dạng đánh dấu house/flat; metadata Pakistan có ý nghĩa riêng,
không tuyên bố tương thích tất cả validator chỉ dành cho dữ liệu Thái.
Hash phát hiện sai khác/nhầm file, không phải chữ ký chống giả mạo.

Ghi staging cạnh đích, kiểm tra cặp file, lưu bản khôi phục rồi thay file.
Nếu lỗi ghi thông thường, khôi phục bản cũ; nếu khôi phục thất bại, giữ bản sao
và báo đường dẫn. Chặn output trùng nhau, hardlink và ghi đè script/dữ liệu nguồn.
Hai file không thể được thay nguyên tử cùng lúc trên filesystem; không chạy nhiều
tiến trình ghi cùng đích hoặc để consumer đọc trong thời gian đang xuất batch.
Mất điện/kill giữa hai lần replace vẫn có thể để lại cặp file khác phiên bản;
verify_files sẽ phát hiện cặp không khớp trước khi dùng tiếp.

Script cũ được giữ trong gen_pakistan.pre-2026-09-25.py.bak.

7. Bản địa hóa Urdu (pakistan-synthetic-urdu-v2)
Toàn bộ trường nội dung ở dòng 2–6 dùng chữ Urdu. Số nhà/căn/tầng và số trong tên
sector dùng ۰۱۲۳۴۵۶۷۸۹. Postal code giữ 0123456789 theo yêu cầu.
Bảng urdu.json là bản chuyển ngữ/phiên âm biên tập từ nhãn Latin đã ghim nguồn,
không phải danh sách địa danh Urdu chính thức được Pakistan Post cung cấp.
Tham khảo cách dùng Urdu: https://www.pakpost.gov.pk/urdu_index.php
Tên riêng giữ theo cách viết Urdu đã chọn; không dịch nghĩa tên người.
Địa danh/sector viết tắt Latin được thể hiện bằng tên chữ Urdu (F -> ایف, G -> جی).
GPO được thể hiện جی پی او. Giữ nguyên tuple postcode và bằng chứng nguồn Latin.
Nếu cần độ chính xác bản ngữ để dùng thực tế, bảng phiên âm cần người biết Urdu rà soát;
kiểm thử phần mềm không chứng minh mọi phiên âm là tên chính thức duy nhất.

Dữ liệu Unicode chuẩn NFC, không chứa ký tự điều khiển hướng chữ RTL/LTR, ký tự ẩn,
chữ Latin hoặc chữ số ASCII ở dòng 2–6. Text được lưu theo thứ tự logic Unicode;
trình xem cần hỗ trợ Urdu/RTL. Không đảo ngược chuỗi để làm giả hiển thị.
Sidecar có urdu_mapping_sha256 và output_language=ur; hash block tính trên UTF-8 Urdu.
Sinh lại bằng cùng seed của bản Latin sẽ ra batch khác do gộp kho tên và đổi thứ tự.
