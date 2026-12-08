'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHarness, FakeElement } = require('./content_submit.test.js');

const OAICS = 'https://chatgpt.com/checkout/openai_llc/oaics_8672a2d313404c0ab5a41b0ef3ab2af1?source=fixture';
const CSLIVE = 'https://checkout.stripe.com/c/pay/cs_live_fixture';
const cards = [
  { number: '4242424242424242', expiry: '12/30', cvc: '123' },
  { number: '5555555555554444', expiry: '12/30', cvc: '321' },
  { number: '4000000000000002', expiry: '12/30', cvc: '111' }
];
const declined = { status: 'error', source: 'page-request', terminalFailure: true, message: 'card_declined' };
const approved = { status: 'success', source: 'page-request' };

test('OAICS classification requires the exact checkout origin and identifier', () => {
  const h = createHarness({ deferPendingCheck: true });
  assert.equal(h.api.isOaicsCheckoutUrl(OAICS), true);
  assert.equal(h.api.isOaicsCheckoutUrl(OAICS.split('?')[0] + '/'), true);
  for (const value of [CSLIVE, OAICS.replace('https:', 'http:'), OAICS.replace('chatgpt.com', 'example.test'),
    OAICS.replace('chatgpt.com', 'user@chatgpt.com'), OAICS.replace('chatgpt.com', 'chatgpt.com:444'),
    OAICS.replace('oaics_', 'cs_live_'), 'https://chatgpt.com/?next=' + OAICS,
    OAICS.replace('8672a2d313404c0ab5a41b0ef3ab2af1', 'abc')]) {
    assert.equal(h.api.isOaicsCheckoutUrl(value), false, value);
  }
});

for (const fillMode of ['top-page', 'iframe']) {
  test('OAICS ' + fillMode + ' retries on the same page and fills billing only once', async () => {
    const h = createHarness({ pageUrl: OAICS, fillMode, deferPendingCheck: true,
      submitResults: [declined, declined, approved] });
    await h.api.runAutoFill({}, cards, { cardDelay: 0 }, { sessionId: 'oaics-' + fillMode });
    assert.equal(h.calls.fills, 3);
    assert.equal(h.calls.submits, 3);
    assert.deepEqual(h.calls.fillOptions.map(r => r.includeAddress), [true, false, false]);
    assert.deepEqual(h.calls.fillOptions.map(r => r.includePayment), [true, true, true]);
    assert.deepEqual(h.calls.fillOptions.map(r => r.last4), ['4242', '4444', '0002']);
    assert.equal(h.calls.runtimeMessages.filter(m => m.action === 'SAF_GET_NEXT_BILLING').length, 0);
    assert.equal(h.calls.reloads, 0);
    assert.equal(h.calls.navigations.length, 0);
    assert.equal(h.storage._pendingCommand, undefined);
    assert.equal(h.window.__stripeAutoFillRunning, false);
  });
}

test('OAICS lazy imports consume only the next cards during retries', async () => {
  const h = createHarness({ pageUrl: OAICS, deferPendingCheck: true,
    submitResults: [declined, approved], runtimeHandler(message) {
      if (message.action === 'SAF_GET_NEXT_BILLING') throw new Error('Billing must not be consumed again');
      if (message.action === 'SAF_GET_NEXT_CARD') return { ok: true, card: cards[message.index - 1] };
      return { ok: true };
    } });
  await h.api.runAutoFill({}, [], { cardDelay: 0 }, { sessionId: 'oaics-lazy', lazyCards: true, cardLimit: 2 });
  assert.equal(h.calls.submits, 2);
  assert.deepEqual(h.calls.runtimeMessages.filter(m => m.action === 'SAF_GET_NEXT_CARD').map(m => m.index), [1, 2]);
  assert.deepEqual(h.calls.fillOptions.map(r => r.includeAddress), [true, false]);
  assert.equal(h.calls.reloads, 0);
});

test('cs_live still reloads and the resumed card receives fresh billing data', async () => {
  const first = createHarness({ pageUrl: CSLIVE, deferPendingCheck: true, submitResult: declined });
  await first.api.runAutoFill({}, cards.slice(0, 2), {}, { sessionId: 'cslive-reload' });
  assert.equal(first.calls.submits, 1);
  assert.equal(first.calls.reloads, 1);
  assert.equal(first.storage._pendingCommand.startIndex, 1);
  const second = createHarness({ pageUrl: CSLIVE, deferPendingCheck: true, submitResult: approved,
    initialStorage: { ...first.storage }, runtimeHandler(message) {
      return message.action === 'SAF_GET_NEXT_BILLING' ? { ok: true, billingInfo: {} } : { ok: true };
    } });
  await second.api.checkPendingCommand();
  assert.equal(second.calls.submits, 1);
  assert.deepEqual(second.calls.fillOptions.map(r => r.includeAddress), [true]);
  assert.equal(second.calls.runtimeMessages.filter(m => m.action === 'SAF_GET_NEXT_BILLING').length, 1);
});

for (const result of [{ status: 'timeout' }, { status: 'unknown' }, null]) {
  test('OAICS stops on ' + (result?.status || 'missing result') + ' without another submit or reload', async () => {
    const h = createHarness({ pageUrl: OAICS, deferPendingCheck: true, submitResult: result });
    await h.api.runAutoFill({}, cards.slice(0, 2), { cardDelay: 0 }, { sessionId: 'oaics-unknown' });
    assert.equal(h.calls.submits, 1);
    assert.equal(h.calls.fills, 1);
    assert.equal(h.calls.reloads, 0);
    assert.equal(h.storage._pendingCommand, undefined);
  });
}

test('OAICS does not return from an authentication redirect to retry another card', async () => {
  const h = createHarness({ pageUrl: OAICS, deferPendingCheck: true,
    resultUrl: 'https://authentication.example.test/challenge', submitResult: { ...declined, source: 'redirect' } });
  await h.api.runAutoFill({}, cards.slice(0, 2), { cardDelay: 0 }, { sessionId: 'oaics-redirect' });
  assert.equal(h.calls.submits, 1);
  assert.equal(h.calls.reloads, 0);
  assert.equal(h.calls.navigations.length, 0);
  assert.equal(h.window.location.href, 'https://authentication.example.test/challenge');
});

test('an OAICS network error cannot be treated as a confirmed card decline', async () => {
  const h = createHarness({ pageUrl: OAICS, deferPendingCheck: true,
    submitResults: [{ status: 'error', source: 'page-request', message: 'Network request failed' }, approved] });
  await h.api.runAutoFill({}, cards.slice(0, 2), { cardDelay: 0 }, { sessionId: 'oaics-network-error' });
  assert.equal(h.calls.submits, 1);
  assert.equal(h.calls.fills, 1);
  assert.equal(h.calls.reloads, 0);
});

test('an explicit OAICS card-declined message permits a payment-only retry', async () => {
  const h = createHarness({ pageUrl: OAICS, deferPendingCheck: true,
    submitResults: [{ status: 'error', source: 'page', message: 'Your card was declined.' }, approved] });
  await h.api.runAutoFill({}, cards.slice(0, 2), { cardDelay: 0 }, { sessionId: 'oaics-decline-message' });
  assert.equal(h.calls.submits, 2);
  assert.deepEqual(h.calls.fillOptions.map(r => r.includeAddress), [true, false]);
  assert.equal(h.calls.reloads, 0);
});

for (const source of ['page', 'iframe', 'console']) {
  test('Thai card-declined text from ' + source + ' permits a payment-only retry', async () => {
    const h = createHarness({ pageUrl: OAICS, deferPendingCheck: true,
      submitResults: [{ status: 'error', source, message: 'บัตรของคุณถูกปฏิเสธ' }, approved] });
    await h.api.runAutoFill({}, cards.slice(0, 2), { cardDelay: 0 }, { sessionId: 'oaics-thai-decline' });
    assert.equal(h.calls.submits, 2);
    assert.deepEqual(h.calls.fillOptions.map(r => r.includeAddress), [true, false]);
    assert.equal(h.calls.reloads, 0);
    assert.equal(h.calls.runtimeMessages.filter(m => m.action === 'SAF_GET_NEXT_BILLING').length, 0);
    assert.equal(h.calls.runtimeMessages.some(m => m.action === 'SAF_CLOSE_PROFILE'), false);
  });
}

test('Thai processing text is not treated as a card decline', async () => {
  const h = createHarness({ pageUrl: OAICS, deferPendingCheck: true,
    submitResults: [{ status: 'error', source: 'page', message: 'กำลังประมวลผลการชำระเงิน' }, approved] });
  await h.api.runAutoFill({}, cards.slice(0, 2), { cardDelay: 0 }, { sessionId: 'oaics-thai-pending' });
  assert.equal(h.calls.submits, 1);
  assert.equal(h.calls.fills, 1);
  assert.equal(h.calls.reloads, 0);
});

test('Stop during the OAICS retry delay blocks consuming or submitting another card', async () => {
  let stopped = false;
  const h = createHarness({ pageUrl: OAICS, deferPendingCheck: true, submitResults: [declined, approved],
    onTimeout(_callback, delay, storage) {
      if (delay === 321) {
        storage._autofillCancelledSession_stop_retry = { sessionId: 'stop_retry', cancelledAt: Date.now() };
        stopped = true;
      }
    } });
  await h.api.runAutoFill({}, cards, { cardDelay: 321 }, { sessionId: 'stop_retry' });
  assert.equal(stopped, true);
  assert.equal(h.calls.submits, 1);
  assert.equal(h.calls.fills, 1);
  assert.equal(h.calls.reloads, 0);
});

test('late completion from the previous iframe fill cannot break the next OAICS card', async () => {
  const frame = new FakeElement({ tagName: 'IFRAME' });
  frame.contentWindow = { postMessage() {} };
  let h;
  h = createHarness({ pageUrl: OAICS, iframes: [frame], deferPendingCheck: true,
    submitResults: [declined, approved], onClear() {
      if (h.calls.paymentClears !== 2) return;
      const listener = h.calls.windowListeners.find(r => r.type === 'message').callback;
      listener({ origin: 'https://js.stripe.com', source: frame.contentWindow, data: {
        type: 'STRIPE_AUTOFILL_DONE', frameType: 'PAYMENT', cycleId: 1,
        success: false, error: 'stale fill response', results: { completion: { complete: false } }
      } });
    } });
  await h.api.runAutoFill({}, cards.slice(0, 2), { cardDelay: 0 }, { sessionId: 'oaics-stale-frame' });
  assert.equal(h.calls.submits, 2);
  assert.deepEqual(h.calls.fillOptions.map(r => r.includeAddress), [true, false]);
});

test('OAICS cannot queue a reload or reload on the final failed card', async () => {
  const h = createHarness({ pageUrl: OAICS, deferPendingCheck: true, submitResult: declined });
  const queued = await h.api.queueAutofillResumeAfterCheckoutReload({ billingInfo: {}, staticCards: cards,
    config: {}, lazyCards: false, totalCards: 3, nextIndex: 1, checkoutUrl: OAICS, sessionId: 'no-reload' });
  assert.equal(queued, false);
  assert.equal(h.storage._pendingCommand, undefined);
  await h.api.runAutoFill({}, cards.slice(0, 1), {}, { sessionId: 'last-oaics-card' });
  await h.api.finishAutofillRun('last-oaics-card', true, OAICS);
  assert.equal(h.calls.submits, 1);
  assert.equal(h.calls.reloads, 0);
});
