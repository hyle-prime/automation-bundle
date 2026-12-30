// Trial-only, requires a pinned broker stream and proof service supplied by caller.
// No registration, signer, or production transport is implemented here.
import type {Readable,Writable} from 'node:stream';
import {nativeFrame,type SignedAdmission,type NativeClaim,type NativeBrowserPeer} from './noiNativeGateway.js';
import {randomBytes} from 'node:crypto';
const origin='chrome-extension://mkgohmbhiedjbkcaakpmfkpoffonapeb';
const hex=(x:unknown,n:number):x is string=>typeof x==='string'&&x.length===n&&/^[a-f0-9]+$/.test(x);
const obj=(x:unknown):x is Record<string,unknown>=>!!x&&typeof x==='object'&&!Array.isArray(x)&&Object.getPrototypeOf(x)===Object.prototype;
const exact=(x:Record<string,unknown>,keys:string[])=>Object.keys(x).length===keys.length&&keys.every(k=>Object.hasOwn(x,k));
export type HelperDocumentClaim={nonce:string;attemptId:string;documentId:string;tabId:number};
type RouteResult={state:'CURRENT'|'UNKNOWN'|'REJECTED';revision?:string};
export function acceptHelperClaimGateway(input:Readable,output:Writable,deps:{
 admit:(claim:NativeClaim)=>Promise<SignedAdmission>;
 isPending:(claim:NativeClaim,admission:SignedAdmission)=>boolean;
 release:(claim:NativeClaim,admission:SignedAdmission)=>void;
 observe:(claim:NativeClaim,peer:NativeBrowserPeer,document:HelperDocumentClaim,probe:(signal:AbortSignal)=>Promise<boolean>,signal:AbortSignal,documentProbe:(signal:AbortSignal)=>Promise<boolean>,navigate:(value:Record<string,unknown>,signal:AbortSignal)=>Promise<string>,command:(value:Record<string,unknown>,signal:AbortSignal)=>Promise<string>,ownerBind:(value:Record<string,unknown>,signal:AbortSignal)=>Promise<string>,registerScopeHandler:(handler:(probeId:string,signal:AbortSignal)=>Promise<Record<string,unknown>|null>)=>void,status:(value:Record<string,unknown>,signal:AbortSignal)=>Promise<string>,route:(value:Record<string,unknown>,signal:AbortSignal)=>Promise<RouteResult>)=>Promise<void>;
 onClose:()=>void;
}){
 let alive=true,buf=Buffer.alloc(0),busy=false,queuedBytes=0;const closed=new AbortController(),seen=new Set<string>();
 let activeRelease:(()=>void)|undefined;
 let pending:{requestId:string;probeId:string;kind:'probe'|'document-probe';resolve:(x:boolean)=>void}|undefined;
 let commandPending:{requestId:string;commandId:string;kind:'initial-proxy'|'navigation-fenced'|'owner-bind'|'proxy-status'|'proxy-route';resolve:(x:{state:string;revision?:string})=>void}|undefined;
 let scopeHandler:((probeId:string,signal:AbortSignal)=>Promise<Record<string,unknown>|null>)|undefined, scopeRequest=false;
 const scopeSeen=new Set<string>();
 let scopeFrame:((m:Record<string,unknown>)=>void)|undefined;
 const resolveProbe=(value:boolean)=>{const row=pending as {requestId:string;probeId:string;kind:'probe'|'document-probe';resolve:(x:boolean)=>void}|undefined;pending=undefined;row?.resolve(value);};
 const resolveCommand=(value:{state:string;revision?:string})=>{const row=commandPending as {requestId:string;commandId:string;kind:'initial-proxy'|'navigation-fenced'|'owner-bind'|'proxy-status'|'proxy-route';resolve:(x:{state:string;revision?:string})=>void}|undefined;commandPending=undefined;row?.resolve(value);};
 const stop=()=>{if(!alive)return;alive=false;closed.abort();pending?.resolve(false);pending=undefined;commandPending?.resolve({state:'UNKNOWN'});commandPending=undefined;activeRelease?.();activeRelease=undefined;deps.onClose();};
 input.on('error',stop);input.on('close',stop);input.on('end',stop);output.on('error',stop);output.on('close',stop);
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
   const performProbe=async(kind:'probe'|'document-probe',signal:AbortSignal)=>{
    if(!alive||scope.aborted||signal.aborted||pending||(commandPending&&!scopeRequest)||Date.now()>=deadline||!deps.isPending(claim,signed!))return false;
    const probeId=randomBytes(16).toString('hex');
    const result=new Promise<boolean>(resolve=>{pending={requestId,probeId,kind,resolve};});
    try{send({requestId,response:{op:kind,probeId}});}catch{resolveProbe(false);return false;}
    const cancelled=new Promise<boolean>(resolve=>{signal.addEventListener('abort',()=>resolve(false),{once:true});scope.addEventListener('abort',()=>resolve(false),{once:true});if(signal.aborted||scope.aborted)resolve(false);});
    const ok=await Promise.race([result,cancelled]);const activePending=pending as {probeId:string}|undefined;if(activePending?.probeId===probeId)pending=undefined;return ok&&!scope.aborted&&!signal.aborted;
   };
   const probe=(signal:AbortSignal)=>performProbe('probe',signal);
   const documentProbe=(signal:AbortSignal)=>performProbe('document-probe',signal);
   const used=new Set<string>();
   const effect=async(kind:'initial-proxy'|'navigation-fenced'|'owner-bind'|'proxy-status'|'proxy-route',value:Record<string,unknown>,signal:AbortSignal):Promise<{state:string;revision?:string}>=>{
    const keys=['v','op','commandId','requestId','profileId','operationId','generation','ownerRevision','nonce','attemptId','tabId','documentId','expiresAt','signature'];
    if(kind==='navigation-fenced')keys.push('revision');
    if(kind==='owner-bind')keys.splice(keys.indexOf('requestId'),1);
    if(!alive||scope.aborted||signal.aborted||pending||commandPending||used.has(kind)||Date.now()>=deadline||!deps.isPending(claim,signed!)||
      !obj(value)||!exact(value,keys)||value.v!==1||value.op!==kind||!hex(value.commandId,32)||!hex(value.signature,128)||
      (kind==='navigation-fenced'&&!hex(value.revision,64))||
      (kind!=='owner-bind'&&(typeof value.requestId!=='string'||!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value.requestId)))||
      (!hex(value.profileId,24)||typeof value.operationId!=='string'||!/^[A-Za-z0-9_-]{1,100}$/.test(value.operationId)||!Number.isSafeInteger(value.generation)||(value.generation as number)<0||!Number.isSafeInteger(value.ownerRevision)||(value.ownerRevision as number)<1)||
      value.nonce!==m.nonce||value.attemptId!==m.attemptId||value.tabId!==m.tabId||value.documentId!==m.documentId||
      !Number.isSafeInteger(value.expiresAt)||(value.expiresAt as number)<=Date.now()||(value.expiresAt as number)-Date.now()>5000)return {state:'REJECTED'};
    const id=value.commandId;used.add(kind);
    const result=new Promise<{state:string;revision?:string}>(resolve=>{commandPending={requestId,commandId:id,kind,resolve};});
    try{send({requestId,response:value});}catch{resolveCommand({state:'UNKNOWN'});return {state:'UNKNOWN'};}
    const cancelled=new Promise<{state:string}>(resolve=>{signal.addEventListener('abort',()=>resolve({state:'UNKNOWN'}),{once:true});scope.addEventListener('abort',()=>resolve({state:'UNKNOWN'}),{once:true});if(signal.aborted||scope.aborted)resolve({state:'UNKNOWN'});});
    const state=await Promise.race([result,cancelled]);const activeCommand=commandPending as {commandId:string}|undefined;if(activeCommand?.commandId===id)commandPending=undefined;
    return scope.aborted||signal.aborted?{state:'UNKNOWN'}:state;
   };
   const command=async(value:Record<string,unknown>,signal:AbortSignal)=>(await effect('initial-proxy',value,signal)).state;
   const status=async(value:Record<string,unknown>,signal:AbortSignal)=>(await effect('proxy-status',value,signal)).state;
   const route=async(value:Record<string,unknown>,signal:AbortSignal):Promise<RouteResult>=>{const r=await effect('proxy-route',value,signal);return r.state==='CURRENT'&&hex(r.revision,64)?{state:'CURRENT',revision:r.revision}:r.state==='REJECTED'?{state:'REJECTED'}:{state:'UNKNOWN'};};
   const navigate=async(value:Record<string,unknown>,signal:AbortSignal)=>(await effect('navigation-fenced',value,signal)).state;
   const ownerBind=async(value:Record<string,unknown>,signal:AbortSignal)=>(await effect('owner-bind',value,signal)).state;
   const registerScopeHandler=(handler:(probeId:string,signal:AbortSignal)=>Promise<Record<string,unknown>|null>)=>{
    if(scope.aborted||scopeHandler||typeof handler!=='function')throw Error('scope handler unavailable');scopeHandler=handler;
   };
   scopeFrame=(frame)=>{
    const id=frame.probeId;
    if(!commandPending||pending||scopeRequest||!scopeHandler||!hex(id,32)||scopeSeen.has(id)||scopeSeen.size>=16||scope.aborted){stop();return;}
    scopeSeen.add(id);scopeRequest=true;
    const timeout=new AbortController(), t=setTimeout(()=>timeout.abort(),900), active=AbortSignal.any([scope,timeout.signal]);
    const handler=scopeHandler;
    void Promise.race([Promise.resolve().then(()=>handler(id,active)),new Promise<null>(resolve=>active.addEventListener('abort',()=>resolve(null),{once:true}))]).then(value=>{
     clearTimeout(t);if(!alive)return;
     const keys=['v','op','probeId','clientId','hello','profileId','operationId','generation','ownerRevision','nonce','attemptId','tabId','documentId','expiresAt','signature'];
     if(active.aborted||!obj(value)||!exact(value,keys)||value.v!==1||value.op!=='scope-proof'||value.probeId!==id||value.clientId!==claim.clientId||value.hello!==claim.hello||
      value.nonce!==m.nonce||value.attemptId!==m.attemptId||value.tabId!==m.tabId||value.documentId!==m.documentId||!hex(value.profileId,24)||typeof value.operationId!=='string'||!/^[A-Za-z0-9_-]{1,100}$/.test(value.operationId)||
      !Number.isSafeInteger(value.generation)||(value.generation as number)<0||!Number.isSafeInteger(value.ownerRevision)||(value.ownerRevision as number)<1||!hex(value.signature,128)||!Number.isSafeInteger(value.expiresAt)||(value.expiresAt as number)<=Date.now()||(value.expiresAt as number)-Date.now()>1000){stop();return;}
     try{send({requestId,response:value});scopeRequest=false;}catch{stop();}
    }).catch(()=>{clearTimeout(t);stop();});
   };
   let observeTimer:ReturnType<typeof setTimeout>|undefined;
   try {
    const wait=Promise.resolve().then(()=>deps.observe(claim,{pid:m.browserPid as number,created:m.browserCreated as string},{nonce:m.nonce as string,attemptId:m.attemptId as string,documentId:m.documentId as string,tabId:m.tabId as number},probe,scope,documentProbe,navigate,command,ownerBind,registerScopeHandler,status,route));
    const timeout=new Promise<void>(resolve=>{observeTimer=setTimeout(()=>{scoped.abort();resolve();},Math.max(0,Math.min(2500,deadline-Date.now())));scope.addEventListener('abort',()=>resolve(),{once:true});});
    await Promise.race([wait,timeout]);
   } catch {scoped.abort();} finally {scopeFrame=undefined;scopeHandler=undefined;if(observeTimer)clearTimeout(observeTimer);scoped.abort();pending?.resolve(false);pending=undefined;commandPending?.resolve({state:'UNKNOWN'});commandPending=undefined;}
   if(!alive){release();return;}if(!deps.isPending(claim,signed)){release();send({requestId,response:{ok:false,error:'UNAVAILABLE'}});return;}
   send({requestId,response:{ok:true,hello:signed.hello,fingerprint:signed.fingerprint,installationProof:signed.installationProof}},()=>{if(activeRelease===release)activeRelease=undefined;});
  }catch{release();stop();}finally{if(timer)clearTimeout(timer);busy=false;}
 }
 input.on('data',(chunk:Buffer)=>{
  if(!alive)return;if(!Buffer.isBuffer(chunk)||buf.length+chunk.length>5200){stop();return;}buf=Buffer.concat([buf,chunk]);
  while(alive&&buf.length>=4){const n=buf.readUInt32LE(0);if(!n||n>1300){stop();return;}if(buf.length<n+4)return;
   const raw=buf.subarray(4,n+4);buf=buf.subarray(n+4);let m:unknown;try{m=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw));}catch{stop();return;}
   if(!obj(m)||!Buffer.from(JSON.stringify(m)).equals(raw)){stop();return;}
   if(exact(m,['requestId','op','probeId'])&&m.op==='scope-probe'){
    if(!scopeFrame||!commandPending||m.requestId!==commandPending.requestId){stop();return;}scopeFrame(m);continue;
   }
   if((exact(m,['requestId','op','commandId','state'])||exact(m,['requestId','op','commandId','state','revision']))&&['initial-proxy-result','navigation-fenced-result','owner-bind-result','proxy-status-result','proxy-route-result'].includes(String(m.op))){
    if(!commandPending||scopeRequest||pending||m.op!==commandPending.kind+'-result'||m.requestId!==commandPending.requestId||m.commandId!==commandPending.commandId||typeof m.state!=='string'||!(commandPending.kind==='initial-proxy'?['APPLIED','REJECTED','UNKNOWN','PENDING']:commandPending.kind==='proxy-status'?['PENDING','APPLIED','UNKNOWN','REJECTED']:commandPending.kind==='proxy-route'?['CURRENT','UNKNOWN','REJECTED']:['ACCEPTED','REJECTED','UNKNOWN']).includes(m.state)||
      (commandPending.kind==='proxy-route'&&m.state==='CURRENT'?!hex(m.revision,64):Object.hasOwn(m,'revision'))){stop();return;}
    const item=commandPending;commandPending=undefined;item.resolve({state:m.state,...(typeof m.revision==='string'?{revision:m.revision}:{})});continue;
   }
   if((exact(m,['requestId','op','probeId'])&&m.op==='probe-result')||(exact(m,['requestId','op','probeId','verified'])&&m.op==='document-probe-result'&&typeof m.verified==='boolean')){
    if(!pending||m.requestId!==pending.requestId||m.probeId!==pending.probeId||m.op!==pending.kind+'-result'){stop();return;}const p=pending;pending=undefined;p.resolve(m.op==='probe-result'||m.verified===true);continue;
   }
   if(busy||activeRelease||!exact(m,['v','op','requestId','origin','clientId','hello','nonce','attemptId','documentId','tabId','browserPid','browserCreated'])||m.v!==2||m.op!=='verified-helper-claim'||!hex(m.nonce,48)||typeof m.attemptId!=='string'||!/^[a-zA-Z0-9_-]{1,128}$/.test(m.attemptId)||typeof m.documentId!=='string'||!/^[a-zA-Z0-9_-]{1,128}$/.test(m.documentId)||!Number.isSafeInteger(m.tabId)||(m.tabId as number)<0||(m.tabId as number)>2147483647||m.origin!==origin||!hex(m.requestId,32)||!hex(m.clientId,32)||!hex(m.hello,130)||!m.hello.startsWith('04')||!Number.isSafeInteger(m.browserPid)||(m.browserPid as number)<1||(m.browserPid as number)>2147483647||typeof m.browserCreated!=='string'||!/^[1-9][0-9]{0,18}$/.test(m.browserCreated)||BigInt(m.browserCreated)>9223372036854775807n){stop();return;}
   if(seen.has(m.requestId as string)||seen.size>=4096){stop();return;}seen.add(m.requestId as string);void run(m);
  }
 });return stop;
}
