# Chuyển bộ công cụ sang máy Windows khác

## Phương án đã chọn

Chủ sở hữu đã chọn cài mới và bỏ qua snapshot cũ. Làm theo [CAI-MOI-TUNG-BUOC.md](CAI-MOI-TUNG-BUOC.md). Các mục capture/stage bên dưới dành cho trường hợp sau này cần chuyển dữ liệu. Chúng không phải điều kiện của luồng cài mới.

## Số liệu của phương án chuyển dữ liệu cũ

Các số liệu dung lượng trống dưới đây thuộc lần kiểm kê trước khi dọn cache. Chúng được giữ để tra cứu phương án chuyển dữ liệu. Luồng cài mới hiện tại không yêu cầu snapshot này.

**Chưa xác nhận có thể dùng ngay toàn bộ hệ thống trên máy mới.**

Bộ tải và bộ cài trong tài liệu này chuẩn bị checkout đầy đủ, dependencies và các helper có mã nguồn. Chúng không tự nhập dữ liệu từ Release lịch sử, không khởi chạy batch và không thay đổi cơ chế xác thực Nối.

Batch trên máy nguồn đã dừng và registry xác nhận mode=stopped. Tuy nhiên các ứng dụng writer vẫn mở. Dữ liệu cần chụp khoảng 43,59 GB trong khi ổ C chỉ còn khoảng 0,70 GB trống và chưa có ổ khác. Chưa tạo snapshot offline mới, chưa phục hồi state trên máy đích và chưa provision identity Nối cho tài khoản Windows đích. Kết quả kiểm thử công cụ chuyển dữ liệu được ghi trong `PORTABLE-MIGRATION-PROGRESS.md`.

## Tải trên máy mới

1. Đăng nhập GitHub bằng tài khoản có quyền đọc repo private `hyle-prime/Automation-Bundle`.
2. Tải source ZIP hoặc riêng `DOWNLOAD-ON-NEW-MACHINE.cmd` và `scripts/download-bundle.ps1`, giữ đúng cấu trúc thư mục.
3. Chạy `DOWNLOAD-ON-NEW-MACHINE.cmd`. Thư mục đích mặc định là `C:\AutomationBundle`. Có thể truyền `-Destination C:\AutomationBundleMoi`.
4. Nếu Git yêu cầu đăng nhập, hoàn tất qua Git Credential Manager. Không đưa token vào file, lệnh chia sẻ hoặc báo cáo.
5. Chờ Git và Git LFS tải, kiểm tra xong. Source ZIP chỉ dùng để lấy bootstrap script. Không dùng các LFS pointer trong ZIP làm binary hoặc dữ liệu thật.
6. Trong checkout đích, chạy `CHECK-NEW-MACHINE.cmd`, sau đó `INSTALL-TOOLS.cmd` khi sẵn sàng cài prerequisites và build. Entry point `INSTALL-ON-NEW-MACHINE.cmd` cũng trỏ đến bộ cài mới này.

Bộ tải chỉ cập nhật checkout cùng remote, sạch và có thể fast-forward. Nó từ chối worktree có thay đổi hoặc sparse checkout, không reset và không force-push.

## Phần bộ cài thực hiện

- Kiểm tra Windows x64, tracked files, Git LFS object và pointer chưa hydrate.
- Chuẩn bị Node.js, Python và GoLogin bằng các hàm prerequisite đã có của repo.
- Yêu cầu phiên bản Node tương thích build hiện tại và Python từ 3.11 để dùng NumPy 2.4.0. Nếu chọn sai Python, đặt `SAF_PYTHON_EXE` về interpreter phù hợp rồi chạy lại. Bộ cài không gỡ Python khác.
- Chạy `npm ci`, bảo đảm có Electron runtime, chuẩn bị Python virtual environment, cài requirements của registration và NumPy.
- Chạy typecheck và build UI của Operator.
- Biên dịch native helper Uzbekistan và Login Helper, ghi manifest với đường dẫn checkout đích.

Kết quả thành công của bước này là `TOOLS_BUILT_CONFIGURATION_PENDING`. Bộ cài không tự đăng ký native-host Registry, không khởi động Operator/Companion và không nhập state. Những bước này cần cấu hình và kiểm tra đích trước khi kích hoạt.

`scripts/install-on-new-machine.ps1` cũ vẫn được giữ để tham khảo hoặc phục hồi quy trình cũ. Script đó mặc định sử dụng Release lịch sử và không được coi là luồng chuyển toàn bộ state hiện tại.

## Phạm vi các thành phần

| Thành phần | Chuẩn bị được | Còn phải kiểm chứng trước khi dùng |
| --- | --- | --- |
| GoLogin Desktop | Cài từ nguồn của nhà cung cấp qua prerequisite đã có | Đăng nhập, phiên bản browser và profile |
| Operator | Dependencies, typecheck, UI build | Cấu hình tài khoản, đường dẫn, dữ liệu và recovery state |
| Login Helper | Mã extension, native helper và manifest đích | Đăng ký host, load extension và handshake |
| Uzbekistan | Mã extension, helper Python/C# | Đường dẫn dữ liệu, credentials, host registration và luồng thực tế |
| Card Results/chkrr | Mã server trong checkout | Dữ liệu mới nhất, port và thao tác start trên đích |
| Nối/Companion | Mã nguồn và tài liệu release/provision | Phát hành/provision hợp lệ cho máy và tài khoản đích |
| Document bridge | Có tham chiếu trong cấu hình và inventory | Chưa tìm thấy root nguồn được tham chiếu, cần xác định bản đang dùng |

## Chụp dữ liệu máy nguồn

Không dùng bản copy khi các writer vẫn đang hoạt động làm bằng chứng snapshot đồng nhất. Chờ batch kết thúc và đóng các ứng dụng/helper đang ghi dữ liệu bằng quy trình bình thường. Công cụ này không đóng hay kill process.

Xem `scripts/portable/source-plan.json` trước khi chụp. File liệt kê đường dẫn của máy nguồn hiện tại, các root bắt buộc/tùy chọn và những thư mục loại trừ. Không dùng nguyên đường dẫn nguồn đó cho một máy khác.

```powershell
python -B scripts/portable/transfer.py check-source --plan scripts/portable/source-plan.json
python -B scripts/portable/transfer.py capture --plan scripts/portable/source-plan.json --destination D:\PrivateTransfer\snapshot-001 --confirm-offline
python -B scripts/portable/transfer.py verify D:\PrivateTransfer\snapshot-001
```

`--confirm-offline` xác nhận bạn đã duy trì cửa sổ offline, không có writer tự khởi động lại trong suốt lần chụp. Công cụ kiểm tra registry/process, dung lượng đích ước tính, hash toàn nhóm trước/sau và hash bản copy. Kiểm tra dung lượng không đặt chỗ trước, nên dung lượng trống vẫn có thể thay đổi trong lúc chạy. Nó từ chối sửa file tại nguồn, từ chối snapshot chồng lên nguồn, từ chối reparse point và không ghi đè thư mục đích đã có.

Nếu lỗi, chụp lại toàn nhóm vào thư mục mới. Không ghép các file từ những lần chụp khác nhau. Chỉ snapshot có `COPY-VERIFIED.json` hợp lệ mới được stage.

Snapshot là dữ liệu riêng tư dạng plaintext cùng ciphertext nguyên bản. Giữ trên ổ đĩa được bảo vệ, kiểm soát quyền truy cập và phương thức chuyển. Không tự đưa vào Git hoặc dịch vụ chia sẻ. SHA-256 kiểm tra tính toàn vẹn, không chứng minh nguồn phát hành hay khả năng phục hồi ứng dụng.

Plan hiện bao phủ runtime/userdata của Operator, Companion, identity vault, Uzbekistan, Card Results, Link Pay, PayPal, Stripe, GoLogin đã xác định. Plan chưa chứng minh bao phủ mọi input tùy chỉnh nằm ngoài những root này. `.env.local`, tài khoản đầu vào và đường dẫn riêng ngoài plan phải được kiểm kê, bổ sung có chủ đích trước khi tuyên bố chuyển đủ.

## Kiểm tra và stage trên máy mới

```powershell
python -B scripts/portable/transfer.py verify D:\PrivateTransfer\snapshot-001
python -B scripts/portable/transfer.py stage D:\PrivateTransfer\snapshot-001 --destination C:\AutomationRestoreReview
```

Stage tạo một thư mục mới để kiểm tra. Nó không ghi vào AppData, không import Registry và không kích hoạt PID, lock, owner hay batch cũ. Marker `STAGED-NOT-ACTIVATED.json` ghi rõ trạng thái này.

Trước khi đưa dữ liệu vào ứng dụng, cần xác định mapping đường dẫn đích và dùng recovery/migration được ứng dụng hỗ trợ. Không mặc định những file chứa PID, owner, lock hoặc lease của máy cũ còn hiệu lực. SQLite/LevelDB cần kiểm tra bằng ứng dụng hoặc thư viện tương ứng. Công cụ này chỉ xác nhận bản copy ổn định và checksum.

## Identity Nối và dữ liệu gắn tài khoản Windows

Các dữ liệu dùng Windows DPAPI hoặc Electron safeStorage có thể gắn với tài khoản/máy nguồn. Giữ ciphertext không đồng nghĩa giải mã được trên đích.

Đọc tài liệu `gologin-ui-automation/release-support/Noi-Release-Staging-67aca65c/release-tools/provision/README.md` và tài liệu config cùng release. Cần xác định tài khoản Windows, đường dẫn cài và identity được phép trước khi dùng quy trình provision/phát hành hợp lệ. Không sửa pin đường dẫn, bỏ kiểm tra chữ ký hoặc chép identity cũ rồi coi là đã kích hoạt thành công.

## Điều kiện để xác nhận dùng được toàn bộ

- Snapshot offline mới đã được chụp, kiểm tra và đối chiếu đủ các root cần chuyển.
- Inputs/config ngoài plan đã được kiểm kê, chuyển qua phương thức bảo mật phù hợp.
- Đích đã build được, native hosts được đăng ký đúng và extension IDs/paths hợp lệ.
- Nối/Companion được provision hợp lệ cho đích, handshake và release identity đạt kiểm tra.
- Document bridge cần dùng đã được xác định, cài và kiểm tra.
- Chạy smoke test trên máy đích với dữ liệu thử, bao gồm restart, reconnect và recovery trước khi chạy batch thực.

Chưa đánh dấu các điều kiện này hoàn tất chỉ dựa vào test synthetic hoặc bản build trên máy nguồn.

## Phạm vi loại trừ theo yêu cầu chủ sở hữu

GPM không nằm trong bộ dữ liệu chuyển máy mới. Plan bỏ các root GPM riêng và loại tên file/thư mục chứa GPM không phân biệt hoa thường, gồm ledger và backup GPM trong root Operator. Không xóa dữ liệu máy nguồn. Mã tích hợp GPM mà Operator đang tham chiếu vẫn giữ nguyên để bảo toàn build. Không coi policy này là thao tác viết lại nội dung database/config dùng chung hoặc xóa lịch sử Git/Release.
