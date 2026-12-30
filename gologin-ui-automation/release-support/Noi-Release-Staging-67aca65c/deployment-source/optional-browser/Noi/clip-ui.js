// Network access is optional. Only #fetch may call the Cliproxy client.
'use strict';
(() => {
  const permission = {origins: ['https://api.cliproxy.io/*']};
  const button = el('fetch');
  const panel = el('clip-panel');
  const result = el('preview');
  const status = value => { el('clip-status').textContent = value; };
  const allowed = value => {
    el('grant').hidden = value;
    button.hidden = !value;
    el('ungrant').hidden = !value;
  };
  const lock = value => {
    panel.querySelectorAll('button, input, select').forEach(control => {control.disabled = value;});
  };
  const reset = () => { result.replaceChildren(); };
  panel.addEventListener('toggle', async () => {
    if (!panel.open) return;
    try { allowed(await chrome.permissions.contains(permission)); }
    catch { status('Trình duyệt không hỗ trợ quyền API tùy chọn.'); }
    panel.scrollIntoView({block:'nearest'});
  });
  el('clip-fields').addEventListener('input', () => {
    reset();
    status('Bấm Lấy danh sách khi đã kiểm tra các tùy chọn.');
  });
  el('grant').addEventListener('click', async () => {
    lock(true);
    try {
      const ok = await chrome.permissions.request(permission);
      allowed(ok);
      status(ok ? 'Đã cấp quyền. Chưa gửi yêu cầu tới Cliproxy.' : 'Chưa cấp quyền. Vẫn có thể nhập proxy thủ công.');
    } catch { status('Không thể cấp quyền API. Kiểm tra cài đặt của trình duyệt.'); }
    finally { lock(false); }
  });
  el('ungrant').addEventListener('click', async () => {
    lock(true);
    try {
      await chrome.permissions.remove(permission);
      const remains = await chrome.permissions.contains(permission);
      allowed(remains);
      reset();
      status(remains ? 'Không thể gỡ quyền API. Kiểm tra cài đặt tiện ích.' : 'Đã gỡ quyền API. Proxy đã lưu không thay đổi.');
    } catch { status('Không xác nhận được việc gỡ quyền API.'); }
    finally { lock(false); }
  });
  function present(list, scheme) {
    reset();
    if (!list.length) { status('Không tìm thấy proxy hợp lệ.'); return; }
    status('Chọn một địa chỉ để điền vào biểu mẫu. Chưa có thay đổi nào.');
    for (const address of list) {
      const row = document.createElement('div');
      row.className = 'row';
      const text = document.createElement('code');
      text.textContent = address;
      const use = document.createElement('button');
      use.type = 'button';
      use.className = 'use';
      use.textContent = 'Chọn';
      use.addEventListener('click', () => {
        if (!state || busy) return;
        notice();
        edit();
        el('address').value = address;
        el('scheme').value = scheme;
        updateAuth();
        panel.open = false;
        reset();
        status('Đã điền địa chỉ. Chưa lưu và chưa bật.');
        el('editor').scrollIntoView({block:'nearest'});
        el('name').focus();
      });
      row.append(text, use);
      result.append(row);
    }
    result.scrollIntoView({block:'nearest'});
  }
  button.addEventListener('click', async () => {
    const rawRegion = el('region').value.trim();
    const region = /^rand$/i.test(rawRegion) ? 'Rand' : rawRegion.toUpperCase();
    const num = Number(el('quantity').value);
    const minutes = el('duration').value;
    const time = minutes ? Number(minutes) : null;
    const scheme = el('clip-scheme').value;
    reset();
    if (!/^(Rand|[A-Z]{2})$/.test(region)) return status('Nhập Rand hoặc mã quốc gia gồm hai chữ cái.');
    if (!Number.isInteger(num) || num < 1 || num > 10) return status('Chọn số lượng từ 1 đến 10.');
    if (el('duration').validity.badInput || (time !== null && (!Number.isInteger(time) || time < 1 || time > 1440))) {
      return status('Để trống hoặc nhập từ 1 đến 1440 phút.');
    }
    lock(true);
    try {
      if (!(await chrome.permissions.contains(permission))) {
        allowed(false);
        status('Cần cấp quyền truy cập API Cliproxy.');
        return;
      }
      status('Đang lấy danh sách…');
      const list = await Cliproxy.fetchList({region, num, time});
      present(list, scheme);
    } catch (error) {
      // The client throws only fixed, local messages. Do not display a raw response.
      status(error?.name === 'CliproxyError' ? error.message : 'Không lấy được danh sách. Kiểm tra kết nối, hạn mức và IP được cho phép.');
    } finally { lock(false); }
  });
})();
