import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
const worker=readFileSync('extensions/chatgpt-login-helper/noi-auto-offer-rotation.js','utf8');
const content=readFileSync('extensions/chatgpt-login-helper/content.js','utf8');
const extract=(a:string,b:string)=>content.slice(content.indexOf(a),content.indexOf(b,content.indexOf(a)));
const reconcile=extract('  async function reconcileNoiRotationReceipt(config) {','  async function finishLoggedIn');
const finish=extract('  async function finishLoggedIn(config) {','  async function focusZeroEventLoginStartup');
const runtime=extract('  const RUNTIME_REQUEST_TIMEOUT_MS =','  async function requestNoiOfferRotation');
const id='11111111-1111-4111-8111-111111111111';
function fixture(count=0){
 const local:Record<string,any>={'gla_noi_offer_rotation_count_v1:job':{nonce:'job',count}}, session:Record<string,any>={gla_chatgpt_helper_nonce:'job',gla_chatgpt_helper_port:38477};
 let listener:any,doc='old',applied=false,starts=0,statuses=0;const messages:string[]=[],results:string[]=[];
 const area=(rows:Record<string,any>)=>({get:async(key:any)=>typeof key==='string'?{[key]:structuredClone(rows[key])}:Object.fromEntries(key.map((k:string)=>[k,rows[k]])),set:async(v:any)=>{Object.assign(rows,structuredClone(v));}});
 const result=(requestId:string)=>({requestId,ok:applied,code:applied?'APPLIED':'UNKNOWN',acceptance:applied?'ACCEPTED':'UNKNOWN'});
 const context={crypto:{randomUUID:()=> 'scope'},setTimeout:(fn:()=>void)=>fn(),verifyNoiLoginAttempt:async()=>true,chrome:{runtime:{id:'self',onMessage:{addListener:(fn:any)=>{listener=fn;}}},storage:{local:area(local),session:area(session)},webNavigation:{getFrame:async()=>({documentId:doc})}},NoiProxy:{requestProxy:async(v:any)=>{starts++;return result(v.requestId);},getRequestStatus:async(v:string)=>{statuses++;return result(v);}}};
 const boot=()=>runInNewContext(worker,context);boot();
 const send=(message:any)=>new Promise<any>(resolve=>{messages.push(message.type);listener(message,{id:'self',tab:{id:1},frameId:0,documentId:doc},resolve);});
 const config={nonce:'job',port:38477,loginAttemptId:'attempt',autoCreateOfferGate:true};
 const contentContext={setTimeout,clearTimeout,SOURCE:'gla_chatgpt_helper',autoCreateOfferGateOwned:()=>true,authorizeUntilStoppedAction:async()=>true,
  chrome:{runtime:{lastError:null,sendMessage:(m:any,cb:any)=>{void send(m).then(cb);}}},detectState:()=> 'logged_in',
  sessionGet:async(key:string)=>key==='phase'?'':local['gla_noi_offer_rotation_count_v1:job'].count,
  SESSION_PHASE_KEY:'phase',NOI_OFFER_ROTATION_KEY:'gla_noi_offer_rotation_count_v1',NOI_OFFER_ROTATION_LIMIT:4,
  waitForAutoCreateOfferGate:async()=> 'offer_upgrade',sendState:async()=>({ok:true}),sendResult:async(_c:any,_s:string,n:string)=>{results.push(n);return {ok:true};},
  requestNoiOfferRotation:async()=>{throw Error('unexpected new effect');},Number};
 const api=()=>runInNewContext(`${runtime}\n${reconcile}\n${finish}\n({reconcileNoiRotationReceipt,finishLoggedIn})`,contentContext);
 return {config,local,messages,results,api,get starts(){return starts;},get statuses(){return statuses;},
  initial:()=>send({source:'gla_chatgpt_helper',type:'gla_noi_request_proxy',payload:{nonce:'job',bridgePort:38477,loginAttemptId:'attempt',requestId:id}}),
  apply(){applied=true;},restart(){doc='new';applied=true;boot();}};
}
test('content reconciliation after worker/document restart recovers unknown by status then ACKs without dispatch',async()=>{
 const f=fixture();await f.initial();f.restart();assert.equal(await f.api().reconcileNoiRotationReceipt(f.config),true);
 assert.equal(f.starts,1);assert.equal(f.statuses,1);assert.deepEqual(f.messages.slice(-2),['gla_noi_rotation_receipt','gla_noi_ack_proxy']);
 assert.equal(f.local['gla_noi_offer_rotation_count_v1:job'].count,1);
});
test('fourth APPLIED is acknowledged before content reports exhausted',async()=>{
 const f=fixture(3);await f.initial();f.restart();await f.api().finishLoggedIn(f.config);
 assert.equal(f.starts,1);assert.equal(f.statuses,1);assert.equal(f.local['gla_noi_offer_rotation_count_v1:job'].count,4);
 assert.equal(f.local.gla_noi_rotation_pending_v1.job.consumed,true);
 assert.deepEqual(f.results,['auto_create_ctrl_shift_9_exhausted']);assert.equal(f.messages.at(-1),'gla_noi_ack_proxy');
});

test('an APPLIED receipt in the same document requests reload without another effect',async()=>{
 const f=fixture();f.apply();await f.initial();
 assert.equal(await f.api().reconcileNoiRotationReceipt(f.config),'reload');
 assert.equal(f.starts,1);assert.equal(f.local['gla_noi_offer_rotation_count_v1:job'].count,1);
 assert.equal(f.local.gla_noi_rotation_pending_v1.job.consumed,undefined);
});
