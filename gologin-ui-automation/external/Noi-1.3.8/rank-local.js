'use strict';
// Authenticated, session-only IPC with the existing Electron app. It never
// handles a proxy route; the worker serializes intent, readback, and application.
const NoiRank = (() => {
  const HOST = 'http://127.0.0.1:18479';
  const nativeHost = 'com.noi.orbita_session', nativeId = 'oelcilnmihgpeihnmngcabdaolmcfdpj';
  const nativeKey = 'noiRankNative', renewKey = 'noiRankNativeRenew';
  const observeKey = 'noiNativeRecentlyConfirmedV2';
  const observationMaxMs = 330_000; // signed own heartbeat already runs every 3–5 minutes
  const monoTime = () => globalThis.performance?.timeOrigin+globalThis.performance?.now();
  const observationTag = async link => hex(await digest(enc.encode(
    JSON.stringify(['noi-native-readiness-observation-v2',link.clientId,link.epoch,link.key]))));
  async function noteNativeObservation(signedNativeLink, revision) {
    try {
      const at=Date.now(), mono=monoTime();
      if (!Number.isSafeInteger(at) || !Number.isFinite(mono) ||
          !await externalAccess(signedNativeLink,revision)) return;
      const tag=await observationTag(signedNativeLink);
      if(revision!==disconnectRevision || !await externalAccess(signedNativeLink,revision))return;
      // Session-only, no additional keys or endpoints; caller requests never write.
      await chrome.storage.session.set({[observeKey]:{at,mono,tag}});
    } catch { /* Optional UI evidence: failure stays unconfirmed. */ }
  }
  async function clearNativeObservation(revision) {
    try {
      if(revision===disconnectRevision) await chrome.storage.session.remove(observeKey);
    } catch { /* The short proof TTL and paused/epoch checks remain. */ }
  }
  async function recentNativeObservation() {
    const revision=disconnectRevision;
    try {
      if(!externalRuntime())return 'UNCONFIRMED';
      const first=await chrome.storage.session.get([pairKey,observeKey]);
      const link=first[pairKey], row=first[observeKey];
      const fresh=value=>{
        const now=Date.now(), mono=monoTime();
        return exactKeys(value,['at','mono','tag']) && Number.isSafeInteger(value.at) &&
          Number.isFinite(value.mono) && Number.isFinite(mono) &&
          typeof value.tag==='string' && /^[a-f0-9]{64}$/.test(value.tag) &&
          now>=value.at && now-value.at<=observationMaxMs &&
          mono>=value.mono && mono-value.mono<=observationMaxMs;
      };
      if(!fresh(row) || !await externalAccess(link,revision) ||
         row.tag!==await observationTag(link) || !await externalAccess(link,revision))
        return 'UNCONFIRMED';
      const second=await chrome.storage.session.get([pairKey,observeKey]), current=second[observeKey];
      return revision===disconnectRevision && sameNative(link,second[pairKey]) &&
        fresh(current) && current.tag===row.tag && current.at===row.at && current.mono===row.mono
        ? 'RECENT' : 'UNCONFIRMED';
    } catch {return 'UNCONFIRMED';}
  }
  const healthAlarm = 'noi.rank.native-health', healthKey = 'noiRankHealthAt';
  // Provision this public SPKI out of band. Never learn a pin from a reply.
  const installationSpki = "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEPVBiwwq0fnNJiw4NvCzX8ZXE8mv8fRlCQb-U0LbEUNqoMGUhBXBkPWlrUM3junWb0W-bovRmWXir-SifZFNHcg";
  const validInstallationPin = () => typeof installationSpki==='string' &&
    /^[A-Za-z0-9_-]{122}$/.test(installationSpki);
  const externalRuntime = () => chrome.runtime.id===nativeId && validInstallationPin() &&
    typeof chrome.runtime.sendNativeMessage==='function' && !chrome.extension?.inIncognitoContext;
  const exactKeys=(v,names)=>!!v && typeof v==='object' && !Array.isArray(v) &&
    Object.keys(v).length===names.length && names.every(n=>Object.hasOwn(v,n));
  // An in-flight reply must not restore a connection after Ngắt.
  let disconnectRevision = 0;
  const permission = {origins:['http://127.0.0.1/*']};
  const pairKey = 'noiRankPair', jobKey = 'noiRankJob';
  const alarm = 'noi.rank.poll';
  const autoAlarm = 'noi.rank.auto-link', autoKey = 'noiRankAuto', pauseKey = 'noiRankAutoPaused';
  const readyPollMs = 30_000, pendingMaxAge = 120_000;
  let linkQueue = Promise.resolve();
  const linkOp = fn => { const next=linkQueue.then(fn); linkQueue=next.catch(()=>{}); return next; };
  const isPaused = async () => (await chrome.storage.local.get(pauseKey))[pauseKey] === true;
  const clearAuto = () => chrome.alarms.clear(autoAlarm).catch(()=>{});
  const autoAt = when => chrome.alarms.create(autoAlarm,{when});
  const enc = new TextEncoder();
  const hex = x => Array.from(new Uint8Array(x), b => b.toString(16).padStart(2,'0')).join('');
  const unhex = x => Uint8Array.from(x.match(/../g) || [], b => parseInt(b,16));
  const digest = async x => new Uint8Array(await crypto.subtle.digest('SHA-256',x));
  const random = () => hex(crypto.getRandomValues(new Uint8Array(16)));
  const validEpoch = x => typeof x==='string' && /^[a-f0-9]{32}$/.test(x);
  async function permitted() {
    try { return await chrome.permissions.contains(permission) === true; }
    catch { return false; }
  }
  const local = () => chrome.storage.session.get([pairKey, jobKey]);
  const saveJob = job => chrome.storage.session.set({[jobKey]:job});
  const active = job => ['starting','queued','running'].includes(job?.phase);
  function failure(code, message) {return Object.assign(new Error(message),{code});}
  function needLink() {return failure('NOT_PAIRED','Kết nối Nối với ứng dụng Windows trước.');}
  const networkError = () => failure('LOCAL','Không liên lạc được với ứng dụng Windows. Kiểm tra mục Kết nối với Nối đang bật và Orbita cho phép mạng cục bộ. Nối không tự gửi lại lượt đo.');
  async function requirePermission() {
    if (!await permitted()) throw failure('PERMISSION','Trình duyệt chưa cấp quyền kết nối 127.0.0.1 cho Nối. Kiểm tra quyền khi cài hoặc cập nhật tiện ích.');
  }

  function stable(value) {
    if (Array.isArray(value)) return value.map(stable);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.keys(value).sort().map(k => [k,stable(value[k])]));
    }
    return value;
  }
  const proof = async settings => hex(await digest(enc.encode(JSON.stringify(stable(settings)))));
  async function readBody(response) {
    if (!response.body || Number(response.headers.get('content-length')) > 4096) throw networkError();
    const body=response.body.getReader(), decode=new TextDecoder('utf-8',{fatal:true});
    let size=0,text='';
    try {
      for (;;) {
        const part=await body.read();
        if(part.done) return text+decode.decode();
        size+=part.value.byteLength;
        if(size>4096) {void body.cancel().catch(()=>{}); throw networkError();}
        text+=decode.decode(part.value,{stream:true});
      }
    } finally {body.releaseLock();}
  }
  async function post(path, body, headers={}, timeout=3500, mayDispatch) {
    await requirePermission();
    if (mayDispatch && (!externalRuntime() || await chrome.permissions.contains({permissions:['nativeMessaging']})!==true))
      throw failure('RANK_DISABLED','Quyền đo đã đổi. Nối không gửi lượt đo.');
    const ctrl=new AbortController(), timer=setTimeout(()=>ctrl.abort(),timeout);
    try {
      // No async boundary between the final intent check and dispatch.
      if (mayDispatch && !mayDispatch()) throw failure('RANK_DISABLED','Quyền đo hoặc cấu hình đã đổi. Nối không gửi lượt đo.');
      const response=await fetch(HOST+path,{
        method:'POST', headers:{'Content-Type':'application/json',...headers}, body,
        redirect:'error', cache:'no-store', mode:'cors', credentials:'omit',
        referrerPolicy:'no-referrer', signal:ctrl.signal
      });
      if(response.status===401 || response.status===403) {
        throw failure('LINK_INVALID','App không chấp nhận kết nối. Kiểm tra app đang bật kết nối. Nếu vẫn lỗi, ngắt kết nối trong Nối và ghép lại.');
      }
      if(!response.ok) throw networkError();
      const raw=await readBody(response);
      return {raw, mac:response.headers.get('X-Noi-Mac')};
    } catch(error) {throw ['LINK_INVALID','RANK_DISABLED'].includes(error?.code) ? error : networkError();}
    finally {clearTimeout(timer);ctrl.abort();}
  }
  async function discover() {
    try {
      const reply=JSON.parse((await post('/v1/probe','{}',{},650)).raw);
      return reply?.ok===true && reply.ready===true;
    } catch { return false; }
  }
  function nativeReply(message) {
    return new Promise(resolve=>{
      const timer=setTimeout(()=>resolve(null),5000);
      try {
        chrome.runtime.sendNativeMessage(nativeHost,message,reply=>{
          const error=chrome.runtime.lastError;
          clearTimeout(timer);
          resolve(error ? null : reply);
        });
      } catch { clearTimeout(timer); resolve(null); }
    });
  }
  async function newPairRequest(clientId) {
    const own=await crypto.subtle.generateKey({name:'ECDH',namedCurve:'P-256'},false,['deriveBits']);
    const hello=hex(await crypto.subtle.exportKey('raw',own.publicKey));
    return {clientId,own,hello};
  }
  async function derivePair(request, reply) {
    const {clientId,own,hello}=request;
    if(reply?.ok!==true || typeof reply.hello!=='string' || !/^04[a-f0-9]{128}$/.test(reply.hello) ||
      typeof reply.fingerprint!=='string' || !/^[a-f0-9]{12}$/.test(reply.fingerprint)) {
      throw failure('PAIR','Mở cửa sổ ghép nối trong ứng dụng Windows trước.');
    }
    const pub=await crypto.subtle.importKey('raw',unhex(reply.hello),{name:'ECDH',namedCurve:'P-256'},false,[]);
    const shared=new Uint8Array(await crypto.subtle.deriveBits({name:'ECDH',public:pub},own.privateKey,256));
    const origin='chrome-extension://'+chrome.runtime.id;
    const transcript=enc.encode(['noi-rank-v1',origin,clientId,hello,reply.hello].join('\n'));
    const material=new Uint8Array(shared.length+transcript.length);
    material.set(shared); material.set(transcript,shared.length);
    const key=await digest(material), fingerprint=hex(await digest(key)).slice(0,12);
    shared.fill(0);material.fill(0);
    if(fingerprint!==reply.fingerprint) {
      key.fill(0);
      throw failure('PAIR','Mã đối chiếu không khớp. Không chấp thuận ghép nối.');
    }
    const pending={clientId,key:hex(key),fingerprint,paired:false,created:Date.now()};
    key.fill(0);
    return pending;
  }

  async function verifyInstallation(request, reply) {
    if(!validInstallationPin() || !reply || typeof reply!=='object' || Array.isArray(reply) ||
      Object.keys(reply).length!==4 ||
      !['ok','hello','fingerprint','installationProof'].every(k=>Object.hasOwn(reply,k)) ||
      reply.ok!==true || typeof reply.hello!=='string' || !/^04[a-f0-9]{128}$/.test(reply.hello) ||
      typeof reply.fingerprint!=='string' || !/^[a-f0-9]{12}$/.test(reply.fingerprint) ||
      typeof reply.installationProof!=='string' || !/^[a-f0-9]{128}$/.test(reply.installationProof)) return false;
    const spki=Uint8Array.from(atob(installationSpki.replace(/-/g,'+').replace(/_/g,'/')+'=='), x=>x.charCodeAt(0));
    const key=await crypto.subtle.importKey('spki',spki,{name:'ECDSA',namedCurve:'P-256'},false,['verify']);
    const frame=JSON.stringify(['noi-native-install-v1','chrome-extension://'+nativeId,
      request.clientId,request.hello,reply.hello,reply.fingerprint]);
    return crypto.subtle.verify({name:'ECDSA',hash:'SHA-256'},key,unhex(reply.installationProof),enc.encode(frame));
  }

  // Native transport admission is never interchangeable with HTTP /v1/pair.
  // This runs inside linkOp; direct UI pairing and disconnect share that queue.
  async function autoNative(replace) {
    const waiting={phase:'native-wait',online:false}, manual={phase:'manual',online:false};
    if(chrome.runtime.id!==nativeId || typeof chrome.runtime.sendNativeMessage!=='function')
      return validInstallationPin() ? manual : null;
    if(!validInstallationPin()) return manual;
    const attemptKey=replace ? renewKey : nativeKey;
    const {[attemptKey]:state}=await chrome.storage.session.get(attemptKey);
    const tries=state?.tries || 0, now=Date.now();
    if(!replace && state?.halted) return manual;
    const revision=disconnectRevision;
    const access=async()=>{
      if(revision!==disconnectRevision || await isPaused() || !await permitted()) return false;
      try {
        return await chrome.permissions.contains({permissions:['nativeMessaging']})===true &&
          revision===disconnectRevision;
      } catch { return false; }
    };
    const allowed=async()=>{
      if(!await access()) return false;
      const values=await local();
      const current=values[pairKey], job=values[jobKey];
      return revision===disconnectRevision &&
        (replace ? current?.native===true && current?.paired===true &&
          current?.clientId===replace.clientId && current?.key===replace.key : !current) &&
        !active(job) && job?.phase!=='applying' && !job?.uncertain;
    };
    if(!await allowed()) return manual;
    if((state?.next||0)>now) {
      if(!replace && typeof chrome.alarms.get==='function' && !await chrome.alarms.get(autoAlarm) &&
         revision===disconnectRevision) await autoAt(state.next);
      return waiting;
    }
    const jitter=limit=>Math.floor(crypto.getRandomValues(new Uint32Array(1))[0]/2**32*limit);
    if(replace) {
      // Renewals already run from the signed health alarm or a new user request.
      await chrome.storage.session.set({[renewKey]:{tries:1,next:now+32_000+jitter(8_000)}});
    } else {
      // Keep the two quick startup attempts. If the app starts later, wake only
      // once per interval, then at most once per 3–5 min while it stays offline.
      const delayed=tries>=2, step=Math.min(4,state?.step||0);
      const base=[32_000,42_000,72_000,120_000,180_000][step];
      const next=now+base+jitter(step===4 ? 120_000 : base/4);
      const liveBudget=state?.until>now;
      const plan={tries:Math.min(2,tries+1),step:Math.min(4,step+1),next,
        hits:liveBudget ? state.hits : 0,until:liveBudget ? state.until : 0};
      // A single pre-armed one-shot survives worker suspension. Nothing here
      // sends a job or uses a proxy. The unauthenticated probe is a hint ONLY.
      await autoAt(plan.next);
      await chrome.storage.session.set({[nativeKey]:plan,[autoKey]:waiting});
      if(!await allowed()) { await clearAuto(); return manual; }
      if(delayed) {
        if(plan.hits>=3 || !await discover()) return waiting;
        if(!await allowed()) { await clearAuto(); return manual; }
        // Even a continuously positive local probe can prompt at most three
        // delayed host starts per ten-minute budget. Reserve before dispatch.
        if(!plan.until) plan.until=now+600_000;
        if(++plan.hits===3) plan.next=Math.max(plan.next,plan.until+jitter(8_000));
        await chrome.storage.session.set({[nativeKey]:plan});
        if(plan.next!==next) await autoAt(plan.next);
      }
    }
    let trusted;
    try {
      const request=await newPairRequest(random());
      if(!await allowed()) return manual;
      const reply=await nativeReply({v:1,op:'enroll',clientId:request.clientId,hello:request.hello});
      if(!replace && (reply===null || (reply?.ok===false && Object.keys(reply).length===2 &&
          ['BRIDGE_OFF','UNAVAILABLE'].includes(reply.error)))) return waiting;
      if(!await verifyInstallation(request,reply)) throw needLink();
      const candidate=await derivePair(request,reply);
      if(!await allowed()) return manual;
      const confirmed=await refreshLink(candidate,1800);
      if(!confirmed.paired) throw needLink();
      trusted=confirmed;
      if(!await allowed()) return manual;
      await chrome.storage.session.set({[pairKey]:{...trusted,native:true},[autoKey]:{phase:'native-ready',online:true}});
      const keep=await access();
      if(!keep || revision!==disconnectRevision) {
        await chrome.storage.session.remove(pairKey);
        await chrome.storage.session.set({[autoKey]:manual});
        return manual;
      }
      trusted=undefined;
      await noteNativeObservation({...confirmed,native:true},revision);
      await clearAuto();
      await armHealth().catch(()=>{});
      return {phase:'native-ready',online:true};
    } catch(error) {
      if(!replace && error?.code==='LOCAL') return waiting;
      // Malformed replies, invalid proof or a failed signed confirmation are
      // not ordinary downtime. Stop automatic discovery for this session.
      if(!replace) {
        await chrome.storage.session.set({[nativeKey]:{halted:true}});
        await clearAuto();
      }
      await chrome.storage.session.set({[autoKey]:manual});
      return manual;
    } finally {
      if(trusted) void signed('/v1/revoke',{epoch:trusted.epoch},trusted,1000).catch(()=>{});
    }
  }
  // Alarms are one-shot; never use a persistent host or send work on health.
  async function armHealth() {
    const revision=disconnectRevision;
    const values=await chrome.storage.session.get([pairKey,healthKey]);
    const link=values[pairKey];
    if(!link?.paired || link.native!==true || await isPaused() || revision!==disconnectRevision) return;
    const existing=values[healthKey];
    if(Number.isFinite(existing) && existing>Date.now()) return;
    const jitter=(crypto.getRandomValues(new Uint32Array(1))[0]/2**32)*120_000;
    const when=Date.now()+180_000+Math.floor(jitter);
    await chrome.alarms.create(healthAlarm,{when});
    if(revision!==disconnectRevision) {
      await chrome.alarms.clear(healthAlarm);
      return;
    }
    await chrome.storage.session.set({[healthKey]:when});
  }
  function checkNativeHealth() {
    return linkOp(async()=>{
      const revision=disconnectRevision;
      const values=await chrome.storage.session.get([pairKey,jobKey,healthKey]);
      const link=values[pairKey], job=values[jobKey];
      if(!link?.paired || link.native!==true || await isPaused() || revision!==disconnectRevision) return;
      if(values[healthKey]>Date.now()) return; // Ignore early or duplicate delivery.
      try {
        if(active(job) || job?.phase==='applying' || job?.uncertain) return;
        try {
          const ready=await refreshLink(link,1500);
          if(ready.paired) {
            if(sameNative(link,ready)) await noteNativeObservation(ready,revision);
            else await clearNativeObservation(revision);
            return;
          }
          await clearNativeObservation(revision);
        } catch(error) {
          await clearNativeObservation(revision);
          // Transient local/LNA failures and a forged response don't justify
          // reenrollment: wait for next health alarm instead.
          if(!['LINK_INVALID','NOT_PAIRED'].includes(error?.code)) return;
        }
        if(await isPaused() || revision!==disconnectRevision) return;
        await autoNative(link);
      } finally {
        if(revision===disconnectRevision) await armHealth().catch(()=>{});
      }
    });
  }
  async function beginPair() {
    await requirePermission();
    if (active((await local())[jobKey])) throw failure('BUSY','Hủy hoặc chờ lượt đo đang chạy trước.');
    const {noiRankNamespace:prior}=await chrome.storage.local.get('noiRankNamespace');
    const namespace=/^[a-f0-9]{32}$/.test(prior ?? '') ? prior : random();
    if(namespace!==prior) await chrome.storage.local.set({noiRankNamespace:namespace});
    // A fresh session nonce prevents copied/synced profile data sharing a pairing.
    const clientId=hex(await digest(enc.encode(namespace+random()))).slice(0,32);
    const request=await newPairRequest(clientId);
    const reply=JSON.parse((await post('/v1/pair',JSON.stringify({clientId,hello:request.hello}))).raw);
    const pending=await derivePair(request,reply);
    if (await isPaused()) {
      void revokeOnApp(pending).catch(()=>{});
      return false;
    }
    await chrome.storage.session.set({[pairKey]:pending});
    return true;
  }
  async function signed(path, input, pair, timeout, mayDispatch) {
    if(!pair?.key || !pair.clientId) throw needLink();
    const nonce=random(), time=String(Date.now()), body=JSON.stringify(input);
    const key=await crypto.subtle.importKey('raw',unhex(pair.key),{name:'HMAC',hash:'SHA-256'},false,['sign','verify']);
    const signText=(direction,payload)=>enc.encode([direction,path,nonce,time,payload].join('\n'));
    const result=await post(path,body,{
      'X-Noi-Client':pair.clientId,'X-Noi-Nonce':nonce,'X-Noi-Time':time,
      'X-Noi-Mac':hex(await crypto.subtle.sign('HMAC',key,signText('request',body)))
    },timeout,mayDispatch);
    if(!/^[a-f0-9]{64}$/.test(result.mac ?? '') ||
      !await crypto.subtle.verify('HMAC',key,unhex(result.mac),signText('response',result.raw))) {
      throw failure('SIGNATURE','Không xác nhận được phản hồi của ứng dụng Windows. Không áp dụng proxy.');
    }
    const data=JSON.parse(result.raw);
    if(data?.ok!==true) throw Object.assign(failure(typeof data?.error==='string'?data.error:'RESPONSE',
      'Ứng dụng chưa nhận lượt đo. Kiểm tra ghép nối, hàng đợi hoặc hạn mức.'),
      {signedResponse:exactKeys(data,['ok','error']) && data.ok===false && typeof data.error==='string' && result.raw===JSON.stringify(data)});
    return data;
  }
  async function refreshLink(link, timeout) {
    const result=await signed('/v1/ready',{},link,timeout);
    if(!validEpoch(result.epoch)) throw failure('VERSION','Cần cập nhật ứng dụng Windows và Nối cùng nhau.');
    return {...link,paired:result.paired===true,epoch:result.epoch};
  }
  async function verifyGeneration(link, epoch) {
    const refreshed=await refreshLink(link,1000);
    if(!refreshed.paired || epoch!==refreshed.epoch) throw failure('SESSION_RESTARTED','Ứng dụng Windows đã mở lại.');
  }
  const nativeLink=link=>link?.paired===true && link.native===true && validEpoch(link.epoch) &&
    typeof link.clientId==='string' && /^[a-f0-9]{32}$/.test(link.clientId) &&
    typeof link.key==='string' && /^[a-f0-9]{64}$/.test(link.key);
  function sameNative(a,b) {
    return nativeLink(a) && nativeLink(b) && a.clientId===b.clientId && a.key===b.key && a.epoch===b.epoch;
  }
  async function externalAccess(link,revision=disconnectRevision) {
    if (!externalRuntime() || !nativeLink(link) || await isPaused() || !await permitted() ||
        await chrome.permissions.contains({permissions:['nativeMessaging']})!==true) return false;
    return revision===disconnectRevision && externalRuntime() && !await isPaused() &&
      sameNative((await local())[pairKey],link) && revision===disconnectRevision;
  }
  async function verifyExternalLink(link,epoch=link?.epoch) {
    const revision=disconnectRevision;
    if (!await externalAccess(link,revision)) throw needLink();
    const ready=await signed('/v1/ready',{},link,1500);
    if (!exactKeys(ready,['ok','paired','epoch']) || ready.paired!==true) throw needLink();
    if (ready.epoch!==epoch || epoch!==link.epoch) throw failure('SESSION_RESTARTED','Ứng dụng Windows đã mở lại.');
    if (!await externalAccess(link,revision)) throw needLink();
  }
  function externalReady() {
    return linkOp(async()=>verifyExternalLink((await local())[pairKey]));
  }
  function pair() {
    return linkOp(async()=>{
      await requirePermission();
      await chrome.storage.local.set({[pauseKey]:false});
      const {[pairKey]:existing}=await local();
      if(existing?.paired || existing?.fingerprint && Date.now()-(existing.created||0) < pendingMaxAge) return;
      const tracked={[autoKey]:{sent:true,phase:'pending'}};
      await chrome.storage.session.set(tracked);
      if(await beginPair()) await autoAt(Date.now()+readyPollMs);
    });
  }
  function ready() {
    return linkOp(async()=>{
      const {[pairKey]:link}=await local();
      if(!link || await isPaused()) throw needLink();
      // This is the user's explicit confirmation that the genuine app and
      // extension fingerprints match; an unpinned local endpoint cannot confirm it.
      const candidate=await refreshLink(link);
      if(await isPaused()) return;
      await chrome.storage.session.set({[pairKey]:candidate});
      if(candidate.paired) await clearAuto();
      else throw failure('WAIT_APPROVAL','Chưa thấy app Windows chấp thuận mã này. So mã rồi xác nhận trong app trước.');
    });
  }
  async function revokeOnApp(link) {
    const current=await refreshLink(link);
    await signed('/v1/revoke',{epoch:current.epoch},current);
  }
  function autoPair(trigger='wake') {
    return linkOp(async()=>{
      const remembered=(await chrome.storage.session.get([pairKey,autoKey]));
      const link=remembered[pairKey];
      const prev=remembered[autoKey] || {};
      // Bootstrap is serialized with startup/health. Never rearm a due health
      // alarm or replace any existing native/manual pair from a worker wake.
      if(trigger==='bootstrap' && link) return {online:prev.online===true};
      const put=async data=>{
        await chrome.storage.session.set({[autoKey]:data});
        return data;
      };
      if(await isPaused() || link?.paired) {
        await clearAuto();
        if(link?.native===true) await armHealth().catch(()=>{});
        return {online:prev.online===true};
      }
      if(!await permitted()) { await clearAuto(); return put({...prev,phase:'blocked',online:false}); }
      const now=Date.now();
      if(link?.fingerprint) {
        const deadline=(link.created||0)+pendingMaxAge, due=now>=deadline;
        if(prev.phase==='reported' || !due && ((prev.checks||0)>=5 || (prev.next||0)>now &&
            !(trigger==='popup' && !prev.popupCheck && now-(prev.checkedAt||0)>3_000))) return prev;
        const checks=(prev.checks||0)+1;
        const tick={...prev,checks,next:Math.min(now+readyPollMs,deadline),checkedAt:now,
          popupCheck:prev.popupCheck || trigger==='popup',phase:'pending',sent:true};
        await put(tick);
        // Readiness reports are signed. They do not grant trust by themselves
        // to the first app key observed by a fresh profile.
        try {
          const status=await refreshLink(link,1200);
          if(await isPaused()) return {online:false};
          if(status.paired) {
            await clearAuto();
            return put({...tick,online:true,phase:'reported'});
          }
        } catch { /* bounded local-only readiness check */ }
        if(await isPaused()) { await clearAuto(); return {online:false}; }
        if(due) {
          await chrome.storage.session.remove(pairKey);
          await clearAuto();
          return put({...tick,phase:'expired',sent:true});
        }
        if(checks<5) await autoAt(tick.next);
        else await autoAt(deadline);
        return tick;
      }
      const native=await autoNative();
      if(native) return native;
      const tries=prev.tries||0;
      const popupFallback=trigger==='popup' && tries>=3 && !prev.popupFallback;
      if(prev.sent || tries>=3 && !popupFallback || (prev.next||0)>now && !popupFallback) return prev;
      const delay=[30_000,60_000,90_000][tries] || 0;
      const entry={...prev,tries:tries+1,next:now+delay,popupFallback:prev.popupFallback || popupFallback,phase:'looking'};
      await put(entry);
      const online=await discover();
      if(await isPaused()) {await clearAuto();return {online:false};}
      if(!online) {
        const offline=await put({...entry,online:false,phase:'offline'});
        if(entry.tries<3) await autoAt(offline.next);
        else await clearAuto();
        return offline;
      }
      // Persist the one-time dispatch before starting ECDH; missing replies
      // or a service worker restart cannot silently send another pair request.
      const sent=await put({...entry,online:true,sent:true,phase:'pending',next:now+readyPollMs});
      try {
        if(await beginPair()) await autoAt(sent.next);
      } catch { await clearAuto(); return put({...sent,phase:'manual'}); }
      return sent;
    });
  }
  async function submit(input) {
    const {[pairKey]:link,[jobKey]:before}=await local();
    if(active(before) || before?.phase==='applying' || before?.uncertain) return;
    if(!link?.paired || await isPaused()) throw needLink();
    const revision=disconnectRevision;
    const region=typeof input.region==='string' ? input.region.trim() : '';
    if(!/^(Rand|[A-Za-z]{2})$/i.test(region) || !['http','socks5'].includes(input.protocol)) {
      throw failure('INPUT','Chọn mã quốc gia hai chữ cái hoặc Rand và đúng giao thức.');
    }
    // Renewal is tied to this explicit fresh submit, never background status
    // or an old request. HTTP failure itself does not authorize anything.
    let refreshed;
    try {
      refreshed=await refreshLink(link);
      if(!refreshed.paired) throw needLink();
    } catch(error) {
      if(link.native!==true || !['LINK_INVALID','NOT_PAIRED'].includes(error?.code)) throw error;
      const renewed=await linkOp(async()=>{
        if(revision!==disconnectRevision || await isPaused() || revision!==disconnectRevision) return null;
        const outcome=await autoNative(link);
        if(outcome?.phase!=='native-ready') return null;
        return (await local())[pairKey];
      });
      if(!renewed?.paired || renewed.native!==true || renewed.clientId===link.clientId) throw error;
      refreshed=renewed;
    }
    const current=await local(), currentJob=current[jobKey];
    if(await isPaused() || revision!==disconnectRevision || current[pairKey]?.clientId!==refreshed.clientId ||
      active(currentJob) || currentJob?.phase==='applying' || currentJob?.uncertain) return;
    const id=random(), job={id,epoch:refreshed.epoch,phase:'starting',created:Date.now(),clientId:refreshed.clientId,
      protocol:input.protocol,route:input.route,tabId:input.tabId};
    await saveJob(job);
    // Persist intent before the cost-incurring POST. Do not resend it after timeout.
    try {
      await chrome.alarms.create(alarm,{delayInMinutes:0.5,periodInMinutes:0.5});
      if(await isPaused() || revision!==disconnectRevision) {
        await finish(job,'canceled','CANCELED');
        return;
      }
      const result=await signed('/v1/start',{id,region,protocol:job.protocol,epoch:job.epoch},refreshed);
      if(!['queued','running','done'].includes(result.state)) throw failure('RESPONSE','Không xác nhận được lượt đo.');
      await saveJob({...job,phase:result.state==='queued'?'queued':'running',position:result.position});
    } catch(error) {
      // Even if the server accepted POST and the reply was lost, poll this UUID
      // read-only. No user click in the same pending job can resubmit.
      if(['LOCAL','SIGNATURE','RESPONSE'].includes(error.code)) {
        await saveJob({...job,phase:'running',uncertain:true});
      } else {
        await finish(job,'failed',error.code);
        throw error;
      }
    }
  }
  // Explicit external start only. Do not auto-enroll, renew, reset pause,
  // use a legacy pair, retry a POST, or fall back to the provider.
  function submitExternal(input){
    return linkOp(async()=>{
      const revision=disconnectRevision;
      const initial=await local(), link=initial[pairKey], previous=initial[jobKey];
      if (active(previous) || previous?.phase==='applying' || previous?.uncertain) return {code:'BUSY',acceptance:'NOT_SENT'};
      await verifyExternalLink(link);
      if (!await input.beforeStart() || !await externalAccess(link,revision))
        return {code:'RANK_DISABLED',acceptance:'NOT_SENT'};
      const blocked=await input.reserve();
      if(blocked)return {code:blocked,acceptance:'NOT_SENT'};
      const id=random(), job={id,epoch:link.epoch,phase:'starting',created:Date.now(),clientId:link.clientId,
        protocol:input.protocol,route:input.route,tabId:null,external:input.external};
      // Commit intent before alarms and dispatch. A restart after recording
      // "starting" can only poll the UUID, never run this submission again.
      await saveJob(job);
      let dispatched=false, accepted=false;
      try {
        await chrome.alarms.create(alarm,{delayInMinutes:0.5,periodInMinutes:0.5});
        if (!await externalAccess(link,revision) || !await input.beforeStart())
          throw failure('RANK_DISABLED','Quyền đo hoặc cấu hình đã đổi. Nối không gửi lượt đo.');
        const result=await signed('/v1/start',{id,region:input.region,protocol:job.protocol,epoch:job.epoch},link,undefined,()=>{
          // This callback runs synchronously immediately before the actual
          // fetch invocation: no crypto/storage/task boundary follows it.
          if(revision!==disconnectRevision || !externalRuntime() || !input.mayDispatch())return false;
          dispatched=true;
          return true;
        });
        const queued=result.state==='queued' && exactKeys(result,['ok','state','position']) &&
          Number.isInteger(result.position) && result.position>=1 && result.position<=4;
        const started=['running','canceled','failed'].includes(result.state) && exactKeys(result,['ok','state']);
        const done=result.state==='done' && exactKeys(result,['ok','state','winner']) && validWinner(result.winner,job);
        if (!queued && !started && !done) throw failure('RESPONSE','Không xác nhận được lượt đo.');
        accepted=true;
        await saveJob({...job,phase:queued?'queued':'running',position:queued?result.position:undefined,acceptance:'ACCEPTED'});
        return {code:'PENDING',state:queued?'queued':'running',acceptance:'ACCEPTED'};
      } catch(error) {
        if (!dispatched) {
          const code=['RANK_DISABLED','PERMISSION','NOT_PAIRED'].includes(error.code)?error.code:'UNAVAILABLE';
          await finish(job,'failed',code,undefined,'NOT_SENT').catch(()=>{});
          return {code,acceptance:'NOT_SENT'};
        }
        if (error.signedResponse===true && ['SESSION_LIMIT','RATE_LIMIT','QUEUE_FULL','BUSY'].includes(error.code)) {
          await finish(job,'failed',error.code,undefined,'REFUSED').catch(()=>{});
          return {code:error.code,state:'failed',acceptance:'REFUSED'};
        }
        // Any other error AFTER dispatch could have spent. Preserve the
        // original UUID; only signed status may clear the uncertainty.
        await saveJob({...job,phase:'running',uncertain:!accepted,acceptance:accepted?'ACCEPTED':'UNKNOWN'}).catch(()=>{});
        return {code:'PENDING',state:'running',acceptance:accepted?'ACCEPTED':'UNKNOWN'};
      }
    });
  }
  function validWinner(w,job) {
    return !!w && w.protocol===job.protocol && Number.isFinite(w.ms) && w.ms>=0 && w.ms<=10000 &&
      Number.isInteger(w.tested) && w.tested>=1 && w.tested<=30 &&
      Number.isInteger(w.failed) && w.failed>=0 && w.failed<w.tested &&
      typeof w.proxy==='string' && /^\d{1,3}(?:\.\d{1,3}){3}:[1-9]\d{0,4}$/.test(w.proxy);
  }
  async function poll(externalAllowed) {
    const {[pairKey]:link,[jobKey]:job}=await local();
    if(!active(job)) { await chrome.alarms.clear(alarm).catch(()=>{}); return null; }
    if(!validEpoch(job.epoch)) return {job,phase:'failed',reason:'SESSION_RESTARTED'};
    if(job.external && (!externalAllowed || !await externalAllowed(job.external) || !await externalAccess(link)))
      return {job,phase:'canceled',reason:'RANK_DISABLED'};
    if(Date.now()-job.created>330000 || job.external && Date.now()<job.created ||
       !link?.paired || job.clientId!==link.clientId || !await permitted()) {
      return {job,phase:'failed',reason:'EXPIRED'};
    }
    try {
      const result=await signed('/v1/status',{id:job.id,epoch:job.epoch},link);
      if(result.state==='done'){
        const w=result.winner;
        if(!validWinner(w,job) || job.external && !exactKeys(result,['ok','state','winner'])) {
          return {job,phase:'failed',reason:'RESPONSE'};
        }
        return {job,phase:'winner',winner:w,accepted:true};
      }
      if(['queued','running','failed','canceled'].includes(result.state)) {
        if (job.external && (result.state==='queued'
          ? !exactKeys(result,['ok','state','position']) || !Number.isInteger(result.position) || result.position<1 || result.position>4
          : !exactKeys(result,['ok','state']))) return {job,phase:'failed',reason:'RESPONSE'};
        return {job,phase:result.state,position:result.position,accepted:true};
      }
      return {job,phase:'failed',reason:'RESPONSE'};
    } catch(error) {
      // An unauthenticated/delayed response cannot provide a result to apply.
      // Leave existing job ID intact through short network interruptions.
      if(error.code==='LOCAL') return null;
      return {job,phase:'failed',reason:error.code};
    }
  }
  async function finish(job, phase, reason, winner, acceptance) {
    await saveJob({id:job.id,phase,reason,ms:winner?.ms,tested:winner?.tested,failed:winner?.failed,
      // Retain owner-scoped receipt only, never a submittable route or tab.
      ...(job.external ? {external:job.external,doneAt:Date.now(),
        acceptance:acceptance || job.acceptance || 'UNKNOWN',
        ...(phase==='applied' && winner ? {resultProxy:winner.proxy} : {})} : {}),
    });
    await chrome.alarms.clear(alarm).catch(()=>{});
  }
  async function cancel(reason='CANCELED') {
    const {[pairKey]:link,[jobKey]:job}=await local();
    if(!active(job)) return;
    await finish(job,'canceled',reason);
    if(link?.paired && job.clientId===link.clientId && validEpoch(job.epoch) &&
        (!job.external || externalRuntime() && nativeLink(link))) {
      void signed('/v1/cancel',{id:job.id,epoch:job.epoch},link).catch(()=>{});
    }
  }
  async function forget() {
    disconnectRevision++;
    // Persist opt-out before waiting behind a possible pending handshake.
    await chrome.storage.local.set({[pauseKey]:true});
    await clearAuto();
    return linkOp(async()=>{
      await clearAuto(); // A pending startup handshake may have armed a late wake.
      const {[pairKey]:link}=await local();
      await cancel();
      await chrome.storage.session.remove(pairKey);
      await clearNativeObservation(disconnectRevision);
      await chrome.storage.session.remove(healthKey);
      await chrome.alarms.clear(healthAlarm).catch(()=>{});
      if(link) {
        try { await revokeOnApp(link); }
        catch { throw failure('LOCAL_REVOKE','Đã ngắt trong Nối. Chưa xác nhận xóa ghép nối ở ứng dụng Windows.'); }
      }
    });
  }
  // Internal action popup only. A view must never create a native session or
  // silently re-enroll an old one. A fresh signed response binds to this epoch.
  async function visibleReady() {
    if(!validInstallationPin()) return {legacy:true};
    if(chrome.runtime.id!==nativeId) return null;
    const revision=disconnectRevision;
    return linkOp(async()=>{
      const eligible=async()=>{
        const {[pairKey]:link,[jobKey]:job}=await local();
        if(!link?.native || !link.paired || active(job) || job?.phase==='applying' || job?.uncertain ||
            await isPaused() || !await permitted() ||
            await chrome.permissions.contains({permissions:['nativeMessaging']})!==true ||
            revision!==disconnectRevision) return null;
        return link;
      };
      const before=await eligible();
      if(!before) return null;
      const ready=await refreshLink(before,1500);
      const checkedAt=Date.now(), current=await eligible();
      return ready.paired && ready.epoch===before.epoch && current?.clientId===before.clientId &&
        current.epoch===before.epoch && current.key===before.key ? {verified:before.fingerprint,checkedAt} : null;
    });
  }
  async function view() {
    const {[pairKey]:link,[jobKey]:job,[autoKey]:pairing}=await chrome.storage.session.get([pairKey,jobKey,autoKey]);
    return {automatic:validInstallationPin(),paired:link?.paired===true, native:link?.native===true, fingerprint:link?.fingerprint,paused:await isPaused(),
      pairing:pairing?.phase, online:pairing?.online===true,
      job:job && {phase:job.phase,position:job.position,reason:job.reason,
        ms:job.ms,tested:job.tested,failed:job.failed,
        ...(job.external ? {external:true,...(Number.isSafeInteger(job.doneAt)?{doneAt:job.doneAt}:{})} : {})}};
  }
  return {permission,alarm,autoAlarm,healthAlarm,checkNativeHealth,recentNativeObservation,permitted,autoPair,discover,pair,ready,verifyGeneration,externalRuntime,externalReady,verifyExternalLink,submit,submitExternal,poll,finish,cancel,forget,visibleReady,view,proof,local,saveJob,active,pairKey,jobKey};
})();
