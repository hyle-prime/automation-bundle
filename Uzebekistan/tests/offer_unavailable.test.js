'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHarness, FakeElement } = require('./content_submit.test.js');

const TITLE = 'ไม่สามารถใช้ข้อเสนอนี้ได้';
const DESCRIPTION = 'คุณยังสมัครใช้งานได้โดยไม่ใช้ข้อเสนอนี้ ตรวจสอบราคาปกติก่อนสมัครใช้งาน';
const MESSAGE = `${TITLE} — ${DESCRIPTION}`;
const RESULT = { status: 'error', message: MESSAGE, source: 'page', terminalFailure: true };
const CARD = { number: '4242424242424242', expiry: '12/30', cvc: '123', routeLength: 8, routePrefix: '42424242' };
const URLS = ['https://checkout.example.test/', 'https://chatgpt.com/checkout/openai_llc/oaics_8672a2d313404c0ab5a41b0ef3ab2af1'];

// Model only the supplied semantic structure, without its generated IDs/classes.
function installDialog(page, options = {}) {
  const form = new FakeElement({ tagName: 'FORM', parentElement: page.body });
  const heading = new FakeElement({ tagName: 'H2', text: options.title ?? TITLE, parentElement: form });
  const paragraph = new FakeElement({ tagName: 'P', text: options.description ?? DESCRIPTION, parentElement: form });
  const review = new FakeElement({ tagName: 'BUTTON', type: 'submit', text: options.button ?? 'ตรวจสอบราคา', parentElement: form });
  const back = new FakeElement({ tagName: 'BUTTON', type: 'button', text: 'ย้อนกลับไปที่แพ็กเกจ', parentElement: form });
  let clicks = 0;
  for (const button of [review, back]) button.addEventListener('click', () => { clicks += 1; });
  heading.closest = selector => selector === 'form' ? form : null;
  if (options.hidden) form.computedStyle.display = 'none';
  form.querySelectorAll = selector => selector === 'p' ? [paragraph] : selector === 'button[type="submit"]' ? [review] : [];
  page.body.querySelectorAll = selector => selector === 'h2' && form.isConnected ? [heading] : [];
  return { form, heading, paragraph, review, clicks: () => clicks };
}

test('the supplied dialog produces the exact title and description', () => {
  const page = createHarness({ deferPendingCheck: true });
  const dialog = installDialog(page);
  const found = page.api.findOfferUnavailableDialog();
  assert.equal(found.element, dialog.form);
  assert.equal(found.message, MESSAGE);
  assert.equal(dialog.clicks(), 0);
});

test('a second signal is required and hidden/unrelated dialogs are ignored', () => {
  for (const options of [
    { description: '', button: 'Continue' },
    { title: 'Other error' },
    { hidden: true }
  ]) {
    const page = createHarness({ deferPendingCheck: true });
    installDialog(page, options);
    assert.equal(page.api.findOfferUnavailableDialog(), null);
  }
});

test('either secondary signal suffices and the observed description is preserved', () => {
  for (const options of [{ button: 'Continue' }, { description: `${DESCRIPTION}.` }]) {
    const page = createHarness({ deferPendingCheck: true });
    installDialog(page, options);
    assert.equal(page.api.findOfferUnavailableDialog().message, `${TITLE} — ${options.description ?? DESCRIPTION}`);
  }
});

test('a fresh dialog resolves before the generic error grace period', async () => {
  const page = createHarness({ deferPendingCheck: true, deferResultTimeout: true });
  page.api.startSubmitMonitoring(77);
  const pending = page.api.waitForSubmitResult(10000);
  const dialog = installDialog(page);
  page.calls.intervalCallbacks.at(-1)();
  const result = await pending;
  assert.equal(result.message, MESSAGE);
  assert.equal(result.code, 'offer_unavailable');
  assert.equal(result.failureClass, 'offer_unavailable');
  assert.equal(result.status, 'error');
  assert.equal(result.terminalFailure, true);
  assert.equal(result.stopRun, true);
  assert.equal(dialog.clicks(), 0);
});

test('an unchanged old dialog is not attributed to a new attempt; a replacement is', async () => {
  const page = createHarness({ deferPendingCheck: true, deferResultTimeout: true });
  installDialog(page);
  page.api.startSubmitMonitoring(77);
  const pending = page.api.waitForSubmitResult(10000);
  let resolved = false;
  void pending.then(() => { resolved = true; });
  page.calls.intervalCallbacks.at(-1)();
  await Promise.resolve();
  assert.equal(resolved, false);
  const replacement = installDialog(page);
  page.calls.mutationObservers.at(-1).callback([{ type: 'childList', target: page.body, addedNodes: [replacement.form], removedNodes: [] }]);
  page.calls.intervalCallbacks.at(-1)();
  assert.equal((await pending).message, MESSAGE);
});

test('a visible offer dialog blocks clicking its price-review submit button', async () => {
  const page = createHarness({ deferPendingCheck: true });
  const dialog = installDialog(page);
  page.api.prepareSubmitCycleForTest(77, 'offer-before-click');
  const result = await page.api.clickSubmit({}, 77);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'offer_unavailable');
  assert.equal(result.message, MESSAGE);
  assert.equal(dialog.clicks(), 0);
});

test('a briefly rendered offer error remains latched after its dialog disappears', async () => {
  const page = createHarness({ deferPendingCheck: true, deferResultTimeout: true });
  page.api.startSubmitMonitoring(77);
  const pending = page.api.waitForSubmitResult(10000);
  const dialog = installDialog(page);
  page.calls.mutationObservers.at(-1).callback([{ type: 'childList', target: page.body, addedNodes: [dialog.form], removedNodes: [] }]);
  dialog.form.remove();
  page.calls.intervalCallbacks.at(-1)();
  assert.equal((await pending).message, MESSAGE);
});

test('an exact offer dialog keeps its classification alongside generic success text', async () => {
  const page = createHarness({ deferPendingCheck: true, deferResultTimeout: true });
  page.api.startSubmitMonitoring(77);
  const pending = page.api.waitForSubmitResult(10000);
  installDialog(page);
  page.body.innerText = 'payment successful';
  page.calls.intervalCallbacks.at(-1)();
  assert.equal((await pending).failureClass, 'offer_unavailable');
});

test('offer_unavailable has its own class without requiring the terminal flag', () => {
  const page = createHarness({ deferPendingCheck: true });
  const classified = page.api.classifyAttemptFailure({ status: 'error', message: MESSAGE });
  assert.equal(classified.failureClass, 'offer_unavailable');
  assert.equal(classified.failureReasonRaw, MESSAGE);
  assert.equal(page.api.shouldReloadAfterSubmitFailure(RESULT), false);
  assert.equal(page.api.isPaymentNotApprovedResult(RESULT), false);
});

for (const pageUrl of URLS) {
  for (const writeFails of [false, true]) {
    test(`the run stops after logging offer_unavailable (${pageUrl}, writeFails=${writeFails})`, async () => {
      const sessionId = `offer-stop-${writeFails}`;
      const page = createHarness({ pageUrl, deferPendingCheck: true, submitResult: RESULT,
        runtimeHandler(message) {
          if (message.action === 'SAF_RECORD_ATTEMPT_EVENT') {
            return writeFails ? { ok: false, code: 'attempt_event_io_failed' } : { ok: true, attemptId: 'att-000001' };
          }
          return { ok: true };
        }
      });
      await page.api.runAutoFill({}, [CARD, CARD], {}, { sessionId });
      const events = page.calls.runtimeMessages.filter(m => m.action === 'SAF_RECORD_ATTEMPT_EVENT');
      assert.equal(events.length, 1);
      assert.equal(events[0].event.failureClass, 'offer_unavailable');
      assert.equal(events[0].event.failureReasonRaw, MESSAGE);
      assert.equal(events[0].event.outcome, 'failure');
      assert.equal(Object.hasOwn(events[0].event, 'cvc'), false);
      assert.equal(page.calls.submits, 1);
      assert.equal(page.calls.fills, 1);
      assert.equal(page.calls.reloads, 0);
      assert.deepEqual(page.calls.navigations, []);
      assert.equal(page.calls.runtimeMessages.some(m => m.action === 'SAF_CLOSE_PROFILE'), false);
      assert.equal(page.storage._pendingCommand, undefined);
      assert.ok(page.storage[`_autofillCancelledSession_${sessionId}`]);
      assert.equal(page.window.__stripeAutoFillRunning, false);
      await page.api.runAutoFill({}, [CARD], {}, { sessionId });
      assert.equal(page.calls.submits, 1, 'a delayed start cannot resume the stopped session');
    });
  }
}
