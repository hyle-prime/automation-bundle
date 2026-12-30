// Classic MV3 entry; original business worker is loaded exactly once.
importScripts("noi-proxy-worker-api.js");
importScripts("service_worker_20261216_account_binding.js");
(() => {
  'use strict';
  const own = 'mkgohmbhiedjbkcaakpmfkpoffonapeb', target = 'oelcilnmihgpeihnmngcabdaolmcfdpj';
  const key = 'noi.auto.ready.v2', alarm = 'noi.auto.probe.v2', ttl = 75000;
  const exact = (o, keys) => !!o && typeof o === 'object' && !Array.isArray(o) &&
    Object.keys(o).length === keys.length && keys.every(k => Object.hasOwn(o,k));
  const eligible = () => chrome.runtime.id === own && chrome.extension?.inIncognitoContext === false &&
    ['noi-free-worker.js','noi-autoconnect-20261217-r2.js'].some(file=>location.href === 'chrome-extension://' + own + '/' + file);
  if (!eligible()) return;
  let pending;
  async function ask(type) {
    const requestId = crypto.randomUUID();
    let timer;
    try {
      const reply = await Promise.race([
        chrome.runtime.sendMessage(target, {v:2,type,requestId}),
        new Promise((_,reject) => {timer=setTimeout(()=>reject(Error('timeout')),5000);})
      ]);
      return {reply, requestId};
    } finally {clearTimeout(timer);}
  }
  async function run(trigger) {
    const now = Date.now(), prior = (await chrome.storage.session.get(key))[key];
    // Pairing is browser-session scoped. Local evidence must never restore live
    // READY or delay a fresh browser session, even when an old alarm survives.
    const sessionId = typeof prior?.sessionId === 'string' ? prior.sessionId : crypto.randomUUID();
    const evidence = (await chrome.storage.local.get(key))[key];
    const history = Array.isArray(evidence?.history) ? evidence.history.slice(-31) : [];
    // Rate limit across worker suspension; the prearmed alarm survives a crash.
    if (Number.isFinite(prior?.nextAt) && prior.nextAt > now) {
      await chrome.alarms.create(alarm,{when:prior.nextAt});
      return;
    }
    const generation = crypto.randomUUID();
    const step = Math.min(4, Number.isInteger(prior?.failures) ? prior.failures : 0);
    let nextAt = now + [30000,45000,90000,180000,240000][step];
    await chrome.alarms.create(alarm,{when:nextAt});
    const checking={state:'CHECKING',checkedAt:now,expiresAt:0,nextAt,failures:step,generation,sessionId,history};
    await chrome.storage.session.set({[key]:checking});
    await chrome.storage.local.set({[key]:{...checking,evidenceOnly:true}});
    let state='UNCONFIRMED', receipt, sentRequestId;
    try {
      const {reply:r,requestId}=await ask('noi.dual.ready');
      sentRequestId=requestId; // Generated outgoing ID, independent of the reply receipt.
      if (exact(r,['v','type','requestId','mode','native','rank']) && r.v===2 &&
          r.type==='noi.dual.ready' && r.requestId===requestId && r.mode==='NO_SPEND' &&
          ['RECENT','UNCONFIRMED'].includes(r.native) && ['ALLOWED','NOT_ALLOWED'].includes(r.rank)) {
        state=r.native==='RECENT' ? (r.rank==='ALLOWED'?'READY':'WAIT_PERMISSION') : 'WAIT_WINDOWS';
        receipt={v:r.v,type:r.type,requestId:r.requestId,mode:r.mode,native:r.native,rank:r.rank};
      }
    } catch(error) {
      state=/Receiving end does not exist|Could not establish connection/i.test(error?.message||'') ? 'MISSING_NOI' : 'UNCONFIRMED';
    }
    if (state!=='READY' && state!=='MISSING_NOI') {
      try {
        const {reply:r,requestId}=await ask('noi.dual.diagnostics');
        if (exact(r,['v','type','requestId','state']) && r.v===2 && r.type==='noi.dual.diagnostics' &&
            r.requestId===requestId && ['WAIT_WINDOWS','WAIT_PAIRING','WAIT_PERMISSION','REVOKED','UNCONFIRMED'].includes(r.state)) state=r.state;
      } catch { /* Old Ná»‘i has no diagnostic lane; never upgrades readiness. */ }
    }
    const latest=(await chrome.storage.session.get(key))[key];
    if (!eligible() || latest?.generation!==generation || latest.sessionId!==sessionId) return;
    const checkedAt=Date.now(), ready=state==='READY';
    const failures=ready?0:Math.min(4,step+1);
    nextAt=checkedAt+(ready?30000:[30000,45000,90000,180000,240000][failures]);
    const row={state,checkedAt,expiresAt:ready?checkedAt+ttl:0,nextAt,failures,generation,sessionId,
      history:[...(latest.history||[]),{at:checkedAt,trigger,state,sessionId,...(sentRequestId?{sentRequestId}:{}),...(receipt?{receipt}:{})}].slice(-32)};
    await chrome.storage.session.set({[key]:row});
    // Durable receipts are evidence only; live consumers read session state and TTL.
    await chrome.storage.local.set({[key]:{...row,evidenceOnly:true}});
    await chrome.alarms.create(alarm,{when:nextAt});
  }
  function begin(trigger) {
    if (!pending) pending=run(trigger).catch(()=>{}).finally(()=>{pending=null;});
    return pending;
  }
  chrome.runtime.onStartup.addListener(()=>begin('startup'));
  chrome.runtime.onInstalled.addListener(()=>begin('installed'));
  chrome.alarms.onAlarm.addListener(a=>{if(a.name===alarm)return begin('alarm');});
  // Every MV3 load re-arms a lost alarm and checks freshness without a keepalive.
  void begin('worker-wake');
})();
