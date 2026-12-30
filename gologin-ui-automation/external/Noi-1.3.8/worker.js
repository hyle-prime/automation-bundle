'use strict';
importScripts('model.js');
importScripts('cliproxy.js', 'rank-local.js', 'toast.js', 'rank-external.js', 'noi-dual.js');
const provider = {origins: ['https://api.cliproxy.io/*']};
let fetchBusy = false, permissionEpoch = 0, routeEpoch = 0, rankRevision = 0, externalRankRevision = 0;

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
// Paying and writing from a sibling extension never inherits the legacy
// broad fallback. Exact empty settings require a separate per-owner trial.
const paidTrialGranted=(data,id)=>isId(id) && data.trustedId===id && data.orbitaBridgeId===id;
async function paidTrial(id) {
  return paidTrialGranted(await chrome.storage.local.get(['trustedId','orbitaBridgeId']),id);
}

async function snapshot() {
  const state = await read();
  try {
    const data = await chrome.storage.local.get(['entries', 'fetchId', ...orbitaGrantKeys]);
    state.entries = Noi.sanitize(data.entries);
    state.fetchEnabled = isId(data.trustedId) && data.fetchId === data.trustedId;
    state.trustedId = isId(data.trustedId) ? data.trustedId : '';
    state.orbitaBridgeEnabled = bridgeTrialGranted(data, state.trustedId);
    state.externalRankTrialEnabled = paidTrialGranted(data,state.trustedId);
    state.externalRankEnabled = NoiRank.externalRuntime() && NoiExternalRank.allows(await NoiExternalRank.read(),state.trustedId);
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

function exactExternalReadback(raw,entry){
  const value=raw?.value, rules=value?.rules, server=rules?.singleProxy;
  const keys=(obj,...names)=>!!obj && Object.keys(obj).length===names.length &&
    names.every(n=>Object.hasOwn(obj,n));
  return raw?.incognitoSpecific!==true && Noi.classify(raw)===Noi.OWN && value.mode==='fixed_servers' &&
    keys(value,'mode','rules') &&
    (keys(rules,'singleProxy') || keys(rules,'singleProxy','bypassList') &&
      Array.isArray(rules.bypassList) && rules.bypassList.length===0) &&
    keys(server,'scheme','host','port') && server.scheme===entry.scheme &&
    server.host===entry.host && server.port===entry.port;
}
function disabledRank() {
  return failure('RANK_DISABLED','Quyền đo 30 của tiện ích khác đã tắt.');
}
async function enable(entry, allowEmptyTrial = false, tabId = null, expected = null) {
  routeEpoch++;
  await NoiRank.cancel('ROUTE_CHANGED').catch(() => {});
  const raw = await settings.get({incognito:false});
  const state = {control:Noi.classify(raw)};
  if (!Noi.writable(state, allowEmptyTrial)) throw failure('LOCKED', Noi.lockedReason(state));
  if (expected) {
    const matches = await NoiRank.proof(raw) === expected.route && await NoiRank.permitted();
    if (expected.external) {
      const now=Date.now();
      if (raw?.incognitoSpecific===true || !await externalRankAllowed(expected.external) ||
          state.control===Noi.EMPTY && !(expected.external.dual===2 ? await NoiDual.allowed(expected.external) : await paidTrial(expected.external.owner)) ||
          expected.externalRevision!==externalRankRevision || now<expected.external.created ||
          now-expected.external.created>330000) throw disabledRank();
    }
    if (!matches || rankRevision !== expected.revision) {
      throw failure('ROUTE_CHANGED','Cấu hình proxy đã đổi. Nối không áp dụng kết quả cũ.');
    }
  }
  const {scheme, host, port} = entry;
  const value = {mode: 'fixed_servers', rules: {singleProxy: {scheme, host, port}}};
  try { await settings.set({value, scope}); }
  catch { throw failure('REJECTED', 'Trình duyệt từ chối proxy này. Kiểm tra giao thức, địa chỉ và quyền cài đặt.'); }
  if (expected?.external) {
    const after=await settings.get({incognito:false}).catch(()=>null);
    // A write already handed to Chromium cannot be recalled. A revoke during
    // readback suppresses receipts and never triggers a second proxy write.
    if (!await externalRankAllowed(expected.external) || expected.externalRevision!==externalRankRevision)
      throw disabledRank();
    if (exactExternalReadback(after,entry)) return;
  } else {
    const after = await read().catch(() => null);
    if (after?.active && Noi.key(after.active) === Noi.key(entry)) {
      if (Number.isInteger(tabId) && tabId >= 0) void NoiToast.show(tabId);
      return;
    }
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
  const polledRevision=rankRevision, polledExternalRevision=externalRankRevision;
  NoiRank.poll(externalRankAllowed).then(report => {
    if (!report) return;
    return queue(async () => {
      const data=await NoiRank.local(), link=data[NoiRank.pairKey];
      let current=data[NoiRank.jobKey];
      if (!NoiRank.active(current) || current.id!==report.job.id || current.clientId!==report.job.clientId) return;
      // After a same-UUID authenticated status proves app acceptance, a lost
      // start reply no longer makes this particular paid intent uncertain.
      const oldAcceptance=current.acceptance;
      if (current.external && report.accepted===true) current={...current,acceptance:'ACCEPTED',uncertain:false};
      if (report.phase === 'queued' || report.phase === 'running') {
        const position = Number.isInteger(report.position) && report.position >= 1 && report.position <= 4
          ? report.position : undefined;
        if (current.clientId!==link?.clientId) return;
        if (current.phase!==report.phase || current.position!==position || oldAcceptance!==current.acceptance ||
            current.external && data[NoiRank.jobKey].uncertain!==current.uncertain) {
          await NoiRank.saveJob({...current,phase:report.phase,position});
        }
        return;
      }
      if (report.phase !== 'winner') {
        await NoiRank.finish(current, report.phase, report.reason);
        if (current.external?.dual===2) await NoiDual.archive();
        return;
      }
      const external=current.external, revision=external ? polledRevision : rankRevision;
      const externalRevision=polledExternalRevision;
      if (external && (!(await externalRankAllowed(external)) || externalRevision!==externalRankRevision ||
          revision!==rankRevision)) {
        await NoiRank.cancel('RANK_DISABLED');
        return;
      }
      const raw = await settings.get({incognito:false}).catch(() => null);
      const allowEmpty = !external || (external.dual===2 ? await NoiDual.allowed(external) : await paidTrial(external.owner));
      if (!await NoiRank.permitted() || !link?.paired || current.clientId!==link.clientId || !raw ||
          external && raw.incognitoSpecific===true ||
          !Noi.writable({control:Noi.classify(raw)},allowEmpty) || await NoiRank.proof(raw) !== current.route) {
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
        if (external) await NoiRank.verifyExternalLink(link,current.epoch);
        else await NoiRank.verifyGeneration(link,current.epoch);
        await NoiRank.finish(current,'applying');
        await enable(entry,allowEmpty,current.tabId,{route:current.route,revision,external,externalRevision});
        await NoiRank.finish(current,'applied',undefined,report.winner);
        if (external && externalRevision===externalRankRevision) {
          void NoiToast.afterExternalRankApplied(()=>externalRevision===externalRankRevision);
        }
      } catch(error) {
        await NoiRank.finish(current,'failed',error.code || 'RESPONSE');
      } finally {rankApplying=false; if(external?.dual===2) await NoiDual.archive();}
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

async function change(msg,consentIntent) {
  if (['revoke','stopExternalRank','stopOrbitaBridge','rankForget'].includes(msg.op))
    await NoiDual.suspend(msg.op!=='rankForget');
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
  if (msg.op === 'rankForget') { await revokeExternalRank(); return NoiRank.forget(); }
  if (msg.op === 'rankCancel') return NoiRank.cancel();
  if (msg.op === 'rankStart') {
    if (chrome.extension?.inIncognitoContext) throw Error('Chỉ đo từ cửa sổ thông thường.');
    const raw = await settings.get({incognito:false});
    const control = Noi.classify(raw);
    if (!Noi.writable({control},true)) throw Error(Noi.lockedReason({control}));
    const tabId = Number.isInteger(msg.tabId) && msg.tabId >= 0 ? msg.tabId : null;
    await NoiDual.archive();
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
    const job=(await NoiRank.local())[NoiRank.jobKey];
    if (job?.external) await NoiRank.cancel('RANK_DISABLED');
    await chrome.storage.local.set({orbitaBridgeId: ''});
    return;
  }
  if (msg.op === 'allowExternalRank') {
    if (msg.fromIncognito===true || chrome.extension?.inIncognitoContext) throw Error('Chỉ bật quyền đo 30 trong cửa sổ thông thường.');
    const data=await chrome.storage.local.get('trustedId');
    if (!isId(msg.id) || msg.id!==data.trustedId) throw Error('Kiểm tra lại ID của tiện ích gửi.');
    if (consentIntent!==externalRankRevision) throw disabledRank();
    // A click may grant consent, not initiate native or manual enrollment.
    await NoiRank.externalReady();
    const current=await chrome.storage.local.get('trustedId');
    if (!NoiRank.externalRuntime() || current.trustedId!==msg.id || consentIntent!==externalRankRevision)
      throw disabledRank();
    await NoiExternalRank.grant(msg.id);
    return;
  }
  if (msg.op === 'stopExternalRank') return revokeExternalRank();
  if (msg.op === 'trust') {
    if (!isId(msg.id)) throw Error('Dùng ID của tiện ích khác gồm 32 chữ thường từ a đến p.');
    permissionEpoch++;
    await revokeExternalRank();
    await chrome.storage.local.set({trustedId: msg.id, fetchId: '', orbitaBridgeId: ''});
    return;
  }
  if (msg.op === 'revoke') {
    permissionEpoch++;
    await revokeExternalRank();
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
  if (msg?.op==='allowExternalRank' && (sender.tab?.incognito || msg.fromIncognito===true ||
      chrome.extension?.inIncognitoContext)) { respond({error:'Chỉ bật quyền đo 30 trong cửa sổ thông thường.'}); return; }
  if (['stopExternalRank','trust','revoke','rankForget','rankCancel','stopOrbitaBridge','release','use'].includes(msg?.op) ||
      (msg?.op==='save' && msg.apply===true)) {
    ++externalRankRevision;
  }
  const consentIntent=externalRankRevision;
  if (msg?.op==='rankDiscover') {
    if(msg.fromIncognito===true || chrome.extension?.inIncognitoContext) { respond(false); return; }
    if(msg.readinessOnly===true) {
      NoiRank.visibleReady().then(respond,()=>respond(null));
      return true;
    }
    autoPairRank('popup').then(result=>respond(result?.online===true),()=>respond(false));
    return true;
  }
  queue(async () => {
    let warning, error;
    try { warning = await change(msg,consentIntent); }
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


// This grants spending and one verified profile write only in this browser session.
// The legacy one-candidate and saved-name operations stay independently scoped.
async function revokeExternalRank() {
  await NoiExternalRank.stop();
  const job=(await NoiRank.local())[NoiRank.jobKey];
  if (job?.external) await NoiRank.cancel('RANK_DISABLED');
}
async function externalRankAllowed(external) {
  if (external?.dual===2) return NoiDual.allowed(external);
  if (!NoiRank.externalRuntime()) return false;
  const {trustedId}=await chrome.storage.local.get('trustedId');
  const grant=await NoiExternalRank.read();
  return NoiRank.externalRuntime() && external?.owner===trustedId &&
    NoiExternalRank.allows(grant,trustedId,external.session) && !!NoiExternalRank.suffix(grant,external.requestId);
}
async function externalRank(msg,sender,requestId,reply,intent) {
  const op=NoiExternalRank.parse(msg);
  if (!op) return reply('INVALID_REQUEST');
  const start=op.type==='noi.rankStart', noStart=start?{acceptance:'NOT_SENT'}:{};
  if (!NoiRank.externalRuntime() || sender.tab?.incognito ||
      sender.documentLifecycle!==undefined && sender.documentLifecycle!=='active')
    return reply('FORBIDDEN',noStart);
  const {trustedId}=await chrome.storage.local.get('trustedId');
  if (sender.id!==trustedId) return reply('FORBIDDEN',noStart);
  const grant=await NoiExternalRank.read();
  const currentConsent=()=>NoiRank.externalRuntime() && intent.external===externalRankRevision;
  if (!currentConsent() || !NoiExternalRank.allows(grant,sender.id,op.session))
    return reply('RANK_DISABLED',noStart);
  const granted=async()=>{
    const current=await chrome.storage.local.get('trustedId');
    return current.trustedId===sender.id && NoiExternalRank.allows(await NoiExternalRank.read(),sender.id,grant.session) &&
      currentConsent();
  };
  const respondScoped=async value=>{
    // Stop/revoke changes the in-memory revision synchronously, even when
    // its storage transaction is waiting behind this very queue entry.
    if (!currentConsent() || !await granted().catch(()=>false) || !currentConsent())
      return reply('RANK_DISABLED',start?{acceptance:value.code==='APPLIED'?'ACCEPTED':value.acceptance || 'NOT_SENT'}:{});
    const {code,...fields}=value;
    return reply(code,fields);
  };
  if (op.type==='noi.rankSession') {
    if (op.checkReady===true) {
      // A caller can ask for an actionable non-billable readiness check.
      // Do not reserve, create a job, poll a job, pair, or send /start here.
      const preflight=async()=>{
        if(!currentConsent() || intent.route!==rankRevision)return 'RANK_DISABLED';
        const raw=await settings.get({incognito:false}), control=Noi.classify(raw);
        if(raw?.incognitoSpecific===true)return 'LOCKED';
        const mayTry=control===Noi.EMPTY && await paidTrial(sender.id);
        if(control===Noi.EMPTY && !mayTry)return 'ORBITA_TRIAL_REQUIRED';
        if(!Noi.writable({control},mayTry))return 'LOCKED';
        const job=(await NoiRank.local())[NoiRank.jobKey];
        if(NoiRank.active(job) || job?.phase==='applying' || job?.uncertain)return 'BUSY';
        return null;
      };
      try {
        const before=await preflight();
        if(before)return respondScoped({code:before,acceptance:'NOT_SENT'});
        try { await NoiRank.externalReady(); } // existing, authenticated /v1/ready only
        catch { return respondScoped({code:'APP_NOT_READY',acceptance:'NOT_SENT'}); }
        const after=await preflight();
        if(after)return respondScoped({code:after,acceptance:'NOT_SENT'});
      } catch { return respondScoped({code:'UNAVAILABLE',acceptance:'NOT_SENT'}); }
      return respondScoped({code:'SESSION',session:grant.session,requestPrefix:grant.requestPrefix,ready:true,ok:true});
    }
    return respondScoped({code:'SESSION',session:grant.session,requestPrefix:grant.requestPrefix,ok:true});
  }
  if (!NoiExternalRank.suffix(grant,requestId)) return respondScoped({code:'INVALID_REQUEST_ID',...noStart});
  const current=(await NoiRank.local())[NoiRank.jobKey];
  if (op.type==='noi.rankStatus') {
    if (NoiExternalRank.owns(grant,current) && current.external.requestId===requestId &&
        current.phase==='applying' && !rankApplying && currentConsent()) {
      await NoiRank.finish(current,'failed','INTERRUPTED');
      return respondScoped({code:'FAILED',state:'failed',reason:'INTERRUPTED',acceptance:current.acceptance || 'UNKNOWN'});
    }
    return respondScoped(NoiExternalRank.result(grant,requestId,current));
  }
  // Duplicate/conflict and local budget checks are free; do not ask the app
  // for health or a new batch before checking the caller's existing receipt.
  if (NoiExternalRank.owns(grant,current) && current.external.requestId===requestId) {
    if (current.external.region!==op.region || current.external.scheme!==op.scheme)
      return respondScoped({code:'ID_CONFLICT',...noStart});
    const result=NoiExternalRank.result(grant,requestId,current);
    return respondScoped(result.code==='NOT_FOUND'?{code:'DUPLICATE'}:result);
  }
  const budget=await NoiExternalRank.reserve(grant,requestId,op.region,op.scheme,false);
  if(budget==='DUPLICATE' || budget==='ID_CONFLICT')return respondScoped({code:budget,...noStart});
  if (NoiRank.active(current) || current?.phase==='applying' || current?.uncertain)
    return respondScoped({code:'BUSY',...noStart});
  if(budget)return respondScoped({code:budget,...noStart});
  const mayDispatch=()=>currentConsent() && intent.route===rankRevision;
  if (!mayDispatch()) return respondScoped({code:'RANK_DISABLED',...noStart});
  const raw=await settings.get({incognito:false}), control=Noi.classify(raw);
  if (raw?.incognitoSpecific===true || !Noi.writable({control},await paidTrial(sender.id)))
    return respondScoped({code:'LOCKED',...noStart});
  const route=await NoiRank.proof(raw);
  const beforeStart=async()=>{
    if (!mayDispatch() || !await granted()) return false;
    const fresh=await settings.get({incognito:false}), level=Noi.classify(fresh);
    return fresh?.incognitoSpecific!==true && Noi.writable({control:level},await paidTrial(sender.id)) &&
      await NoiRank.proof(fresh)===route && mayDispatch();
  };
  let outcome;
  try {
    if (!mayDispatch()) return respondScoped({code:'RANK_DISABLED',...noStart});
    await NoiDual.archive();
    outcome=await NoiRank.submitExternal({region:op.region,protocol:op.scheme,route,
      external:{owner:sender.id,session:op.session,requestId,region:op.region,scheme:op.scheme,created:Date.now()},
      reserve:()=>NoiExternalRank.reserve(grant,requestId,op.region,op.scheme,true),
      beforeStart,mayDispatch});
  } catch(error) {
    const known=['NOT_PAIRED','SESSION_RESTARTED','LINK_INVALID','PERMISSION','LOCAL','RANK_DISABLED'];
    outcome={code:known.includes(error.code)?error.code:'UNAVAILABLE',acceptance:'NOT_SENT'};
  }
  if (outcome.code==='PENDING' && currentConsent()) pollRank();
  return respondScoped(outcome);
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
    externalRankRevision++;
    queue(async () => { await revokeExternalRank(); await NoiRank.forget(); }).catch(() => {});
  } else if (details.permissions?.includes('nativeMessaging')) {
    externalRankRevision++;
    queue(() => revokeExternalRank()).catch(() => {});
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
  if (NoiDual.known(sender?.id) || (typeof msg?.type==='string' && msg.type.startsWith('noi.dual.')))
    return NoiDual.receive(msg,sender,respond);

  // No work, pair or permission mutation here. One fixed, same-profile extension worker only.
  if (msg?.type==='noi.standing.readiness') {
    const sourceId='emmfnooengifncbpigncpgfefphblpnp', origin='chrome-extension://'+sourceId;
    if (!ownExtensionContext(sender) || sender.id!==sourceId || sender.tab!==undefined ||
        sender.url!==origin+'/worker.mjs' ||
        (sender.documentLifecycle!==undefined && sender.documentLifecycle!=='active') ||
        (sender.incognito===true || chrome.extension?.inIncognitoContext===true) ||
        !NoiRank.externalRuntime() || msg.v!==2 || Array.isArray(msg) ||
        Object.keys(msg).length!==3 || !['v','type','requestId'].every(k=>Object.hasOwn(msg,k)) ||
        typeof msg.requestId!=='string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(msg.requestId)) return false;
    const answer=state=>respond({v:2,type:'noi.standing.readiness',requestId:msg.requestId,
      mode:'NO_SPEND',native:state==='RECENT'?'RECENT':'UNCONFIRMED'});
    NoiRank.recentNativeObservation().then(answer,()=>answer('UNCONFIRMED'));
    return true;
  }
  const requestId = typeof msg?.requestId === 'string' && /^[A-Za-z0-9._:-]{1,64}$/.test(msg.requestId)
    ? msg.requestId : null;
  let replied=false;
  const reply = (code, extra = {}) => {
    if (replied) return;
    replied=true;
    respond({type:'noi.result',requestId,ok:code==='APPLIED',code,...extra});
  };
  if (!ownExtensionContext(sender)) {
    reply('FORBIDDEN');
    return false;
  }
  if (NoiExternalRank.operation(msg?.type)) {
    const intent={external:externalRankRevision,route:rankRevision};
    if (!NoiExternalRank.parse(msg)) { reply('INVALID_REQUEST'); return false; }
    queue(() => externalRank(msg,sender,requestId,reply,intent)).catch(() => reply('UNAVAILABLE'));
    return true;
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
