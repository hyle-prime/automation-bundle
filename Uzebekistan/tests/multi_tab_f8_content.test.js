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
