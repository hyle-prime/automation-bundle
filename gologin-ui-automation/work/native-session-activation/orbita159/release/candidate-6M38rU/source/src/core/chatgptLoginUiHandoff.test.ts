import test from 'node:test';
import assert from 'node:assert/strict';
import {createLoginUiHandoff,waitForNoiLaunch} from './chatgptLoginUiHandoff.js';
import {AutomationCoordinator} from './automationCoordinator.js';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const deferred=()=>{let resolve!:()=>void;return {promise:new Promise<void>(r=>{resolve=r;}),resolve:()=>resolve()};};
const turn=()=>new Promise<void>(r=>setImmediate(r));

test('handover waits for existing UI work and later watchdog waits for shared lease',async()=>{
 const active=deferred(),shared=deferred(),events:string[]=[];
 const gate=createLoginUiHandoff(undefined,async task=>{events.push('shared-wait');await shared.promise;return task();});
 const old=gate.run(async()=>{events.push('old-start');await active.promise;events.push('old-end');});
 await turn();const transfer=gate.handover(()=>events.push('release-outer'));
 await turn();assert.deepEqual(events,['old-start']);
 active.resolve();await old;await transfer;
 const next=gate.run(async()=>{events.push('watchdog');});await turn();
 assert.deepEqual(events,['old-start','old-end','release-outer','shared-wait']);
 shared.resolve();await next;assert.equal(events.at(-1),'watchdog');
});

test('abort after handover prevents a queued watchdog mutation',async()=>{
 const shared=deferred(),controller=new AbortController();let mutations=0;
 const gate=createLoginUiHandoff(controller.signal,async task=>{await shared.promise;return task();});
 await gate.handover(()=>{});const next=gate.run(async()=>{mutations++;});
 await turn();controller.abort();shared.resolve();await assert.rejects(next);assert.equal(mutations,0);
});

test('bootstrap launch readiness releases without waiting for login completion',async()=>{
 const completion=deferred();await waitForNoiLaunch(Promise.resolve(),completion.promise,new AbortController().signal,()=>{throw Error('unexpected abort');},100);
});

test('startup timeout aborts but retains mutation task until real fullRun drain',async()=>{
 const completion=deferred(),controller=new AbortController();let released=false;
 const work=waitForNoiLaunch(new Promise(()=>{}),completion.promise,controller.signal,e=>controller.abort(e),5)
  .finally(()=>{released=true;});
 const observed=work.catch(()=>{});
 await new Promise(r=>setTimeout(r,20));assert.equal(controller.signal.aborted,true);assert.equal(released,false);
 completion.resolve();await observed;assert.equal(released,true);
});

test('real coordinator blocks another Create until timed-out fullRun actually settles',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'noi-ui-lease-')),coordinator=new AutomationCoordinator(join(dir,'ui.lock'));
 const completion=deferred(),controller=new AbortController();let mutation=0;
 const first=coordinator.runExclusive('create-A',async signal=>
  waitForNoiLaunch(new Promise(()=>{}),completion.promise,signal,e=>controller.abort(e),5),
  {signal:controller.signal,timeoutMs:500});
 await assert.rejects(first);
 await assert.rejects(coordinator.runExclusive('create-B',async()=>{mutation++;},{timeoutMs:100}));
 assert.equal(mutation,0);
 completion.resolve();
 // Await physical lock release via bounded repeated admission; no mutation
 // is performed until the retained operation has truly drained.
 for(let n=0;n<100;n++){
  try{await coordinator.runExclusive('create-B',async()=>{mutation++;},{timeoutMs:100});break;}
  catch{await new Promise(r=>setTimeout(r,5));}
 }
 assert.equal(mutation,1);
});
