'use strict';
const el = id => document.getElementById(id);
// Opening the action popup grants activeTab for its original tab. Record
// only the tab ID, not its URL or content; injection falls back if no grant.
const originalTab = chrome.tabs.query({active:true,currentWindow:true})
  .then(tabs => ({id:tabs[0]?.id ?? null, incognito:tabs[0]?.incognito===true})).catch(() => null);
let state, editing = null, busy = false, refreshPending = false, confirmRemove = false;
let originalTabKnown = false, originalIncognito = false, latestRankNotice = 0, rankNoticeTimer, extRevoking = false;
void originalTab.then(tab => {
  originalTabKnown = !!tab && Number.isInteger(tab.id);
  originalIncognito = tab?.incognito === true || chrome.extension?.inIncognitoContext === true;
  if (state) renderBridge();
});
const activeKey = () => state?.active && Noi.key(state.active);
const send = msg => chrome.runtime.sendMessage(msg);
const toList = () => {
  el('editor').hidden = true;
  el('saved').hidden = false;
  editing = null;
};

function notice(message) {
  el('notice').textContent = message || '';
  el('notice').hidden = !message;
}
function updateAuth() {
  const scheme = el('scheme').value;
  el('auth').textContent = scheme.startsWith('socks')
    ? 'SOCKS trên Chromium không hỗ trợ tên đăng nhập và mật khẩu.'
    : 'Nếu proxy cần đăng nhập, hãy dùng hộp thoại của trình duyệt khi được hỏi.';
}
function resetDelete() {
  confirmRemove = false;
  el('remove').textContent = 'Xóa proxy này';
}
function edit(entry) {
  editing = entry ? Noi.key(entry) : null;
  resetDelete();
  el('saved').hidden = true;
  el('editor').hidden = false;
  el('editor-title').textContent = entry ? 'Sửa proxy' : 'Thêm proxy';
  el('scheme').value = entry?.scheme || 'http';
  el('address').value = entry ? Noi.address(entry) : '';
  el('name').value = entry?.name || '';
  el('cancel').hidden = !state.entries.length;
  el('remove').hidden = !entry;
  el('save-only').textContent = entry ? 'Lưu' : 'Chỉ lưu';
  updateAuth();
}

function renderStatus() {
  const own = state.control === Noi.OWN;
  const active = state.active;
  const entry = active && state.entries.find(x => Noi.key(x) === activeKey());
  const release = el('release');
  let flag, current, detail, mode;
  if (own && active) {
    mode = 'on';
    flag = 'ĐÃ ĐẶT PROXY';
    current = entry?.name || Noi.address(active);
    detail = Noi.proto(active) + ' · ' + (entry?.name ? Noi.address(active) : 'Chưa kiểm tra kết nối');
  } else if (state.control === Noi.EMPTY) {
    mode = 'trial';
    flag = 'ORBITA • CHƯA RÕ QUYỀN';
    current = 'Chưa xác nhận proxy';
    detail = 'Bấm Dùng hoặc Lưu và bật để thử đặt và kiểm tra lại.';
  } else if (state.control === Noi.FREE) {
    mode = 'off';
    flag = 'NỐI ĐANG TẮT';
    current = 'Theo trình duyệt';
    detail = 'Dùng cấu hình gốc của profile.';
  } else {
    mode = 'warn';
    flag = 'CẦN KIỂM TRA';
    current = own ? 'Không rõ địa chỉ' : state.control === Noi.UNKNOWN ? 'Chưa rõ quyền' : 'Không có quyền đổi';
    detail = own ? 'Tắt và chọn lại một proxy đã lưu.' : Noi.lockedReason(state);
  }
  el('status').dataset.mode = mode;
  el('flag').textContent = flag;
  el('current').textContent = current;
  el('detail').textContent = detail;
  release.hidden = mode === 'off';
  release.querySelector('span').textContent = own ? 'Tắt' : 'Gỡ của Nối';
  release.title = 'Gỡ cài đặt của Nối, trả quyền quản lý về trình duyệt';
  el('route').hidden = !release.hidden;
}

function render() {
  renderStatus();
  renderBridge();
  renderRank();
  renderExternalRankResult();
  el('apply').disabled = !Noi.writable(state, true) || !!state.storageError;
  el('save-only').disabled = !!state.storageError;
  const active = activeKey();
  const list = el('list');
  list.replaceChildren();
  el('count').textContent = '(' + state.entries.length + ')';
  const ordered = state.entries.slice().sort((a,b) => Number(Noi.key(b) === active) - Number(Noi.key(a) === active));
  for (const item of ordered) {
    const row = el('row').content.firstElementChild.cloneNode(true);
    const id = Noi.key(item);
    const on = id === active;
    const name = item.name || Noi.address(item);
    row.querySelector('strong').textContent = name;
    row.querySelector('small').textContent = Noi.proto(item) + (item.name ? ' · ' + Noi.address(item) : '');
    row.querySelector('.item').title = name + ' · ' + id;
    const use = row.querySelector('.use');
    const change = row.querySelector('.edit');
    use.disabled = on || !Noi.writable(state, true);
    change.hidden = on;
    change.disabled = !Noi.canEdit(state);
    change.setAttribute('aria-label', 'Sửa ' + name);
    change.title = change.disabled ? 'Chưa thể sửa hoặc xóa khi quyền proxy bị khóa.' : 'Sửa hoặc xóa';
    change.addEventListener('click', () => { notice(); edit(item); el('address').focus(); });
    if (on) {
      row.classList.add('active');
      use.textContent = '✓ Đang dùng';
    } else {
      use.setAttribute('aria-label', 'Dùng ' + name);
      use.addEventListener('click', () => run({op:'use', id}));
    }
    list.append(row);
  }
}

async function run(msg) {
  if (busy) {
    if (msg.op === 'status') refreshPending = true;
    return;
  }
  busy = true;
  document.querySelector('main').inert = true;
  try {
    const first = !state;
    if (msg.op !== 'status') notice();
    const needsTab = msg.op==='use' || msg.op==='save' || msg.op.startsWith('rank');
    const paidGrant = msg.op==='allowExternalRank';
    const origin = needsTab || paidGrant ? await originalTab : null;
    if (paidGrant && (!origin || !Number.isInteger(origin.id) || origin.incognito ||
        chrome.extension?.inIncognitoContext)) {
      el('bridge-note').textContent = 'Mở Nối từ một tab thông thường để cấp quyền đo 30.';
      return;
    }
    const reply = await send({...msg,tabId:needsTab && !origin?.incognito ? origin?.id : null,fromIncognito:origin?.incognito===true});
    if (!reply?.state) throw Error('no state');
    state = reply.state;
    const done = !reply.error;
    if (first || (done && ['save', 'remove'].includes(msg.op))) {
      if (state.entries.length) toList(); else edit();
    }
    render();
    if (['allowOrbitaBridge', 'stopOrbitaBridge'].includes(msg.op)) {
      el('bridge-note').textContent = reply.error || (state.storageError
        ? 'Không xác nhận được quyền.' : state.orbitaBridgeEnabled
          ? 'Đã cho phép tiện ích gửi thử đổi khi Orbita chưa rõ quyền.'
          : 'Đã thu hồi quyền thử của bên gửi. Proxy hiện tại không thay đổi.');
    }
    if (msg.op === 'allowExternalRank') {
      el('bridge-note').textContent = reply.error || (state.storageError || state.externalRankEnabled !== true
        ? 'Chưa xác nhận được quyền đo 30.'
        : 'Đã cấp quyền cho ID này. Nối chưa gửi yêu cầu đo nào.');
    }
    if (['allowFetch', 'stopFetch'].includes(msg.op)) {
      el('bridge-note').textContent = reply.error || (state.storageError
        ? 'Không xác nhận được quyền.' : state.fetchEnabled
          ? 'Đã cho phép lấy và áp dụng proxy Cliproxy cho cả profile.' : 'Đã tắt quyền lấy và áp dụng từ Cliproxy.');
    }
    if (['trust', 'revoke'].includes(msg.op)) {
      el('bridge-note').textContent = reply.error || (msg.op === 'trust' && state.trustedId === msg.id
        ? 'Đã cấp quyền. Dùng đúng tên proxy trong lệnh gửi.' : msg.op === 'revoke' && !state.storageError && !state.trustedId
          ? 'Đã ngắt kết nối. Proxy hiện tại không thay đổi.' : 'Chưa xác nhận được quyền.');
    }
    if (state.storageError) notice('Không đọc được danh sách. Kiểm tra quyền lưu của tiện ích.');
    else if (reply.error || reply.warning) notice(reply.error || reply.warning);
  } catch {
    notice('Không đọc được trạng thái. Mở lại Nối và kiểm tra quyền proxy trong profile.');
    el('status').dataset.mode = 'warn';
    el('flag').textContent = 'CẦN KIỂM TRA';
    el('current').textContent = 'Chưa rõ cấu hình';
    el('detail').textContent = 'Không xác nhận được thay đổi.';
  } finally {
    busy = false;
    document.querySelector('main').inert = false;
    if (refreshPending) { refreshPending = false; run({op:'status'}); }
  }
}

function save(apply) {
  if (apply && el('apply').disabled) return;
  let data;
  try {
    data = Noi.parse(el('address').value, el('scheme').value, el('name').value);
  } catch (error) {
    notice(error.message);
    el('address').focus();
    return;
  }
  run({op:'save', id:editing, apply, scheme:data.scheme, address:Noi.address(data), name:data.name});
}

el('address').addEventListener('input', () => {
  const m = el('address').value.trim().match(/^(https?|socks[45]):\/\/(.+)$/i);
  if (m) {
    el('scheme').value = m[1].toLowerCase();
    el('address').value = m[2];
    updateAuth();
  }
});
el('editor').addEventListener('input', () => {notice(); resetDelete();});
el('editor').addEventListener('submit', e => { e.preventDefault(); save(true); });
el('save-only').addEventListener('click', () => save(false));
el('scheme').addEventListener('change', updateAuth);
el('add').addEventListener('click', () => {notice(); edit(); el('address').focus();});
el('cancel').addEventListener('click', () => {notice(); toList();});
el('allow-orbita-bridge').addEventListener('click', () => {
  if (state?.trustedId) run({op:'allowOrbitaBridge', id:state.trustedId});
});
el('stop-orbita-bridge').addEventListener('click', () => run({op:'stopOrbitaBridge'}));
el('release').addEventListener('click', () => run({op:'release'}));
el('remove').addEventListener('click', () => {
  if (confirmRemove) return run({op:'remove', id:editing});
  confirmRemove = true;
  el('remove').textContent = 'Nhấn lần nữa để xác nhận xóa';
});
chrome.proxy?.settings?.onChange?.addListener(() => run({op:'status'}));
chrome.storage?.onChanged?.addListener((diff, area) => {
  if (area === 'local' && (diff.entries || diff.trustedId || diff.fetchId || diff.orbitaBridgeId || diff.orbitaOptIn)) run({op:'status'});
  // Do not copy data from session storage into the popup. Request only the
  // worker's sanitized snapshot, never a paid dispatch or enrollment.
  if (area === 'session' && (diff.noiExternalRankGrant || diff.noiRankJob)) run({op:'status'});
});

function renderExternalRankResult() {
  const result = el('external-rank-result');
  const job = state?.rank?.job;
  const now = Date.now(), age = now - job?.doneAt;
  const eligible = job?.external === true && job.phase === 'applied' &&
    Number.isSafeInteger(job.doneAt) && age >= 0 && age < 6000;
  if (!eligible) {
    if (rankNoticeTimer) clearTimeout(rankNoticeTimer);
    latestRankNotice = 0;
    result.hidden = true;
    result.textContent = '';
    return;
  }
  if (latestRankNotice === job.doneAt) return;
  if (rankNoticeTimer) clearTimeout(rankNoticeTimer);
  latestRankNotice = job.doneAt;
  result.textContent = 'Đã lấy và áp dụng proxy cho profile này.';
  result.hidden = false;
  rankNoticeTimer = setTimeout(() => {
    if (latestRankNotice === job.doneAt) {
      result.hidden = true;
      result.textContent = '';
    }
  }, 6000 - age);
}

function renderBridge() {
  const linked = !!state.trustedId;
  el('link-state').textContent = state.storageError ? 'Chưa rõ' : linked ? 'Đã bật' : 'Tắt';
  el('link-state').classList.toggle('linked', linked);
  el('sender').readOnly = linked;
  if (linked) el('sender').value = state.trustedId;
  el('allow').hidden = linked;
  el('allow').disabled = !!state.storageError;
  el('revoke').hidden = !linked && !state.storageError;
  el('fetch-access').hidden = !linked;
  el('allow-fetch').hidden = !!state.fetchEnabled;
  el('stop-fetch').hidden = !state.fetchEnabled;
  const externalEnabled = state.externalRankEnabled === true, bridgeTrial = !!state.orbitaBridgeEnabled;
  const needExactTrial = state.control === Noi.EMPTY && state.externalRankTrialEnabled !== true;
  el('external-rank-access').hidden = !linked;
  el('allow-external-rank').hidden = externalEnabled;
  el('allow-external-rank').disabled = !linked || !!state.storageError || !originalTabKnown || originalIncognito || extRevoking;
  el('stop-external-rank').hidden = !externalEnabled;
  el('stop-external-rank').disabled = !!state.storageError || extRevoking;
  const externalState = el('external-rank-state');
  const label = state.storageError ? 'Chưa xác nhận được quyền.' : extRevoking ? 'Đang thu hồi quyền…'
    : originalIncognito ? 'Chỉ cấp quyền trong cửa sổ thông thường.'
    : externalEnabled && needExactTrial ? 'Orbita chưa báo quyền proxy. Xác nhận quyền thử cho ID này ở trên để tiện ích có thể gửi lượt đo.'
    : externalEnabled ? 'Đang cho phép trong phiên Orbita này. Đóng trình duyệt sẽ tự hết quyền.'
      : 'Chưa cấp quyền. Kết nối tự động với app Windows không cần quyền này.';
  if (externalState.textContent !== label) externalState.textContent = label;
  el('orbita-bridge').hidden = !linked || (state.control !== Noi.EMPTY && !bridgeTrial);
  el('allow-orbita-bridge').hidden = bridgeTrial && !needExactTrial;
  el('allow-orbita-bridge').textContent = bridgeTrial && needExactTrial ? 'Xác nhận quyền thử cho đúng ID này' : 'Cho phép lệnh gửi thử trên Orbita';
  el('stop-orbita-bridge').hidden = !bridgeTrial;
}
el('receiver').value = chrome.runtime.id;
el('receiver').addEventListener('click', () => el('receiver').select());
el('allow').addEventListener('click', () => {
  const id = el('sender').value.trim();
  if (!/^[a-p]{32}$/.test(id) || id === chrome.runtime.id) {
    el('bridge-note').textContent = 'Nhập ID của tiện ích khác: 32 chữ thường từ a đến p.';
    el('sender').focus();
    return;
  }
  run({op:'trust', id});
});
el('revoke').addEventListener('click', () => {
  el('sender').value = '';
  run({op:'revoke'});
});
el('allow-fetch').addEventListener('click', async () => {
  const id = state?.trustedId;
  if (!id || busy) return;
  try {
    const ok = await chrome.permissions.request({origins: ['https://api.cliproxy.io/*']});
    if (ok && state?.trustedId === id && !busy) {
      el('grant').hidden = true;
      el('fetch').hidden = el('ungrant').hidden = false;
      await run({op:'allowFetch', id});
    } else el('bridge-note').textContent = 'Chưa cấp quyền. Kiểm tra lại ID và quyền API.';
  } catch { el('bridge-note').textContent = 'Không thể xin quyền API Cliproxy.'; }
});
el('stop-fetch').addEventListener('click', () => run({op:'stopFetch'}));
el('allow-external-rank').addEventListener('click', () => {
  if (state?.trustedId && !el('allow-external-rank').disabled && !busy)
    void run({op:'allowExternalRank',id:state.trustedId});
});
el('stop-external-rank').addEventListener('click', async () => {
  if (extRevoking || state?.externalRankEnabled !== true || el('stop-external-rank').disabled) return;
  extRevoking = true;
  renderBridge();
  try {
    // Let the worker invalidate the grant immediately, even while a
    // read-only popup status is waiting. Render from a new snapshot after.
    const reply = await send({op:'stopExternalRank'});
    el('bridge-note').textContent = reply?.error || (reply?.state && !reply.state.storageError && reply.state.externalRankEnabled === false
      ? 'Đã thu hồi quyền đo 30. Proxy đã đặt không thay đổi.'
      : 'Chưa xác nhận được việc thu hồi quyền đo 30.');
  } catch {
    el('bridge-note').textContent = 'Chưa xác nhận được việc thu hồi quyền đo 30.';
  } finally {
    extRevoking = false;
    void run({op:'status'});
  }
});
el('bridge').addEventListener('toggle', () => {
  if (el('bridge').open) el('bridge').scrollIntoView({block:'nearest'});
});
setupRankUi();
run({op:'status'});
