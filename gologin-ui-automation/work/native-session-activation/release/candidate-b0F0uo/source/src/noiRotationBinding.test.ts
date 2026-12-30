import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
const source=readFileSync('extensions/chatgpt-login-helper/service_worker.js','utf8');
const helpers=source.slice(source.indexOf('let offerRotationStorageTail'),source.indexOf('chrome.runtime.onMessage.addListener'));
const start=source.indexOf('  // Rotation counters belong');
const handler=source.slice(start,source.indexOf('  if (message.type === "gla_chatgpt_nonce_set")',start));
function fixture(){
 let nonce='old-job', doc='doc-old',legacy:unknown; const rows:Record<string,unknown>={};
 let beforeSet:undefined|(()=>Promise<void>), beforeRead:undefined|(()=>Promise<void>);
 const sender={id:'self',frameId:0,tab:{id:1},documentId:'doc-old'};
 const context:any={automationOwnerTabId:1,automationOwnerNonce:nonce,
  Promise,Number,SESSION_KEY:'nonce',ownerAllowsStorageMutation:()=>true,storageGet:async()=>nonce,
  chrome:{runtime:{id:'self'},webNavigation:{getFrame:async()=>({documentId:doc})},storage:{session:{get:async(key:string)=>({[key]:legacy})},local:{
   get:async(key:string)=>{if(beforeRead)await beforeRead();return {[key]:rows[key]};},
   set:async(value:object)=>{if(beforeSet)await beforeSet();Object.assign(rows,value);},
   remove:async(key:string)=>{delete rows[key];}
  }}}
 };
 const api=runInNewContext(`${helpers}\n async function call(message,sender){return new Promise(sendResponse=>{${handler}})};({call})`,context);
 return {rows, sender, setLegacy(value:unknown){legacy=value;},setNonce(value:string){nonce=value;context.automationOwnerNonce=value;},setDoc(value:string){doc=value;},clearOwner(){context.automationOwnerTabId=null;},
  setBeforeSet(fn:()=>Promise<void>){beforeSet=fn;},setBeforeRead(fn:()=>Promise<void>){beforeRead=fn;},
  call(type:string,payload:object={nonce:'old-job'}){return api.call({type:`gla_chatgpt_offer_rotation_${type}`,payload},sender);}};
}
test('counter mutation requires caller nonce and current document',async()=>{
 const f=fixture(); f.rows['gla_noi_offer_rotation_count_v1:old-job']={nonce:'old-job',count:2};
 assert.equal((await f.call('set',{nonce:'old-job',count:2})).ok,true);
 assert.equal((await f.call('set',{nonce:'old-job',count:3})).ok,false);
 assert.equal((await f.call('remove')).ok,true);
 assert.deepEqual(JSON.parse(JSON.stringify(f.rows['gla_noi_offer_rotation_count_v1:old-job'])),{nonce:'old-job',count:2});
 assert.equal((await f.call('set',{count:3})).ok,false);
 f.setDoc('new-doc');assert.equal((await f.call('remove')).ok,false);
 assert.ok(f.rows['gla_noi_offer_rotation_count_v1:old-job']);
});
test('old counter access completing after job change never overwrites the new counter',async()=>{
 const f=fixture(); f.rows['gla_noi_offer_rotation_count_v1:new-job']={nonce:'new-job',count:4};
 let release!:()=>void, entered!:()=>void; const ready=new Promise<void>(r=>{entered=r;});
 f.setBeforeRead(async()=>{entered();await new Promise<void>(r=>{release=r;});});
 const writing=f.call('set',{nonce:'old-job',count:1});await ready;f.setNonce('new-job');release();
 assert.equal((await writing).ok,false);
 assert.deepEqual(f.rows['gla_noi_offer_rotation_count_v1:new-job'],{nonce:'new-job',count:4});
});
test('job or document changes during storage read reject the stale response',async()=>{
 const f=fixture(); f.setBeforeRead(async()=>{f.setDoc('new-doc');});
 assert.equal((await f.call('get')).ok,false);
});
test('matching sender with no authenticated owner is rejected',async()=>{
 const f=fixture();f.clearOwner();assert.equal((await f.call('get')).ok,false);
});
test('ownership lost during an awaited read rejects counter response',async()=>{
 const f=fixture();f.setBeforeRead(async()=>{f.clearOwner();});assert.equal((await f.call('get')).ok,false);
});
test('verified legacy session counter migrates durably before being returned',async()=>{
 const f=fixture();f.setLegacy({nonce:'old-job',count:4});
 const result=await f.call('get');assert.equal(result.ok,true);assert.equal(result.count,4);
 assert.deepEqual(JSON.parse(JSON.stringify(f.rows['gla_noi_offer_rotation_count_v1:old-job'])),{nonce:'old-job',count:4});
});
for(const legacy of [4,{nonce:'other-job',count:4},{nonce:'old-job',count:NaN}]) test('ambiguous legacy counter blocks access without reset',async()=>{
 const f=fixture();f.setLegacy(legacy);assert.equal((await f.call('get')).ok,false);assert.equal(f.rows['gla_noi_offer_rotation_count_v1:old-job'],undefined);
});
test('legacy five-applied budget remains exhausted under the new four limit',async()=>{
 const f=fixture();f.setLegacy({nonce:'old-job',count:5});assert.equal((await f.call('get')).count,5);
});
for(const row of [null,{nonce:'other-job',count:1},{nonce:'old-job',count:-1}]) test('invalid local counter fails closed',async()=>{
 const f=fixture();f.rows['gla_noi_offer_rotation_count_v1:old-job']=row;assert.equal((await f.call('get')).ok,false);
});
