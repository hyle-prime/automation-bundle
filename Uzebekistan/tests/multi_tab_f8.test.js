'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');
const source = fs.readFileSync(path.resolve(__dirname, '..', 'multi-tab-f8-background.js'), 'utf8');
const oaics = n => 'https://chatgpt.com/checkout/openai_llc/oaics_' + String(n).padStart(32, 'a');

function fixture(count = 3, moduleSource = source) {
  let now = 100000, timerId = 0;
  const stored = {}, alarms = new Map(), timers = new Map(), states = new Map();
  const tabs = new Map(Array.from({ length: count }, (_, i) => [i + 1, {
    id: i + 1, windowId: 7, index: i, url: oaics(i + 1), status: 'complete'
  }]));
  const calls = { starts: [], messages: [], removes: [], reports: [], injections: [], activations: [], writes: 0 };
  const startResults = new Map();
  let startGate = null;
  const chrome = {
    runtime: { id: 'fixture-extension' },
    storage: { session: {
      async get(key) { return { [key]: stored[key] ? JSON.parse(JSON.stringify(stored[key])) : undefined }; },
      async set(values) { calls.writes++; Object.assign(stored, JSON.parse(JSON.stringify(values))); },
      async remove(key) { delete stored[key]; }
    } },
    alarms: { async get(key) { return alarms.get(key); },
      async create(key, value) { alarms.set(key, value); }, async clear(key) { return alarms.delete(key); } },
    tabs: {
      async query() { return Array.from(tabs.values()).map(tab => ({ ...tab })); },
      async get(id) { if (!tabs.has(id)) throw new Error('closed'); return { ...tabs.get(id) }; },
      async update(id, changes) {
        calls.activations.push(id);
        if (changes.active) {
          for (const tab of tabs.values()) if (tab.windowId === tabs.get(id).windowId) tab.active = false;
        }
        tabs.set(id, { ...tabs.get(id), ...changes });
        return { ...tabs.get(id) };
      },
      async sendMessage(id, message) {
        calls.messages.push({ id, message });
        if (message.action === 'SAF_MULTI_F8_INSPECT') return states.get(id) || {
          ok: true, offerUnavailable: false, subscribeReady: false
        };
        return { ok: true };
      },
      async remove(id) { calls.removes.push(id); tabs.delete(id); }
    },
    scripting: { async executeScript(details) {
      calls.injections.push(details);
      if (details.func?.name === 'readPageState') {
        return [{ result: states.get(details.target.tabId) || { ok: true, offerUnavailable: false, subscribeReady: false } }];
      }
      return [];
    } }
  };
  const context = vm.createContext({ URL, chrome, crypto: webcrypto,
    Date: class extends Date { static now() { return now; } },
    setTimeout(fn, ms) { const id = ++timerId; timers.set(id, { fn, ms }); return id; },
    clearTimeout(id) { timers.delete(id); }
  });
  vm.runInContext(moduleSource, context);
  const factory = context.__SAF_MULTI_TAB_F8_FACTORY__;
  const deps = {
    report: async (...args) => calls.reports.push(args),
    async startTab(tab, options) {
      calls.starts.push({ tab: { ...tab }, options: { ...options } });
      if (startGate) await startGate;
      const values = startResults.get(tab.id);
      const result = values?.length ? values.shift() : { ok: true };
      if (result?.ok) states.set(tab.id, {
        ok: true, offerUnavailable: false, subscribeReady: false,
        waitingForResult: false, autofillRunning: true,
        ...(states.get(tab.id) || {})
      });
      return result;
    }
  };
  let workflow = factory.create(deps);
  return {
    factory, calls, states, tabs, stored, alarms, timers,
    get workflow() { return workflow; },
    start: () => workflow.start({ id: 1 }),
    async resume() { await workflow.resume(); await new Promise(resolve => setImmediate(resolve)); },
    active: () => workflow.getActive(),
    advance(ms) { now += ms; },
    setState(id, value) { states.set(id, value); },
    setStartResults(id, values) { startResults.set(id, [...values]); },
    setStartGate(gate) { startGate = gate; },
    restart() { timers.clear(); workflow = factory.create(deps); },
    cancel(id = 1) { return workflow.cancel(id); }
    ,submit(action, tabId, sessionId, token, fields = {}) {
      return workflow.handleSubmitMessage({ action, sessionId, token, ...fields },
        { id: 'fixture-extension', frameId: 0, tab: { id: tabId } });
    }
  };
}
test('dispatches exact F8 path sequentially at five-second intervals and confirms every tab', async () => {
  const f = fixture(3); await f.start(); await f.resume();
  assert.deepEqual(f.calls.starts.map(call => call.tab.id), [1]);
  assert.equal(f.calls.starts[0].options.hotkey, 'Ctrl+Shift+F8');
  assert.equal(f.calls.starts[0].options.allowPlusCheckout, true);
  await f.resume(); assert.equal(f.calls.starts.length, 1);
  f.advance(4999); await f.resume(); assert.equal(f.calls.starts.length, 1);
  f.advance(1); await f.resume(); assert.deepEqual(f.calls.starts.map(call => call.tab.id), [1, 2]);
  f.advance(5000); await f.resume();
  assert.deepEqual(f.calls.starts.map(call => call.tab.id), [1, 2, 3]);
  f.advance(5000); await f.resume();
  assert.equal((await f.active()).phase, 'MONITOR');
  assert.deepEqual((await f.active()).acknowledged, [1, 2, 3]);
});
test('one hundred simultaneous scan requests share one scan', async () => {
  const f = fixture(6);
  await f.start(); await f.resume();
  const before = f.calls.injections.length;
  await Promise.all(Array.from({ length: 100 }, () => f.workflow.resume()));
  assert.equal(f.calls.injections.length - before, 6);
  await f.cancel();
});
test('irrelevant and unrelated tab updates do not trigger a scan; load events are coalesced', async () => {
  const f = fixture(6); await f.start(); await f.resume();
  const before = f.calls.injections.length;
  const originalTimers = f.timers.size;
  for (let i = 0; i < 100; i++) {
    await f.workflow.handleTabUpdated(1, { title: 'Loading' });
    await f.workflow.handleTabUpdated(99, { status: 'complete' });
  }
  assert.equal(f.calls.injections.length, before);
  assert.equal(f.timers.size, originalTimers);
  await Promise.all(Array.from({ length: 100 }, () => f.workflow.handleTabUpdated(1, { status: 'complete' })));
  const events = Array.from(f.timers.values()).filter(timer => timer.ms === 100);
  assert.equal(events.length, 1);
  events[0].fn();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.calls.injections.length - before, 6);
  await f.cancel();
});
module.exports = { fixture };
test('a failed F8 acknowledgement retries the same tab until it succeeds', async () => {
  const f = fixture(2); f.setStartResults(1, [{ ok: false, error: 'temporary' }, { ok: true }]);
  await f.start(); await f.resume();
  assert.deepEqual(f.calls.starts.map(call => call.tab.id), [1]);
  f.advance(5000); await f.resume();
  assert.deepEqual(f.calls.starts.map(call => call.tab.id), [1, 1]);
  f.advance(5000); await f.resume();
  assert.deepEqual(f.calls.starts.map(call => call.tab.id), [1, 1, 2]);
});
test('continuous scans close offer errors before and after F8 acknowledgement', async () => {
  const f = fixture(3); f.setState(2, { ok: true, offerUnavailable: true, subscribeReady: false });
  await f.start(); await f.resume();
  assert.deepEqual(f.calls.removes, [2]);
  assert.deepEqual((await f.active()).tabIds, [1, 3]);
  f.setState(3, { ok: true, offerUnavailable: false, subscribeReady: false });
  f.advance(5000); await f.resume();
  f.setState(3, { ok: true, offerUnavailable: true, subscribeReady: false });
  f.advance(5000); await f.resume();
  assert.ok(f.calls.removes.includes(3));
  assert.equal(f.tabs.has(1), true);
});
test('ready subscribe controls remain open and are reported once', async () => {
  const f = fixture(1); f.setState(1, { ok: true, offerUnavailable: false,
    subscribeReady: true, autofillRunning: true, waitingForResult: false });
  await f.start(); await f.resume(); f.advance(5000); await f.resume();
  assert.equal(f.tabs.has(1), true);
  assert.equal(f.calls.removes.length, 0);
  assert.equal(f.calls.reports.filter(([text]) => /สมัครใช้งาน/.test(text)).length, 1);
});
test('success URL wins immediately, preserves its tab and closes all other target tabs', async () => {
  const f = fixture(4); await f.start(); await f.resume();
  f.tabs.set(3, { ...f.tabs.get(3), url: 'https://chatgpt.com/payments/success?session=fixture' });
  await f.resume();
  assert.equal(await f.active(), null);
  assert.deepEqual(Array.from(f.tabs.keys()), [3]);
  assert.deepEqual(f.calls.removes.sort((a, b) => a - b), [1, 2, 4]);
  assert.ok(f.calls.reports.some(([text, type]) => type === 'done' && /thành công/.test(text)));
});
test('lookalike and non-https success URLs cannot win', async () => {
  const f = fixture(2); await f.start(); await f.resume();
  for (const value of [
    'http://chatgpt.com/payments/success?x=1',
    'https://chatgpt.com.evil.test/payments/success?x=1',
    'https://user@chatgpt.com/payments/success?x=1',
    'https://chatgpt.com:444/payments/success?x=1',
    'https://chatgpt.com/payments/successful?x=1'
  ]) {
    assert.equal(f.factory.isSuccessUrl(value), false, value);
  }
  assert.equal(f.factory.isSuccessUrl('https://chatgpt.com/payments/success?x=1'), true);
  assert.ok(await f.active());
  await f.cancel();
});
test('worker restart preserves acknowledged tabs and resumes the five-second scan', async () => {
  const f = fixture(2); await f.start(); await f.resume();
  assert.deepEqual((await f.active()).acknowledged, [1]);
  f.restart(); f.alarms.clear(); f.advance(5000); await f.resume();
  assert.deepEqual(f.calls.starts.map(call => call.tab.id), [1, 2]);
  assert.ok(f.alarms.has(f.factory.ALARM_NAME));
});
test('Stop cancels all active tabs and prevents future dispatches', async () => {
  const f = fixture(3); await f.start(); await f.resume();
  assert.equal((await f.cancel()).code, 'cancelled');
  const count = f.calls.starts.length;
  f.advance(60000); await f.resume();
  assert.equal(f.calls.starts.length, count);
  assert.equal(await f.active(), null);
  assert.equal(f.alarms.size, 0);
});
test('only checkout tabs present at activation are owned by the workflow', async () => {
  const f = fixture(2);
  f.tabs.set(9, { id: 9, windowId: 7, index: 9, url: 'https://example.test/', status: 'complete' });
  f.tabs.set(10, { id: 10, windowId: 7, index: 10, url: 'https://chatgpt.com/payments/successful', status: 'complete' });
  await f.start();
  assert.deepEqual((await f.active()).tabIds, [1, 2]);
  assert.equal((await f.cancel(9)).code, 'wrong_tab');
  await f.cancel();
});
test('runtime wiring invokes the same captured F8 path and packages the coordinator', () => {
  const background = fs.readFileSync(path.resolve(__dirname, '..', 'background.js'), 'utf8');
  const build = fs.readFileSync(path.resolve(__dirname, '..', 'build-extension.ps1'), 'utf8');
  const sync = fs.readFileSync(path.resolve(__dirname, '..', 'sync-gologin-extension.ps1'), 'utf8');
  const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'manifest.json'), 'utf8'));
  assert.match(background, /startTab:\s*\(tab, options\)\s*=>\s*startWithOaicsCapture\(tab, options, true\)/);
  assert.match(background, /'multi-tab-f8-background\.js'/);
  assert.match(build, /'multi-tab-f8-background\.js'/);
  assert.match(sync, /'multi-tab-f8-background\.js'/);
  assert.equal(Object.values(manifest.commands).filter(command => command.suggested_key).length, 4);
  assert.match(fs.readFileSync(path.resolve(__dirname, '..', 'content.js'), 'utf8'), /Digit5[\s\S]*?SAF_MULTI_F8_START/);
});
test('F8 readiness, not a visually enabled button, owns the active submit tab until result', async () => {
  const f = fixture(3); await f.start(); await f.resume();
  f.advance(5000); await f.resume();
  f.advance(5000); await f.resume();
  const run = await f.active();
  const token2 = '22222222-2222-4222-8222-222222222222';
  const token1 = '11111111-1111-4111-8111-111111111111';
  // Tab 2 says its button looks ready, but only tab 1 reaches F8's pre-click boundary.
  f.setState(2, { ok: true, subscribeReady: true, autofillRunning: true });
  assert.equal((await f.submit('SAF_MULTI_F8_SUBMIT_READY', 1, run.sessionIds['1'], token1)).granted, true);
  assert.equal((await f.submit('SAF_MULTI_F8_SUBMIT_READY', 2, run.sessionIds['2'], token2)).granted, false);
  assert.equal((await f.active()).submitLease.tabId, 1);
  await f.resume();
  assert.equal(f.calls.activations.at(-1), 1, 'the current submit lease stays active');
  await f.submit('SAF_MULTI_F8_SUBMIT_DISPATCHED', 1, run.sessionIds['1'], token1);
  await f.resume();
  assert.equal(f.calls.activations.at(-1), 1, 'waiting for result keeps tab 1 active');
  await f.submit('SAF_MULTI_F8_SUBMIT_RESULT', 1, run.sessionIds['1'], token1, { status: 'error' });
  assert.equal((await f.active()).submitLease.tabId, 2);
  assert.equal(f.calls.activations.at(-1), 2);
  await f.cancel();
});
test('ready tabs queue in arrival order and a rerender releases the turn without a click', async () => {
  const f = fixture(2); await f.start(); await f.resume();
  f.advance(5000); await f.resume();
  const run = await f.active();
  const first = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const second = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  await f.submit('SAF_MULTI_F8_SUBMIT_READY', 2, run.sessionIds['2'], second);
  await f.submit('SAF_MULTI_F8_SUBMIT_READY', 1, run.sessionIds['1'], first);
  assert.equal((await f.active()).submitLease.tabId, 2);
  await f.submit('SAF_MULTI_F8_SUBMIT_ABORT', 2, run.sessionIds['2'], second, { reason: 'rerendered' });
  assert.equal((await f.active()).submitLease.tabId, 1);
  assert.equal(f.calls.messages.some(call => call.message.action === 'SAF_MULTI_F8_SUBMIT_GRANT'
    && call.id === 1), true);
  await f.cancel();
});
test('before F8 requests submit, ready-looking tabs are prioritized but never treated as granted', async () => {
  const f = fixture(3); await f.start(); await f.resume();
  f.advance(5000); await f.resume(); f.advance(5000); await f.resume();
  f.setState(1, { ok: true, autofillRunning: true, subscribeReady: false, waitingForResult: false });
  f.setState(2, { ok: true, autofillRunning: true, subscribeReady: true, waitingForResult: false });
  f.setState(3, { ok: true, autofillRunning: true, subscribeReady: false, waitingForResult: false });
  f.advance(5000); await f.resume();
  assert.equal(f.calls.activations.at(-1), 2);
  assert.equal((await f.active()).submitLease, null);
  assert.deepEqual((await f.active()).readyQueue, []);
});
test('an acknowledged F8 that stops before submit is automatically started again', async () => {
  const f = fixture(1); await f.start(); await f.resume();
  assert.deepEqual((await f.active()).acknowledged, [1]);
  f.setState(1, { ok: true, autofillRunning: false, waitingForResult: false,
    subscribeReady: true, offerUnavailable: false });
  f.advance(5000); await f.resume();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.calls.starts.length, 2);
  assert.notEqual(f.calls.starts[0].options.sessionId, f.calls.starts[1].options.sessionId);
  assert.ok(f.calls.reports.some(([text]) => /đã dừng trước khi có kết quả/.test(text)));
  await f.cancel();
});
test('an orphaned granted turn recovers after grace and grants the next ready tab', async () => {
  const f = fixture(2); await f.start(); await f.resume();
  f.advance(5000); await f.resume();
  const run = await f.active();
  const first = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const second = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  await f.submit('SAF_MULTI_F8_SUBMIT_READY', 1, run.sessionIds['1'], first);
  await f.submit('SAF_MULTI_F8_SUBMIT_READY', 2, run.sessionIds['2'], second);
  f.setState(1, { ok: true, autofillRunning: false, waitingForResult: false });
  f.advance(f.factory.LEASE_RECOVERY_MS);
  await f.resume();
  assert.equal((await f.active()).submitLease.tabId, 2);
  assert.ok(f.calls.reports.some(([text]) => /Lượt submit cũ/.test(text)));
  await f.cancel();
});
test('activation includes ChatGPT cs_live checkouts and starts without a manual resume', async () => {
  const f = fixture(1);
  f.tabs.get(1).url = 'https://chatgpt.com/checkout/openai_llc/cs_live_fixture';
  assert.equal((await f.start()).ok, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.calls.starts.length, 1);
  assert.deepEqual(f.calls.activations, [1]);
});
test('a slow F8 handoff does not block monitoring or Stop', async () => {
  const f = fixture(2);
  let release;
  f.setStartGate(new Promise(resolve => { release = resolve; }));
  await f.start();
  await new Promise(resolve => setImmediate(resolve));
  f.setState(2, { ok: true, offerUnavailable: true });
  await f.resume();
  assert.deepEqual(f.calls.removes, [2]);
  assert.equal((await f.cancel()).code, 'cancelled');
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(await f.active(), null);
  assert.equal(f.calls.starts.length, 1);
});
test('a suspended old release re-probes its acknowledgements and restarts dispatch', async () => {
  const f = fixture(2);
  f.stored[f.factory.STORAGE_KEY] = { id: 'old-release', version: 1, anchorTabId: 1,
    tabIds: [1, 2], acknowledged: [1, 2], sessionIds: { '1': 'old-session' }, attempts: {}, readyTabs: {},
    phase: 'MONITOR', nextDispatchAt: 999999 };
  await f.resume();
  assert.equal((await f.active()).version, 2);
  assert.equal(f.calls.starts.length, 1);
  assert.notEqual(f.calls.starts[0].options.sessionId, 'old-session');
});
