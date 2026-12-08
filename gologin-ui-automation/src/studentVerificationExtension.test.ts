import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { randomUUID } from 'node:crypto';

const file = (name: string) => new URL(`../extensions/chatgpt-login-helper/${name}`, import.meta.url);
const verificationId = 'aaaaaaaaaaaaaaaaaaaaaaaa'; const programId = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const studentRecord = { schoolName: 'Test University', firstName: 'Private', lastName: 'Student', birthMonth: 2, birthDay: 14, birthYear: 2005, email: 'student@example.com' };
const studentRecordText = ['Test University','Private','Student','2','14','2005','student@example.com'].join('\n');
const turn = () => new Promise(resolve => setImmediate(resolve));
const officialFrame = (id = verificationId, program = programId) => ({ frameId: 3, url: `https://services.sheerid.com/verify/${program}/?verificationId=${id}` });
async function commandReply(h: Awaited<ReturnType<typeof harness>>, commandId = 'open') {
  for (let n = 0; n < 200 && !h.calls.some(call => call.payload?.action === 'reply' && call.payload.commandId === commandId); n++) await new Promise(resolve => setTimeout(resolve,2));
  const reply = h.calls.find(call => call.payload?.action === 'reply' && call.payload.commandId === commandId);
  assert.ok(reply, 'workflow must produce a command receipt'); return reply.payload;
}
async function waitUntil(check: () => boolean) {
  for (let n=0;n<300&&!check();n++) await new Promise(resolve=>setTimeout(resolve,2));
  assert.ok(check(),'expected workflow state');
}
async function cancelOpening(h: Awaited<ReturnType<typeof harness>>) {
  const invoke=() => new Promise<any>(resolve=>h.popup({namespace:'operator.student.popup',action:'status'},{id:'helper',url:'chrome-extension://helper/student_popup.html'},resolve));
  await new Promise(resolve=>h.popup({namespace:'operator.student.popup',action:'cancel'},{id:'helper',url:'chrome-extension://helper/student_popup.html'},resolve));
  for(let n=0;n<100;n++){const p=await invoke();if(!p.running){assert.equal(p.state,'cancelled');assert.equal(p.errorCode,undefined);return;}await new Promise(resolve=>setTimeout(resolve,2));}
  assert.fail('explicit cancellation must release the running workflow');
}
async function harness(commands: Array<{ commandId: string; method: string; args?: object }> = [], stored?: object, loseSubmitReply = false, terminalReason?: string, options: { localStored?: Record<string,any>; receiverFailures?: number; pendingStatuses?: number; wrongEmailOrigin?: boolean; missingStatusFrames?: number; badgeFailure?: boolean; nativeFailure?: boolean; nativeFailureReason?: string; nativeRuntimeFailure?: boolean; incompleteNativeStart?: boolean; executeFailure?: boolean; getFrames?: () => any[]; getTab?: () => object; send?: (message: any) => any; fastClock?: boolean; now?: () => number; pdfAdapter?: object; heartbeatIntervalMs?: number } = {}) {
  const source = await readFile(file('student_workflow.js'),'utf8');
  const session: Record<string, any> = stored ? { 'operator.student.workflow': structuredClone(stored) } : {};
  const local: Record<string, any> = structuredClone(options.localStored || {}); const calls: any[] = []; const writes: any[] = [];
  let hotkey: (name: string) => void = () => {}; let popup: any;
  let lastUrl = ''; let receiverFailures = options.receiverFailures || 0; let pendingStatuses = options.pendingStatuses || 0;
  let executingDocument = false, executingCommand = false;
  let missingFrames = options.missingStatusFrames || 0;
  const store = (data: Record<string, any>) => ({ get: async (key: string) => ({ [key]: data[key] }), set: async (values: object) => { Object.assign(data,structuredClone(values)); writes.push(structuredClone(values)); } });
  const chrome = {
    action: {
      setBadgeText: async (value: object) => { calls.push({ indicator: 'badge',value }); if (options.badgeFailure) throw new Error('secret-badge-error'); },
      setBadgeBackgroundColor: async (value: object) => { calls.push({ indicator: 'color',value }); },
      setTitle: async (value: object) => { calls.push({ indicator: 'title',value }); if (options.badgeFailure) throw new Error('secret-title-error'); }
    },
    storage: { session: store(session), local: store(local) },
    commands: { onCommand: { addListener: (callback: typeof hotkey) => { hotkey = callback; } }, getAll: async () => [{ name: 'start-student-verification', shortcut: 'Ctrl+Shift+3' }] },
    runtime: { id: 'helper', lastError: undefined as undefined | { message: string }, getURL: (name: string) => `chrome-extension://helper/${name}`, onMessage: { addListener: (callback: any) => { popup = callback; } },
      sendNativeMessage: (_host: string, message: any, callback: any) => {
        calls.push(structuredClone(message)); const p = message.payload;
        if (options.nativeRuntimeFailure) { chrome.runtime.lastError = { message: 'secret-runtime-token@example.com' }; callback(undefined); chrome.runtime.lastError = undefined; return; }
        if (options.nativeFailureReason) { callback({ ok: false, reason: options.nativeFailureReason }); return; }
        if (options.nativeFailure) { callback({ ok: false,reason: 'secret-native-error' }); return; }
        if (p.action === 'start' && options.incompleteNativeStart) { callback({ ok: true, state: 'starting' }); return; }
        if (p.action === 'start') callback({ ok: true, transportId: 'transport', capability: 'secret-capability', state: 'starting' });
        else if (p.action === 'poll') { const command = executingCommand ? undefined : commands.shift(); if (command) executingCommand = true; if (command?.method === 'uploadDocuments') executingDocument = true; callback(command ? { ok: true, state: 'running', terminal: false, command } : executingCommand ? { ok: true, state: executingDocument ? 'document_upload_intent' : 'running', terminal: false } : { ok: true, state: terminalReason ? 'blocked' : 'verified', reason: terminalReason, terminal: true }); }
        else if (p.action === 'reply' && p.commandId === 'submit' && loseSubmitReply) callback({ ok: false });
        else { if (p.action === 'reply') { executingDocument = false; executingCommand = false; } callback({ ok: true }); }
      }
    },
    tabs: {
      create: async (options: any) => { lastUrl = options.url; calls.push({ effect: 'create', options }); return { id: 11 }; },
      remove: async (tabId: number) => { calls.push({ effect: 'remove', tabId }); },
      get: async () => options.getTab ? options.getTab() : ({ status: 'complete', url: options.wrongEmailOrigin && lastUrl.includes('sheerid.com') ? 'https://evil.test/' : lastUrl || 'https://chatgpt.com/students/2026/' }),
      sendMessage: async (_tab: number, message: any) => {
        calls.push({ effect: message.operation, message: structuredClone(message), durable: structuredClone(session['operator.student.workflow']) });
        if (options.send) return options.send(message);
        if (message.operation === 'fill' && options.executeFailure) return { ok: false,error: 'secret-url-token@example.com' };
        if (message.operation === 'status' && receiverFailures-- > 0) throw new Error('Receiving end does not exist.');
        if (message.operation === 'status' && pendingStatuses-- > 0) return { ok: true, result: { step: 'pending',errorIds: [],verified: false,offerGranted: false } };
        return { ok: true, result: message.operation === 'probe' ? { ready: true, verificationId, programId } : message.operation === 'status' ? { step: 'emailLoop', errorIds: [], verified: false, offerGranted: false } : { completed: true } };
      }
    },
    webNavigation: { getAllFrames: async () => options.getFrames ? options.getFrames() : session['operator.student.workflow']?.command?.method === 'status' && missingFrames-- > 0 ? [] : [{ frameId: 3, url: `https://services.sheerid.com/verify/${programId}/?verificationId=${verificationId}` }] }
  };
  let clock = 0;
  runInNewContext(source,{ chrome, crypto: { randomUUID }, URL, Date: options.now ? { now: options.now } : options.fastClock ? { now: () => clock += 5000 } : Date, setTimeout: (fn: () => void,ms: number) => setTimeout(fn,ms === 10000 && options.heartbeatIntervalMs ? options.heartbeatIntervalMs : ms >= 10000 ? ms : 1), clearTimeout, console: { info() {}, log() {}, warn() {}, error() {} },
    StudentPdfNativeAdapter: options.pdfAdapter, Uint8Array, btoa, AbortController,
    SESSION_TRANSPORT_KEY: 'test.login.transport', storageGet: async () => 'dom' });
  await turn();
  return { hotkey: () => hotkey('start-student-verification'), popup, calls, session, local, writes };
}

test('navigation before receiver registration retries only the explicit non-delivery error', async () => {
  let delivered = false, attempts = 0;
  const h = await harness([{ commandId: 'open',method: 'openForm' }],undefined,false,undefined,{
    getFrames: () => delivered ? [officialFrame()] : [], getTab: () => ({ status: 'complete',url: 'https://chatgpt.com/students/2026/' }),
    send: message => {
      if (message.operation === 'entry') {
        if (++attempts < 3) throw new Error('Could not establish connection. Receiving end does not exist.');
        delivered = true; return { ok: true,result: { clicked: true } };
      }
      return { ok: true,result: { ready: true,verificationId,programId } };
    }
  }); h.hotkey(); assert.equal((await commandReply(h)).ok,true); assert.equal(attempts,3);
  for (const error of ['The message port closed before a response was received.','A listener indicated an asynchronous response, but the message channel closed.']) {
    const lost = await harness([{ commandId: 'open',method: 'openForm' }],undefined,false,undefined,{ getFrames: () => [], getTab: () => ({ status: 'complete',url: 'https://chatgpt.com/students/2026/' }),send: () => { throw new Error(error); } });
    lost.hotkey(); assert.equal((await commandReply(lost)).ok,false); assert.equal(lost.calls.filter(call => call.effect === 'entry').length,1);
  }
});

test('long commands heartbeat without claiming another command and retain only finite durable diagnostics', async () => {
  const h = await harness([{ commandId: 'open',method: 'openForm' },{ commandId: 'fill',method: 'fill',args: { record: studentRecord } }],undefined,false,undefined,{
    heartbeatIntervalMs: 10, send: async message => {
      if (message.operation === 'fill') { await new Promise(resolve => setTimeout(resolve,65)); return { ok: false,error: 'secret person secret@email.test',code: 'student_field_readback_timeout',field: 'first_name' }; }
      return { ok: true,result: { ready: true,verificationId,programId } };
    }
  }); h.hotkey(); const reply = await commandReply(h,'fill');
  assert.equal(reply.errorCode,'student_field_readback_timeout'); assert.equal(reply.field,'first_name');
  assert.equal(h.calls.filter(call => call.effect === 'fill').length,1);
  assert.ok(h.calls.filter(call => call.payload?.action === 'poll').length >= 5);
  const logs = h.local['operator.student.diagnostics']; assert.ok(logs.some((entry: any) => entry.code === reply.errorCode && entry.field === 'first_name'));
  assert.doesNotMatch(JSON.stringify(logs),/Private|Student|secret|capability|transportId|example\.com|email\.test/);
  const restored = await harness([],{ state: 'error',errorCode: reply.errorCode });
  assert.equal(restored.calls.filter(call => call.effect).length,0);
});
test('hotkey duplication starts one native job and never reads the ChatGPT account', async () => {
  const h = await harness(); h.hotkey(); h.hotkey(); await turn(); await turn();
  assert.equal(h.calls.filter(call => call.payload?.action === 'start').length,1);
  const source = await readFile(file('student_workflow.js'),'utf8');
  assert.doesNotMatch(source,/api\/auth\/session|accountEmail/);
  assert.ok(h.session['operator.student.client']);
  assert.equal(h.local['operator.student.client'],h.session['operator.student.client']);
  const other = await harness(); other.hotkey(); await turn(); await turn();
  assert.notEqual(other.local['operator.student.client'],h.local['operator.student.client']);
  assert.doesNotMatch(JSON.stringify(h.local['operator.student.recovery']),/capability|transportId/);
});
test('effect intent is durable before submit; lost receipt stops without replay or capability leak', async () => {
  const h = await harness([
    { commandId: 'open', method: 'openForm' },
    { commandId: 'fill', method: 'fill', args: { record: studentRecord } },
    { commandId: 'submit', method: 'submit' }
  ],undefined,true);
  h.hotkey(); for (let n = 0; n < 8; n++) await turn();
  const submissions = h.calls.filter(call => call.effect === 'submit');
  assert.equal(submissions.length,1); assert.equal(submissions[0].durable.command.phase,'intent');
  assert.equal(submissions[0].durable.submittedId,verificationId);
  assert.equal(h.session['operator.student.workflow'].state,'unknown');
  assert.ok(h.calls.some(call => call.payload?.action === 'cancel'));
  assert.equal(h.session['operator.student.workflow'].recordText,studentRecordText);
  const popup = await new Promise<any>(resolve => h.popup({ namespace: 'operator.student.popup',action: 'status' },{ id: 'helper',url: 'chrome-extension://helper/student_popup.html' },resolve));
  assert.equal(popup.recordText,studentRecordText);
  assert.ok(!JSON.stringify(h.calls.filter(call => call.effect).map(call => call.message || call.options)).includes('secret-capability'));
});
test('worker restart with unresolved intent cancels the transport and performs no browser actions', async () => {
  const h = await harness([], { state: 'running', transportId: 'transport', capability: 'secret-capability', command: { commandId: 'submit', method: 'submit', phase: 'intent' } });
  await turn();
  assert.equal(h.session['operator.student.workflow'].state,'unknown');
  assert.equal(h.calls.filter(call => call.payload?.action === 'cancel').length,1);
  assert.equal(h.calls.filter(call => call.effect).length,0);
});
test('new command ID cannot repeat the same verification submission', async () => {
  const h = await harness([{ commandId: 'open', method: 'openForm' },{ commandId: 'fill', method: 'fill', args: { record: studentRecord } },{ commandId: 'submit', method: 'submit' },{ commandId: 'submit-again', method: 'submit' }]);
  h.hotkey(); for (let n = 0; n < 8; n++) await turn();
  assert.equal(h.calls.filter(call => call.effect === 'submit').length,1);
  const rejected = h.calls.find(call => call.payload?.commandId === 'submit-again');
  assert.equal(rejected.payload.ok,false);
});
test('manifest scopes observer origins, keeps legacy login scripts and defines the requested shortcut', async () => {
  const manifest = JSON.parse(await readFile(file('manifest.json'),'utf8'));
  assert.equal(manifest.commands['start-student-verification'].suggested_key.default,'Ctrl+Shift+3');
  assert.ok(manifest.content_scripts.some((script: any) => script.js.includes('content.js')));
  const observer = manifest.content_scripts.find((script: any) => script.js.includes('student_observer.js'));
  assert.equal(observer.world,'MAIN'); assert.ok(observer.matches.every((origin: string) => !origin.includes('*://') && !origin.includes('chatgpt.com')));
});
test('passive network observer ignores unrelated paths, unsupported methods and mismatched response identities', async () => {
  const source = await readFile(file('student_observer.js'),'utf8');
  const events: any[] = []; let data: any = { verificationId, currentStep: 'success', errorIds: [] };
  const window = {
    fetch: async (_input?: unknown, _init?: unknown) => ({ status: 200, clone: () => ({ json: async () => data }) }),
    dispatchEvent: (event: any) => { events.push(JSON.parse(event.detail)); }
  };
  class Xhr { open() {} send() {} }
  class Event { detail: string; constructor(_type: string, options: any) { this.detail = options.detail; } }
  runInNewContext(source, { window, XMLHttpRequest: Xhr, CustomEvent: Event, URL, location: { href: 'https://services.sheerid.com/' } });
  await window.fetch(`https://my.sheerid.com/rest/v2/verification/${verificationId}`); await turn();
  assert.equal(events.length,1); assert.equal(events[0].verified,true); assert.equal(events[0].offerGranted,false);
  await window.fetch(`https://my.sheerid.com.evil.test/rest/v2/verification/${verificationId}`); await turn();
  await window.fetch(`https://my.sheerid.com/rest/v2/verification/${verificationId}`,{ method: 'POST' }); await turn();
  data = { verificationId: 'cccccccccccccccccccccccc', currentStep: 'success', errorIds: [] };
  await window.fetch(`https://my.sheerid.com/rest/v2/verification/${verificationId}`); await turn();
  assert.equal(events.length,1);
});

test('passive observer reports the real 429 and uncertain POST transport failure without retrying the request', async () => {
  const source = await readFile(file('student_observer.js'),'utf8'); const events: any[] = []; let requests = 0, reject = false;
  const window = { fetch: async (_input?: unknown,_init?: unknown) => { requests++; if (reject) throw Error('Private network error'); return {status:429}; },dispatchEvent: (event: any) => events.push(JSON.parse(event.detail)) };
  class Xhr { open() {} send() {} }
  class Event { detail: string; constructor(_type: string,options: any) { this.detail = options.detail; } }
  runInNewContext(source,{window,XMLHttpRequest:Xhr,CustomEvent:Event,URL,location:{href:officialFrame().url}});
  const url = `https://services.sheerid.com/rest/v2/verification/${verificationId}/step/collectStudentPersonalInfo`;
  await window.fetch(url,{method:'POST'}); assert.equal(events[0].step,'rateLimit'); assert.equal(events[0].verificationId,verificationId); assert.equal(requests,1);
  reject = true; await assert.rejects(window.fetch(url,{method:'POST'})); assert.equal(events[1].step,'transportError'); assert.equal(requests,2);
  await assert.rejects(window.fetch(`https://services.sheerid.com/rest/v2/verification/${verificationId}`)); assert.equal(events.length,2,'a failed read must not claim that a submit failed');
});

test('durable recovery survives cleared session storage without storing a native capability or replaying a submit', async () => {
  const recovery = { state: 'checking',jobId: 'old_job_123456',parentTabId: 11,verificationId,programId,submittedId: verificationId,recordText: studentRecordText,flowRunCount: 3,flowRunLimit: 5 };
  const h = await harness([{ commandId: 'resume_123456',method: 'resumeSession',args: {verificationId,programId} }],undefined,false,undefined,{ localStored: {'operator.student.recovery':recovery,'operator.student.client':'durable_client_123456'} });
  h.hotkey(); assert.equal((await commandReply(h,'resume_123456')).ok,true);
  const start = h.calls.find(call=>call.payload?.action==='start').payload;
  assert.equal(start.clientId,'durable_client_123456'); assert.equal(start.resumeJobId,recovery.jobId);
  assert.doesNotMatch(JSON.stringify(h.local['operator.student.recovery']),/secret-capability|transportId|capability/);
  assert.equal(h.calls.filter(call=>['submit','fill','create'].includes(call.effect)).length,0);
  assert.equal(h.local['operator.student.recovery'].flowRunCount,3);
  assert.equal(h.local['operator.student.recovery'].flowRunLimit,5);
  const visible = await new Promise<any>(resolve => h.popup({ namespace: 'operator.student.popup',action: 'status' },{ id: 'helper',url: 'chrome-extension://helper/student_popup.html' },resolve));
  assert.equal(visible.flowRunCount,3); assert.equal(visible.flowRunLimit,5);
});

for (const code of ['student_form_not_ready','student_entry_service_unavailable','student_control_missing','student_school_option_unavailable','student_month_option_unavailable','student_field_readback_timeout','student_form_condition_timeout']) test(`typed safe pre-submit ${code} acknowledges failure then accepts a fresh openForm`, async () => {
  let failed = false;
  const h = await harness([{ commandId: 'open-1',method: 'openForm' },{ commandId: 'fill-failed',method: 'fill',args: { record: studentRecord } },{ commandId: 'open-2',method: 'openForm' }],undefined,false,undefined,{
    send: message => {
      if (message.operation === 'fill' && !failed) { failed = true; return { ok: false,code,field: 'school' }; }
      return { ok: true,result: message.operation === 'probe' ? { ready: true,verificationId,programId } : { completed: true } };
    }
  }); h.hotkey();
  const receipt = await commandReply(h,'fill-failed'); assert.equal(receipt.ok,false); assert.equal(receipt.errorCode,code);
  assert.equal((await commandReply(h,'open-2')).ok,true);
  assert.equal(h.calls.filter(call => call.effect === 'create').length,2);
  assert.equal(h.calls.filter(call => call.payload?.action === 'cancel').length,0);
  assert.equal(h.calls.filter(call => call.effect === 'submit').length,0);
});

test('legacy saved rate limit does not block an explicitly requested hotkey run', async () => {
  const h = await harness([],undefined,false,undefined,{localStored:{'operator.student.recovery':{state:'manual_required',errorCode:'student_verification_rate_limited'}}});
  h.hotkey(); await turn(); await turn(); assert.equal(h.calls.length>0,true);
  assert.equal(h.calls.filter(call=>call.payload?.action==='start').length,1);
});

for (const method of ['openForm','fill','submit']) test(`typed ${method} rate-limit failure receipt keeps the worker polling for a fresh form`, async () => {
  let probes = 0; const freshId = 'cccccccccccccccccccccccc';
  let limited = false;
  const commands = method === 'openForm' ? [{ commandId: 'limited',method }]
    : [{ commandId: 'open-1',method: 'openForm' },...(method === 'submit' ? [{ commandId: 'fill-1',method: 'fill',args: { record: studentRecord } }] : []),{ commandId: 'limited',method,args: { record: studentRecord } }];
  const h = await harness([...commands,{ commandId: 'open-2',method: 'openForm' }],undefined,false,undefined,{
    getFrames: () => [officialFrame(limited ? freshId : verificationId)],
    send: message => {
      if (message.operation === (method === 'openForm' ? 'probe' : method) && !limited) {
        limited = true; if (message.operation === 'probe') probes++;
        return { ok: false,code: 'student_verification_rate_limited',error: 'HTTP 429' };
      }
      if (message.operation === 'probe') { probes++; return { ok: true,result: { ready: true,verificationId: limited ? freshId : verificationId,programId } }; }
      return { ok: true,result: { completed: true } };
    }
  }); h.hotkey();
  const failed = await commandReply(h,'limited'); assert.equal(failed.ok,false); assert.equal(failed.errorCode,'student_verification_rate_limited');
  const reopened = await commandReply(h,'open-2'); assert.equal(reopened.ok,true); assert.equal(reopened.result.verificationId,freshId);
  assert.equal(probes,2); assert.equal(h.calls.filter(call => call.effect === 'create').length,2);
  assert.equal(h.calls.filter(call => call.payload?.action === 'cancel').length,0);
});

test('observed rate-limit status permits a fresh form and resets session write flags', async () => {
  let probes = 0; const freshId = 'cccccccccccccccccccccccc';
  const h = await harness([
    { commandId: 'open-1',method: 'openForm' },{ commandId: 'fill-1',method: 'fill',args: { record: studentRecord } },
    { commandId: 'submit-1',method: 'submit' },{ commandId: 'status-1',method: 'status' },
    { commandId: 'open-2',method: 'openForm' },{ commandId: 'fill-2',method: 'fill',args: { record: studentRecord } },{ commandId: 'submit-2',method: 'submit' }
  ],undefined,false,undefined,{
    getFrames: () => [officialFrame(probes >= 2 ? freshId : verificationId)],
    send: message => ({ ok: true,result: message.operation === 'probe'
      ? { ready: true,verificationId: ++probes === 1 ? verificationId : freshId,programId }
      : message.operation === 'status' ? { step: 'rateLimit',errorIds: [],verified: false,offerGranted: false } : { completed: true } })
  }); h.hotkey();
  assert.equal((await commandReply(h,'status-1')).result.step,'rateLimit');
  assert.equal((await commandReply(h,'open-2')).ok,true); assert.equal((await commandReply(h,'submit-2')).ok,true);
  const submissions = h.calls.filter(call => call.effect === 'submit'); assert.equal(submissions.length,2);
  assert.equal(submissions[0].message.verificationId,verificationId); assert.equal(submissions[1].message.verificationId,freshId);
  const freshProbe = h.calls.filter(call => call.effect === 'probe').at(-1);
  assert.equal(freshProbe.durable.submittedId,undefined); assert.equal(freshProbe.durable.filledId,undefined);
  assert.equal(freshProbe.durable.documentRequestId,undefined); assert.equal(freshProbe.durable.errorCode,undefined);
});

test('reload restores finite failure text before any hotkey or native request', async () => {
  for (const [state,code] of [['manual_required','student_verification_rate_limited'],['error','student_form_not_ready']]) {
    const h=await harness([],undefined,false,undefined,{localStored:{'operator.student.recovery':{state,errorCode:code,recordText:studentRecordText}}});
    const popup=await new Promise<any>(resolve=>h.popup({namespace:'operator.student.popup',action:'status'},{id:'helper',url:'chrome-extension://helper/student_popup.html'},resolve));
    assert.equal(popup.state,state);assert.equal(popup.errorCode,code);assert.ok(popup.message.length>30);assert.equal(popup.recordText,studentRecordText);
    assert.equal(h.calls.filter(call=>call.payload||call.effect).length,0);
  }
});

test('successful read-only recovery clears a stale diagnostic while a newly observed rate limit remains visible', async () => {
  for (const limited of [false,true]) {
    const recovery={state:'unknown',jobId:'old_job_123456',parentTabId:11,verificationId,programId,submittedId:verificationId,errorCode:'student_command_failed'};
    const h=await harness([{commandId:'resume_123456',method:'resumeSession',args:{verificationId,programId}},{commandId:'status_123456',method:'status'}],recovery,false,undefined,{
      send: message=>({ok:true,result:message.operation==='status'?{step:limited?'rateLimit':'emailLoop',errorIds:[],verified:false,offerGranted:false}:{completed:true}})
    });
    h.hotkey();assert.equal((await commandReply(h,'status_123456')).ok,true);await turn();await turn();
    const logs=h.local['operator.student.diagnostics'];
    assert.ok(logs.some((entry:any)=>entry.command==='resumeSession'&&entry.event==='command_completed'&&entry.code===undefined));
    assert.ok(logs.some((entry:any)=>entry.command==='status'&&entry.event==='command_completed'&&entry.code===(limited?'student_verification_rate_limited':undefined)));
    assert.equal(h.session['operator.student.workflow'].errorCode,limited?'student_verification_rate_limited':undefined);
    if(limited)assert.match(h.session['operator.student.workflow'].message,/Verification Limit Exceeded/);
    assert.equal(h.calls.filter(call=>['submit','fill','create'].includes(call.effect)).length,0);
  }
});
test('safe backend reason codes produce actionable messages without browser actions', async () => {
  for (const reason of ['student_selection_required','student_records_busy','gmail_setup_required','gmail_authorization_failed','already_running','student_data_changed']) {
    const h = await harness([],undefined,false,reason); h.hotkey(); await turn(); await turn();
    assert.ok(h.session['operator.student.workflow'].message.length > 20);
    assert.equal(h.calls.filter(call => call.effect).length,0);
    assert.ok(!h.session['operator.student.workflow'].message.includes(reason));
  }
});
test('email link must match exact program path and a single current verification ID', async () => {
  const paths = [
    `/verify/cccccccccccccccccccccccc/?verificationId=${verificationId}`,
    `/verification/${verificationId}?verificationId=${verificationId}`,
    `/verify/${programId}/?verificationId=${verificationId}&verificationId=${verificationId}`,
    `/verify/${programId}/?verificationId=${verificationId}`
  ];
  for (let n = 0; n < paths.length; n++) {
    const h = await harness([{ commandId: 'open', method: 'openForm' },{ commandId: 'link', method: 'openEmailLink', args: { url: `https://services.sheerid.com${paths[n]}` } }]);
    h.hotkey(); for (let tick = 0; tick < 6; tick++) await turn();
    assert.equal(h.calls.filter(call => call.effect === 'create').length,n === 3 ? 2 : 1);
    const reply = h.calls.find(call => call.payload?.commandId === 'link');
    assert.equal(reply.payload.ok,n === 3);
  }
});
test('read-only status waits for a slow email receiver and delayed observer without reopening the link', async () => {
  const h = await harness([{ commandId: 'open',method: 'openForm' },{ commandId: 'link',method: 'openEmailLink',args: { url: `https://services.sheerid.com/verify/${programId}/?verificationId=${verificationId}` } },{ commandId: 'status',method: 'status' }],undefined,false,undefined,{ receiverFailures: 2,pendingStatuses: 2 });
  h.hotkey();
  for (let n = 0; n < 100 && !h.calls.some(call => call.payload?.commandId === 'status'); n++) await new Promise(resolve => setTimeout(resolve,2));
  const reply = h.calls.find(call => call.payload?.commandId === 'status');
  assert.equal(reply.payload.ok,true); assert.equal(reply.payload.result.step,'emailLoop');
  assert.equal(h.calls.filter(call => call.effect === 'status').length,5);
  assert.equal(h.calls.filter(call => call.effect === 'create').length,2);
});
test('status refuses a navigated email tab with an unrelated origin', async () => {
  const h = await harness([{ commandId: 'open',method: 'openForm' },{ commandId: 'link',method: 'openEmailLink',args: { url: `https://services.sheerid.com/verify/${programId}/?verificationId=${verificationId}` } },{ commandId: 'status',method: 'status' }],undefined,false,undefined,{ wrongEmailOrigin: true });
  h.hotkey(); for (let n = 0; n < 8; n++) await turn();
  const reply = h.calls.find(call => call.payload?.commandId === 'status');
  assert.equal(reply.payload.ok,false); assert.match(reply.payload.error,/unrelated/);
  assert.equal(h.calls.filter(call => call.effect === 'status').length,0);
});
test('post-email rejection requests a full restart and the next open closes prior automation tabs', async () => {
  const h = await harness([
    { commandId: 'open-1',method: 'openForm' },
    { commandId: 'link-1',method: 'openEmailLink',args: { url: `https://services.sheerid.com/verify/${programId}/?verificationId=${verificationId}` } },
    { commandId: 'status-1',method: 'status' },
    { commandId: 'open-2',method: 'openForm' }
  ],undefined,false,undefined,{ send: message => message.operation === 'status'
    ? { ok: true,result: { step: 'error',errorIds: ['unclassified_ui_error'],verified: false,offerGranted: false,restartEligible: true } }
    : { ok: true,result: message.operation === 'probe' ? { ready: true,verificationId,programId } : { completed: true } } });
  h.hotkey();
  const rejected = await commandReply(h,'status-1');
  assert.equal(rejected.ok,true); assert.equal(rejected.result.restartRequired,true);
  const reopened = await commandReply(h,'open-2'); assert.equal(reopened.ok,true);
  assert.ok(h.calls.some(call => call.effect === 'remove' && call.tabId === 11));
});
test('a rejection before opening an email link remains terminal and does not request restart', async () => {
  const h = await harness([{ commandId: 'open',method: 'openForm' },{ commandId: 'status',method: 'status' }],undefined,false,undefined,{ send: message => message.operation === 'status'
    ? { ok: true,result: { step: 'error',errorIds: ['unclassified_ui_error'],verified: false,offerGranted: false } }
    : { ok: true,result: { ready: true,verificationId,programId } } });
  h.hotkey(); const reply = await commandReply(h,'status');
  assert.equal(reply.ok,true); assert.equal(reply.result.restartRequired,undefined);
});
test('a backend error after opening email remains terminal unless the exact rejection heading is visible', async () => {
  const h = await harness([
    { commandId: 'open',method: 'openForm' },
    { commandId: 'link',method: 'openEmailLink',args: { url: `https://services.sheerid.com/verify/${programId}/?verificationId=${verificationId}` } },
    { commandId: 'status',method: 'status' }
  ],undefined,false,undefined,{ send: message => message.operation === 'status'
    ? { ok: true,result: { step: 'error',errorIds: ['fraudRulesReject'],verified: false,offerGranted: false } }
    : { ok: true,result: message.operation === 'probe' ? { ready: true,verificationId,programId } : { completed: true } } });
  h.hotkey(); const reply = await commandReply(h,'status');
  assert.equal(reply.ok,true); assert.equal(reply.result.restartRequired,undefined);
  assert.deepEqual(reply.result.errorIds,['fraudRulesReject']);
});
test('student popup exposes the exact seven-line record and a copy-all action', async () => {
  const [html,script] = await Promise.all([readFile(file('student_popup.html'),'utf8'),readFile(file('student_popup.js'),'utf8')]);
  assert.match(html,/id="record-text"[^>]*readonly/); assert.match(html,/id="copy-record"/);
  assert.match(script,/navigator\.clipboard\.writeText\(field\.value\)/);
  assert.ok(script.includes("split('\\n').length === 7"));
});
test('content returns pending before an observer response and rejects a different session', async () => {
  const source = await readFile(file('student_content.js'),'utf8'); let listener: any;
  const context = {
    location: { href: `https://services.sheerid.com/verify/${programId}/?verificationId=${verificationId}`,origin: 'https://services.sheerid.com' },
    document: { querySelectorAll: () => [],querySelector: () => null },
    window: { addEventListener() {} },URL,chrome: { runtime: { id: 'helper',onMessage: { addListener: (fn: any) => { listener = fn; } } } }
  };
  runInNewContext(source,context);
  const invoke = (id: string) => new Promise<any>(resolve => listener({ namespace: 'operator.student',operation: 'status',verificationId: id,programId },{ id: 'helper' },resolve));
  assert.equal((await invoke(verificationId)).result.step,'pending');
  assert.equal((await invoke('cccccccccccccccccccccccc')).ok,false);
});

test('observed email UI recovers a missed observer event, but errors and identity still take precedence', async () => {
  const source = await readFile(file('student_content.js'),'utf8'); let listener: any, responseListener: any;
  const heading = { textContent: 'Check your email',getClientRects: () => [{}] };
  const resend = { getClientRects: () => [{}] };
  let emailVisible = true;
  runInNewContext(source,{
    location: new URL(officialFrame().url),URL,
    document: { querySelectorAll: () => emailVisible ? [heading] : [],querySelector: (selector: string) => selector === '#sid-resend-email' && emailVisible ? resend : null },
    window: { addEventListener: (_name: string,callback: any) => { responseListener = callback; } },getComputedStyle: () => ({ visibility: 'visible' }),
    chrome: { runtime: { id: 'helper',onMessage: { addListener: (callback: any) => { listener = callback; } } } }
  });
  const invoke = (id = verificationId) => new Promise<any>(resolve => listener({ namespace: 'operator.student',operation: 'status',verificationId: id,programId },{ id: 'helper' },resolve));
  assert.equal((await invoke()).result.step,'emailLoop');
  assert.equal((await invoke('cccccccccccccccccccccccc')).ok,false);
  emailVisible = false; assert.equal((await invoke()).result.step,'pending');
  emailVisible = true;
  responseListener({ detail: JSON.stringify({ verificationId,step: 'error',errorIds: ['fraudRulesReject'] }) });
  assert.equal((await invoke()).result.step,'error');
  assert.equal((await invoke()).result.errorIds[0],'fraudRulesReject');
});

test('observed Verification Limit Exceeded survives a missed response and blocks form writes or retry clicks', async () => {
  const source = await readFile(file('student_content.js'),'utf8'); let listener: any; let clicks = 0;
  const heading = { textContent: 'Verification Limit Exceeded',getClientRects: () => [{}] };
  const button = { textContent: 'Try again',getClientRects: () => [{}],click: () => { clicks++; } };
  runInNewContext(source,{
    location: new URL(officialFrame().url),URL,
    document: { querySelectorAll: (selector: string) => selector.includes('heading') ? [heading] : [button],querySelector: () => null },
    window: { addEventListener() {} },getComputedStyle: () => ({visibility:'visible'}),
    chrome: {runtime:{id:'helper',onMessage:{addListener:(callback: any)=>{listener=callback;}}}}
  });
  const invoke = (operation: string,id = verificationId) => new Promise<any>(resolve => listener({namespace:'operator.student',operation,verificationId:id,programId,allowEntryRetry:true},{id:'helper'},resolve));
  assert.equal((await invoke('status')).result.step,'rateLimit');
  assert.equal((await invoke('status','cccccccccccccccccccccccc')).ok,false);
  for (const operation of ['probe','fill','submit','documentCommit']) {
    const reply = await invoke(operation); assert.equal(reply.ok,false); assert.equal(reply.code,'student_verification_rate_limited');
  }
  assert.equal(clicks,0);
});

for (const errorId of ['fraudRulesReject','docReviewLimitExceeded']) test(`same-session ${errorId} takes precedence over the rate-limit heading`, async () => {
  const source = await readFile(file('student_content.js'),'utf8'); let listener: any, observation: any, clicks = 0;
  const heading = { textContent: 'Verification Limit Exceeded',getClientRects: () => [{}] };
  const button = { textContent: 'Try again',getClientRects: () => [{}],click() { clicks++; } };
  runInNewContext(source,{
    location: new URL(officialFrame().url),URL,
    document: { querySelectorAll: (selector: string) => selector.includes('heading') ? [heading] : [button],querySelector: () => null },
    window: { addEventListener(_name: string,callback: any) { observation = callback; } },getComputedStyle: () => ({ visibility: 'visible' }),
    chrome: { runtime: { id: 'helper',onMessage: { addListener(callback: any) { listener = callback; } } } }
  });
  const invoke = (operation: string) => new Promise<any>(resolve => listener({ namespace: 'operator.student',operation,verificationId,programId,allowEntryRetry: true,args: { record: studentRecord } },{ id: 'helper' },resolve));
  observation({ detail: JSON.stringify({ verificationId,step: 'error',errorIds: [errorId] }) });
  const terminal = await invoke('status'); assert.equal(terminal.ok,true); assert.equal(terminal.result.step,'error');
  assert.deepEqual(Array.from(terminal.result.errorIds),[errorId]);
  for (const operation of ['probe','fill']) {
    const reply = await invoke(operation); assert.equal(reply.ok,false); assert.notEqual(reply.code,'student_verification_rate_limited');
  }
  observation({ detail: JSON.stringify({ verificationId: 'cccccccccccccccccccccccc',step: 'error',errorIds: [errorId] }) });
  const unrelated = await invoke('status'); assert.equal(unrelated.ok,true); assert.equal(unrelated.result.step,'rateLimit');
  for (const operation of ['probe','fill']) {
    const reply = await invoke(operation); assert.equal(reply.ok,false); assert.equal(reply.code,'student_verification_rate_limited');
  }
  assert.equal(clicks,0);
});

test('observed HTTP 429 returns a typed rate limit from probe before form readiness', async () => {
  const source = await readFile(file('student_content.js'),'utf8'); let listener: any, observation: any;
  runInNewContext(source,{
    location: new URL(officialFrame().url),URL,
    document: { querySelectorAll: () => [],querySelector: () => null },
    window: { addEventListener(_name: string,callback: any) { observation = callback; } },getComputedStyle: () => ({ visibility: 'visible' }),
    chrome: { runtime: { id: 'helper',onMessage: { addListener(callback: any) { listener = callback; } } } }
  });
  observation({ detail: JSON.stringify({ verificationId,step: 'rateLimit',errorIds: [],httpStatus: 429 }) });
  const reply = await new Promise<any>(resolve => listener({ namespace: 'operator.student',operation: 'probe',verificationId,programId,allowEntryRetry: true },{ id: 'helper' },resolve));
  assert.equal(reply.ok,false); assert.equal(reply.code,'student_verification_rate_limited');
});

test('fill detects a rate limit appearing while waiting for a form control', async () => {
  const source = await readFile(file('student_content.js'),'utf8'); let listener: any, observation: any, waits = 0;
  runInNewContext(source,{
    location: new URL(officialFrame().url),URL,Date,HTMLInputElement: class {},
    document: { querySelectorAll: () => [],querySelector: () => null },
    window: { addEventListener(_name: string,callback: any) { observation = callback; } },getComputedStyle: () => ({ visibility: 'visible' }),
    setTimeout(callback: () => void) {
      waits++; observation({ detail: JSON.stringify({ verificationId,step: 'rateLimit',errorIds: [],httpStatus: 429 }) });
      return setTimeout(callback,0);
    },
    chrome: { runtime: { id: 'helper',onMessage: { addListener(callback: any) { listener = callback; } } } }
  });
  const reply = await new Promise<any>(resolve => listener({ namespace: 'operator.student',operation: 'fill',verificationId,programId,fillSessionId: randomUUID(),args: { record: studentRecord } },{ id: 'helper' },resolve));
  assert.equal(waits,1); assert.equal(reply.ok,false); assert.equal(reply.code,'student_verification_rate_limited');
});

for (const stage of ['status','documentChunk','documentCommit','adapter']) test(`document upload rate limit at ${stage} preserves the code and accepts the next fresh form`, async () => {
  let probes = 0, requests = 0; const freshId = 'cccccccccccccccccccccccc';
  const pdf = new TextEncoder().encode('%PDF-example');
  const h = await harness([
    { commandId: 'open-1',method: 'openForm' },{ commandId: 'fill-1',method: 'fill',args: { record: studentRecord } },
    { commandId: 'submit-1',method: 'submit' },{ commandId: 'document',method: 'uploadDocuments',args: { record: studentRecord } },
    { commandId: 'open-2',method: 'openForm' }
  ],undefined,false,undefined,{
    getFrames: () => [officialFrame(probes >= 2 ? freshId : verificationId)],
    pdfAdapter: { requestTranscript: async (_record: unknown,onRequestId: (id: string) => Promise<void>,signal: AbortSignal) => {
      requests++; assert.equal(signal.aborted,false);
      if (stage === 'adapter') throw Object.assign(new Error('HTTP 429'),{ code: 'student_verification_rate_limited' });
      const requestId = randomUUID(); await onRequestId(requestId); return { requestId,kind:'transcript',filename:'result.pdf',bytes:pdf };
    } },
    send: message => {
      if (message.operation === 'probe') return { ok: true,result: { ready: true,verificationId: ++probes === 1 ? verificationId : freshId,programId } };
      if (message.operation === 'status') return { ok: true,result: { step: stage === 'status' ? 'rateLimit' : 'docUpload',errorIds: [],verified: false,offerGranted: false } };
      if (message.operation === stage) return { ok: false,code: 'student_verification_rate_limited',error: 'HTTP 429' };
      return { ok: true,result: { completed: true } };
    }
  }); h.hotkey();
  const failed = await commandReply(h,'document'); assert.equal(failed.ok,false); assert.equal(failed.errorCode,'student_verification_rate_limited');
  assert.equal((await commandReply(h,'open-2')).ok,true); assert.equal(requests,stage === 'status' ? 0 : 1);
  assert.equal(h.calls.filter(call => call.payload?.action === 'cancel').length,0);
  assert.equal(h.calls.filter(call => call.effect === 'documentCommit').length,stage === 'documentCommit' ? 1 : 0);
  if (['documentChunk','documentCommit'].includes(stage)) assert.ok(pdf.every(byte => byte === 0),'PDF bytes cleared after failed delivery');
  const fresh = h.calls.filter(call => call.effect === 'probe').at(-1).durable;
  assert.equal(fresh.documentUploadId,undefined); assert.equal(fresh.documentRequestId,undefined); assert.equal(fresh.documentUploadCount,undefined);
});

test('claim gate outcome reports the observed opening failure without another click', async () => {
  const source = await readFile(file('student_content.js'),'utf8'); let listener: any;
  const alert = { textContent: "We couldn't open student verification right now. Please try again.",getClientRects: () => [{}] };
  runInNewContext(source,{
    location: new URL('https://chatgpt.com/students/claim'),URL,
    document: { querySelectorAll: (selector: string) => selector === '[role="alert"]' ? [alert] : [],querySelector: () => null },
    window: { addEventListener() {} },getComputedStyle: () => ({ visibility: 'visible' }),
    chrome: { runtime: { id: 'helper',onMessage: { addListener: (callback: any) => { listener = callback; } } } }
  });
  const result = await new Promise<any>(resolve => listener({ namespace: 'operator.student',operation: 'entryGateStatus' },{ id: 'helper' },resolve));
  assert.equal(result.ok,false); assert.equal(result.code,'student_entry_service_unavailable');
});

test('only the exact trusted popup document can start from an extension tab', async () => {
  const h = await harness();
  for(const sender of [{ id: 'other',url: 'chrome-extension://helper/student_popup.html' },{ id: 'helper',url: 'https://chatgpt.com/' },{ id: 'helper',url: 'chrome-extension://helper/student_popup.html',tab: { url: 'https://chatgpt.com/' } }]) {
    assert.equal(h.popup({ namespace: 'operator.student.popup',action: 'start' },sender,()=>{ throw Error('Untrusted sender received a response'); }),undefined);
  }
  await new Promise(resolve => h.popup({ namespace: 'operator.student.popup',action: 'start' },{ id: 'helper',url: 'chrome-extension://helper/student_popup.html',tab: { url: 'chrome-extension://helper/student_popup.html' } },resolve));
  assert.equal(h.calls.filter(call => call.payload?.action === 'start').length,1);
});

test('a hotkey after an unknown result preserves identity and requests read-only recovery of the exact old job', async () => {
  const stored = { state: 'unknown',jobId: 'old_job_123456',parentTabId: 11,verificationId,programId,submittedId: verificationId,recordText: studentRecordText };
  const h = await harness([{ commandId: 'resume_123456',method: 'resumeSession',args: { verificationId,programId } }],stored);
  h.hotkey(); const reply = await commandReply(h,'resume_123456');
  assert.equal(reply.ok,true); assert.equal(h.calls.find(call => call.payload?.action === 'start').payload.resumeJobId,stored.jobId);
  assert.equal(h.session['operator.student.workflow'].recordText,studentRecordText);
  assert.equal(h.calls.filter(call => ['fill','submit','create','remove'].includes(call.effect)).length,0);
});
test('read-only status rebind waits through a temporarily missing iframe', async () => {
  const h = await harness([{ commandId: 'open',method: 'openForm' },{ commandId: 'status',method: 'status' }],undefined,false,undefined,{ missingStatusFrames: 2 });
  h.hotkey();
  for (let n = 0; n < 100 && !h.calls.some(call => call.payload?.commandId === 'status'); n++) await new Promise(resolve => setTimeout(resolve,2));
  const reply = h.calls.find(call => call.payload?.commandId === 'status');
  assert.equal(reply.payload.ok,true); assert.equal(reply.payload.result.step,'emailLoop');
  assert.equal(h.calls.filter(call => call.effect === 'create').length,1);
});

test('observed Claim free offer repeated anchors click once only after exact official target equivalence', async () => {
  const source = await readFile(file('student_content.js'),'utf8');
  const target = '/students/claim?campaign=students_2026&students_entry_id=12345678-1234-1234-1234-123456789abc';
  const run = async (specs: Array<{ href?: string; target?: string; hidden?: boolean; disabled?: boolean; label?: string; tag?: string }>) => {
    let listener: any,clicks = 0;
    const anchors = specs.map(spec => ({
      tagName: spec.tag || 'A',textContent: spec.label || 'Claim free offer',disabled: !!spec.disabled,
      getClientRects: () => spec.hidden ? [] : [{}],getAttribute: (key: string) => key === 'href' ? spec.href ?? target : key === 'target' ? spec.target ?? '' : key === 'aria-disabled' ? spec.disabled ? 'true' : null : null,
      hasAttribute: (key: string) => key === 'disabled' && !!spec.disabled,click: () => { clicks++; }
    }));
    runInNewContext(source,{
      location: { href: 'https://chatgpt.com/students/2026/',origin: 'https://chatgpt.com',pathname: '/students/2026/' },URL,
      document: { querySelectorAll: () => anchors,querySelector: () => null },window: { addEventListener() {} },getComputedStyle: () => ({ visibility: 'visible' }),
      chrome: { runtime: { id: 'helper',onMessage: { addListener: (fn: any) => { listener = fn; } } } }
    });
    const invoke = () => new Promise<any>(resolve => listener({ namespace: 'operator.student',operation: 'entry' },{ id: 'helper' },resolve));
    return { invoke,clicks: () => clicks };
  };
  const equivalent = await run([{}, { href: `https://chatgpt.com${target}` },{}]);
  assert.equal((await equivalent.invoke()).result.clicked,true); assert.equal(equivalent.clicks(),1);
  assert.equal((await equivalent.invoke()).result.clicked,true); assert.equal(equivalent.clicks(),1);
  for (const specs of [
    [{},{ href: target.replace('123456789abc','123456789def') }],
    [{ href: `${target}&campaign=students_2026` }],
    [{ href: `${target}&students_entry_id=12345678-1234-1234-1234-123456789abc` }],
    [{ target: '_blank' }], [{ disabled: true }],
    [{ href: `https://evil.test${target}` }], [{ href: `${target}#different` }], [{ tag: 'BUTTON' }]
  ]) {
    const invalid = await run(specs); assert.equal((await invalid.invoke()).ok,false); assert.equal(invalid.clicks(),0);
  }
  const hidden = await run([{ hidden: true,href: 'https://evil.test/' },{}]);
  assert.equal((await hidden.invoke()).result.clicked,true); assert.equal(hidden.clicks(),1);
  const waiting = await run([{ hidden: true }]);
  assert.equal((await waiting.invoke()).result.waiting,true); assert.equal(waiting.clicks(),0);
  const legacy = await run([{ tag: 'BUTTON',label: 'Claim offer' }]);
  assert.equal((await legacy.invoke()).result.clicked,true); assert.equal(legacy.clicks(),1);
});

test('hotkey with an empty TXT reports the needed data without requiring an old job lookup', async () => {
  const h = await harness([],undefined,false,'student_selection_required'); h.hotkey(); await turn(); await turn();
  assert.equal(h.calls.filter(call => call.payload?.action === 'start').length,1);
  assert.equal(h.calls.filter(call => call.effect).length,0);
  assert.ok(h.calls.some(call => call.indicator === 'badge' && call.value.text === '!'));
  assert.equal(h.session['operator.student.workflow'].message,'TXT đang trống. Thêm hồ sơ vào Student_info.txt rồi nhấn Ctrl+Shift+3.');
});

test('hotkey distinguishes records currently running from an empty TXT', async () => {
  const h = await harness([],undefined,false,'student_records_busy'); h.hotkey(); await turn(); await turn();
  assert.equal(h.calls.filter(call => call.effect).length,0);
  assert.equal(h.session['operator.student.workflow'].message,'Các hồ sơ trong TXT đang được profile khác xử lý. Chờ hoàn tất rồi nhấn Ctrl+Shift+3.');
});

test('hotkey after a stopped fill starts a fresh request without replaying the old command', async () => {
  const commands = [{ commandId: 'open-1',method: 'openForm' },{ commandId: 'fill-1',method: 'fill',args: { record: studentRecord } }];
  const h = await harness(commands,undefined,false,undefined,{ executeFailure: true });
  h.hotkey(); for (let n = 0; n < 8; n++) await turn();
  assert.equal(h.session['operator.student.workflow'].state,'error');
  commands.push({ commandId: 'open-2',method: 'openForm' },{ commandId: 'fill-2',method: 'fill',args: { record: studentRecord } });
  h.hotkey(); for (let n = 0; n < 8; n++) await turn();
  const starts = h.calls.filter(call => call.payload?.action === 'start');
  assert.equal(starts.length,2);
  assert.equal(starts[0].payload.clientId,starts[1].payload.clientId);
  assert.notEqual(starts[0].payload.requestId,starts[1].payload.requestId);
  assert.equal(h.calls.filter(call => call.effect === 'openForm').length,0);
  assert.equal(h.calls.filter(call => call.effect === 'create').length,2);
  assert.deepEqual(h.calls.filter(call => call.effect === 'fill').map(call => call.durable.command.commandId),['fill-1','fill-2']);
});
test('native and execute failures expose finite toolbar states and safe popup text', async () => {
  const native = await harness([],undefined,false,undefined,{ nativeFailure: true }); native.hotkey(); await turn(); await turn();
  assert.equal(native.session['operator.student.workflow'].state,'error');
  assert.ok(native.calls.some(call => call.indicator === 'badge' && call.value.text === '!'));
  const execution = await harness([{ commandId: 'open',method: 'openForm' },{ commandId: 'fill',method: 'fill',args: { record: studentRecord } }],undefined,false,undefined,{ executeFailure: true });
  execution.hotkey(); for (let n = 0; n < 8; n++) await turn();
  assert.equal(execution.session['operator.student.workflow'].state,'error');
  assert.ok(execution.calls.some(call => call.indicator === 'badge' && call.value.text === '!'));
  for (const h of [native,execution]) {
    assert.doesNotMatch(JSON.stringify(h.calls.filter(call => call.indicator === 'title')),/secret|capability|@|https:/);
    assert.doesNotMatch(h.session['operator.student.workflow'].message,/secret|capability|@|https:/);
  }
});
test('startup distinguishes finite native failures without retrying or exposing raw errors', async () => {
  const cases = [
    { options: { nativeFailureReason: 'native_auth_expired_or_invalid' }, text: /đã hết hạn/ },
    { options: { nativeFailureReason: 'native_auth_unavailable' }, text: /Chưa có thông tin kết nối/ },
    { options: { nativeFailureReason: 'native_bridge_unreachable' }, text: /Không kết nối được Operator/ },
    { options: { nativeFailureReason: 'student_workflow_unavailable' }, text: /chưa sẵn sàng/ },
    { options: { nativeFailureReason: 'student_workflow_request_rejected' }, text: /không nhận yêu cầu/ },
    { options: { nativeRuntimeFailure: true }, text: /không liên lạc được native host/ },
    { options: { incompleteNativeStart: true }, text: /chưa đầy đủ/ },
    { options: { nativeFailureReason: 'secret-token@example.com' }, text: /Không khởi động được tác vụ/ },
    { options: { nativeFailureReason: 'constructor' }, text: /Không khởi động được tác vụ/ }
  ];
  for (const scenario of cases) {
    const h = await harness([],undefined,false,undefined,scenario.options);
    h.hotkey(); await turn(); await turn();
    assert.equal(h.session['operator.student.workflow'].state,'error');
    assert.match(h.session['operator.student.workflow'].message,scenario.text);
    assert.doesNotMatch(JSON.stringify(h.writes),/secret|token@|constructor/);
    assert.equal(h.calls.filter(call => call.payload?.action === 'start').length,1);
    assert.equal(h.calls.filter(call => call.effect).length,0);
  }
});

test('rejected badge APIs cannot break command receipts, and restart restores the stored indicator', async () => {
  const h = await harness([{ commandId: 'open',method: 'openForm' }],undefined,false,undefined,{ badgeFailure: true });
  h.hotkey(); for (let n = 0; n < 8; n++) await turn();
  assert.ok(h.calls.some(call => call.payload?.commandId === 'open' && call.payload.ok));
  assert.equal(h.session['operator.student.workflow'].state,'verified');
  const restored = await harness([],{ state: 'failed',message: 'safe' });
  assert.ok(restored.calls.some(call => call.indicator === 'badge' && call.value.text === '!'));
  const unknown = await harness([],{ state: 'running',transportId: 'transport',capability: 'secret-capability',command: { commandId: 'submit',method: 'submit',phase: 'intent' } });
  assert.ok(unknown.calls.some(call => call.indicator === 'badge' && call.value.text === '?'));
  assert.equal(unknown.calls.filter(call => call.effect).length,0);
});

test('claim retry is scoped to the observed heading and unique enabled real button, with at most one click', async () => {
  const source = await readFile(file('student_content.js'),'utf8');
  const setup = (options: { url?: string; heading?: string; headingHidden?: boolean; buttons?: any[] } = {}) => {
    let listener: any; let clicks = 0;
    class Button {
      tagName = 'BUTTON'; textContent: string; disabled: boolean;
      constructor(public spec: any) { this.textContent = spec.text ?? 'Try again'; this.disabled = !!spec.disabled; }
      getClientRects() { return this.spec.hidden ? [] : [{}]; }
      getAttribute(key: string) { return key === 'type' ? this.spec.type ?? 'button' : key === 'aria-disabled' ? this.spec.ariaDisabled ?? null : null; }
      hasAttribute(key: string) { return key === 'disabled' && !!this.spec.disabledAttribute; }
      click() { clicks++; }
    }
    const buttons = (options.buttons || [{}]).map(spec => spec.fake ? { ...new Button(spec), getClientRects: () => [{}], getAttribute: () => 'button', hasAttribute: () => false, click: () => { clicks++; } } : new Button(spec));
    const heading = { textContent: options.heading ?? ' We couldn’t  verify your eligibility ', getClientRects: () => options.headingHidden ? [] : [{}] };
    const location = new URL(options.url || 'https://chatgpt.com/students/claim?campaign=students_2026');
    const support = { textContent: 'Contact support', click: () => { throw new Error('Support must not be clicked'); } };
    runInNewContext(source,{
      location,URL,HTMLButtonElement: Button,
      document: { querySelectorAll: (selector: string) => selector === 'button' ? buttons : selector === 'h1,h2,h3,[role="heading"]' ? [heading] : [support], querySelector: () => null },
      window: { addEventListener() {} },getComputedStyle: () => ({ visibility: 'visible' }),
      chrome: { runtime: { id: 'helper', onMessage: { addListener: (fn: any) => { listener = fn; } } } }
    });
    const invoke = (allowEntryRetry = true) => new Promise<any>(resolve => listener({ namespace: 'operator.student',operation: 'entryRetry',allowEntryRetry },{ id: 'helper' },resolve));
    return { invoke,clicks: () => clicks };
  };
  const valid = setup();
  assert.equal((await valid.invoke(false)).result.waiting,true); assert.equal(valid.clicks(),0);
  assert.equal((await valid.invoke()).result.gateClicked,true); assert.equal(valid.clicks(),1);
  assert.equal((await valid.invoke()).result.gateClicked,true); assert.equal(valid.clicks(),1);
  assert.equal((await valid.invoke(false)).result.gateClicked,true); assert.equal(valid.clicks(),1);
  for (const options of [
    { url: 'https://evil.test/students/claim' },
    { buttons: [{},{}] }, { buttons: [{ disabled: true }] }, { buttons: [{ disabledAttribute: true }] }, { buttons: [{ ariaDisabled: 'true' }] },
    { buttons: [{ type: 'submit' }] }, { buttons: [{ fake: true }] }
  ]) {
    const invalid = setup(options); assert.equal((await invalid.invoke()).ok,false); assert.equal(invalid.clicks(),0);
  }
  for (const url of ['https://chatgpt.com/students/2026/','https://chatgpt.com/students/claim/','https://chatgpt.com/students/verify']) {
    const moved = setup({ url }); assert.equal((await moved.invoke()).result.waiting,true); assert.equal(moved.clicks(),0);
  }
  for (const options of [{ heading: 'A different error' }, { headingHidden: true }, { buttons: [] }, { buttons: [{ hidden: true }] }, { buttons: [{ text: 'Try again now' }] }]) {
    const absent = setup(options); assert.equal((await absent.invoke()).result.waiting,true); assert.equal(absent.clicks(),0);
  }
  const hiddenDuplicate = setup({ buttons: [{},{ hidden: true }] });
  assert.equal((await hiddenDuplicate.invoke()).result.gateClicked,true); assert.equal(hiddenDuplicate.clicks(),1);
});

test('content cannot retry after submission and preserves terminal SheerID rejection', async () => {
  const source = await readFile(file('student_content.js'),'utf8');
  let listener: any; let rejected = false; let clicks = 0;
  const location: any = new URL(officialFrame().url);
  const attributes = new Map<string,string>();
  const button: any = { id: 'sid-submit-wrapper__collect-info',isConnected: true,form: null,type: 'button',disabled: false,textContent: 'Try again',getClientRects: () => [{}],
    getAttribute: (name: string) => attributes.get(name) ?? null,setAttribute: (name: string,value: string) => { attributes.set(name,value); },removeAttribute: (name: string) => { attributes.delete(name); },
    hasAttribute: (name: string) => attributes.has(name),closest: () => null,contains: (el: unknown) => el === button,scrollIntoView() {},getBoundingClientRect: () => ({ left: 0,top: 0,width: 100,height: 20 }),click: () => { clicks++; } };
  const heading = { textContent: "We couldn't continue your verification",getClientRects: () => [{}] };
  runInNewContext(source,{
    location,URL,crypto: { randomUUID },document: { elementFromPoint: () => button,querySelectorAll: (selector: string) => selector === 'h1,[role="heading"]' ? rejected ? [heading] : [] : [button],querySelector: () => button },
    window: { addEventListener() {} },getComputedStyle: () => ({ visibility: 'visible' }),
    chrome: { runtime: { id: 'helper',onMessage: { addListener: (fn: any) => { listener = fn; } },sendMessage: async (message: any) => {
      if (message.namespace === 'operator.student.trustedFill') { assert.equal(message.payload.action,'click'); assert.equal(button.getAttribute('data-gla-trusted-target'),message.payload.token); clicks++; }
      return { ok: true };
    } } }
  });
  const invoke = (operation: string) => new Promise<any>(resolve => listener({ namespace: 'operator.student',operation,verificationId,fillSessionId: randomUUID(),allowEntryRetry: true },{ id: 'helper' },resolve));
  assert.equal((await invoke('submit')).ok,true); assert.equal(clicks,1);
  Object.assign(location,{ href: 'https://chatgpt.com/students/claim' });
  assert.equal((await invoke('entryRetry')).result.waiting,true); assert.equal(clicks,1);
  location.href = officialFrame().url; rejected = true;
  const result = await invoke('probe'); assert.equal(result.ok,false); assert.match(result.error,/automatic restart is disabled/); assert.equal(clicks,1);
});

test('new student tab waits through missing loading URLs before claiming once', async () => {
  let entered = false; let reads = 0; let entryCalls = 0;
  const h = await harness([{ commandId: 'open',method: 'openForm' }],undefined,false,undefined,{
    getFrames: () => entered ? [officialFrame()] : [],
    getTab: () => ++reads === 1 ? { status: 'loading' } : reads === 2 ? { status: 'loading',url: '' } : { status: 'complete',url: 'https://chatgpt.com/students/2026/' },
    send: message => {
      if (message.operation === 'entry') { entered = true; entryCalls++; return { ok: true,result: { clicked: true } }; }
      return { ok: true,result: { ready: true,verificationId,programId } };
    }
  });
  h.hotkey();
  const reply = await commandReply(h);
  assert.equal(reply.ok,true,`opening failed: ${reply.error}`);
  assert.equal(entryCalls,1);
  assert.ok(reads >= 3);
});

test('direct form binds without any entry or retry action', async () => {
  const h = await harness([{ commandId: 'open',method: 'openForm' }]); h.hotkey();
  assert.equal((await commandReply(h)).ok,true);
  assert.equal(h.calls.filter(call => ['entry','entryRetry'].includes(call.effect)).length,0);
});

test('claim gate after normal entry waits for delayed frame and binds its new identity', async () => {
  let entry = false; let retried = false; let afterRetry = 0;
  const newId = 'cccccccccccccccccccccccc'; const newProgram = 'dddddddddddddddddddddddd';
  const h = await harness([{ commandId: 'open',method: 'openForm' }],undefined,false,undefined,{
    getFrames: () => retried && ++afterRetry > 2 ? [officialFrame(newId,newProgram)] : [],
    getTab: () => ({ status: 'complete',url: `https://chatgpt.com/students/${entry ? 'claim' : '2026/'}` }),
    send: message => {
      if (message.operation === 'entry') { entry = true; return { ok: true,result: { clicked: true } }; }
      if (message.operation === 'entryRetry') { retried = true; assert.equal(message.allowEntryRetry,true); return { ok: true,result: { gateClicked: true } }; }
      if (message.operation === 'entryGateStatus') return { ok: true,result: { waiting: true } };
      assert.equal(message.operation,'probe'); return { ok: true,result: { ready: true,verificationId: newId,programId: newProgram } };
    }
  }); h.hotkey();
  const reply = await commandReply(h); assert.equal(reply.ok,true); assert.equal(reply.result.verificationId,newId); assert.equal(reply.result.programId,newProgram);
  assert.deepEqual(h.calls.filter(call => call.effect && !['create','entryGateStatus'].includes(call.effect)).map(call => call.effect),['entry','entryRetry','probe']);
  assert.ok(h.calls.some(call => call.effect === 'entryGateStatus'));
  assert.equal(h.session['operator.student.workflow'].verificationId,newId); assert.equal(h.session['operator.student.workflow'].programId,newProgram);
});

test('a claim retry consumes the same one-click budget as a later SheerID gate', async () => {
  let retried = false; let probeCount = 0;
  const h = await harness([{ commandId: 'open',method: 'openForm' }],undefined,false,undefined,{
    getFrames: () => retried ? [officialFrame()] : [],getTab: () => ({ status: 'complete',url: 'https://chatgpt.com/students/claim' }),
    send: message => {
      if (message.operation === 'entryRetry') { retried = true; return { ok: true,result: { gateClicked: true } }; }
      assert.equal(message.operation,'probe'); assert.equal(message.allowEntryRetry,false);
      return { ok: true,result: ++probeCount === 1 ? { waiting: true } : { ready: true,verificationId,programId } };
    }
  }); h.hotkey(); assert.equal((await commandReply(h)).ok,true);
  assert.equal(h.calls.filter(call => call.effect === 'entryRetry').length,1); assert.equal(probeCount,2);
});

test('stuck claim gate is read without replaying its initial retry click', async () => {
  let reads=0;
  const h = await harness([{ commandId: 'open',method: 'openForm' }],undefined,false,undefined,{
    fastClock: true,getFrames: () => [],getTab: () => ({ status: 'complete',url: 'https://chatgpt.com/students/claim' }),
    send: message => { reads++; assert.ok(['entryRetry','entryGateStatus'].includes(message.operation)); return { ok: true,result: message.operation === 'entryRetry' ? { gateClicked: true } : { waiting: true } }; }
  }); h.hotkey(); await waitUntil(()=>reads>=25);assert.equal(h.calls.some(c=>c.payload?.action==='reply'),false);await cancelOpening(h);
  assert.equal(h.calls.filter(call => call.effect === 'entryRetry').length,1);
});

test('lost claim retry response fails the command with no repeated transport or later fill', async () => {
  for (const response of ['throw','missing']) {
    const h = await harness([{ commandId: 'open',method: 'openForm' },{ commandId: 'fill',method: 'fill' }],undefined,false,undefined,{
      getFrames: () => [],getTab: () => ({ status: 'complete',url: 'https://chatgpt.com/students/claim' }),
      send: message => { assert.equal(message.operation,'entryRetry'); if (response === 'throw') throw new Error('Receiving end does not exist.'); return undefined; }
    }); h.hotkey(); assert.equal((await commandReply(h)).ok,false);
    assert.equal(h.calls.filter(call => call.effect === 'entryRetry').length,1); assert.equal(h.calls.filter(call => call.effect === 'fill').length,0);
  }
});

test('opening form rejects a changed verification ID or program before binding', async () => {
  for (const changed of [officialFrame('cccccccccccccccccccccccc'),officialFrame(verificationId,'dddddddddddddddddddddddd')]) {
    let count = 0;
    const h = await harness([{ commandId: 'open',method: 'openForm' }],undefined,false,undefined,{ getFrames: () => [++count === 1 ? officialFrame() : changed] });
    h.hotkey(); const reply = await commandReply(h); assert.equal(reply.ok,false); assert.match(reply.error,/identity changed/);
    assert.equal(h.session['operator.student.workflow'].verificationId,undefined);
  }
});

test('SheerID retry content also remembers the click and refuses a second attempt', async () => {
  const source = await readFile(file('student_content.js'),'utf8'); let listener: any; let clicks = 0;
  const button = { textContent: 'Try again',disabled: false,getClientRects: () => [{}],hasAttribute: () => false,getAttribute: () => null,click: () => { clicks++; } };
  runInNewContext(source,{
    location: new URL(officialFrame().url),URL,
    document: { querySelectorAll: (selector: string) => selector === 'button' ? [button] : [],querySelector: () => null },window: { addEventListener() {} },getComputedStyle: () => ({ visibility: 'visible' }),
    chrome: { runtime: { id: 'helper',onMessage: { addListener: (fn: any) => { listener = fn; } } } }
  });
  const invoke = () => new Promise<any>(resolve => listener({ namespace: 'operator.student',operation: 'probe',allowEntryRetry: true,verificationId },{ id: 'helper' },resolve));
  assert.equal((await invoke()).result.gateClicked,true); assert.equal((await invoke()).result.gateClicked,true); assert.equal(clicks,1);
});

test('an earlier SheerID retry prevents a later top-page claim retry', async () => {
  let enumerated = false;let reads=0;
  const h = await harness([{ commandId: 'open',method: 'openForm' }],undefined,false,undefined,{
    fastClock: true,getFrames: () => { if (!enumerated) { enumerated = true; return [officialFrame()]; } return []; },
    getTab: () => ({ status: 'complete',url: 'https://chatgpt.com/students/claim' }),
    send: message => { reads++; if(message.operation==='probe'){assert.equal(message.allowEntryRetry,true);return {ok:true,result:{gateClicked:true}};}assert.equal(message.operation,'entryGateStatus');return {ok:true,result:{waiting:true}}; }
  }); h.hotkey(); await waitUntil(()=>reads>=25);assert.equal(h.calls.some(c=>c.payload?.action==='reply'),false);await cancelOpening(h);
  assert.equal(h.calls.filter(call => call.effect === 'probe').length,1); assert.equal(h.calls.filter(call => call.effect === 'entryRetry').length,0);
});

test('complete student tab with missing or invalid URL fails with a finite diagnostic', async () => {
  for (const url of [undefined,'','not a URL secret@example.com']) {
    const h = await harness([{ commandId: 'open',method: 'openForm' }],undefined,false,undefined,{
      getFrames: () => [],getTab: () => ({ status: 'complete',url })
    }); h.hotkey(); const reply = await commandReply(h);
    assert.equal(reply.ok,false); assert.equal(h.calls.filter(call => ['entry','entryRetry'].includes(call.effect)).length,0);
    const state = h.session['operator.student.workflow']; assert.equal(state.errorCode,'student_tab_url_invalid');
    assert.ok(h.writes.some(write => write['operator.student.workflow']?.command?.phase === 'failed' && write['operator.student.workflow'].errorCode === 'student_tab_url_invalid'));
    assert.doesNotMatch(JSON.stringify(h.writes),/secret@example|evil\.test|token=private|not a URL/);
    const popup = await new Promise<any>(resolve => h.popup({ namespace: 'operator.student.popup',action: 'status' },{ id: 'helper',url: 'chrome-extension://helper/student_popup.html' },resolve));
    assert.equal(popup.errorCode,'student_tab_url_invalid'); assert.match(popup.message,/địa chỉ không hợp lệ/);
    assert.ok(popup.message.includes(`(${popup.errorCode})`));
  }
});

test('perpetually loading student tab stays active beyond a day until cancelled without attempting a claim', async () => {
  let reads = 0;let now=0;
  const h = await harness([{ commandId: 'open',method: 'openForm' }],undefined,false,undefined,{
    now:()=>now,getFrames: () => [],getTab: () => { reads++;now+=3600000; return { status: 'loading' }; }
  }); h.hotkey(); await waitUntil(()=>reads>=25);assert.ok(now>=86400000);
  assert.equal(h.calls.some(c=>c.payload?.action==='reply'),false);h.hotkey();assert.equal(h.calls.filter(c=>c.payload?.action==='start').length,1);
  await cancelOpening(h);
  assert.equal(h.calls.filter(call => ['entry','entryRetry'].includes(call.effect)).length,0);
  assert.ok(h.local['operator.student.diagnostics'].some((d: any) => d.event === 'command_cancelled'));
});

test('slow navigation beyond 60 seconds then delayed iframe and rendering completes without duplicate claim', async () => {
  let now = 0; let enteredAt = -1; let frameAt = -1;
  const h = await harness([{ commandId: 'open',method: 'openForm' }],undefined,false,undefined,{
    now: () => now,
    getTab: () => { now += 5000; return { status: now < 110000 ? 'loading' : 'complete',url: 'https://chatgpt.com/students/2026/' }; },
    getFrames: () => enteredAt >= 0 && now - enteredAt >= 55000 ? [officialFrame()] : [],
    send: message => {
      if (message.operation === 'entry') { enteredAt = now; return { ok: true,result: { clicked: true } }; }
      assert.equal(message.operation,'probe'); if (frameAt < 0) frameAt = now;
      return { ok: true,result: now - frameAt >= 55000 ? { ready: true,verificationId,programId } : { waiting: true } };
    }
  }); h.hotkey(); assert.equal((await commandReply(h)).ok,true);
  assert.ok(now >= 220000 && now < 300000); assert.equal(h.calls.filter(c=>c.effect==='entry').length,1);
  assert.equal(h.calls.filter(c=>['submit','entryRetry'].includes(c.effect)).length,0);
  assert.ok(h.writes.some(w=>w['operator.student.workflow']?.message?.includes('tải xong')));
});

test('loading and URL flapping continues waiting for the form until explicit cancellation', async () => {
  let now = 0; let reads = 0;
  const h = await harness([{ commandId: 'open',method: 'openForm' }],undefined,false,undefined,{
    now: () => now,getFrames: () => [],
    getTab: () => { now += 3600000; reads++; return { status: reads % 2 ? 'complete' : 'loading',url: `https://chatgpt.com/students/${reads % 3 ? '2026/' : 'claim'}` }; },
    send: () => ({ ok: true,result: { waiting: true } })
  }); h.hotkey(); await waitUntil(()=>reads>=25);assert.equal(h.calls.some(c=>c.payload?.action==='reply'),false);await cancelOpening(h);
  assert.equal(h.calls.filter(c=>c.effect==='submit').length,0);
});

test('a newly navigated frame may register its receiver after the old 12-second budget without replaying a delivered action', async () => {
  let now = 0; let attempts = 0;
  const h = await harness([{ commandId: 'open',method: 'openForm' }],undefined,false,undefined,{
    now: () => now,
    send: message => {
      assert.equal(message.operation,'probe'); now += 2000;
      if (++attempts <= 8) throw new Error('Could not establish connection. Receiving end does not exist.');
      return { ok:true,result:{ready:true,verificationId,programId} };
    }
  }); h.hotkey(); assert.equal((await commandReply(h)).ok,true);
  assert.equal(attempts,9); assert.equal(h.calls.filter(c=>['entry','entryRetry','submit'].includes(c.effect)).length,0);
});

test('entry and gate advance once and a form arriving beyond an hour still binds', async () => {
  let now = 0; let entry = false; let gate = false;
  const h = await harness([{ commandId: 'open',method: 'openForm' }],undefined,false,undefined,{
    now: () => now,
    getTab: () => { now += 120000; return { status: now >= 600000 && now < 4200000 ? 'loading' : 'complete',url: `https://chatgpt.com/students/${entry ? 'claim' : '2026/'}` }; },
    getFrames: () => gate && now >= 160000 ? [officialFrame()] : [],
    send: message => {
      if (message.operation==='entry' && now >= 55000) { entry = true; return { ok:true,result:{clicked:true} }; }
      if (message.operation==='entryRetry' && now >= 110000) { gate = true; return { ok:true,result:{gateClicked:true} }; }
      return { ok:true,result:now>=4200000?{ready:true,verificationId,programId}:{waiting:true} };
    }
  }); h.hotkey(); assert.equal((await commandReply(h)).ok,true);
  assert.ok(now >= 4200000); assert.equal(h.calls.filter(c=>c.effect==='submit').length,0);
  assert.equal(h.calls.filter(c=>c.effect==='entry').length,1);assert.equal(h.calls.filter(c=>c.effect==='entryRetry').length,1);
});

test('an opening receiver that has not registered keeps waiting beyond an hour and stops on cancel', async () => {
  let now=0,attempts=0;
  const h=await harness([{commandId:'open',method:'openForm'}],undefined,false,undefined,{now:()=>now,send:()=>{now+=3600000;attempts++;throw Error('Could not establish connection. Receiving end does not exist.');}});
  h.hotkey();await waitUntil(()=>attempts>=25);assert.equal(h.calls.some(c=>c.payload?.action==='reply'),false);await cancelOpening(h);
});

test('cancellation releases an outstanding open-form read without waiting for the page response', async () => {
  let requested=false;
  const h=await harness([{commandId:'open',method:'openForm'}],undefined,false,undefined,{send:()=>{requested=true;return new Promise(()=>{});}});
  h.hotkey();await waitUntil(()=>requested);await cancelOpening(h);assert.equal(h.calls.filter(c=>c.effect==='probe').length,1);
  assert.equal(h.calls.some(c=>c.payload?.action==='reply'),false);
});

test('command diagnostics allowlist entry denial, lost message delivery and unknown failure without storing raw errors', async () => {
  for (const scenario of [
    { code: 'student_entry_denied',send: () => ({ ok: false,error: 'secret-token@example.com https://private.test/path' }),message: /Không bấm được nút/ },
    { code: 'student_message_delivery_failed',send: () => { throw new Error('secret-token@example.com https://private.test/path'); },message: /Mất phản hồi/ },
    { code: 'student_message_delivery_failed',send: () => undefined,message: /Mất phản hồi/ }
  ]) {
    const h = await harness([{ commandId: 'open',method: 'openForm' }],undefined,false,undefined,{
      getFrames: () => [],getTab: () => ({ status: 'complete',url: 'https://chatgpt.com/students/2026/' }),send: scenario.send
    }); h.hotkey(); assert.equal((await commandReply(h)).ok,false);
    const state = h.session['operator.student.workflow']; assert.equal(state.errorCode,scenario.code); assert.match(state.message,scenario.message);
    assert.ok(state.message.includes(`(${scenario.code})`));
    assert.doesNotMatch(JSON.stringify(h.writes),/secret-token|private\.test/);
    assert.equal(h.calls.filter(call => call.effect === 'entry').length,1);
  }
  const h = await harness([{ commandId: 'open',method: 'openForm' }],undefined,false,undefined,{
    getFrames: () => { throw Object.assign(new Error('secret-token@example.com'),{ code: 'secret-code@example.com' }); }
  }); h.hotkey(); assert.equal((await commandReply(h)).ok,false);
  assert.equal(h.session['operator.student.workflow'].errorCode,'student_command_failed'); assert.doesNotMatch(JSON.stringify(h.writes),/secret-code|secret-token/);
});

test('safe command error code survives a lost native failure receipt', async () => {
  const h = await harness([{ commandId: 'submit',method: 'openForm' }],undefined,true,undefined,{
    getFrames: () => [],getTab: () => ({ status: 'complete',url: 'invalid secret-token@example.com' })
  }); h.hotkey(); assert.equal((await commandReply(h,'submit')).ok,false); await turn();
  const state = h.session['operator.student.workflow']; assert.equal(state.state,'unknown'); assert.equal(state.errorCode,'student_tab_url_invalid');
  assert.match(state.message,/Mất kết nối tác vụ/); assert.match(state.message,/địa chỉ không hợp lệ/); assert.doesNotMatch(JSON.stringify(h.writes),/secret-token/);
  assert.ok(state.message.includes('(student_tab_url_invalid)'));
});

test('complete about:blank or other origin waits without action until official landing then claims once', async () => {
  for (const initialUrl of ['about:blank','https://evil.test/secret?token=private']) {
    let reads = 0; let entered = false;
    const h = await harness([{ commandId: 'open',method: 'openForm' }],undefined,false,undefined,{
      getFrames: () => entered ? [officialFrame()] : [],
      getTab: () => ({ status: 'complete',url: ++reads === 1 ? initialUrl : 'https://chatgpt.com/students/2026/' }),
      send: message => {
        assert.ok(reads >= 2,'no content action on the initial unrelated URL');
        if (message.operation === 'entry') { entered = true; return { ok: true,result: { clicked: true } }; }
        return { ok: true,result: { ready: true,verificationId,programId } };
      }
    }); h.hotkey(); assert.equal((await commandReply(h)).ok,true);
    assert.equal(h.calls.filter(call => call.effect === 'entry').length,1); assert.equal(h.calls.filter(call => call.effect === 'entryRetry').length,0);
    assert.doesNotMatch(JSON.stringify(h.writes),/evil\.test|token=private/);
  }
});

test('worker journals one fresh request and delivers only the transcript before one commit to the matching form', async () => {
  const requestId = randomUUID();
  const pdf = new TextEncoder().encode('%PDF-example');
  const h = await harness([
    { commandId: 'open', method: 'openForm' },
    { commandId: 'fill', method: 'fill', args: { record: studentRecord } },
    { commandId: 'submit', method: 'submit' },
    { commandId: 'document', method: 'uploadDocuments', args: { record: studentRecord } }
  ], undefined, false, undefined, {
    pdfAdapter: { requestTranscript: async (_record: unknown, onRequestId: (value: string) => Promise<void>) => {
      await onRequestId(requestId); return { requestId,kind:'transcript',filename:'result.pdf',bytes:pdf };
    } },
    send: message => ({ ok: true, result: message.operation === 'probe' ? { ready: true, verificationId, programId }
      : message.operation === 'status' ? { step: 'docUpload', errorIds: [], verified: false, offerGranted: false } : { completed: true } })
  });
  h.hotkey();
  const receipt = await commandReply(h, 'document');
  assert.equal(receipt.ok, true);
  const effects = h.calls.filter(call => ['documentChunk', 'documentCommit'].includes(call.effect));
  assert.deepEqual(effects.map(call => call.effect), ['documentChunk', 'documentCommit']);
  assert.equal(effects[0].durable.documentRequestId, requestId);
  assert.equal(effects[0].message.args.fileCount,1);assert.equal(effects[1].message.args.files.length,1);
  assert.equal(effects[1].message.args.files[0].filename, 'result.pdf');
  assert(!JSON.stringify(effects).includes('enrollment.pdf'));
  assert(pdf.every(byte=>byte===0));
  assert.equal(effects[0].durable.documentPhase,'transfer_chunks');assert.equal(effects[1].durable.documentPhase,'submit_intent');
  assert.equal(h.session['operator.student.workflow'].documentPhase,'submitted');
});

for(const phase of ['native_request','documentChunk','documentCommit'])test(`PDF failure at ${phase} keeps a finite reason and never repeats the request or submit`,async()=>{
 let requests=0;const pdf=new TextEncoder().encode('%PDF-example'),requestId=randomUUID();
 const h=await harness([{commandId:'open',method:'openForm'},{commandId:'fill',method:'fill',args:{record:studentRecord}},{commandId:'submit',method:'submit'},{commandId:'document',method:'uploadDocuments',args:{record:studentRecord}}],undefined,false,undefined,{
  pdfAdapter:{requestTranscript:async(_record:unknown,onRequestId:(id:string)=>Promise<void>)=>{
   requests++;await onRequestId(requestId);if(phase==='native_request')throw Object.assign(Error('private host error text'),{documentReason:'native_disconnected'});
   return {requestId,kind:'transcript',filename:'result.pdf',bytes:pdf};
  }},send:message=>message.operation===phase?{ok:false,error:'private page error text'}:{ok:true,result:message.operation==='probe'?{ready:true,verificationId,programId}:message.operation==='status'?{step:'docUpload',errorIds:[],verified:false,offerGranted:false}:{completed:true}}
 });
 h.hotkey();assert.equal((await commandReply(h,'document')).ok,false);
 const expected=phase==='native_request'?'native_disconnected':phase==='documentChunk'?'page_transfer_failed':'page_submit_failed';
 const state=h.session['operator.student.workflow'];assert.equal(state.documentFailureReason,expected);assert(state.message.includes(expected));assert.equal(requests,1);
 assert.equal(h.calls.filter(call=>call.effect==='documentCommit').length,phase==='documentCommit'?1:0);
 assert(!JSON.stringify(h.local['operator.student.diagnostics']).includes('private'));assert(!state.message.includes('private'));
 if(phase!=='native_request')assert(pdf.every(byte=>byte===0));
});

test('observed document form waits for the React file list and clicks Submit once after the native input clears', async () => {
  const source = await readFile(file('student_content.js'), 'utf8');
  let listener: any, observation: any, clicks = 0;
  const visible = { getClientRects: () => [{}], textContent: 'Upload documents that confirm your student status' };
  class Input {
    accept = '.jpg,.jpeg,.png,.pdf'; multiple = true; files: any[] = [];
    dispatchEvent(event: any) {
      if (event.type === 'change') { preview.push(...this.files.map(file=>({ textContent: file.name, getClientRects: () => [{}] }))); this.files = []; this.accept = 'image/jpeg,image/png,application/pdf'; button.textContent = 'Submit'; }
      return true;
    }
    getAttribute() { return null; }
  }
  class Button {
    textContent = 'Add documents'; disabled = false;
    getClientRects() { return [{}]; }
    getAttribute() { return null; }
    click() { clicks++; }
  }
  class Transfer {
    files: any[] = [];
    items = { add: (file: any) => { this.files.push(file); } };
  }
  class PdfFile {
    size: number;
    constructor(_parts: unknown[], public name: string, public options: object) { this.size = 9; }
  }
  const input = new Input(); const button = new Button(); const preview: any[] = [];
  const document = {
    querySelector: (selector: string) => selector === '#sid-step-doc-upload' ? visible : null,
    querySelectorAll: (selector: string) => selector === 'h1,[role="heading"]' ? [visible]
      : selector === '#sid-step-doc-upload input[type="file"]' ? [input]
      : selector === '#sid-step-doc-upload button.sid-doc-upload-submit-btn' ? [button]
      : selector === '#sid-step-doc-upload .sid-file-list__name' ? preview : []
  };
  runInNewContext(source, { location: new URL(officialFrame().url), URL, document, window: { addEventListener(_name: string, callback: any) { observation = callback; } },
    getComputedStyle: () => ({ visibility: 'visible' }), HTMLInputElement: Input, HTMLButtonElement: Button,
    DataTransfer: Transfer, File: PdfFile, Event: class { constructor(public type: string) {} }, Uint8Array, atob, setTimeout, clearTimeout, Date,
    chrome: { runtime: { id: 'helper', onMessage: { addListener: (callback: any) => { listener = callback; } } } } });
  const invoke = (operation: string, args = {}) => new Promise<any>(resolve => listener({ namespace: 'operator.student', operation, verificationId, programId, args }, { id: 'helper' }, resolve));
  assert.equal((await invoke('status')).result.step, 'docUpload');
  const requestId = randomUUID();
  const data = btoa('%PDF-body');
  const chunk=(requestId:string,fileIndex:number)=>({requestId,fileIndex,fileCount:1,chunkIndex:0,chunkCount:1,data});
  const commit=(requestId:string)=>({requestId,files:[{filename:'result.pdf',chunkCount:1,byteCount:9}]});
  assert.equal((await invoke('documentCommit', commit(requestId))).ok, false,'missing transcript chunks must not attach or submit');assert.equal(preview.length,0);assert.equal(clicks,0);
  assert.equal((await invoke('documentChunk', chunk(requestId,0))).ok, true);
  assert.equal((await invoke('documentChunk', chunk(requestId,0))).ok,false,'duplicate chunk must not replace data');
  assert.equal((await invoke('documentChunk', chunk(requestId,1))).ok,false,'a second file must never be accepted');
  assert.equal((await invoke('documentCommit', {requestId,files:[{filename:'result.pdf',chunkCount:1,byteCount:9},{filename:'result.pdf',chunkCount:1,byteCount:9}]})).ok,false);
  assert.equal((await invoke('documentCommit', commit(requestId))).ok, true);
  assert.equal(input.files.length, 0);
  assert.equal(preview[0].textContent, 'result.pdf');
  assert.equal(preview.length,1);
  assert.equal(clicks, 1);
  assert.equal((await invoke('documentCommit', commit(requestId))).ok, false);
  assert.equal(clicks, 1);
  observation({ detail: JSON.stringify({ verificationId, step: 'docUpload', errorIds: [] }) });
  assert.equal((await invoke('status')).result.step, 'pending');
  observation({ detail: JSON.stringify({ verificationId, step: 'pending', errorIds: [] }) });
  assert.equal((await invoke('status')).result.step, 'pending');
  observation({ detail: JSON.stringify({ verificationId, step: 'docUpload', errorIds: [] }) });
  assert.equal((await invoke('status')).result.documentRetryAllowed, true);
  assert.equal((await invoke('documentChunk', chunk(requestId,0))).ok, false);
  input.files = []; preview.length = 0; button.textContent = 'Add documents';
  const freshId = randomUUID();
  assert.equal((await invoke('documentChunk', chunk(freshId,1))).ok, false);
  assert.equal((await invoke('documentChunk', chunk(freshId,0))).ok, true);
  assert.equal((await invoke('documentCommit', commit(freshId))).ok, true);
  assert.equal(clicks, 2);
  observation({ detail: JSON.stringify({ verificationId, step: 'error', errorIds: ['docReviewLimitExceeded'] }) });
  assert.equal((await invoke('status')).result.step, 'error');
  assert.equal((await invoke('documentChunk', chunk(randomUUID(),0))).ok, false);
});

test('worker requests a fresh transcript for each of three permitted uploads and refuses a fourth', async () => {
  const requestIds: string[] = [];
  const h = await harness([
    { commandId: 'open', method: 'openForm' },
    { commandId: 'fill', method: 'fill', args: { record: studentRecord } },
    { commandId: 'submit', method: 'submit' },
    ...[1,2,3,4].map(index => ({ commandId: `document-${index}`, method: 'uploadDocuments', args: { record: studentRecord } }))
  ], undefined, false, undefined, {
    pdfAdapter: { requestTranscript: async (record: unknown, onRequestId: (value: string) => Promise<void>) => {
      assert.deepEqual(JSON.parse(JSON.stringify(record)), studentRecord);
      const requestId = randomUUID(); requestIds.push(requestId); await onRequestId(requestId);
      return { requestId,kind:'transcript',filename:'result.pdf',bytes:new TextEncoder().encode(`%PDF-fresh-${requestIds.length}`) };
    } },
    send: message => ({ ok: true, result: message.operation === 'probe' ? { ready: true, verificationId, programId }
      : message.operation === 'status' ? { step: 'docUpload', errorIds: [], verified: false, offerGranted: false, documentRetryAllowed: requestIds.length > 0 } : { completed: true } })
  });
  h.hotkey(); assert.equal((await commandReply(h, 'document-4')).ok, false);
  assert.equal(new Set(requestIds).size, 3);
  assert.equal(h.calls.filter(call => call.effect === 'documentCommit').length, 3);
  assert.equal(h.calls.filter(call => call.effect === 'documentChunk').length, 3);
  assert.deepEqual(h.session['operator.student.workflow'].documentRequestIds, requestIds);
});
