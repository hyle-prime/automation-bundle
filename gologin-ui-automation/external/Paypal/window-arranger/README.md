# GoLogin/Orbita Window Arranger

Tool local bằng PowerShell WinForms để sắp xếp cửa sổ GoLogin/Orbita profile, rồi gửi `Ctrl+Shift+7` và `Ctrl+Shift+8` tới từng profile đã xếp.

## Mở tool bằng một cú click

Cách khuyên dùng:

```text
Open Window Arranger.vbs
```

Double-click file này để mở GUI, không cần gõ PowerShell. Nếu Windows chặn `.vbs`, dùng file:

```text
Open Window Arranger.bat
```

Lệnh chạy thủ công vẫn dùng được:

```powershell
powershell -ExecutionPolicy Bypass -STA -File .\arrange-orbita-gui.ps1
```

## Cách dùng nhanh

1. Mở các profile GoLogin/Orbita.
2. Mỗi profile mở tab PayPal signup, ví dụ `https://www.paypal.com/us/welcome/signup/` hoặc link signup của nước khác.
3. Reload tab PayPal sau khi reload extension.
4. Mở `Open Window Arranger.vbs`.
5. Giữ keyword mặc định `profile`, tool sẽ nhận các cửa sổ có title bắt đầu bằng `profile` dù phía sau là trang web nào.
6. Bấm `Scan Profiles` để kiểm tra danh sách.
7. Bấm `Arrange Only` nếu chỉ muốn xếp cửa sổ.
8. Bấm `Import Data` để gửi `Ctrl+Shift+7` tới từng profile.
9. Bấm `Start` để gửi `Ctrl+Shift+8` tới từng profile.

Mặc định tool dùng:

- 3 cột.
- Tối đa 6 cửa sổ trên màn hình chính.
- Các cửa sổ còn lại sang màn hình phụ.
- `Focus delay = 500ms`.
- `Hotkey delay = 1500ms`.
- `Import wait = 8000ms`.
- Verify foreground window trước khi gửi hotkey.

## Lưu ý hotkey

Extension dùng page-level hotkey, không dùng `chrome.commands`, để tránh profile đầu tiên consume nhầm dữ liệu của profile sau.

`Import Data` có thể chạy trên bất kỳ trang `http/https` nào trong profile. `Start` vẫn cần tab PayPal signup, ví dụ:

```text
profile 32 - Sign Up for a Personal Account | PayPal
```

Nếu profile đang ở `New Tab` hoặc trang nội bộ của browser, content script không chạy được. Mở một trang web `http/https` trước khi bấm `Import Data`.

## Import nhiều profile

Khi bấm `Import Data`, tool sẽ gửi `Ctrl+Shift+7` tới từng profile theo thứ tự danh sách. Sau mỗi profile, tool chờ 2 xác nhận rồi mới chuyển sang profile tiếp theo:

- `data.txt` đã giảm 15 dòng.
- Window title của đúng profile đó có marker `[IMPORT OK]`.

Cách này ổn định hơn delay cố định khi chạy nhiều profile cùng lúc, vì tool không chỉ nhìn file bị trừ dòng mà còn chờ extension xác nhận profile hiện tại đã nhận dữ liệu.

Nếu chạy 9 profile trở lên và máy/proxy chậm, tăng:

- `Import wait`: tăng lên `12000` hoặc `15000`.
- `Focus delay`: tăng lên `800` hoặc `1000` nếu hotkey đôi lúc không ăn.
- `Hotkey delay`: tăng lên `2000` hoặc `3000` nếu muốn chừa thêm thời gian sau mỗi lần import.

Nếu log báo `IMPORT_WAIT timeout`, nghĩa là profile đó chưa làm `data.txt` giảm 15 dòng trong thời gian chờ. Nếu log báo `IMPORT_ACK_WAIT timeout`, nghĩa là file đã bị trừ dòng nhưng extension chưa xác nhận `[IMPORT OK]` trên đúng profile đó. Khi gặp lỗi này, reload extension/profile rồi kiểm tra debug log trước khi retry.

## Debug

Tool ghi log tại:

```text
arranger-debug.log
```

Nếu cần kiểm tra window đang mở:

```powershell
powershell -ExecutionPolicy Bypass -File .\list-windows.ps1
powershell -ExecutionPolicy Bypass -File .\list-windows.ps1 -Keyword profile
powershell -ExecutionPolicy Bypass -File .\list-windows.ps1 -Keyword Orbita
```

Trong popup extension có `Refresh Debug Log`, `Copy Debug Log`, `Clear Debug Log`.

## An toàn

Tool không gọi GoLogin API, không cần token, không đọc nội dung browser, không click UI browser, không đóng cửa sổ, không kill process. Tool chỉ enumerate window, restore nếu bật, move/resize, focus cửa sổ đã filter, và gửi hotkey tới cửa sổ đã arrange.
