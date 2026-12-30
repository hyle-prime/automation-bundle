import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
const content=readFileSync('extensions/chatgpt-login-helper/content.js','utf8');
const worker=readFileSync('extensions/chatgpt-login-helper/service_worker.js','utf8');
function section(source:string,start:string,end:string){return source.slice(source.indexOf(start),source.indexOf(end,source.indexOf(start)));}
// Extract only the scoped counter declarations and the production handler.
const get=section(content,'  async function sessionGet(', '  async function sessionSet');
const set=section(content,'  async function sessionSet(', '  async function sessionRemove');
const remove=section(content,'  async function sessionRemove(', '  async function clearStoredConfig');
const rotationBlock=section(worker,'  // Rotation counters belong','  if (message.type === "gla_chatgpt_nonce_set")');
const helpers=section(worker,'let offerRotationStorageTail','chrome.runtime.onMessage.addListener');
const finish=section(content,'  async function finishLoggedIn(config) {','  async function focusZeroEventLoginStartup');
const counter='gla_noi_offer_rotation_count_v1';
function fixture(){
 let nonce='nonce-job-one', owner=true, calls=0, reloads=0,now=0;const rows:Record<string,any>={};const results:any[]=[];const timers:(()=>void)[]=[];
 const sender={id:'self',frameId:0,tab:{id:1},documentId:'document-one'};
 const workerContext:any={Number,Error,Promise,SESSION_KEY:'nonce',automationOwnerTabId:1,automationOwnerNonce:nonce,storageGet:async()=>nonce,
  chrome:{runtime:{id:'self'},webNavigation:{getFrame:async()=>({documentId:'document-one'})},storage:{session:{get:async()=>({})},local:{get:async(key:string)=>({[key]:rows[key]}),set:async(value:object)=>Object.assign(rows,value)}}}};
 const receiver=runInNewContext(`${helpers} function receive(message,sender){return new Promise(sendResponse=>{${rotationBlock}})};receive`,workerContext);
 const context:any={Number,Error,Promise,chrome:{},Date:{now:()=>now},sleep:async(ms:number)=>{now+=ms;},updateMarker:()=>{},
 sendRuntime:async(type:string,payload:any)=>!type.includes("offer_rotation")?{ok:true,phase:""}:receiver({type,payload},sender),
 NOI_OFFER_ROTATION_KEY:counter,NOI_OFFER_ROTATION_LIMIT:4,
 SESSION_KEY:'nonce',SESSION_PORT_KEY:'port',SESSION_PHASE_KEY:'phase',SESSION_TRANSPORT_KEY:'transport',SESSION_REGISTRATION_ACTION_KEY:'registration',SESSION_STORAGE_ACK_MS:10,
 settleWithin:async(p:any)=>p,detectState:()=> 'logged_in',waitForAutoCreateOfferGate:async()=> 'offer_upgrade',reconcileNoiRotationReceipt:async()=>true,
 autoCreateOfferGateOwned:(config:any)=>owner && config.nonce===nonce,authorizeUntilStoppedAction:async()=>true,
 // The receipt receiver, rather than content, commits the applied counter.
 requestNoiOfferRotation:async(config:any)=>{calls++; const key=`${counter}:${config.nonce}`;rows[key]={nonce:config.nonce,count:(rows[key]?.count??0)+1};return 'applied';},
 sendResult:async(...args:any[])=>{results.push(args);return {ok:true};},
 setTimeout:(fn:()=>void)=>{timers.push(fn);},location:{reload:()=>{reloads++;}}
 };
 const api=runInNewContext(`${get}\n${set}\n${remove}\n${finish}\n({sessionGet,sessionSet,sessionRemove,finishLoggedIn})`,context);
 return {api,rows,results,context,get now(){return now;},get nonce(){return nonce;},setNonce(v:string){nonce=v;workerContext.automationOwnerNonce=v;},setOwner(v:boolean){owner=v;workerContext.automationOwnerTabId=v?1:null;},get calls(){return calls;},get reloads(){return reloads;},flushReload(){for(const fn of timers.splice(0))fn();}};
}
test('counter mediation cannot reset receipt-owned count or alter login nonce',async()=>{
 const f=fixture(); f.rows[`${counter}:${f.nonce}`]={nonce:f.nonce,count:2};
 assert.equal(await f.api.sessionGet(counter,f.nonce),2);
 await assert.rejects(f.api.sessionSet(counter,3,f.nonce));
 await f.api.sessionRemove(counter,f.nonce);assert.equal(f.nonce,'nonce-job-one');
 assert.equal(await f.api.sessionGet(counter,f.nonce),2);
});
test('four applied receipts retain budget and the next invocation requests no proxy',async()=>{
 const f=fixture();for(let n=1;n<=4;n++){await f.api.finishLoggedIn({nonce:f.nonce,autoCreateOfferGate:true});f.flushReload();assert.equal(f.calls,n);assert.equal(f.rows[`${counter}:${f.nonce}`].count,n);}
 await f.api.finishLoggedIn({nonce:f.nonce,autoCreateOfferGate:true});assert.equal(f.calls,4);assert.equal(f.reloads,4);assert.equal(f.results.at(-1)?.[2],'auto_create_ctrl_shift_9_exhausted');assert.equal(await f.api.sessionGet(counter,f.nonce),4);
});
test('counter from another nonce never carries into the next job',async()=>{
 const f=fixture();f.rows[`${counter}:${f.nonce}`]={nonce:f.nonce,count:4};f.setNonce('new-job');assert.equal(await f.api.sessionGet(counter,f.nonce),0);await assert.rejects(f.api.sessionGet(counter,'nonce-job-one'));
});
test('lost ownership rejects counter access and cancels an already queued reload',async()=>{
 const f=fixture();await f.api.finishLoggedIn({nonce:f.nonce,autoCreateOfferGate:true});f.setOwner(false);f.flushReload();assert.equal(f.reloads,0);await assert.rejects(f.api.sessionGet(counter,f.nonce));assert.equal(f.nonce,'nonce-job-one');
});

const requestRotation=section(content,'  async function requestNoiOfferRotation(','  function basePayload');
assert.ok(requestRotation.length, 'expected the production rotation handler');
function cooldownFixture(replies:any[],options:{expiresAt?:number;cancelAt?:number}={}){
 let now=0,uuid=0; const requests:{id:string;at:number}[]=[]; const notes:string[]=[];
 const config={nonce:'fixture',loginExpiresAt:options.expiresAt??1_000_000};
 const owned=()=>now<config.loginExpiresAt && now<(options.cancelAt??Infinity);
 const run=runInNewContext(`${requestRotation};requestNoiOfferRotation`,{
  crypto:{randomUUID:()=>`id-${++uuid}`},Date:{now:()=>now},SOURCE:'gla_chatgpt_helper',
  autoCreateOfferGateOwned:owned,authorizeUntilStoppedAction:async()=>owned(),
  sleep:async(ms:number)=>{now+=ms;},updateMarker:()=>{},sendState:async(_c:any,_s:any,note:string)=>{notes.push(note);},
  sendRuntimeBounded:async(_type:string,payload:any)=>{requests.push({id:payload.requestId,at:now});return replies.shift()??{ok:false,code:'UNKNOWN',acceptance:'UNKNOWN'};}
 });
 return {run:()=>run(config),requests,notes};
}
test('proven rate refusal waits 61 seconds then uses a new UUID before APPLIED',async()=>{
 const f=cooldownFixture([{ok:false,code:'PROFILE_RATE_LIMIT',acceptance:'NOT_SENT'},{ok:true,code:'APPLIED',acceptance:'ACCEPTED',counterCommitted:true,receiptRequestId:'id-2'}]);
 assert.equal(await f.run(),'applied');assert.equal(f.requests.length,2);assert.equal(f.requests[1].at,61000);assert.notEqual(f.requests[0].id,f.requests[1].id);assert.deepEqual(f.notes,['noi_rotation_requested','noi_rotation_PROFILE_RATE_LIMIT','noi_rotation_requested','noi_rotation_applied']);
});
for(const code of ['UNKNOWN','PENDING','PROFILE_RATE_LIMIT']) test(`${code} with unknown acceptance never obtains another UUID`,async()=>{
 const f=cooldownFixture(Array.from({length:3},()=>({ok:false,code,acceptance:'UNKNOWN'})));
 assert.equal(await f.run(),false);assert.equal(new Set(f.requests.map(r=>r.id)).size,1);assert.equal(f.requests.length,3);
});
for(const options of [{expiresAt:30_000},{cancelAt:30_000}]) test('deadline or ownership loss during cooldown prevents new dispatch',async()=>{
 const f=cooldownFixture([{ok:false,code:'PROFILE_RATE_LIMIT',acceptance:'NOT_SENT'}],options);assert.equal(await f.run(),false);assert.equal(f.requests.length,1);
});
test('cooldown budget permits at most two new UUIDs',async()=>{
 const f=cooldownFixture(Array.from({length:6},()=>({ok:false,code:'PROFILE_RATE_LIMIT',acceptance:'NOT_SENT'})));
 assert.equal(await f.run(),false);assert.equal(new Set(f.requests.map(r=>r.id)).size,3);assert.equal(f.requests.at(-1)?.at,123500);
});

const reconcile=section(content,'  async function reconcileNoiRotationReceipt(config) {','  async function finishLoggedIn');
test('receipt reconciliation ACKs previous document before allowing offer gate',async()=>{
 const calls:string[]=[];const responses=[{ok:true,code:'APPLIED',counterCommitted:true,receiptNeedsAcknowledgement:true,receiptRequestId:'old'}, {ok:true,code:'ACKNOWLEDGED'}];
 const run=runInNewContext(`${reconcile};reconcileNoiRotationReceipt`,{SOURCE:'gla_chatgpt_helper',autoCreateOfferGateOwned:()=>true,authorizeUntilStoppedAction:async()=>true,
  sendRuntimeBounded:async(type:string)=>{calls.push(type);return responses.shift();}});
 assert.equal(await run({nonce:'job',loginAttemptId:'attempt',port:123}),true);
 assert.deepEqual(calls,['gla_noi_rotation_receipt','gla_noi_ack_proxy']);
});
test('ambiguous receipt prevents moving to offer gate',async()=>{
 const calls:string[]=[];const run=runInNewContext(`${reconcile};reconcileNoiRotationReceipt`,{SOURCE:'gla_chatgpt_helper',autoCreateOfferGateOwned:()=>true,authorizeUntilStoppedAction:async()=>true,
  sendRuntimeBounded:async(type:string)=>{calls.push(type);return {ok:false,code:'UNKNOWN'};}});
 assert.equal(await run({nonce:'job',loginAttemptId:'attempt',port:123}),false);
 assert.deepEqual(calls,['gla_noi_rotation_receipt']);
});

test('transient pending receipt is rechecked before one applied rotation',async()=>{
 const f=fixture();let reads=0;
 f.context.reconcileNoiRotationReceipt=async()=>++reads>=3;
 await f.api.finishLoggedIn({nonce:f.nonce,autoCreateOfferGate:true});
 assert.equal(reads,3);assert.equal(f.now,5000);assert.equal(f.calls,1);
 assert.deepEqual(f.results,[]);f.flushReload();assert.equal(f.reloads,1);
});

test('receipt recovery has a deadline and never consumes or reports the four-rotation budget',async()=>{
 const f=fixture();f.context.reconcileNoiRotationReceipt=async()=>false;
 await f.api.finishLoggedIn({nonce:f.nonce,autoCreateOfferGate:true});
 assert.ok(f.now>=240000);assert.equal(f.calls,0);assert.equal(f.reloads,0);
 assert.equal(f.results.length,1);assert.equal(f.results[0][2],'noi_rotation_receipt_unconfirmed');
 assert.equal(await f.api.sessionGet(counter,f.nonce),0);
});

test('ownership loss while recovering a receipt prevents further reads and dispatch',async()=>{
 const f=fixture();let reads=0;f.context.reconcileNoiRotationReceipt=async()=>{reads++;return false;};
 f.context.sleep=async()=>{f.setOwner(false);};
 await f.api.finishLoggedIn({nonce:f.nonce,autoCreateOfferGate:true});
 assert.equal(reads,1);assert.equal(f.calls,0);assert.deepEqual(f.results,[]);
});

const boundedRuntime=section(content,'  const RUNTIME_REQUEST_TIMEOUT_MS =','  async function requestNoiOfferRotation');
test('missing runtime callbacks time out and all request retries retain one UUID',async()=>{
 const ids:string[]=[];const delays:number[]=[];let uuid=0;
 const run=runInNewContext(`${boundedRuntime}\n${requestRotation};requestNoiOfferRotation`,{
  SOURCE:'gla_chatgpt_helper',crypto:{randomUUID:()=>`id-${++uuid}`},
  autoCreateOfferGateOwned:()=>true,authorizeUntilStoppedAction:async()=>true,
  sleep:async()=>{},sendState:async()=>{},updateMarker:()=>{},
  setTimeout:(fn:()=>void,ms:number)=>{delays.push(ms);return setTimeout(fn,0);},clearTimeout,
  chrome:{runtime:{lastError:null,sendMessage:(message:any)=>{ids.push(message.payload.requestId);}}}
 });
 assert.equal(await run({nonce:'job',port:1}),false);
 assert.equal(ids.length,3);assert.equal(new Set(ids).size,1);
 assert.deepEqual(delays,[15000,15000,15000]);
});

test('missing receipt acknowledgement is bounded and cannot send another proxy request',async()=>{
 const calls:string[]=[];
 const run=runInNewContext(`${boundedRuntime}\n${reconcile};reconcileNoiRotationReceipt`,{
  SOURCE:'gla_chatgpt_helper',autoCreateOfferGateOwned:()=>true,authorizeUntilStoppedAction:async()=>true,updateMarker:()=>{},
  setTimeout:(fn:()=>void)=>setTimeout(fn,0),clearTimeout,
  chrome:{runtime:{lastError:null,sendMessage:(message:any,callback:Function)=>{
   calls.push(message.type);
   if(message.type==='gla_noi_rotation_receipt')callback({ok:true,code:'APPLIED',counterCommitted:true,receiptNeedsAcknowledgement:true,receiptRequestId:'same-request'});
  }}}
 });
 assert.equal(await run({nonce:'job',port:1}),false);
 assert.deepEqual(calls,['gla_noi_rotation_receipt','gla_noi_ack_proxy']);
});
