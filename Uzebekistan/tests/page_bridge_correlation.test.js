'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const confirmUrl = 'https://api.stripe.com/v1/payment_pages/test/confirm';

function createBridge() {
  const messages = [];
  const fetches = [];
  const listeners = [];
  class FakeXHR {
    constructor() { this.listeners = new Set(); }
    open() {}
    send() { if (this.failSend) throw new Error('send failed'); }
    addEventListener(type, listener) { if (type === 'loadend') this.listeners.add(listener); }
    removeEventListener(type, listener) { if (type === 'loadend') this.listeners.delete(listener); }
    complete() {
      this.status = 402;
      this.responseText = JSON.stringify({ error: { code: 'card_declined' } });
      for (const listener of [...this.listeners]) listener();
    }
  }
  const window = {
    location: { href: 'https://chatgpt.com/checkout/openai_llc/test', origin: 'https://chatgpt.com' },
    fetch() { return new Promise(resolve => fetches.push(resolve)); },
    postMessage(message) { messages.push(message); },
    addEventListener(type, listener) { if (type === 'message') listeners.push(listener); }
  };
  vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '..', 'page-bridge.js'), 'utf8'), {
    window, XMLHttpRequest: FakeXHR, URL, console: { error() {} }
  });
  return {
    window, FakeXHR, fetches,
    results: () => messages.filter(item => item.event === 'request_result'),
    taxActivities: () => messages.filter(item => item.event === 'billing_tax_activity'),
    start(token) {
      for (const listener of listeners) listener({
        source: window,
        data: { source: 'SAF_CONTENT_SCRIPT', event: 'SUBMIT_START', token }
      });
    }
  };
}

async function testPromoRemovedIsStructuredBeforeGenericSuccess() {
  const bridge = createBridge();
  bridge.start(7);
  const url = 'https://chatgpt.com/backend-api/payments/checkout/confirm';
  const promise = bridge.window.fetch(url, { method: 'POST' });
  bridge.fetches[0]({ status: 200, clone: () => ({ text: async () => JSON.stringify({
    status: 'success', promo_removed: true,
    replaced_checkout_session: { status: 'open', payment_status: 'unpaid',
      experiments: { promo_recovery_replacement_id: 'must-not-leak' } }
  }) }) });
  await promise;
  const result = bridge.results()[0];
  assert.equal(result.token, 7);
  assert.deepEqual(JSON.parse(JSON.stringify(result.payload.checkoutResult)), {
    status: 'success', type: '', setupIntentStatus: '', promoRemoved: true,
    hasReplacement: true, replacementStatus: 'open', replacementPaymentStatus: 'unpaid'
  });
  assert.equal(JSON.stringify(result).includes('must-not-leak'), false);
}

async function testTaxRequestsEmitOnlySanitizedLifecycleSignals() {
  const bridge = createBridge();
  const tax = bridge.window.fetch('https://chatgpt.com/backend-api/payments/checkout/taxes', {
    method: 'POST', body: JSON.stringify({ billing_name: 'must-not-leak' })
  });
  assert.deepEqual(bridge.taxActivities().map(item => [item.payload.phase, item.payload.kind]), [
    ['start', 'taxes']
  ]);
  bridge.fetches[0]({ status: 200, clone: () => ({ text: async () => '{}' }) });
  await tax;
  const update = bridge.window.fetch('https://chatgpt.com/backend-api/payments/checkout/update_tax_id', { method: 'POST' });
  bridge.fetches[1]({ status: 200, clone: () => ({ text: async () => '{}' }) });
  await update;
  assert.deepEqual(bridge.taxActivities().map(item => [item.payload.phase, item.payload.kind, item.payload.ok]), [
    ['start', 'taxes', undefined], ['end', 'taxes', true],
    ['start', 'update_tax_id', undefined], ['end', 'update_tax_id', true]
  ]);
  assert.equal(JSON.stringify(bridge.taxActivities()).includes('must-not-leak'), false);
}

async function testFetchRetainsInitiatingTokenIncludingZero() {
  for (const initialToken of [0, 1]) {
    const bridge = createBridge();
    if (initialToken) bridge.start(initialToken);
    const promise = bridge.window.fetch(confirmUrl, { method: 'POST' });
    bridge.start(2);
    const response = { status: 402, clone: () => ({ text: async () => JSON.stringify({ error: { code: 'card_declined' } }) }) };
    bridge.fetches[0](response);
    assert.equal(await promise, response);
    assert.equal(bridge.results()[0].token, initialToken);
  }
}

async function testFetchRetainsTokenWhileReadingResponseBody() {
  const bridge = createBridge();
  bridge.start(1);
  let finishBody;
  let notifyReading;
  const readingBody = new Promise(resolve => { notifyReading = resolve; });
  const promise = bridge.window.fetch(confirmUrl, { method: 'POST' });
  bridge.fetches[0]({ status: 200, clone: () => ({ text: () => new Promise(resolve => {
    finishBody = resolve;
    notifyReading();
  }) }) });
  await readingBody;
  bridge.start(2);
  finishBody(JSON.stringify({ payment_status: 'succeeded' }));
  await promise;
  assert.equal(bridge.results()[0].token, 1);
}

function testXhrRetainsTokenAndDoesNotDuplicateReusedInstance() {
  const bridge = createBridge();
  const xhr = new bridge.FakeXHR();
  xhr.open('POST', confirmUrl);
  xhr.send();
  bridge.start(1);
  xhr.complete();
  assert.equal(bridge.results()[0].token, 0);
  assert.equal(xhr.listeners.size, 0);
  xhr.open('POST', confirmUrl.replace('/test/', '/next/'));
  xhr.send();
  bridge.start(2);
  xhr.complete();
  assert.equal(bridge.results().length, 2);
  assert.equal(bridge.results()[1].token, 1);
  assert.match(bridge.results()[1].payload.url, /\/next\/confirm$/);
  assert.equal(xhr.listeners.size, 0);
}

function testFailedXhrSendRemovesResultListener() {
  const bridge = createBridge();
  const xhr = new bridge.FakeXHR();
  xhr.open('POST', confirmUrl);
  xhr.failSend = true;
  assert.throws(() => xhr.send(), /send failed/);
  assert.equal(xhr.listeners.size, 0);
  xhr.failSend = false;
  xhr.send();
  xhr.complete();
  assert.equal(bridge.results().length, 1);
}

function testManifestInstallsBridgeInMainWorldOnEveryNavigation() {
  const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'manifest.json'), 'utf8'));
  const bridgeEntry = manifest.content_scripts.find((entry) => (
    entry.world === 'MAIN' && Array.isArray(entry.js) && entry.js.includes('page-bridge.js')
  ));
  assert.ok(bridgeEntry, 'page bridge must be installed declaratively in the main world');
  assert.equal(bridgeEntry.run_at, 'document_start');
  assert.deepEqual(bridgeEntry.matches, ['http://*/*', 'https://*/*']);
}

async function main() {
  for (const test of [
    testFetchRetainsInitiatingTokenIncludingZero,
    testFetchRetainsTokenWhileReadingResponseBody,
    testPromoRemovedIsStructuredBeforeGenericSuccess,
    testTaxRequestsEmitOnlySanitizedLifecycleSignals,
    testXhrRetainsTokenAndDoesNotDuplicateReusedInstance,
    testFailedXhrSendRemovesResultListener,
    testManifestInstallsBridgeInMainWorldOnEveryNavigation
  ]) {
    await test();
    console.log(`PASS ${test.name}`);
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
