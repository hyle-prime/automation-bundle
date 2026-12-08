'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHarness, FakeElement } = require('./content_submit.test.js');

const declined = 'บัตรของคุณถูกปฏิเสธ';

function createPage() {
  let clock = Date.now();
  const h = createHarness({ deferPendingCheck: true, deferResultTimeout: true, now: () => clock });
  let alert = null;
  h.body.querySelectorAll = selector => selector === 'iframe' ? [] : alert && alert.isConnected ? [alert] : [];
  const mutation = records => {
    const observer = h.calls.mutationObservers.at(-1);
    if (!observer.disconnected) observer.callback(records);
  };
  const show = () => {
    alert = new FakeElement({ tagName: 'DIV', text: declined, attributes: { role: 'alert' } });
    h.body.appendChild(alert);
    h.body.innerText = declined;
    mutation([{ type: 'childList', target: h.body, addedNodes: [alert], removedNodes: [] }]);
  };
  const clear = () => {
    const previous = alert;
    previous?.remove(); alert = null; h.body.innerText = '';
    mutation([{ type: 'childList', target: h.body, addedNodes: [], removedNodes: previous ? [previous] : [] }]);
  };
  const start = () => h.api.startSubmitMonitoring(1);
  const wait = () => h.api.waitForSubmitResult(10000);
  const tick = () => { clock += 3000; h.calls.intervalCallbacks.at(-1)(); };
  return { h, start, wait, show, clear, tick, mutation, alert: () => alert };
}

test('the same Thai decline is detected on two consecutive submit attempts', async () => {
  const p = createPage();
  p.start();
  const first = p.wait();
  p.show(); p.tick();
  assert.equal((await first).message, declined);
  assert.equal(p.h.calls.mutationObservers.at(-1).disconnected, true);

  p.start();
  const second = p.wait();
  let resolved = false; void second.then(() => { resolved = true; });
  p.tick(); await Promise.resolve();
  assert.equal(resolved, false, 'the still-visible decline from attempt 1 is not attempt 2');
  p.clear(); p.show(); p.tick();
  assert.equal((await second).message, declined);
});

test('same-text repaint in one DOM batch is accepted after a new submit', async () => {
  const p = createPage(); p.show(); p.start();
  const result = p.wait();
  p.mutation([{ type: 'childList', target: p.alert(),
    removedNodes: [{ textContent: declined }], addedNodes: [{ textContent: declined }] }]);
  p.tick();
  assert.equal((await result).message, declined);
});

test('an unchanged old alert and unrelated loading mutations remain ignored', async () => {
  const p = createPage(); p.show(); p.start();
  const result = p.wait();
  let resolved = false; void result.then(() => { resolved = true; });
  p.mutation([{ type: 'childList', target: new FakeElement({ text: 'Loading' }),
    removedNodes: [], addedNodes: [{ textContent: 'Loading' }] }]);
  p.tick(); p.tick(); await Promise.resolve();
  assert.equal(resolved, false);
  p.clear(); p.show(); p.tick();
  assert.equal((await result).message, declined);
});

test('an error removed and returned before result waiting is still detected', async () => {
  const p = createPage(); p.show(); p.start();
  p.clear(); p.show();
  const result = p.wait(); p.tick();
  assert.equal((await result).message, declined);
});

test('a replacement alert node with the same text is detected', async () => {
  const p = createPage(); p.show(); p.start();
  const result = p.wait();
  const previous = p.alert();
  previous.remove();
  p.show(); p.tick();
  assert.equal((await result).message, declined);
});

test('a repeated decline in a plain page text node is detected without an alert selector', async () => {
  const p = createPage(); p.show();
  p.h.body.querySelectorAll = () => [];
  p.start();
  const result = p.wait();
  p.mutation([{ type: 'characterData', target: { textContent: declined } }]);
  p.tick();
  assert.equal((await result).message, declined);
});
