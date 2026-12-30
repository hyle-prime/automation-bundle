'use strict';
// Session-only consent, budget and receipts. No network or proxy API here.
const NoiExternalRank = (() => {
  const key='noiExternalRankGrant', ledger='noiExternalRankReceipts';
  const maxIntents=8, minInterval=60_000, resultTTL=300_000, maxRun=330_000;
  const token=x=>typeof x==='string' && /^[a-f0-9]{32}$/.test(x);
  const prefix=x=>typeof x==='string' && /^[a-f0-9]{16}$/.test(x);
  const digestText=x=>typeof x==='string' && /^[a-f0-9]{64}$/.test(x);
  const senderId=x=>typeof x==='string' && /^[a-p]{32}$/.test(x);
  const refusal=code=>['SESSION_LIMIT','RATE_LIMIT','QUEUE_FULL','BUSY'].includes(code);
  const requestId=x=>typeof x==='string' && /^[A-Za-z0-9._:-]{1,64}$/.test(x);
  const keys=(obj,expected)=>!!obj && typeof obj==='object' && !Array.isArray(obj) &&
    Object.keys(obj).length===expected.length && expected.every(k=>Object.hasOwn(obj,k));
  const read=async()=> (await chrome.storage.session.get(key))[key];
  const write=grant=>chrome.storage.session.set({[key]:grant});
  const stop=()=>chrome.storage.session.remove(key);
  const allows=(g,id,session)=>keys(g,['id','session','requestPrefix']) && senderId(id) && g.id===id && token(g.session) && prefix(g.requestPrefix) &&
    (session===undefined || session===g.session);
  const suffix=(g,id)=>requestId(id) && prefix(g?.requestPrefix) && id.startsWith(g.requestPrefix+'.') &&
    /^[A-Za-z0-9_-]{1,47}$/.test(id.slice(17)) ? id.slice(17) : null;
  const owns=(g,job)=>!!job?.external && allows(g,job.external.owner,job.external.session);
  async function grant(id) {
    if (!senderId(id)) throw Error('ID của tiện ích không hợp lệ.');
    const previous=await read();
    if(allows(previous,id))return;
    const random=n=>Array.from(crypto.getRandomValues(new Uint8Array(n)),b=>b.toString(16).padStart(2,'0')).join('');
    await write({id,session:random(16),requestPrefix:random(8)});
  }
  function parse(msg){
    if(!requestId(msg?.requestId))return null;
    if(msg.type==='noi.rankSession'){
      if(keys(msg,['type','requestId']))return {type:msg.type};
      return keys(msg,['type','requestId','checkReady']) && msg.checkReady===true
        ? {type:msg.type,checkReady:true} : null;
    }
    if(!token(msg.session))return null;
    if(msg.type==='noi.rankStatus')return keys(msg,['type','requestId','session'])?{type:msg.type,session:msg.session}:null;
    if(msg.type!=='noi.rankStart' || !keys(msg,['type','requestId','session','region','scheme']) ||
       !['http','socks5'].includes(msg.scheme) || typeof msg.region!=='string' || !/^(?:Rand|[a-z]{2})$/i.test(msg.region))return null;
    return {type:msg.type,session:msg.session,region:msg.region.toLowerCase()==='rand'?'Rand':msg.region.toUpperCase(),scheme:msg.scheme};
  }
  const operation=type=>['noi.rankSession','noi.rankStart','noi.rankStatus'].includes(type);
  const digest=async input=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(input))),b=>b.toString(16).padStart(2,'0')).join('');
  const mtime=()=>globalThis.performance?.timeOrigin+globalThis.performance?.now();
  async function reserve(g,id,region,scheme,commit){
    // Called only from the worker's serialized queue. No limit reset when
    // grant/owner changes, on worker unload, or on signed app restart.
    const semanticId=suffix(g,id);
    if(!allows(g,g?.id) || !semanticId)return 'INVALID_REQUEST_ID';
    const byId=await digest(JSON.stringify([g.id,semanticId]));
    const marker=await digest(JSON.stringify([g.id,semanticId,region,scheme]));
    const storage=await chrome.storage.session.get(ledger);
    const used=Object.hasOwn(storage,ledger)?storage[ledger]:[];
    const valid=(row,i)=>Array.isArray(row) && row.length===4 && digestText(row[0]) && digestText(row[1]) &&
      Number.isSafeInteger(row[2]) && row[2]>=0 && Number.isFinite(row[3]) && row[3]>=0 &&
      (i===0 || row[2]-used[i-1][2]>=minInterval && row[3]-used[i-1][3]>=minInterval);
    if(!Array.isArray(used) || used.length>maxIntents || !used.every(valid) ||
       new Set(used.map(row=>row[0])).size!==used.length)return 'UNAVAILABLE';
    const existing=used.find(row=>row[0]===byId);
    if(existing)return existing[1]===marker?'DUPLICATE':'ID_CONFLICT';
    if(used.length>=maxIntents)return 'PROFILE_SESSION_LIMIT';
    const wall=Date.now(), mono=mtime();
    if(!Number.isSafeInteger(wall) || wall<0 || !Number.isFinite(mono) || mono<0)return 'UNAVAILABLE';
    const previous=used.at(-1);
    // A wall-clock jump alone cannot shorten the monotonic interval, and a
    // monotonic discontinuity is conservative. No eviction or refundable slot.
    if(previous && (wall-previous[2]<minInterval || mono-previous[3]<minInterval))return 'PROFILE_RATE_LIMIT';
    if(commit)await chrome.storage.session.set({[ledger]:[...used,[byId,marker,wall,mono]]});
    return null;
  }
  function result(g,id,job,now=Date.now()){
    if(!owns(g,job) || job.external.requestId!==id || !Number.isSafeInteger(job.external.created) ||
       now<job.external.created || now-job.external.created>resultTTL+maxRun ||
       (job.doneAt && (now<job.doneAt || now-job.doneAt>resultTTL)))return {code:'NOT_FOUND'};
    const state=job.phase;
    const acceptance=['UNKNOWN','ACCEPTED','REFUSED','NOT_SENT'].includes(job.acceptance)?job.acceptance:'UNKNOWN';
    if(['starting','queued','running','applying'].includes(state))return {code:'PENDING',state,
      acceptance:acceptance==='ACCEPTED'?'ACCEPTED':'UNKNOWN'};
    if(state==='applied' && acceptance==='ACCEPTED' && typeof job.resultProxy==='string')
      return {code:'APPLIED',state,proxy:job.resultProxy,scheme:job.external.scheme,ms:job.ms,tested:job.tested,failed:job.failed};
    if(['failed','canceled'].includes(state)){
      if(state==='failed' && acceptance==='REFUSED' && refusal(job.reason))
        return {code:job.reason,state,acceptance:'REFUSED'};
      const allowed=['EXPIRED','SESSION_RESTARTED','ROUTE_CHANGED','RANK_DISABLED','INTERRUPTED',
        'RESPONSE','SIGNATURE','LINK_INVALID','NOT_CONFIRMED','LOCKED','REJECTED','CANCELED','UNKNOWN_JOB'];
      return {code:state==='failed'?'FAILED':'CANCELED',state,
        reason:allowed.includes(job.reason) || refusal(job.reason) ? job.reason : undefined,acceptance};
    }
    return {code:'FAILED',state:'failed',reason:'RESPONSE',acceptance:'UNKNOWN'};
  }
  return Object.freeze({refusal,read,grant,stop,allows,owns,suffix,parse,operation,reserve,result});
})();
