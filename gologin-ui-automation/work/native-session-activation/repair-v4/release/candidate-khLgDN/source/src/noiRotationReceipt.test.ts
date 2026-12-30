import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
const source=readFileSync('extensions/chatgpt-login-helper/noi-auto-offer-rotation.js','utf8');
const id='11111111-1111-4111-8111-111111111111', next='22222222-2222-4222-8222-222222222222';
function fixture(){
 const local:Record<string,any>={},session:Record<string,any>={gla_chatgpt_helper_nonce:'job',gla_chatgpt_helper_port:38477};
 let historical=false,missing=false,attempt='attempt',effects=0; let listener:any,starts=0,statuses=0,code='UNKNOWN',doc='doc',failSave=false,verify=true,tab=1;
 const area=(rows:Record<string,any>)=>({get:async(key:any)=>typeof key==='string'?{[key]:structuredClone(rows[key])}:Object.fromEntries(key.map((k:string)=>[k,rows[k]])),set:async(value:any)=>{if(failSave)throw Error('disk');Object.assign(rows,structuredClone(value));}});
 const context={crypto:{randomUUID:()=> 'scope'},setTimeout:(fn:()=>void)=>fn(),chrome:{runtime:{id:'self',onMessage:{addListener:(fn:any)=>{listener=fn;}}},storage:{local:area(local),session:area(session)},webNavigation:{getFrame:async()=>({documentId:doc})}},NoiProxy:{requestProxy:async(input:any)=>{starts++;if(code==='APPLIED'&&!historical)effects++;return {historical,requestId:input.requestId,code,ok:code==='APPLIED',acceptance:code==='APPLIED'?'ACCEPTED':'UNKNOWN'};},getRequestStatus:async(requestId:string)=>{statuses++;if(missing)return {requestId,ok:false,code:'NOT_FOUND',acceptance:'NOT_SENT'};return {historical,requestId,code,ok:code==='APPLIED',acceptance:code==='APPLIED'?'ACCEPTED':'UNKNOWN'};}}};
 Object.assign(context,{verifyNoiLoginAttempt:async()=>verify});
 const boot=()=>runInNewContext(source,context);boot();
 const send=(requestId:string,type='gla_noi_request_proxy',documentId='doc')=>new Promise<any>(resolve=>listener({source:'gla_chatgpt_helper',type,payload:{requestId,nonce:session.gla_chatgpt_helper_nonce,bridgePort:38477,loginAttemptId:attempt}},{id:'self',tab:{id:tab},frameId:0,documentId},resolve));
 return {history(){historical=true;},missing(){missing=true;},replace(){attempt='replacement';},get effects(){return effects;},send,boot,local,session,get starts(){return starts;},get statuses(){return statuses;},setCode(v:string){code=v;},setDoc(v:string){doc=v;},setTab(v:number){tab=v;},revoke(){verify=false;},fail(){failSave=true;}};
}
test('unknown effect survives worker restart and new UUID only queries old receipt',async()=>{const f=fixture();await f.send(id);f.boot();await f.send(next);assert.equal(f.starts,1);assert.equal(f.statuses,1);});
test('APPLIED counter and receipt commit once and same UUID cannot dispatch twice',async()=>{const f=fixture();f.setCode('APPLIED');const r=await f.send(id);assert.equal(r.counterCommitted,true);assert.equal(f.local['gla_noi_offer_rotation_count_v1:job'].count,1);f.boot();await f.send(id);assert.equal(f.starts,1);assert.equal(f.local['gla_noi_offer_rotation_count_v1:job'].count,1);});
test('APPLIED without acknowledgement blocks a fresh UUID after restart',async()=>{const f=fixture();f.setCode('APPLIED');await f.send(id);f.boot();const r=await f.send(next);assert.equal(r.receiptRequestId,id);assert.equal(f.starts,1);assert.equal(f.local['gla_noi_offer_rotation_count_v1:job'].count,1);});
test('old unresolved nonce blocks a new browser session',async()=>{const f=fixture();await f.send(id);f.session.gla_chatgpt_helper_nonce='new';f.boot();const r=await f.send(next);assert.equal(r.code,'UNKNOWN');assert.equal(f.starts,1);});
test('failed pre-dispatch persistence sends no effect',async()=>{const f=fixture();f.fail();await f.send(id);assert.equal(f.starts,0);});
test('stale document sends no effect',async()=>{const f=fixture();f.setDoc('new');await f.send(id);assert.equal(f.starts,0);});
test('receipt query is read-only for absent, unresolved and applied effects',async()=>{
 const f=fixture();assert.equal((await f.send(id,'gla_noi_rotation_receipt')).code,'NONE');assert.equal(f.starts,0);
 await f.send(id);assert.equal((await f.send(id,'gla_noi_rotation_receipt')).code,'UNKNOWN');assert.equal(f.starts,1);assert.equal(f.statuses,1);
 f.setCode('APPLIED');await f.send(next);f.setDoc('new');
 const receipt=await f.send(id,'gla_noi_rotation_receipt','new');assert.equal(receipt.code,'APPLIED');assert.equal(receipt.receiptNeedsAcknowledgement,true);assert.equal(f.starts,1);
});
test('unknown receipt query recovers APPLIED using status only and counts once',async()=>{
 const f=fixture();await f.send(id);f.boot();f.setCode('APPLIED');f.setDoc('new');
 const result=await f.send(next,'gla_noi_rotation_receipt','new');
 assert.equal(result.code,'APPLIED');assert.equal(result.receiptRequestId,id);
 assert.equal(result.counterCommitted,true);assert.equal(result.receiptNeedsAcknowledgement,true);
 assert.equal(f.starts,1);assert.equal(f.statuses,1);
 assert.equal(f.local['gla_noi_offer_rotation_count_v1:job'].count,1);
 await f.send(next,'gla_noi_rotation_receipt','new');assert.equal(f.starts,1);assert.equal(f.statuses,1);
 assert.equal(f.local['gla_noi_offer_rotation_count_v1:job'].count,1);
});
test('unverified attempt sends no effect',async()=>{const f=fixture();f.revoke();await f.send(id);assert.equal(f.starts,0);});
test('unmigrated legacy counter blocks fresh dispatch instead of resetting count',async()=>{
 const f=fixture();f.session.gla_noi_offer_rotation_count_v1={nonce:'job',count:4};
 assert.equal((await f.send(id)).code,'UNKNOWN');assert.equal(f.starts,0);
});
test('different tab cannot ACK an APPLIED receipt',async()=>{const f=fixture();f.setCode('APPLIED');await f.send(id);f.setDoc('new');f.setTab(2);assert.equal((await f.send(id,'gla_noi_ack_proxy','new')).ok,false);assert.equal(f.local.gla_noi_rotation_pending_v1.job.consumed,undefined);});
test('malformed APPLIED receipt without committed counter cannot succeed',async()=>{const f=fixture();f.local.gla_noi_rotation_pending_v1={job:{requestId:id,code:'APPLIED',acceptance:'UNKNOWN',sourceTabId:1}};assert.equal((await f.send(next)).ok,false);assert.equal(f.starts,0);});
test('same document cannot acknowledge APPLIED; new current document acknowledges idempotently',async()=>{
 const f=fixture();f.setCode('APPLIED');await f.send(id);
 assert.equal((await f.send(id,'gla_noi_ack_proxy')).ok,false);
 f.setDoc('new');const prior=await f.send(next,'gla_noi_request_proxy','new');
 assert.equal(prior.receiptNeedsAcknowledgement,true);assert.equal(f.starts,1);
 assert.equal((await f.send(id,'gla_noi_ack_proxy','new')).code,'ACKNOWLEDGED');
 assert.equal((await f.send(id,'gla_noi_ack_proxy','new')).code,'ACKNOWLEDGED');assert.equal(f.starts,1);
 assert.equal((await f.send(id,'gla_noi_rotation_receipt','new')).code,'NONE');
 f.local.gla_noi_rotation_pending_v1.job.counted=false;
 assert.equal((await f.send(id,'gla_noi_rotation_receipt','new')).code,'UNKNOWN');
});
test('old document ACK after navigation cannot consume receipt',async()=>{
 const f=fixture();f.setCode('APPLIED');await f.send(id);f.setDoc('new');
 assert.equal((await f.send(id,'gla_noi_ack_proxy')).ok,false);
 assert.equal(f.local.gla_noi_rotation_pending_v1.job.consumed,undefined);assert.equal(f.starts,1);
});
test('lost APPLIED reply followed by reload returns old receipt without dispatch',async()=>{
 const f=fixture();f.setCode('APPLIED');await f.send(id);f.boot();f.setDoc('new');
 const r=await f.send(next,'gla_noi_request_proxy','new');assert.equal(r.receiptRequestId,id);
 assert.equal(r.receiptNeedsAcknowledgement,true);assert.equal(f.starts,1);
 assert.equal(f.local['gla_noi_offer_rotation_count_v1:job'].count,1);
});
const key='gla_noi_offer_rotation_count_v1:job';
test('historical result counts once without confirming or allowing ACK',async()=>{
 const f=fixture();await f.send(id);f.boot();f.history();f.setCode('APPLIED');
 const replies=await Promise.all([f.send(next),f.send(id)]);
 for(const reply of replies)assert.equal(reply.ok,false);
 assert.equal(f.local[key].count,1);assert.equal(f.effects,0);
 assert.equal(f.local.gla_noi_rotation_pending_v1.job.currentVerified,false);
 f.setDoc('new');assert.equal((await f.send(id,'gla_noi_ack_proxy','new')).ok,false);
 await f.send(next,'gla_noi_request_proxy','new');assert.equal(f.starts,1);
});
test('restoring nonce and port cannot recover lost session scope',async()=>{
 const f=fixture();f.setCode('APPLIED');await f.send(id);
 for(const k of Object.keys(f.session))if(!k.startsWith('gla_chatgpt_helper_')) delete f.session[k];
 f.boot();f.setDoc('new');assert.equal((await f.send(id,'gla_noi_ack_proxy','new')).ok,false);
 await f.send(next,'gla_noi_request_proxy','new');assert.equal(f.effects,1);
});
test('replacement attempt in same document cannot settle pending request',async()=>{
 const f=fixture();await f.send(id);f.replace();f.setCode('APPLIED');
 assert.equal((await f.send(next)).ok,false);assert.equal(f.statuses,0);
});
test('missing status never releases unresolved dispatch',async()=>{
 const f=fixture();await f.send(id);f.missing();await f.send(next);await f.send(next);assert.equal(f.starts,1);
});
test('late replay after two ACKs cannot count first effect twice',async()=>{
 const f=fixture();f.setCode('APPLIED');await f.send(id);f.setDoc('b');
 await f.send(id,'gla_noi_ack_proxy','b');await f.send(next,'gla_noi_request_proxy','b');
 f.setDoc('c');await f.send(next,'gla_noi_ack_proxy','c');assert.equal(f.effects,2);
 assert.equal((await f.send(id,'gla_noi_request_proxy','c')).ok,false);
 assert.equal(f.effects,2);assert.equal(f.local[key].count,2);
});
test('missing status in first poll preserves PREPARED across restart and a new UUID',async()=>{
 const f=fixture();f.setCode('PENDING');f.missing();
 assert.equal((await f.send(id)).code,'UNKNOWN');f.boot();
 await f.send(next);assert.equal(f.starts,1);assert.equal(f.statuses,2);
 assert.equal(f.local.gla_noi_rotation_pending_v1.job.requestId,id);
});
test('consumed UUID never grants another APPLIED after ACK',async()=>{
 const f=fixture();f.setCode('APPLIED');await f.send(id);f.setDoc('b');
 assert.equal((await f.send(id,'gla_noi_ack_proxy','b')).code,'ACKNOWLEDGED');
 f.boot();assert.equal((await f.send(id,'gla_noi_request_proxy','b')).code,'UNKNOWN');
 assert.equal(f.effects,1);assert.equal(f.local[key].count,1);
});
