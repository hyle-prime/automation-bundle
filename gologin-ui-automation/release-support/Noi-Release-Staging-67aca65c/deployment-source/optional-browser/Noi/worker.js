'use strict';
importScripts('model.js');
importScripts('cliproxy.js', 'rank-local.js', 'toast.js');
const provider = {origins: ['https://api.cliproxy.io/*']};
let fetchBusy = false, permissionEpoch = 0, routeEpoch = 0, rankRevision = 0;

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
  return {control, active: control === Noi.OWN ? Noi.active(details) : null};
}

// Preserve 1.2.1 consent only for the existing trusted identity. A new
// pairing or explicit revocation writes an empty bridge ID, overriding legacy.
function bridgeTrialGranted(data, id) {
  return isId(id) && data.trustedId === id
    && (data.orbitaBridgeId === id || (data.orbitaBridgeId === undefined && data.orbitaOptIn === true));
}

const orbitaGrantKeys = ['trustedId', 'orbitaBridgeId', 'orbitaOptIn'];
async function bridgeTrial(id) {
  return bridgeTrialGranted(await chrome.storage.local.get(orbitaGrantKeys), id);
}

async function snapshot() {
  const state = await read();
  try {
    const data = await chrome.storage.local.get(['entries', 'fetchId', ...orbitaGrantKeys]);
    state.entries = Noi.sanitize(data.entries);
    state.fetchEnabled = isId(data.trustedId) && data.fetchId === data.trustedId;
    state.trustedId = isId(data.trustedId) ? data.trustedId : '';
    state.orbitaBridgeEnabled = bridgeTrialGranted(data, state.trustedId);
  } catch {
    state.entries = [];
    state.storageError = true;
  }
  state.rank = await NoiRank.view().catch(() => null);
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
settings.onChange.addListener(details => {
  refresh();
  if (!details?.incognitoSpecific) {
    rankRevision++;
    queue(() => NoiRank.cancel('ROUTE_CHANGED')).catch(() => {});
  }
});
chrome.runtime.onInstalled.addListener(refresh);
chrome.runtime.onStartup.addListener(refresh);

function failure(code, message) {
  return Object.assign(new Error(message), {code});
}

async function enable(entry, allowEmptyTrial = false, tabId = null, expected = null) {
  routeEpoch++;
  await NoiRank.cancel('ROUTE_CHANGED').catch(() => {});
  const raw = await settings.get({incognito:false});
  const state = {control:Noi.classify(raw)};
  if (!Noi.writable(state, allowEmptyTrial)) throw failure('LOCKED', Noi.lockedReason(state));
  if (expected) {
    const matches = await NoiRank.proof(raw) === expected.route && await NoiRank.permitted();
    if (!matches || rankRevision !== expected.revision) {
      throw failure('ROUTE_CHANGED','Cấu hình proxy đã đổi. Nối không áp dụng kết quả cũ.');
    }
  }
  const {scheme, host, port} = entry;
  const value = {mode: 'fixed_servers', rules: {singleProxy: {scheme, host, port}}};
  try { await settings.set({value, scope}); }
  catch { throw failure('REJECTED', 'Trình duyệt từ chối proxy này. Kiểm tra giao thức, địa chỉ và quyền cài đặt.'); }
  const after = await read().catch(() => null);
  if (after?.active && Noi.key(after.active) === Noi.key(entry)) {
    if (Number.isInteger(tabId) && tabId >= 0) void NoiToast.show(tabId);
    return;
  }
  if (state.control === Noi.EMPTY) {
    // Explicit apply was requested on an Orbita instance reporting {}. On an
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

// Loopback status reads are outside the proxy-write queue. A manual change or
// cancellation can therefore invalidate the intent while a read is pending.
let rankPolling = false, rankApplying = false;
function pollRank() {
  if (rankPolling) return;
  rankPolling = true;
  NoiRank.poll().then(report => {
    if (!report) return;
    return queue(async () => {
      const data = await NoiRank.local(), current = data[NoiRank.jobKey], link = data[NoiRank.pairKey];
      if (!NoiRank.active(current) || current.id !== report.job.id || current.clientId !== link?.clientId) return;
      if (report.phase === 'queued' || report.phase === 'running') {
        const position = Number.isInteger(report.position) && report.position >= 1 && report.position <= 4
          ? report.position : undefined;
        if (current.phase !== report.phase || current.position !== position) {
          await NoiRank.saveJob({...current,phase:report.phase,position});
        }
        return;
      }
      if (report.phase !== 'winner') {
        await NoiRank.finish(current, report.phase, report.reason);
        return;
      }
      const revision = rankRevision;
      const raw = await settings.get({incognito:false}).catch(() => null);
      if (!await NoiRank.permitted() || !link?.paired || !raw ||
          !Noi.writable({control:Noi.classify(raw)},true) || await NoiRank.proof(raw) !== current.route) {
        await NoiRank.cancel('ROUTE_CHANGED');
        return;
      }
      let entry;
      try { entry = Noi.parse(report.winner.proxy,report.winner.protocol); } catch { /* reject */ }
      if (!entry || !publicCandidate(entry.host)) {
        await NoiRank.finish(current,'failed','RESPONSE');
        return;
      }
      // Consume the one-time local intent before any write. If this worker
      // terminates here the result is interrupted, not re-applied on wake.
      rankApplying = true;
      try {
        await NoiRank.verifyGeneration(link,current.epoch);
        await NoiRank.finish(current,'applying');
        await enable(entry,true,current.tabId,{route:current.route,revision});
        await NoiRank.finish(current,'applied',undefined,report.winner);
      } catch(error) {
        await NoiRank.finish(current,'failed',error.code || 'RESPONSE');
      } finally {rankApplying=false;}
      await refreshBadge().catch(() => {});
    });
  }).catch(() => {}).finally(() => {rankPolling=false;});
}
const autoPairRank = trigger => {
  if (chrome.extension?.inIncognitoContext) return Promise.resolve(null);
  return NoiRank.autoPair(trigger).catch(()=>null);
};
chrome.runtime.onStartup?.addListener(()=>{void autoPairRank('startup');});
chrome.runtime.onInstalled?.addListener(info=>{
  if (info?.reason==='install' || info?.reason==='update') void autoPairRank('startup');
});
chrome.alarms.onAlarm.addListener(item => {
  if (item.name === NoiRank.alarm) pollRank();
  else if(item.name === NoiRank.autoAlarm) void autoPairRank('alarm');
  else if(item.name === NoiRank.healthAlarm && !chrome.extension?.inIncognitoContext) {
    void queue(() => NoiRank.checkNativeHealth()).catch(()=>{});
  }
});

async function change(msg) {
  if (msg.op === 'status') {
    const latest = await NoiRank.view().catch(() => null);
    if (latest?.job?.phase === 'applying' && !rankApplying) {
      const current = (await NoiRank.local())[NoiRank.jobKey];
      if (current?.phase === 'applying') await NoiRank.finish(current,'failed','INTERRUPTED');
    }
    pollRank();
    return;
  }
  if (msg.op?.startsWith('rank') && (msg.fromIncognito===true || chrome.extension?.inIncognitoContext)) {
    throw Error('Chỉ kết nối và đo từ cửa sổ thông thường.');
  }
  if (msg.op === 'rankPair') return NoiRank.pair();
  if (msg.op === 'rankReady') return NoiRank.ready();
  if (msg.op === 'rankForget') return NoiRank.forget();
  if (msg.op === 'rankCancel') return NoiRank.cancel();
  if (msg.op === 'rankStart') {
    if (chrome.extension?.inIncognitoContext) throw Error('Chỉ đo từ cửa sổ thông thường.');
    const raw = await settings.get({incognito:false});
    const control = Noi.classify(raw);
    if (!Noi.writable({control},true)) throw Error(Noi.lockedReason({control}));
    const tabId = Number.isInteger(msg.tabId) && msg.tabId >= 0 ? msg.tabId : null;
    await NoiRank.submit({region:msg.region,protocol:msg.protocol,route:await NoiRank.proof(raw),tabId});
    pollRank();
    return;
  }
  if (msg.op === 'allowOrbitaBridge') {
    const data = await chrome.storage.local.get('trustedId');
    if (!isId(msg.id) || msg.id !== data.trustedId) throw Error('Kiểm tra lại ID của tiện ích gửi.');
    if ((await read()).control !== Noi.EMPTY) throw Error('Chỉ cấp quyền thử khi Orbita trả trạng thái trống.');
    await chrome.storage.local.set({orbitaBridgeId: msg.id});
    return;
  }
  if (msg.op === 'stopOrbitaBridge') {
    routeEpoch++;
    await chrome.storage.local.set({orbitaBridgeId: ''});
    return;
  }
  if (msg.op === 'trust') {
    if (!isId(msg.id)) throw Error('Dùng ID của tiện ích khác gồm 32 chữ thường từ a đến p.');
    permissionEpoch++;
    await chrome.storage.local.set({trustedId: msg.id, fetchId: '', orbitaBridgeId: ''});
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
    await NoiRank.cancel('ROUTE_CHANGED').catch(() => {});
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
  if (msg.op === 'use' && index >= 0) return enable(list[index], true, msg.tabId);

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
  if (msg.apply === true) {
    try {
      // This change handler is only reachable from Nối's own popup.
      await enable(entry, true, msg.tabId);
    }
    catch (error) { return 'Đã lưu. ' + error.message; }
  }
}

chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL('popup.html')) return;
  if (msg?.op==='rankDiscover') {
    if(msg.fromIncognito===true || chrome.extension?.inIncognitoContext) { respond(false); return; }
    autoPairRank('popup').then(result=>respond(result?.online===true),()=>respond(false));
    return true;
  }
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
  const data = await chrome.storage.local.get(['entries', ...orbitaGrantKeys]);
  if (data.trustedId !== sender.id) return 'FORBIDDEN';
  if (!msg || msg.type !== 'noi.switch' || typeof msg.requestId !== 'string'
      || !/^[A-Za-z0-9._:-]{1,64}$/.test(msg.requestId)
      || typeof msg.name !== 'string' || !msg.name || msg.name.length > 40
      || msg.name !== msg.name.trim() || Object.keys(msg).length !== 3) return 'INVALID_REQUEST';
  const targets = Noi.sanitize(data.entries).filter(e => e.name === msg.name);
  if (!targets.length) return 'NOT_FOUND';
  if (targets.length > 1) return 'AMBIGUOUS_NAME';
  await enable(targets[0], bridgeTrialGranted(data, sender.id));
  return 'APPLIED';
}

// The manual API grant does NOT entitle the trusted caller to use it.
chrome.permissions.onRemoved.addListener(details => {
  if (details.origins?.includes(NoiRank.permission.origins[0])) {
    rankRevision++;
    queue(() => NoiRank.forget()).catch(() => {});
  }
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
  const state = await read();
  if (!Noi.writable(state, state.control === Noi.EMPTY && await bridgeTrial(id))) return reply('LOCKED');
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
        await enable(entry, await bridgeTrial(id));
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
