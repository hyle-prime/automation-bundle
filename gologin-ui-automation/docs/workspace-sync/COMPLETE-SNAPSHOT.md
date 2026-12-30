# Hoàn tất dữ liệu live còn thiếu

Đây là danh sách 723 mục cũ đã được rà lại bằng metadata/manifest, không phải danh sách đầy đủ mọi dữ liệu live. `pending-review.json` giữ quyết định và bằng chứng cho từng mục; `snapshot-groups.json` liệt kê thành viên và bước hoàn tất từng nhóm. Không suy ra machine-bound từ đuôi file hoặc thư mục.

1. Không dừng batch đang chạy. Khi batch tự hoàn tất, người dùng chủ động tạo checkpoint không còn writer cho các ứng dụng liên quan. Trong lúc chờ, có thể dùng snapshot volume do người dùng cho phép, nhưng chỉ được ghi là crash-consistent; chưa chứng minh nhất quán giao dịch ứng dụng.
2. Liệt kê lại toàn bộ root của từng nhóm trong roots.json, bao gồm file mới phát sinh; không chỉ lấy các thành viên từng được kiểm kê. Với nhóm automation-session, lấy runtime registry/control/assignment/history/cleanup cùng input/output/events của Uzbekistan và các công cụ phụ thuộc tại cùng checkpoint.
3. Copy sang thư mục snapshot có thời điểm/ID riêng; không sửa dữ liệu nguồn. Giữ đủ SQLite DB/WAL/SHM/journal và LevelDB CURRENT/MANIFEST/SST/LDB/logs của cùng thời điểm. Giữ Local State cùng Cookies/storage tương ứng. Không dùng LOCK/PID cũ làm trạng thái phục hồi đang chạy.
4. Đối chiếu tập file và size/mtime/SHA256 trước-sau cho toàn nhóm. Nếu khác, lấy lại toàn nhóm ở checkpoint mới; không trộn file của hai lần. Kiểm tra SQLite/LevelDB trên bản sao bằng công cụ phù hợp trước khi xác nhận restore-ready.
5. Giữ ciphertext/opaque archives đúng byte. Những file đã upload riêng không được coi là snapshot live đầy đủ; ghép với profile/identity cùng checkpoint trước khi thử phục hồi. Không yêu cầu giải mã để upload; khả năng phục hồi trên máy khác chưa được kiểm chứng.
6. Stage allowlist snapshot, dùng Git LFS cho file lớn, push không force; fetch/clone từ remote rồi xác nhận raw SHA256 và Git LFS fsck trước khi cập nhật pending. Root document-bridge vắng mặt cần xác định đường dẫn thực hoặc backup; bảy Sentry session cũ không còn tồn tại cần backup lịch sử nếu muốn giữ chẩn đoán.

GPM đã được loại khỏi phạm vi chuyển dữ liệu theo yêu cầu chủ sở hữu. Các số tổng ở trên mô tả lần review lịch sử. Danh sách hiện tại đã bỏ các entry GPM riêng biệt. Mã nguồn tích hợp đang được Operator sử dụng được giữ nguyên để bảo toàn build.
