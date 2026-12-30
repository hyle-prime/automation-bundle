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
  const calls = { native: [], requests: [], geo: [], injections: [], accepted: [], active: [], messages: [], probes: [], reports: [] };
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
        calls.accepted.push({ tabId: tab.id, sessionId, billing: clone(_billing), options: clone(safeOptions) });
        window.__stripeAutoFillRunning = true;
        window.__safAutoFillSessionId = sessionId;
        return options.noAck ? 'not-ready' : (options.dispatchCode || 'started');
      }
    };
    window.top = window;
    if (!options.withoutRegionObserver) window.__SAF_CHATGPT_REGION_V1__ = {
      read: () => options.geoSnapshot || { state: 'ready', country: 'TH',
        region: options.regions?.[tab.id] || 'Bangkok', region_code: '10' }
    };
    pages.set(tab.id, vm.createContext({ window, location: new URL(tab.url), setTimeout, clearTimeout }));
  }
  const messages = event(), commands = event();
  const local = storage(), session = storage(), alarms = new Map();
  const chrome = {
    runtime: { id: 'fixture-extension', onMessage: messages, onInstalled: event(), onStartup: event(),
      async sendMessage(message) { calls.reports.push(clone(message)); return { ok: true }; },
      sendNativeMessage(_host, message, callback) {
        calls.native.push(message.action);
        if (message.action === 'consumeThaiAddress') {
          calls.requests.push(clone(message));
          const respond = () => callback(options.nativeFailure ? { ok: false, error: 'fixture store unavailable' } : {
            ok: true, requestId: message.requestId, profileKey: message.profileKey,
            requestedCountry: message.country, requestedCountryCode: message.countryCode,
            requestedRegion: message.region, selectionMode: message.selectionMode,
            country: 'Thailand', countryCode: 'TH', region: 'Bangkok',
            provinceCode: '10', provinceTh: 'กรุงเทพมหานคร', recordId: 'record-' + message.requestId,
            billingText: 'User ' + message.requestId + '\nกรุงเทพมหานคร\nDistrict\nRoad\nUnit\n10100',
            resolvedMode: message.selectionMode === 'geo' ? 'matched' : 'any', remainingEntries: 5
          });
          if (options.nativeGate) options.nativeGate.then(respond);
          else respond();
        } else if (message.action === 'consumeUzbekistan') {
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
      if (details.files) {
        calls.injections.push(clone(details));
        if (details.files.includes('content.js')) await options.onContentInjection?.(details);
        return [];
      }
      calls.probes.push({ tabId: details.target.tabId, func: details.func?.name || 'trigger' });
      if (details.func?.name === 'readChatgptRegionFromDocument') {
        assert.equal(details.world, 'MAIN');
        assert.deepEqual(clone(details.target.frameIds), [0]);
        calls.geo.push(details.target.tabId);
      }
      const page = pages.get(details.target.tabId);
      page.testArgs = details.args || [];
      return [{ frameId: 0, result: await vm.runInContext('(' + details.func.toString() + ')(...testArgs)', page) }];
    } },
    alarms: { async get(key) { return alarms.get(key); }, async create(key, value) { alarms.set(key, value); },
      async clear(key) { alarms.delete(key); }, onAlarm: event() },
    commands: { onCommand: commands },
    webNavigation: { onErrorOccurred: event(), async getAllFrames() { return []; } },
    action: { async setBadgeText() {}, async setBadgeBackgroundColor() {} },
    windows: { async remove() { throw new Error('must not close fixture profile'); } }
  };
  const context = vm.createContext({
    chrome, URL, AbortController, console: { info() {}, log() {}, warn() {}, error() {} }, crypto: webcrypto,
    async fetch() { throw new Error('External geolocation must not be called'); },
    Date: class extends Date { static now() { return now; } },
    __SAF_ENABLE_TEST_HOOKS__: true,
    setTimeout() { return ++timerId; }, clearTimeout() {}
  });
  vm.runInContext(options.moduleSource || read('multi-tab-f8-background.js'), context);
  if (!options.withoutThaiClient) vm.runInContext(read('thai-address-client.js'), context);
  vm.runInContext(read('background.js'), context);
  const workflow = context.__SAF_TEST_HOOKS__.MULTI_TAB_F8_BACKGROUND;
  const sendStart = () => new Promise(resolve => messages.listeners[0]({
    action: 'SAF_MULTI_F8_START'
  }, { id: chrome.runtime.id, tab: tabs.get(11), frameId: 0 }, resolve));
  const sendShortcut = (tabId = 11, sessionId = 'f8-fixture', hotkey = 'Ctrl+Shift+F8') =>
    new Promise(resolve => messages.listeners[0]({
      action: 'SAF_START_FROM_SHORTCUT', hotkey, sessionId, source: 'content-keydown'
    }, { id: chrome.runtime.id, tab: tabs.get(tabId), frameId: 0 }, resolve));
  const sendCommand = (command, tabId = 11) => commands.listeners[0](command, tabs.get(tabId));
  return { workflow, local, session, calls, sendStart, sendShortcut, sendCommand, advance(ms) { now += ms; },
    async settle() { await new Promise(resolve => setImmediate(resolve)); } };
}
if (require.main === module) {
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
  assert.equal(f.calls.native.filter(action => action === 'consumeThaiAddress').length, 1);
  assert.equal(f.calls.geo.length, 1);
  assert.equal(f.calls.messages.some(call => call.message.action === 'SAF_MULTI_F8_INSPECT'), false);
  assert.equal(f.local.data._pendingCommand, undefined, 'multi-tab handoff must not publish a shared pending start');
  f.advance(5000); await f.workflow.resume(); await f.settle();
  assert.deepEqual(f.calls.accepted.map(call => call.tabId), [11, 12]);
  assert.equal(f.calls.geo.length, 2);
  assert.equal(f.calls.requests.length, 2);
  assert.notEqual(f.calls.accepted[0].billing.fullName, f.calls.accepted[1].billing.fullName);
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
}
module.exports = { fixture };
