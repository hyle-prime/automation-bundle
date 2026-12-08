import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

async function harness(sendMessage: Function) {
  const source = await readFile('extensions/chatgpt-login-helper/student_workflow.js', 'utf8');
  const start = source.indexOf('  const send = async ');
  const end = source.indexOf('  const frames = ', start);
  assert.ok(start >= 0 && end > start);
  const events: object[] = [];
  let calls = 0;
  const realm = vm.createContext({ Date, console,
    chrome: { tabs: { sendMessage: async (...args: unknown[]) => { calls++; return sendMessage(...args); } } },
    audit: async (event: string, details: object) => { events.push({ event, ...details }); },
    sleep: async () => {}, cancelled: false, state: {}, safeFields: ['school'], commandErrors: {student_trusted_input_failed:'safe'},
    inputReasons: ['student_input_frame_occluded','student_input_focus_changed'],
    commandError: (code: string, message: string) => Object.assign(new Error(message), { code }) });
  vm.runInContext(`${source.slice(start, end)};globalThis.dispatch=send;`, realm);
  return { dispatch: realm.dispatch, events, calls: () => calls };
}

for (const [message, reason] of [
  ['Could not establish connection. Receiving end does not exist.', 'receiver_missing'],
  ['The message port closed before a response was received.', 'response_port_closed'],
  ['A listener indicated an asynchronous response, but the message channel closed before a response was received.', 'response_port_closed'],
  ['opaque-fixture-error-with-private-data', 'message_rejected']
] as const) {
  test(`delivery diagnostics classify ${reason} without replaying or exposing error text`, async () => {
    const h = await harness(() => { throw new Error(message); });
    await assert.rejects(h.dispatch(7, 3, 'fill', {}, {}, 0), { code: 'student_message_delivery_failed' });
    assert.equal(h.calls(), 1);
    assert.equal((h.events[0] as any).deliveryReason, reason);
    assert.equal((h.events[0] as any).operation, 'fill');
    assert.equal(JSON.stringify(h.events).includes(message), false);
  });
}

test('empty receipt has a distinct diagnostic and never replays the fill', async () => {
  const h = await harness(() => undefined);
  await assert.rejects(h.dispatch(7, 3, 'fill'), { code: 'student_message_delivery_failed' });
  assert.equal(h.calls(), 1);
  assert.equal((h.events[0] as any).deliveryReason, 'empty_response');
});

test('blocked form returns its original code and finite guard reason without replay', async () => {
  const h = await harness(() => ({ok:false,code:'student_trusted_input_failed',field:'school',
    inputReason:'student_input_frame_occluded',error:'private fixture error'}));
  await assert.rejects(h.dispatch(7,3,'fill'),{code:'student_trusted_input_failed',field:'school'});
  assert.equal(h.calls(),1);
  assert.equal((h.events[0] as any).inputReason,'student_input_frame_occluded');
  assert.equal(JSON.stringify(h.events).includes('private fixture error'),false);
});

test('unrecognized input reason never enters the diagnostic log', async () => {
  const h = await harness(() => ({ok:false,code:'student_trusted_input_failed',field:'school',inputReason:'private fixture error'}));
  await assert.rejects(h.dispatch(7,3,'fill'),{code:'student_trusted_input_failed'});
  assert.equal(h.events.length,0);
});

test('proven missing receiver may wait for registration; a closed response port never retries', async () => {
  let attempt = 0;
  const h = await harness(() => {
    if (++attempt === 1) throw new Error('Could not establish connection. Receiving end does not exist.');
    return { ok: true, result: { completed: true } };
  });
  assert.equal((await h.dispatch(7, 3, 'fill')).completed, true);
  assert.equal(h.calls(), 2);
  assert.equal(h.events.length, 0);
});

test('audit drops arbitrary diagnostic values and keeps only safe operation and transport categories', async () => {
  const source = await readFile('extensions/chatgpt-login-helper/student_workflow.js', 'utf8');
  const start = source.indexOf('  const deliveryReasons = ');
  const end = source.indexOf('  const sleep = ', start);
  assert.ok(start >= 0 && end > start);
  const records: any[] = [];
  const realm = vm.createContext({ Date, console: { info: () => {} },
    commandErrors: {}, safeFields: [], startupErrors: { native_runtime_error: 'safe' }, rejectionHints: {student_client_already_started:'safe'},DIAGNOSTICS: 'diagnostics',
    inputReasons: ['student_input_frame_occluded','student_input_focus_changed'],
    chrome: { runtime: { getManifest: () => ({ version: 'fixture' }) },
      storage: { local: { get: async () => ({}), set: async (value: any) => records.push(value.diagnostics) } } } });
  vm.runInContext(`${source.slice(start, end)};state={flowRunCount:2};globalThis.capture=audit;`, realm);
  await realm.capture('message_delivery_failed', {
    operation: 'fill', deliveryReason: 'response_port_closed', elapsedMs: 100,
    nativeCode: 'private-value', password: 'private-value', value: 'private-value', url: 'private-value',inputReason:'student_input_focus_changed'
  });
  assert.equal(JSON.stringify(records).includes('private-value'), false);
  assert.equal(records[0][0].flowRunCount, 2);
  assert.equal(records[0][0].deliveryReason, 'response_port_closed');
  assert.equal(records[0][0].inputReason, 'student_input_focus_changed');
  await realm.capture('message_delivery_failed', { operation: 'private-value', deliveryReason: 'private-value' });
  assert.equal(JSON.stringify(records).includes('private-value'), false);
  await realm.capture('input_character', {
    field: 'submit',action: 'click',transport: 'dom',characterIndex: 3,inputSequence: 9,
    targetState: { connected: true,focused: false,focusChanged: false,sessionMatches: true,markerMatches: true,
      ariaDisabled: false,value: 'private-value',text: 'private-value',token: 'private-value',disabled: 'private-value' },
    rejectionCode:'student_client_already_started',httpStatus:409
  });
  const entry = records.at(-1)[0];
  assert.equal(entry.field,'submit');
  assert.equal(entry.action,'click');
  assert.equal(entry.transport,'dom');
  assert.equal(entry.characterIndex,3);
  assert.equal(entry.inputSequence,9);
  assert.equal(entry.rejectionCode,'student_client_already_started');
  assert.equal(entry.httpStatus,409);
  assert.equal(entry.targetState.connected,true);
  assert.equal(entry.targetState.sessionMatches,true);
  assert.equal(entry.targetState.markerMatches,true);
  assert.equal(Object.hasOwn(entry.targetState,'disabled'),false);
  assert.equal(JSON.stringify(records).includes('private-value'),false);
});

test('input audit is bounded and invalid diagnostic metadata is not persisted', async () => {
  const source = await readFile('extensions/chatgpt-login-helper/student_workflow.js','utf8');
  const start = source.indexOf('  const deliveryReasons = ');
  const end = source.indexOf('  const sleep = ',start);
  let history = Array.from({ length: 510 },(_,index) => ({ event: 'fixture',index }));
  const realm = vm.createContext({ Date,console: { info() {} },commandErrors: {},safeFields: [],startupErrors: {},rejectionHints: {},inputReasons: [],DIAGNOSTICS: 'diagnostics',
    chrome: { runtime: { getManifest: () => ({ version: 'fixture' }) },storage: { local: {
      get: async () => ({ diagnostics: history }),set: async (data: any) => { history = data.diagnostics; }
    } } } });
  vm.runInContext(`${source.slice(start,end)};globalThis.capture=audit;`,realm);
  await realm.capture('input_failed',{ action: 'private-value',transport: 'private-value',characterIndex: 513,inputSequence: -1,elapsedMs: -1,
    targetState: { connected: 'private-value',secret: 'private-value' },rejectionCode:'private-value',httpStatus:123 });
  assert.equal(history.length,500);
  const entry: any = history.at(-1);
  for (const key of ['action','transport','characterIndex','inputSequence','elapsedMs','rejectionCode','httpStatus']) assert.equal(Object.hasOwn(entry,key),false);
  assert.equal(JSON.stringify(history).includes('private-value'),false);
});

test('timeline export is read-only and excludes arbitrary values even from old diagnostic entries', async () => {
  const source = await readFile('scripts/student-input-timeline-snippet.js','utf8');
  let copied = '';
  const row = { event: 'input_failed',field: 'school',inputReason: 'student_input_target_changed',
    password: 'private-value',value: 'private-value',url: 'private-value',code: 'private-value',version: '0.1.148',
    targetState: { connected: false,focused: false,value: 'private-value',token: 'private-value' } };
  const realm = vm.createContext({ console: { log() {},warn() {} },copy: (value: string) => { copied = value; },
    chrome: { runtime: { getManifest: () => ({ version: '0.1.148' }) },storage: { local: {
      get: async () => ({ 'operator.student.diagnostics': [row,{event:'start_failed',rejectionCode:'student_client_already_started',nativeCode:'student_workflow_request_rejected',httpStatus:409,password:'private-value'},{ ...row,event: 'private-value' }] })
    } } } });
  const report = await vm.runInContext(source,realm);
  assert.equal(report.rows.length,2);
  assert.equal(report.rows[0].targetState.connected,false);
  assert.equal(report.rows[0].inputReason,'student_input_target_changed');
  assert.equal(report.rows[1].rejectionCode,'student_client_already_started');
  assert.equal(report.rows[1].nativeCode,'student_workflow_request_rejected');
  assert.equal(report.rows[1].httpStatus,409);
  assert.equal(copied.includes('private-value'),false);
  assert.equal(copied.includes('password'),false);
});

test('repeat-fill export includes safe current state and school failure without leaking saved session data', async () => {
  const source = await readFile('scripts/student-input-timeline-snippet.js','utf8');
  let output = '';
  const jobId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const realm = vm.createContext({console:{log() {},warn() {}},copy:(value:string)=>{output=value;},
    chrome:{runtime:{getManifest:()=>({version:'0.1.150'})},storage:{
      local:{get:async()=>({'operator.student.diagnostics':[{event:'input_guard_rejected',jobId,flowRunCount:2,field:'school',
        command:'fill',code:'student_trusted_input_failed',inputReason:'student_input_target_changed',
        targetState:{connected:false,focusChanged:true,recordText:'private-value'},password:'private-value'},
        {event:'input_rebound',field:'school',action:'fill',transport:'dom',targetState:{connected:true}}]})},
      session:{get:async()=>({'operator.student.workflow':{state:'error',jobId,flowRunCount:2,command:{method:'fill',phase:'failed',token:'private-value'},
        capability:'private-value',transportId:'private-value',recordText:'private-value',verificationId:'private-value'}})}
    }} });
  const report = await vm.runInContext(source,realm);
  assert.equal(report.capture,'GLA_STUDENT_INPUT_TIMELINE_V2');
  assert.equal(report.current.state,'error');assert.equal(report.current.run,2);
  assert.equal(report.current.jobId,jobId);assert.equal(report.current.command,'fill');assert.equal(report.current.phase,'failed');
  assert.equal(report.rows[0].code,'student_trusted_input_failed');
  assert.equal(report.rows[0].targetState.connected,false);
  assert.equal(report.rows[1].event,'input_rebound');
  assert.equal(output.includes('private-value'),false);
  assert.equal(output.includes('capability'),false);
  assert.equal(output.includes('recordText'),false);
});

test('repeat-fill export bounds mixed-version history, handles malformed saved state and never mutates or sends commands', async () => {
  const source = await readFile('scripts/student-input-timeline-snippet.js','utf8');
  const reads: string[] = [];
  const rows = Array.from({length:510},(_,index)=>({event:'input_blocked',version:index<509?'0.1.149':'0.1.150',
    flowRunCount:index<509?1:2,jobId:'a'.repeat(36),field:'school',operation:'fill',deliveryReason:'response_port_closed',inputReason:'student_input_target_changed',password:'private-value'}));
  let copied = '';
  const forbidden = ()=>assert.fail('Read-only diagnostic must not mutate, send messages or access live pages');
  const realm = vm.createContext({console:{log() {},warn() {}},copy:(value:string)=>{copied=value;},fetch:forbidden,document:{querySelector:forbidden},
    chrome:{runtime:{getManifest:()=>({version:'0.1.150'}),sendMessage:forbidden,sendNativeMessage:forbidden,reload:forbidden},tabs:{sendMessage:forbidden},storage:{
      local:{get:async(key:string)=>{reads.push(key);return{'operator.student.diagnostics':rows};},set:forbidden,remove:forbidden},
      session:{get:async(key:string)=>{reads.push(key);return{'operator.student.workflow':{state:'private-value',jobId:'private-value',flowRunCount:-1,command:{method:'private-value',phase:'private-value'},recordText:'private-value'}};},set:forbidden,remove:forbidden}
    }}});
  const report = await vm.runInContext(source,realm);
  assert.deepEqual(reads,['operator.student.diagnostics','operator.student.workflow']);
  assert.equal(report.rows.length,500);assert.equal(report.rows[0].version,'0.1.149');assert.equal(report.rows.at(-1).version,'0.1.150');
  assert.equal(report.rows.at(-1).flowRunCount,2);
  assert.equal(Object.hasOwn(report.rows.at(-1),'jobId'),false);
  assert.equal(report.rows.at(-1).operation,'fill');assert.equal(report.rows.at(-1).deliveryReason,'response_port_closed');
  assert.equal(report.current.state,'unknown');assert.equal(Object.hasOwn(report.current,'jobId'),false);
  assert.equal(Object.hasOwn(report.current,'command'),false);
  assert.equal(report.current.source,'chrome.storage.session:operator.student.workflow');
  assert.ok(Number.isFinite(Date.parse(report.capturedAt)));
  assert.equal(copied.includes('private-value'),false);
});
