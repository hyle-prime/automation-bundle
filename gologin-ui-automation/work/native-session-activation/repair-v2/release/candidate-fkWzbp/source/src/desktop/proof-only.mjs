// Isolated proof-only service prototype. No filesystem, Electron, shell, network or RPC exposure.
// lease is a trusted in-process capability minted by a native stdio/parent verifier;
// it is NEVER a field from a request, argv or an environment variable.
import {createPrivateKey, createPublicKey, ECDH, randomBytes, sign, verify} from 'node:crypto';
import {performance} from 'node:perf_hooks';
const origin='chrome-extension://oelcilnmihgpeihnmngcabdaolmcfdpj';
const denied=Object.freeze({ok:false,error:'UNAVAILABLE'});
const randomId=()=>randomBytes(16).toString('hex');
const hex=(x,n)=>typeof x==='string' && x.length===n && /^[0-9a-f]+$/.test(x);
const exact=(x,keys)=>x!==null && typeof x==='object' &&
  Object.getPrototypeOf(x)===Object.prototype && Object.keys(x).length===keys.length && keys.every(k=>Object.hasOwn(x,k));
const point=x=>{
  try{return hex(x,130) && x.startsWith('04') && ECDH.convertKey(x,'prime256v1','hex','hex','uncompressed')===x}
  catch{return false}
};
function validPeer(lease,role){
  const id=lease?.pid;
  return lease?.role===role && Number.isSafeInteger(id) && id>0 && id<=0xffffffff &&
    lease.directRelativePid===id && (role==='desktop' ?
      lease.stdinServerPid===id && lease.stdoutServerPid===id :
      lease.directSpawnHandle===true && lease.privateInheritedStdio===true) &&
    lease.sameWindowsUser===true && lease.sameInteractiveSession===true &&
    lease.pinnedApp===true && lease.pinnedAsar===true && lease.verifiedReceipt===true && lease.live()===true;
}
function keyPin(pin){
  if(typeof pin!=='string'||!/^[A-Za-z0-9_-]{122}$/.test(pin))throw Error();
  const pub=createPublicKey({key:Buffer.from(pin,'base64url'),type:'spki',format:'der'});
  if(pub.asymmetricKeyType!=='ec' || pub.asymmetricKeyDetails?.namedCurve!=='prime256v1' ||
    pub.export({type:'spki',format:'der'}).toString('base64url')!==pin)throw Error();
  return pub;
}
function openKey(cipher,safeStorage,pin){
  let decoded;
  try{
    if(!Buffer.isBuffer(cipher)||cipher.length<1||cipher.length>4096||safeStorage.isEncryptionAvailable()!==true)throw Error();
    const b64=safeStorage.decryptString(cipher);
    if(typeof b64!=='string'||!/^[A-Za-z0-9_-]{1,512}$/.test(b64))throw Error();
    decoded=Buffer.from(b64,'base64url');
    if(decoded.toString('base64url')!==b64)throw Error();
    const k=createPrivateKey({key:decoded,type:'pkcs8',format:'der'});
    if(k.asymmetricKeyType!=='ec' || k.asymmetricKeyDetails?.namedCurve!=='prime256v1' ||
      createPublicKey(k).export({type:'spki',format:'der'}).toString('base64url')!==pin)throw Error();
    return k;
  }finally{decoded?.fill(0);if(Buffer.isBuffer(cipher))cipher.fill(0)}
}
const transcript=x=>Buffer.from(JSON.stringify(['noi-native-install-v1',origin,x.clientId,x.clientHello,x.serverHello,x.fingerprint]));
const encode=x=>{
  const bytes=Buffer.from(JSON.stringify(x));
  if(bytes.length>1300)throw Error();
  const frame=Buffer.alloc(4+bytes.length);frame.writeUInt32LE(bytes.length);bytes.copy(frame,4);return frame;
};
function wire({input,output},receive,end){
  let open=true,box=Buffer.alloc(0);
  const close=()=>{
    if(!open)return;
    open=false;box=Buffer.alloc(0);
    input.destroy();output.destroy();end();
  };
  for(const stream of [input,output]){stream.on('error',close);stream.once('close',close)}
  input.once('end',close);output.once('finish',close);
  input.on('data',buf=>{
    if(!open)return;
    try{
      if(!Buffer.isBuffer(buf)||box.length+buf.length>2608)throw Error();
      box=Buffer.concat([box,buf]);
      while(open && box.length>=4){
        const n=box.readUInt32LE();
        if(!n || n>1300)throw Error();
        if(box.length<n+4)return;
        const raw=box.subarray(4,n+4);
        const data=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw));
        if(!Buffer.from(JSON.stringify(data)).equals(raw))throw Error();
        box=box.subarray(n+4);receive(data);
      }
    }catch{close()}
  });
  return {close,send:data=>{if(!open || output.destroyed || !output.write(encode(data)))throw Error()}};
}
// readVerifiedCipher is fixed to the authorized vault by the trusted bootstrap;
// no client can pass a path/ciphertext/key. A real process MUST exit on shutdown.
export function attachNoiProofService({channel,lease,expectedSpki,safeStorage,readVerifiedCipher,exit}){
  let key,watch,closed=false,started=false;
  const epoch=randomId(), ids=new Set(), clients=new Set(), window=[];
  const assertParent=()=>{if(closed || !validPeer(lease,'desktop') || lease.protectedSession!==true)throw Error()};
  const link=wire(channel,r=>{
    assertParent();
    if(!key || !started || !exact(r,['v','op','epoch','id','time','origin','clientId','clientHello','serverHello','fingerprint']) ||
       r.v!==1||r.op!=='admission-proof'||r.epoch!==epoch||!hex(r.id,32)||ids.has(r.id)||
       !Number.isSafeInteger(r.time)||Math.abs(Date.now()-r.time)>2500 || r.origin!==origin ||
       !hex(r.clientId,32)||clients.has(r.clientId)||!point(r.clientHello)||!point(r.serverHello)||
       r.clientHello===r.serverHello||!hex(r.fingerprint,12)||ids.size>=4096)throw Error();
    ids.add(r.id);clients.add(r.clientId);
    const now=performance.now();
    while(window.length&&now-window[0]>=60000)window.shift();
    if(window.length>=64){link.send({v:1,op:'refused',epoch,id:r.id});return}
    window.push(now);
    const proof=sign('sha256',transcript(r),{key,dsaEncoding:'ieee-p1363'}).toString('hex');
    assertParent();
    link.send({v:1,op:'proof',epoch,id:r.id,proof});
  },()=>{
    closed=true;key=undefined;clearInterval(watch);ids.clear();clients.clear();window.length=0;
    try{lease.close()}finally{exit()}
  });
  void(async()=>{
    assertParent();keyPin(expectedSpki);
    watch=setInterval(()=>{try{assertParent()}catch{link.close()}},1000);watch.unref();
    const cipher=await readVerifiedCipher();
    try{
      assertParent();key=openKey(cipher,safeStorage,expectedSpki);assertParent();
      started=true;link.send({v:1,op:'proof-ready',epoch});
    }finally{if(Buffer.isBuffer(cipher))cipher.fill(0)}
  })().catch(link.close);
  return {close:link.close};
}
// App-private adapter. Only pass admit() the claim from the verified C#
// broker. There is no parameter allowing a caller to choose signed bytes,
// the server nonce, or an admission result. One outstanding request at a time.
export function openProofClient({channel,lease,expectedSpki,admitNative,releasePending}){
  let epoch,pub,pending,readyDone,closed=false,deadline;
  const ready=new Promise(resolve=>{readyDone=resolve});
  const check=()=>{if(closed||!validPeer(lease,'signer'))throw Error()};
  const settle=result=>{
    const p=pending;if(!p)return;
    pending=undefined;clearTimeout(p.timer);
    if(!result.ok){try{releasePending(p.claim,p.admission)}catch{}}
    p.resolve(result);
  };
  const link=wire(channel,r=>{
    check();
    if(!epoch){
      if(!exact(r,['v','op','epoch'])||r.v!==1||r.op!=='proof-ready'||!hex(r.epoch,32))throw Error();
      epoch=r.epoch;clearTimeout(deadline);readyDone(true);return;
    }
    if(!pending||r?.v!==1||r.epoch!==epoch||r.id!==pending.req.id)throw Error();
    if(exact(r,['v','op','epoch','id'])&&r.op==='refused'){settle(denied);return}
    if(!exact(r,['v','op','epoch','id','proof'])||r.op!=='proof'||!hex(r.proof,128)||
       !verify('sha256',transcript(pending.req),{key:pub,dsaEncoding:'ieee-p1363'},Buffer.from(r.proof,'hex')))throw Error();
    check();settle({...pending.admission,installationProof:r.proof});
  },()=>{closed=true;clearTimeout(deadline);readyDone(false);settle(denied);lease.close()});
  deadline=setTimeout(link.close,95000);deadline.unref();
  try{check();pub=keyPin(expectedSpki)}catch{link.close()}
  async function admit(claim){
    if(closed||!epoch||pending||!exact(claim,['origin','clientId','hello'])||claim.origin!==origin||
       !hex(claim.clientId,32)||!point(claim.hello))return denied;
    try{
      check();claim=Object.freeze({...claim});
      const admission=Object.freeze({...admitNative(claim)});
      if(admission.ok!==true)return admission.error==='BRIDGE_OFF'?{ok:false,error:'BRIDGE_OFF'}:denied;
      if(!exact(admission,['ok','hello','fingerprint'])||!point(admission.hello)||
        admission.hello===claim.hello||!hex(admission.fingerprint,12)){releasePending(claim,admission);return denied}
      const req={v:1,op:'admission-proof',epoch,id:randomId(),time:Date.now(),origin,clientId:claim.clientId,
        clientHello:claim.hello,serverHello:admission.hello,fingerprint:admission.fingerprint};
      return new Promise(resolve=>{
        pending={req,claim,admission,resolve,timer:setTimeout(link.close,1800)};
        try{check();link.send(req)}catch{link.close()}
      });
    }catch{link.close();return denied}
  }
  return {ready,admit,close:link.close};
}

