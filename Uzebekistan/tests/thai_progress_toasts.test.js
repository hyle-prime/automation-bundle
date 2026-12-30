'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { randomUUID } = require('node:crypto');
const api = require('../thai-address-client.js');
const { createHarness } = require('./content_submit.test.js');
const source = fs.readFileSync(require.resolve('../background.js'), 'utf8');
const start = source.indexOf('function notifyThaiAddressProgress(');
const end = source.indexOf('\nconst THAI_ADDRESS_CLIENT', start);
assert.ok(start >= 0 && end > start);
function area() {
  const data = {};
  return { data,
    async get(key) { return { [key]: structuredClone(data[key]) }; },
    async set(value) { Object.assign(data, structuredClone(value)); },
    async remove(key) { delete data[key]; }
  };
}
function fixture(options = {}) {
  const storage = area(), tabStorage = area(), events = [], messages = [], statuses = [], requests = [];
  const context = vm.createContext({
    chrome: { tabs: { sendMessage(tabId, message, target) {
      messages.push({ tabId, ...structuredClone(message), target: structuredClone(target) });
      return options.deliver ? options.deliver() : Promise.resolve({ ok: true });
    } } },
    sendStatus(text, type, owner) {
      statuses.push({ text, type, ...structuredClone(owner) });
      return Promise.resolve();
    }
  });
  vm.runInContext(source.slice(start, end), context);
  const dependencies = {
    storage, tabStorage, uuid: randomUUID,
    async fetchGeo() {
      if (options.geoError) throw new Error('offline');
      return options.geo || { success: true, country: 'Thailand', country_code: 'TH', region: 'Bangkok' };
    },
    async send(request) {
      requests.push(request);
      if (options.nativeGate) await options.nativeGate;
      if (options.nativeError) throw new Error('native unavailable');
      return { ok: true, requestId: options.tamper ? randomUUID() : request.requestId,
        profileKey: request.profileKey, requestedCountry: request.country,
        requestedCountryCode: request.countryCode, requestedRegion: request.region,
        selectionMode: request.selectionMode, country: 'Thailand', countryCode: 'TH',
        region: 'Bangkok', provinceCode: '10', provinceTh: 'กรุงเทพมหานคร',
        recordId: 'record-' + requests.length,
        billingText: 'Name\nกรุงเทพมหานคร\nDistrict\nRoad\nUnit\n10100',
        resolvedMode: options.fallback || request.selectionMode === 'any' ? 'any' : 'matched'
      };
    },
    onProgress(event) {
      events.push(structuredClone(event));
      assert.equal(tabStorage.data[api.TAB_PREFIX + event.tabId].phase,
        event.stage === 'geo' ? 'pending' : 'ready');
      if (options.observe) options.observe(event);
      context.notifyThaiAddressProgress(event);
    }
  };
  return { storage, tabStorage, events, messages, statuses, requests, dependencies, client: api.create(dependencies) };
}
test('API success is shown before native allocation completes, then a separate matched-data success', async () => {
  let release, observed;
  const nativeGate = new Promise(resolve => { release = resolve; });
  const geoShown = new Promise(resolve => { observed = resolve; });
  const f = fixture({ nativeGate, observe: event => { if (event.stage === 'geo') observed(); } });
  const pending = f.client.prepareTab(15, 'run-15');
  await geoShown;
  assert.equal(f.messages.length, 1);
  assert.match(f.messages[0].text, /Đã đọc vùng ChatGPT.*Thailand.*Bangkok/);
  assert.equal(f.messages[0].variant, 'success');
  release();
  await pending;
  assert.deepEqual(f.events.map(event => event.stage), ['geo', 'address']);
  assert.equal(f.messages.length, 2);
  assert.match(f.messages[1].text, /Đã lấy bộ dữ liệu phù hợp.*Thailand.*Bangkok/);
  assert.equal(f.messages[1].variant, 'success');
  assert.equal(f.messages[1].type, 'done');
  assert.notEqual(f.messages[0].eventId, f.messages[1].eventId);
  for (const message of f.messages) {
    assert.equal(message.tabId, 15);
    assert.equal(message.sessionId, 'run-15');
    assert.deepEqual(message.target, { frameId: 0 });
    assert.equal('billingText' in message, false);
  }
  assert.match(f.statuses[1].text, /record-1/);
  assert.ok(f.statuses.every(item => item.source === 'ctrl-shift-f8'));
  assert.equal(f.statuses[1].tabId, undefined, 'history must not dispatch another toast');
});

test('duplicate activation and repeated next-data reads do not repeat initial milestones', async () => {
  const f = fixture();
  await Promise.all(Array.from({ length: 8 }, () => f.client.prepareTab(15, 'same')));
  await f.client.initialForTab(15);
  await f.client.nextForTab(15, 'same', 1);
  assert.equal(f.messages.length, 2);
  assert.equal(f.requests.length, 2);
});

test('parallel tabs and a new run retain separate notification owners and event IDs', async () => {
  const f = fixture();
  await Promise.all([f.client.prepareTab(1, 'one'), f.client.prepareTab(2, 'two')]);
  await f.client.prepareTab(1, 'three');
  assert.equal(f.messages.length, 6);
  assert.equal(new Set(f.messages.map(message => message.eventId)).size, 6);
  for (const message of f.messages) assert.equal(message.tabId, message.sessionId === 'two' ? 2 : 1);
});

test('API failure warns without a green API success and labels the fallback allocation', async () => {
  for (const options of [{ geoError: true }, { geo: { success: false } },
    { geo: { success: true, country: 'Thailand', country_code: 'TH' } }]) {
    const f = fixture(options);
    await f.client.prepareTab(1, 'fallback');
    assert.equal(f.messages.length, 2);
    assert.equal(f.messages[0].type, 'running');
    assert.equal(f.messages[0].variant, null);
    assert.match(f.messages[0].text, /chưa cung cấp đủ/);
    assert.match(f.messages[1].text, /dữ liệu dự phòng/);
    assert.doesNotMatch(f.messages[1].text, /phù hợp/);
  }
});

test('successful API lookup with an unmatched location labels native fallback honestly', async () => {
  const f = fixture({ fallback: true });
  await f.client.prepareTab(1, 'unmatched');
  assert.match(f.messages[0].text, /Đã đọc vùng ChatGPT/);
  assert.match(f.messages[1].text, /dữ liệu dự phòng/);
});

test('native failure or mismatched receipt never emits address success', async () => {
  for (const options of [{ nativeError: true }, { tamper: true }]) {
    const f = fixture(options);
    await assert.rejects(f.client.prepareTab(1, 'failed'));
    assert.equal(f.messages.length, 1);
    assert.equal(f.events[0].stage, 'geo');
  }
});

test('a failed ready-state write never announces that the data is ready', async () => {
  const f = fixture();
  const save = f.tabStorage.set;
  f.tabStorage.set = async value => {
    if (Object.values(value).some(item => item?.phase === 'ready')) throw new Error('ready write failed');
    await save(value);
  };
  await assert.rejects(f.client.prepareTab(1, 'write-failed'), /ready write failed/);
  assert.equal(f.messages.length, 1);
  assert.equal(f.tabStorage.data[api.TAB_PREFIX + 1].phase, 'pending');
});

test('retry after a ready-state write failure emits only the newly confirmed data milestone', async () => {
  const f = fixture();
  const save = f.tabStorage.set;
  f.tabStorage.set = async value => {
    if (Object.values(value).some(item => item?.phase === 'ready')) throw new Error('ready write failed');
    await save(value);
  };
  await assert.rejects(f.client.prepareTab(1, 'retry'));
  f.tabStorage.set = save;
  const result = await api.create(f.dependencies).prepareTab(1, 'retry');
  assert.equal(result.recordId, 'record-1');
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.events.map(event => event.stage), ['geo', 'address']);
});

test('notification callbacks that throw, reject or never acknowledge cannot block allocation', async () => {
  for (const onProgress of [
    () => { throw new Error('UI unavailable'); },
    () => Promise.reject(new Error('UI disconnected')),
    () => new Promise(() => {})
  ]) {
    const f = fixture();
    const client = api.create({ ...f.dependencies, onProgress });
    assert.equal((await client.prepareTab(1, 'ui-failure')).recordId, 'record-1');
  }
});

test('a missing or unresponsive tab receiver cannot block progress or history', async () => {
  for (const deliver of [
    () => { throw new Error('tab closed'); },
    () => Promise.reject(new Error('no receiver')),
    () => new Promise(() => {})
  ]) {
    const f = fixture({ deliver });
    assert.equal((await f.client.prepareTab(1, 'ui-failure')).recordId, 'record-1');
    assert.equal(f.statuses.length, 2);
  }
});

test('observer mutation cannot change the saved geo or returned billing record', async () => {
  const f = fixture({ observe: event => {
    event.geo.region = 'Changed by observer';
    if (event.result) event.result.recordId = 'Changed by observer';
  } });
  const result = await f.client.prepareTab(1, 'immutable-source');
  assert.equal(f.requests[0].region, 'Bangkok');
  assert.equal(result.recordId, 'record-1');
  assert.equal(f.tabStorage.data[api.TAB_PREFIX + 1].geo.region, 'Bangkok');
});

test('green milestone notices use the top shadow-root stack and survive ordinary status bursts', () => {
  const expiry = [];
  const h = createHarness({
    deferTimeout: (_callback, delay) => delay >= 4000,
    onTimeout: (callback, delay) => { if (delay === 6000) expiry.push(callback); }
  });
  let ping;
  h.calls.runtimeListeners[0]({ action: 'PING' }, {}, result => { ping = result; });
  assert.equal(ping.pong, true);
  for (const stage of ['geo', 'address']) {
    let reply;
    h.calls.runtimeListeners[0]({
      action: 'SAF_SHOW_TOAST', eventId: 'thai:1:run:' + stage,
      text: stage === 'geo' ? 'Đã đọc vùng ChatGPT' : 'Đã lấy bộ dữ liệu phù hợp',
      type: 'done', variant: 'success'
    }, {}, result => { reply = result; });
    assert.equal(reply.ok, true);
  }
  const host = h.document.documentElement.children.find(element => element.id === 'saf-profile-toast-host');
  const style = host.shadowRoot.children.find(element => element.tagName === 'STYLE').textContent;
  const stack = host.shadowRoot.children.find(element => element.className === 'saf-toast-stack');
  assert.match(style, /top: 16px/);
  assert.match(style, /data-variant="success"[\s\S]*?background: #dcfce7/);
  assert.match(host.style.cssText, /pointer-events:none/);
  const milestones = [...stack.children];
  assert.equal(milestones.length, 2);
  for (const toast of milestones) {
    assert.equal(toast.dataset.variant, 'success');
    assert.equal(toast.getAttribute('role'), 'status');
  }
  const error = h.api.showProfileToast('Important error', 'error');
  for (let i = 0; i < 10; i++) h.api.showProfileToast('Ordinary status ' + i, 'running');
  assert.equal(error.toast.isConnected, true);
  assert.equal(stack.children.length, 4);
  assert.ok(milestones.every(toast => toast.isConnected));
  const duplicate = h.api.showProfileToast('Duplicate', 'done', { eventId: 'thai:1:run:geo', variant: 'success' });
  assert.equal(duplicate.reason, 'duplicate');
  assert.equal(expiry.length, 2);
  expiry[0]();
  assert.equal(milestones[0].isConnected, false);
  assert.equal(milestones[1].isConnected, true);
  expiry[1]();
  assert.equal(milestones[1].isConnected, false);
});

test('success presentation is temporary, text-safe and never applied to errors', () => {
  const { api: ui } = createHarness();
  const text = '<img src=x onerror=alert(1)>';
  const success = ui.showProfileToast(text, 'done', { variant: 'success' });
  assert.equal(success.durationMs, 6000);
  assert.equal(success.toast.textContent, text);
  assert.equal(success.toast.children.length, 0);
  const error = ui.showProfileToast('Error', 'error', { variant: 'success' });
  assert.equal(error.toast.dataset.variant, undefined);
  assert.equal(error.toast.getAttribute('role'), 'alert');
  const { api: ordinaryUi } = createHarness();
  const oldest = ordinaryUi.showProfileToast('Old error', 'error', { durationMs: 0 });
  for (let i = 0; i < 4; i++) ordinaryUi.showProfileToast('Status ' + i, 'running', { durationMs: 0 });
  assert.equal(oldest.toast.isConnected, false, 'ordinary toast stacks keep their original FIFO policy');
});
