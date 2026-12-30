import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectProfilesEvidence, inspectProfileEvidence } from './autoCreateProcessOwnership.js';

const root = 'C:\\profiles';
const ticks = '638700000000000000';
const subjects = Array.from({length:9}, (_, i) => ({operationId:`op-${i}`, profileId:(i+1).toString(16).padStart(24,'0'), networkMode:'noi', noiProcessIdentity:`${i+100}:${ticks}`}));
const rows = subjects.map((s,i) => ({pid:i+100,created:ticks,name:'orbita.exe',command:`orbita.exe --user-data-dir=${root}\\${s.profileId}`}));
const raw = (values: unknown[]) => JSON.stringify({complete:true,count:values.length,rows:values});
const signal = () => new AbortController().signal;

test('nine profiles share one raw inventory and include every expected PID', async () => {
  let calls = 0;
  const results = await inspectProfilesEvidence(subjects, root, signal(), async pids => {
    calls++; assert.deepEqual(pids, rows.map(r=>r.pid)); return raw(rows);
  });
  assert.equal(calls,1); assert.equal(results.size,9);
  for (const s of subjects) assert.deepEqual(results.get(s.operationId), {state:'running',identity:s.noiProcessIdentity,directory:`${root}\\${s.profileId}`});
});

test('unreadable first snapshot shares exactly one retry and preserves classification', async () => {
  let calls = 0;
  const results = await inspectProfilesEvidence(subjects, root, signal(), async () => raw(++calls===1 ? rows.map(r=>({...r,command:null})) : rows));
  assert.equal(calls,2);
  for (const result of results.values()) { assert.equal(result.state,'running'); assert.equal(result.retryReason,'RECOVERED'); }
});

test('persistent unreadable commands never prove absence', async () => {
  let calls=0;
  const results=await inspectProfilesEvidence(subjects,root,signal(),async()=>{calls++;return raw(rows.map(r=>({...r,command:null})));});
  assert.equal(calls,2);
  for(const result of results.values()) assert.deepEqual(result,{state:'unknown',reason:'BROWSER_COMMAND_UNAVAILABLE',retryReason:'PERSISTENT'});
});

test('known PID reused by unrelated executable is unknown rather than stopped', async () => {
  const results=await inspectProfilesEvidence(subjects,root,signal(),async pids=> {
    assert.ok(pids.includes(100));
    return raw([{pid:100,created:'638700000000000001',name:'editor.exe',command:'editor.exe'},...rows.slice(1)]);
  });
  assert.deepEqual(results.get('op-0'),{state:'unknown',reason:'IDENTITY_CONFLICT'});
  assert.equal(results.get('op-1')?.state,'running');
});

test('invalid and failed inventory remains unknown for every subject', async () => {
  for(const provider of [async()=>'{',async()=>JSON.stringify({complete:false,count:0,rows:[]}),async()=>{throw {code:'EACCES'};}]) {
    const results=await inspectProfilesEvidence(subjects,root,signal(),provider);
    for(const result of results.values()) assert.equal(result.state,'unknown');
  }
});

test('abort before scan avoids provider; abort during scan invalidates all results', async () => {
  for(const before of [true,false]) {
    const controller=new AbortController();let calls=0;
    if(before) controller.abort();
    const results=await inspectProfilesEvidence(subjects,root,controller.signal,async()=>{calls++;controller.abort();return raw(rows);});
    assert.equal(calls,before?0:1);
    for(const result of results.values()) assert.deepEqual(result,{state:'unknown',reason:'CANCELLED'});
  }
});

test('each batch and subsequent single-profile proof reads fresh inventory', async () => {
  let calls=0;
  const provider=async()=>{calls++;return raw(calls===1?rows:[]);};
  assert.equal((await inspectProfilesEvidence(subjects,root,signal(),provider)).get('op-0')?.state,'running');
  const second=await inspectProfilesEvidence(subjects,root,signal(),provider);
  for(const result of second.values()) assert.equal(result.state,'stopped');
  assert.equal((await inspectProfileEvidence(subjects[0].profileId,root,undefined,signal(),subjects[0].noiProcessIdentity,provider)).state,'stopped');
  assert.equal(calls,3);
});

test('duplicate operation identifiers cannot overwrite conflicting ownership evidence', async () => {
  let calls=0;
  const results=await inspectProfilesEvidence([{...subjects[0]},{...subjects[1],operationId:'op-0'}],root,signal(),async()=>{calls++;return raw(rows);});
  assert.deepEqual(results.get('op-0'),{state:'unknown',reason:'IDENTITY_CONFLICT'});assert.equal(calls,0);
});
