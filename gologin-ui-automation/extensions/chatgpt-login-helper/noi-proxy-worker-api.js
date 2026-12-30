// Worker-private API. No runtime/content/page bridge and no lifecycle invocation.
(() => {
  'use strict';
  const own='mkgohmbhiedjbkcaakpmfkpoffonapeb', target='oelcilnmihgpeihnmngcabdaolmcfdpj';
  const pendingKey='noi.dual.pending.v2', jobsKey='noi.worker.requests.v2', ledgerKey='noi.worker.receipts.v2';
  const receiptKey=id=>ledgerKey+'.'+id;
  const uuid=x=>typeof x==='string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(x);
  const exact=(x,keys)=>!!x && typeof x==='object' && !Array.isArray(x) && Object.keys(x).length===keys.length && keys.every(k=>Object.hasOwn(x,k));
  const eligible=()=>chrome.runtime.id===own && chrome.extension?.inIncognitoContext===false &&
    ['noi-free-worker.js','noi-autoconnect-20261217-r2.js'].some(file=>location.href==='chrome-extension://'+own+'/'+file);
  const out=(requestId,code,acceptance='NOT_SENT')=>({requestId,code,acceptance,ok:false});
  // Volatile, bounded diagnostics only. Never include request data or exception text.
  const diagnostics=new Map();
  function diagnose(id,phase,extra={}) {
    const row=diagnostics.get(id); if(!row)return;
    Object.assign(row,{requestPhase:phase},extra,extra.requestFailure?{failurePhase:phase}:{});
  }
  function duration(start) {return Math.max(0,Math.min(3600000,Date.now()-start));}
  function getRequestDiagnostic(id) {const row=diagnostics.get(id); return row?{...row}:undefined;}
  let tail=Promise.resolve();
  function serial(fn) {const next=tail.then(fn,fn);tail=next.catch(()=>{});return next;}
  async function send(message) {
    let timer;
    try {
      return await Promise.race([chrome.runtime.sendMessage(target,message),new Promise(resolve=>{timer=setTimeout(()=>resolve(null),6000);})]);
    } catch {return null;} finally {clearTimeout(timer);}
  }
  function readiness(r) {
    if(!eligible()) return {state:'UNAVAILABLE',ready:false};
    const ready=r?.state==='READY' && Number.isFinite(r.expiresAt) && Date.now()>=r.checkedAt && Date.now()<r.expiresAt;
    return {state:ready?'READY':(r?.state==='READY'?'EXPIRED':r?.state||'UNCONFIRMED'),ready};
  }
  const snapshot=async()=> (await chrome.storage.session.get('noi.auto.ready.v2'))['noi.auto.ready.v2'];
  async function getReady() {return readiness(await snapshot());}
  async function getReadinessDiagnostic() {
    const r=await snapshot();
    const view=readiness(r);
    const last=Array.isArray(r?.history)?r.history.at(-1):undefined;
    const states=['READY','CHECKING','WAIT_WINDOWS','WAIT_PAIRING','WAIT_PERMISSION','REVOKED','MISSING_NOI','UNCONFIRMED','EXPIRED','UNAVAILABLE'];
    const result={readinessState:states.includes(view.state)?view.state:'UNCONFIRMED'};
    if(['receiver_missing','probe_timeout','bad_reply','transport_error'].includes(r?.probeIssue)) result.probeIssue=r.probeIssue;
    if(['RECENT','UNCONFIRMED'].includes(last?.receipt?.native)) result.probeNative=last.receipt.native;
    if(['ALLOWED','NOT_ALLOWED'].includes(last?.receipt?.rank)) result.probeRank=last.receipt.rank;
    if(['startup','installed','alarm','worker-wake'].includes(last?.trigger)) result.probeTrigger=last.trigger;
    const now=Date.now();
    if(Number.isFinite(r?.checkedAt) && r.checkedAt<=now) result.probeAgeMs=Math.min(3600000,now-r.checkedAt);
    if(Number.isFinite(r?.nextAt)) result.nextProbeInMs=Math.max(0,Math.min(3600000,r.nextAt-now));
    if(Number.isInteger(r?.failures) && r.failures>=0 && r.failures<=4) result.probeFailures=r.failures;
    return result;
  }
  // Bootstrap waits outside the effect lock, on the page's bounded presence
  // loop. A stale grant must return NOT_SENT instead of waiting past Stop.
  // Other callers allow the actual scheduled alarm and both 5s observations.
  async function waitReady(bootstrap) {
    const start=Date.now();
    let row=await snapshot(), view=readiness(row);
    const next=Number.isFinite(row?.nextAt) ? row.nextAt-start : 0;
    const deadline=start+(bootstrap?0:Math.min(255000,Math.max(65000,next+15000)));
    while(!view.ready && Date.now()<deadline) {
      await new Promise(resolve=>setTimeout(resolve,1000));
      view=await getReady();
    }
    return view;
  }
  async function lock(fn, diagnosticId) {
    if(!eligible() || typeof navigator?.locks?.request!=='function') {
      diagnose(diagnosticId,'lock',{requestFailure:!eligible()?'worker_ineligible':'lock_unavailable'});
      return out('', 'UNAVAILABLE');
    }
    return navigator.locks.request(pendingKey,{ifAvailable:true},l=>{
      if(!l) diagnose(diagnosticId,'lock',{requestFailure:'lock_busy'});
      return l?fn():out('','BUSY');
    });
  }
  async function records(logicalId) {
    const stored=(await chrome.storage.local.get(receiptKey(logicalId)))[receiptKey(logicalId)];
    // Preserve dedup from earlier array deployments without copying or dropping history.
    const legacy=(await chrome.storage.local.get(ledgerKey))[ledgerKey];
    if(legacy!==undefined && !Array.isArray(legacy)) throw Error('storage');
    const row=stored || legacy?.find(x=>x.requestId===logicalId);
    const jobs=(await chrome.storage.session.get(jobsKey))[jobsKey]||{};
    if(!jobs || typeof jobs!=='object' || Array.isArray(jobs)) throw Error('storage');
    return {row,jobs};
  }
  function validated(r,job) {
    const base=['v','type','requestId','code','ok'];
    if(r?.v!==2 || r.type!=='noi.dual.result' || r.requestId!==job.requestId) return null;
    if(exact(r,[...base,'state','proxy','scheme','ms','tested','failed']) && r.ok===true && r.code==='APPLIED' &&
       r.state==='applied' && r.scheme===job.protocol && typeof r.proxy==='string' &&
       /^(?:\d{1,3}\.){3}\d{1,3}:[1-9]\d{0,4}$/.test(r.proxy) &&
       r.proxy.split(':')[0].split('.').every(n=>Number(n)<=255) && Number(r.proxy.split(':')[1])<=65535 &&
       Number.isFinite(r.ms) && r.ms>=0 && r.ms<=10000 && Number.isInteger(r.tested) && r.tested>=1 && r.tested<=30 &&
       Number.isInteger(r.failed) && r.failed>=0 && r.failed<r.tested) return {...r,acceptance:'ACCEPTED'};
    if(r.ok!==false || typeof r.code!=='string') return null;
    if(exact(r,[...base,'state','acceptance']) && r.code==='PENDING' &&
       ['starting','queued','running','applying'].includes(r.state) && ['ACCEPTED','UNKNOWN'].includes(r.acceptance)) return r;
    if(exact(r,[...base,'acceptance']) &&
       ((r.acceptance==='NOT_SENT' && ['FAILED','CANCELED','BUSY','SESSION_LIMIT','QUEUE_FULL','PROFILE_SESSION_LIMIT','PROFILE_RATE_LIMIT','RATE_LIMIT','APP_NOT_READY','NOT_PAIRED','LOCKED','RANK_DISABLED','PERMISSION','SESSION_RESTARTED','LINK_INVALID','LOCAL','ID_CONFLICT','DUPLICATE','UNAVAILABLE'].includes(r.code)) ||
        (r.acceptance==='REFUSED' && ['BUSY','SESSION_LIMIT','QUEUE_FULL','RATE_LIMIT'].includes(r.code)))) return r;
    if(exact(r,base) && r.code==='NOT_FOUND') return {...r,acceptance:'UNKNOWN'};
    if(exact(r,[...base,'state','acceptance']) && ['ACCEPTED','UNKNOWN'].includes(r.acceptance) &&
       ((r.code==='FAILED'&&r.state==='failed')||(r.code==='CANCELED'&&r.state==='canceled'))) return r;
    return null;
  }
  async function finish(logicalId,job,r,data) {
    const valid=validated(r,job);
    const result=valid ? (valid.code==='NOT_FOUND' ? out(logicalId,'UNKNOWN_EXPIRED','UNKNOWN') : {...valid,requestId:logicalId}) : out(logicalId,'UNKNOWN','UNKNOWN');
    const row={...data.row,state:result.code,acceptance:result.acceptance,updatedAt:Date.now()};
    await chrome.storage.local.set({[receiptKey(logicalId)]:row});
    if(valid && valid.code!=='PENDING') {
      // Keep the session proof for an applied request. A lost reply or a
      // worker restart must still be reconcilable against the provider.
      // storage.session is cleared on browser shutdown, so an old browser
      // session still returns historical evidence through status().
      if(valid.code!=='APPLIED') delete data.jobs[logicalId];
      const pending=(await chrome.storage.session.get(pendingKey))[pendingKey];
      if(pending?.requestId===job.requestId) await chrome.storage.session.remove(pendingKey);
      await chrome.storage.session.set({[jobsKey]:data.jobs});
    }
    return result;
  }
  async function status(logicalId,data) {
    const row=data.row;
    if(!row) return out(logicalId,'NOT_FOUND');
    const job=data.jobs[logicalId];
    if(!job) {
      const code=['DISPATCH_RESERVED','UNKNOWN','PENDING'].includes(row.state)?'SESSION_ENDED':row.state;
      return {...out(logicalId,code,row.acceptance||'UNKNOWN'),ok:code==='APPLIED',historical:true};
    }
    const r=await send({v:2,type:'noi.dual.status',requestId:job.requestId,session:job.session});
    return finish(logicalId,job,r,data);
  }
  async function requestProxy(input, bootstrap=false) {
    if(!exact(input,['region','protocol','requestId']) || !uuid(input.requestId) ||
       !/^(?:Rand|[A-Z]{2})$/.test(input.region) || !['http','socks5'].includes(input.protocol)) return out(input?.requestId||'','INVALID_INPUT');
    const started=Date.now();
    if(diagnostics.size>=32) diagnostics.delete(diagnostics.keys().next().value);
    diagnostics.set(input.requestId,{requestPhase:'queued'});
    return serial(()=>{
      diagnose(input.requestId,'lock',{queueWaitMs:duration(started)});
      return lock(async()=>{
      diagnose(input.requestId,'records');
      const data=await records(input.requestId), prior=data.row;
      if(prior) return prior.region===input.region && prior.protocol===input.protocol ? status(input.requestId,data) : out(input.requestId,'ID_CONFLICT');
      if((await chrome.storage.session.get(pendingKey))[pendingKey]) return out(input.requestId,'BUSY');
      const readyStarted=Date.now(); diagnose(input.requestId,'wait_ready');
      const ready=await waitReady(bootstrap);
      diagnose(input.requestId,'wait_ready',{readyWaitMs:duration(readyStarted),...(!ready.ready?{requestFailure:'readiness_timeout'}:{})});
      if(!ready.ready) return out(input.requestId,'APP_NOT_READY');
      const grantStarted=Date.now(); diagnose(input.requestId,'session');
      const grantId=crypto.randomUUID();
      const grant=await send({v:2,type:'noi.dual.session',requestId:grantId});
      diagnose(input.requestId,'session',{sessionWaitMs:duration(grantStarted)});
      if(!exact(grant,['v','type','requestId','code','session','requestPrefix']) || grant.v!==2 ||
         grant.type!=='noi.dual.session' || grant.requestId!==grantId || grant.code!=='SESSION' ||
         !/^[a-f0-9]{32}$/.test(grant.session) || !/^[a-f0-9]{16}$/.test(grant.requestPrefix)) {diagnose(input.requestId,'session',{requestFailure:'session_unconfirmed'});return out(input.requestId,'NOT_PAIRED');}
      const job={requestId:grant.requestPrefix+'.'+input.requestId,session:grant.session,region:input.region,protocol:input.protocol,createdAt:Date.now(),polls:0};
      data.row={...input,state:'DISPATCH_RESERVED',acceptance:'UNKNOWN',updatedAt:Date.now()};
      // Tombstone is durable BEFORE dispatch. A crash here can lose work, never duplicate paid work.
      try {await chrome.storage.local.set({[receiptKey(input.requestId)]:data.row});}
      catch {return out(input.requestId,'STORAGE_FULL');} // Fail closed before any paid dispatch.
      data.jobs[input.requestId]=job;
      await chrome.storage.session.set({[jobsKey]:data.jobs,[pendingKey]:job});
      const dispatchStarted=Date.now(); diagnose(input.requestId,'dispatch');
      const r=await send({v:2,type:'noi.dual.start',requestId:job.requestId,session:job.session,region:job.region,protocol:job.protocol});
      diagnose(input.requestId,'dispatch',{dispatchWaitMs:duration(dispatchStarted),...(!r?{requestFailure:'dispatch_unconfirmed'}:
        r.code==='UNAVAILABLE'?{requestFailure:'remote_unavailable'}:{})});
      return finish(input.requestId,job,r,data);
    },input.requestId);}).then(result=>{diagnose(input.requestId,'complete',{totalWaitMs:duration(started)});return result;})
      .catch(()=>{diagnose(input.requestId,'error',{requestFailure:'exception',totalWaitMs:duration(started)});return out(input.requestId,'UNKNOWN','UNKNOWN');});
  }
  async function getRequestStatus(requestId) {
    if(!uuid(requestId)) return out(requestId,'INVALID_INPUT');
    return serial(()=>lock(async()=>status(requestId,await records(requestId)))).catch(()=>out(requestId,'UNKNOWN','UNKNOWN'));
  }
  Object.defineProperty(globalThis,'NoiProxy',{value:Object.freeze({requestProxy,getRequestStatus,getReady,getReadinessDiagnostic,getRequestDiagnostic}),writable:false,configurable:false});
})();
