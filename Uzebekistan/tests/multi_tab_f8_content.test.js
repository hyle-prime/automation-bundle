'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHarness, FakeElement } = require('./content_submit.test.js');
function inspect(page) {
  let response;
  page.calls.runtimeListeners[0]({ action: 'SAF_MULTI_F8_INSPECT' }, {}, value => { response = value; });
  return response;
}
function subscription(page, options = {}) {
  const button = new FakeElement({ tagName: 'BUTTON', type: 'submit',
    attributes: { 'aria-label': options.label || 'สมัครใช้งาน', 'aria-busy': String(options.busy === true) } });
  const span = new FakeElement({ tagName: 'SPAN', text: options.text || 'สมัครใช้งาน', parentElement: button });
  button.querySelectorAll = selector => selector === 'span' ? [span] : [];
  if (options.disabled) button.disabled = true;
  page.document.querySelectorAll = selector => {
    if (selector === 'button[type="submit"][aria-label="สมัครใช้งาน"]') {
      return button.getAttribute('aria-label') === 'สมัครใช้งาน' ? [button] : [];
    }
    if (selector === 'h2') return [];
    return [];
  };
  return button;
}
function offer(page) {
  const form = new FakeElement({ tagName: 'FORM' });
  const heading = new FakeElement({ tagName: 'H2', text: 'ไม่สามารถใช้ข้อเสนอนี้ได้', parentElement: form });
  const paragraph = new FakeElement({ tagName: 'P',
    text: 'คุณยังสมัครใช้งานได้โดยไม่ใช้ข้อเสนอนี้ ตรวจสอบราคาปกติก่อนสมัครใช้งาน', parentElement: form });
  const review = new FakeElement({ tagName: 'BUTTON', type: 'submit', text: 'ตรวจสอบราคา', parentElement: form });
  heading.closest = selector => selector === 'form' ? form : null;
  paragraph.closest = () => null;
  form.querySelectorAll = selector => selector === 'p' ? [paragraph]
    : selector === 'button[type="submit"]' ? [review] : [];
  page.document.querySelectorAll = selector => selector === 'h2' ? [heading]
    : selector === 'button[type="submit"][aria-label="สมัครใช้งาน"]' ? [] : [];
}
test('exact ready Thai subscription button is observable without clicking', () => {
  const page = createHarness({ deferPendingCheck: true });
  const button = subscription(page);
  let clicks = 0; button.addEventListener('click', () => { clicks++; });
  const state = inspect(page);
  assert.equal(state.subscribeReady, true);
  assert.equal(state.offerUnavailable, false);
  assert.equal(state.finalActionDispatched, false);
  assert.equal(state.stopReason, '');
  assert.equal(typeof state.bootId, 'string');
  assert.ok(state.bootId.length > 0);
  assert.equal(inspect(page).bootId, state.bootId, 'document identity remains stable until reload');
  assert.equal(clicks, 0);
});
test('busy, disabled, wrong-label and ambiguous subscription controls are not ready', () => {
  for (const options of [{ busy: true }, { disabled: true }, { label: 'Other' }, { text: 'Other' }]) {
    const page = createHarness({ deferPendingCheck: true }); subscription(page, options);
    assert.equal(inspect(page).subscribeReady, false);
  }
  const page = createHarness({ deferPendingCheck: true });
  const first = subscription(page), second = new FakeElement({ tagName: 'BUTTON', type: 'submit',
    attributes: { 'aria-label': 'สมัครใช้งาน', 'aria-busy': 'false' } });
  const span = new FakeElement({ tagName: 'SPAN', text: 'สมัครใช้งาน', parentElement: second });
  second.querySelectorAll = () => [span];
  page.document.querySelectorAll = selector =>
    selector === 'button[type="submit"][aria-label="สมัครใช้งาน"]' ? [first, second] : [];
  assert.equal(inspect(page).subscribeReady, false);
});
test('the exact offer-unavailable dialog is reported to the profile coordinator', () => {
  const page = createHarness({ deferPendingCheck: true }); offer(page);
  const state = inspect(page);
  assert.equal(state.offerUnavailable, true);
  assert.match(state.offerMessage, /ไม่สามารถใช้ข้อเสนอนี้ได้/);
  assert.equal(state.subscribeReady, false);
});
test('F8 waits for an explicit submit grant before it can continue', async () => {
  const page = createHarness({ deferPendingCheck: true, runtimeHandler(message) {
    if (message.action === 'SAF_MULTI_F8_SUBMIT_READY') return { ok: true, code: 'queued', granted: false };
    return { ok: true };
  } });
  const pending = page.api.acquireMultiTabSubmitTurn('multi-f8-submit-fixture');
  const deadline = Date.now() + 1000;
  while (!page.calls.runtimeMessages.some(message =>
    message.action === 'SAF_MULTI_F8_SUBMIT_READY') && Date.now() < deadline) {
    await Promise.resolve();
  }
  const ready = page.calls.runtimeMessages.find(message => message.action === 'SAF_MULTI_F8_SUBMIT_READY');
  assert.ok(ready);
  let settled = false;
  void pending.then(() => { settled = true; });
  await Promise.resolve();
  assert.equal(settled, false, 'F8 must remain paused before its grant');
  let grantReply;
  page.calls.runtimeListeners[0]({
    action: 'SAF_MULTI_F8_SUBMIT_GRANT', sessionId: ready.sessionId, token: ready.token
  }, {}, response => { grantReply = response; });
  assert.equal(grantReply.ok, true);
  const turn = await pending;
  assert.equal(turn.token, ready.token);
  assert.equal(turn.sessionId, ready.sessionId);
});

test('background inspection wakes a throttled readiness wait without activating or clicking', async () => {
  let now = 0;
  const deferred = [];
  const page = createHarness({ deferPendingCheck: true, now: () => now,
    onTimeout(callback, delay) {
      if (callback?.name === 'notify') deferred.push({ callback, delay });
    }, useRealTimers: true });
  const button = new FakeElement({ text: 'Subscribe', parentElement: page.body,
    attributes: { 'aria-busy': 'true' } });
  const waiting = page.api.waitForReadySubmitButton(100000, 1000);
  button.setAttribute('aria-busy', 'false');
  inspect(page); await Promise.resolve();
  now = 1000; inspect(page);
  const result = await waiting;
  assert.equal(result.ready, true);
  assert.equal(result.button, button);
  const observers = page.calls.mutationObservers.filter(observer => observer.options?.attributeFilter?.includes('aria-busy'));
  assert.ok(observers.length && observers.every(observer => observer.disconnected));
  assert.ok(deferred.length);
});

test('address checkpoint requires committed postal code, province and complete verification', async () => {
  for (const results of [
    { postalCode: false, doSi: true, completion: { complete: true } },
    { postalCode: true, doSi: false, completion: { complete: true } },
    { postalCode: true, doSi: true, completion: { complete: false } },
    { completion: { complete: true } }
  ]) {
    const page = createHarness({ deferPendingCheck: true });
    page.window.__safAutoFillSessionId = 'address-fixture';
    assert.equal(await page.api.reportMultiTabAddressReady('address-fixture', { success: true, results }), false);
    assert.equal(page.calls.runtimeMessages.some(message => message.action === 'SAF_MULTI_F8_ADDRESS_READY'), false);
    assert.equal(inspect(page).addressReady, false);
  }
  const page = createHarness({ deferPendingCheck: true });
  page.window.__safAutoFillSessionId = 'address-fixture';
  const response = { success: true, results: { postalCode: true, doSi: true, completion: { complete: true } } };
  assert.equal(await page.api.reportMultiTabAddressReady('stale-fixture', response), false);
  assert.equal(await page.api.reportMultiTabAddressReady('address-fixture', response), true);
  assert.equal(inspect(page).addressReady, true);
});

test('a lost address checkpoint message remains observable by the background fallback', async () => {
  const page = createHarness({ deferPendingCheck: true, runtimeHandler(message) {
    if (message.action === 'SAF_MULTI_F8_ADDRESS_READY') throw new Error('fixture lost message');
    return { ok: true };
  } });
  page.window.__safAutoFillSessionId = 'address-fixture';
  assert.equal(await page.api.reportMultiTabAddressReady('address-fixture', {
    success: true, results: { postalCode: true, doSi: true, completion: { complete: true } }
  }), false);
  assert.equal(inspect(page).addressReady, true);
});

test('a checkout reload preserves multi-tab coordination instead of resuming independently', () => {
  const page = createHarness({ deferPendingCheck: true });
  const command = page.api.buildCheckoutReloadResumeCommand({
    billingInfo: {}, staticCards: [], config: {}, lazyCards: true, totalCards: 2,
    nextIndex: 1, checkoutUrl: page.window.location.href, sessionId: 'multi-f8-fixture',
    multiTab: true, billingWholeField: true
  });
  assert.equal(command.multiTab, true);
  assert.equal(command.billingWholeField, true);
  assert.equal(command.sessionId, 'multi-f8-fixture');
});

test('a pending tax wait is visible to the coordinator until it completes', async () => {
  const page = createHarness({ deferPendingCheck: true, useRealTimers: true });
  const baseline = page.api.captureBillingTaxBaseline();
  page.api.noteBillingTaxActivity({ phase: 'start', kind: 'taxes', requestId: 'tax-1' });
  const waiting = page.api.waitForBillingTaxSettled(baseline, { timeoutMs: 1000, quietMs: 1 });
  assert.equal(inspect(page).waitingForTax, true);
  page.api.noteBillingTaxActivity({ phase: 'end', kind: 'taxes', requestId: 'tax-1', ok: true });
  await waiting;
  assert.equal(inspect(page).waitingForTax, false);
  assert.equal(inspect(page).taxWaitCode, 'tax_settled');
});
