'use strict';
// Authenticated, session-only IPC with the existing Electron app. It never
// handles a proxy route; the worker serializes intent, readback, and application.
const NoiRank = (() => {
  const HOST = 'http://127.0.0.1:18479';
  const permission = {origins:['http://127.0.0.1/*']};
  const pairKey = 'noiRankPair', jobKey = 'noiRankJob';
  const alarm = 'noi.rank.poll';
  const enc = new TextEncoder();
  const hex = x => Array.from(new Uint8Array(x), b => b.toString(16).padStart(2,'0')).join('');
  const unhex = x => Uint8Array.from(x.match(/../g) || [], b => parseInt(b,16));
  const digest = async x => new Uint8Array(await crypto.subtle.digest('SHA-256',x));
  const random = () => hex(crypto.getRandomValues(new Uint8Array(16)));
  const permitted = () => chrome.permissions.contains(permission);
  const local = () => chrome.storage.session.get([pairKey, jobKey]);
  const saveJob = job => chrome.storage.session.set({[jobKey]:job});
  const active = job => ['starting','queued','running'].includes(job?.phase);
  function failure(code, message) {return Object.assign(new Error(message),{code});}
  function needLink() {return failure('NOT_PAIRED','Kết nối Nối với ứng dụng Windows trước.');}
  const networkError = () => failure('LOCAL','Không liên lạc được với ứng dụng Windows. Không gửi lại lượt đo tự động.');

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
  async function post(path, body, headers={}) {
    if (!(await permitted())) throw failure('PERMISSION','Trình duyệt chưa cấp quyền kết nối ứng dụng Windows.');
    const ctrl=new AbortController(), timer=setTimeout(()=>ctrl.abort(),3500);
    try {
      const response=await fetch(HOST+path,{
        method:'POST', headers:{'Content-Type':'application/json',...headers}, body,
        redirect:'error', cache:'no-store', mode:'cors', credentials:'omit',
        referrerPolicy:'no-referrer', signal:ctrl.signal
      });
      if(response.status===401 || response.status===403) {
        throw failure('LINK_INVALID','Kết nối Windows đã hết hiệu lực. Hãy ghép nối lại.');
      }
      if(!response.ok) throw networkError();
      const raw=await readBody(response);
      return {raw, mac:response.headers.get('X-Noi-Mac')};
    } catch(error) {throw error?.code==='LINK_INVALID' ? error : networkError();}
    finally {clearTimeout(timer);ctrl.abort();}
  }
  async function pair() {
    if (active((await local())[jobKey])) throw failure('BUSY','Hủy hoặc chờ lượt đo đang chạy trước.');
    const {noiRankNamespace:prior}=await chrome.storage.local.get('noiRankNamespace');
    const namespace=/^[a-f0-9]{32}$/.test(prior ?? '') ? prior : random();
    if(namespace!==prior) await chrome.storage.local.set({noiRankNamespace:namespace});
    // A fresh session nonce prevents copied/synced profile data sharing a pairing.
    const clientId=hex(await digest(enc.encode(namespace+random()))).slice(0,32);
    const own=await crypto.subtle.generateKey({name:'ECDH',namedCurve:'P-256'},false,['deriveBits']);
    const hello=hex(await crypto.subtle.exportKey('raw',own.publicKey));
    const reply=JSON.parse((await post('/v1/pair',JSON.stringify({clientId,hello}))).raw);
    if(reply?.ok!==true || !/^04[a-f0-9]{128}$/.test(reply.hello ?? '') ||
      !/^[a-f0-9]{12}$/.test(reply.fingerprint ?? '')) throw failure('PAIR','Mở cửa sổ ghép nối trong ứng dụng Windows trước.');
    const pub=await crypto.subtle.importKey('raw',unhex(reply.hello),{name:'ECDH',namedCurve:'P-256'},false,[]);
    const shared=new Uint8Array(await crypto.subtle.deriveBits({name:'ECDH',public:pub},own.privateKey,256));
    const origin='chrome-extension://'+chrome.runtime.id;
    const transcript=enc.encode(['noi-rank-v1',origin,clientId,hello,reply.hello].join('\n'));
    const material=new Uint8Array(shared.length+transcript.length);
    material.set(shared); material.set(transcript,shared.length);
    const key=await digest(material), fingerprint=hex(await digest(key)).slice(0,12);
    if(fingerprint!==reply.fingerprint) throw failure('PAIR','Mã đối chiếu không khớp. Không chấp thuận ghép nối.');
    await chrome.storage.session.set({[pairKey]:{clientId,key:hex(key),fingerprint,paired:false}});
  }
  async function signed(path, input, pair) {
    if(!pair?.key || !pair.clientId) throw needLink();
    const nonce=random(), time=String(Date.now()), body=JSON.stringify(input);
    const key=await crypto.subtle.importKey('raw',unhex(pair.key),{name:'HMAC',hash:'SHA-256'},false,['sign','verify']);
    const signText=(direction,payload)=>enc.encode([direction,path,nonce,time,payload].join('\n'));
    const result=await post(path,body,{
      'X-Noi-Client':pair.clientId,'X-Noi-Nonce':nonce,'X-Noi-Time':time,
      'X-Noi-Mac':hex(await crypto.subtle.sign('HMAC',key,signText('request',body)))
    });
    if(!/^[a-f0-9]{64}$/.test(result.mac ?? '') ||
      !await crypto.subtle.verify('HMAC',key,unhex(result.mac),signText('response',result.raw))) {
      throw failure('SIGNATURE','Không xác nhận được phản hồi của ứng dụng Windows. Không áp dụng proxy.');
    }
    const data=JSON.parse(result.raw);
    if(data?.ok!==true) throw failure(typeof data?.error==='string'?data.error:'RESPONSE',
      'Ứng dụng chưa nhận lượt đo. Kiểm tra ghép nối, hàng đợi hoặc hạn mức.');
    return data;
  }
  async function ready() {
    const {[pairKey]:link}=await local();
    if(!link) throw needLink();
    const result=await signed('/v1/ready',{},link);
    await chrome.storage.session.set({[pairKey]:{...link,paired:result.paired===true}});
  }
  async function submit(input) {
    const {[pairKey]:link,[jobKey]:before}=await local();
    if(active(before)) return;
    if(!link?.paired) throw needLink();
    const region=typeof input.region==='string' ? input.region.trim() : '';
    if(!/^(Rand|[A-Za-z]{2})$/i.test(region) || !['http','socks5'].includes(input.protocol)) {
      throw failure('INPUT','Chọn mã quốc gia hai chữ cái hoặc Rand và đúng giao thức.');
    }
    const id=random(), job={id,phase:'starting',created:Date.now(),clientId:link.clientId,
      protocol:input.protocol,route:input.route,tabId:input.tabId};
    await saveJob(job);
    // Persist intent before the cost-incurring POST. Do not resend it after timeout.
    try {
      await chrome.alarms.create(alarm,{delayInMinutes:0.5,periodInMinutes:0.5});
      const result=await signed('/v1/start',{id,region,protocol:job.protocol},link);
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
  async function poll() {
    const {[pairKey]:link,[jobKey]:job}=await local();
    if(!active(job)) { await chrome.alarms.clear(alarm).catch(()=>{}); return null; }
    if(Date.now()-job.created>330000 || !link?.paired || job.clientId!==link.clientId || !await permitted()) {
      return {job,phase:'failed',reason:'EXPIRED'};
    }
    try {
      const result=await signed('/v1/status',{id:job.id},link);
      if(result.state==='done'){
        const w=result.winner;
        if(!w || w.protocol!==job.protocol || !Number.isFinite(w.ms) || w.ms<0 || w.ms>10000 ||
          !Number.isInteger(w.tested) || w.tested<1 || w.tested>30 ||
          !Number.isInteger(w.failed) || w.failed<0 || w.failed>=w.tested ||
          typeof w.proxy!=='string' || !/^\d{1,3}(?:\.\d{1,3}){3}:[1-9]\d{0,4}$/.test(w.proxy)) {
          return {job,phase:'failed',reason:'RESPONSE'};
        }
        return {job,phase:'winner',winner:w};
      }
      if(['queued','running','failed','canceled'].includes(result.state)) {
        return {job,phase:result.state,position:result.position};
      }
      return {job,phase:'failed',reason:'RESPONSE'};
    } catch(error) {
      // An unauthenticated/delayed response cannot provide a result to apply.
      // Leave existing job ID intact through short network interruptions.
      if(error.code==='LOCAL') return null;
      return {job,phase:'failed',reason:error.code};
    }
  }
  async function finish(job, phase, reason, winner) {
    await saveJob({id:job.id,phase,reason,ms:winner?.ms,tested:winner?.tested,failed:winner?.failed,
      // No submittable intent or tab identifier is retained after termination.
    });
    await chrome.alarms.clear(alarm).catch(()=>{});
  }
  async function cancel(reason='CANCELED') {
    const {[pairKey]:link,[jobKey]:job}=await local();
    if(!active(job)) return;
    await finish(job,'canceled',reason);
    if(link?.paired && job.clientId===link.clientId) void signed('/v1/cancel',{id:job.id},link).catch(()=>{});
  }
  async function forget() {
    const {[pairKey]:link}=await local();
    await cancel();
    await chrome.storage.session.remove(pairKey);
    if(link) void signed('/v1/revoke',{},link).catch(()=>{});
  }
  async function view() {
    const {[pairKey]:link,[jobKey]:job}=await local();
    return {paired:link?.paired===true, fingerprint:link?.fingerprint,
      job:job && {phase:job.phase,position:job.position,reason:job.reason,
        ms:job.ms,tested:job.tested,failed:job.failed}};
  }
  return {permission,alarm,permitted,pair,ready,submit,poll,finish,cancel,forget,view,proof,local,saveJob,active,pairKey,jobKey};
})();
