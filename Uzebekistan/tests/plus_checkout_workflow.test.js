'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');

const PROJECT_ROOT = path.resolve(__dirname, '..');

function loadBackground(stored = {}, options = {}) {
  const reports = [];
  let hookInstallations = 0;
  let canonicalizationRuns = 0;
  const timers = [];
  const tabStates = new Map();
  for (const tabState of options.initialTabs || []) tabStates.set(tabState.id, { ...tabState });
  const tabUpdates = [];
  const chrome = {
    runtime: { id: 'fixture-extension', lastError: null },
    storage: {
      session: {
        async get(key) { return { [key]: stored[key] }; },
        async set(values) { Object.assign(stored, values); },
        async remove(key) { delete stored[key]; }
      }
    },
    tabs: {
      async query() { return []; },
      async get(tabId) {
        options.onTabGet?.(tabStates, tabId);
        return tabStates.get(tabId) || null;
      },
      async update(tabId, changes) {
        const requestedUrl = changes.url;
        const effectiveUrl = options.decoratePromoUrl && requestedUrl === 'https://chatgpt.com/?promo_campaign=plus-1-month-free#pricing'
          ? `${requestedUrl}&gla_job=fixture&gla_port=38476`
          : requestedUrl;
        const next = {
          ...(tabStates.get(tabId) || { id: tabId }),
          ...changes,
          ...(effectiveUrl ? { url: effectiveUrl } : {}),
          status: 'complete'
        };
        tabStates.set(tabId, next);
        tabUpdates.push({ tabId, ...changes });
        return next;
      },
      async sendMessage(_tabId, message) {
        if (message.action === 'SAF_PLUS_CHECKOUT_PING') return options.ping?.() ?? { ok: true };
        if (message.action === 'PING') return options.toastPing?.() ?? { pong: true };
        if (message.action === 'SAF_PLUS_CHECKOUT_BEGIN') return { ok: true, code: options.beginCode };
        return { ok: true };
      }
    },
    scripting: {
      async executeScript(details) {
        if (Array.isArray(details?.files)) {
          hookInstallations += 1;
          return [];
        }
        canonicalizationRuns += 1;
        const current = tabStates.get(details.target.tabId) || { id: details.target.tabId };
        tabStates.set(details.target.tabId, {
          ...current,
          url: 'https://chatgpt.com/?promo_campaign=plus-1-month-free#pricing',
          status: 'complete'
        });
        return [{ result: { ok: true, changed: true } }];
      }
    }
  };
  const context = vm.createContext({
    URL,
    console,
    Math,
    Date: options.Date || Date,
    crypto: webcrypto,
    TextEncoder,
    setTimeout: (callback, ms) => { timers.push(ms); return setTimeout(callback, ms); },
    clearTimeout,
    chrome,
    __SAF_THAI_ADDRESS_RUNTIME__: options.billingRuntime
  });
  for (const file of ['plus-checkout-shared.js', 'plus-checkout-background.js']) {
    vm.runInContext(fs.readFileSync(path.join(PROJECT_ROOT, file), 'utf8'), context, { filename: file });
  }
  return {
    api: context.__SAF_PLUS_CHECKOUT_BACKGROUND__,
    reports,
    stored,
    timers,
    tabUpdates,
    get hookInstallations() { return hookInstallations; },
    get canonicalizationRuns() { return canonicalizationRuns; },
    report: async (message, type) => reports.push({ message, type })
  };
}

const tab = { id: 9, url: 'https://chatgpt.com/' };

test('Ctrl+Shift+8 matching survives missing KeyboardEvent.code on localized layouts', () => {
  const context = vm.createContext({ URL });
  vm.runInContext(fs.readFileSync(path.join(PROJECT_ROOT, 'plus-checkout-shared.js'), 'utf8'), context);
  const matches = context.__SAF_PLUS_CHECKOUT_SHARED__.isCtrlShiftDigit8;
  assert.equal(matches({ ctrlKey: true, shiftKey: true, code: 'Digit8', key: '*' }), true);
  assert.equal(matches({ ctrlKey: true, shiftKey: true, code: '', key: '*', keyCode: 56 }), true);
  assert.equal(matches({ ctrlKey: true, shiftKey: true, code: 'NumpadMultiply', key: '*', keyCode: 106 }), false);
  assert.equal(matches({ ctrlKey: true, shiftKey: false, code: 'Digit8', key: '8' }), false);
});

test('simultaneous shortcut sources acquire only one checkout workflow', async () => {
  const fixture = loadBackground();
  const results = await Promise.all([
    fixture.api.start(tab, { report: fixture.report }),
    fixture.api.start(tab, { report: fixture.report })
  ]);
  assert.equal(results.filter((result) => result.ok).length, 1);
  assert.equal(fixture.hookInstallations, 1);
});

test('a stalled status reporter cannot block promo navigation', async () => {
  const fixture = loadBackground();
  const startedAt = Date.now();
  const result = await fixture.api.start(tab, {
    report: () => new Promise(() => {})
  });
  const elapsedMs = Date.now() - startedAt;

  assert.equal(result.ok, true);
  assert.equal(fixture.tabUpdates.length, 1);
  assert.equal(
    fixture.tabUpdates[0].url,
    'https://chatgpt.com/?promo_campaign=plus-1-month-free#pricing'
  );
  assert.equal(fixture.hookInstallations, 1);
  assert.ok(elapsedMs < 2000, `stalled reporting delayed startup for ${elapsedMs}ms`);
});

test('independent extension contexts keep Plus workflow locks isolated', async () => {
  const firstProfile = loadBackground({});
  const secondProfile = loadBackground({});
  const firstTab = { id: 101, url: 'https://chatgpt.com/' };
  const secondTab = { id: 202, url: 'https://chatgpt.com/' };
  const runId = 'plus-shared-fixture-run-id';
  const sessionId = 'cs_live_shared_fixture_session';

  const [firstStarted, secondStarted] = await Promise.all([
    firstProfile.api.start(firstTab, { runId, report: firstProfile.report }),
    secondProfile.api.start(secondTab, { runId, report: secondProfile.report })
  ]);

  assert.equal(firstStarted.ok, true);
  assert.equal(secondStarted.ok, true);
  assert.equal(firstProfile.stored[firstProfile.api.STORAGE_KEY].tabId, firstTab.id);
  assert.equal(secondProfile.stored[secondProfile.api.STORAGE_KEY].tabId, secondTab.id);

  const response = (profile) => profile.api.handleRuntimeMessage({
    action: 'SAF_PLUS_CHECKOUT_EVENT',
    event: 'CHECKOUT_RESPONSE',
    runId,
    payload: {
      ok: true,
      status: 200,
      provider: 'stripe',
      sessionId,
      checkoutUrl: `https://checkout.stripe.com/c/pay/${sessionId}`,
      requestPayloadVerified: true
    }
  }, { id: 'fixture-extension', tab: profile === firstProfile ? firstTab : secondTab });
  await Promise.all([response(firstProfile), response(secondProfile)]);

  const ready = (profile) => profile.api.handleRuntimeMessage({
    action: 'SAF_PLUS_CHECKOUT_PAGE_READY',
    href: `https://checkout.stripe.com/c/pay/${sessionId}`,
    readyState: 'complete',
    evidence: {
      pageLoaded: true,
      interactive: true,
      planName: 'plus',
      currency: 'THB',
      freeOffer: true,
      amountDueToday: 0
    }
  }, { id: 'fixture-extension', tab: profile === firstProfile ? firstTab : secondTab });
  const [firstCompleted, secondCompleted] = await Promise.all([
    ready(firstProfile),
    ready(secondProfile)
  ]);

  assert.equal(firstCompleted.code, 'checkout_ready');
  assert.equal(secondCompleted.code, 'checkout_ready');
  assert.equal(firstProfile.api.getActiveRun(), null);
  assert.equal(secondProfile.api.getActiveRun(), null);
  assert.equal(firstProfile.stored[firstProfile.api.STORAGE_KEY], undefined);
  assert.equal(secondProfile.stored[secondProfile.api.STORAGE_KEY], undefined);
});

test('shortcut opens the canonical free-offer pricing URL before installing the hook', async () => {
  const fixture = loadBackground();
  const result = await fixture.api.start(tab, { report: fixture.report });
  assert.equal(result.ok, true);
  assert.equal(fixture.tabUpdates.length, 1);
  assert.equal(
    fixture.tabUpdates[0].url,
    'https://chatgpt.com/?promo_campaign=plus-1-month-free#pricing'
  );
  assert.equal(fixture.hookInstallations, 1);
});

test('Operator hash metadata is removed before the checkout hook is installed', async () => {
  const fixture = loadBackground({}, { decoratePromoUrl: true });
  const result = await fixture.api.start(tab, { report: fixture.report });
  assert.equal(result.ok, true);
  assert.equal(
    fixture.tabUpdates[0].url,
    'https://chatgpt.com/?promo_campaign=plus-1-month-free#pricing'
  );
  assert.equal(fixture.canonicalizationRuns, 1);
  assert.equal(fixture.hookInstallations, 1);
});

test('promo page resumes a persisted workflow after an MV3 worker restart', async () => {
  const now = Date.now();
  const tabId = 303;
  const runId = 'plus-resume-after-worker-restart';
  const stored = {
    _safPlusCheckoutWorkflow: {
      id: runId,
      tabId,
      state: 'NAVIGATING_PROMO',
      source: 'extension-command',
      startedAt: now,
      responseSeen: false,
      expectedSessionHash: '',
      updatedAt: now
    }
  };
  const fixture = loadBackground(stored, {
    initialTabs: [{
      id: tabId,
      url: 'https://chatgpt.com/?promo_campaign=plus-1-month-free#pricing',
      status: 'complete'
    }]
  });

  const result = await fixture.api.handleRuntimeMessage({
    action: 'SAF_PLUS_CHECKOUT_RESUME_PROMO'
  }, { id: 'fixture-extension', tab: { id: tabId } });

  assert.equal(result.ok, true);
  assert.equal(result.code, 'started');
  assert.equal(fixture.hookInstallations, 1);
  assert.equal(stored[fixture.api.storageKeyFor(tabId)].state, 'WAITING_CHECKOUT_RESPONSE');
});

test('a ten-minute offer wait survives worker restart and keeps the same workflow identity', async () => {
  const oldTime = Date.now() - 10 * 60_000;
  const runId = 'plus-long-offer-wait';
  const stored = { _safPlusCheckoutWorkflow: {
    id: runId, tabId: 303, state: 'WAITING_OFFER', source: 'shortcut',
    startedAt: oldTime, updatedAt: oldTime, responseSeen: false, waitWithoutDeadline: true
  } };
  const f = loadBackground(stored, {
    initialTabs: [{ id: 303, url: 'https://chatgpt.com/?promo_campaign=plus-1-month-free#pricing', status: 'complete' }],
    beginCode: 'waiting_offer'
  });
  const resumed = await f.api.handleRuntimeMessage({ action: 'SAF_PLUS_CHECKOUT_RESUME_PROMO' }, { id: 'fixture-extension', tab: { id: 303 } });
  assert.equal(resumed.ok, true);
  assert.equal(f.api.getActiveRun().id, runId);
  assert.equal(stored[f.api.storageKeyFor(303)].state, 'WAITING_OFFER');
  assert.equal(stored[f.api.storageKeyFor(303)].waitWithoutDeadline, true);
  assert.equal(f.timers.includes(90_000), false);
  await f.api.handleTabRemoved(303);
  assert.equal(f.api.getActiveRun(), null);
  assert.equal(stored._safPlusCheckoutWorkflow, undefined);
});

test('slow promo navigation and late content readiness remain pending past the old deadlines', async () => {
  let now = Date.now(), checks = 0, pings = 0;
  const f = loadBackground({}, {
    Date: { now: () => now }, beginCode: 'waiting_offer',
    onTabGet(tabs, tabId) {
      const tab = tabs.get(tabId);
      if (!tab) return;
      now += 60_000;
      tab.status = ++checks > 2 ? 'complete' : 'loading';
    },
    ping: () => { now += 60_000; return { ok: ++pings > 2 }; }
  });
  assert.equal((await f.api.start(tab, { report: f.report })).ok, true);
  assert.ok(checks >= 3);
  assert.ok(pings >= 3);
  assert.equal(f.api.getActiveRun().state, 'WAITING_OFFER');
  assert.equal(f.timers.includes(90_000), false);
  await f.api.handleTabRemoved(tab.id);
});

test('an old indefinite wait blocks a duplicate trigger only while its tab exists', async () => {
  const saved = { id: 'old-wait', tabId: 303, state: 'WAITING_OFFER', startedAt: Date.now() - 600_000,
    updatedAt: Date.now() - 600_000, waitWithoutDeadline: true };
  const active = loadBackground({ _safPlusCheckoutWorkflow: saved }, { initialTabs: [{id:303,url:'https://chatgpt.com/'}] });
  assert.equal((await active.api.start({ id: 303, url: 'https://chatgpt.com/' })).code, 'workflow_already_running');
  assert.equal((await active.api.start(tab)).ok, true, 'another tab may start independently');
  await active.api.handleTabRemoved(tab.id);
  await active.api.handleTabRemoved(303);
  const closed = loadBackground({ _safPlusCheckoutWorkflow: saved });
  assert.equal((await closed.api.start(tab)).ok, true);
  await closed.api.handleTabRemoved(tab.id);
});

test('a response without a cs_live session cannot complete', async () => {
  const fixture = loadBackground();
  const started = await fixture.api.start(tab, { report: fixture.report });
  const result = await fixture.api.handleRuntimeMessage({
    action: 'SAF_PLUS_CHECKOUT_EVENT',
    event: 'CHECKOUT_RESPONSE',
    runId: started.runId,
    payload: {
      ok: true,
      status: 200,
      provider: 'stripe',
      requestPayloadVerified: true
    }
  }, { id: 'fixture-extension', tab });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'checkout_session_invalid');
  assert.equal(fixture.reports.some((entry) => entry.type === 'done'), false);
});

test('loading checkout URL does not count as a verified page', async () => {
  const fixture = loadBackground();
  const started = await fixture.api.start(tab, { report: fixture.report });
  const sessionId = 'cs_live_fixture_loading';
  await fixture.api.handleRuntimeMessage({
    action: 'SAF_PLUS_CHECKOUT_EVENT',
    event: 'CHECKOUT_RESPONSE',
    runId: started.runId,
    payload: {
      ok: true,
      status: 200,
      provider: 'stripe',
      sessionId,
      checkoutUrl: `https://checkout.stripe.com/c/pay/${sessionId}`,
      requestPayloadVerified: true
    }
  }, { id: 'fixture-extension', tab });
  const observed = await fixture.api.handleRuntimeMessage({
    action: 'SAF_PLUS_CHECKOUT_PAGE_READY',
    href: `https://checkout.stripe.com/c/pay/${sessionId}`,
    readyState: 'loading',
    evidence: {
      pageLoaded: true,
      interactive: true,
      planName: 'plus',
      currency: 'THB',
      freeOffer: true,
      amountDueToday: 0
    }
  }, { id: 'fixture-extension', tab });
  assert.equal(observed.code, 'checkout_page_observed');
  assert.ok(fixture.api.getActiveRun());
  assert.equal(fixture.reports.some((entry) => entry.type === 'done'), false);
});

test('Ctrl+Shift+F8 matches only the explicit legacy autofill shortcut', () => {
  const context = vm.createContext({ URL });
  vm.runInContext(fs.readFileSync(path.join(PROJECT_ROOT, 'plus-checkout-shared.js'), 'utf8'), context);
  const matches = context.__SAF_PLUS_CHECKOUT_SHARED__.isCtrlShiftF8;
  assert.equal(matches({ ctrlKey: true, shiftKey: true, altKey: false, code: 'F8', key: 'F8' }), true);
  assert.equal(matches({ ctrlKey: true, shiftKey: true, altKey: false, code: '', key: 'F8' }), true);
  assert.equal(matches({ ctrlKey: false, shiftKey: false, altKey: false, code: 'F8', key: 'F8' }), false);
  assert.equal(matches({ ctrlKey: true, shiftKey: true, altKey: true, code: 'F8', key: 'F8' }), false);
});

test('tab status updates preserve rendered checkout evidence while the response is arriving', async () => {
  const fixture = loadBackground();
  const started = await fixture.api.start(tab, { report: fixture.report });
  const sessionId = 'cs_live_fixture_status_race';
  const href = `https://chatgpt.com/checkout/openai_llc/${sessionId}`;
  await fixture.api.handleRuntimeMessage({
    action: 'SAF_PLUS_CHECKOUT_PAGE_READY', href, readyState: 'complete',
    evidence: { pageLoaded: true, interactive: true, planName: 'plus', currency: 'THB', freeOffer: true, amountDueToday: 0 }
  }, { id: 'fixture-extension', tab });
  await fixture.api.handleTabUpdated(tab.id, { status: 'complete' }, { ...tab, url: href, status: 'complete' });
  const result = await fixture.api.handleRuntimeMessage({
    action: 'SAF_PLUS_CHECKOUT_EVENT', event: 'CHECKOUT_RESPONSE', runId: started.runId,
    payload: { ok: true, status: 200, provider: 'stripe', sessionId, checkoutUrl: href, requestPayloadVerified: true }
  }, { id: 'fixture-extension', tab });
  assert.equal(result.code, 'checkout_ready');
  assert.equal(fixture.api.getActiveRun(), null);
});

test('success requires matching session and rendered Plus free-offer THB evidence', async () => {
  const fixture = loadBackground();
  const started = await fixture.api.start(tab, { report: fixture.report });
  const sessionId = 'cs_live_fixture_success';
  await fixture.api.handleRuntimeMessage({
    action: 'SAF_PLUS_CHECKOUT_EVENT',
    event: 'CHECKOUT_RESPONSE',
    runId: started.runId,
    payload: {
      ok: true,
      status: 200,
      provider: 'stripe',
      sessionId,
      checkoutUrl: `https://checkout.stripe.com/c/pay/${sessionId}`,
      requestPayloadVerified: true
    }
  }, { id: 'fixture-extension', tab });
  const completed = await fixture.api.handleRuntimeMessage({
    action: 'SAF_PLUS_CHECKOUT_PAGE_READY',
    href: `https://checkout.stripe.com/c/pay/${sessionId}`,
    readyState: 'complete',
    evidence: {
      pageLoaded: true,
      interactive: true,
      planName: 'plus',
      currency: 'THB',
      freeOffer: true,
      amountDueToday: 0
    }
  }, { id: 'fixture-extension', tab });
  assert.equal(completed.ok, true);
  assert.equal(completed.code, 'checkout_ready');
  assert.equal(fixture.api.getActiveRun(), null);
  assert.equal(fixture.reports.filter((entry) => entry.type === 'done').length, 1);
});

test('a Uzbekistan USD checkout cannot satisfy the Thailand offer verification', async () => {
  const fixture = loadBackground();
  const started = await fixture.api.start(tab, { report: fixture.report });
  const sessionId = 'cs_live_fixture_wrong_currency';
  await fixture.api.handleRuntimeMessage({
    action: 'SAF_PLUS_CHECKOUT_EVENT',
    event: 'CHECKOUT_RESPONSE',
    runId: started.runId,
    payload: {
      ok: true,
      status: 200,
      provider: 'stripe',
      sessionId,
      checkoutUrl: `https://checkout.stripe.com/c/pay/${sessionId}`,
      requestPayloadVerified: true
    }
  }, { id: 'fixture-extension', tab });
  const result = await fixture.api.handleRuntimeMessage({
    action: 'SAF_PLUS_CHECKOUT_PAGE_READY',
    href: `https://checkout.stripe.com/c/pay/${sessionId}`,
    readyState: 'complete',
    evidence: {
      pageLoaded: true,
      interactive: true,
      planName: 'plus',
      currency: 'USD',
      freeOffer: true,
      amountDueToday: 0
    }
  }, { id: 'fixture-extension', tab });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'checkout_page_unverified');
  assert.equal(fixture.reports.some((entry) => entry.type === 'done'), false);
});

test('service worker recovery matches the checkout with a stored session hash', async () => {
  const stored = {};
  const firstWorker = loadBackground(stored);
  const started = await firstWorker.api.start(tab, { report: firstWorker.report });
  const sessionId = 'cs_live_fixture_recovery';
  await firstWorker.api.handleRuntimeMessage({
    action: 'SAF_PLUS_CHECKOUT_EVENT',
    event: 'CHECKOUT_RESPONSE',
    runId: started.runId,
    payload: {
      ok: true,
      status: 200,
      provider: 'stripe',
      sessionId,
      checkoutUrl: `https://checkout.stripe.com/c/pay/${sessionId}`,
      requestPayloadVerified: true
    }
  }, { id: 'fixture-extension', tab });
  const persisted = stored[firstWorker.api.STORAGE_KEY];
  assert.equal(persisted.responseSeen, true);
  assert.match(persisted.expectedSessionHash, /^[a-f0-9]{64}$/);
  assert.equal(JSON.stringify(stored).includes(sessionId), false);

  const recoveredWorker = loadBackground(stored);
  const completed = await recoveredWorker.api.handleRuntimeMessage({
    action: 'SAF_PLUS_CHECKOUT_PAGE_READY',
    href: `https://checkout.stripe.com/c/pay/${sessionId}`,
    readyState: 'complete',
    evidence: {
      pageLoaded: true,
      interactive: true,
      planName: 'plus',
      currency: 'THB',
      freeOffer: true,
      amountDueToday: 0
    }
  }, { id: 'fixture-extension', tab });
  assert.equal(completed.ok, true);
  assert.equal(completed.code, 'checkout_ready');
  assert.equal(recoveredWorker.api.getActiveRun(), null);
});

test('service worker can recover before the checkout response arrives', async () => {
  const stored = {};
  const firstWorker = loadBackground(stored);
  const started = await firstWorker.api.start(tab, { report: firstWorker.report });
  const recoveredWorker = loadBackground(stored);
  const sessionId = 'cs_live_fixture_pre_response_recovery';
  const observed = await recoveredWorker.api.handleRuntimeMessage({
    action: 'SAF_PLUS_CHECKOUT_EVENT',
    event: 'CHECKOUT_RESPONSE',
    runId: started.runId,
    payload: {
      ok: true,
      status: 200,
      provider: 'stripe',
      sessionId,
      checkoutUrl: `https://checkout.stripe.com/c/pay/${sessionId}`,
      requestPayloadVerified: true
    }
  }, { id: 'fixture-extension', tab });
  assert.equal(observed.ok, true);
  assert.equal(observed.code, 'waiting_checkout_navigation');
  assert.equal(stored[recoveredWorker.api.STORAGE_KEY].responseSeen, true);
});

test('one-shot fetch hook replaces at most one concurrent Plus request', async () => {
  const sentBodies = [];
  const events = [];
  const listeners = new Map();
  const window = {
    location: { href: 'https://chatgpt.com/' },
    async fetch(request) {
      assert.ok(events.some(event => event.event === 'CHECKOUT_REQUEST_STARTED'), 'UI retries must stop before network I/O');
      sentBodies.push(await request.clone().json());
      return new Response(JSON.stringify({
        checkout_provider: 'stripe',
        checkout_session_id: 'cs_live_fixture_fetch',
        url: 'https://checkout.stripe.com/c/pay/cs_live_fixture_fetch'
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
    addEventListener(type, listener) { listeners.set(type, listener); },
    postMessage(message) { events.push(message); }
  };
  const context = vm.createContext({
    URL,
    Request,
    Response,
    Headers,
    console,
    window,
    globalThis: window
  });
  vm.runInContext(
    fs.readFileSync(path.join(PROJECT_ROOT, 'plus-checkout-main.js'), 'utf8'),
    context,
    { filename: 'plus-checkout-main.js' }
  );
  window.__SAF_PLUS_CHECKOUT_MAIN__.install('fixture-run');
  const originalBody = JSON.stringify({ plan_name: 'chatgptplusplan', checkout_ui_mode: 'custom' });
  await Promise.all([
    window.fetch(new Request('https://chatgpt.com/backend-api/payments/checkout', { method: 'POST', body: originalBody })),
    window.fetch(new Request('https://chatgpt.com/backend-api/payments/checkout', { method: 'POST', body: originalBody }))
  ]);
  assert.equal(sentBodies.filter((body) => body.checkout_ui_mode === 'hosted').length, 1);
  assert.equal(sentBodies.filter((body) => body.checkout_ui_mode === 'custom').length, 1);
  const hostedBody = sentBodies.find((body) => body.checkout_ui_mode === 'hosted');
  assert.equal(hostedBody.billing_details.country, 'TH');
  assert.equal(hostedBody.billing_details.currency, 'THB');
  assert.equal(hostedBody.promo_campaign.promo_campaign_id, 'plus-1-month-free');
  assert.equal(events.filter((event) => event.event === 'CHECKOUT_RESPONSE').length, 1);
});

test('semantic action scoring rejects the composer plus button and separates Plus from Pro', () => {
  const document = {
    querySelectorAll() { return []; },
    readyState: 'complete',
    body: { children: [], innerText: '', textContent: '' }
  };
  const window = {
    location: { href: 'https://chatgpt.com/' },
    addEventListener() {},
    postMessage() {},
    getComputedStyle() { return { display: 'block', visibility: 'visible' }; }
  };
  const context = vm.createContext({
    URL,
    console,
    crypto: webcrypto,
    setTimeout,
    clearTimeout,
    document,
    window,
    chrome: {
      runtime: {
        sendMessage: async () => ({ ok: true }),
        onMessage: { addListener() {} }
      }
    },
    __SAF_ENABLE_TEST_HOOKS__: true
  });
  vm.runInContext(fs.readFileSync(path.join(PROJECT_ROOT, 'plus-checkout-shared.js'), 'utf8'), context);
  vm.runInContext(fs.readFileSync(path.join(PROJECT_ROOT, 'plus-checkout-content.js'), 'utf8'), context);
  const hooks = context.__SAF_PLUS_CHECKOUT_CONTENT_TEST_HOOKS__;
  const element = (textContent, attributes = {}, parentElement = null) => ({
    textContent,
    parentElement,
    getAttribute(name) { return attributes[name] ?? null; }
  });
  const composer = element('', {
    'data-testid': 'composer-plus-btn',
    'aria-label': 'เพิ่มไฟล์และอื่นๆ'
  });
  const upgrade = element('อัปเกรดแพ็กเกจ', { 'data-testid': 'upgrade-button' });
  const plusCard = element('ChatGPT Plus เริ่มใช้งาน THB');
  const plus = element('เริ่มใช้งาน', {}, plusCard);
  const proCard = element('ChatGPT Pro Upgrade');
  const pro = element('Upgrade', {}, proCard);
  assert.equal(hooks.scorePlusAction(composer), 0);
  assert.ok(hooks.scoreUpgradeAction(upgrade) > 0);
  assert.ok(hooks.scorePlusAction(plus) > 0);
  assert.equal(hooks.scorePlusAction(pro), 0);
});

test('semantic action scoring accepts the Thai free-offer CTA only on the canonical promo page', () => {
  const document = {
    querySelectorAll() { return []; },
    readyState: 'complete',
    body: { children: [], innerText: '', textContent: '' }
  };
  const window = {
    location: { href: 'https://chatgpt.com/?promo_campaign=plus-1-month-free#pricing' },
    addEventListener() {},
    postMessage() {},
    getComputedStyle() { return { display: 'block', visibility: 'visible' }; }
  };
  const context = vm.createContext({
    URL,
    console,
    crypto: webcrypto,
    setTimeout,
    clearTimeout,
    document,
    window,
    chrome: {
      runtime: {
        sendMessage: async () => ({ ok: true }),
        onMessage: { addListener() {} }
      }
    },
    __SAF_ENABLE_TEST_HOOKS__: true
  });
  vm.runInContext(fs.readFileSync(path.join(PROJECT_ROOT, 'plus-checkout-shared.js'), 'utf8'), context);
  vm.runInContext(fs.readFileSync(path.join(PROJECT_ROOT, 'plus-checkout-content.js'), 'utf8'), context);
  const hooks = context.__SAF_PLUS_CHECKOUT_CONTENT_TEST_HOOKS__;
  const offer = {
    textContent: 'รับข้อเสนอ',
    parentElement: null,
    getAttribute() { return null; }
  };
  assert.ok(hooks.scorePlusAction(offer) > 0);
  assert.equal(hooks.isPromoEntryAction(offer), true);
  window.location.href = 'https://chatgpt.com/?promo_campaign=plus-1-month-free#pricing&gla_job=fixture';
  assert.ok(hooks.scorePlusAction(offer) > 0);
  assert.equal(hooks.isPromoEntryAction(offer), true);
  window.location.href = 'https://chatgpt.com/';
  assert.equal(hooks.scorePlusAction(offer), 0);
  assert.equal(hooks.isPromoEntryAction(offer), false);
});

test('two tabs keep independent Ctrl+Shift+8 workflows without allocating F8 addresses', async () => {
  const prepared = [];
  const fixture = loadBackground({}, { billingRuntime: { async prepareTab(tabId, runId) {
    prepared.push({ tabId, runId });
  } } });
  const results = await Promise.all([
    fixture.api.start({ id: 21, url: 'https://chatgpt.com/' }, { report: fixture.report }),
    fixture.api.start({ id: 22, url: 'https://chatgpt.com/' }, { report: fixture.report })
  ]);
  assert.ok(results.every(result => result.ok), JSON.stringify(results));
  assert.deepEqual(prepared, []);
  assert.notEqual(results[0].runId, results[1].runId);
  assert.equal(fixture.api.getActiveRun(21).tabId, 21);
  assert.equal(fixture.api.getActiveRun(22).tabId, 22);
  assert.ok(fixture.stored[fixture.api.storageKeyFor(21)]);
  assert.ok(fixture.stored[fixture.api.storageKeyFor(22)]);
  await fixture.api.handleTabRemoved(21);
  assert.equal(fixture.api.getActiveRun(21), null);
  assert.equal(fixture.api.getActiveRun(22).tabId, 22);
  await fixture.api.handleTabRemoved(22);
});

test('Ctrl+Shift+8 keeps creating checkout when the F8 address store is unavailable', async () => {
  let allocations = 0;
  const fixture = loadBackground({}, { billingRuntime: { async prepareTab() {
    allocations++;
    throw new Error('store unavailable');
  } } });
  const result = await fixture.api.start(tab, { report: fixture.report });
  assert.equal(result.ok, true);
  assert.equal(allocations, 0);
  assert.ok(fixture.hookInstallations > 0);
  await fixture.api.handleTabRemoved(tab.id);
});

test('Ctrl+Shift+8 does not wait for the F8 toast receiver', { timeout: 2000 }, async () => {
  let pings = 0, allocations = 0;
  const fixture = loadBackground({}, {
    toastPing: () => { pings++; return new Promise(() => {}); },
    billingRuntime: { async prepareTab() { allocations++; } }
  });
  const result = await fixture.api.start(tab, { report: fixture.report });
  assert.equal(result.ok, true);
  assert.equal(pings, 0);
  assert.equal(allocations, 0);
  await fixture.api.handleTabRemoved(tab.id);
});

test('cancelling Ctrl+Shift+8 during promo readiness never allocates an F8 address', async () => {
  let ready, entered;
  const waiting = new Promise(resolve => { entered = resolve; });
  const receiver = new Promise(resolve => { ready = resolve; });
  let allocations = 0;
  const fixture = loadBackground({}, {
    ping: () => { entered(); return receiver; },
    billingRuntime: { async prepareTab() { allocations++; } }
  });
  const pending = fixture.api.start(tab, { report: fixture.report });
  await waiting;
  await fixture.api.handleTabRemoved(tab.id);
  ready({ ok: true });
  await pending;
  assert.equal(allocations, 0);
  assert.equal(fixture.hookInstallations, 0);
});
