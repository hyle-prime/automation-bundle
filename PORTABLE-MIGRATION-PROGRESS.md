# Bàn giao chuẩn bị chuyển bộ công cụ sang máy Windows khác

## CURRENT_PHASE

Chuẩn bị bộ tải, bộ cài và công cụ snapshot offline. Đây là công việc đóng gói/chuyển máy. Không thay đổi trạng thái các finding của roadmap Auto Create.

## PHASE_STATUS

BLOCKED_STORAGE_FOR_OFFLINE_CAPTURE. Batch đã dừng, bộ tải/cài và công cụ chuyển dữ liệu đã qua test offline. Chưa xác nhận dùng được toàn bộ hệ thống trên máy mới.

## Yêu cầu mới nhất của chủ sở hữu

Loại GPM khỏi phần đưa lên và chuyển máy. Dữ liệu GPM gốc trên máy nguồn phải được giữ nguyên.

Đã bỏ các root GPM trong source-plan, mapping và danh sách pending. Đã bỏ 22 file snapshot riêng của GPM khỏi Git index bằng thao tác cached, thêm ignore để tránh đưa lại vào gói. Chưa xóa lịch sử Git. Các module tích hợp GPM đang được mã nguồn Operator tham chiếu vẫn giữ nguyên để bảo toàn build, không thực hiện một đợt gỡ tính năng GPM khỏi ứng dụng.

## ROOT_CAUSES

- Entry point cài máy mới trước đây gắn với gói state Release lịch sử, không đại diện cho toàn bộ state hiện tại.
- Source ZIP có thể chứa Git LFS pointer, chưa đủ để chạy ứng dụng.
- Dữ liệu live của nhiều process cần được chụp theo nhóm trong cửa sổ offline.
- Ciphertext DPAPI/safeStorage không chứng minh phục hồi được trên tài khoản Windows khác.
- Nối/Companion có ràng buộc release/identity cần provision hợp lệ cho đích.

## INVARIANTS

- Không stop/kill batch, không sửa runtime state của máy nguồn.
- Không reset worktree hoặc force-push.
- Capture kiểm tra writer, hash toàn nhóm trước/sau và bản copy, không ghép snapshot khác thời điểm.
- Capture/stage chỉ tạo thư mục đích mới. Stage không kích hoạt owner, lock, PID, Registry hoặc batch cũ.
- Không bỏ kiểm tra chữ ký hoặc sửa pin Nối để ép chạy trên đích.
- GPM không thuộc phạm vi dữ liệu/cài đặt của gói mới.

## COMPLETED_CHANGES

- Bộ bootstrap tải Git/Git LFS và checkout đầy đủ, cập nhật fast-forward với kiểm tra worktree.
- Bộ cài tools có preflight, kiểm tra LFS, chuẩn bị runtimes/dependencies, typecheck, build và hai native helper có source.
- Dùng virtual environment tại đường dẫn mà start.ps1 hiện có tìm kiếm.
- Entry point INSTALL-ON-NEW-MACHINE.cmd trỏ sang luồng mới, không tự nhập state Release cũ.
- Công cụ transfer.py hỗ trợ check-source, capture, verify và stage. Receipt kiểm tra manifest và payload, stage ghi rõ chưa activate.
- Tài liệu tiếng Việt mô tả phần chuẩn bị được, phần chưa kiểm chứng và giới hạn phục hồi.
- GPM đã được loại khỏi plan, preflight process, guide cài mới và các metadata dữ liệu riêng. Metadata loại 25 dòng manifest, 25 entry review, 3 entry pending. Hai entry bổ sung là ledger GPM và backup settings GPM nằm trong root Operator. Plan loại tên file/thư mục khớp *gpm* không phân biệt hoa thường ở mọi component. Số tổng review lịch sử được giữ kèm chú thích phạm vi.

## FILES_CHANGED

- DOWNLOAD-ON-NEW-MACHINE.cmd, CHECK-NEW-MACHINE.cmd, INSTALL-TOOLS.cmd, INSTALL-ON-NEW-MACHINE.cmd.
- scripts/download-bundle.ps1.
- scripts/portable/install-tools.ps1, Prerequisites.Common.ps1, source-plan.json, transfer.py.
- scripts/portable/test_transfer.py và portable-tools.tests.ps1.
- README.md, NEW-MACHINE-SETUP.md, CAI-DAT-TREN-MAY-MOI.txt và bản hướng dẫn legacy được giữ riêng.
- .gitignore và gologin-ui-automation/docs/workspace-sync metadata.
- Bỏ tracking gologin-ui-automation/private-data/gpm-settings, giữ nguyên dữ liệu gốc.

## TESTS_ADDED

Capture/verify/stage với fixture riêng, writer đang chạy, writer restart, source đổi/thêm/xóa file, path traversal, trùng path khác hoa thường, thiếu root/file, payload/receipt sai, output đã tồn tại, exclusions, Unicode và ciphertext nguyên bản. Kiểm tra GPM đã được loại khỏi plan và không chặn transfer.

PowerShell có syntax/static checks, kiểm tra hàm prerequisite khớp bản gốc, executable preflight với fixture/mocked Git, LFS pointer, sparse checkout, Git enumeration lỗi, file thiếu và phiên bản Node.

## TEST_COMMANDS

Chạy từ root checkout.

```powershell
python -B -X utf8 -m unittest discover -s scripts/portable -p test_transfer.py -v
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/portable/portable-tools.tests.ps1
git diff --check
git diff --cached --check
```

## TEST_RESULTS

Kết quả cuối đạt Python 45 PASS / 0 FAIL / 0 SKIP, PowerShell 24 PASS / 0 FAIL / 0 SKIP. Tổng 69 PASS / 0 FAIL / 0 SKIP. Kiểm tra trực tiếp pending/review/manifest, Git index và ignore của ledger GPM đều PASS. Targeted Git diff check và cached diff check đều PASS. Chưa chạy bộ cài thật trên máy nguồn đang hoạt động, chưa có clean-machine test.

## REMAINING_TASKS

- Có vị trí lưu đủ dung lượng rồi đóng bình thường writer và chụp nhóm live data trong cửa sổ offline.
- Kiểm kê input/config ngoài source-plan, xác định document bridge thực tế nếu cần dùng.
- Xác định máy/tài khoản/đường dẫn đích và thực hiện provision Nối hợp lệ.
- Chạy install, restore review, host registration và smoke test trên máy đích.
- Đối chiếu receipt xuất bản ngoài repo hoặc HEAD với origin/main để xác nhận trạng thái đồng bộ mới nhất.

## KNOWN_LIMITATIONS

- Test fixture không thay thế cài mới và chạy thật trên máy đích.
- Process inspection và hash không thay thế việc duy trì cửa sổ không writer. --confirm-offline là xác nhận điều kiện đó.
- Checksum không phải kiểm tra ngữ nghĩa SQLite/LevelDB và không chứng minh khả năng giải mã trên đích.
- Chưa tự import Registry, activate snapshot hoặc di chuyển cấu hình nằm ngoài các root đã liệt kê.
- Bản GPM ở commit/Release lịch sử chưa được xóa. Không viết lại lịch sử trong công việc này.
- Mã nguồn tích hợp GPM của Operator vẫn còn, độc lập với việc loại payload GPM khỏi gói chuyển máy.

## BLOCKERS

Chủ sở hữu xác nhận batch đã dừng. Kiểm tra thực tế registry mode=stopped. Máy hiện chỉ có ổ C, còn khoảng 701.214.720 byte trống. Enumeration các root còn lại sau khi loại GPM ghi nhận 43.588.227.861 byte, khoảng 40,59 GiB, chưa tính overhead. Không thể tạo bản copy đầy đủ trên ổ hiện tại. Operator phát triển, Nối desktop/native host và GoLogin Desktop còn mở. Chưa đóng/kill process, chưa xóa dữ liệu hoặc tạo snapshot thiếu.

Root document bridge theo plan vẫn không tồn tại. Các thư mục tìm thấy trong Documents/Codex là ứng viên lịch sử/browser work, chưa xác minh là root nguồn đang dùng. Không tự chọn một ứng viên thay cho source đã cấu hình. Máy/tài khoản đích và provision Nối chưa được kiểm chứng.

## NEXT_EXACT_ACTION

Khi có một ổ/thư mục đích đủ chỗ (dữ liệu hiện khoảng 43,59 GB, nên chuẩn bị tối thiểu khoảng 50 GB trống), kiểm tra lại source-plan.json và transfer.py check-source. Đóng bình thường các ứng dụng ghi dữ liệu trong cửa sổ offline, kiểm tra lại process/registry, rồi chạy capture --confirm-offline vào thư mục mới ngoài root nguồn và repo. Sau đó verify cùng COPY-VERIFIED.json. Không ghép snapshot khác lần, không activate owner/lock/PID trên nguồn. Xem scripts/portable/source-readiness.json cho số liệu gần nhất.

## Checkpoint loại GPM

Đã bỏ tracking 22 file payload GPM local ở lượt trước. Dữ liệu GPM gốc không bị xóa. Các entry GPM riêng và hai file dữ liệu GPM trong root Operator đã được loại khỏi metadata. Source-plan áp dụng exclude_name_patterns ở cấp tên file/thư mục. Các module tích hợp GPM trong mã nguồn Operator vẫn giữ nguyên. Git diff có giới hạn đã hoàn tất thành công, thay cho lần diff toàn worktree bị dừng do chậm. Không can thiệp batch nguồn.

Phạm vi thay đổi loại GPM đã được kiểm tra, gồm 22 deletion cached, policy loại tên GPM trong plan, cập nhật metadata và ba regression test bổ sung. Thông tin chưa commit/push thuộc checkpoint trước. Xem lịch sử Git và receipt ở LOCALAPPDATA/AutomationBundle-Migration để biết lần xuất bản mới nhất. Lịch sử Git và Release cũ không bị viết lại. Không xóa module mã nguồn đang được Operator tham chiếu.

## Checkpoint sau khi batch dừng

Đã thêm preflight dung lượng đích cho capture và stage, cùng bốn regression test cho ổ đích chưa sẵn sàng, thiếu chỗ, giữ nguyên nguồn và đường dẫn đích chưa tồn tại. Đã sửa assertion test GPM dùng đúng thư mục files và kiểm tra file hợp lệ vẫn được copy. Đã loại 22 dòng .gitattributes dành riêng cho payload GPM bị bỏ tracking. Không sửa code runtime Operator hoặc cơ chế xác thực Nối. Bộ Python đạt 45 PASS, PowerShell đạt 24 PASS, không FAIL/SKIP. Dung lượng được đo bằng metadata, chưa hash lại toàn bộ 43,59 GB vì không thể chụp trên ổ hiện tại. Đang hoàn tất commit/push phần công cụ và metadata đã review, không đưa snapshot live mới lên repo.

## Publication verification

Bộ công cụ và metadata được kiểm tra trước commit. Lần xuất bản chỉ gồm các thay đổi của luồng cài đặt, chuyển dữ liệu và loại GPM, không chứa snapshot live mới. Receipt xác minh HEAD với origin/main sẽ được ghi ngoài repo tại %LOCALAPPDATA%/AutomationBundle-Migration/publish-receipt.json sau push thành công. Cần kiểm tra receipt hoặc remote trước khi khẳng định đã xuất bản.

Đã xác minh lại GitHub repo private và default branch main bằng API có xác thực. Workspace checkout hiện sparse nên staging dùng git add --sparse với danh sách file cụ thể, không disable sparse hoặc hydrate thêm payload trên ổ C thiếu chỗ. Test từ chối ổ đích chưa tồn tại ngăn vòng lặp vô hạn khi ổ ngoài chưa được gắn.

Đã sửa một dòng trắng cuối file Prerequisites.Common.ps1 do git diff --cached --check phát hiện. Không thay đổi logic prerequisite. Chạy lại toàn bộ test công cụ và cached diff trước khi commit. Không chạy typecheck/build runtime Operator trong lượt đóng gói này vì không sửa runtime và ổ C thiếu chỗ.

Lưu ý sparse checkout khi review việc loại GPM. File payload cũ có thể không hiện diện trong checkout này. Không dùng sự tồn tại ở clone để kết luận file nguồn bị xóa. Lượt này chỉ bỏ tracking payload GPM và sửa metadata/công cụ trong clone, không chạy thao tác xóa dữ liệu ở các root nguồn.
