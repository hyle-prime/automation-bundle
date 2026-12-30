'use strict';
// V2 admits the two pinned regular-profile workers and their Options pages.
// Ready/diagnostics stay read-only; paid calls require the existing grant lane.
const NoiDual = (() => {
  const ids = Object.freeze(['mkgohmbhiedjbkcaakpmfkpoffonapeb','oeiofggfobphplhofdknonobekddbpgm']);
  const slot = id => 'noiDualV2.' + id;
  const paused = 'noiDualSuspendedV2';
  const revision = () => ({access:externalRankRevision, route:rankRevision});
  const active = rev => rev.access === externalRankRevision && NoiRank.externalRuntime();
  const regular = () => chrome.runtime.id === 'oelcilnmihgpeihnmngcabdaolmcfdpj' &&
    chrome.extension?.inIncognitoContext === false && NoiRank.externalRuntime();
  const known = id => ids.includes(id);
  const exact = (obj, ...keys) => !!obj && typeof obj==='object' && !Array.isArray(obj) &&
    Object.keys(obj).length===keys.length && keys.every(k=>Object.hasOwn(obj,k));
  const uuid = v => typeof v==='string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(v);
  const short = m => exact(m,'v','type','requestId') && m.v===2 && uuid(m.requestId);
  let auditTail=Promise.resolve();
  function audit(type) {
    const next=auditTail.then(async()=>{
      const key='noi.dual.audit.v2', prev=(await chrome.storage.local.get(key))[key]||{};
      const row={lastAt:Date.now()};
      for(const name of ['noi.dual.ready','noi.dual.diagnostics','noi.dual.session','noi.dual.start','noi.dual.status'])
        row[name]=(Number.isSafeInteger(prev[name])&&prev[name]>=0?prev[name]:0)+(name===type?1:0);
      await chrome.storage.local.set({[key]:row});
    });
    auditTail=next.catch(()=>{});
    return auditTail;
  }
  function role(s) {
    if (!regular() || !known(s?.id) || s.incognito===true || s.tab?.incognito ||
        (s.documentLifecycle!==undefined && s.documentLifecycle!=='active') ||
        (s.frameId!==undefined && s.frameId!==0)) return '';
    const origin='chrome-extension://'+s.id;
    if (s.tab===undefined && (s.origin===origin || s.origin===undefined) &&
        /^chrome-extension:\/\/(?:mkgohmbhiedjbkcaakpmfkpoffonapeb)\/(?:noi-free-worker\.js|noi-autoconnect-20261217-r2\.js|noi-bootstrap-worker\.js|noi-proxy-worker-api\.js|_generated_background_page\.html)$/.test(String(s.url || ''))) return 'worker';
    // Embedded Options do not have to have a tab or frameId.
    if (s.origin===origin && s.url===origin+'/noi-status/index.html' &&
        (s.tab===undefined || s.tab?.incognito===false)) return 'options';
    return '';
  }
  const enabled = async () => regular() && (await chrome.storage.local.get(paused))[paused]!==true;
  async function free(m,s) {
    if (!role(s) || m?.type!=='noi.dual.ready' || !short(m)) return null;
    const recent = (await NoiRank.recentNativeObservation())==='RECENT';
    const allowed = recent && await enabled();
    return {...m,mode:'NO_SPEND',native:recent?'RECENT':'UNCONFIRMED',rank:allowed?'ALLOWED':'NOT_ALLOWED'};
  }
  // Read-only diagnosis never enrolls, grants permission, or dispatches a job.
  async function diagnostics(m,s) {
    if (!role(s) || m?.type!=='noi.dual.diagnostics' || !short(m)) return null;
    const flags=await chrome.storage.local.get([paused,'noiRankAutoPaused']);
    const view=await NoiRank.view();
    let state='UNCONFIRMED';
    if (flags[paused]===true || flags.noiRankAutoPaused===true) state='REVOKED';
    else if (!await NoiRank.permitted() ||
        await chrome.permissions.contains({permissions:['nativeMessaging']})!==true) state='WAIT_PERMISSION';
    else if (view.pairing==='native-wait' || view.pairing==='offline' ||
        view.paired && await NoiRank.recentNativeObservation()!=='RECENT') state='WAIT_WINDOWS';
    else if (!view.paired) state='WAIT_PAIRING';
    return {...m,state};
  }
  const random = n => Array.from(crypto.getRandomValues(new Uint8Array(n)),b=>b.toString(16).padStart(2,'0')).join('');
  async function linkTag() {
    if (!await enabled()) return null;
    const link=(await NoiRank.local())[NoiRank.pairKey];
    if (!link?.paired || !link.native || !/^[a-f0-9]{32}$/.test(link.clientId) ||
        !/^[a-f0-9]{32}$/.test(link.epoch) || !/^[a-f0-9]{64}$/.test(link.key) ||
        (await chrome.storage.local.get('noiRankAutoPaused')).noiRankAutoPaused===true) return null;
    return NoiRank.proof(['noi-dual-v2',link.clientId,link.epoch,link.key]);
  }
  async function state(id,create=false) {
    if (!known(id)) return null;
    const tag=await linkTag();
    if (!tag) return null;
    const key=slot(id), stored=(await chrome.storage.session.get(key))[key];
    if (stored?.tag===tag && NoiExternalRank.allows(stored.grant,id) &&
        Array.isArray(stored.history) && stored.history.length<=8) return stored;
    if (!create || stored?.tag===tag) return null;
    const fresh={tag,grant:{id,session:random(16),requestPrefix:random(8)},history:[]};
    await chrome.storage.session.set({[key]:fresh});
    return fresh;
  }
  async function allowed(ext) {
    if (ext?.dual!==2 || !known(ext.owner)) return false;
    const g=(await state(ext.owner))?.grant;
    return NoiExternalRank.allows(g,ext.owner,ext.session) && !!NoiExternalRank.suffix(g,ext.requestId);
  }
  // Commit terminal receipts separately, never a route, link secret or callable intent.
  async function archive() {
    const last=(await NoiRank.local())[NoiRank.jobKey], ext=last?.external;
    if (ext?.dual!==2 || !['applied','failed','canceled'].includes(last.phase)) return;
    const row=await state(ext.owner);
    if (!row || !NoiExternalRank.owns(row.grant,last)) return;
    const valid = job => NoiExternalRank.result(row.grant,job?.external?.requestId,job).code!=='NOT_FOUND';
    if (!valid(last)) return;
    const history=row.history.filter(j=>valid(j) && j.external.requestId!==ext.requestId);
    history.push(last);
    if (history.length<=8) await chrome.storage.session.set({[slot(ext.owner)]:{...row,history}});
  }
  async function suspend(persist) {
    if (persist) await chrome.storage.local.set({[paused]:true});
    await chrome.storage.session.remove(ids.map(slot));
  }
  const parse = m => m?.v===2 && typeof m.session==='string' && /^[a-f0-9]{32}$/.test(m.session) &&
    typeof m.requestId==='string' && /^[a-f0-9]{16}\./.test(m.requestId) && uuid(m.requestId.slice(17)) &&
    ((m.type==='noi.dual.status' && exact(m,'v','type','requestId','session')) ||
      (m.type==='noi.dual.start' && exact(m,'v','type','requestId','session','region','protocol') &&
       typeof m.region==='string' && /^(?:Rand|[A-Z]{2})$/.test(m.region) && ['http','socks5'].includes(m.protocol)));
  function result(requestId, fields) {
    const {code,state,acceptance}=fields;
    const base={v:2,type:'noi.dual.result',requestId,code,ok:code==='APPLIED'};
    if (base.ok) return {...base,state,proxy:fields.proxy,scheme:fields.scheme,ms:fields.ms,tested:fields.tested,failed:fields.failed};
    if (acceptance==='NOT_SENT' || acceptance==='REFUSED') return {...base,acceptance};
    return {...base,...(state?{state}:{}),...(acceptance?{acceptance}:{})};
  }
  async function paid(m,s,rev) {
    if (!active(rev) || !['options','worker'].includes(role(s))) return null;
    const id=s.id, requestId=m.requestId;
    const reject = code => result(requestId,{code,acceptance:'NOT_SENT'});
    if (m.type==='noi.dual.session') {
      if (!short(m) || await NoiRank.recentNativeObservation()!=='RECENT') return null;
      const row=await state(id,true);
      if (!row || !active(rev)) return null;
      return {...m,code:'SESSION',session:row.grant.session,requestPrefix:row.grant.requestPrefix};
    }
    if (!parse(m)) return null;
    const row=await state(id), grant=row?.grant;
    if (!NoiExternalRank.allows(grant,id,m.session) || !NoiExternalRank.suffix(grant,requestId) || !active(rev)) return null;
    const same = j => j?.external?.dual===2 && NoiExternalRank.owns(grant,j) && j.external.requestId===requestId;
    const current=(await NoiRank.local())[NoiRank.jobKey];
    const previous=same(current)?current:row.history.find(same);
    if (m.type==='noi.dual.status') {
      if (previous?.phase==='applying' && !rankApplying && active(rev)) {
        await NoiRank.finish(previous,'failed','INTERRUPTED');
        await archive();
        return result(requestId,{code:'FAILED',state:'failed',acceptance:previous.acceptance||'UNKNOWN'});
      }
      if (!active(rev)) return null;
      const out=NoiExternalRank.result(grant,requestId,previous);
      if (out.code==='PENDING' && !rankPolling) pollRank();
      return result(requestId,out);
    }
    if (previous) {
      if (previous.external.region!==m.region || previous.external.scheme!==m.protocol) return reject('ID_CONFLICT');
      const out=NoiExternalRank.result(grant,requestId,previous);
      return out.code==='NOT_FOUND'?reject('DUPLICATE'):result(requestId,out);
    }
    const reserve = commit => NoiExternalRank.reserve(grant,requestId,m.region,m.protocol,commit);
    const budget=await reserve(false);
    if (budget==='ID_CONFLICT'||budget==='DUPLICATE') return reject(budget);
    if (fetchBusy || NoiRank.active(current) || current?.phase==='applying' || current?.uncertain) return reject('BUSY');
    if (budget) return reject(budget);
    const mayDispatch=()=>active(rev) && rev.route===rankRevision && !fetchBusy;
    if (!mayDispatch() || await NoiRank.recentNativeObservation()!=='RECENT') return reject('APP_NOT_READY');
    const raw=await settings.get({incognito:false}), control=Noi.classify(raw);
    if (raw?.incognitoSpecific===true || !Noi.writable({control},true)) return reject('LOCKED');
    const route=await NoiRank.proof(raw);
    const external={dual:2,owner:id,session:m.session,requestId,region:m.region,scheme:m.protocol,created:Date.now()};
    const beforeStart=async()=>{
      if (!mayDispatch() || !await allowed(external)) return false;
      const fresh=await settings.get({incognito:false});
      return fresh?.incognitoSpecific!==true && Noi.writable({control:Noi.classify(fresh)},true) &&
        await NoiRank.proof(fresh)===route && mayDispatch();
    };
    let out;
    try {
      // Manual cancel or a settings change may have finalized the previous job outside pollRank.
      if (current?.external?.dual===2) await archive();
      out=await NoiRank.submitExternal({region:m.region,protocol:m.protocol,external,route,
        reserve:()=>reserve(true),beforeStart,mayDispatch});
    } catch {return reject('UNAVAILABLE');}
    if (out.code==='PENDING' && active(rev)) pollRank();
    if (out.acceptance==='REFUSED') await archive();
    if (!active(rev)) return null;
    return result(requestId,out);
  }
  function receive(m,s,respond) {
    if (known(s?.id) && ['noi.dual.ready','noi.dual.diagnostics'].includes(m?.type)) {
      void Promise.all([NoiRank.view(),chrome.storage.session.get('noiNativeRecentlyConfirmedV2')]).then(([view,observations])=>chrome.storage.local.set({['noi.dual.sender-evidence.v2.'+s.id]:{
        at:Date.now(),id:s.id,hasTab:s.tab!==undefined,
        frameId:s.frameId??null,lifecycle:s.documentLifecycle??null,
        regular:regular(),role:role(s),native:{paired:view.paired,native:view.native,paused:view.paused,
          pairing:view.pairing??null,online:view.online,
          confirmedAt:Number.isSafeInteger(observations.noiNativeRecentlyConfirmedV2?.at)?observations.noiNativeRecentlyConfirmedV2.at:null}}})).catch(()=>{});
    }
    const source=role(s);
    if (!source || !m || m.v!==2) return false;
    if (m.type==='noi.dual.ready' || m.type==='noi.dual.diagnostics') {
      audit(m.type).then(()=>m.type==='noi.dual.ready'?free(m,s):diagnostics(m,s)).then(respond,()=>respond(null));
      return true;
    }
    if (!['options','worker'].includes(source) || !['noi.dual.session','noi.dual.start','noi.dual.status'].includes(m.type)) return false;
    const rev=revision();
    // Synchronously take the same serialization slot used by popup edits and v1 starts.
    queue(async()=>{await audit(m.type);return paid(m,s,rev);}).then(r=>respond(active(rev)?r:null),()=>respond(null));
    return true;
  }
  return Object.freeze({known,free,receive,archive,allowed,suspend});
})();

