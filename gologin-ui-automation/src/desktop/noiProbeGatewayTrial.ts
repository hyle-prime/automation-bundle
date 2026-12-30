// Trial-only, requires a pinned broker stream and proof service supplied by caller.
// No registration, signer, or production transport is implemented here.
import type {Readable,Writable} from 'node:stream';
import {nativeFrame,type SignedAdmission,type NativeClaim,type NativeBrowserPeer} from './noiNativeGateway.js';
import {randomBytes} from 'node:crypto';
const origin='chrome-extension://oelcilnmihgpeihnmngcabdaolmcfdpj';
const hex=(x:unknown,n:number):x is string=>typeof x==='string'&&x.length===n&&/^[a-f0-9]+$/.test(x);
const obj=(x:unknown):x is Record<string,unknown>=>!!x&&typeof x==='object'&&!Array.isArray(x)&&Object.getPrototypeOf(x)===Object.prototype;
const exact=(x:Record<string,unknown>,keys:string[])=>Object.keys(x).length===keys.length&&keys.every(k=>Object.hasOwn(x,k));
export function acceptNoiProbeGateway(input:Readable,output:Writable,deps:{
 admit:(claim:NativeClaim)=>Promise<SignedAdmission>;
 isPending:(claim:NativeClaim,admission:SignedAdmission)=>boolean;
 release:(claim:NativeClaim,admission:SignedAdmission)=>void;
 observe:(claim:NativeClaim,peer:NativeBrowserPeer,probe:(signal:AbortSignal)=>Promise<boolean>,signal:AbortSignal)=>Promise<void>;
 onClose:()=>void;
}){
 let alive=true,buf=Buffer.alloc(0),busy=false;const closed=new AbortController(),seen=new Set<string>();
 let activeRelease:(()=>void)|undefined;
 let pending:{requestId:string;probeId:string;resolve:(x:boolean)=>void}|undefined;
 const resolveProbe=(value:boolean)=>{const row=pending as {requestId:string;probeId:string;resolve:(x:boolean)=>void}|undefined;pending=undefined;row?.resolve(value);};
 const stop=()=>{if(!alive)return;alive=false;closed.abort();pending?.resolve(false);pending=undefined;activeRelease?.();activeRelease=undefined;deps.onClose();};
 input.on('error',stop);input.on('close',stop);input.on('end',stop);output.on('error',stop);output.on('close',stop);
 let queuedBytes=0;
 function send(x:unknown,onFlushed?:()=>void){
  const frame=nativeFrame(x);if(!alive||output.destroyed||queuedBytes+frame.length>64*1304)throw Error('transport');
  queuedBytes+=frame.length;
  try{output.write(frame,(error?:Error|null)=>{queuedBytes-=frame.length;if(error){stop();return;}onFlushed?.();});}
  catch(error){queuedBytes-=frame.length;throw error;}
 }
 async function run(m:Record<string,unknown>){
  busy=true;const requestId=m.requestId as string, deadline=Date.now()+3500;
  const claim={origin,clientId:m.clientId as string,hello:m.hello as string};let signed:SignedAdmission|undefined,abandoned=false,released=false;
  const release=()=>{if(activeRelease===release)activeRelease=undefined;if(!released&&signed?.ok){released=true;deps.release(claim,signed);}};
  const proof=Promise.resolve().then(()=>deps.admit(claim)).then(x=>{if(abandoned&&x.ok)deps.release(claim,x);return x;});
  let timer:ReturnType<typeof setTimeout>|undefined;
  try {
   const timeout=new Promise<null>(resolve=>{timer=setTimeout(()=>resolve(null),Math.max(0,deadline-Date.now()));closed.signal.addEventListener('abort',()=>resolve(null),{once:true});});
   const result=await Promise.race([proof,timeout]);if(!result){abandoned=true;if(alive)send({requestId,response:{ok:false,error:'UNAVAILABLE'}});return;}
   signed=result;if(signed.ok)activeRelease=release;if(!alive){release();return;}
   if(!signed.ok){send({requestId,response:{ok:false,error:'UNAVAILABLE'}});return;}
   if(!deps.isPending(claim,signed)||!hex(signed.hello,130)||!signed.hello.startsWith('04')||!hex(signed.fingerprint,12)||!hex(signed.installationProof,128)){release();send({requestId,response:{ok:false,error:'UNAVAILABLE'}});return;}
   const scoped=new AbortController(),scope=AbortSignal.any([closed.signal,scoped.signal]);
   const probe=async(signal:AbortSignal)=>{
    if(!alive||scope.aborted||signal.aborted||pending||Date.now()>=deadline||!deps.isPending(claim,signed!))return false;
    const probeId=randomBytes(16).toString('hex');
    const result=new Promise<boolean>(resolve=>{pending={requestId,probeId,resolve};});
    try{send({requestId,response:{op:'probe',probeId}});}catch{resolveProbe(false);return false;}
    const cancelled=new Promise<boolean>(resolve=>{signal.addEventListener('abort',()=>resolve(false),{once:true});scope.addEventListener('abort',()=>resolve(false),{once:true});});
    const ok=await Promise.race([result,cancelled]);const activePending=pending as {probeId:string}|undefined;if(activePending?.probeId===probeId)pending=undefined;return ok&&!scope.aborted&&!signal.aborted;
   };
   let observeTimer:ReturnType<typeof setTimeout>|undefined;
   try {
    const wait=Promise.resolve().then(()=>deps.observe(claim,{pid:m.browserPid as number,created:m.browserCreated as string},probe,scope));
    const timeout=new Promise<void>(resolve=>{observeTimer=setTimeout(()=>{scoped.abort();resolve();},Math.max(0,Math.min(2500,deadline-Date.now())));scope.addEventListener('abort',()=>resolve(),{once:true});});
    await Promise.race([wait,timeout]);
   } catch {scoped.abort();} finally {if(observeTimer)clearTimeout(observeTimer);scoped.abort();pending?.resolve(false);pending=undefined;}
   if(!alive){release();return;}if(!deps.isPending(claim,signed)){release();send({requestId,response:{ok:false,error:'UNAVAILABLE'}});return;}
   send({requestId,response:{ok:true,hello:signed.hello,fingerprint:signed.fingerprint,installationProof:signed.installationProof}},()=>{if(activeRelease===release)activeRelease=undefined;});
  }catch{release();stop();}finally{if(timer)clearTimeout(timer);busy=false;}
 }
 input.on('data',(chunk:Buffer)=>{
  if(!alive)return;if(!Buffer.isBuffer(chunk)||buf.length+chunk.length>5200){stop();return;}buf=Buffer.concat([buf,chunk]);
  while(alive&&buf.length>=4){const n=buf.readUInt32LE(0);if(!n||n>1300){stop();return;}if(buf.length<n+4)return;
   const raw=buf.subarray(4,n+4);buf=buf.subarray(n+4);let m:unknown;try{m=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw));}catch{stop();return;}
   if(!obj(m)||!Buffer.from(JSON.stringify(m)).equals(raw)){stop();return;}
   if(exact(m,['requestId','op','probeId'])&&m.op==='probe-result'){
    if(!pending||m.requestId!==pending.requestId||m.probeId!==pending.probeId){stop();return;}const p=pending;pending=undefined;p.resolve(true);continue;
   }
   if(busy||activeRelease||!exact(m,['v','op','requestId','origin','clientId','hello','browserPid','browserCreated'])||m.v!==1||m.op!=='verified-native'||m.origin!==origin||!hex(m.requestId,32)||!hex(m.clientId,32)||!hex(m.hello,130)||!m.hello.startsWith('04')||!Number.isSafeInteger(m.browserPid)||(m.browserPid as number)<1||(m.browserPid as number)>2147483647||typeof m.browserCreated!=='string'||!/^[1-9][0-9]{0,18}$/.test(m.browserCreated)||BigInt(m.browserCreated)>9223372036854775807n){stop();return;}
   if(seen.has(m.requestId as string)||seen.size>=4096){stop();return;}seen.add(m.requestId as string);void run(m);
  }
 });return stop;
}
