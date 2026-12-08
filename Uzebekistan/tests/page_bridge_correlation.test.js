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
    location: { href: 'https://checkout.example.test/' },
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
    start(token) {
      for (const listener of listeners) listener({
        source: window,
        data: { source: 'SAF_CONTENT_SCRIPT', event: 'SUBMIT_START', token }
      });
    }
  };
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
    testXhrRetainsTokenAndDoesNotDuplicateReusedInstance,
    testFailedXhrSendRemovesResultListener,
    testManifestInstallsBridgeInMainWorldOnEveryNavigation
  ]) {
    await test();
    console.log(`PASS ${test.name}`);
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
