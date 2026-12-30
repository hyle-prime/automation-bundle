 'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = process.env.SAF_SOURCE_DIR || path.resolve(__dirname, '..');
const background = fs.readFileSync(path.join(source, 'background.js'), 'utf8');
function actual(name, next) { return background.slice(background.indexOf('function '+name+'('), background.indexOf(next,background.indexOf('function '+name+'('))); }
const evidence = () => ({schemaVersion:1,sessionId:'session-a',attemptId:'11111111-1111-4111-8111-111111111111',cardNumber:'4242424242424242',expiry:'04/30',routeLength:null,routePrefix:null,recordedAt:Date.now()-3600000});
function persistence(data={},fail=0) {
 const calls=[], effects=new Map();
 const ctx=vm.createContext({Date,PROGRESS_KEY:'_autoFillProgress',SUCCESSFUL_PAYMENT_CARD_KEY:'_safLastSuccessfulPaymentCard',chrome:{storage:{local:{get:async()=>structuredClone(data),remove:async()=>{throw Error('must not delete another tab data')}}}},validateNativeWorkflowResponse:()=>{},sendNativeImportMessage:async m=>{calls.push(structuredClone(m));effects.set(m.requestId,m);if(fail-->0)throw Error('lost_ack');return {ok:true,requestId:m.requestId}}});
 vm.runInContext(actual('buildSuccessCardRecord','\nfunction ').trim()+'\nasync '+actual('persistSuccessfulPaymentCard','\nasync function appendAttemptEventViaNativeHost').trim()+'\nglobalThis.persist=persistSuccessfulPaymentCard',ctx);
 return {persist:ctx.persist,calls,effects,data};
}
function run(e=evidence()) {return {id:'run-a',sessionIds:{'11':'session-a'},submitLease:{tabId:11,sessionId:'session-a',cardEvidence:e}};}
test('owned durable evidence survives redirect, other-tab preview and age, preserving exact native payload',async()=>{
 const h=persistence({_autoFillProgress:{...evidence(),sessionId:'other',cardNumber:'5555555555554444'}});
 assert.equal((await h.persist(run(),{id:11})).ok,true);
 assert.equal(h.calls.length,2);assert.equal(h.calls[1].cardNumber,'4242424242424242');assert.equal(h.calls[1].expiry,'04/30');assert.equal(h.calls[1].action,'appendSuccessfulPaymentCard');assert.equal(h.data._autoFillProgress.sessionId,'other');
});
test('wrong owner and stale legacy evidence cannot write success',async()=>{
 const h=persistence({_autoFillProgress:evidence()});let r=run();r.submitLease.sessionId='wrong';assert.equal((await h.persist(r,{id:11})).ok,false);assert.equal(h.calls.length,0);
 r=run();r.sessionIds['11']='new-owner';assert.equal((await h.persist(r,{id:11})).ok,false);assert.equal(h.calls.length,0);
});
test('lost native ACK retries same request IDs with one logical effect and retains owner evidence',async()=>{
 const h=persistence({},1),r=run();await assert.rejects(h.persist(r,{id:11}),/lost_ack/);assert.ok(r.submitLease.cardEvidence);assert.equal((await h.persist(r,{id:11})).ok,true);assert.equal(h.effects.size,2);assert.equal(h.calls[0].requestId,h.calls[1].requestId);
});
function coordinator(initial,fail=false){
 let data=structuredClone(initial);const key='_safMultiTabF8Workflow';
 const ctx=vm.createContext({URL,Date,Map,Set,Promise,crypto:require('node:crypto').webcrypto,setTimeout:()=>({unref(){}}),clearTimeout(){},chrome:{runtime:{id:'ext'},storage:{session:{get:async()=>({[key]:structuredClone(data)}),set:async values=>{if(fail)throw Error('write_fault');data=structuredClone(values[key]);}}}}});
 vm.runInContext(fs.readFileSync(path.join(source,'multi-tab-f8-background.js'),'utf8'),ctx);
 return {api:ctx.__SAF_MULTI_TAB_F8_FACTORY__.create({}),read:()=>structuredClone(data)};
}
const sender={id:'ext',frameId:0,tab:{id:11}};
function initial(){return {...run(),tabIds:[11],haltedTabs:{},submitLease:{tabId:11,sessionId:'session-a',token:'22222222-2222-4222-8222-222222222222',phase:'granted'}};}
function prepared(e=evidence()){return {action:'SAF_MULTI_F8_SUBMIT_PREPARED',sessionId:'session-a',token:initial().submitLease.token,cardEvidence:e};}
test('real coordinator durably binds original evidence and restores it after worker restart',async()=>{
 const h=coordinator(initial()),e=evidence();assert.equal((await h.api.handleSubmitMessage(prepared(e),sender)).ok,true);
 const restarted=coordinator(JSON.parse(JSON.stringify(h.read())));assert.equal((await restarted.api.getActive()).submitLease.cardEvidence.cardNumber,e.cardNumber);
 assert.equal((await restarted.api.handleSubmitMessage(prepared({...e,cardNumber:'5555555555554444'}),sender)).ok,false);
 assert.equal((await restarted.api.handleSubmitMessage(prepared(e),{...sender,tab:{id:12}})).ok,false);
 assert.equal((await restarted.api.handleSubmitMessage({...prepared(e),sessionId:'stale'},sender)).ok,false);
});
test('storage failure never acknowledges preparation or changes durable state',async()=>{
 const h=coordinator(initial(),true);await assert.rejects(h.api.handleSubmitMessage(prepared(),sender),/write_fault/);assert.equal(h.read().submitLease.cardEvidence,undefined);
});
test('content awaits durable preparation before dispatch and keeps original final storage contract',()=>{
 const content=fs.readFileSync(path.join(source,'content.js'),'utf8');const start=content.indexOf('const started = await recordAttemptStarted');const prep=content.indexOf("await sendMultiTabSubmitMessage('SAF_MULTI_F8_SUBMIT_PREPARED'",start);const dispatch=content.indexOf('onDispatched:',start);assert.ok(start<prep&&prep<dispatch);assert.match(content.slice(prep,dispatch),/if \(!prepared\?\.ok\) throw new Error/);
});

function finishHarness(response, probe, activeCheck = async()=>true) {
 let now=Date.now(), calls=0, saved=null, cleared=false;const reports=[];
 const code=fs.readFileSync(path.join(source,'multi-tab-f8-background.js'),'utf8');
 const start=code.indexOf('    async function finishSuccess('), end=code.indexOf('    async function inspect(',start);
 const clock={now:()=>now};
 const ctx=vm.createContext({Date:clock,SCAN_INTERVAL_MS:5000,active:activeCheck,save:async r=>{saved=structuredClone(r)},deps:{getSuccessfulCardEvidenceId:probe,persistSuccessfulCard:async()=>{calls++;return response(calls)}},report:async(...a)=>reports.push(a),wake(){},activateTab:async()=>{},stopTabs:async()=>{},clear:async()=>{cleared=true},chrome:{tabs:{get:async()=>{throw Error('not_found')},remove:async()=>{}}}});
 vm.runInContext(code.slice(start,end)+'\nglobalThis.finish=finishSuccess',ctx);
 const r={...run(),phase:'CLOSING',winnerTabId:11,tabIds:[11],successAccountSaved:true};
 return {r,finish:()=>ctx.finish(r,{id:11}),advance:ms=>{now+=ms},calls:()=>calls,reports,snapshot:()=>saved,cleared:()=>cleared};
}
test('permanent evidence error preserves owner and reason without repeated writes or log spam',async()=>{
 const h=finishHarness(()=>({ok:false,code:'successful_card_evidence_missing'}));
 await h.finish();for(let i=0;i<100;i++){h.advance(5000);await h.finish()}
 assert.equal(h.calls(),1);assert.equal(h.reports.length,1);assert.equal(h.snapshot().lastError,'successful_card_evidence_missing');assert.ok(h.snapshot().submitLease);assert.equal(h.cleared(),false);
});
test('transient retry backs off, survives serialized restart state and completes original card only after ACK',async()=>{
 const h=finishHarness(n=>n<3?{ok:false,code:'native_host_unavailable'}:{ok:true});
 await h.finish();await h.finish();assert.equal(h.calls(),1);h.advance(5000);await h.finish();assert.equal(h.calls(),2);assert.equal(h.cleared(),false);
 const persisted=JSON.parse(JSON.stringify(h.snapshot()));Object.assign(h.r,persisted);h.advance(5000);await h.finish();assert.equal(h.calls(),2);h.advance(5000);await h.finish();assert.equal(h.calls(),3);assert.equal(h.r.successCardSaved,true);assert.equal(h.cleared(),true);
});
test('continuous transient failures stop after six persistence attempts with evidence retained',async()=>{
 const h=finishHarness(()=>({ok:false,code:'native_host_unavailable'}));for(let i=0;i<20;i++){await h.finish();h.advance(60000)}
 assert.equal(h.calls(),6);assert.equal(h.r.cardSaveRetry.manual,true);assert.ok(h.r.submitLease.cardEvidence);assert.equal(h.cleared(),false);assert.equal(h.reports.length,1);
});

test('late valid legacy receipt releases missing-evidence hold without payment replay or native polling',async()=>{
 const store={},p=persistence(store),r={...run(),submitLease:null};
 const h=finishHarness(()=>p.persist(r,{id:11}),async()=>{const value=await p.persist(r,{id:11},{probeOnly:true});return value.ok?value.evidenceAttempt:''});
 await h.finish();assert.equal(h.r.cardSaveRetry.manual,true);assert.equal(p.calls.length,0);
 for(let i=0;i<10;i++)await h.finish();assert.equal(p.calls.length,0);assert.equal(h.calls(),1);
 store._safLastSuccessfulPaymentCard={...evidence(),recordedAt:Date.now()};
 await h.finish();assert.equal(h.cleared(),true);assert.equal(p.calls.length,2);assert.equal(p.calls[1].cardNumber,'4242424242424242');
});
test('unknown result preserves exact attempt and fences second submit across worker restart',async()=>{
 const state=initial();state.submitLease.phase='waiting_result';state.submitLease.cardEvidence=evidence();const h=coordinator(state);
 await h.api.handleSubmitMessage({...prepared(),action:'SAF_MULTI_F8_SUBMIT_RESULT',status:'unknown'},sender);
 assert.equal(h.read().submitLease.needsResultVerification,true);assert.equal(h.read().submitLease.cardEvidence.attemptId,evidence().attemptId);
 const restarted=coordinator(JSON.parse(JSON.stringify(h.read())));
 const result=await restarted.api.handleSubmitMessage({...prepared(),action:'SAF_MULTI_F8_SUBMIT_READY'},sender);
 assert.equal(result.code,'result_verification_required');assert.ok(restarted.read().submitLease.cardEvidence);
});

test('invalid legacy evidence is diagnosed without dispatch or exception/retry loop',async()=>{
 const h=persistence({_safLastSuccessfulPaymentCard:{...evidence(),expiry:'bad',recordedAt:Date.now()}});const r={...run(),submitLease:null};
 assert.equal((await h.persist(r,{id:11},{probeOnly:true})).code,'successful_card_evidence_invalid');assert.equal(h.calls.length,0);
});
test('cancellation after persistence ACK cannot mutate completion or close another owner',async()=>{
 let checks=0;const h=finishHarness(()=>({ok:true}),undefined,async()=>++checks===1);
 const result=await h.finish();assert.equal(result.code,'cancelled');assert.equal(h.r.successCardSaved,undefined);assert.equal(h.cleared(),false);assert.ok(h.r.submitLease.cardEvidence);
});
