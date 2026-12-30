'use strict';
importScripts('model.js');
importScripts('cliproxy.js');
const provider = {origins: ['https://api.cliproxy.io/*']};
let fetchBusy = false, permissionEpoch = 0, routeEpoch = 0;

const scope = 'regular';
const settings = chrome.proxy.settings;
const isId = id => typeof id === 'string' && /^[a-p]{32}$/.test(id) && id !== chrome.runtime.id;
let jobs = Promise.resolve();
function queue(fn) {
  const next = jobs.then(fn, fn);
  jobs = next.catch(() => {});
  return next;
}

async function read() {
  const details = await settings.get({incognito: false});
  const control = Noi.classify(details);
  const state = {control, active: control === Noi.OWN ? Noi.active(details) : null};
  try {
    state.orbitaOptIn = (await chrome.storage.local.get('orbitaOptIn')).orbitaOptIn === true;
  } catch { state.orbitaOptIn = false; }
  return state;
}

async function snapshot() {
  const state = await read();
  try {
    const data = await chrome.storage.local.get(['entries', 'trustedId', 'fetchId']);
    state.entries = Noi.sanitize(data.entries);
    state.fetchEnabled = isId(data.trustedId) && data.fetchId === data.trustedId;
    state.trustedId = isId(data.trustedId) ? data.trustedId : '';
  } catch {
    state.entries = [];
    state.storageError = true;
  }
  return state;
}

async function refreshBadge(state) {
  const s = state || await read();
  const on = s.control === Noi.OWN;
  const badge = on && s.active ? 'ON' : s.control === Noi.EMPTY ? '?' : (on || !Noi.writable(s)) ? '!' : '';
  const title = badge === 'ON' ? 'Đã đặt proxy' : badge ? 'Kiểm tra cài đặt proxy' : 'Theo trình duyệt';
  await chrome.action.setBadgeBackgroundColor({color: badge === '!' ? '#994311' : '#066856'});
  await chrome.action.setBadgeText({text: badge});
  await chrome.action.setTitle({title: 'Nối • ' + title});
}
const refresh = () => { queue(() => refreshBadge()).catch(() => {}); };
settings.onChange.addListener(refresh);
chrome.runtime.onInstalled.addListener(refresh);
chrome.runtime.onStartup.addListener(refresh);

function failure(code, message) {
  return Object.assign(new Error(message), {code});
}

function notifyApplied() {
  // Best effort only. A blocked or unavailable OS notification must never
  // change the outcome of a successful proxy configuration or its ACK.
  try {
    chrome.notifications.create('noi.clip.applied', {
      type: 'basic', iconUrl: chrome.runtime.getURL('icon128.png'),
      title: 'Nối', message: 'Đã áp dụng proxy cho profile này.',
      silent: true, priority: 0
    }, () => { void chrome.runtime.lastError; });
  } catch { /* Notifications may be unavailable on a particular browser. */ }
}

async function enable(entry) {
  routeEpoch++;
  const state = await read();
  if (!Noi.writable(state)) throw failure('LOCKED', Noi.lockedReason(state));
  const {scheme, host, port} = entry;
  const value = {mode: 'fixed_servers', rules: {singleProxy: {scheme, host, port}}};
  try { await settings.set({value, scope}); }
  catch { throw failure('REJECTED', 'Trình duyệt từ chối proxy này. Kiểm tra giao thức, địa chỉ và quyền cài đặt.'); }
  const after = await read().catch(() => null);
  if (after?.active && Noi.key(after.active) === Noi.key(entry)) return;
  if (state.control === Noi.EMPTY) {
    // The user authorized a trial on a blank Orbita profile. On an
    // inconclusive write, clear only Nối's attempted setting. Do not write
    // 'direct' or restore an endpoint that the browser did not disclose.
    let restored;
    try {
      await settings.clear({scope});
      restored = await read();
    } catch { /* Do not claim cleanup succeeded. */ }
    throw failure('NOT_CONFIRMED', restored?.control === Noi.FREE
      ? 'Không xác nhận được cấu hình Orbita. Nối đã gỡ lần đặt thử.'
      : 'Không xác nhận được cấu hình Orbita hoặc kết quả gỡ lần đặt thử. Kiểm tra lại trước khi dùng.');
  }
  throw failure('NOT_CONFIRMED', 'Không xác nhận được cấu hình vừa đặt. Kiểm tra trạng thái hoặc trả quyền cho trình duyệt.');
}

async function change(msg) {
  if (msg.op === 'status') return;
  if (msg.op === 'allowOrbita') {
    if ((await read()).control !== Noi.EMPTY) throw Error('Chỉ bật chế độ thử khi Orbita trả trạng thái trống.');
    await chrome.storage.local.set({orbitaOptIn: true});
    return;
  }
  if (msg.op === 'stopOrbita') {
    routeEpoch++;
    await chrome.storage.local.remove('orbitaOptIn');
    return;
  }
  if (msg.op === 'trust') {
    if (!isId(msg.id)) throw Error('Dùng ID của tiện ích khác gồm 32 chữ thường từ a đến p.');
    permissionEpoch++;
    await chrome.storage.local.set({trustedId: msg.id, fetchId: ''});
    return;
  }
  if (msg.op === 'revoke') {
    permissionEpoch++;
    await chrome.storage.local.remove(['trustedId', 'fetchId']);
    return;
  }
  if (msg.op === 'allowFetch') {
    const data = await chrome.storage.local.get('trustedId');
    if (!isId(msg.id) || data.trustedId !== msg.id) throw Error('Kiểm tra lại ID của tiện ích gửi.');
    if (!await chrome.permissions.contains(provider)) throw Error('Cần cấp quyền API Cliproxy.');
    permissionEpoch++;
    await chrome.storage.local.set({fetchId: msg.id});
    return;
  }
  if (msg.op === 'stopFetch') {
    permissionEpoch++;
    await chrome.storage.local.remove('fetchId');
    return;
  }
  if (msg.op === 'release') {
    routeEpoch++;
    // Clear only this extension's value; never force a direct connection.
    await settings.clear({scope});
    const after = await read();
    if (after.control === Noi.OWN) throw Error('Chưa trả được quyền cho trình duyệt.');
    if (after.control === Noi.EMPTY || after.control === Noi.UNKNOWN) {
      return 'Đã yêu cầu gỡ cấu hình của Nối, nhưng Orbita chưa trả trạng thái xác nhận.';
    }
    if (!Noi.writable(after)) return 'Đã gỡ cấu hình của Nối. Cài đặt bên ngoài vẫn có hiệu lực.';
    return;
  }
  const state = await snapshot();
  if (state.storageError) throw Error('Không đọc được danh sách. Kiểm tra quyền lưu của tiện ích.');
  const list = state.entries;
  const index = list.findIndex(item => Noi.key(item) === msg.id);
  if (msg.id && index < 0) throw Error('Danh sách đã đổi. Mở lại tiện ích để cập nhật.');
  if (msg.op === 'use' && index >= 0) return enable(list[index]);

  if (index >= 0 && !Noi.canEdit(state)) {
    throw Error('Chưa thể sửa hoặc xóa khi cài đặt đang bị ghi đè. Hãy kiểm tra quyền proxy.');
  }
  if (index >= 0 && state.active && Noi.key(state.active) === msg.id) {
    throw Error('Hãy tắt hoặc đổi proxy trước khi sửa hay xóa mục đang dùng.');
  }
  if (msg.op === 'remove' && index >= 0) {
    list.splice(index, 1);
    await chrome.storage.local.set({entries: list});
    return;
  }
  if (msg.op !== 'save') throw Error('Thao tác không hợp lệ.');
  const entry = Noi.parse(msg.address, msg.scheme, msg.name);
  if (list.some((item, i) => i !== index && Noi.key(item) === Noi.key(entry))) {
    throw Error('Địa chỉ này đã có trong danh sách. Chọn mục đã lưu để dùng.');
  }
  if (index < 0) list.push(entry);
  else list[index] = entry;
  await chrome.storage.local.set({entries: list});
  if (msg.apply) {
    try {
      await enable(entry);
      if (msg.fromClip === true) notifyApplied();
    }
    catch (error) { return 'Đã lưu. ' + error.message; }
  }
}

chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL('popup.html')) return;
  queue(async () => {
    let warning, error;
    try { warning = await change(msg); }
    catch (e) { error = e.message || 'Không thực hiện được thao tác.'; }
    const state = await snapshot();
    await refreshBadge(state).catch(() => {});
    return {state, warning, error};
  }).then(respond, () => respond({error: 'Không đọc được cài đặt proxy của profile.'}));
  return true;
});


// No externally_connectable entry: Chrome does not expose this to websites.
// Only a saved proxy's exact, unique alias may be selected, never an endpoint.
// Trust comes from Chrome's sender metadata, NOT from fields supplied by the caller.
function ownExtensionContext(sender) {
  if (!isId(sender?.id)) return false;
  const origin = 'chrome-extension://' + sender.id;
  // Chromium may omit origin on a service-worker message. The source
  // URL must always belong to the exact extension, never a website.
  return (sender.origin === origin || (sender.origin === undefined && !sender.tab))
    && typeof sender.url === 'string'
    && sender.url.startsWith(origin + '/') && !sender.tab?.incognito;
}

async function switchByName(msg, sender) {
  const data = await chrome.storage.local.get(['trustedId', 'entries']);
  if (data.trustedId !== sender.id) return 'FORBIDDEN';
  if (!msg || msg.type !== 'noi.switch' || typeof msg.requestId !== 'string'
      || !/^[A-Za-z0-9._:-]{1,64}$/.test(msg.requestId)
      || typeof msg.name !== 'string' || !msg.name || msg.name.length > 40
      || msg.name !== msg.name.trim() || Object.keys(msg).length !== 3) return 'INVALID_REQUEST';
  const targets = Noi.sanitize(data.entries).filter(e => e.name === msg.name);
  if (!targets.length) return 'NOT_FOUND';
  if (targets.length > 1) return 'AMBIGUOUS_NAME';
  await enable(targets[0]);
  return 'APPLIED';
}

// The manual API grant does NOT entitle the trusted caller to use it.
chrome.permissions.onRemoved.addListener(details => {
  if (details.origins?.includes(provider.origins[0])) {
    permissionEpoch++;
    queue(() => chrome.storage.local.remove('fetchId'));
  }
});

async function mayFetch(id) {
  const data = await chrome.storage.local.get(['trustedId', 'fetchId']);
  if (id !== data.trustedId) return 'FORBIDDEN';
  if (id !== data.fetchId || !(await chrome.permissions.contains(provider))) return 'FETCH_DISABLED';
  return null;
}

// Never adopt obvious loopback, link-local or LAN addresses from a provider.
// These checks are syntactic: no extra DNS lookup is made. Local addresses may
// still be manually configured by the user, e.g. for a local development proxy.
function publicCandidate(host) {
  if (host.startsWith('[')) {
    const first = parseInt(host.slice(1).split(':')[0], 16);
    return first >= 0x2000 && first <= 0x3fff;
  }
  if (!host.includes('.') || /(?:^|\.)(?:local|localhost|internal|lan|home\.arpa)$/.test(host)) return false;
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(host)) return true;
  const [a, b] = host.split('.').map(Number);
  return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127));
}

async function prepareFetch(msg, id, requestId, reply) {
  const denied = await mayFetch(id);
  if (denied) return reply(denied);
  if (!requestId || Object.keys(msg).length !== 4 || !['http', 'socks5'].includes(msg.scheme)
      || typeof msg.region !== 'string'
      || !/^(?:rand|[a-z]{2})$/i.test(msg.region)) return reply('INVALID_REQUEST');
  if (fetchBusy) return reply('BUSY');
  if (!Noi.writable(await read())) return reply('LOCKED');
  const {lastFetch} = await chrome.storage.session.get('lastFetch');
  const now = Date.now();
  if (lastFetch && now - lastFetch < 10000) return reply('RATE_LIMIT');
  await chrome.storage.session.set({lastFetch: now});
  const version = permissionEpoch, routeVersion = routeEpoch;
  fetchBusy = true;
  // Do not hold the settings queue across an HTTP call: revocation must still work.
  Cliproxy.fetchList({region: msg.region, num: 1, time: 10})
    .then(list => list[0], () => null)
    .then(proxy => queue(async () => {
      try {
        const blocked = await mayFetch(id);
        if (blocked || version !== permissionEpoch) return reply(blocked || 'FETCH_DISABLED');
        if (routeVersion !== routeEpoch) return reply('SUPERSEDED');
        if (!proxy) return reply('PROVIDER_ERROR');
        const entry = Noi.parse(proxy, msg.scheme);
        if (!publicCandidate(entry.host)) return reply('PROVIDER_ERROR');
        await enable(entry);
        notifyApplied();
        reply('APPLIED', {proxy});
      } catch (error) {
        reply(['LOCKED', 'REJECTED', 'NOT_CONFIRMED'].includes(error.code) ? error.code : 'UNAVAILABLE');
      } finally { fetchBusy = false; }
    })).catch(() => {fetchBusy = false; reply('UNAVAILABLE');});
}

chrome.runtime.onMessageExternal.addListener((msg, sender, respond) => {
  const requestId = typeof msg?.requestId === 'string' && /^[A-Za-z0-9._:-]{1,64}$/.test(msg.requestId)
    ? msg.requestId : null;
  const reply = (code, extra = {}) => respond({
    type: 'noi.result', requestId, ok: code === 'APPLIED', code, ...extra
  });
  if (!ownExtensionContext(sender)) {
    reply('FORBIDDEN');
    return false;
  }
  if (msg?.type === 'noi.fetchAndApply') {
    queue(() => prepareFetch(msg, sender.id, requestId, reply)).catch(() => reply('UNAVAILABLE'));
    return true;
  }
  // Serialize with local edits/revocation, checking permissions at execution time.
  // Respond inside the same queue slot, after a fresh comparison of effective settings.
  queue(async () => {
    let code;
    try { code = await switchByName(msg, sender); }
    catch (error) {
      code = ['LOCKED', 'REJECTED', 'NOT_CONFIRMED'].includes(error.code) ? error.code : 'UNAVAILABLE';
    }
    reply(code);
  }).catch(() => {});
  return true;
});
