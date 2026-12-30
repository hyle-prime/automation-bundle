import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { STUDENT_EXTENSION_ERROR_CODES,STUDENT_REQUEST_REJECTION_CODES } from './core/studentVerificationDiagnostics.js';
import { StudentVerificationExtensionBridge, type StudentExtensionBrowser } from './core/studentVerificationExtensionBridge.js';
import { ChatGptExtensionBridge, createNativeBridgeAuthHeaders } from './core/chatgptExtensionBridge.js';

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

test('every shipped worker command failure is accepted by the main diagnostic contract', async () => {
  const source = await readFile('extensions/chatgpt-login-helper/student_workflow.js','utf8');
  const start = source.indexOf('  const commandErrors = ');
  const end = source.indexOf('  const safeFields = ',start);
  assert.ok(start >= 0 && end > start);
  const codes = runInNewContext(`${source.slice(start,end)};Object.keys(commandErrors);`) as string[];
  for (const code of codes) assert.ok(STUDENT_EXTENSION_ERROR_CODES.includes(code as any),`Missing worker error contract: ${code}`);
});

test('worker rejection diagnostics match the finite backend allowlist', async () => {
  const source = await readFile('extensions/chatgpt-login-helper/student_workflow.js','utf8');
  const start = source.indexOf('  const rejectionHints = ');
  const end = source.indexOf('  const nativeError = ',start);
  const codes = runInNewContext(`${source.slice(start,end)};Object.keys(rejectionHints);`) as string[];
  assert.deepEqual([...codes].sort(),[...STUDENT_REQUEST_REJECTION_CODES].sort());
});

test('poll does not deliver a command cancelled while reading progress', async () => {
  let browser!: StudentExtensionBrowser;
  let releaseProgress!: () => void;
  let progressStarted!: () => void;
  const startedProgress = new Promise<void>(resolve => { progressStarted = resolve; });
  const progressGate = new Promise<void>(resolve => { releaseProgress = resolve; });
  const bridge = new StudentVerificationExtensionBridge({
    start: async value => { browser = value; return { jobId: 'job12345' }; },
    jobStatus: async () => 'submitting',
    jobProgress: async () => { progressStarted(); await progressGate; return { flowRunCount: 1, flowRunLimit: 3, message: 'Submitting' }; }
  });
  try {
    const started = await bridge.handle({ action: 'start', clientId: 'client12345', requestId: 'request12345' });
    await tick();
    const auth = { transportId: started.transportId, capability: started.capability };
    const effect = browser.submit();
    const rejected = assert.rejects(effect, /stopped/);
    const polling = bridge.handle({ action: 'poll', ...auth });
    await startedProgress;
    await bridge.handle({ action: 'cancel', ...auth });
    await rejected;
    releaseProgress();
    const result = await polling;
    assert.equal(result.terminal, true);
    assert.equal(result.state, 'stopped');
    assert.equal(result.command, undefined);
  } finally { releaseProgress(); bridge.stop(); }
});

test('authenticated polls expose exact live and terminal run counters and reason message', async () => {
  let state = 'restarting';
  let progress = { flowRunCount: 2, flowRunLimit: 3, message: 'Waiting before run 3' };
  const bridge = new StudentVerificationExtensionBridge({ start: async () => ({ jobId: 'job12345' }), jobStatus: async () => state, jobProgress: async () => progress });
  try {
    const started = await bridge.handle({ action: 'start', clientId: 'client12345', requestId: 'request12345' }); await tick();
    const auth = { transportId: started.transportId, capability: started.capability };
    const waiting = await bridge.handle({ action: 'poll', ...auth });
    assert.equal(waiting.terminal, false); assert.equal(waiting.flowRunCount, 2); assert.equal(waiting.flowRunLimit, 3); assert.equal(waiting.message, progress.message);
    state = 'manual_required'; progress = { flowRunCount: 3, flowRunLimit: 3, message: 'Rate limit: all 3 runs exhausted' };
    const terminal = await bridge.handle({ action: 'poll', ...auth });
    assert.equal(terminal.terminal, true); assert.equal(terminal.flowRunCount, 3); assert.equal(terminal.flowRunLimit, 3); assert.equal(terminal.message, progress.message);
    assert.equal(terminal.command, undefined);
  } finally { bridge.stop(); }
});

test('openForm has no timer, heartbeats keep it active for days, and cancellation never redelivers', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let browser!: StudentExtensionBrowser;
  let now=0;
  const bridge = new StudentVerificationExtensionBridge({commandTimeoutMs:1,now:()=>now,transportTtlMs:60000,start: async value => { browser=value; return {jobId:'job12345'}; } });
  try {
    const started=await bridge.handle({action:'start',clientId:'client12345',requestId:'request12345'});
    await Promise.resolve(); await Promise.resolve();
    const auth={transportId:started.transportId,capability:started.capability};
    let outcome='pending';
    const opening=browser.openForm('').then(()=>{outcome='completed';},()=>{outcome='failed';});
    const first=await bridge.handle({action:'poll',...auth});
    for(let n=0;n<3000;n++){now+=30000;t.mock.timers.tick(30000);assert.equal((await bridge.handle({action:'poll',...auth})).command,undefined);}
    await Promise.resolve();
    assert.equal(outcome,'pending'); assert.equal((await bridge.handle({action:'poll',...auth})).command,undefined);
    await bridge.handle({action:'reply',...auth,commandId:(first.command as any).commandId,ok:true,result:{verificationId:'session12345',programId:'program12345'}});
    await opening; assert.equal(outcome,'completed');
    const stuck=browser.openForm(''); const rejected=assert.rejects(stuck,/stopped/);
    assert.ok((await bridge.handle({action:'poll',...auth})).command);
    t.mock.timers.tick(330000);await Promise.resolve();await bridge.handle({action:'cancel',...auth});await rejected;
    const final=await bridge.handle({action:'poll',...auth}); assert.equal(final.terminal,true); assert.equal(final.command,undefined);
  } finally {bridge.stop();}
});

test('slow fill has no overall command expiry but still honors explicit cancellation without replay', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  let browser!: StudentExtensionBrowser;
  let now = 0;
  const bridge = new StudentVerificationExtensionBridge({now:()=>now,start:async value => {browser=value;return{jobId:'job_slow_fill'};}});
  const record = {schoolName:'School',firstName:'First',lastName:'Last',birthMonth:2,birthDay:14,birthYear:2005,email:'test@example.invalid'};
  try {
    const started = await bridge.handle({action:'start',clientId:'client12345',requestId:'request12345'});
    await Promise.resolve();await Promise.resolve();
    const auth = {transportId:started.transportId,capability:started.capability};
    let outcome = 'pending';
    const filling = browser.fill(record).then(()=>{outcome='completed';},()=>{outcome='failed';});
    const first = await bridge.handle({action:'poll',...auth});
    assert.equal((first.command as any).method,'fill');
    for (let index=0;index<36;index++) {
      now+=10000;t.mock.timers.tick(10000);await Promise.resolve();
      assert.equal((await bridge.handle({action:'poll',...auth})).command,undefined);
      assert.equal(outcome,'pending','Cadenced fill must survive both the old 60-second and 120-second total limits.');
    }
    await bridge.handle({action:'reply',...auth,commandId:(first.command as any).commandId,ok:true,result:{completed:true}});
    await filling;assert.equal(outcome,'completed');
    const stopped = browser.fill(record);const rejected = assert.rejects(stopped,{code:'student_message_delivery_failed',command:'fill'});
    assert.equal(((await bridge.handle({action:'poll',...auth})).command as any)?.method,'fill');
    await bridge.handle({action:'cancel',...auth});await rejected;
    const final = await bridge.handle({action:'poll',...auth});
    assert.equal(final.terminal,true);assert.equal(final.command,undefined);
  } finally {bridge.stop();}
});

test('failed command keeps finite field diagnostics and rejects arbitrary diagnostic values', async () => {
  const f = await create(), auth = await f.begin(), browser = f.browsers.get('client_123456')!;
  const pending = browser.fill({ schoolName: 'School',firstName: 'First',lastName: 'Last',birthMonth: 2,birthDay: 14,birthYear: 2005,email: 'test@example.com' });
  const rejected = assert.rejects(pending,error => {
    assert.deepEqual({ code: (error as any).code,command: (error as any).command,field: (error as any).field },{ code: 'student_school_option_unavailable',command: 'fill',field: 'school' });
    assert.doesNotMatch(String(error),/secret/); return true;
  });
  const poll = await f.bridge.handle({ action: 'poll',...auth });
  const reply = { action: 'reply',...auth,commandId: (poll.command as any).commandId,ok: false,error: 'secret must never persist',errorCode: 'student_school_option_unavailable',field: 'school' };
  await assert.rejects(f.bridge.handle({ ...reply,field: 'secret-field' }),/invalid_student_reply/);
  await assert.rejects(f.bridge.handle({ ...reply,errorCode: 'secret-code' }),/invalid_student_reply/);
  await f.bridge.handle(reply); await rejected;
  await assert.rejects(f.bridge.handle({ ...reply,field: 'email' }),/conflicting/); f.bridge.stop();
});
async function create(start?: (browser: StudentExtensionBrowser, clientId: string) => Promise<{ jobId: string }>, timeout = 1000) {
  const browsers = new Map<string, StudentExtensionBrowser>();
  const bridge = new StudentVerificationExtensionBridge({ commandTimeoutMs: timeout, start: async (browser, clientId) => { browsers.set(clientId, browser); return start ? start(browser, clientId) : { jobId: `job-${clientId}` }; } });
  const begin = async (clientId = 'client_123456') => {
    const response = await bridge.handle({ action: 'start', clientId, requestId: 'request_123456' });
    await tick();
    return { transportId: response.transportId, capability: response.capability };
  };
  return { bridge, begin, browsers };
}

for (const code of ['student_trusted_input_failed', 'student_trusted_input_unavailable'] as const) {
  test(`bridge acknowledges ${code} without corrupting the failure into lost delivery`, async () => {
    const f = await create(), auth = await f.begin();
    try {
      const browser = f.browsers.get('client_123456')!;
      const effect = browser.fill({ schoolName: 'School', firstName: 'First', lastName: 'Last',
        birthMonth: 2, birthDay: 14, birthYear: 2005, email: 'fixture@example.invalid' });
      const rejected = assert.rejects(effect, error => {
        assert.deepEqual({ code: (error as any).code, command: (error as any).command, field: (error as any).field },
          { code, command: 'fill', field: 'school' });
        return true;
      });
      void rejected.catch(() => {});
      const poll = await f.bridge.handle({ action: 'poll', ...auth });
      const reply = { action: 'reply', ...auth, commandId: (poll.command as any).commandId,
        ok: false, errorCode: code, field: 'school' };
      const accepted = await f.bridge.handle(reply);
      assert.equal(accepted.acknowledged, true);
      await rejected;
      assert.equal((await f.bridge.handle(reply)).acknowledged, true);
      const after = await f.bridge.handle({ action: 'poll', ...auth });
      assert.equal(after.terminal, false);
      assert.equal(after.command, undefined);
    } finally { f.bridge.stop(); }
  });
}
test('hotkey double-start is idempotent and capabilities isolate clients', async () => {
  const f = await create(); const first = await f.begin(), second = await f.begin();
  assert.deepEqual(first, second); assert.equal(f.browsers.size, 1);
  const other = await f.begin('other_123456');
  await assert.rejects(f.bridge.handle({ action: 'poll', transportId: first.transportId, capability: other.capability }), /capability/);
  await assert.rejects(f.bridge.handle({ action: 'start', clientId: 'client_123456', requestId: 'different_request' }), /already_started/);
  f.bridge.stop();
});
test('poll claims once, receipt is idempotent and conflicting/stale replies rejected', async () => {
  const f = await create(), auth = await f.begin(), browser = f.browsers.get('client_123456')!;
  await browser.attach('client_123456');
  await assert.rejects(browser.accountEmail(), /disabled/);
  const pending = browser.openForm('');
  const poll = await f.bridge.handle({ action: 'poll', ...auth });
  const command = poll.command as { commandId: string; method: string };
  assert.equal(command.method, 'openForm');
  assert.equal((await f.bridge.handle({ action: 'poll', ...auth })).command, undefined);
  const reply = { action: 'reply', ...auth, commandId: command.commandId, ok: true, result: { verificationId: 'session_123456', programId: 'program_123456' } };
  await f.bridge.handle(reply); assert.deepEqual(await pending, reply.result);
  await assert.rejects(async () => browser.openEmailLink('https://services.sheerid.com/verify/program_123456/?verificationId=other_session'), /bound session/);
  await f.bridge.handle(reply);
  await assert.rejects(f.bridge.handle({ ...reply, result: { verificationId: 'different_session', programId: 'program_123456' } }), /conflicting/);
  await assert.rejects(f.bridge.handle({ ...reply, commandId: 'nonexistent_command' }), /stale/);
  f.bridge.stop();
});
test('a deliberate second openForm rebinds the transport and accepts restartRequired status', async () => {
  const f = await create(), auth = await f.begin(), browser = f.browsers.get('client_123456')!;
  const first = browser.openForm('');
  const firstCommand = await f.bridge.handle({ action: 'poll',...auth });
  await f.bridge.handle({ action: 'reply',...auth,commandId: (firstCommand.command as any).commandId,ok: true,result: { verificationId: 'session_123456',programId: 'program_123456' } });
  await first;
  const second = browser.openForm('');
  const secondCommand = await f.bridge.handle({ action: 'poll',...auth });
  await f.bridge.handle({ action: 'reply',...auth,commandId: (secondCommand.command as any).commandId,ok: true,result: { verificationId: 'session_789012',programId: 'program_123456' } });
  await second;
  await assert.rejects(browser.openEmailLink('https://services.sheerid.com/verify/program_123456/?verificationId=session_123456'),/bound session/);
  const pending = browser.status(); const statusCommand = await f.bridge.handle({ action: 'poll',...auth });
  await f.bridge.handle({ action: 'reply',...auth,commandId: (statusCommand.command as any).commandId,ok: true,result: { step: 'error',errorIds: ['unclassified_ui_error'],verified: false,offerGranted: false,restartRequired: true } });
  assert.equal((await pending).restartRequired,true); f.bridge.stop();
});
test('missing email-link receipt is never delivered a second time', async () => {
  const f = await create(undefined, 25), auth = await f.begin(), browser = f.browsers.get('client_123456')!;
  const opening = browser.openForm('');
  const form = await f.bridge.handle({ action: 'poll', ...auth });
  await f.bridge.handle({ action: 'reply', ...auth, commandId: (form.command as any).commandId, ok: true, result: { verificationId: 'session_123456', programId: 'program_123456' } }); await opening;
  const link = browser.openEmailLink('https://services.sheerid.com/verify/program_123456/?verificationId=session_123456');
  const rejected = assert.rejects(link, /unknown/);
  const first = await f.bridge.handle({ action: 'poll', ...auth }); assert.equal((first.command as any).method, 'openEmailLink');
  assert.equal((await f.bridge.handle({ action: 'poll', ...auth })).command, undefined);
  await rejected; assert.equal((await f.bridge.handle({ action: 'poll', ...auth })).terminal, true); f.bridge.stop();
});

test('status transports only a typed document retry indication', async () => {
  const f = await create(), auth = await f.begin(), browser = f.browsers.get('client_123456')!;
  const pending = browser.status();
  const poll = await f.bridge.handle({ action: 'poll', ...auth });
  const reply = { action: 'reply', ...auth, commandId: (poll.command as any).commandId, ok: true,
    result: { step: 'docUpload', errorIds: [], verified: false, offerGranted: false, documentRetryAllowed: true } };
  await assert.rejects(f.bridge.handle({ ...reply, result: { ...reply.result, step: 'pending' } }), /invalid_student_reply/);
  await f.bridge.handle(reply); assert.equal((await pending).documentRetryAllowed, true); f.bridge.stop();
});

test('authenticated polling preserves long reviews beyond the initial TTL and abandoned clients expire', async () => {
  let now = 1000;
  const bridge = new StudentVerificationExtensionBridge({ now: () => now, transportTtlMs: 100, start: async () => ({ jobId: 'job12345' }) });
  const response = await bridge.handle({ action: 'start', clientId: 'client12345', requestId: 'request12345' });
  const auth = { transportId: response.transportId, capability: response.capability };
  await tick();
  for (let index = 0; index < 10; index++) {
    now += 90; assert.equal((await bridge.handle({ action: 'poll', ...auth })).terminal, false);
  }
  now += 101; await assert.rejects(bridge.handle({ action: 'poll', ...auth }), /expired/); bridge.stop();
});
test('missing submit receipt times out and never replays effect', async () => {
  const f = await create(undefined, 25), auth = await f.begin();
  const effect = f.browsers.get('client_123456')!.submit();
  const rejected = assert.rejects(effect, /unknown/);
  const first = await f.bridge.handle({ action: 'poll', ...auth });
  assert.equal((first.command as any).method, 'submit');
  assert.equal((await f.bridge.handle({ action: 'poll', ...auth })).command, undefined);
  await rejected;
  const last = await f.bridge.handle({ action: 'poll', ...auth }); assert.equal(last.terminal, true); assert.equal(last.command, undefined);
  f.bridge.stop();
});
test('cancel rejects inflight command and stale completion', async () => {
  const f = await create(), auth = await f.begin();
  const pending = f.browsers.get('client_123456')!.status();
  const rejected = assert.rejects(pending, /stopped/);
  const poll = await f.bridge.handle({ action: 'poll', ...auth });
  await f.bridge.handle({ action: 'cancel', ...auth }); await rejected;
  await assert.rejects(f.bridge.handle({ action: 'reply', ...auth, commandId: (poll.command as any).commandId, ok: true, result: { step: 'success', errorIds: [], verified: true, offerGranted: true } }), /stale/);
  f.bridge.stop();
});
test('job terminal state is reflected in polling and invalid OAuth URL is rejected before delivery', async () => {
  let state = 'opening'; let browser!: StudentExtensionBrowser;
  const bridge = new StudentVerificationExtensionBridge({ start: async value => { browser = value; return { jobId: 'job123' }; }, jobStatus: async () => state });
  const started = await bridge.handle({ action: 'start', clientId: 'client_123456', requestId: 'request_123456' }); await tick();
  const auth = { transportId: started.transportId, capability: started.capability };
  await assert.rejects(async () => browser.authorizeGmail('https://evil.test/?redirect_uri=http://127.0.0.1:5000/oauth2callback'), /Invalid Gmail/);
  state = 'rejected'; assert.deepEqual(await bridge.handle({ action: 'poll', ...auth }), { ok: true, terminal: true, state: 'rejected', jobId: 'job123' });
  bridge.stop();
});
test('student native route requires HMAC, bounds bodies and sanitizes handler errors', async () => {
  const secret = Buffer.alloc(32, 5).toString('base64');
  const bridge = new ChatGptExtensionBridge({ portRange: [0], nativeAuthSecret: secret, persistNativeAuthState: false });
  let reason = 'secret must never be exposed';
  bridge.setStudentWorkflowHandler(async () => { throw new Error(reason); });
  const started = await bridge.start();
  try {
    const url = `http://127.0.0.1:${started.port}/student-workflow`, body = JSON.stringify({ action: 'start', clientId: 'client_123456', requestId: 'request_123456' });
    assert.equal((await fetch(url, { method: 'POST', body })).status, 401);
    const rejected = await fetch(url, { method: 'POST', body, headers: createNativeBridgeAuthHeaders(secret, 'POST', '/student-workflow', body) });
    assert.equal(rejected.status, 409);
    assert.deepEqual(await rejected.json(), { ok: false, reason: 'student_workflow_request_rejected',rejectionCode:'student_handler_error' });
    for (const code of ['student_client_already_started','student_transport_busy']) {
      reason = code;
      const response = await fetch(url,{ method:'POST',body,headers:createNativeBridgeAuthHeaders(secret,'POST','/student-workflow',body) });
      assert.equal(response.status,409);
      assert.deepEqual(await response.json(),{ok:false,reason:'student_workflow_request_rejected',rejectionCode:code});
    }
    const large = JSON.stringify({ action: 'start', extra: 'x'.repeat(17_000) });
    const oversized = await fetch(url, { method: 'POST', body: large, headers: createNativeBridgeAuthHeaders(secret, 'POST', '/student-workflow', large) });
    assert.equal(oversized.status, 413);
  } finally { await bridge.stop(); }
});

test('reloaded worker cannot replace a delivered opening command with a new start request', async () => {
  let starts = 0;
  const bridge = new StudentVerificationExtensionBridge({ start: async browser => {
    starts++;
    void browser.openForm('fixture@example.invalid',new AbortController().signal).catch(() => {});
    return { jobId:'job_opening_123' };
  },jobStatus:async () => 'opening' });
  try {
    const old = await bridge.handle({action:'start',clientId:'client_123456',requestId:'request_123456'});
    await tick();
    const status = await bridge.handle({action:'poll',transportId:old.transportId,capability:old.capability});
    assert.equal((status.command as any).method,'openForm');
    await assert.rejects(bridge.handle({action:'start',clientId:'client_123456',requestId:'request_after_reload'}),/student_client_already_started/);
    assert.equal(starts,1);
    const still = await bridge.handle({action:'poll',transportId:old.transportId,capability:old.capability});
    assert.equal(still.state,'opening');
    assert.equal(still.command,undefined,'The delivered opening command must never be replayed.');
  } finally { bridge.stop(); }
});
test('manual next request after terminal job gets new transport; current request stays idempotent', async () => {
  let state = 'opening', starts = 0;
  const bridge = new StudentVerificationExtensionBridge({ start: async () => ({ jobId: `job${++starts}` }), jobStatus: async () => state });
  const request = { action: 'start', clientId: 'client_123456', requestId: 'request_123456' };
  const first = await bridge.handle(request); await tick();
  await assert.rejects(bridge.handle({ ...request, requestId: 'request_789012' }), /already_started/);
  state = 'verified';
  const nextRequest = { ...request, requestId: 'request_789012' };
  const [next, duplicate] = await Promise.all([bridge.handle(nextRequest), bridge.handle(nextRequest)]);
  assert.equal(next.transportId, duplicate.transportId); assert.notEqual(next.transportId, first.transportId);
  await tick(); assert.equal(starts, 2);
  assert.equal((await bridge.handle(request)).transportId, first.transportId);
  assert.equal((await bridge.handle({ action: 'poll', transportId: first.transportId, capability: first.capability })).terminal, true);
  bridge.stop();
});
test('recognized startup errors are safe codes; arbitrary callback errors never leak', async () => {
  for (const error of ['gmail_setup_required', 'student_selection_required', 'student_records_busy', 'secret-path-token must never leak']) {
    const bridge = new StudentVerificationExtensionBridge({ start: async () => { throw new Error(error); } });
    const started = await bridge.handle({ action: 'start', clientId: 'client_123456', requestId: 'request_123456' }); await tick();
    const status = await bridge.handle({ action: 'poll', transportId: started.transportId, capability: started.capability });
    assert.equal(status.terminal, true);
    assert.equal(status.reason, error === 'secret-path-token must never leak' ? undefined : error);
    assert.ok(!JSON.stringify(status).includes('secret-path-token'));
    bridge.stop();
  }
});
test('cancel aborts startup OAuth waiting after authorization tab command completes', async () => {
  let aborted = false;
  const bridge = new StudentVerificationExtensionBridge({ start: async browser => {
    await new Promise<void>(resolve => browser.signal.addEventListener('abort', () => { aborted = true; resolve(); }, { once: true }));
    throw new Error('gmail_authorization_failed');
  } });
  const started = await bridge.handle({ action: 'start', clientId: 'client_123456', requestId: 'request_123456' }); await tick();
  await bridge.handle({ action: 'cancel', transportId: started.transportId, capability: started.capability }); await tick();
  assert.equal(aborted, true);
  assert.equal((await bridge.handle({ action: 'poll', transportId: started.transportId, capability: started.capability })).terminal, true);
  bridge.stop();
});
test('more than 100 sequential jobs work and recent request keeps its tombstone', async () => {
  let starts = 0;
  const bridge = new StudentVerificationExtensionBridge({ start: async () => ({ jobId: `job-${++starts}` }), jobStatus: async () => 'verified' });
  let latest: Record<string, unknown> = {};
  for (let index = 0; index < 105; index++) {
    latest = await bridge.handle({ action: 'start', clientId: 'client_123456', requestId: `request_${index.toString().padStart(8, '0')}` }); await tick();
  }
  const duplicate = await bridge.handle({ action: 'start', clientId: 'client_123456', requestId: 'request_00000104' });
  assert.equal(duplicate.transportId, latest.transportId); assert.equal(starts, 105);
  bridge.stop();
});
test('retention removes expired tombstones and active expiration never redelivers pending submit', async () => {
  let now = 1000; let browser!: StudentExtensionBrowser;
  const bridge = new StudentVerificationExtensionBridge({ now: () => now, transportTtlMs: 100, tombstoneTtlMs: 200, start: async value => { browser = value; return { jobId: 'job123' }; } });
  const start = await bridge.handle({ action: 'start', clientId: 'client_123456', requestId: 'request_123456' }); await tick();
  const auth = { transportId: start.transportId, capability: start.capability };
  const effect = browser.submit(); const rejected = assert.rejects(effect, /unknown/);
  assert.equal(((await bridge.handle({ action: 'poll', ...auth })).command as any).method, 'submit');
  now += 101;
  await assert.rejects(bridge.handle({ action: 'poll', ...auth }), /expired/); await rejected;
  assert.equal((await bridge.handle({ action: 'start', clientId: 'client_123456', requestId: 'request_123456' })).transportId, start.transportId);
  now += 201;
  await assert.rejects(bridge.handle({ action: 'reply', ...auth, commandId: 'command_123456', ok: true, result: { completed: true } }), /capability/);
  bridge.stop();
});
test('active limit does not count terminal tombstones and retention is bounded', async () => {
  const bridge = new StudentVerificationExtensionBridge({ maxActiveTransports: 1, maxTombstones: 2, start: async () => ({ jobId: 'job123' }) });
  const request = { action: 'start', clientId: 'client_123456', requestId: 'request_00000001' };
  const first = await bridge.handle(request); await tick();
  await assert.rejects(bridge.handle({ ...request, clientId: 'other_123456' }), /busy/);
  await bridge.handle({ action: 'cancel', transportId: first.transportId, capability: first.capability });
  for (let index = 2; index < 5; index++) {
    const next = await bridge.handle({ ...request, requestId: `request_${index.toString().padStart(8, '0')}` }); await tick();
    await bridge.handle({ action: 'cancel', transportId: next.transportId, capability: next.capability });
  }
  await assert.rejects(bridge.handle({ action: 'poll', transportId: first.transportId, capability: first.capability }), /capability/);
  bridge.stop();
});
