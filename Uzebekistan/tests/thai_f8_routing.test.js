'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { fixture } = require('./multi_tab_f8_start_integration.test.js');
const { TAB_PREFIX } = require('../thai-address-client.js');
const success = f => f.calls.messages.filter(call => call.message.variant === 'success');

test('Ctrl+Shift+F8 prepares location and data on the requesting tab before autofill', async () => {
  const f = fixture();
  const result = await f.sendShortcut(12, 'direct-f8');
  assert.equal(result.ok, true);
  assert.equal(f.calls.geo.length, 1);
  assert.equal(f.calls.requests.length, 1);
  assert.equal(f.calls.accepted.length, 1);
  const binding = f.session.data[TAB_PREFIX + 12];
  assert.equal(binding.phase, 'ready');
  assert.equal(binding.runId, 'direct-f8');
  assert.equal(f.calls.accepted[0].billing.fullName, 'User ' + binding.result.requestId);
  assert.deepEqual(success(f).map(call => [call.id, call.message.sessionId]), [[12, 'direct-f8'], [12, 'direct-f8']]);
  assert.match(success(f)[0].message.text, /Đã đọc vùng ChatGPT/);
  assert.match(success(f)[1].message.text, /Đã lấy bộ dữ liệu phù hợp/);
  assert.equal(f.calls.injections.filter(call => call.files.includes('content.js')).length, 1);
});

test('F8 waits for content installation before lookup, allocation and the two success notices', async () => {
  let release, entered;
  const waiting = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const f = fixture({ onContentInjection: () => { entered(); return gate; } });
  const pending = f.sendShortcut();
  await waiting;
  assert.equal(f.calls.geo.length, 0);
  assert.equal(f.calls.requests.length, 0);
  assert.equal(success(f).length, 0);
  release();
  assert.equal((await pending).ok, true);
  assert.equal(success(f).length, 2);
});

test('F8 announces API success while allocation is pending and starts only after receipt readiness', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const f = fixture({ nativeGate: gate });
  const pending = f.sendShortcut();
  await f.settle();
  assert.equal(success(f).length, 1);
  assert.equal(f.calls.accepted.length, 0);
  assert.equal(f.session.data[TAB_PREFIX + 11].phase, 'pending');
  release();
  assert.equal((await pending).ok, true);
  assert.equal(success(f).length, 2);
  assert.equal(f.calls.accepted.length, 1);
});

test('failed native allocation blocks F8 autofill without a false address success', async () => {
  const f = fixture({ nativeFailure: true });
  const result = await f.sendShortcut();
  assert.equal(result.ok, false);
  assert.match(result.error, /store unavailable/);
  assert.equal(success(f).length, 1);
  assert.equal(f.calls.accepted.length, 0);
  assert.equal(f.session.data[TAB_PREFIX + 11].phase, 'pending');
});

test('failed content installation blocks F8 before any address is consumed', async () => {
  const f = fixture({ onContentInjection: () => { throw new Error('tab closed'); } });
  assert.equal((await f.sendShortcut()).ok, false);
  assert.equal(f.calls.geo.length, 0);
  assert.equal(f.calls.requests.length, 0);
  assert.equal(f.calls.accepted.length, 0);
});

test('duplicate F8 dispatch shares one location lookup, receipt and pair of notices', async () => {
  const f = fixture();
  const results = await Promise.all([f.sendShortcut(), f.sendShortcut()]);
  assert.ok(results.every(result => result.ok));
  assert.equal(f.calls.geo.length, 1);
  assert.equal(f.calls.requests.length, 1);
  assert.equal(f.calls.accepted.length, 1);
  assert.equal(success(f).length, 2);
});

test('two F8 tabs receive independent receipts and correctly targeted success notices', async () => {
  const f = fixture();
  const results = await Promise.all([f.sendShortcut(11, 'f8-one'), f.sendShortcut(12, 'f8-two')]);
  assert.ok(results.every(result => result.ok));
  assert.equal(f.calls.geo.length, 2);
  assert.equal(f.calls.requests.length, 2);
  const one = f.session.data[TAB_PREFIX + 11], two = f.session.data[TAB_PREFIX + 12];
  assert.notEqual(one.result.requestId, two.result.requestId);
  assert.deepEqual(success(f).map(call => [call.id, call.message.sessionId]),
    [[11, 'f8-one'], [11, 'f8-one'], [12, 'f8-two'], [12, 'f8-two']]);
});

test('plain F8 retains manual import without enabling the corrected geolocation flow', async () => {
  const f = fixture();
  assert.equal((await f.sendShortcut(11, 'plain-f8', 'F8')).ok, true);
  assert.equal(f.calls.geo.length, 0);
  assert.equal(success(f).length, 0);
  assert.equal(f.calls.requests[0].selectionMode, 'any');
  assert.equal(f.calls.accepted[0].options.billingWholeField, false);
});

test('checkout without a captured ChatGPT region stops before native consumption and autofill', async () => {
  for (const options of [{ withoutRegionObserver: true }, { geoSnapshot: { state: 'missing' } },
    { geoSnapshot: { state: 'signin' } }, { geoSnapshot: { state: 'changed' } },
    { geoSnapshot: { state: 'ready', country: 'TH', region: '' } }]) {
    const f = fixture(options);
    const result = await f.sendShortcut();
    assert.equal(result.ok, false);
    assert.match(result.error, /ChatGPT/);
    assert.equal(f.calls.requests.length, 0);
    assert.equal(f.calls.accepted.length, 0);
    assert.equal(success(f).length, 0);
  }
});

test('two checkout tabs read their own ChatGPT region without a profile-wide cache', async () => {
  const f = fixture({ regions: { 11: 'Bangkok', 12: 'Nonthaburi' } });
  assert.equal((await f.sendShortcut(11, 'one')).ok, true);
  assert.equal((await f.sendShortcut(12, 'two')).ok, true);
  assert.deepEqual(f.calls.geo, [11, 12]);
  assert.deepEqual(f.calls.requests.map(request => request.region), ['Bangkok', 'Nonthaburi']);
});

test('the legacy-start extension command routes to Ctrl+Shift+F8 allocation', async () => {
  const f = fixture();
  f.sendCommand('saf-legacy-start', 12);
  await f.settle();
  assert.equal(f.calls.geo.length, 1);
  assert.equal(f.calls.requests.length, 1);
  assert.equal(f.calls.accepted[0].tabId, 12);
  assert.equal(success(f).length, 2);
});

test('missing SQLite client blocks Ctrl+Shift+F8 without a legacy allocation fallback', async () => {
  const f = fixture({ withoutThaiClient: true });
  const result = await f.sendShortcut();
  assert.equal(result.ok, false);
  assert.match(result.error, /SQLite client chưa nạp/);
  assert.equal(f.calls.native.length, 0);
  assert.equal(f.calls.accepted.length, 0);
});

test('cancellation while the F8 receiver installs prevents lookup and consumption', { timeout: 2000 }, async () => {
  let release, entered;
  const waiting = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const f = fixture({ onContentInjection: () => { entered(); return gate; } });
  await f.sendStart();
  await waiting;
  assert.equal((await f.workflow.cancel(11)).ok, true);
  release();
  await f.settle();
  assert.equal(f.calls.geo.length, 0);
  assert.equal(f.calls.requests.length, 0);
  assert.equal(f.calls.accepted.length, 0);
});

test('cancellation during F8 allocation preserves the receipt and prevents a late autofill start', { timeout: 2000 }, async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const f = fixture({ nativeGate: gate });
  await f.sendStart();
  await f.settle();
  assert.equal(f.calls.requests.length, 1);
  assert.equal((await f.workflow.cancel(11)).ok, true);
  release();
  await f.settle();
  assert.equal(f.calls.accepted.length, 0);
  assert.equal(f.calls.requests.length, 1);
  assert.equal(f.session.data[TAB_PREFIX + 11].phase, 'ready');
});
