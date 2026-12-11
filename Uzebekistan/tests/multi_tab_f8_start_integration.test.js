'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
function event() { const listeners = []; return { listeners, addListener(fn) { listeners.push(fn); } }; }
function storage() {
  const data = {};
  return { data, async get(keys) {
    if (keys == null) return clone(data);
    return Object.fromEntries((Array.isArray(keys) ? keys : [keys]).filter(key => Object.hasOwn(data, key)).map(key => [key, clone(data[key])]));
  }, async set(values) { Object.assign(data, clone(values)); }, async remove(keys) {
    for (const key of Array.isArray(keys) ? keys : [keys]) delete data[key];
  } };
}
function fixture(options = {}) {
  let now = 10000000;
  let timerId = 0;
  const calls = { native: [], accepted: [], active: [], messages: [], probes: [], reports: [] };
  const tabs = new Map([
    [11, { id: 11, windowId: 1, index: 0, status: 'complete', url: 'https://chatgpt.com/checkout/openai_llc/cs_live_fixture_one' }],
    [12, { id: 12, windowId: 1, index: 1, status: 'complete', url: 'https://chatgpt.com/checkout/openai_llc/cs_live_fixture_two' }]
  ]);
  const pages = new Map();
  for (const tab of tabs.values()) {
    const window = {
      __safMultiF8Inspect: () => ({ ok: true, offerUnavailable: false, subscribeReady: false,
        autofillRunning: Boolean(window.__stripeAutoFillRunning), addressReady: true,
        sessionId: window.__safAutoFillSessionId || null }),
      __safRunAutoFill: (_billing, _cards, _config, sessionId, safeOptions) => {
        calls.accepted.push({ tabId: tab.id, sessionId, options: clone(safeOptions) });
        window.__stripeAutoFillRunning = true;
        window.__safAutoFillSessionId = sessionId;
        return options.noAck ? 'not-ready' : (options.dispatchCode || 'started');
      }
    };
    pages.set(tab.id, vm.createContext({ window }));
  }
  const messages = event(), commands = event();
  const local = storage(), session = storage(), alarms = new Map();
  const chrome = {
    runtime: { id: 'fixture-extension', onMessage: messages, onInstalled: event(), onStartup: event(),
      async sendMessage(message) { calls.reports.push(clone(message)); return { ok: true }; },
      sendNativeMessage(_host, message, callback) {
        calls.native.push(message.action);
        if (message.action === 'consumeUzbekistan') {
          callback({ ok: true, country: 'Thailand', countryValue: 'Thailand',
            billingText: 'Test User\nBangkok\nBangkok\n1 Test Road\nUnit 2\n10100', remainingLines: 7, remainingEntries: 1 });
        } else callback({ ok: true, code: 'saved', identifier: message.identifier || '' });
      }
    },
    storage: { local, session },
    tabs: { onUpdated: event(), onRemoved: event(),
      async get(id) { if (!tabs.has(id)) throw new Error('closed'); return clone(tabs.get(id)); },
      async query() { return Array.from(tabs.values()).map(clone); },
      async update(id, changes) { calls.active.push(id); Object.assign(tabs.get(id), changes); return clone(tabs.get(id)); },
      async sendMessage(id, message) {
        calls.messages.push({ id, message: clone(message) });
        // Represents an old content script that never answers the new probe.
        if (message.action === 'SAF_MULTI_F8_INSPECT') return new Promise(() => {});
        return { ok: true };
      },
      async remove(id) { tabs.delete(id); }
    },
    scripting: { async executeScript(details) {
      if (details.files) return [];
      calls.probes.push({ tabId: details.target.tabId, func: details.func?.name || 'trigger' });
      const page = pages.get(details.target.tabId);
      page.testArgs = details.args || [];
      return [{ result: vm.runInContext('(' + details.func.toString() + ')(...testArgs)', page) }];
    } },
    alarms: { async get(key) { return alarms.get(key); }, async create(key, value) { alarms.set(key, value); },
      async clear(key) { alarms.delete(key); }, onAlarm: event() },
    commands: { onCommand: commands },
    webNavigation: { onErrorOccurred: event(), async getAllFrames() { return []; } },
    action: { async setBadgeText() {}, async setBadgeBackgroundColor() {} },
    windows: { async remove() { throw new Error('must not close fixture profile'); } }
  };
  const context = vm.createContext({
    chrome, URL, console: { info() {}, log() {}, warn() {}, error() {} }, crypto: webcrypto,
    Date: class extends Date { static now() { return now; } },
    __SAF_ENABLE_TEST_HOOKS__: true,
    setTimeout() { return ++timerId; }, clearTimeout() {}
  });
  vm.runInContext(options.moduleSource || read('multi-tab-f8-background.js'), context);
  vm.runInContext(read('background.js'), context);
  const workflow = context.__SAF_TEST_HOOKS__.MULTI_TAB_F8_BACKGROUND;
  const sendStart = () => new Promise(resolve => messages.listeners[0]({
    action: 'SAF_MULTI_F8_START'
  }, { id: chrome.runtime.id, tab: tabs.get(11), frameId: 0 }, resolve));
  return { workflow, local, session, calls, sendStart, advance(ms) { now += ms; },
    async settle() { await new Promise(resolve => setImmediate(resolve)); } };
}
test('actual background sends F8 to ChatGPT cs_live tabs even with an unresponsive message probe', { timeout: 3000 }, async () => {
  const f = fixture();
  const response = await f.sendStart();
  assert.equal(response.ok, true);
  assert.equal(response.tabCount, 2);
  await f.settle();
  assert.equal(f.calls.accepted.length, 1);
  assert.equal(f.calls.accepted[0].tabId, 11);
  assert.equal(f.calls.accepted[0].options.multiTab, true);
  assert.equal(f.calls.accepted[0].options.billingWholeField, true);
  assert.ok(f.calls.native.includes('consumeUzbekistan'));
  assert.equal(f.calls.messages.some(call => call.message.action === 'SAF_MULTI_F8_INSPECT'), false);
  assert.equal(f.local.data._pendingCommand, undefined, 'multi-tab handoff must not publish a shared pending start');
  f.advance(5000); await f.workflow.resume(); await f.settle();
  assert.deepEqual(f.calls.accepted.map(call => call.tabId), [11, 12]);
  assert.equal(new Set(f.calls.accepted.map(call => call.sessionId)).size, 2);
  assert.ok(f.calls.accepted.every(call => call.sessionId.length <= 60), 'each tab keeps a unique audit request-id prefix');
  assert.deepEqual((await f.workflow.getActive()).acknowledged, [11, 12]);
  await f.workflow.cancel(11);
});
test('actual background refuses a missing F8 acceptance and surfaces its error', { timeout: 3000 }, async () => {
  const f = fixture({ noAck: true });
  await f.sendStart(); await f.settle();
  assert.deepEqual((await f.workflow.getActive()).acknowledged, []);
  assert.ok(f.calls.reports.some(item => item.type === 'error' && /chưa xác nhận/.test(item.text || '')));
  await f.workflow.cancel(11);
});
test('actual background treats an idempotent session acknowledgement as accepted', { timeout: 3000 }, async () => {
  const f = fixture({ dispatchCode: 'already-accepted' });
  await f.sendStart(); await f.settle();
  const run = await f.workflow.getActive();
  assert.deepEqual(run.acknowledged, [11]);
  assert.equal(f.calls.messages.some(call => call.message.action === 'START_AUTOFILL'), false,
    'an already accepted multi-tab session must not fall back to another start message');
  await f.workflow.cancel(11);
});
module.exports = { fixture };
