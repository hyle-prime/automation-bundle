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
  let tail=Promise.resolve();
  function serial(fn) {const next=tail.then(fn,fn);tail=next.catch(()=>{});return next;}
  async function send(message) {
    let timer;
    try {
      return await Promise.race([chrome.runtime.sendMessage(target,message),new Promise(resolve=>{timer=setTimeout(()=>resolve(null),6000);})]);
    } catch {return null;} finally {clearTimeout(timer);}
  }
  async function getReady() {
    if(!eligible()) return {state:'UNAVAILABLE',ready:false};
    const r=(await chrome.storage.session.get('noi.auto.ready.v2'))['noi.auto.ready.v2'];
    const ready=r?.state==='READY' && Number.isFinite(r.expiresAt) && Date.now()>=r.checkedAt && Date.now()<r.expiresAt;
    return {state:ready?'READY':(r?.state==='READY'?'EXPIRED':r?.state||'UNCONFIRMED'),ready};
  }
  async function lock(fn) {
    if(!eligible() || typeof navigator?.locks?.request!=='function') return out('', 'UNAVAILABLE');
    return navigator.locks.request(pendingKey,{ifAvailable:true},l=>l?fn():out('','BUSY'));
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
      delete data.jobs[logicalId];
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
  async function requestProxy(input) {
    if(!exact(input,['region','protocol','requestId']) || !uuid(input.requestId) ||
       !/^(?:Rand|[A-Z]{2})$/.test(input.region) || !['http','socks5'].includes(input.protocol)) return out(input?.requestId||'','INVALID_INPUT');
    return serial(()=>lock(async()=>{
      const data=await records(input.requestId), prior=data.row;
      if(prior) return prior.region===input.region && prior.protocol===input.protocol ? status(input.requestId,data) : out(input.requestId,'ID_CONFLICT');
      if((await chrome.storage.session.get(pendingKey))[pendingKey]) return out(input.requestId,'BUSY');
      if(!(await getReady()).ready) return out(input.requestId,'APP_NOT_READY');
      const grantId=crypto.randomUUID();
      const grant=await send({v:2,type:'noi.dual.session',requestId:grantId});
      if(!exact(grant,['v','type','requestId','code','session','requestPrefix']) || grant.v!==2 ||
         grant.type!=='noi.dual.session' || grant.requestId!==grantId || grant.code!=='SESSION' ||
         !/^[a-f0-9]{32}$/.test(grant.session) || !/^[a-f0-9]{16}$/.test(grant.requestPrefix)) return out(input.requestId,'NOT_PAIRED');
      const job={requestId:grant.requestPrefix+'.'+input.requestId,session:grant.session,region:input.region,protocol:input.protocol,createdAt:Date.now(),polls:0};
      data.row={...input,state:'DISPATCH_RESERVED',acceptance:'UNKNOWN',updatedAt:Date.now()};
      // Tombstone is durable BEFORE dispatch. A crash here can lose work, never duplicate paid work.
      try {await chrome.storage.local.set({[receiptKey(input.requestId)]:data.row});}
      catch {return out(input.requestId,'STORAGE_FULL');} // Fail closed before any paid dispatch.
      data.jobs[input.requestId]=job;
      await chrome.storage.session.set({[jobsKey]:data.jobs,[pendingKey]:job});
      const r=await send({v:2,type:'noi.dual.start',requestId:job.requestId,session:job.session,region:job.region,protocol:job.protocol});
      return finish(input.requestId,job,r,data);
    })).catch(()=>out(input.requestId,'UNKNOWN','UNKNOWN'));
  }
  async function getRequestStatus(requestId) {
    if(!uuid(requestId)) return out(requestId,'INVALID_INPUT');
    return serial(()=>lock(async()=>status(requestId,await records(requestId)))).catch(()=>out(requestId,'UNKNOWN','UNKNOWN'));
  }
  Object.defineProperty(globalThis,'NoiProxy',{value:Object.freeze({requestProxy,getRequestStatus,getReady}),writable:false,configurable:false});
})();
