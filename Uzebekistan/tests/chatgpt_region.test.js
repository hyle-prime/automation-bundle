'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const api = require('../thai-address-client.js');
const source = fs.readFileSync(require.resolve('../chatgpt-region-observer.js'), 'utf8');
const me = 'https://chatgpt.com/backend-api/me';
const clone = value => JSON.parse(JSON.stringify(value));
const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function response(body = { country: 'TH', region: 'Bangkok', region_code: '10' }, extra = {}) {
  return { status: 200, url: me, redirected: false, clone() { return { json: async () => body }; }, ...extra };
}
function fixture(url = 'https://chatgpt.com/checkout/openai_llc/test', options = {}) {
  const calls = [], events = {};
  const nativeFetch = function (...args) {
    const gate = deferred();
    calls.push({ args, owner: this, ...gate });
    return gate.promise;
  };
  const context = vm.createContext({ location: new URL(url), document: { baseURI: url }, URL, Request,
    fetch: nativeFetch, addEventListener(type, fn) { (events[type] ||= []).push(fn); }, setTimeout, clearTimeout });
  context.window = context;
  context.top = options.iframe ? {} : context;
  vm.runInContext(source, context);
  const snapshot = () => clone(context.__SAF_CHATGPT_REGION_V1__.read());
  const read = wait => vm.runInContext('(' + api.readChatgptRegionFromDocument.toString() + ')(' + wait + ')', context);
  return { context, calls, snapshot, read, nativeFetch,
    emit(type, event = {}) { for (const fn of events[type] || []) fn(event); },
    async receive(body, extra) {
      const promise = context.fetch(me);
      calls.at(-1).resolve(response(body, extra));
      await promise; await tick();
      return snapshot();
    } };
}

test('homepage and standalone checkout capture region and preserve fetch promise, arguments and response body', async () => {
  for (const url of ['https://chatgpt.com/', 'https://chatgpt.com/checkout/openai_llc/session']) {
    const f = fixture(url);
    const init = { credentials: 'include', headers: { 'X-Fixture': 'unchanged' } };
    const promise = f.context.fetch('/backend-api/me?test=1', init);
    assert.equal(promise, f.calls[0].promise);
    assert.equal(f.calls[0].args[1], init);
    assert.equal(f.calls.length, 1);
    const body = { country: 'TH', region: 'Bangkok', region_code: 10, email: 'private@example.test', token: 'private-fixture' };
    const original = response(body);
    f.calls[0].resolve(original);
    assert.equal(await promise, original);
    await tick();
    assert.deepEqual(f.snapshot(), { state: 'ready', country: 'TH', region: 'Bangkok', region_code: '10' });
    assert.deepEqual(await original.clone().json(), body);
    assert.deepEqual(clone(await f.read(0)), f.snapshot());
    assert.equal(f.calls.length, 1, 'observer/reader must not initiate any request');
  }
});

test('observer installation is idempotent and excludes other origins and subframes', () => {
  const f = fixture();
  const wrapped = f.context.fetch;
  vm.runInContext(source, f.context);
  assert.equal(f.context.fetch, wrapped);
  for (const other of [fixture('https://example.test/'), fixture(undefined, { iframe: true })]) {
    assert.equal(other.context.fetch, other.nativeFetch);
    assert.equal(other.context.__SAF_CHATGPT_REGION_V1__, undefined);
  }
});

test('unrelated endpoints, foreign origins and non-GET requests cannot supply location', async () => {
  const f = fixture();
  for (const [input, init] of [[me + '/other'], ['https://example.test/backend-api/me'],
    [me, { method: 'POST' }], [new Request(me, { method: 'POST' })]]) {
    const promise = f.context.fetch(input, init);
    f.calls.at(-1).resolve(response());
    await promise; await tick();
    assert.equal(f.snapshot().state, 'waiting');
  }
});

test('Request and URL inputs and init method override are supported', async () => {
  for (const [input, init] of [[new URL(me)], [new Request(me)], [new Request(me, { method: 'POST' }), { method: 'GET' }]]) {
    const f = fixture();
    const promise = f.context.fetch(input, init);
    f.calls[0].resolve(response()); await promise; await tick();
    assert.equal(f.snapshot().state, 'ready');
  }
});

test('late response and late JSON parsing cannot overwrite the newer request', async () => {
  const f = fixture();
  const oldBody = deferred();
  f.context.fetch(me);
  f.calls[0].resolve(response(undefined, { clone: () => ({ json: () => oldBody.promise }) }));
  await tick();
  await f.receive({ country: 'TH', region: 'Nonthaburi', region_code: '12' });
  oldBody.resolve({ country: 'US', region: 'Old region' }); await tick();
  assert.equal(f.snapshot().region, 'Nonthaburi');
  f.context.fetch(me); const oldRequest = f.calls.at(-1);
  await f.receive({ country: 'TH', region: 'Bangkok' });
  oldRequest.reject(new Error('late failure')); await tick();
  assert.equal(f.snapshot().region, 'Bangkok');
});

test('new request clears old region while loading and on authentication or response failure', async () => {
  for (const extra of [{ status: 401 }, { status: 403 }, { status: 500 }, { status: 204 },
    { redirected: true }, { url: 'https://example.test/backend-api/me' },
    { clone() { throw new Error('clone unavailable'); } },
    { clone: () => ({ json: async () => { throw new Error('bad JSON'); } }) }]) {
    const f = fixture(); await f.receive();
    const pending = f.context.fetch(me);
    assert.deepEqual(f.snapshot(), { state: 'loading' });
    f.calls.at(-1).resolve(response(undefined, extra)); await pending; await tick();
    assert.ok(['signin', 'failed'].includes(f.snapshot().state));
    assert.equal(f.snapshot().country, undefined);
  }
});

test('missing or malformed geo fields never expose account data', async () => {
  for (const body of [null, {}, { country: 'TH' }, { country: 'Thailand', region: 'Bangkok' },
    { country: 'TH', region: 'x'.repeat(121) }, { country: 'TH', region: 'Bangkok\nextra' }]) {
    const f = fixture(); await f.receive(body);
    assert.deepEqual(f.snapshot(), { state: 'missing' });
  }
});

test('pagehide invalidates pending responses and BFCache restoration requires a new response', async () => {
  const f = fixture(); await f.receive();
  f.context.fetch(me); const pending = f.calls.at(-1);
  f.emit('pagehide');
  pending.resolve(response()); await tick();
  assert.deepEqual(f.snapshot(), { state: 'changed' });
  f.emit('pageshow', { persisted: true });
  assert.deepEqual(f.snapshot(), { state: 'waiting' });
  await f.receive(); assert.equal(f.snapshot().state, 'ready');
});

test('reader waits for an in-flight response and cannot read a different document', async () => {
  const f = fixture();
  f.context.fetch(me);
  const reading = f.read(500);
  f.calls[0].resolve(response());
  assert.equal((await reading).state, 'ready');
  assert.equal((await fixture().read(0)).state, 'waiting');
  assert.equal((await fixture('https://example.test/').read(0)).state, 'outside');
  const context = vm.createContext({ location: new URL('https://chatgpt.com/checkout/openai_llc/x'), window: {} });
  context.window.top = context.window;
  assert.equal((await vm.runInContext('(' + api.readChatgptRegionFromDocument.toString() + ')(0)', context)).state, 'unavailable');
});

test('adapter rejects missing top-frame results, incomplete values and injection failures', async () => {
  for (const data of [{ state: 'waiting' }, { state: 'signin' }, { state: 'changed' },
    { state: 'ready', country: 'TH' }, { state: 'ready', country: 'Thailand', region: 'Bangkok' },
    { state: 'ready', country: 'TH', region: 'Bad\nRegion' }]) {
    await assert.rejects(api.fetchChatgptLocation(1, { scripting: { executeScript: async () => [{ frameId: 0, result: data }] } }));
  }
  await assert.rejects(api.fetchChatgptLocation(1, { scripting: { executeScript: async () => [] } }), /Chưa đọc/);
  await assert.rejects(api.fetchChatgptLocation(1, { scripting: { executeScript: async () => { throw new Error('tab closed'); } } }), /tab closed/);
  await assert.rejects(api.fetchChatgptLocation(0, {}), /Billing tab/);
});

test('adapter bounds an unresponsive browser injection', async () => {
  const context = vm.createContext({ module: { exports: {} },
    setTimeout(fn) { queueMicrotask(fn); return 1; }, clearTimeout() {} });
  vm.runInContext(fs.readFileSync(require.resolve('../thai-address-client.js'), 'utf8'), context);
  await assert.rejects(context.module.exports.fetchChatgptLocation(1,
    { scripting: { executeScript: () => new Promise(() => {}) } }), /Hết thời gian/);
});

test('manifest captures checkout at document_start and build includes the observer with no external geolocation', () => {
  const root = path.join(__dirname, '..');
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
  const script = manifest.content_scripts.find(item => item.js.includes('chatgpt-region-observer.js'));
  assert.deepEqual(script.matches, ['https://chatgpt.com/*']);
  assert.equal(script.run_at, 'document_start'); assert.equal(script.world, 'MAIN'); assert.equal(script.all_frames, false);
  assert.match(fs.readFileSync(path.join(root, 'build-extension.ps1'), 'utf8'), /'chatgpt-region-observer\.js'/);
  for (const file of ['background.js', 'thai-address-client.js', 'chatgpt-region-observer.js'])
    assert.doesNotMatch(fs.readFileSync(path.join(root, file), 'utf8'), /ipwho\.is/);
});
