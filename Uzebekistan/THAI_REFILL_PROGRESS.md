# Bổ sung đủ 1.500 bộ khả dụng mỗi tỉnh

CURRENT_PHASE = THAI_PER_PROVINCE_REFILL
PHASE_STATUS = COMPLETE_VERIFIED_ON_LOCAL_STORE
TARGET = 1500 bộ còn trong addresses của mỗi tỉnh, không tính receipts đã cấp.
ROOT_CAUSE = Batch 10.000 trước chia theo catalog toàn quốc, dẫn đến tỉnh có nhiều nhu cầu cạn sớm.
INVARIANTS = Giữ receipt, record ID, hash đã cấp. Append theo V17 có provenance. Kiểm tra trần số bộ trong BEGIN IMMEDIATE. Không giảm tỉnh đang trên mục tiêu. Mỗi tỉnh commit riêng và lần chạy sau tính lại phần thiếu.
COMPLETED_CHANGES = Thêm refill_thai_addresses.py và Bo_sung_moi_tinh_1500_bo.bat. save_records hỗ trợ target_per_province tùy chọn. Refill sinh ngoài write lock, tối đa 3 vòng nếu có consumer đang chạy hoặc bị trùng dữ liệu. Đã chạy BAT từ thư mục cha thật, bổ sung 96.261 bộ vào kho dùng chung, kiểm tra lại đủ 77 tỉnh và thử BAT lần hai thành công với 0 bộ thêm.
FILES_CHANGED = thai_address_store.py, refill_thai_addresses.py, Bo_sung_moi_tinh_1500_bo.bat, THAI_CURRENT_README.md, THAI_SQLITE_PROGRESS.md, tests/test_thai_refill.py, tests/test_thai_sqlite_store.py, THAI_REFILL_PROGRESS.md. Kho thai_addresses.sqlite3 được append theo yêu cầu. Không sửa extension, native host hoặc cấu hình Operator.
TESTS_ADDED = 12 test refill và 1 test BAT Windows, thêm 1 test native receipt/replay sau refill có trần. Có kiểm tra đủ 77 tỉnh, chỉ nạp phần thiếu, no-op, bảo toàn tỉnh trên mục tiêu, trần khi 4 producer đồng thời, rollback, interruption/resume, consumer lấy trong lúc nạp, consumer liên tục làm thiếu, schema sai, target sai, exit code, BAT chạy từ thư mục khác có dấu/khoảng trắng.
TEST_COMMANDS = python -X utf8 -m unittest discover -s tests -p test_thai_refill.py -v; python -X utf8 -m unittest discover -s tests -p test_thai_refill.py -k batch_launcher -v; python -X utf8 -m unittest discover -s tests -p test_thai_sqlite_store.py -v; python -X utf8 -m unittest discover -s tests -p test_thai_v17_nationwide.py -v; python -X utf8 -m py_compile thai_address_store.py refill_thai_addresses.py tests/test_thai_refill.py tests/test_thai_sqlite_store.py.
TEST_RESULTS = 12 refill PASS (247.331s), 1 BAT PASS (0.248s), 13 SQLite/native PASS (24.389s), 6 V17 PASS (27.276s). Tổng 32 PASS / 0 FAIL / 0 SKIP trên các lượt cuối. Python compile PASS. Test BAT ban đầu so sánh chuỗi đường dẫn 8.3 với đường dẫn dài nên false negative, đã đổi oracle sang samefile/resolve và chạy lại PASS. Bản chạy lọc BAT cũ bị dừng do class fixture nặng, đã tách launcher thành class riêng.
LIVE_RESULTS = 115.500 bộ khả dụng. 77/77 tỉnh có đúng 1.500 bộ. 19.239 dòng address cũ và 761 receipt giữ nguyên toàn bộ cột theo SQL EXCEPT với backup. Không có record ID/hash trong cả addresses và receipts. integrity_check = ok, foreign_key_check không có lỗi. Chạy BAT lần hai exit 0, thêm 0 bộ.
SNAPSHOT = work/thai-refill-20261227-133502/before gồm ba source/doc cũ và SQLite backup nhất quán.
LIVE_BASELINE = 19.239 bộ còn lại, 761 receipt, 77 tỉnh. Mục tiêu 115.500 bộ khả dụng nếu không có consumer.
REMAINING_TASKS = Không còn trong yêu cầu bổ sung kho và file BAT.
KNOWN_LIMITATIONS = Kiểm tra số lượng cuối là một snapshot. Consumer có thể tiếp tục lấy sau đó. Nếu nhiều consumer lấy liên tục, công cụ báo chưa đủ sau 3 vòng thay vì chạy vô hạn. Dữ liệu là tổng hợp V17.
BLOCKERS = Không có.
DIFF_REVIEW = Đã review implementation, test, BAT và tài liệu so với snapshot. Không có whitespace lỗi. AST và py_compile PASS. Test baseline được phục hồi bằng cách loại đúng method mới đã thêm, chi tiết ở snapshot-notes.json. Các source production được snapshot trước sửa.
EVIDENCE = work/thai-refill-20261227-133502/{before.json,review.diff,source-hashes.json,refill-live.log,verification.json,refill-rerun.log,verify_refill.py}.
NEXT_EXACT_ACTION = Không cần chạy thêm ở lượt này. Khi đã dùng bớt dữ liệu, bấm Bo_sung_moi_tinh_1500_bo.bat ở thư mục Uzbekistan để tự tính phần thiếu và nạp tiếp. Nếu consumer làm thiếu sau 3 vòng, tạm dừng batch rồi chạy lại BAT.
