'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');

const root = path.resolve(__dirname, '..');
const source = name => fs.readFileSync(path.join(root, name), 'utf8');

function event() {
  const listeners = [];
  return { addListener(fn) { listeners.push(fn); }, listeners };
}

function fixture(options = {}) {
  const messages = event();
  const commands = event();
  const updated = event();
  const removed = event();
  const tabs = new Map([
    [11, { id: 11, url: 'https://chatgpt.com/', status: 'complete' }],
    [12, { id: 12, url: 'https://chatgpt.com/', status: 'complete' }]
  ]);
  function storage(initial = {}) {
    const data = { ...initial };
    return {
      data,
      async get(keys) {
        if (keys == null) return { ...data };
        return Object.fromEntries((Array.isArray(keys) ? keys : [keys])
          .filter(key => Object.hasOwn(data, key)).map(key => [key, data[key]]));
      },
      async set(values) { Object.assign(data, JSON.parse(JSON.stringify(values))); },
      async remove(keys) { for (const key of Array.isArray(keys) ? keys : [keys]) delete data[key]; }
    };
  }
  const session = storage(options.sessionData);
  const local = storage();
  const state = { plusRun: options.plusRun || null, plusStarts: [], tabUpdates: [], status: [] };
  const chrome = {
    runtime: {
      id: 'fixture-extension', onMessage: messages,
      async sendMessage(message) { state.status.push(message); return { ok: true }; }
    },
    storage: { session, local },
    tabs: {
      onUpdated: updated, onRemoved: removed,
      async query() { return [tabs.get(11)]; },
      async get(id) {
        if (!tabs.has(id)) throw new Error('tab closed');
        return { ...tabs.get(id) };
      },
      async update(id, changes) {
        if (options.gradedNavigationGate) await options.gradedNavigationGate;
        const tab = { ...tabs.get(id), ...changes, status: 'complete' };
        tabs.set(id, tab);
        state.tabUpdates.push({ id, ...changes });
        return { ...tab };
      },
      async sendMessage() { return { ok: true }; }
    },
    commands: { onCommand: commands },
    scripting: { async executeScript() { return []; } }
  };
  const plus = {
    STORAGE_KEY: '_safPlusCheckoutWorkflow',
    getActiveRun: () => state.plusRun,
    async start(tab) {
      state.plusStarts.push(tab.id);
      if (options.plusStartGate) await options.plusStartGate;
      state.plusRun = { id: 'plus-fixture', tabId: tab.id };
      return { ok: true, code: 'plus_started' };
    },
    async handleTabUpdated() {},
    async handleTabRemoved() {},
    async handleRuntimeMessage() { return { ok: true }; },
    async clickGradedOffer() { return { ok: true }; }
  };
  const context = vm.createContext({
    chrome, console, URL, crypto: webcrypto, setTimeout, clearTimeout,
    __SAF_PLUS_CHECKOUT_BACKGROUND__: plus
  });
  for (const file of ['checkout-grade.js', 'graded-checkout-background.js', 'background.js']) {
    vm.runInContext(source(file), context, { filename: file });
  }
  const send = (action, tabId) => new Promise((resolve, reject) => {
    const sender = { id: chrome.runtime.id, tab: tabs.get(tabId), frameId: 0 };
    const handled = messages.listeners[0]({ action, source: 'test' }, sender, resolve);
    if (handled !== true) reject(new Error('message was not handled asynchronously'));
  });
  const command = (name, tabId) => commands.listeners[0](name, tabs.get(tabId));
  return { state, session, tabs, send, command };
}

test('Ctrl+Shift+8 starts on another tab while Ctrl+Shift+9 is active', async () => {
  const f = fixture();
  assert.equal((await f.send('SAF_GRADED_START', 11)).ok, true);
  const result = await f.send('SAF_PLUS_CHECKOUT_FROM_SHORTCUT', 12);
  assert.equal(result.ok, true);
  assert.deepEqual(f.state.plusStarts, [12]);
  assert.equal(f.session.data._safGradedCheckoutWorkflow.tabId, 11);
});

test('Ctrl+Shift+8 remains blocked from taking over the tab used by Ctrl+Shift+9', async () => {
  const f = fixture();
  assert.equal((await f.send('SAF_GRADED_START', 11)).ok, true);
  const result = await f.send('SAF_PLUS_CHECKOUT_FROM_SHORTCUT', 11);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'graded_workflow_running');
  assert.deepEqual(f.state.plusStarts, []);
});

test('Ctrl+Shift+9 starts on another tab while Ctrl+Shift+8 is active', async () => {
  const f = fixture({ plusRun: { id: 'plus-fixture', tabId: 11 } });
  const result = await f.send('SAF_GRADED_START', 12);
  assert.equal(result.ok, true);
  assert.equal(f.session.data._safGradedCheckoutWorkflow.tabId, 12);
});

test('Ctrl+Shift+9 remains blocked on the tab used by Ctrl+Shift+8', async () => {
  const f = fixture({ plusRun: { id: 'plus-fixture', tabId: 11 } });
  const result = await f.send('SAF_GRADED_START', 11);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'other_workflow_running');
  assert.equal(f.session.data._safGradedCheckoutWorkflow, undefined);
});

test('a recovered Ctrl+Shift+8 lock only blocks its own tab', async () => {
  const f = fixture({ sessionData: {
    _safPlusCheckoutWorkflow: { id: 'recovered-plus', tabId: 11 }
  } });
  const result = await f.send('SAF_GRADED_START', 12);
  assert.equal(result.ok, true);
  assert.equal(f.session.data._safGradedCheckoutWorkflow.tabId, 12);
});

test('starting Ctrl+Shift+8 in one tab does not prevent Ctrl+Shift+9 from starting in another', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const f = fixture({ plusStartGate: gate });
  const plus = f.send('SAF_PLUS_CHECKOUT_FROM_SHORTCUT', 11);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.state.plusStarts, [11]);
  const graded = await f.send('SAF_GRADED_START', 12);
  assert.equal(graded.ok, true);
  release();
  assert.equal((await plus).ok, true);
  assert.equal(f.session.data._safGradedCheckoutWorkflow.tabId, 12);
});

test('simultaneous different workflows cannot start on the same tab', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const f = fixture({ plusStartGate: gate });
  const plus = f.send('SAF_PLUS_CHECKOUT_FROM_SHORTCUT', 11);
  await new Promise(resolve => setImmediate(resolve));
  const graded = await f.send('SAF_GRADED_START', 11);
  assert.equal(graded.ok, false);
  assert.equal(graded.code, 'other_workflow_starting');
  release();
  assert.equal((await plus).ok, true);
});

test('starting Ctrl+Shift+9 in one tab does not prevent Ctrl+Shift+8 from starting in another', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const f = fixture({ gradedNavigationGate: gate });
  const graded = f.send('SAF_GRADED_START', 11);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.session.data._safGradedCheckoutWorkflow.tabId, 11);
  const plus = await f.send('SAF_PLUS_CHECKOUT_FROM_SHORTCUT', 12);
  assert.equal(plus.ok, true);
  assert.deepEqual(f.state.plusStarts, [12]);
  release();
  assert.equal((await graded).ok, true);
});

test('starting Ctrl+Shift+9 blocks a concurrent Ctrl+Shift+8 on its own tab', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const f = fixture({ gradedNavigationGate: gate });
  const graded = f.send('SAF_GRADED_START', 11);
  await new Promise(resolve => setImmediate(resolve));
  const plus = await f.send('SAF_PLUS_CHECKOUT_FROM_SHORTCUT', 11);
  assert.equal(plus.code, 'other_workflow_starting');
  assert.deepEqual(f.state.plusStarts, []);
  release();
  assert.equal((await graded).ok, true);
});

test('the browser shortcut command for Ctrl+Shift+8 uses the same per-tab rule', async () => {
  const f = fixture();
  assert.equal((await f.send('SAF_GRADED_START', 11)).ok, true);
  f.command('saf-start', 12);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.state.plusStarts, [12]);
  assert.equal(f.session.data._safGradedCheckoutWorkflow.tabId, 11);
});

test('duplicate command and content triggers do not start Ctrl+Shift+9 twice', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const f = fixture({ gradedNavigationGate: gate });
  f.command('saf-graded-checkout', 11);
  await new Promise(resolve => setImmediate(resolve));
  const duplicate = await f.send('SAF_GRADED_START', 11);
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.code, 'already_starting');
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.state.tabUpdates.length, 1);
});
