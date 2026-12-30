'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');
const source = name => fs.readFileSync(path.join(__dirname, '..', name), 'utf8');
const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
const checkout = index => 'https://chatgpt.com/checkout/openai_llc/oaics_' + String(index).padStart(32, 'a');
const csLive = index => 'https://chatgpt.com/checkout/openai_llc/cs_live_fixture_' + index;

function fixture() {
  let now = 1000000, nextId = 12, timerId = 0;
  let clickResult = { ok: true }, listenerAvailable = true, injectionFails = false;
  let createFails = false, createLosesResponse = false, otherActive = false, clickGate = null;
  const stored = {}, alarms = new Map(), timers = new Map();
  const summaryStates = new Map();
  const tabs = new Map([[11, { id: 11, windowId: 7, url: 'https://chatgpt.com/', status: 'complete' }]]);
  const calls = { messages: [], updates: [], creates: [], clicks: [], reports: [], injections: [], grades: 0,
    multiStarts: [], closeProfiles: [] };
  const multiStartResults = [];
  const chrome = {
    runtime: { id: 'fixture-extension' },
    storage: { session: {
      async get(key) { return { [key]: clone(stored[key]) }; },
      async set(values) { Object.assign(stored, clone(values)); },
      async remove(key) { delete stored[key]; }
    } },
    alarms: { async get(key) { return alarms.get(key); }, async create(key, value) { alarms.set(key, value); },
      async clear(key) { return alarms.delete(key); } },
    tabs: {
      async get(id) { if (!tabs.has(id)) throw new Error('closed'); return clone(tabs.get(id)); },
      async query(filter) { return Array.from(tabs.values()).filter(tab => filter.windowId === undefined || filter.windowId === tab.windowId).map(clone); },
      async update(id, changes) {
        if (!tabs.has(id)) throw new Error('closed');
        calls.updates.push({ tabId: id, ...changes });
        tabs.set(id, { ...tabs.get(id), ...changes, status: 'loading' });
        return clone(tabs.get(id));
      },
      async create(changes) {
        if (createFails) throw new Error('temporary create failure');
        const tab = { id: nextId++, windowId: changes.windowId, ...changes, status: 'complete' };
        tabs.set(tab.id, tab); calls.creates.push(clone(tab));
        if (createLosesResponse) { createLosesResponse = false; throw new Error('lost create response'); }
        return clone(tab);
      },
      async sendMessage(tabId, message) {
        calls.messages.push({ tabId, ...message });
        if (message.action === 'SAF_GRADED_WAIT_OFFER' && !listenerAvailable) throw new Error('no listener');
        return { ok: true };
      }
    },
    scripting: { async executeScript(details) {
      calls.injections.push(details);
      if (injectionFails) throw new Error('fixture injection failure');
      if (details.func) return [{ frameId: 0, result: { state: summaryStates.get(details.target.tabId) || 'ready' } }];
      listenerAvailable = true;
      return [];
    } }
  };
  const context = vm.createContext({ URL, chrome, crypto: webcrypto,
    Date: class extends Date { static now() { return now; } },
    setTimeout(fn, ms) { const id = ++timerId; timers.set(id, { fn, ms }); return id; },
    clearTimeout(id) { timers.delete(id); }
  });
  vm.runInContext(source('plus-checkout-shared.js'), context);
  vm.runInContext(source('graded-checkout-background.js'), context);
  const factory = context.__SAF_GRADED_CHECKOUT_FACTORY__;
  const deps = {
    grade() { calls.grades++; throw new Error('scoring must not be consulted'); },
    getTab: async tab => tab,
    otherWorkflowActive: async () => otherActive,
    report: async (...args) => { calls.reports.push(args); },
    startMultiTab: async (tab) => {
      calls.multiStarts.push(clone(tab));
      const result = multiStartResults.length ? multiStartResults.shift() : { ok: true, code: 'started' };
      if (result instanceof Error) throw result;
      return result;
    },
    closeProfile: async (run, tab, candidate) => {
      calls.closeProfiles.push({ runId: run.id, tabId: tab.id, identifier: candidate.identifier });
      return { ok: true, code: 'profile_close_scheduled' };
    },
    clickOffer: async (run, message) => { calls.clicks.push({ ...message }); if (clickGate) await clickGate; return clickResult; }
  };
  let workflow = factory.create(deps);
  const current = () => stored[factory.STORAGE_KEY];
  const sender = (tabId = current().tabId) => ({ id: chrome.runtime.id, frameId: 0, tab: { id: tabId }, url: tabs.get(tabId)?.url });
  return {
    tabs, stored, alarms, calls, timers, factory, current, summaryStates,
    get workflow() { return workflow; },
    start: () => workflow.start({ id: 11 }),
    async pricing() {
      const id = current().tabId;
      tabs.set(id, { ...tabs.get(id), status: 'complete' });
      await workflow.handleTabUpdated(id);
    },
    async click(extra = {}, from = sender()) {
      const run = current();
      return workflow.handleMessage({ action: 'SAF_GRADED_OFFER_CLICK', runId: run.id, attemptId: run.attemptId, ...extra }, from);
    },
    async ready(url, status = 'complete') {
      const id = current().tabId;
      tabs.set(id, { ...tabs.get(id), url, status });
      return workflow.handleTabUpdated(id);
    },
    advance(ms) { now += ms; },
    restart() { timers.clear(); workflow = factory.create(deps); },
    setClickResult(value) { clickResult = value; },
    setCreateFails(value) { createFails = value; },
    loseCreateResponse() { createLosesResponse = true; },
    setListener(value) { listenerAvailable = value; },
    setInjectionFails(value) { injectionFails = value; },
    setOtherActive(value) { otherActive = value; },
    setMultiStartResults(values) { multiStartResults.splice(0, multiStartResults.length, ...values); },
    setClickGate(value) { clickGate = value; },
    cancel(tabId = current().tabId) { return workflow.handleMessage({ action: 'SAF_GRADED_CANCEL', targetTabId: tabId }, {}); }
  };
}

test('Digit9 opens five completed tabs then starts multi-tab F8 exactly once', async () => {
  const f = fixture();
  await f.start();
  for (let i = 1; i <= 5; i++) {
    await f.pricing(); await f.click();
    const currentId = f.current().tabId;
    await f.ready(checkout(i), 'loading');
    assert.equal(f.calls.creates.length, i - 1, 'never create next tab before complete');
    const tab = f.tabs.get(currentId);
    tab.status = 'complete';
    await Promise.all([f.workflow.handleTabUpdated(currentId), f.workflow.handleTabUpdated(currentId)]);
    if (i < 5) assert.equal(f.current().completed.length, i);
  }
  assert.equal(await f.workflow.getActive(), null);
  assert.equal(f.calls.creates.length, 4);
  assert.equal(f.tabs.size, 5);
  assert.ok(Array.from(f.tabs.values()).every(tab => tab.status === 'complete' && f.factory.checkoutIdentity(tab.url)));
  assert.ok(f.calls.creates.every(tab => tab.windowId === 7));
  assert.equal(f.calls.grades, 0);
  assert.equal(f.calls.multiStarts.length, 1);
  assert.equal(f.calls.multiStarts[0].id, 11);
  assert.equal(f.alarms.size, 0);
  assert.ok(f.calls.reports.some(([text, type]) => type === 'done'
    && /đủ 5 tab/.test(text) && /Ctrl\+Shift\+5/.test(text)));
  assert.equal(f.calls.messages.some(m => /WAIT_BACK|F8/.test(m.action)), false);
});

test('a page error waits more than fifteen seconds before retrying navigation', async () => {
  const f = fixture(); await f.start(); await f.pricing();
  await f.workflow.handleNavigationError({ tabId: 11, frameId: 0, error: 'net::ERR_TIMED_OUT' });
  const updates = f.calls.updates.length;
  f.advance(15001); await f.workflow.resume();
  assert.equal(f.calls.updates.length, updates);
  f.advance(4999); await f.workflow.resume();
  assert.equal(f.calls.updates.length, updates + 1);
  await f.cancel();
});

test('Ctrl+Shift+9 closes the profile immediately when checkout resolves to cs_live', async () => {
  const f = fixture();
  await f.start(); await f.pricing(); await f.click();
  const result = await f.ready(csLive(1), 'loading');
  assert.equal(result.code, 'cslive_profile_close_scheduled');
  assert.equal(await f.workflow.getActive(), null);
  assert.deepEqual(f.calls.closeProfiles.map(item => item.tabId), [11]);
  assert.match(f.calls.closeProfiles[0].identifier, /^cs_live_/);
  assert.equal(f.calls.creates.length, 0);
  assert.equal(f.calls.multiStarts.length, 0);
});

test('multi-tab F8 handoff survives failure and worker restart without creating a sixth tab', async () => {
  const f = fixture();
  f.setMultiStartResults([{ ok: false, code: 'temporary' }, { ok: true, code: 'already_running' }]);
  await f.start();
  for (let i = 1; i <= 5; i++) {
    await f.pricing(); await f.click(); await f.ready(checkout(i));
  }
  assert.equal(f.current().state, 'START_MULTI_F8');
  assert.equal(f.calls.multiStarts.length, 1);
  assert.equal(f.calls.creates.length, 4);
  f.restart();
  f.advance(f.factory.RETRY_DELAY_MS);
  await f.workflow.resume();
  assert.equal(f.calls.multiStarts.length, 2);
  assert.equal(f.calls.creates.length, 4);
  assert.equal(await f.workflow.getActive(), null);
});

test('timeout retries indefinitely in the same tab until checkout completes', async () => {
  const f = fixture(); await f.start();
  const original = f.current().tabId;
  for (let i = 0; i < 10; i++) {
    await f.pricing(); await f.click();
    f.advance(f.factory.STEP_TIMEOUT_MS);
    await f.workflow.handleAlarm({ name: f.factory.ALARM_NAME });
    assert.equal(f.current().state, 'RETRY');
    f.advance(f.factory.PAGE_RETRY_DELAY_MS);
    await f.workflow.resume();
    assert.equal(f.current().tabId, original);
    assert.equal(f.calls.creates.length, 0);
  }
  await f.pricing(); await f.click(); await f.ready(checkout(1));
  assert.equal(f.current().completed.length, 1);
  assert.equal(f.calls.creates.length, 1);
  await f.cancel();
});

test('a completed tab reloading keeps its slot, including across a worker restart', async () => {
  const f = fixture(); await f.start(); await f.ready(checkout(1));
  Object.assign(f.tabs.get(11), { status: 'loading', pendingUrl: checkout(1) });
  await f.ready(checkout(2));
  assert.equal(f.current().tabId, 11, 'repair the still-open first slot');
  assert.equal(f.calls.creates.length, 1, 'a loading tab must never free a slot');
  f.restart(); await f.workflow.resume();
  assert.equal(f.current().tabId, 11);
  assert.equal(f.calls.creates.length, 1);
  delete f.tabs.get(11).pendingUrl;
  await f.ready(checkout(1));
  for (let i = 3; i <= 5; i++) await f.ready(checkout(i));
  assert.equal(await f.workflow.getActive(), null);
  assert.equal(f.calls.creates.length, 4);
  assert.equal(f.tabs.size, 5);
});

test('a previously completed tab navigating elsewhere is repaired without an extra tab', async () => {
  const f = fixture(); await f.start(); await f.ready(checkout(1));
  f.tabs.get(11).url = 'https://chatgpt.com/?cta_tab=personal&highlight_plan=plus&promo_campaign=plus-1-month-free#pricing';
  await f.ready(checkout(2));
  assert.equal(f.current().tabId, 11);
  assert.equal(f.calls.creates.length, 1);
  f.advance(f.factory.STEP_TIMEOUT_MS); await f.workflow.resume();
  f.advance(f.factory.PAGE_RETRY_DELAY_MS); await f.workflow.resume();
  assert.equal(f.calls.updates.at(-1).tabId, 11);
  assert.equal(f.calls.creates.length, 1);
  await f.cancel();
});

test('pre-existing checkout tabs in the same window are verified and reused toward five', async () => {
  const f = fixture();
  for (const id of [31, 32]) f.tabs.set(id, { id, windowId: 7, url: checkout(id), status: 'complete' });
  await f.start(); await f.ready(checkout(1));
  assert.equal(f.current().tabId, 31);
  await f.workflow.resume();
  assert.equal(f.current().tabId, 32);
  await f.workflow.resume();
  assert.equal(f.calls.creates.length, 1);
  for (let i = 4; i <= 5; i++) await f.ready(checkout(i));
  assert.equal(await f.workflow.getActive(), null);
  assert.equal(f.calls.creates.length, 2);
  assert.equal(f.tabs.size, 5);
});

test('starting with five checkouts creates no additional tab or pricing navigation', async () => {
  const f = fixture(); f.tabs.get(11).url = checkout(11);
  for (let id = 31; id <= 34; id++) f.tabs.set(id, { id, windowId: 7, url: checkout(id), status: 'complete' });
  await f.start();
  for (let i = 0; i < 5; i++) await f.workflow.resume();
  assert.equal(await f.workflow.getActive(), null);
  assert.equal(f.tabs.size, 5);
  assert.equal(f.calls.creates.length, 0);
  assert.equal(f.calls.updates.length, 0);
});

test('a checkout opened by the page during a batch is reused rather than ignored', async () => {
  const f = fixture(); await f.start(); await f.ready(checkout(1));
  f.tabs.set(31, { id: 31, windowId: 7, url: checkout(31), status: 'complete' });
  await f.ready(checkout(2));
  assert.equal(f.current().tabId, 31);
  assert.equal(f.calls.creates.length, 1);
  await f.workflow.resume();
  for (let i = 4; i <= 5; i++) await f.ready(checkout(i));
  assert.equal(await f.workflow.getActive(), null);
  assert.equal(f.calls.creates.length, 3);
  assert.equal(f.tabs.size, 5);
});

test('checkout summary retry waits on the same tab and survives wakeups and restart', async () => {
  const f = fixture(); await f.start();
  f.summaryStates.set(11, 'retry_dispatched');
  await f.ready(checkout(1));
  assert.equal(f.current().state, 'WAIT_SUMMARY_RETRY');
  assert.equal(f.current().completed.length, 0);
  f.summaryStates.set(11, 'retry_pending');
  await Promise.all(Array.from({ length: 10 }, () => f.workflow.resume()));
  f.restart(); await f.workflow.resume();
  assert.equal(f.current().tabId, 11);
  assert.equal(f.calls.creates.length, 0);
  f.summaryStates.delete(11); await f.workflow.resume();
  assert.equal(f.current().completed.length, 1);
  assert.equal(f.calls.creates.length, 1);
  await f.cancel();
});

test('summary error at #pricing retries before checkout navigation, including after restart', async () => {
  const f = fixture(); await f.start(); await f.pricing(); await f.click();
  const offers = f.calls.messages.filter(message => message.action === 'SAF_GRADED_WAIT_OFFER').length;
  f.summaryStates.set(11, 'retry_dispatched');
  await f.workflow.resume();
  assert.equal(f.current().state, 'WAIT_SUMMARY_RETRY');
  assert.equal(f.calls.injections.at(-1).args[0], 'https://chatgpt.com/?promo_campaign=plus-1-month-free#pricing');
  assert.equal(f.current().completed.length, 0);
  assert.equal(f.calls.creates.length, 0);
  f.summaryStates.set(11, 'retry_pending');
  f.restart(); await f.workflow.resume();
  assert.equal(f.current().tabId, 11);
  f.summaryStates.delete(11); await f.workflow.resume();
  assert.equal(f.calls.creates.length, 0, 'vanished alert on pricing is not a loaded checkout');
  assert.equal(f.calls.messages.filter(message => message.action === 'SAF_GRADED_WAIT_OFFER').length, offers);
  await f.ready(checkout(1));
  assert.equal(f.current().completed.length, 1);
  assert.equal(f.calls.creates.length, 1);
  await f.cancel();
});

test('pricing summary error is checked before starting the free-offer click loop', async () => {
  const f = fixture(); await f.start(); f.summaryStates.set(11, 'retry_dispatched');
  await f.pricing();
  assert.equal(f.current().state, 'WAIT_SUMMARY_RETRY');
  assert.equal(f.calls.messages.some(message => message.action === 'SAF_GRADED_WAIT_OFFER'), false);
  assert.equal(f.calls.creates.length, 0);
  await f.cancel();
});

test('a delayed pricing error is detected by polling without a navigation event', async () => {
  const f = fixture(); await f.start(); await f.pricing(); await f.click();
  f.advance(12000); f.summaryStates.set(11, 'retry_dispatched');
  await f.workflow.resume();
  assert.equal(f.current().state, 'WAIT_SUMMARY_RETRY');
  assert.equal(f.calls.injections.at(-1).target.tabId, 11);
  await f.cancel();
});

test('persistent pricing error respects backoff and retries on the same tab', async () => {
  const f = fixture(); await f.start(); await f.pricing(); await f.click();
  f.summaryStates.set(11, 'retry_pending'); await f.workflow.resume();
  f.advance(f.factory.STEP_TIMEOUT_MS); await f.workflow.resume();
  assert.equal(f.current().state, 'RETRY');
  await f.workflow.resume();
  assert.equal(f.calls.injections.at(-1).args[2], false);
  f.advance(f.factory.PAGE_RETRY_DELAY_MS); await f.workflow.resume();
  assert.equal(f.current().state, 'WAIT_OFFER');
  assert.equal(f.calls.updates.at(-1).tabId, 11);
  assert.equal(f.calls.creates.length, 0);
  await f.cancel();
});

test('persistent summary failure eventually restarts pricing in the same tab', async () => {
  const f = fixture(); await f.start();
  f.summaryStates.set(11, 'retry_pending'); await f.ready(checkout(1));
  f.advance(f.factory.STEP_TIMEOUT_MS); await f.workflow.resume();
  assert.equal(f.current().state, 'RETRY');
  f.advance(f.factory.PAGE_RETRY_DELAY_MS); await f.workflow.resume();
  assert.equal(f.current().state, 'WAIT_OFFER');
  assert.equal(f.calls.updates.at(-1).tabId, 11);
  assert.equal(f.calls.updates.at(-1).url, 'https://chatgpt.com/?promo_campaign=plus-1-month-free#pricing');
  assert.equal(f.calls.creates.length, 0);
  assert.equal(f.calls.injections.at(-1).args[2], false, 'do not dispatch a retry during backoff');
  await f.cancel();
});

test('failed DOM inspection cannot count an unverified checkout as loaded', async () => {
  const f = fixture(); await f.start(); f.setInjectionFails(true);
  await f.ready(checkout(1));
  assert.equal(f.current().completed.length, 0);
  assert.equal(f.calls.creates.length, 0);
  f.setInjectionFails(false); await f.workflow.resume();
  assert.equal(f.calls.creates.length, 1);
  await f.cancel();
});

test('an active F8 in an adopted checkout is left alone past the retry deadline', async () => {
  const f = fixture(); await f.start();
  f.summaryStates.set(11, 'other_workflow_running'); await f.ready(checkout(1));
  const updates = f.calls.updates.length;
  f.advance(10 * f.factory.STEP_TIMEOUT_MS); await f.workflow.resume();
  assert.equal(f.calls.updates.length, updates);
  assert.equal(f.current().tabId, 11);
  assert.equal(f.calls.creates.length, 0);
  await f.cancel();
});

test('page failures and injection failures retry rather than abandon the batch', async () => {
  const f = fixture(); await f.start(); f.setListener(false); f.setInjectionFails(true);
  await f.pricing();
  assert.equal(f.current().state, 'RETRY');
  f.advance(f.factory.PAGE_RETRY_DELAY_MS); f.setInjectionFails(false);
  await f.workflow.resume(); await f.pricing();
  assert.ok(f.calls.injections.length >= 2);
  await f.workflow.handleNavigationError({ tabId: 11, frameId: 0, error: 'net::ERR_TIMED_OUT' });
  assert.equal(f.current().state, 'RETRY');
  f.advance(f.factory.PAGE_RETRY_DELAY_MS); await f.workflow.resume();
  assert.equal(f.current().tabId, 11);
  await f.cancel();
});

test('worker restart restores the count, attempt and periodic alarm', async () => {
  const f = fixture(); await f.start(); await f.pricing(); await f.click(); await f.ready(checkout(1));
  const currentId = f.current().tabId;
  f.restart(); f.alarms.clear(); await f.workflow.resume();
  assert.equal(f.current().completed.length, 1);
  assert.equal(f.current().tabId, currentId);
  assert.ok(f.alarms.has(f.factory.ALARM_NAME));
  assert.equal(f.calls.creates.length, 1);
  await f.cancel();
});

test('a lost create response reuses the reserved new tab', async () => {
  const f = fixture(); await f.start(); await f.pricing(); await f.click();
  f.loseCreateResponse(); await f.ready(checkout(1));
  assert.equal(f.current().state, 'CREATE_TAB');
  assert.equal(f.calls.creates.length, 1);
  f.restart(); f.advance(f.factory.RETRY_DELAY_MS); await f.workflow.resume();
  assert.equal(f.calls.creates.length, 1);
  assert.equal(f.current().tabId, 12);
  assert.equal(f.tabs.get(11).url, checkout(1));
  await f.cancel();
});

test('a lost create response is adopted before repairing a reloading completed tab', async () => {
  const f = fixture(); await f.start(); f.loseCreateResponse(); await f.ready(checkout(1));
  f.tabs.get(11).status = 'loading';
  f.restart(); f.advance(f.factory.RETRY_DELAY_MS); await f.workflow.resume();
  assert.equal(f.current().tabId, 12, 'do not orphan the already-created reservation');
  assert.equal(f.calls.creates.length, 1);
  await f.ready(checkout(2));
  assert.equal(f.current().tabId, 11);
  await f.ready(checkout(1));
  for (let i = 3; i <= 5; i++) await f.ready(checkout(i));
  assert.equal(await f.workflow.getActive(), null);
  assert.equal(f.calls.creates.length, 4);
  assert.equal(f.tabs.size, 5);
});

test('tab creation failures never navigate the successful previous checkout', async () => {
  const f = fixture(); await f.start(); await f.pricing(); await f.click();
  f.setCreateFails(true); await f.ready(checkout(1));
  const oldUpdates = f.calls.updates.filter(item => item.tabId === 11).length;
  for (let i = 0; i < 3; i++) { f.advance(f.factory.RETRY_DELAY_MS); await f.workflow.resume(); }
  assert.equal(f.calls.updates.filter(item => item.tabId === 11).length, oldUpdates);
  assert.equal(f.tabs.get(11).url, checkout(1));
  f.setCreateFails(false); f.advance(f.factory.RETRY_DELAY_MS); await f.workflow.resume();
  assert.equal(f.current().tabId, 12);
  await f.cancel();
});

test('Stop also recognizes the reserved blank tab after a lost create response', async () => {
  const f = fixture(); await f.start(); await f.pricing(); await f.click();
  f.loseCreateResponse(); await f.ready(checkout(1));
  assert.equal((await f.cancel(12)).code, 'cancelled');
  assert.equal(await f.workflow.getActive(), null);
  f.advance(f.factory.RETRY_DELAY_MS); await f.workflow.resume();
  assert.equal(f.calls.creates.length, 1);
});

test('stale attempts and untrusted senders cannot click or restart a current attempt', async () => {
  const f = fixture(); await f.start(); await f.pricing();
  assert.equal((await f.click({}, { id: 'other', frameId: 0, tab: { id: 11 } })).code, 'sender_rejected');
  assert.equal((await f.click({}, { id: 'fixture-extension', frameId: 1, tab: { id: 11 } })).code, 'sender_rejected');
  assert.equal((await f.click({ attemptId: 'previous-attempt' })).code, 'workflow_changed');
  assert.equal(f.calls.clicks.length, 0);
  const old = f.current().attemptId;
  f.advance(f.factory.STEP_TIMEOUT_MS); await f.workflow.resume();
  f.advance(f.factory.PAGE_RETRY_DELAY_MS); await f.workflow.resume(); await f.pricing();
  assert.notEqual(f.current().attemptId, old);
  assert.equal((await f.click({ attemptId: old })).code, 'workflow_changed');
  await f.cancel();
});

test('ambiguous clicks wait for navigation before retrying and pre-dispatch failures can retry', async () => {
  const f = fixture(); await f.start(); await f.pricing();
  f.setClickResult({ ok: false, code: 'click_target_obscured' });
  assert.equal((await f.click()).code, 'click_target_obscured');
  assert.equal(f.current().state, 'WAIT_OFFER');
  f.setClickResult({ ok: false, code: 'trusted_click_failed' });
  assert.equal((await f.click()).code, 'click_outcome_unknown');
  assert.equal(f.current().state, 'WAIT_CHECKOUT');
  assert.equal((await f.click()).code, 'workflow_changed');
  await f.cancel();
});

test('Stop from a completed owned tab cancels an in-flight click and all future retries', async () => {
  const f = fixture(); await f.start(); await f.pricing(); await f.click(); await f.ready(checkout(1)); await f.pricing();
  let release; f.setClickGate(new Promise(resolve => { release = resolve; }));
  const pendingClick = f.click();
  await new Promise(resolve => setImmediate(resolve));
  const cancellation = f.cancel(11);
  release();
  await pendingClick; assert.equal((await cancellation).code, 'cancelled');
  f.advance(10 * f.factory.STEP_TIMEOUT_MS); await f.workflow.resume();
  assert.equal(await f.workflow.getActive(), null);
  assert.equal(f.calls.creates.length, 1);
  assert.equal(f.alarms.size, 0);
});

test('an unrelated tab cannot cancel or create a second batch', async () => {
  const f = fixture(); await f.start();
  assert.equal((await f.cancel(99)).code, 'wrong_tab');
  assert.equal((await f.workflow.start({ id: 99 })).code, 'already_running');
  assert.equal(f.current().tabId, 11);
  assert.equal(f.calls.creates.length, 0);
  await f.cancel();
});

test('closing the current tab stops the run, while a closed completed tab is no longer counted', async () => {
  const f = fixture(); await f.start(); await f.pricing(); await f.click(); await f.ready(checkout(1));
  f.tabs.delete(11); await f.workflow.handleTabRemoved(11);
  assert.equal(f.current().completed.length, 0);
  const current = f.current().tabId;
  f.tabs.delete(current); await f.workflow.handleTabRemoved(current);
  assert.equal(await f.workflow.getActive(), null);
});

test('supported checkout URLs are matched structurally, without score or UUID-version filtering', () => {
  const f = fixture();
  for (const url of [checkout(1), checkout(2) + '?numSeats=5', 'https://checkout.stripe.com/c/pay/cs_live_fixture']) {
    assert.ok(f.factory.checkoutIdentity(url), url);
  }
  for (const url of [checkout(1).replace('https:', 'http:'), checkout(1).replace('chatgpt.com', 'chatgpt.com.evil.test'),
    checkout(1).replace('chatgpt.com', 'user@chatgpt.com'), checkout(1).replace('chatgpt.com', 'chatgpt.com:444'),
    'https://chatgpt.com/#pricing', 'https://chatgpt.com/checkout/openai_llc/oaics_bad']) {
    assert.equal(f.factory.checkoutIdentity(url), null, url);
  }
});

test('Ctrl+Shift+9 recognizes only the Plus one-month promo pricing route', () => {
  const f = fixture();
  assert.equal(f.factory.isPricingUrl('https://chatgpt.com/?cta_tab=personal&highlight_plan=plus&promo_campaign=plus-1-month-free#pricing'), true);
  assert.equal(f.factory.isPricingUrl('https://chatgpt.com/?cta_tab=personal&highlight_plan=plus&promo_campaign=plus-1-month-free#pricing&source=retry'), true);
  for (const url of [
    'https://chatgpt.com/#pricing',
    'https://chatgpt.com/?promo_campaign=other#pricing',
    'http://chatgpt.com/?promo_campaign=plus-1-month-free#pricing',
    'https://chatgpt.com.evil.test/?promo_campaign=plus-1-month-free#pricing'
  ]) assert.equal(f.factory.isPricingUrl(url), false, url);
});

test('an old scoring run resumes as the first tab of a batch without consulting a grade', async () => {
  const f = fixture();
  f.stored[f.factory.STORAGE_KEY] = { id: 'old-run', tabId: 11, state: 'WAIT_BACK', score: 1, tier: 'F' };
  f.tabs.get(11).url = checkout(1);
  await f.workflow.resume();
  assert.equal(f.current().version, 2);
  assert.equal(f.current().completed.length, 1);
  assert.equal(Object.hasOwn(f.current(), 'score'), false);
  assert.equal(f.calls.grades, 0);
  await f.cancel();
});

test('manifest and runtime wiring expose the new batch while preserving shortcuts', () => {
  const manifest = JSON.parse(source('manifest.json'));
  assert.equal(manifest.commands['saf-graded-checkout'].suggested_key.default, 'Ctrl+Shift+9');
  assert.equal(manifest.commands['saf-import-data'].suggested_key.default, 'Ctrl+Shift+7');
  assert.match(manifest.commands['saf-graded-checkout'].description, /five checkout tabs/i);
  assert.ok(manifest.permissions.includes('alarms'));
  assert.doesNotMatch(source('background.js'), /'checkout-grade\.js'|gradeCheckoutUrl/);
  assert.match(source('background.js'), /startMultiTab:[\s\S]*?MULTI_TAB_F8_BACKGROUND\.start\(anchor\)/);
  assert.match(source('content.js'), /isSaveLiveCardHotkey[\s\S]*?SAF_RUN_F9_WORKFLOW/);
});

test('durable Auto Create receipt binds one run across lost response and worker restart', async () => {
  const f=fixture(), local={}, tab=f.tabs.get(11);
  const handoff={jobId:'fixture_nonce',profileId:'a'.repeat(24),requestId:'request-one',documentId:'doc',tabId:11,loginAttemptId:'login-one',expiresAt:1035000};
  const options={handoff, current:async()=>true, ledger:{
    async get(k){return {[k]:clone(local[k])}},async set(v){Object.assign(local,clone(v))}
  }};
  const first=await f.workflow.start(tab,options);
  assert.equal(first.code,'created');
  assert.equal(Object.values(local)[0].runId,f.current().id);
  f.restart();
  assert.equal((await f.workflow.start(tab,options)).code,'same_run');
  assert.equal((await f.workflow.start(tab,{...options,handoff:{...handoff,documentId:'other'}})).ok,false);
  assert.equal(f.calls.updates.length,1);
  f.advance(35001);
  assert.equal((await f.workflow.start(tab,options)).ok,false);
});

for (const fault of ['cancel','storage','lost']) test('handoff fails closed on '+fault, async () => {
  const f=fixture(), local={}, tab=f.tabs.get(11);
  let current=true;
  const handoff={jobId:'fixture_nonce',profileId:'a'.repeat(24),requestId:'request-one',documentId:'doc',tabId:11,loginAttemptId:'login-one',expiresAt:1035000};
  const options={handoff, current:async()=>current, ledger:{
    async get(k){return {[k]:clone(local[k])}},async set(v){
      if(fault==='storage') throw Error('disk');
      Object.assign(local,clone(v));
      if(fault==='lost') throw Error('lost');
      current=false;
    }
  }};
  assert.equal((await f.workflow.start(tab,options).catch(()=>({ok:false}))).ok,false);
  f.restart();
  current=true;
  assert.equal((await f.workflow.start(tab,{...options,queryOnly:true})).ok,false);
  assert.equal(f.calls.updates.length,0);
});

test('pending handoff survives restart and navigation errors without redispatch', async () => {
  const f = fixture(), local = {};
  const handoff = {jobId:'pending',tabId:11,requestId:'req',expiresAt:1035000};
  const ledger = {async get(k){return {[k]:local[k]}},async set(v){
    Object.assign(local,clone(v));
    if (Object.values(v)[0].state === 'created') throw Error('crash');
  }};
  const options = {handoff,ledger,current:async()=>true};
  await assert.rejects(f.workflow.start(f.tabs.get(11), options), /crash/);
  f.restart();
  await f.workflow.handleNavigationError({tabId:11,frameId:0});
  await f.workflow.resume();
  assert.equal(f.current().state,'HANDOFF_PENDING');
  assert.equal((await f.workflow.start(f.tabs.get(11), options)).ok,false);
  assert.equal(f.calls.updates.length,0);
});

function cancellationHandoff(jobId, records, current = async () => true) {
  return { handoff: { jobId, profileId: 'a'.repeat(24), requestId: 'request-' + jobId,
    documentId: 'doc', tabId: 11, loginAttemptId: 'login-' + jobId, expiresAt: 1035000 },
    current, ledger: {
      async get(key) { return { [key]: clone(records[key]) }; },
      async set(values) { Object.assign(records, clone(values)); }
    } };
}

test('handoff cancellation permits an independent job only after stop and never replays the old owner', async () => {
  const f = fixture(), records = {}, tab = f.tabs.get(11);
  const first = cancellationHandoff('first', records), second = cancellationHandoff('second', records);
  assert.equal((await f.workflow.start(tab, first)).code, 'created');
  const stopping = f.cancel(11);
  const queued = f.workflow.start(tab, second);
  assert.equal((await stopping).code, 'cancelled');
  assert.equal((await queued).code, 'handoff_unconfirmed');
  assert.equal(f.current(), undefined);
  assert.equal((await f.workflow.start(tab, first)).code, 'handoff_unconfirmed');
  assert.equal((await f.workflow.start(tab, { ...second, queryOnly: true })).code, 'handoff_unconfirmed');
  assert.equal(f.calls.updates.length, 1);
  assert.equal((await f.workflow.start(tab, second)).code, 'created');
  assert.equal(f.calls.updates.length, 2);
  assert.equal(f.current().handoff.jobId, 'second');
  f.restart();
  assert.equal((await f.workflow.start(tab, first)).code, 'handoff_unconfirmed');
  assert.equal(f.calls.updates.length, 2);
});

test('handoff cancellation after reservation suppresses navigation and keeps the cancelled receipt', async () => {
  const f = fixture(), records = {}, tab = f.tabs.get(11);
  let stopping;
  const first = cancellationHandoff('first', records, async () => {
    if (f.current() && !stopping) stopping = f.cancel(11);
    return true;
  });
  assert.equal((await f.workflow.start(tab, first)).code, 'handoff_unconfirmed');
  assert.equal((await stopping).code, 'cancelled');
  assert.equal(records.graded_receipt_v1_first.state, 'reserved');
  assert.equal((await f.workflow.start(tab, first)).code, 'handoff_unconfirmed');
  assert.equal(f.calls.updates.length, 0);
  assert.equal((await f.workflow.start(tab, cancellationHandoff('second', records))).code, 'created');
  assert.equal(f.calls.updates.length, 1);
});
