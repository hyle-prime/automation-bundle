import assert from 'node:assert/strict';
import test from 'node:test';
import { ProxyWaitError } from '../utils/proxyWaitReason.js';
import { AutoCreateSupervisor } from './autoCreateSupervisor.js';
import { mapAutoCreateLogin } from './autoCreateProduction.js';
import { AutoCreateProxyPool } from './autoCreateProxyPool.js';
import { emptyAutoCreateRegistry } from './autoCreateRegistry.js';

const operationId = 'test-operation';
const profile = { profileId: 'a'.repeat(24), name: 'profile-1', accountCorrelationId: 'account-fixture', accountJobId: operationId };

test('Noi startup cleanup recovers a late exact process binding before authorizing Stop',async()=>{
 const {supervisor:a,slot}=fixture('rejected');
 Object.assign(slot,{state:'CLEANUP_PENDING',profileName:profile.name,profileId:profile.profileId,
  closeIntentId:'startup-stop',closeReason:'noi_proxy_not_confirmed'});
 const proof={noiProcessIdentity:'123:638000000000000000',localProfileDirectory:'C:\\profiles\\'+profile.profileId};
 let now=Date.now(),scans=0,stops=0,running=true;
 a.now=()=>now;
 a.dependencies.recoverNoiCleanupProcess=async()=>++scans<5?undefined:proof;
 a.dependencies.inspectPhysicalProfile=async()=>running?'running':'stopped';
 a.dependencies.stopOwnedProfile=async(owner:any)=>{
  assert.equal(owner.noiProcessIdentity,proof.noiProcessIdentity);
  assert.equal(owner.localProfileDirectory,proof.localProfileDirectory);
  stops++;running=false;
 };
 const signal=new AbortController().signal;
 for(let i=0;i<5;i++){await a.reconcileNoiCleanup(structuredClone(a.registry.slots[0]),signal,2);now+=60000;}
 assert.equal(scans,5);assert.equal(stops,0);
 assert.equal(a.registry.slots[0].noiProcessIdentity,proof.noiProcessIdentity);
 await a.reconcileNoiCleanup(structuredClone(a.registry.slots[0]),signal,2);
 assert.equal(stops,1);assert.equal(a.registry.slots.length,0);
});

test('late startup proof cannot bind or stop a replacement operation',async()=>{
 const {supervisor:a,slot}=fixture('rejected');
 Object.assign(slot,{state:'CLEANUP_PENDING',profileName:profile.name,profileId:profile.profileId,closeIntentId:'startup-stop'});
 let resolveProof!:(proof:any)=>void,stops=0;
 a.dependencies.recoverNoiCleanupProcess=async()=>new Promise(resolve=>{resolveProof=resolve;});
 a.dependencies.inspectPhysicalProfile=async()=> 'running';
 a.dependencies.stopOwnedProfile=async()=>{stops++;};
 const task=a.reconcileNoiCleanup(structuredClone(slot),new AbortController().signal,2);
 a.registry.slots[0]={...slot,operationId:'replacement'};
 resolveProof({noiProcessIdentity:'123:638000000000000000',localProfileDirectory:'C:\\profiles\\'+profile.profileId});
 await task;
 assert.equal(stops,0);assert.equal(a.registry.slots[0].operationId,'replacement');
 assert.equal(a.registry.slots[0].noiProcessIdentity,undefined);
});

test("Noi completion preserves legacy upgrade",async()=>{
 const f=fixture("rejected");let completion:any,requests=0;
 f.adapter.requestProxy=async()=>{requests++;return "APPLIED";};
 f.adapter.verifyConnectivity=async()=>true;
 f.adapter.loginCompletion=Promise.resolve({...{"login":"offer_upgrade"},profileId:profile.profileId,owner:{operationId,generation:2,slot:1}});
 f.supervisor.bindProfileResult=async(_slot:any,_account:any,value:any)=>{completion=await value.completion;};
 await f.supervisor.executeNoiAccount(f.slot,{account:{},state:"reserved"},new AbortController().signal,2);
 assert.equal(completion?.login,"noi_rotation_unconfirmed");assert.equal(requests,1);
});

test("Noi completion preserves legacy unconfirmed offer",async()=>{
 const f=fixture("rejected");let completion:any,requests=0;
 f.adapter.requestProxy=async()=>{requests++;return "APPLIED";};
 f.adapter.verifyConnectivity=async()=>true;
 f.adapter.loginCompletion=Promise.resolve({...{"login":"offer_unconfirmed"},profileId:profile.profileId,owner:{operationId,generation:2,slot:1}});
 f.supervisor.bindProfileResult=async(_slot:any,_account:any,value:any)=>{completion=await value.completion;};
 await f.supervisor.executeNoiAccount(f.slot,{account:{},state:"reserved"},new AbortController().signal,2);
 assert.equal(completion?.login,"noi_rotation_unconfirmed");assert.equal(requests,1);
});

test("Noi completion preserves technical receipt timeout",async()=>{
 const f=fixture("rejected");let completion:any,requests=0;
 f.adapter.requestProxy=async()=>{requests++;return "APPLIED";};
 f.adapter.verifyConnectivity=async()=>true;
 f.adapter.loginCompletion=Promise.resolve({...mapAutoCreateLogin("manual_action_required","noi_rotation_receipt_unconfirmed"),profileId:profile.profileId,owner:{operationId,generation:2,slot:1}});
 f.supervisor.bindProfileResult=async(_slot:any,_account:any,value:any)=>{completion=await value.completion;};
 await f.supervisor.executeNoiAccount(f.slot,{account:{},state:"reserved"},new AbortController().signal,2);
 assert.equal(completion?.login,"noi_rotation_unconfirmed");assert.equal(requests,1);
});

test("Noi completion preserves confirmed four-rotation budget",async()=>{
 const f=fixture("rejected");let completion:any,requests=0;
 f.adapter.requestProxy=async()=>{requests++;return "APPLIED";};
 f.adapter.verifyConnectivity=async()=>true;
 f.adapter.loginCompletion=Promise.resolve({...mapAutoCreateLogin("manual_action_required","auto_create_ctrl_shift_9_exhausted"),profileId:profile.profileId,owner:{operationId,generation:2,slot:1}});
 f.supervisor.bindProfileResult=async(_slot:any,_account:any,value:any)=>{completion=await value.completion;};
 await f.supervisor.executeNoiAccount(f.slot,{account:{},state:"reserved"},new AbortController().signal,2);
 assert.equal(completion?.login,"exhausted");assert.equal(requests,1);
});

function fixture(mode: 'throw' | 'rejected' | 'pending-failure' | 'pending-throw') {
  const effects: string[] = [];
  const registry = emptyAutoCreateRegistry();
  registry.mode = 'running'; registry.generation = 2;
  const slot: any = { slot: 1, operationId, ownerGeneration: 2, ownerRevision: 1, networkMode: 'noi', state: 'QUEUED',
    accountState: 'reserved', loginAttempts: 0, proxyFailureCount: 0, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  registry.slots = [slot];
  const adapter: any = {
    cancelLoginAttempt() { effects.push('cancel'); },
    async createDirect(_owner: unknown, _signal: unknown, record: (p: typeof profile) => Promise<void>) {
      if (mode === 'throw') throw new Error('fixture failure');
      await record(profile); return profile;
    },
    async withBoundOwner(_owner: unknown, _profile: unknown, signal: AbortSignal, callback: Function) { return callback(signal, {}); },
    async bindProfile() { return true; },
    async requestProxy() { return mode === 'rejected' ? 'REJECTED' : 'PENDING'; },
    async readProxyStatus() { if (mode === 'pending-throw') throw Error('poll failure'); return 'REJECTED'; },
    async verifyConnectivity() { return false; }, async beginLogin() { effects.push('login'); return true; }
  };
  const supervisor: any = new AutoCreateSupervisor({
    proxyPool: new AutoCreateProxyPool({ async fetchCandidates() { return []; }, async probe() { return 0; } }),
    experimentalNoiAdapter: () => adapter,
    async createProfile() { throw Error('unexpected'); }, async retryProfile() { throw Error('unexpected'); },
    async inspectProfile() { throw Error('unexpected'); }, async healthCheck() { return 0; },
    async rotateRunningProfile() { throw Error('unexpected'); }, async stopOwnedProfile() { effects.push('stop'); },
    async deleteProfileCache() {}, async loadRegistry() { return registry; }, async saveRegistry(value: any) { return value; },
    schedule: () => 1, clearSchedule() {}
  });
  supervisor.registry = registry;
  supervisor.cleanupTerminalSlot = async () => { effects.push('cleanup'); };
  return { supervisor, slot, effects, adapter, registry };
}

for (const mode of ['throw', 'rejected'] as const) test(`${mode}: revoke occurs before cleanup`, async () => {
  const f = fixture(mode);
  await f.supervisor.executeNoiAccount(f.slot, { account: {}, state: 'reserved' }, new AbortController().signal, 2);
  assert.deepEqual(f.effects, ['cancel', 'cleanup']);
});

for (const mode of ['pending-failure', 'pending-throw'] as const) test(`${mode}: pending resolution revokes exact attempt`, async () => {
  const f = fixture(mode);
  await f.supervisor.executeNoiAccount(f.slot, { account: {}, state: 'reserved' }, new AbortController().signal, 2);
  assert.deepEqual(f.effects, []);
  const entry = f.supervisor.pendingNoiProxies.get(operationId);
  assert.ok(entry);
  if (mode === 'pending-throw') await assert.rejects(entry.resume());
  else await entry.resume();
  assert.deepEqual(f.effects, ['cancel']);
  assert.equal(f.registry.slots[0]?.state, 'STALE_ISOLATED');
  assert.equal(f.registry.slots[0]?.reviewReason, 'retry_unconfirmed');
  assert.equal(f.registry.slots[0]?.profileId, profile.profileId);
  assert.ok(f.registry.slots[0]?.noiRequestId);
});

test('late pending failure cannot isolate a replacement owner', async () => {
  const f = fixture('pending-failure');
  let resolvePoll!: (value: string) => void, started!: () => void;
  const entered = new Promise<void>(resolve => { started = resolve; });
  f.adapter.readProxyStatus = async () => { started(); return new Promise(resolve => { resolvePoll = resolve; }); };
  await f.supervisor.executeNoiAccount(f.slot, { account: {}, state: 'reserved' }, new AbortController().signal, 2);
  const entry = f.supervisor.pendingNoiProxies.get(operationId);
  const task = entry.resume();
  await entered;
  f.registry.slots[0] = { ...f.registry.slots[0], operationId: 'replacement-operation', state: 'STARTING' };
  resolvePoll('REJECTED');
  await task;
  assert.equal(f.registry.slots[0]?.operationId, 'replacement-operation');
  assert.equal(f.registry.slots[0]?.state, 'STARTING');
  assert.deepEqual(f.effects, ['cancel']);
});

test('late failure from old operation does not clean up the replacement owner', async () => {
  const f = fixture('throw');
  let rejectAttempt!: (reason: Error) => void;
  let started!: () => void;
  const entered = new Promise<void>(resolve => { started = resolve; });
  f.adapter.createDirect = async () => {
    started();
    return new Promise((_resolve, reject) => { rejectAttempt = reject; });
  };
  const task = f.supervisor.executeNoiAccount(f.slot, { account: {}, state: 'reserved' }, new AbortController().signal, 2);
  await entered;
  f.registry.slots[0] = { ...f.slot, operationId: 'replacement-operation' };
  rejectAttempt(new Error('old attempt failed'));
  await task;
  assert.deepEqual(f.effects, ['cancel']);
  assert.equal(f.registry.slots[0]?.operationId, 'replacement-operation');
});

test('unconfirmed startup inventory retains the account and cannot authorize an automatic Stop', async () => {
  const f = fixture('throw');
  f.adapter.createDirect = async (_owner: unknown, _signal: unknown, record: (p: typeof profile) => Promise<void>) => {
    await record(profile);
    throw Object.assign(new Error('inventory unavailable'), { code: 'NOI_PROFILE_INVENTORY_UNCONFIRMED' });
  };
  await f.supervisor.executeNoiAccount(f.slot, { account: {}, state: 'reserved' }, new AbortController().signal, 2);
  assert.deepEqual(f.effects, ['cancel']);
  assert.equal(f.registry.slots[0]?.state, 'STALE_ISOLATED');
  assert.equal(f.registry.slots[0]?.closeIntentId, undefined);
  assert.equal(f.registry.slots[0]?.reviewReason, 'start_unconfirmed');
  assert.equal(f.registry.slots[0]?.accountState, 'reserved');
  assert.equal(f.registry.slots[0]?.profileId, profile.profileId);
});

test('late unconfirmed inventory cannot isolate or stop a replacement owner', async () => {
  const f = fixture('throw');
  let rejectAttempt!: (error: Error) => void, started!: () => void;
  const entered = new Promise<void>(resolve => { started = resolve; });
  f.adapter.createDirect = async () => { started(); return new Promise((_resolve, reject) => { rejectAttempt = reject; }); };
  const task = f.supervisor.executeNoiAccount(f.slot, { account: {}, state: 'reserved' }, new AbortController().signal, 2);
  await entered;
  f.registry.slots[0] = { ...f.slot, operationId: 'replacement-operation', state: 'STARTING' };
  rejectAttempt(Object.assign(new Error('unconfirmed'), { code: 'NOI_PROFILE_INVENTORY_UNCONFIRMED' }));
  await task;
  assert.deepEqual(f.effects, ['cancel']);
  assert.equal(f.registry.slots[0]?.operationId, 'replacement-operation');
  assert.equal(f.registry.slots[0]?.state, 'STARTING');
});

for (const change of ['accountCorrelationId', 'profileName', 'accountRuntimeId', 'loginAttempts', 'ownerRevision', 'deadline'] as const) {
  test('late Nối checkpoint leaves changed owner untouched: ' + change, async () => {
    const f = fixture('pending-failure');
    let snapshot: any;
    f.adapter.requestProxy = async () => {
      const row = f.registry.slots[0]!;
      Object.assign(row, change === 'deadline'
        ? { state: 'CLEANUP_PENDING', deadlineStopDispatch: 'may_have_run', closeIntentId: 'existing' }
        : { [change]: change === 'loginAttempts' || change === 'ownerRevision' ? 99 : 'replaced' });
      snapshot = structuredClone(row);
      return 'APPLIED';
    };
    f.adapter.verifyConnectivity = async () => { f.effects.push('verify'); return true; };
    await f.supervisor.executeNoiAccount(f.slot, { account: {}, state: 'reserved' }, new AbortController().signal, 2);
    assert.deepEqual(f.registry.slots[0], snapshot);
    assert.deepEqual(f.effects, ['cancel']);
  });
}

test('two cleanup paths, lost ACK, restart and slow exit deliver one physical Stop', async () => {
  const { supervisor: a, slot } = fixture('rejected');
  delete a.cleanupTerminalSlot;
  Object.assign(slot,{state:'CLEANUP_PENDING',profileName:profile.name,profileId:profile.profileId,
    accountState:'discarded_exhausted',closeIntentId:'close-one',closeReason:'noi_proxy_not_confirmed'});
  const signal = new AbortController().signal;
  let disk = structuredClone(a.registry), clicks = 0, running = true;
  const deps = {async inspectPhysicalProfile(){return running?'running':'stopped'},
    async stopOwnedProfile(){ clicks++; throw Error('lost ACK'); },
    async saveRegistry(value:any){ disk=structuredClone(value); return value; }};
  Object.assign(a.dependencies,deps); a.saveRegistry=deps.saveRegistry;
  await Promise.all([a.cleanupTerminalSlot(slot,signal),a.reconcileNoiCleanup(structuredClone(slot),signal,2)]);
  assert.equal(disk.slots[0].noiCloseDispatch,'may_have_run');
  const b = fixture('rejected').supervisor;
  b.registry = structuredClone(disk);
  Object.assign(b.dependencies,deps); b.saveRegistry=deps.saveRegistry;
  await b.reconcileNoiCleanup(structuredClone(disk.slots[0]),signal,2);
  assert.equal(clicks,1);
  assert.equal(disk.slots.length,1);
  running=false;
  await b.reconcileNoiCleanup(structuredClone(disk.slots[0]),signal,2);
  assert.equal(disk.slots.length,0);
});

test('same directory and PID with changed creation ticks cannot authorize Stop', async () => {
  const {sameBrowser} = await import('./autoCreateProcessOwnership.js');
  const original='123:638000000000000000';
  let clicks=0;
  for (const observed of [undefined,'123:638000000000000001',original]) {
    if (await sameBrowser('fixture', original, async () => observed)) clicks++;
  }
  assert.equal(clicks,1);
});

for (const phase of ["request", "poll"]) test("missing job at " + phase + " is isolated once and cannot change the proxy again", async () => {
  const f = fixture("pending-failure");
  const calls: string[] = [];
  f.adapter.requestProxy = async () => {
    calls.push("request");
    if (phase === "request") throw new ProxyWaitError("job_missing", "synthetic");
    return "PENDING";
  };
  f.adapter.readProxyStatus = async () => {
    calls.push("poll");
    throw new ProxyWaitError("job_missing", "synthetic");
  };
  await f.supervisor.executeNoiAccount(f.slot, {account: {}, state: "reserved"}, new AbortController().signal, 2);
  if (phase === "poll") {
    const entry = f.supervisor.pendingNoiProxies.get(operationId);
    await entry.resume();
    await entry.resume();
  }
  assert.deepEqual(calls, phase === "poll" ? ["request", "poll"] : ["request"]);
  assert.equal(f.supervisor.pendingNoiProxies.has(operationId), false);
  assert.deepEqual(f.effects, ["cancel"]);
  assert.equal(f.registry.slots[0]?.state, "STALE_ISOLATED");
  assert.match(f.registry.slots[0]?.lastError ?? "", /job is missing/);
  assert.ok(f.registry.slots[0]?.noiRequestId);
});

test('proven pre-dispatch Stop rejection retries after a fresh observation and bounded delay', async () => {
  const {supervisor:a,slot}=fixture('rejected');
  Object.assign(slot,{state:'CLEANUP_PENDING',profileName:profile.name,profileId:profile.profileId,
    accountState:'consumed_success',closeIntentId:'close-one',closeReason:'terminal_success'});
  let now=Date.now(), calls=0, clicks=0, probes=0, running=true;
  a.now=()=>now;
  let disk=structuredClone(a.registry);
  a.dependencies.inspectPhysicalProfile=async()=>{probes++; return running?'running':'stopped';};
  a.dependencies.stopOwnedProfile=async()=>{
    calls++;
    if(calls===1) throw Object.assign(Error('inventory unreadable before dispatch'),{code:'AUTO_CREATE_STOP_NOT_DISPATCHED'});
    clicks++; running=false;
  };
  a.saveRegistry=async(value:any)=>{disk=JSON.parse(JSON.stringify(value)); return value;};
  const signal=new AbortController().signal;
  await a.reconcileNoiCleanup(structuredClone(a.registry.slots[0]),signal,2);
  assert.equal(clicks,0);
  assert.equal(disk.slots[0].noiCloseDispatch,undefined,'only proven non-dispatch may clear claim');
  await a.reconcileNoiCleanup(structuredClone(a.registry.slots[0]),signal,2);
  assert.equal(calls,1,'must not retry in a hot loop');
  now+=5000;
  await a.reconcileNoiCleanup(structuredClone(a.registry.slots[0]),signal,2);
  assert.equal(calls,2); assert.equal(clicks,1); assert.ok(probes>=3);
  assert.equal(disk.slots.length,0);
});

test('proven non-dispatch retries beyond three failures with bounded backoff and can finish', async()=>{
  const {supervisor:a,slot}=fixture('rejected');
  Object.assign(slot,{state:'CLEANUP_PENDING',profileName:profile.name,profileId:profile.profileId,
    accountState:'consumed_success',closeIntentId:'close-one',closeReason:'terminal_success'});
  let now=Date.now(),calls=0,running=true;
  a.now=()=>now;
  a.dependencies.inspectPhysicalProfile=async()=>running?'running':'stopped';
  a.dependencies.stopOwnedProfile=async()=>{calls++;if(calls<=3)throw Object.assign(Error('not sent'),{code:'AUTO_CREATE_STOP_NOT_DISPATCHED'});running=false;};
  const signal=new AbortController().signal;
  for(const advance of [0,5000,10000,19999]){now+=advance;await a.reconcileNoiCleanup(structuredClone(a.registry.slots[0]),signal,2);}
  assert.equal(calls,3,'fourth attempt waits for the fresh backoff deadline');
  now+=1;
  await a.reconcileNoiCleanup(structuredClone(a.registry.slots[0]),signal,2);
  assert.equal(calls,4);
  assert.equal(a.registry.slots.length,0);
});

test('expired terminal cleanup is not starved by expiry scheduling after an uncertain Stop', async()=>{
  const {supervisor:a,slot}=fixture('rejected');
  const now=Date.now();a.now=()=>now;
  Object.assign(slot,{state:'CLEANUP_PENDING',profileName:profile.name,profileId:profile.profileId,
    accountState:'consumed_success',createdAt:new Date(now-21*60000).toISOString(),
    closeIntentId:'close-one',closeReason:'terminal_success',noiCloseDispatch:'may_have_run'});
  let probes=0,clicks=0;
  a.dependencies.inspectPhysicalProfile=async()=>{probes++;return 'stopped';};
  a.dependencies.stopOwnedProfile=async()=>{clicks++;};
  const signal=new AbortController().signal;
  a.scheduleNoiExpiryChecks(signal,2);
  a.scheduleNoiCleanups(signal,2);
  await Promise.all([...a.activeReconcileTasks.values()]);
  assert.equal(probes,2,'initial observation and final release guard both verify absence');assert.equal(clicks,0);assert.equal(a.registry.slots.length,0);
});

test('failed persistence of proven non-dispatch retains durable uncertain claim across restart', async()=>{
  const {supervisor:a,slot}=fixture('rejected');
  Object.assign(slot,{state:'CLEANUP_PENDING',profileName:profile.name,profileId:profile.profileId,
    accountState:'consumed_success',closeIntentId:'close-one',closeReason:'terminal_success'});
  let disk=JSON.parse(JSON.stringify(a.registry)),calls=0,writes=0;
  a.dependencies.inspectPhysicalProfile=async()=> 'running';
  a.dependencies.stopOwnedProfile=async()=>{calls++;throw Object.assign(Error('not sent'),{code:'AUTO_CREATE_STOP_NOT_DISPATCHED'});};
  a.saveRegistry=async(value:any)=>{if(++writes===2)throw Error('disk denied');disk=JSON.parse(JSON.stringify(value));return value;};
  const signal=new AbortController().signal;
  await assert.rejects(a.reconcileNoiCleanup(structuredClone(slot),signal,2),/disk denied/);
  assert.equal(a.registry.slots[0].noiCloseDispatch,'may_have_run');
  assert.equal(disk.slots[0].noiCloseDispatch,'may_have_run');
  const {supervisor:b}=fixture('rejected');b.registry=JSON.parse(JSON.stringify(disk));
  b.dependencies.inspectPhysicalProfile=async()=> 'running';
  b.dependencies.stopOwnedProfile=async()=>{calls++;};
  await b.reconcileNoiCleanup(structuredClone(b.registry.slots[0]),signal,2);
  assert.equal(calls,1,'restart cannot infer an unwritten non-dispatch outcome');
});

test('late proven non-dispatch cannot clear a replacement owner claim',async()=>{
  const {supervisor:a,slot}=fixture('rejected');
  Object.assign(slot,{state:'CLEANUP_PENDING',profileName:profile.name,profileId:profile.profileId,
    accountState:'consumed_success',closeIntentId:'close-one',closeReason:'terminal_success'});
  a.dependencies.inspectPhysicalProfile=async()=> 'running';
  let reject!: (error:Error)=>void,entered!:()=>void;
  const started=new Promise<void>(r=>entered=r);
  a.dependencies.stopOwnedProfile=async()=>{entered();return new Promise<void>((_r,j)=>reject=j);};
  const task=a.reconcileNoiCleanup(structuredClone(slot),new AbortController().signal,2);
  await started;
  a.registry.slots[0]={...a.registry.slots[0],operationId:'replacement',closeIntentId:'replacement-close'};
  const replacement=structuredClone(a.registry.slots[0]);
  reject(Object.assign(Error('not sent'),{code:'AUTO_CREATE_STOP_NOT_DISPATCHED'}));
  await task;
  assert.deepEqual(a.registry.slots[0],replacement);
});

for (const field of ["ownerRevision", "profileName", "noiProcessIdentity", "localProfileDirectory"]) {
  test("login authority cannot survive replacement of " + field, async () => {
    const f = fixture("rejected");
    let authority!: (phase: string, request: string, profileId: string) => boolean;
    f.supervisor.dependencies.experimentalNoiAdapter = (_account: unknown, _owner: unknown, can: typeof authority) => {
      authority = can;
      return f.adapter;
    };
    f.adapter.requestProxy = async () => "APPLIED";
    f.adapter.verifyConnectivity = async () => true;
    let receiverChanges = 0;
    let permitted = false;
    f.adapter.beginLogin = async () => {
      const row: any = f.registry.slots[0];
      permitted = authority("login", row.noiRequestId, profile.profileId);
      row[field] = field === "ownerRevision" ? row.ownerRevision + 1 : "replacement";
      if (authority("login", row.noiRequestId, profile.profileId)) receiverChanges++;
      return true;
    };
    await f.supervisor.executeNoiAccount(f.slot, {account: {}, state: "reserved"}, new AbortController().signal, 2);
    assert.equal(permitted, true);
    assert.equal(receiverChanges, 0);
    assert.equal(f.registry.slots[0]?.noiStage, "LOGIN_MAY_HAVE_RUN");
  });
}

for (const key of ["cleanupStopDispatch", "cleanupCacheDispatch", "noiRequestId", "browserProcessIdentity"]) {
  test("a concurrent claim or changed identity fences physical Stop for " + key, async () => {
    const f = fixture("rejected");
    Object.assign(f.slot, {state: "CLEANUP_PENDING", profileId: profile.profileId, profileName: profile.name,
      accountState: "discarded_exhausted", closeIntentId: "close-once", closeReason: "noi_proxy_not_confirmed"});
    let receiverClicks = 0;
    f.supervisor.dependencies.inspectPhysicalProfile = async () => {
      Object.assign(f.registry.slots[0]!, { [key]: key === "browserProcessIdentity" ? "71:638000000000000000"
        : key === "noiRequestId" ? "01234567-89ab-4cde-8fab-0123456789ab" : "may_have_run" });
      return "running";
    };
    f.supervisor.dependencies.stopOwnedProfile = async () => { receiverClicks++; };
    await f.supervisor.reconcileNoiCleanup(structuredClone(f.slot), new AbortController().signal, 2);
    assert.equal(receiverClicks, 0);
    assert.equal(f.registry.slots[0]?.noiCloseDispatch, undefined);
  });
}
