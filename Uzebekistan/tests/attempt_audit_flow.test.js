'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHarness, FakeElement } = require('./content_submit.test.js');
const ID = '11111111-1111-4111-8111-111111111111';
const card = { number: '4242424242424242', expiry: '12/30', cvc: '123', routeLength: 8, routePrefix: '42424242' };
const failure = { status: 'error', terminalFailure: true, message: 'Your card was declined.' };
const offer = { status: 'error', message: 'ไม่สามารถใช้ข้อเสนอนี้ได้', failureClass: 'offer_unavailable' };

for (const outcome of [{ status: 'success' }, failure, offer, { status: 'timeout' }]) {
  test('write-ahead and result share UUID: ' + (outcome.failureClass || outcome.status), async () => {
    const page = createHarness({ deferPendingCheck: true, exerciseAttemptLifecycle: true, submitResult: outcome,
      runtimeHandler(message) {
        if (message.action === 'SAF_RECORD_ATTEMPT_STARTED') return { ok: true, attemptId: ID };
        return { ok: true, attemptId: ID };
      }
    });
    await page.api.runAutoFill({}, [card], {}, { sessionId: 'audit-lifecycle-test' });
    const events = page.calls.runtimeMessages.filter(m => m.action.startsWith('SAF_RECORD_ATTEMPT_'));
    assert.equal(events[0].action, 'SAF_RECORD_ATTEMPT_STARTED');
    assert.equal(events[0].event.requestId, 'f9-attempt-audit-lifecycle-test-1-started');
    assert.equal(events.length, outcome.status === 'timeout' ? 1 : 2);
    if (events.length === 2) {
      assert.equal(events[1].action, 'SAF_RECORD_ATTEMPT_RESULT');
      assert.equal(events[1].event.attemptId, ID);
      assert.equal(events[1].event.requestId, 'f9-attempt-audit-lifecycle-test-1-result');
      assert.equal(events[1].event.outcome, outcome.status === 'success' ? 'success' : 'failure');
    }
    if (outcome.failureClass) {
      assert.equal(events[1].event.failureClass, 'offer_unavailable');
      assert.equal(events[1].event.countsAsFailure, false);
    }
    assert.equal(page.calls.submits, 1);
    assert.equal(events.some(m => Object.hasOwn(m.event, 'cvc')), false);
    const previewWithId = page.calls.runtimeMessages.find(m => m.action === 'CARD_PROGRESS' && m.progress.attemptId === ID);
    assert.ok(previewWithId, 'F9 progress preserves attempt UUID');
  });
}

test('failed write-ahead prevents checkout submission', async () => {
  const page = createHarness({ deferPendingCheck: true, exerciseAttemptLifecycle: true, submitResult: { status: 'success' },
    runtimeHandler(message) { return message.action === 'SAF_RECORD_ATTEMPT_STARTED' ? { ok: false, code: 'attempt_event_io_failed' } : { ok: true }; }
  });
  await page.api.runAutoFill({}, [card, card], {}, { sessionId: 'audit-start-failed' });
  assert.equal(page.calls.submits, 0);
  assert.equal(page.calls.runtimeMessages.some(m => m.action === 'SAF_RECORD_ATTEMPT_RESULT'), false);
});

test('real click helper waits for the write-ahead callback', async () => {
  const page = createHarness({ deferPendingCheck: true });
  const button = new FakeElement({ text: 'Subscribe', parentElement: page.body });
  page.document.hitTarget = button;
  page.api.prepareSubmitCycleForTest(77, 'audit-click-order');
  const order = [];
  button.addEventListener('click', () => order.push('click'));
  const result = await page.api.clickSubmit({}, 77, async () => { await Promise.resolve(); order.push('started'); });
  assert.equal(result.ok, true);
  assert.deepEqual(order, ['started', 'click']);
});

test('STOP during write-ahead blocks the actual click', async () => {
  const page = createHarness({ deferPendingCheck: true });
  const button = new FakeElement({ text: 'Subscribe', parentElement: page.body });
  page.document.hitTarget = button;
  page.api.prepareSubmitCycleForTest(77, 'audit-cancel');
  let clicks = 0;
  button.addEventListener('click', () => { clicks += 1; });
  const result = await page.api.clickSubmit({}, 77, async () => {
    await new Promise(resolve => page.calls.runtimeListeners[0]({ action: 'STOP_AUTOFILL', sessionId: 'audit-cancel' }, {}, resolve));
  });
  assert.equal(result.reason, 'stopped');
  assert.equal(clicks, 0);
});

test('plain imported card sends null routing fields through started and result', async () => {
  const plain = { number: card.number, expiry: card.expiry, cvc: card.cvc };
  const page = createHarness({ deferPendingCheck: true, exerciseAttemptLifecycle: true, submitResult: { status: 'success' },
    runtimeHandler() { return { ok: true, attemptId: ID }; }
  });
  await page.api.runAutoFill({}, [plain], {}, { sessionId: 'plain-card-no-route' });
  const events = page.calls.runtimeMessages.filter(m => m.action.startsWith('SAF_RECORD_ATTEMPT_'));
  assert.equal(events.length, 2);
  for (const { event } of events) {
    assert.equal(event.routeLength, null);
    assert.equal(event.routePrefix, null);
  }
  assert.equal(page.calls.submits, 1);
});

test('multi-tab F8 reports ready, dispatched and result in order', async () => {
  const page = createHarness({ deferPendingCheck: true, exerciseAttemptLifecycle: true,
    submitResult: failure, runtimeHandler(message) {
      if (message.action === 'SAF_MULTI_F8_SUBMIT_READY') return { ok: true, granted: true };
      if (message.action === 'SAF_RECORD_ATTEMPT_STARTED') return { ok: true, attemptId: ID };
      return { ok: true, attemptId: ID };
    }
  });
  await page.api.runAutoFill({}, [card], {}, { sessionId: 'multi-f8-result-order', multiTab: true });
  const actions = page.calls.runtimeMessages.map(message => message.action).filter(Boolean);
  const ready = actions.indexOf('SAF_MULTI_F8_SUBMIT_READY');
  const started = actions.indexOf('SAF_RECORD_ATTEMPT_STARTED');
  const dispatched = actions.indexOf('SAF_MULTI_F8_SUBMIT_DISPATCHED');
  const result = actions.indexOf('SAF_MULTI_F8_SUBMIT_RESULT');
  assert.ok(ready >= 0 && ready < started && started < dispatched && dispatched < result, actions.join(','));
  const resultMessage = page.calls.runtimeMessages[result];
  assert.equal(resultMessage.status, 'error');
  assert.equal(resultMessage.offerUnavailable, false);
});
