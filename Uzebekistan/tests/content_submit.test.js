'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');

const CONTENT_PATH = path.resolve(__dirname, '..', 'content.js');

class FakeEvent {
  constructor(type, options = {}) {
    this.type = type;
    Object.assign(this, options);
  }
}

class FakeElement {
  constructor(options = {}) {
    this.tagName = String(options.tagName || 'BUTTON').toUpperCase();
    this.type = options.type || '';
    this.innerText = options.text || '';
    this.textContent = options.text || '';
    this.value = options.value || '';
    this.id = options.id || '';
    this.className = options.className || '';
    this.disabled = options.disabled === true;
    this.isConnected = options.isConnected !== false;
    this.parentElement = options.parentElement || null;
    this.children = [];
    this.dataset = {};
    this.style = { cssText: '' };
    this.shadowRoot = null;
    this.attributes = { ...(options.attributes || {}) };
    this.listeners = new Map();
    this.rect = options.rect || {
      left: 20,
      top: 20,
      right: 220,
      bottom: 60,
      width: 200,
      height: 40
    };
    this.computedStyle = {
      display: 'block',
      visibility: 'visible',
      pointerEvents: 'auto',
      ...(options.computedStyle || {})
    };
    this.matchDisabled = options.matchDisabled === true;
    this.inertAncestor = options.inertAncestor === true;
    if (this.parentElement) this.parentElement.children.push(this);
  }

  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(listener);
  }

  removeEventListener(type, listener) {
    this.listeners.get(type)?.delete(listener);
  }

  appendChild(child) {
    child.parentElement = this;
    child.isConnected = true;
    this.children.push(child);
    return child;
  }

  remove() {
    if (this.parentElement) {
      const index = this.parentElement.children.indexOf(this);
      if (index >= 0) this.parentElement.children.splice(index, 1);
    }
    this.parentElement = null;
    this.isConnected = false;
  }

  attachShadow() {
    this.shadowRoot = new FakeElement({ tagName: 'SHADOW-ROOT' });
    this.shadowRoot.parentElement = this;
    return this.shadowRoot;
  }

  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }

  dispatchEvent(event) {
    event.target = this;
    for (const listener of this.listeners.get(event.type) || []) listener.call(this, event);
    return true;
  }

  click() {
    if (this.disabled || this.matchDisabled) return;
    this.dispatchEvent(new FakeEvent('click'));
  }

  contains(node) {
    if (node === this) return true;
    return this.children.some((child) => child.contains(node));
  }

  closest(selector) {
    if (selector === '[inert]') return this.inertAncestor ? this : null;
    return null;
  }

  focus() {}
  scrollIntoView() {}
  getBoundingClientRect() { return this.rect; }
  getClientRects() { return this.rect.width > 0 && this.rect.height > 0 ? [this.rect] : []; }
  matches(selector) { return selector === ':disabled' && this.matchDisabled; }

  getAttribute(name) {
    if (name === 'type') return this.type || null;
    if (name === 'id') return this.id || null;
    if (name === 'class') return this.className || null;
    return Object.prototype.hasOwnProperty.call(this.attributes, name)
      ? this.attributes[name]
      : null;
  }

  querySelector() {
    return this.querySelectorAll()[0] || null;
  }

  querySelectorAll() {
    return this.children.filter((child) => child.tagName === 'BUTTON' || child.type === 'submit');
  }
}

function createHarness(options = {}) {
  const body = new FakeElement({ tagName: 'BODY' });
  const documentElement = new FakeElement({ tagName: 'HTML' });
  const selectorMap = new Map();
  const calls = {
    runtimeMessages: [],
    runtimeListeners: [],
    windowListeners: [],
    windowMessages: [],
    intervalCallbacks: [],
    mutationObservers: [],
    consoleWarnings: [],
    storageRemovals: [],
    reloadSnapshots: [],
    navigations: [],
    delayedStarts: [],
    reloads: 0,
    fills: 0,
    fillOptions: [],
    paymentClears: 0,
    submits: 0
  };
  const storage = options.initialStorage
    ? JSON.parse(JSON.stringify(options.initialStorage))
    : {};
  const document = {
    body,
    documentElement,
    title: 'Checkout',
    hitTarget: null,
    addEventListener() {},
    createElement(tagName) {
      return new FakeElement({ tagName });
    },
    querySelector(selector) {
      return selectorMap.get(selector) || null;
    },
    querySelectorAll(selector) {
      if (selector === 'iframe') return options.iframes || [];
      return body.querySelectorAll(selector);
    },
    elementFromPoint() {
      return this.hitTarget;
    }
  };
  const window = {
    location: {
      href: options.pageUrl || 'https://checkout.example.test/',
      reload() {
        assert.equal(window.__stripeAutoFillRunning, false);
        calls.reloadSnapshots.push(JSON.parse(JSON.stringify(storage)));
        calls.reloads += 1;
      },
      assign(url) {
        assert.equal(window.__stripeAutoFillRunning, false);
        calls.reloadSnapshots.push(JSON.parse(JSON.stringify(storage)));
        calls.navigations.push(String(url));
        this.href = String(url);
      }
    },
    innerWidth: 1280,
    innerHeight: 720,
    addEventListener(type, callback) { calls.windowListeners.push({ type, callback }); },
    postMessage(message) { calls.windowMessages.push(message); },
    getComputedStyle(element) { return element.computedStyle; },
    StripeAutofillTimingConfig: { EXACT_FIELD_TIMINGS: {} },
    StripeAutofillTiming: {
      getFieldTiming() { return {}; },
      randomBetween() { return 0; },
      getDelayOptions() { return {}; },
      async typeIntoField(input, value, _timing, typeOptions) {
        typeOptions.setValue(input, String(value ?? ''));
        typeOptions.dispatchChangeEvent(input);
        if (options.onFieldCommitted) options.onFieldCommitted(input);
        return true;
      }
    }
  };
  const context = vm.createContext({
    __SAF_ENABLE_TEST_HOOKS__: true,
    crypto: webcrypto,
    chrome: {
      runtime: {
        onMessage: {
          addListener(listener) { calls.runtimeListeners.push(listener); }
        },
        sendMessage(message) {
          calls.runtimeMessages.push(JSON.parse(JSON.stringify(message)));
          return Promise.resolve(options.runtimeHandler ? options.runtimeHandler(message) : { ok: true });
        }
      },
      storage: {
        local: {
          async get(keys) {
            const snapshot = { ...storage };
            if (options.onStorageGet) await options.onStorageGet(keys, storage, calls);
            return snapshot;
          },
          async set(values) {
            if (options.onStorageSet) await options.onStorageSet(values, storage, calls);
            Object.assign(storage, values);
          },
          remove(keys) {
            const list = Array.isArray(keys) ? keys : [keys];
            calls.storageRemovals.push(...list);
            for (const key of list) delete storage[key];
            return Promise.resolve();
          }
        }
      }
    },
    console: {
      log(message) {
        if (String(message || '').includes('WARNING:')) calls.consoleWarnings.push(String(message));
      },
      warn(message) { calls.consoleWarnings.push(String(message)); },
      error() {}
    },
    document,
    window,
    Element: FakeElement,
    Event: FakeEvent,
    InputEvent: FakeEvent,
    KeyboardEvent: FakeEvent,
    MouseEvent: FakeEvent,
    PointerEvent: FakeEvent,
    MutationObserver: class {
      constructor(callback) { this.callback = callback; this.disconnected = false; calls.mutationObservers.push(this); }
      observe(target, options) { this.target = target; this.options = options; }
      disconnect() { this.disconnected = true; }
      takeRecords() { return []; }
    },
    Date: options.now ? class extends Date { static now() { return options.now(); } } : Date,
    URL,
    WeakSet,
    setInterval(callback) { calls.intervalCallbacks.push(callback); return 1; },
    clearInterval() {},
    setTimeout(callback, delay) {
      if (options.onTimeout) options.onTimeout(callback, delay, storage, calls);
      if (options.deferPendingCheck && callback?.name === 'checkPendingCommand') return 1;
      if (options.deferResultTimeout && delay >= 10000) return 1;
      if (options.deferStart && delay === 200) {
        calls.delayedStarts.push(callback);
        return 1;
      }
      if (options.useRealTimers) return global.setTimeout(callback, delay);
      callback();
      return 1;
    },
    clearTimeout(timerId) {
      if (options.useRealTimers) global.clearTimeout(timerId);
    }
  });
  let source = options.sourceOverride || fs.readFileSync(CONTENT_PATH, 'utf8');
  if (options.deferPendingCheck) {
    // Defer the visual continuation read too, until the harness is fully assigned.
    source = source.replace('  void restoreCheckoutResumeIndicator();', '  void 0;');
  }
  if (Object.prototype.hasOwnProperty.call(options, 'submitResult') || Array.isArray(options.submitResults)) {
    context.__submitResult = options.submitResult;
    context.__submitResults = options.submitResults ? [...options.submitResults] : null;
    context.__resultUrl = options.resultUrl || '';
    context.__fillError = options.fillError || '';
    context.__fillMode = options.fillMode || 'top-page';
    context.__onFill = options.onFill;
    context.__onClear = options.onClear;
    context.__onResult = options.onResult;
    context.__useSubmitMonitoring = options.useSubmitMonitoring === true;
    context.__submitAttempt = options.submitAttempt || { ok: true };
    context.__runCalls = calls;
    source = source.replace("  if (typeof globalThis !== 'undefined' && globalThis.__SAF_ENABLE_TEST_HOOKS__)", `
      getMissingBillingFields = () => [];
      waitForCheckoutFillMode = async () => __fillMode;
      hasTopPageCheckoutFields = () => true;
      markKnownAuxiliaryIframes = () => {};
      clearTopPagePaymentFields = async () => {
        __runCalls.paymentClears += 1;
        if (__onClear) await __onClear();
      };
      fillTopPageCheckout = async (billingInfo, card, config, fillOptions = {}) => {
        __runCalls.fills += 1;
        __runCalls.fillOptions.push({
          includePayment: fillOptions.includePayment !== false,
          includeAddress: fillOptions.includeAddress !== false,
          last4: String(card.number || '').slice(-4),
          typingSpeedMultiplier: config.typingSpeedMultiplier || 1,
          billingWholeField: config.billingWholeField === true,
          typingDelayMinMs: config.typingDelayMinMs,
          typingDelayMaxMs: config.typingDelayMaxMs
        });
        if (__onFill) await __onFill(fillOptions, card);
        if (__fillError) {
          return {
            PAYMENT: { success: false, error: __fillError, results: { completion: { complete: false } } },
            ADDRESS: { success: true, results: { completion: { complete: true } } }
          };
        }
        return {
          PAYMENT: fillOptions.includePayment !== false ? { success: true, results: { completion: { complete: true } } } : null,
          ADDRESS: fillOptions.includeAddress !== false ? { success: true, results: { completion: { complete: true } } } : null
        };
      };
      fillStripeIframesSequential = async (billingInfo, card, config, cycleId, fillOptions = {}) => {
        const responses = await fillTopPageCheckout(billingInfo, card, config, fillOptions);
        const expectedTypes = Object.keys(responses).filter(type => responses[type]);
        return { complete: expectedTypes.every(type => !responseHasBlockingFillIssue(type, responses[type])),
          responses, expectedTypes, missingFrameTypes: [], timedOut: false };
      };
      clickSubmit = async (_config, _cycleId, beforeSubmit) => {
        let lifecycle = null;
        if (${options.exerciseAttemptLifecycle === true} && __submitAttempt.ok && beforeSubmit) {
          try {
            lifecycle = await beforeSubmit();
            await lifecycle?.onDispatched?.();
          }
          catch (error) { return { ok: false, reason: 'attempt-log-failed', message: error.message, fatal: true }; }
        }
        __runCalls.submits += 1;
        if (__useSubmitMonitoring) startSubmitMonitoring(activeFillCycleId);
        return { ...__submitAttempt, submitTurn: lifecycle?.turn || null };
      };
      waitForSubmitResult = async () => {
        if (__resultUrl) window.location.href = __resultUrl;
        const result = __submitResults ? __submitResults.shift() : __submitResult;
        if (__onResult) await __onResult(result);
        return result;
      };
      if (typeof globalThis !== 'undefined' && globalThis.__SAF_ENABLE_TEST_HOOKS__)
    `);
  }
  vm.runInContext(source, context, {
    filename: CONTENT_PATH
  });
  return {
    api: context.__SAF_TEST_HOOKS__,
    body,
    calls,
    document,
    selectorMap,
    storage,
    window
  };
}

function testDisabledStatesMatchRuntimeDiagnostics() {
  const { api } = createHarness();
  for (const className of [
    'SubmitButton--incomplete',
    'primary is-disabled',
    'btn btn-disabled',
    'primary disabled wide'
  ]) {
    assert.equal(api.isElementDisabled(new FakeElement({ className })), true, className);
  }
  assert.equal(api.isElementDisabled(new FakeElement({
    attributes: { 'data-disabled': 'true' }
  })), true);
  assert.equal(api.isElementDisabled(new FakeElement({ matchDisabled: true })), true);
  assert.equal(api.isElementDisabled(new FakeElement({ inertAncestor: true })), true);
}

function testSubmitLoadingStatesBlockClicks() {
  const { api } = createHarness();
  const ariaBusy = new FakeElement({
    text: 'Subscribe',
    attributes: { 'aria-busy': 'true' }
  });
  const dataLoading = new FakeElement({
    text: 'Subscribe',
    attributes: { 'data-loading': 'true' }
  });
  const loadingClass = new FakeElement({
    text: 'Subscribe',
    className: 'SubmitButton SubmitButton--loading'
  });
  const componentNameOnly = new FakeElement({
    text: 'Subscribe',
    className: 'LoadingButton'
  });

  for (const button of [ariaBusy, dataLoading, loadingClass]) {
    assert.equal(api.isSubmitButtonLoading(button), true);
    assert.equal(api.getSubmitBlockReason(button), 'loading');
  }
  assert.equal(api.isSubmitButtonLoading(componentNameOnly), false);

  const hiddenIndicator = new FakeElement({
    tagName: 'SPAN',
    rect: { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }
  });
  const decorativeVisibleSpinner = new FakeElement({
    tagName: 'SPAN',
    attributes: { 'aria-hidden': 'true' }
  });
  const spinnerButton = new FakeElement({ text: 'Subscribe' });
  spinnerButton.querySelectorAll = () => [hiddenIndicator, decorativeVisibleSpinner];
  assert.equal(
    api.isSubmitButtonLoading(spinnerButton),
    true,
    'a visible decorative spinner must block submit even when an earlier match is hidden'
  );
}

async function testSubmitWaitsForLoadingToFinishAndRemainStable() {
  const page = createHarness({ useRealTimers: true, deferPendingCheck: true });
  const button = new FakeElement({
    text: 'Subscribe',
    parentElement: page.body,
    attributes: { 'aria-busy': 'true' }
  });
  const startedAt = Date.now();
  const releaseTimer = global.setTimeout(() => {
    button.setAttribute('aria-busy', 'false');
    for (const observer of page.calls.mutationObservers) {
      if (observer.options?.attributeFilter?.includes('aria-busy')) observer.callback([]);
    }
  }, 40);

  try {
    const result = await page.api.waitForReadySubmitButton(600, 100);
    assert.equal(result.button, button);
    assert.equal(result.ready, true);
    assert.equal(result.reason, '');
    assert.ok(Date.now() - startedAt >= 100, 'ready state must remain stable before returning');
  } finally {
    global.clearTimeout(releaseTimer);
  }
}

function testF8TypingAccelerationIsScopedAndExactlyTwoTimesFaster() {
  const page = createHarness({ deferPendingCheck: true });
  const original = page.api.accelerateTypingConfig({
    typingDelayMinMs: 91, typingDelayMaxMs: 151, typeDelay: 91, delayMinMs: 800, delayMaxMs: 2000
  }, 1);
  const accelerated = page.api.accelerateTypingConfig(original, 2);
  assert.equal(accelerated.typingSpeedMultiplier, 2);
  assert.equal(accelerated.typingDelayMinMs, 46);
  assert.equal(accelerated.typingDelayMaxMs, 76);
  assert.equal(accelerated.typeDelay, 46);
  assert.equal(accelerated.delayMinMs, original.delayMinMs);
  assert.equal(accelerated.delayMaxMs, original.delayMaxMs);
  assert.equal(Object.hasOwn(original, 'typingSpeedMultiplier'), false);
  assert.deepEqual(page.api.accelerateTypingConfig(accelerated, 2), accelerated,
    'reload continuation must not accelerate the same multi-tab config twice');
}

async function testMultiTabRunPassesDoubleSpeedConfigIntoTheRealFillBoundary() {
  const page = createHarness({
    submitResult: { status: 'success', source: 'page-request', detail: 'succeeded' },
    deferPendingCheck: true
  });
  await page.api.runAutoFill({}, [{ number: '4242424242424242', expiry: '12/30', cvc: '123' }], {
    typingDelayMinMs: 90, typingDelayMaxMs: 150
  }, { sessionId: 'multi-f8-speed-test', multiTab: true });
  assert.equal(page.calls.fillOptions[0].typingSpeedMultiplier, 2);
  assert.equal(page.calls.fillOptions[0].billingWholeField, true);
  assert.equal(page.calls.fillOptions[0].typingDelayMinMs, 45);
  assert.equal(page.calls.fillOptions[0].typingDelayMaxMs, 75);
}

async function testSubmitReadinessResetsWhenLoadingReturns() {
  const page = createHarness({ useRealTimers: true, deferPendingCheck: true });
  const button = new FakeElement({ text: 'Subscribe', parentElement: page.body });
  const startedAt = Date.now();
  const updateBusy = value => {
    button.setAttribute('aria-busy', value);
    for (const observer of page.calls.mutationObservers) {
      if (observer.options?.attributeFilter?.includes('aria-busy')) observer.callback([]);
    }
  };
  const busyTimer = global.setTimeout(() => updateBusy('true'), 30);
  const readyTimer = global.setTimeout(() => updateBusy('false'), 150);

  try {
    const result = await page.api.waitForReadySubmitButton(800, 100);
    assert.equal(result.ready, true);
    assert.ok(Date.now() - startedAt >= 240, 'loading must reset the stable-readiness clock');
  } finally {
    global.clearTimeout(busyTimer);
    global.clearTimeout(readyTimer);
  }
}

async function testSubmitWaitTimeoutNeverReportsBusyButtonReady() {
  const page = createHarness({ useRealTimers: true, deferPendingCheck: true });
  const button = new FakeElement({
    text: 'Subscribe',
    parentElement: page.body,
    attributes: { 'data-state': 'processing' }
  });
  const result = await page.api.waitForReadySubmitButton(180, 80);
  assert.equal(result.button, button);
  assert.equal(result.ready, false);
  assert.equal(result.reason, 'loading');
}

function testSemanticLabelsDoNotMatchPaymentClassNoise() {
  const { api } = createHarness();
  const unrelated = new FakeElement({
    text: 'Learn more',
    className: 'payment-method-toggle'
  });
  const pay = new FakeElement({ text: 'Pay now' });

  assert.equal(api.looksLikeSubmitAction(api.getElementLabel(unrelated), unrelated), false);
  assert.equal(api.looksLikeSubmitAction(api.getElementLabel(pay), pay), true);
  assert.equal(api.containsSubmitAction('display options'), false);
}

function testSubmitRankingPrefersCheckoutAction() {
  const { api, body } = createHarness();
  const unrelated = new FakeElement({
    text: 'Learn more',
    className: 'payment-method-toggle',
    parentElement: body
  });
  const continueBrowsing = new FakeElement({
    text: 'Continue browsing',
    parentElement: body
  });
  const pay = new FakeElement({
    text: 'Pay now',
    parentElement: body
  });

  const candidates = api.getSubmitCandidates({ allowDisabled: false });
  assert.equal(api.findSubmitButton({ allowDisabled: false }), pay);
  assert.equal(candidates.some((entry) => entry.el === unrelated), false);
  assert.notEqual(api.findSubmitButton({ allowDisabled: false }), continueBrowsing);
}

function testClickMustDispatchAnObservableEvent() {
  const { api } = createHarness();
  const ready = new FakeElement({ text: 'Pay now' });
  const disabled = new FakeElement({ text: 'Pay now', disabled: true });
  const pointerSensitive = new FakeElement({ text: 'Pay now' });
  const originalDispatch = pointerSensitive.dispatchEvent.bind(pointerSensitive);
  pointerSensitive.dispatchEvent = (event) => {
    if (event.type === 'pointerdown' || event.type === 'mousedown') {
      pointerSensitive.disabled = true;
    }
    return originalDispatch(event);
  };

  assert.deepEqual(
    JSON.parse(JSON.stringify(api.clickElement(ready))),
    { eventObserved: true }
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(api.clickElement(disabled))),
    { eventObserved: false }
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(api.clickElement(pointerSensitive))),
    { eventObserved: true }
  );
  assert.equal(pointerSensitive.disabled, false);
}

function testBlockReasonsCoverRerenderAndOverlay() {
  const { api, document } = createHarness();
  const detached = new FakeElement({ isConnected: false });
  assert.equal(api.getSubmitBlockReason(detached), 'detached');

  const noPointerInput = new FakeElement({
    computedStyle: { pointerEvents: 'none' }
  });
  assert.equal(api.getSubmitBlockReason(noPointerInput), 'pointer-events-none');

  const covered = new FakeElement();
  document.hitTarget = new FakeElement({ tagName: 'DIV' });
  assert.equal(api.getSubmitBlockReason(covered), 'covered');

  const button = new FakeElement();
  const child = new FakeElement({ tagName: 'SPAN', parentElement: button });
  document.hitTarget = child;
  assert.equal(api.getSubmitBlockReason(button), '');
}

function testRerenderedSubmitUsesFreshDomElement() {
  const { api, body } = createHarness();
  const initial = new FakeElement({ text: 'Pay now', parentElement: body });
  assert.equal(api.findSubmitButton({ allowDisabled: false }), initial);

  initial.isConnected = false;
  const replacement = new FakeElement({ text: 'Pay now' });
  body.children = [replacement];
  replacement.parentElement = body;

  const refreshed = api.refreshReadySubmitButton(initial);
  assert.equal(refreshed.button, replacement);
  assert.equal(refreshed.rerendered, true);
  assert.equal(refreshed.reason, '');
}

function testRerenderedSubmitMustRestabilizeBeforeClick() {
  const source = fs.readFileSync(CONTENT_PATH, 'utf8');
  const rerenderBranch = source.slice(
    source.indexOf('if (refreshed.rerendered)'),
    source.indexOf('const blockReason = getSubmitBlockReason(submitBtn)')
  );
  assert.match(rerenderBranch, /replacementWaitMs = Math\.max\(0, Math\.min\(5000, readyDeadline - Date\.now\(\)\)\)/);
  assert.match(rerenderBranch, /waitForReadySubmitButton\(replacementWaitMs, 1000\)/);
  assert.match(rerenderBranch, /!stabilizedReplacement\.ready/);
}

function testCurrentAccessoryTargetFrameIsAddress() {
  const { api } = createHarness();
  assert.equal(api.getStripeFrameType({
    title: '',
    src: 'https://js.stripe.com/v3/elements-inner-accessory-target-test.html#componentName=address'
  }), 'ADDRESS');
}

function testTopPageStateVerificationAcceptsStripeThailandAliases() {
  const { api } = createHarness();
  for (const [generated, stripe] of [
    ['Chumphon', 'Chumpon'],
    ['Loburi', 'Lop Buri'],
    ['Phatthalung', 'Phattalung']
  ]) {
    const selected = { value: stripe, text: stripe, label: stripe };
    const field = {
      tagName: 'SELECT',
      value: stripe,
      selectedOptions: [selected]
    };
    assert.equal(
      api.topFieldMatchesExpected(field, generated, 'state'),
      true,
      `${generated} should verify against ${stripe}`
    );
  }
}

function testStateDiagnosticIsIncludedInBlockingMessage() {
  const { api } = createHarness();
  const message = api.buildIncompleteIframeMessage('ADDRESS', {
    complete: false,
    missingFields: ['state'],
    diagnostics: {
      state: {
        outcome: 'no-option-match',
        expected: 'Example Province',
        elapsedMs: 1200,
        controls: [{
          tag: 'select',
          connected: true,
          visible: true,
          disabled: false,
          optionCount: 78
        }]
      }
    }
  });

  assert.match(message, /Address incomplete: state/);
  assert.match(message, /no-option-match/);
  assert.match(message, /expected "Example Province"/);
  assert.match(message, /options=78/);
  assert.match(message, /1200ms/);
}

function testTopPageEmailIsOutsideAddressContract() {
  const { api, selectorMap } = createHarness();
  const email = new FakeElement({
    tagName: 'INPUT',
    type: 'email',
    value: ''
  });
  selectorMap.set('#email', email);
  selectorMap.set('input[name="email"]', email);
  selectorMap.set('input[type="email"]', email);

  assert.equal(api.hasTopPageAddressFields(), false, 'an email-only page must not be detected as an address form');
  assert.deepEqual(
    JSON.parse(JSON.stringify(api.inspectTopAddressCompletion({ email: 'ignored@example.test' }))),
    { complete: true, missingFields: [] }
  );
  assert.equal(email.value, '');
}

function testTopPageCheckoutWithoutCountryControlTreatsCountryAsFixed() {
  const { api, selectorMap } = createHarness();
  const add = (selector, value) => selectorMap.set(selector, new FakeElement({
    tagName: 'INPUT',
    value
  }));
  add('#billingName', 'Test User');
  add('#billingAdministrativeArea', 'Tak');
  add('#billingLocality', 'Mueang Tak');
  add('#billingAddressLine1', '1 Test Road');
  add('#billingPostalCode', '63000');

  const completion = api.inspectTopAddressCompletion({
    fullName: 'Test User',
    country: 'Thailand',
    doSi: 'Tak',
    city: 'Mueang Tak',
    address1: '1 Test Road',
    postalCode: '63000'
  });

  assert.equal(selectorMap.has('#billingCountry'), false);
  assert.equal(completion.complete, true);
  assert.deepEqual(Array.from(completion.missingFields), []);
}

async function testTopPageFillAndPayloadSanitizerNeverUseEmail() {
  const { api, selectorMap } = createHarness();
  const email = new FakeElement({ tagName: 'INPUT', type: 'email', value: '' });
  const addressFields = {
    '#billingName': new FakeElement({ tagName: 'INPUT', id: 'billingName' }),
    '#billingCountry': new FakeElement({ tagName: 'INPUT', id: 'billingCountry', value: 'Thailand' }),
    '#billingLocality': new FakeElement({ tagName: 'INPUT', id: 'billingLocality' }),
    '#billingAddressLine1': new FakeElement({ tagName: 'INPUT', id: 'billingAddressLine1' }),
    '#billingAddressLine2': new FakeElement({ tagName: 'INPUT', id: 'billingAddressLine2' }),
    '#billingPostalCode': new FakeElement({ tagName: 'INPUT', id: 'billingPostalCode' })
  };
  Object.entries(addressFields).forEach(([selector, field]) => selectorMap.set(selector, field));
  const countryField = addressFields['#billingCountry'];
  let countryWrites = 0;
  let countryEvents = 0;
  let countryFocuses = 0;
  let countryClicks = 0;
  let countryValue = countryField.value;
  Object.defineProperty(countryField, 'value', {
    get() { return countryValue; },
    set(value) { countryWrites += 1; countryValue = value; }
  });
  countryField.addEventListener('input', () => { countryEvents += 1; });
  countryField.addEventListener('change', () => { countryEvents += 1; });
  countryField.focus = () => { countryFocuses += 1; };
  countryField.click = () => { countryClicks += 1; };
  selectorMap.set('#email', email);
  selectorMap.set('input[name="email"]', email);
  selectorMap.set('input[type="email"]', email);

  const legacyBillingInfo = {
    email: 'legacy-checkout-email@example.test',
    fullName: 'Test User',
    country: 'Thailand',
    city: 'Bangkok',
    address1: '1 Test Road',
    address2: '',
    postalCode: '10100'
  };
  const sanitized = api.sanitizeBillingInfo(legacyBillingInfo);
  assert.equal(Object.prototype.hasOwnProperty.call(sanitized, 'email'), false);
  const iframeMessage = api.buildIframeFillMessage('ADDRESS', legacyBillingInfo, null, {}, 7);
  assert.equal(Object.prototype.hasOwnProperty.call(iframeMessage.billingInfo, 'email'), false);

  const response = await api.fillTopPageCheckout(
    legacyBillingInfo,
    {},
    {},
    { includePayment: false, includeAddress: true }
  );
  assert.equal(response.ADDRESS.results.completion.complete, true);
  assert.equal(response.ADDRESS.results.country, true);
  assert.equal(countryField.value, 'Thailand');
  assert.equal(countryWrites, 0);
  assert.equal(countryEvents, 0);
  assert.equal(countryFocuses, 0);
  assert.equal(countryClicks, 0);
  assert.equal(addressFields['#billingName'].value, legacyBillingInfo.fullName);
  assert.equal(addressFields['#billingLocality'].value, legacyBillingInfo.city);
  assert.equal(addressFields['#billingAddressLine1'].value, legacyBillingInfo.address1);
  assert.equal(addressFields['#billingPostalCode'].value, legacyBillingInfo.postalCode);
  assert.equal(Object.prototype.hasOwnProperty.call(response.ADDRESS.results, 'email'), false);
  assert.equal(email.value, '');
}

async function testTopPageWrongDefaultCountryBlocksWithoutChangingIt() {
  const { api, selectorMap } = createHarness();
  const countryField = new FakeElement({ tagName: 'INPUT', id: 'billingCountry', value: 'Thailand' });
  let countryEvents = 0;
  countryField.addEventListener('input', () => { countryEvents += 1; });
  countryField.addEventListener('change', () => { countryEvents += 1; });
  selectorMap.set('#billingCountry', countryField);
  for (const selector of [
    '#billingName', '#billingLocality', '#billingAddressLine1',
    '#billingAddressLine2', '#billingPostalCode'
  ]) selectorMap.set(selector, new FakeElement({ tagName: 'INPUT' }));
  const response = await api.fillTopPageCheckout(
    { country: 'Pakistan' }, {}, {}, { includePayment: false, includeAddress: true }
  );

  assert.equal(response.ADDRESS.results.country, false);
  assert.equal(response.ADDRESS.results.completion.complete, false);
  assert.deepEqual(Array.from(response.ADDRESS.results.completion.missingFields), ['country']);
  assert.equal(countryField.value, 'Thailand');
  assert.equal(countryEvents, 0);
}

async function testPakistanTopPageStateDependsOnRenderedControl() {
  const { api, selectorMap } = createHarness();
  const billing = {
    fullName: 'عقیل الیاس ارباب', country: 'Pakistan', doSi: 'پنجاب',
    city: 'لاہور', address1: 'مکان نمبر ۸۴۰',
    address2: 'لاہور جی پی او', postalCode: '54000'
  };
  const fields = {
    '#billingName': billing.fullName,
    '#billingCountry': billing.country,
    '#billingLocality': billing.city,
    '#billingAddressLine1': billing.address1,
    '#billingAddressLine2': billing.address2,
    '#billingPostalCode': billing.postalCode
  };
  for (const [selector, value] of Object.entries(fields)) {
    selectorMap.set(selector, new FakeElement({ tagName: 'INPUT', value }));
  }

  assert.equal(api.inspectTopAddressCompletion(billing).complete, true);
  const response = await api.fillTopPageCheckout(
    billing, {}, {}, { includePayment: false, includeAddress: true }
  );
  assert.equal(response.ADDRESS.results.stateNotApplicable, true);
  assert.equal(response.ADDRESS.results.completion.complete, true);

  selectorMap.set('#billingAdministrativeArea', new FakeElement({ tagName: 'INPUT', value: '' }));
  assert.deepEqual(
    Array.from(api.inspectTopAddressCompletion(billing).missingFields), ['state']
  );
  selectorMap.delete('#billingAdministrativeArea');
  selectorMap.get('#billingCountry').value = 'Thailand';
  assert.equal(api.inspectTopAddressCompletion(billing).complete, false);
}

function testThaiPaymentNotApprovedStopsImmediately() {
  const { api } = createHarness();
  const message = 'การชำระเงินไม่ได้รับอนุมัติ';

  assert.equal(api.looksLikeFailureText(message), true);
  assert.equal(api.isStopImmediatelyMessage(message), true);
  assert.equal(api.isPaymentNotApprovedMessage(message), true);
  for (const thaiFailure of [
    'บัตรของคุณถูกปฏิเสธ',
    'เราตรวจสอบสิทธิ์วิธีการชำระเงินของคุณไม่ได้ โปรดเลือกวิธีการชำระเงินอื่นและลองอีกครั้ง'
  ]) {
    assert.equal(api.looksLikeFailureText(thaiFailure), true, thaiFailure);
    assert.equal(api.isStopImmediatelyMessage(thaiFailure), true, thaiFailure);
  }
}

function testBrowserSavePromptFallbackDismissesOnlySavePrompts() {
  const { api, body, document } = createHarness();
  let clicks = 0;
  const button = new FakeElement({ text: 'ไม่เป็นไร' });
  button.addEventListener('click', () => { clicks += 1; });
  body.appendChild(button);
  let prompt = null;
  const queryAll = document.querySelectorAll.bind(document);
  document.querySelectorAll = (selector) => selector.startsWith('dialog,')
    ? (prompt ? [prompt] : []) : queryAll(selector);

  assert.equal(api.dismissBrowserSavePromptOnce(), false);
  assert.equal(clicks, 0);

  prompt = new FakeElement({ tagName: 'DIV', text: 'บันทึกบัตรไหม โปรดบันทึกบัตรและรหัสความปลอดภัย' });
  prompt.appendChild(button);
  assert.equal(api.dismissBrowserSavePromptOnce(), true);
  assert.equal(clicks, 1);
  assert.equal(api.dismissBrowserSavePromptOnce(), false);

  prompt.rect.width = 0;
  assert.equal(api.dismissBrowserSavePromptOnce(), false);
  prompt.rect.width = 200;
  prompt.innerText = 'บันทึกที่อยู่ไหม รัญชนิธิ สิริรัตน์';
  prompt.textContent = prompt.innerText;
  assert.equal(api.dismissBrowserSavePromptOnce(), true);
  assert.equal(clicks, 2);
}

function testCountryStateAndAddressMatchingAreExact() {
  const { api, selectorMap } = createHarness();
  const input = (value) => new FakeElement({ tagName: 'INPUT', value });

  assert.equal(api.topFieldMatchesExpected(input('PA'), 'Pakistan', 'country'), false);
  assert.equal(api.topFieldMatchesExpected(input('پنج'), 'پنجاب', 'state'), false);
  for (const [urdu, english] of [
    ['پنجاب', 'Punjab'],
    ['سندھ', 'Sindh'],
    ['خیبر پختونخوا', 'Khyber Pakhtunkhwa'],
    ['بلوچستان', 'Balochistan'],
    ['وفاقی دارالحکومت', 'Islamabad Capital Territory'],
    ['آزاد کشمیر', 'Azad Kashmir'],
    ['گلگت بلتستان', 'Gilgit Baltistan']
  ]) {
    assert.equal(api.topFieldMatchesExpected(input(english), urdu, 'state'), true);
  }
  assert.equal(
    api.topFieldMatchesExpected(
      input('บ้านเลขที่ 5205 หมู่ 1 บ้านตาลเดี่ยว'),
      'บ้านเลขที่ ๕๒๐๕, หมู่ ๑, บ้านตาลเดี่ยว',
      'address1'
    ),
    true,
    'Thai and ASCII digits with punctuation differences should represent the same address'
  );

  selectorMap.set('#billingName', input('Wrong Person'));
  selectorMap.set('#billingCountry', input('Pakistan'));
  selectorMap.set('#billingAdministrativeArea', input('پنجاب'));
  selectorMap.set('#billingLocality', input('Wrong City'));
  selectorMap.set('#billingAddressLine1', input('Wrong Address'));
  selectorMap.set('#billingAddressLine2', input('Wrong Office'));
  selectorMap.set('#billingPostalCode', input('99999'));
  const completion = api.inspectTopAddressCompletion({
    fullName: 'Expected Person',
    country: 'Pakistan',
    doSi: 'پنجاب',
    city: 'لاہور',
    address1: 'مکان نمبر ۸۴۰',
    address2: 'لاہور جی پی او',
    postalCode: '54000'
  });
  assert.equal(completion.complete, false);
  assert.deepEqual(Array.from(completion.missingFields), [
    'name', 'city', 'address line 1', 'address line 2', 'postal code'
  ]);
}

async function testTopPageRepairsStateAfterPostalRerender() {
  let stateField;
  let postalField;
  let address1Field;
  let stateCommits = 0;
  const harness = createHarness({
    onFieldCommitted(field) {
      if (field === stateField) {
        stateCommits += 1;
        if (stateCommits >= 2) address1Field.value = '';
      }
      if (field === postalField) stateField.value = '';
    }
  });
  const { api, selectorMap } = harness;
  const add = (selector, value = '') => {
    const field = new FakeElement({ tagName: 'INPUT', value });
    selectorMap.set(selector, field);
    return field;
  };
  add('#billingName');
  add('#billingCountry', 'Pakistan');
  stateField = add('#billingAdministrativeArea');
  add('#billingLocality');
  address1Field = add('#billingAddressLine1');
  add('#billingAddressLine2');
  postalField = add('#billingPostalCode');

  const response = await api.fillTopPageCheckout({
    fullName: 'عقیل الیاس ارباب',
    country: 'Pakistan',
    doSi: 'پنجاب',
    city: 'لاہور',
    address1: 'مکان نمبر ۸۴۰',
    address2: 'لاہور جی پی او',
    postalCode: '54000'
  }, {}, {}, { includePayment: false, includeAddress: true });

  assert.equal(stateField.value, 'پنجاب');
  assert.ok(stateCommits >= 2, 'state should be filled again after the postcode rerender');
  assert.equal(address1Field.value, 'مکان نمبر ۸۴۰');
  assert.equal(response.ADDRESS.results.completion.complete, true);
}

async function testStopDisarmsPendingSubmitBeforeClick() {
  const { api, calls } = createHarness();
  api.prepareSubmitCycleForTest(77);
  let response;
  await new Promise((resolve) => {
    calls.runtimeListeners[0]({ action: 'STOP_AUTOFILL' }, {}, (value) => {
      response = value;
      resolve();
    });
  });
  const result = await api.clickSubmit({}, 77);

  assert.deepEqual(JSON.parse(JSON.stringify(response)), { ok: true });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'stopped');
}

function testIncompletePaymentAlwaysBlocksArming() {
  const { api } = createHarness();
  assert.equal(api.responseHasBlockingFillIssue('PAYMENT', null), true);
  assert.equal(api.responseHasBlockingFillIssue('PAYMENT', {
    success: true,
    results: { completion: { complete: false, missingFields: ['cvc'] } }
  }), true);
  assert.equal(api.responseHasBlockingFillIssue('PAYMENT', {
    success: true,
    results: { completion: { complete: true }, validationError: 'invalid card' }
  }), true);
  assert.equal(api.responseHasBlockingFillIssue('PAYMENT', {
    success: true,
    results: { completion: { complete: true } }
  }), false);
}

function testSuccessRequiresTransactionSpecificEvidence() {
  const { api } = createHarness();
  assert.equal(api.findNewPageSuccessKeyword('Welcome back'), '');
  assert.equal(api.findNewPageSuccessKeyword('Thank you for visiting'), '');
  assert.equal(api.findNewPageSuccessKeyword('Payment successful'), 'payment successful');
  assert.equal(api.classifySubmitResultUrl('https://example.test/success'), '');
  assert.equal(api.classifySubmitResultUrl('https://example.test/payment-error'), 'error');
  assert.equal(api.getPageBridgeSuccess({
    url: 'https://api.stripe.com/v1/payment_pages/test/confirm',
    status: 200,
    paymentStatus: 'succeeded'
  }).detail, 'succeeded');
  assert.equal(api.getPageBridgeSuccess({
    url: 'https://api.stripe.com/v1/payment_pages/test/confirm',
    status: 200,
    paymentStatus: 'requires_action'
  }), null);
}

function testTimeoutIsUnknownAndMustAbortRun() {
  const { api } = createHarness();
  assert.equal(api.isUnknownSubmitResult({ status: 'timeout' }), true);
  assert.equal(api.isUnknownSubmitResult({ status: 'success' }), false);
  assert.equal(api.isUnknownSubmitResult({ status: 'error' }), false);
}

async function testConflictingPaymentSignalsRemainUnknown() {
  for (const errorEvent of ['console_error', 'request_result']) {
    for (const successFirst of [false, true]) {
      const page = createHarness({ deferPendingCheck: true, deferResultTimeout: true });
      page.api.startSubmitMonitoring(77);
      const token = page.calls.windowMessages.at(-1).token;
      const emit = (event, payload) => {
        for (const listener of page.calls.windowListeners.filter(item => item.type === 'message')) {
          listener.callback({ source: page.window, data: { source: 'SAF_PAGE_BRIDGE', event, token, payload } });
        }
      };
      const success = () => emit('request_result', {
        url: 'https://api.stripe.com/v1/payment_pages/test/confirm',
        status: 200, paymentStatus: 'succeeded'
      });
      const failure = () => emit(errorEvent, {
        url: 'https://api.stripe.com/v1/payment_pages/test/confirm',
        status: 402, error: { code: 'card_declined', message: 'Your card was declined.' }
      });
      if (successFirst) { success(); failure(); } else { failure(); success(); }
      const promise = page.api.waitForSubmitResult(10000);
      page.calls.intervalCallbacks.at(-1)();
      const result = await promise;
      assert.equal(result.status, 'unknown');
      assert.equal(result.reason, 'conflicting-payment-signals');
      assert.equal(page.api.shouldReloadAfterSubmitFailure(result), false);
    }
  }
}

async function testPromoRemovedConfirmOverridesSuccessAndDoesNotCountAsCardFailure() {
  const page = createHarness({ deferPendingCheck: true, deferResultTimeout: true, runtimeHandler(message) {
    if (message.action === 'SAF_RECORD_ATTEMPT_RESULT') {
      return { ok: true, attemptId: message.event.attemptId };
    }
    return { ok: true };
  } });
  page.api.startSubmitMonitoring(77);
  const token = page.calls.windowMessages.at(-1).token;
  for (const listener of page.calls.windowListeners.filter(item => item.type === 'message')) {
    listener.callback({ source: page.window, data: {
      source: 'SAF_PAGE_BRIDGE', event: 'request_result', token,
      payload: { url: 'https://chatgpt.com/backend-api/payments/checkout/confirm', status: 200,
        checkoutResult: { status: 'success', promoRemoved: true, hasReplacement: true,
          replacementStatus: 'open', replacementPaymentStatus: 'unpaid' } }
    } });
  }
  const pending = page.api.waitForSubmitResult(10000);
  page.calls.intervalCallbacks.at(-1)();
  const result = await pending;
  assert.equal(result.status, 'error');
  assert.equal(result.code, 'offer_unavailable');
  assert.equal(result.message, 'promo_removed');
  assert.equal(page.api.isOfferUnavailableResult(result), true);
  const attemptId = '11111111-1111-4111-8111-111111111111';
  await page.api.recordAttemptResult({ number: '4242424242424242', expiry: '12/30' },
    result, 'promo-test', 1, attemptId);
  const recorded = page.calls.runtimeMessages.find(message => message.action === 'SAF_RECORD_ATTEMPT_RESULT');
  assert.equal(recorded.event.failureClass, 'offer_unavailable');
  assert.equal(recorded.event.failureReasonRaw, 'promo_removed');
  assert.equal(recorded.event.countsAsFailure, false);
}

async function testBillingTaxGateWaitsForBothSuccessfulRequests() {
  const page = createHarness({ deferPendingCheck: true });
  const baseline = page.api.captureBillingTaxBaseline();
  for (const payload of [
    { phase: 'start', kind: 'taxes', requestId: 'tax-1' },
    { phase: 'end', kind: 'taxes', requestId: 'tax-1', ok: true },
    { phase: 'start', kind: 'update_tax_id', requestId: 'tax-2' },
    { phase: 'end', kind: 'update_tax_id', requestId: 'tax-2', ok: true }
  ]) assert.equal(page.api.noteBillingTaxActivity(payload), true);
  const result = await page.api.waitForBillingTaxSettled(baseline, { quietMs: 1, timeoutMs: 1000 });
  assert.equal(result.ok, true);
  assert.equal(result.code, 'tax_settled');
  assert.equal(result.taxEnds, 1);
  assert.equal(result.updateEnds, 1);
}

async function testBillingTaxGateBlocksFailedOrIncompletePairs() {
  const failed = createHarness({ deferPendingCheck: true });
  const baseline = failed.api.captureBillingTaxBaseline();
  failed.api.noteBillingTaxActivity({ phase: 'start', kind: 'taxes', requestId: 'tax-1' });
  failed.api.noteBillingTaxActivity({ phase: 'end', kind: 'taxes', requestId: 'tax-1', ok: false });
  const result = await failed.api.waitForBillingTaxSettled(baseline, { quietMs: 1, timeoutMs: 1000 });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'tax_request_failed');
}

async function testBillingTaxGateAcceptsCoalescedOrTaxOnlySettlements() {
  for (const sequence of [
    [
      { phase: 'start', kind: 'taxes', requestId: 'tax-1' },
      { phase: 'end', kind: 'taxes', requestId: 'tax-1', ok: true },
      { phase: 'start', kind: 'taxes', requestId: 'tax-2' },
      { phase: 'end', kind: 'taxes', requestId: 'tax-2', ok: true },
      { phase: 'start', kind: 'update_tax_id', requestId: 'tax-3' },
      { phase: 'end', kind: 'update_tax_id', requestId: 'tax-3', ok: true }
    ],
    [
      { phase: 'start', kind: 'taxes', requestId: 'tax-1' },
      { phase: 'end', kind: 'taxes', requestId: 'tax-1', ok: true }
    ]
  ]) {
    const page = createHarness({ deferPendingCheck: true });
    const baseline = page.api.captureBillingTaxBaseline();
    for (const event of sequence) page.api.noteBillingTaxActivity(event);
    const result = await page.api.waitForBillingTaxSettled(baseline, { quietMs: 1, timeoutMs: 1000 });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.code, 'tax_settled');
  }
}

async function testMultiTabTaxTrackingTimeoutFallsBackToStableSubmitReadiness() {
  const shortTaxTimeoutSource = fs.readFileSync(CONTENT_PATH, 'utf8').replace(
    'const BILLING_TAX_SETTLE_TIMEOUT_MS = 15000;',
    'const BILLING_TAX_SETTLE_TIMEOUT_MS = 25;'
  );
  let page;
  page = createHarness({
    sourceOverride: shortTaxTimeoutSource,
    submitResult: { status: 'success', source: 'page-request', detail: 'succeeded' },
    useRealTimers: true,
    deferPendingCheck: true,
    onFill() {
      page.api.noteBillingTaxActivity({ phase: 'start', kind: 'taxes', requestId: 'tax-1' });
    }
  });
  const card = { number: '4242424242424242', expiry: '12/30', cvc: '123' };
  await page.api.runAutoFill({}, [card], {}, { sessionId: 'slow-tax-multi', multiTab: true });
  assert.equal(page.calls.fills, 1);
  assert.equal(page.calls.submits, 1, 'tax instrumentation timeout must not stop Ctrl+Shift+5');
  assert.ok(page.calls.runtimeMessages.some(message => message.action === 'STATUS_UPDATE'
    && /tiếp tục chờ nút submit/.test(message.text || '')));
}

async function testLatePreviousSubmitResponseCannotAffectNewSubmit() {
  const page = createHarness({ deferPendingCheck: true, deferResultTimeout: true });
  page.api.startSubmitMonitoring(77);
  const previousToken = page.calls.windowMessages.at(-1).token;
  await page.api.finishAutofillRun('old-run', false);
  page.api.startSubmitMonitoring(88);
  const newToken = page.calls.windowMessages.at(-1).token;
  assert.notEqual(newToken, previousToken, 'reset must never reuse a submit token');
  const emit = (token, payload) => {
    for (const listener of page.calls.windowListeners.filter(item => item.type === 'message')) {
      listener.callback({ source: page.window, data: { source: 'SAF_PAGE_BRIDGE', event: 'request_result', token, payload } });
    }
  };
  emit(previousToken, {
    url: 'https://api.stripe.com/v1/payment_pages/test/confirm',
    status: 402, error: { code: 'card_declined', message: 'Your card was declined.' }
  });
  emit(newToken, {
    url: 'https://api.stripe.com/v1/payment_pages/test/confirm',
    status: 200, paymentStatus: 'succeeded'
  });
  const promise = page.api.waitForSubmitResult(10000);
  page.calls.intervalCallbacks.at(-1)();
  const result = await promise;
  assert.equal(result.status, 'success', 'old response must not create a false failure or conflict');
}

function testExplicitConfirmFailureRequiresTerminalEvidence() {
  const { api } = createHarness();
  const confirm = { url: 'https://api.stripe.com/v1/payment_pages/test/confirm', status: 402 };
  for (const code of ['card_declined', 'generic_decline', 'insufficient_funds', 'payment_intent_authentication_failure']) {
    assert.equal(api.isExplicitConfirmFailure({ ...confirm, error: { code } }), true, code);
  }
  assert.equal(api.isExplicitConfirmFailure({ ...confirm, error: { declineCode: 'do_not_honor' } }), true);
  assert.equal(api.isExplicitConfirmFailure({ ...confirm, error: { message: 'Your card was declined.' } }), true);
  for (const error of [{}, { code: 'authentication_required' }, { code: 'processing_error' }, { message: 'Payment failed. Try again later.' }]) {
    assert.equal(api.isExplicitConfirmFailure({ ...confirm, error }), false, JSON.stringify(error));
  }
  for (const overrides of [
    { status: 500 }, { status: 0 },
    { url: 'https://example.test/v1/payment_pages/test/confirm' },
    { url: 'https://api.stripe.com/v1/payment_pages/test/confirm/pending' },
    { url: 'https://api.stripe.com/v1/payment_pages/test' }
  ]) {
    assert.equal(api.isExplicitConfirmFailure({ ...confirm, error: { code: 'card_declined' }, ...overrides }), false);
  }
}

function testEveryCheckoutErrorPermitsCleanReloadContinuation() {
  const { api } = createHarness();
  for (const message of [
    'Your card was declined.', 'Card declined', 'Card authentication failed.',
    'We could not authenticate your payment method.', 'Unable to authenticate your card.',
    'Payment was not approved.', 'การชำระเงินไม่ได้รับอนุมัติ'
  ]) {
    assert.equal(api.shouldReloadAfterSubmitFailure({ status: 'error', source: 'page', message }), true, message);
  }
  for (const message of [
    'Authentication required', 'Authentication redirect detected', '3DS challenge opened',
    'Authentication request timed out', 'Network error', 'Payment failed',
    'Something went wrong. Please try again.', 'Card number is incomplete'
  ]) {
    assert.equal(api.shouldReloadAfterSubmitFailure({ status: 'error', source: 'page', message }), true, message);
  }
  assert.equal(api.shouldReloadAfterSubmitFailure({ status: 'timeout', terminalFailure: true }), false);
  assert.equal(api.shouldReloadAfterSubmitFailure({ status: 'error', source: 'redirect', message: 'Card declined', terminalFailure: true }), true);
  assert.equal(api.shouldReloadAfterSubmitFailure({ status: 'error', source: 'page-request', message: 'Card declined' }), true);
  assert.equal(api.shouldReloadAfterSubmitFailure({ status: 'error', source: 'page-request', terminalFailure: true }), true);
  for (const source of ['page', 'iframe', 'console']) {
    assert.equal(api.shouldReloadAfterSubmitFailure({ status: 'error', source, message: 'Card declined', terminalFailure: true }), true);
  }
}

function testCheckoutReloadResumeUrlMustMatchSession() {
  const { api } = createHarness();
  assert.equal(api.isSameCheckoutPageUrl(
    'https://checkout.example.test/session?client=1#after',
    'https://checkout.example.test/session?client=1#before'
  ), true);
  assert.equal(api.isSameCheckoutPageUrl(
    'https://checkout.example.test/session?client=2',
    'https://checkout.example.test/session?client=1'
  ), false);
  assert.equal(api.isSameCheckoutPageUrl(
    'https://authentication.example.test/challenge',
    'https://checkout.example.test/session'
  ), false);
}

async function testTerminalFailureReloadsWithNextCardContinuation() {
  const results = [
    { status: 'error', source: 'page-request', terminalFailure: true, message: 'card_declined' },
    { status: 'error', source: 'console', terminalFailure: true, message: 'generic_decline: บัตรของคุณถูกปฏิเสธ' },
    { status: 'error', source: 'page', message: 'Something went wrong. Please try again.' },
    { status: 'error', source: 'iframe', message: 'Card authentication failed.' }
  ];
  for (const result of results) {
    const { api, calls, storage, window } = createHarness({ submitResult: result });
    const card = { number: '4242424242424242', expiry: '12/30', cvc: '123' };
    await api.runAutoFill({}, [card, card], {}, { sessionId: 'failure-test' });
    assert.equal(calls.fills, 1, JSON.stringify(result));
    assert.equal(calls.submits, 1, JSON.stringify(result));
    assert.equal(calls.reloads, 1, JSON.stringify(result));
    assert.equal(window.__stripeAutoFillRunning, false);
    assert.equal(storage._pendingCommand.action, 'START_AUTOFILL');
    assert.equal(storage._pendingCommand.resumeAfterCheckoutReload, true);
    assert.equal(storage._pendingCommand.allowPlusCheckout, true);
    assert.equal(storage._pendingCommand.startIndex, 1);
    assert.equal(storage._pendingCommand.cardLimit, 2);
    assert.equal(storage._pendingCommand.checkoutUrl, 'https://checkout.example.test/');
    assert.equal(storage._pendingCommand.sessionId, 'failure-test');
    assert.equal(storage._pendingCommand.cards.length, 2);
    assert.equal(storage._autoFillProgress.phase, 'Reloading Checkout');
    assert.equal(storage._autoFillProgress.index, 2);
    assert.equal(storage._activeStatusSessionId, 'failure-test');
    assert.equal(calls.reloadSnapshots[0]._pendingCommand.startIndex, 1);
    assert.equal(calls.storageRemovals.includes('_activeStatusSessionId'), false);
  }
}

async function testPaymentNotApprovedStopsRunAndRequestsProfileClose() {
  const terminal = {
    status: 'error',
    source: 'page-request',
    terminalFailure: true,
    message: 'Payment not approved'
  };
  const { api, calls, storage, window } = createHarness({ submitResult: terminal });
  const card = { number: '4242424242424242', expiry: '12/30', cvc: '123' };
  await api.runAutoFill({}, [card, card], {}, { sessionId: 'payment-not-approved-test' });

  assert.equal(calls.fills, 1);
  assert.equal(calls.submits, 1);
  assert.equal(calls.reloads, 0);
  assert.equal(window.__stripeAutoFillRunning, false);
  assert.equal(storage._pendingCommand, undefined);
  assert.equal(storage._autoFillProgress, undefined);
  assert.equal(storage._activeStatusSessionId, undefined);
  assert.ok(storage['_autofillCancelledSession_payment-not-approved-test']);
  assert.deepEqual(
    calls.runtimeMessages
      .filter((message) => message.action === 'SAF_CLOSE_PROFILE')
      .map((message) => ({
        reason: message.reason,
        sessionId: message.sessionId,
        message: message.message
      })),
    [{
      reason: 'payment_not_approved',
      sessionId: 'payment-not-approved-test',
      message: 'Payment not approved'
    }]
  );
}

async function testEveryUnknownOrErrorResultReloadsBeforeNextCard() {
  const results = [
    { status: 'error', source: 'page-request', message: 'Request failed (500)' },
    { status: 'error', source: 'iframe', message: 'Authentication required' },
    { status: 'error', source: 'redirect', message: 'Authentication redirect detected' },
    { status: 'timeout' },
    { status: 'unclassified' },
    { status: 'error', source: 'page', message: 'Network error' },
    { status: 'error', source: 'page', message: 'Something went wrong. Please try again.' },
    { status: 'error', source: 'page', message: 'Your card was declined.' },
    { status: 'error', source: 'iframe', message: 'Card authentication failed.' },
    { status: 'error', source: 'console', message: 'card_declined', terminalFailure: true },
    null,
    undefined
  ];
  for (const result of results) {
    const { api, calls, storage, window } = createHarness({ submitResult: result });
    const card = { number: '4242424242424242', expiry: '12/30', cvc: '123' };
    await api.runAutoFill({}, [card, card], {}, { sessionId: 'ambiguous-failure-test' });
    assert.equal(calls.fills, 1, JSON.stringify(result));
    assert.equal(calls.submits, 1, JSON.stringify(result));
    assert.equal(calls.reloads, 1, JSON.stringify(result));
    assert.equal(window.__stripeAutoFillRunning, false);
    assert.equal(storage._pendingCommand.action, 'START_AUTOFILL');
    assert.equal(storage._pendingCommand.startIndex, 1);
    assert.equal(storage._pendingCommand.resumeAfterCheckoutReload, true);
    assert.equal(storage._autoFillProgress.phase, 'Reloading Checkout');
    assert.equal(storage._activeStatusSessionId, 'ambiguous-failure-test');
  }
}

async function testPreSubmitErrorsDoNotAdvanceToNextCard() {
  const cases = [
    { fillError: 'Card number is incomplete', expectedSubmits: 0 },
    { submitAttempt: { ok: false, reason: 'click-not-dispatched' }, expectedSubmits: 1 }
  ];
  for (const testCase of cases) {
    const { api, calls, storage } = createHarness({
      submitResult: { status: 'success' },
      ...testCase
    });
    const card = { number: '4242424242424242', expiry: '12/30', cvc: '123' };
    await api.runAutoFill({}, [card, card], {}, { sessionId: 'local-error-test' });
    assert.equal(calls.fills, 1);
    assert.equal(calls.submits, testCase.expectedSubmits);
    assert.equal(calls.reloads, 0);
    assert.equal(storage._pendingCommand, undefined);
  }
}

async function testAuthenticationRedirectReturnsToCheckoutBeforeNextCard() {
  const { api, calls, storage } = createHarness({
    submitResult: {
      status: 'error',
      source: 'redirect',
      message: 'Authentication redirect detected'
    },
    resultUrl: 'https://authentication.example.test/challenge'
  });
  const card = { number: '4242424242424242', expiry: '12/30', cvc: '123' };
  await api.runAutoFill({}, [card, card], {}, { sessionId: 'redirect-resume-test' });

  assert.equal(calls.reloads, 0);
  assert.deepEqual(calls.navigations, ['https://checkout.example.test/']);
  assert.equal(storage._pendingCommand.startIndex, 1);
  assert.equal(storage._pendingCommand.resumeAfterCheckoutReload, true);
}

async function testResumedRunStartsAtSavedNextCardIndex() {
  const result = { status: 'success', source: 'page-request', detail: 'succeeded' };
  const { api, calls } = createHarness({ submitResult: result });
  const cards = [
    { number: '4000000000000001', expiry: '12/30', cvc: '111' },
    { number: '4000000000000002', expiry: '12/30', cvc: '222' },
    { number: '4000000000000003', expiry: '12/30', cvc: '333' }
  ];
  await api.runAutoFill({}, cards, {}, { sessionId: 'resume-test', startIndex: 2 });
  assert.equal(calls.fills, 1);
  assert.equal(calls.submits, 1);
  assert.equal(calls.reloads, 0);
}

async function testReloadedDocumentConsumesContinuationAndFillsNextCard() {
  const declined = { status: 'error', source: 'page-request', terminalFailure: true, message: 'card_declined' };
  const firstPage = createHarness({
    submitResult: declined,
    deferPendingCheck: true,
    runtimeHandler(message) {
      if (message.action === 'SAF_GET_NEXT_CARD') {
        return {
          ok: true,
          card: { number: '4000000000000001', expiry: '12/30', cvc: '111' }
        };
      }
      return { ok: true };
    }
  });
  await firstPage.api.runAutoFill({}, [], {}, {
    sessionId: 'document-resume-test',
    lazyCards: true,
    cardLimit: 2
  });
  const continuation = JSON.parse(JSON.stringify(firstPage.storage._pendingCommand));
  assert.equal(continuation.lazyCards, true);
  assert.equal(continuation.cards.length, 0);
  assert.equal(continuation.startIndex, 1);
  assert.deepEqual(
    firstPage.calls.runtimeMessages
      .filter((message) => message.action === 'SAF_GET_NEXT_CARD')
      .map((message) => message.index),
    [1]
  );

  const secondPage = createHarness({
    submitResult: { status: 'success', source: 'page-request', detail: 'succeeded' },
    deferPendingCheck: true,
    runtimeHandler(message) {
      if (message.action === 'SAF_GET_NEXT_CARD') {
        return {
          ok: true,
          card: { number: '4000000000000002', expiry: '12/30', cvc: '222' }
        };
      }
      if (message.action === 'SAF_GET_NEXT_BILLING') {
        return { ok: true, billingInfo: {} };
      }
      return { ok: true };
    },
    initialStorage: {
      _pendingCommand: continuation,
      _activeStatusSessionId: 'document-resume-test'
    }
  });
  await secondPage.api.checkPendingCommand();

  assert.equal(secondPage.calls.fills, 1);
  assert.equal(secondPage.calls.submits, 1);
  assert.equal(secondPage.calls.reloads, 0);
  assert.deepEqual(
    secondPage.calls.runtimeMessages
      .filter((message) => message.action === 'SAF_GET_NEXT_CARD')
      .map((message) => message.index),
    [2]
  );
  assert.deepEqual(
    secondPage.calls.runtimeMessages
      .filter((message) => message.action === 'SAF_GET_NEXT_BILLING')
      .map((message) => message.index),
    [2]
  );
  assert.equal(secondPage.storage._pendingCommand, undefined);
  assert.equal(secondPage.storage._activeStatusSessionId, undefined);
  assert.equal(secondPage.storage._autoFillProgress, undefined);
}

async function testThreeConsecutiveDocumentsKeepReloadingAfterFailures() {
  const declined = {
    status: 'error',
    source: 'page-request',
    terminalFailure: true,
    message: 'generic_decline: บัตรของคุณถูกปฏิเสธ'
  };
  const cards = {
    1: { number: '4000000000000001', expiry: '12/30', cvc: '111' },
    2: { number: '4000000000000002', expiry: '12/30', cvc: '222' },
    3: { number: '4000000000000003', expiry: '12/30', cvc: '333' }
  };
  const runtimeHandler = async (message) => {
    if (message.action === 'SAF_GET_NEXT_CARD') return { ok: true, card: cards[message.index] };
    if (message.action === 'SAF_GET_NEXT_BILLING') return { ok: true, billingInfo: {} };
    return { ok: true };
  };

  const firstPage = createHarness({
    submitResult: declined,
    deferPendingCheck: true,
    runtimeHandler
  });
  await firstPage.api.runAutoFill({}, [], {}, {
    sessionId: 'three-document-resume-test',
    lazyCards: true,
    cardLimit: 3
  });
  const firstContinuation = JSON.parse(JSON.stringify(firstPage.storage._pendingCommand));
  assert.equal(firstContinuation.startIndex, 1);
  assert.equal(firstPage.calls.reloads, 1);

  const secondPage = createHarness({
    submitResult: declined,
    deferPendingCheck: true,
    runtimeHandler,
    initialStorage: {
      _pendingCommand: firstContinuation,
      _activeStatusSessionId: 'three-document-resume-test'
    }
  });
  await secondPage.api.checkPendingCommand();
  const secondContinuation = JSON.parse(JSON.stringify(secondPage.storage._pendingCommand));
  assert.equal(secondContinuation.startIndex, 2);
  assert.equal(secondPage.calls.reloads, 1);
  assert.deepEqual(
    secondPage.calls.runtimeMessages
      .filter((message) => message.action === 'SAF_GET_NEXT_CARD')
      .map((message) => message.index),
    [2]
  );

  const thirdPage = createHarness({
    submitResult: { status: 'success', source: 'page-request', detail: 'succeeded' },
    deferPendingCheck: true,
    runtimeHandler,
    initialStorage: {
      _pendingCommand: secondContinuation,
      _activeStatusSessionId: 'three-document-resume-test'
    }
  });
  await thirdPage.api.checkPendingCommand();
  assert.deepEqual(
    thirdPage.calls.runtimeMessages
      .filter((message) => message.action === 'SAF_GET_NEXT_CARD')
      .map((message) => message.index),
    [3]
  );
  assert.equal(thirdPage.calls.reloads, 0);
  assert.equal(thirdPage.storage._pendingCommand, undefined);
  assert.equal(thirdPage.storage._activeStatusSessionId, undefined);
}

async function testOtherTabCannotConsumeCheckoutReloadContinuation() {
  const command = {
    action: 'START_AUTOFILL',
    billingInfo: {},
    cards: [],
    config: {},
    lazyCards: true,
    cardLimit: 2,
    startIndex: 1,
    resumeAfterCheckoutReload: true,
    resumeSafetyVersion: 1,
    allowPlusCheckout: true,
    checkoutUrl: 'https://checkout.example.test/different-session',
    timestamp: Date.now(),
    sessionId: 'other-tab-test'
  };
  const page = createHarness({
    deferPendingCheck: true,
    initialStorage: {
      _pendingCommand: command,
      _autoFillProgress: { phase: 'Reloading Checkout' },
      _activeStatusSessionId: 'other-tab-test'
    }
  });
  await page.api.checkPendingCommand();

  assert.equal(page.storage._pendingCommand.sessionId, 'other-tab-test');
  assert.equal(page.storage._autoFillProgress.phase, 'Reloading Checkout');
  assert.equal(page.storage._activeStatusSessionId, 'other-tab-test');
  assert.equal(page.calls.fills, 0);
  assert.equal(page.calls.submits, 0);
}

function makeResumeCommand(sessionId) {
  return {
    action: 'START_AUTOFILL',
    sessionId,
    billingInfo: {},
    cards: [{ number: '4242424242424242', expiry: '12/30', cvc: '123' }],
    config: {},
    cardLimit: 1,
    startIndex: 0,
    allowPlusCheckout: true,
    resumeAfterCheckoutReload: true,
    resumeSafetyVersion: 1,
    checkoutUrl: 'https://checkout.example.test/',
    timestamp: Date.now(),
    resumeAt: Date.now() - 1000
  };
}

function sendStop(page, sessionId) {
  return new Promise((resolve) => {
    const keepChannelOpen = page.calls.runtimeListeners[0](
      { action: 'STOP_AUTOFILL', sessionId }, {}, resolve
    );
    assert.equal(keepChannelOpen, true);
  });
}

async function testStoppedSessionCannotResumeAfterReloadOrDelayedStart() {
  const sessionId = 'cancelled-resume';
  const command = makeResumeCommand(sessionId);
  const page = createHarness({
    submitResult: { status: 'success' },
    deferPendingCheck: true,
    initialStorage: { _pendingCommand: command, _activeStatusSessionId: sessionId }
  });
  assert.equal((await sendStop(page, sessionId)).ok, true);
  const key = `_autofillCancelledSession_${sessionId}`;
  assert.ok(page.storage[key], 'STOP acknowledgement requires a durable marker');
  await page.api.checkPendingCommand();
  assert.equal(page.calls.fills, 0);
  assert.equal(page.calls.submits, 0);
  assert.ok(page.storage[key], 'cleanup must preserve cancellation');

  const reloaded = createHarness({
    submitResult: { status: 'success' },
    deferPendingCheck: true,
    initialStorage: { ...page.storage, _pendingCommand: command }
  });
  await reloaded.api.checkPendingCommand();
  await reloaded.api.runAutoFill({}, command.cards, {}, { sessionId });
  assert.equal(reloaded.calls.fills, 0);
  assert.equal(reloaded.calls.submits, 0);
  assert.equal(reloaded.calls.reloads, 0);
  assert.ok(reloaded.storage[key]);
}

async function testLegacyContinuationHaltsWithoutSubmitting() {
  const command = makeResumeCommand('legacy-cancelled');
  delete command.resumeSafetyVersion;
  const page = createHarness({
    submitResult: { status: 'success' },
    deferPendingCheck: true,
    initialStorage: { _pendingCommand: command }
  });
  await page.api.checkPendingCommand();
  assert.equal(page.calls.fills, 0);
  assert.equal(page.calls.submits, 0);
  assert.equal(page.storage._pendingCommand, undefined);
  assert.ok(page.storage['_autofillCancelledSession_legacy-cancelled']);
}

async function testStopCancelsScheduledRuntimeStartEvenWhenPersistenceFails() {
  for (const failPersistence of [false, true]) {
    const page = createHarness({
      submitResult: { status: 'success' },
      deferPendingCheck: true,
      deferStart: true,
      async onStorageSet(values) {
        if (failPersistence && values['_autofillCancelledSession_delayed-start']) {
          throw new Error('write failed');
        }
      }
    });
    page.calls.runtimeListeners[0]({
      ...makeResumeCommand('delayed-start'), resumeAfterCheckoutReload: false
    }, {}, () => {});
    assert.equal(page.calls.delayedStarts.length, 1);
    const response = await sendStop(page, null);
    assert.equal(response.ok, !failPersistence);
    await page.calls.delayedStarts[0]();
    assert.equal(page.calls.fills, 0);
    assert.equal(page.calls.submits, 0);
    if (!failPersistence) assert.ok(page.storage['_autofillCancelledSession_delayed-start']);
  }
}

async function testStopDuringContinuationSavePreventsNavigation() {
  let page;
  let intercepted = false;
  page = createHarness({
    submitResult: { status: 'error', source: 'page-request', terminalFailure: true, message: 'card_declined' },
    deferPendingCheck: true,
    async onStorageSet(values) {
      if (!intercepted && values._pendingCommand?.resumeAfterCheckoutReload) {
        intercepted = true;
        assert.equal((await sendStop(page, 'save-race')).ok, true);
      }
    }
  });
  const card = makeResumeCommand('unused').cards[0];
  await page.api.runAutoFill({}, [card, card], {}, { sessionId: 'save-race' });
  assert.equal(intercepted, true);
  assert.equal(page.calls.fills, 1);
  assert.equal(page.calls.submits, 1);
  assert.equal(page.calls.reloads, 0);
  assert.deepEqual(page.calls.navigations, []);
  assert.equal(page.storage._pendingCommand, undefined);
  assert.ok(page.storage['_autofillCancelledSession_save-race']);
}

async function testStopAfterPendingSnapshotPreventsResume() {
  let page;
  let intercepted = false;
  page = createHarness({
    submitResult: { status: 'success' },
    deferPendingCheck: true,
    initialStorage: { _pendingCommand: makeResumeCommand('snapshot-race') },
    async onStorageGet(keys) {
      if (!intercepted && keys === '_pendingCommand') {
        intercepted = true;
        await sendStop(page, 'snapshot-race');
      }
    }
  });
  await page.api.checkPendingCommand();
  assert.equal(intercepted, true);
  assert.equal(page.calls.fills, 0);
  assert.equal(page.calls.submits, 0);
}

async function testUnreadableCancellationStateBlocksSubmit() {
  const page = createHarness({
    deferPendingCheck: true,
    async onStorageGet(keys) {
      if (Array.isArray(keys) && keys.some(key => key.startsWith('_autofillCancelledSession_'))) {
        throw new Error('storage unavailable');
      }
    }
  });
  page.api.prepareSubmitCycleForTest(77, 'read-failure');
  const result = await page.api.clickSubmit({}, 77);
  assert.equal(result.reason, 'stopped');
}

async function testStopWhileCancellationReadFailsToPersistStillBlocksClick() {
  let page;
  let intercepted = false;
  page = createHarness({
    deferPendingCheck: true,
    async onStorageGet(keys) {
      if (!intercepted && Array.isArray(keys) && keys.includes('_autofillCancelledSession_read-race')) {
        intercepted = true;
        const response = await sendStop(page, 'read-race');
        assert.equal(response.ok, false);
        assert.equal(response.reason, 'cancellation_persistence_failed');
      }
    },
    async onStorageSet(values) {
      if (values['_autofillCancelledSession_read-race']) throw new Error('write failed');
    }
  });
  page.api.prepareSubmitCycleForTest(77, 'read-race');
  const result = await page.api.clickSubmit({}, 77);
  assert.equal(intercepted, true);
  assert.equal(result.reason, 'stopped', 'local STOP must beat a stale storage snapshot');
}

async function testCancellationAfterScrollBlocksActualClick() {
  const page = createHarness({ deferPendingCheck: true });
  const button = new FakeElement({ text: 'Subscribe', parentElement: page.body });
  let clicks = 0;
  button.addEventListener('click', () => { clicks += 1; });
  button.scrollIntoView = () => {
    page.storage['_autofillCancelledSession_before-click'] = { cancelledAt: Date.now() };
  };
  page.document.hitTarget = button;
  page.api.prepareSubmitCycleForTest(77, 'before-click');
  const result = await page.api.clickSubmit({}, 77);
  assert.equal(result.reason, 'stopped');
  assert.equal(clicks, 0);
}

async function testTerminalFailureNeverReloadsAuthenticationRedirect() {
  const { api, calls, storage, window } = createHarness();
  storage._activeStatusSessionId = 'redirect-test';
  window.__stripeAutoFillRunning = true;
  window.location.href = 'https://authentication.example.test/challenge';
  await api.finishAutofillRun('redirect-test', true, 'https://checkout.example.test/');
  assert.equal(calls.reloads, 0);
  assert.equal(window.__stripeAutoFillRunning, false);
  assert.equal(storage._pendingCommand, undefined);
}

function testStripeMessagesRequireExactOriginAndCurrentFrameSource() {
  const sourceWindow = {};
  const iframe = new FakeElement({ tagName: 'IFRAME' });
  iframe.title = 'Secure payment input frame';
  iframe.src = 'https://js.stripe.com/v3/elements-inner-payment-test.html';
  iframe.contentWindow = sourceWindow;
  const { api } = createHarness({ iframes: [iframe] });

  assert.equal(api.isTrustedStripeFrameMessage({
    origin: 'https://js.stripe.com', source: sourceWindow
  }), true);
  assert.equal(api.isTrustedStripeFrameMessage({
    origin: 'https://evil.example', source: sourceWindow
  }), false);
  assert.equal(api.isTrustedStripeFrameMessage({
    origin: 'https://js.stripe.com', source: {}
  }), false);
}


function testStripeFrameTypeRecognizesHostedCheckoutCardFrameVariants() {
  const { api } = createHarness();

  const secureCardFrame = new FakeElement({
    tagName: 'IFRAME',
    attributes: { src: 'https://js.stripe.com/v3/controller-test.html' }
  });
  secureCardFrame.title = 'Secure card input frame';
  assert.equal(api.getStripeFrameType(secureCardFrame), 'PAYMENT');

  const addressFrame = new FakeElement({
    tagName: 'IFRAME',
    attributes: { src: 'https://js.stripe.com/v3/elements-inner-accessory-target-test.html#componentName=address' }
  });
  addressFrame.title = 'Secure billing address input frame';
  assert.equal(api.getStripeFrameType(addressFrame), 'ADDRESS');

  const challengeFrame = new FakeElement({
    tagName: 'IFRAME',
    attributes: { src: 'https://js.stripe.com/v3/three-ds-challenge.html' }
  });
  challengeFrame.title = 'Secure payment challenge frame';
  assert.equal(api.getStripeFrameType(challengeFrame), null);
}

function testPaymentFrameReadyRequiresRenderedCardInputs() {
  const { api } = createHarness();
  assert.equal(api.diagnosticHasCompletePaymentFields({ frameType: 'PAYMENT', inputs: [] }), false);
  assert.equal(api.diagnosticHasCompletePaymentFields({
    frameType: 'PAYMENT',
    inputs: [
      { id: 'payment-numberInput', name: 'number', autocomplete: 'cc-number', visible: true },
      { id: 'payment-expiryInput', name: 'expiry', autocomplete: 'cc-exp', visible: true }
    ]
  }), false);
  assert.equal(api.diagnosticHasCompletePaymentFields({
    frameType: 'PAYMENT',
    inputs: [
      { id: 'payment-numberInput', name: 'number', autocomplete: 'cc-number', visible: true },
      { id: 'payment-expiryInput', name: 'expiry', autocomplete: 'cc-exp', visible: true },
      { id: 'payment-cvcInput', name: 'cvc', autocomplete: 'cc-csc', visible: true }
    ]
  }), true);
  assert.equal(api.diagnosticHasCompletePaymentFields({
    frameType: 'PAYMENT',
    inputs: [
      { id: 'Field-numberInput', name: 'number', autocomplete: 'cc-number', visible: true },
      { id: 'Field-expiryInput', name: 'expiry', autocomplete: 'cc-exp', visible: true },
      { id: 'Field-cvcInput', name: 'cvc', autocomplete: 'cc-csc', visible: false }
    ]
  }), false);
}

function testGenericStripeFrameDiagnosticReclassifiesPaymentTarget() {
  const sourceWindow = {};
  const genericFrame = new FakeElement({
    tagName: 'IFRAME',
    attributes: { src: 'https://js.stripe.com/v3/controller-without-payment-name.html' }
  });
  genericFrame.contentWindow = sourceWindow;

  const { api, calls } = createHarness({ iframes: [genericFrame] });
  assert.equal(api.getStripeFrameType(genericFrame), null);
  assert.equal(api.getActiveStripeFrameTargets().payment, null);
  assert.equal(api.isTrustedStripeFrameMessage({
    origin: 'https://js.stripe.com',
    source: sourceWindow,
    data: { type: 'STRIPE_IFRAME_DIAGNOSTIC' }
  }), true);

  const listener = calls.windowListeners.find((entry) => entry.type === 'message')?.callback;
  assert.equal(typeof listener, 'function');
  listener({
    origin: 'https://js.stripe.com',
    source: sourceWindow,
    data: {
      type: 'STRIPE_IFRAME_DIAGNOSTIC',
      data: {
        frameType: 'PAYMENT',
        inputCount: 3,
        inputs: [
          { id: 'Field-numberInput', name: 'number', autocomplete: 'cc-number', visible: true },
          { id: 'Field-expiryInput', name: 'expiry', autocomplete: 'cc-exp', visible: true },
          { id: 'Field-cvcInput', name: 'cvc', autocomplete: 'cc-csc', visible: true }
        ]
      }
    }
  });

  assert.equal(api.getKnownStripeFrameType(genericFrame), 'PAYMENT');
  assert.equal(api.getActiveStripeFrameTargets().payment, genericFrame);
  assert.equal(api.isStripeFrameReady('PAYMENT', genericFrame), true);
}

function testReloadResumeUsesLongCheckoutFieldWait() {
  const source = fs.readFileSync(CONTENT_PATH, 'utf8');
  assert.match(source, /const CHECKOUT_RELOAD_FIELD_WAIT_MS = 60000;/);
  assert.match(source, /options\.resumeAfterCheckoutReload\s*\? CHECKOUT_RELOAD_FIELD_WAIT_MS\s*:\s*CHECKOUT_FIELD_WAIT_MS/);
  assert.doesNotMatch(source, /waitForCheckoutFillMode\(9000\)/);
}

function testSubmitResultHandlingHasNoFileLogger() {
  const source = fs.readFileSync(CONTENT_PATH, 'utf8');
  const waitIndex = source.indexOf('const result = await waitForSubmitResult(submitResultTimeoutMs);');
  const diagnosticIndex = source.indexOf('log(`Result:', waitIndex);
  const resultBranchIndex = source.indexOf("if (result?.status === 'success')", waitIndex);

  assert.ok(waitIndex >= 0, 'submit-result wait must exist');
  assert.ok(diagnosticIndex > waitIndex, 'in-memory result diagnostic must remain after the wait');
  assert.ok(diagnosticIndex < resultBranchIndex, 'result diagnostic must remain before result branches');
  assert.equal(source.includes('recordSubmitResultOnce'), false);
  assert.equal(source.includes('normalizeSubmitResultForLog'), false);
  assert.equal(source.includes('SAF_APPEND_CARD_RESULT'), false);
  assert.equal(source.includes('logs.txt'), false);
}

function testProfileToastIsIsolatedSafeAndDeduplicated() {
  const { api, calls, document } = createHarness();
  const unsafeText = '<img src=x onerror=alert(1)> ✅ Done';
  const first = api.showProfileToast(unsafeText, 'done', {
    eventId: 'toast-event-1',
    durationMs: 0
  });
  assert.equal(first.shown, true);
  assert.equal(first.toast.textContent, unsafeText);
  assert.equal(first.toast.children.length, 0);
  assert.equal(first.toast.dataset.type, 'done');
  assert.equal(first.toast.getAttribute('role'), 'status');

  const host = document.documentElement.children.find((element) => (
    element.id === 'saf-profile-toast-host'
  ));
  assert.ok(host, 'toast host must be attached to the page');
  assert.ok(host.shadowRoot, 'toast styles must be isolated in a shadow root');
  assert.match(host.style.cssText, /pointer-events:none/);

  const duplicate = api.showProfileToast('Duplicate', 'done', {
    eventId: 'toast-event-1',
    durationMs: 0
  });
  assert.deepEqual(
    JSON.parse(JSON.stringify(duplicate)),
    { shown: false, reason: 'duplicate' }
  );

  for (let index = 2; index <= 6; index += 1) {
    api.showProfileToast(`Toast ${index}`, index === 6 ? 'error' : 'running', {
      eventId: `toast-event-${index}`,
      durationMs: 0
    });
  }
  const stack = host.shadowRoot.children.find((element) => (
    element.className === 'saf-toast-stack'
  ));
  assert.equal(stack.children.length, 4);
  assert.equal(first.toast.isConnected, false);
  assert.equal(stack.children.at(-1).dataset.type, 'error');
  assert.equal(stack.children.at(-1).getAttribute('role'), 'alert');

  let messageResponse = null;
  calls.runtimeListeners[0]({
    action: 'SAF_SHOW_TOAST',
    eventId: 'runtime-toast-1',
    text: 'Runtime toast',
    type: 'done'
  }, {}, (response) => { messageResponse = response; });
  assert.equal(messageResponse.ok, true);
}

function testAttemptFailureClassificationWaitsForFinalSignals() {
  const { api } = createHarness();
  assert.equal(api.classifyAttemptFailure({ status: 'timeout' }), null);
  assert.equal(api.classifyAttemptFailure({ status: 'error', message: 'Network error' }), null);
  assert.equal(api.classifyAttemptFailure({ status: 'error', message: 'Authentication required' }), null);
  assert.equal(api.classifyAttemptFailure({ status: 'error', source: 'redirect', message: '3DS challenge opened' }), null);
  assert.equal(
    api.classifyAttemptFailure({ status: 'error', message: 'บัตรของคุณถูกปฏิเสธ' }).failureClass,
    'issuer_decline'
  );
  assert.equal(
    api.classifyAttemptFailure({
      status: 'error',
      message: 'เราตรวจสอบสิทธิ์วิธีการชำระเงินของคุณไม่ได้ โปรดเลือกวิธีอื่นแล้วลองอีกครั้ง'
    }).failureClass,
    'payment_authentication_failed'
  );
  assert.equal(
    api.classifyAttemptFailure({
      status: 'error', terminalFailure: true, message: 'final processor failure'
    }).failureClass,
    'unknown_failure'
  );
}

function testImportedCardTextPreservesAssignedRoute() {
  const { api } = createHarness();
  const card = api.parseCardLine('6262780323456789|12/27|123|9|626278032');
  assert.equal(card.number, '6262780323456789');
  assert.equal(card.expiry, '12/27');
  assert.equal(card.cvc, '123');
  assert.equal(card.routeLength, 9);
  assert.equal(card.routePrefix, '626278032');
}

async function testFinalFailureSendsOnlyRequiredAttemptMetadata() {
  const page = createHarness({
    runtimeHandler(message) {
      if (message.action === 'SAF_RECORD_ATTEMPT_EVENT') {
        return { ok: true, attemptId: 'att-000001' };
      }
      return { ok: true };
    }
  });
  const card = {
    number: '6262780323456789', expiry: '12/27', cvc: '987',
    routeLength: 10, routePrefix: '6262780323'
  };
  const result = await page.api.recordFinalFailureAttempt(
    card,
    { status: 'error', message: 'บัตรของคุณถูกปฏิเสธ' },
    'fixture-session',
    1
  );
  assert.equal(result.recorded, true);
  const request = page.calls.runtimeMessages.find(message => message.action === 'SAF_RECORD_ATTEMPT_EVENT');
  assert.equal(request.event.failureClass, 'issuer_decline');
  assert.equal(request.event.requestId, 'f9-attempt-fixture-session-1');
  assert.equal(request.event.routeLength, 10);
  assert.equal(request.event.routePrefix, '6262780323');
  assert.equal(request.event.cardNumber, card.number);
  assert.equal(JSON.stringify(request).includes(card.cvc), false, 'CVV must never enter the event request');
}

async function testRunLogsOnlyFinalWebsiteFailure() {
  const card = {
    number: '6262780323456789', expiry: '12/27', cvc: '987',
    routeLength: 10, routePrefix: '6262780323'
  };
  const finalPage = createHarness({
    submitResult: { status: 'error', source: 'page', message: 'บัตรของคุณถูกปฏิเสธ' },
    runtimeHandler(message) {
      return message.action === 'SAF_RECORD_ATTEMPT_EVENT'
        ? { ok: true, attemptId: 'att-000001' }
        : { ok: true };
    }
  });
  await finalPage.api.runAutoFill({}, [card], {}, { sessionId: 'final-failure' });
  assert.equal(finalPage.calls.runtimeMessages.filter(message => message.action === 'SAF_RECORD_ATTEMPT_EVENT').length, 1);

  for (const transient of [
    { status: 'timeout' },
    { status: 'error', message: 'Network error' },
    { status: 'error', source: 'redirect', message: 'Authentication redirect detected' }
  ]) {
    const page = createHarness({ submitResult: transient });
    await page.api.runAutoFill({}, [card], {}, { sessionId: 'transient-result' });
    assert.equal(page.calls.runtimeMessages.some(message => message.action === 'SAF_RECORD_ATTEMPT_EVENT'), false);
  }
}

async function testMultiTabDirectTriggerIsIdempotentPerDocumentSession() {
  const page = createHarness({
    submitResult: { status: 'success', source: 'page-request', detail: 'succeeded' },
    deferPendingCheck: true
  });
  const card = { number: '4242424242424242', expiry: '12/30', cvc: '123' };
  const options = { multiTab: true };
  assert.equal(page.window.__safRunAutoFill({}, [card], {}, 'multi-idempotent', options), 'started');
  assert.equal(page.window.__safMultiF8Inspect().acceptedSessionId, 'multi-idempotent');
  assert.equal(
    page.window.__safRunAutoFill({}, [card], {}, 'multi-idempotent', options),
    'already-accepted',
    'a response-loss retry must be acknowledged without starting another run'
  );
  for (let i = 0; i < 40 && page.calls.submits < 1; i += 1) {
    await new Promise(resolve => setImmediate(resolve));
  }
  for (let i = 0; i < 40 && page.window.__stripeAutoFillRunning === true; i += 1) {
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.notEqual(page.window.__stripeAutoFillRunning, true, 'the first run should finish in the fixture');
  assert.equal(
    page.window.__safRunAutoFill({}, [card], {}, 'multi-idempotent', options),
    'already-accepted',
    'the same session must stay idempotent after the first run stops'
  );
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(
    page.window.__safRunAutoFill({}, [card], {}, 'multi-idempotent-new-session', options),
    'already-accepted',
    'a new coordinator session must not refill the same document'
  );
  assert.equal(page.calls.fills, 1);
  assert.equal(page.calls.submits, 1);
}

async function main() {
  const tests = [
    testDisabledStatesMatchRuntimeDiagnostics,
    testSubmitLoadingStatesBlockClicks,
    testSubmitWaitsForLoadingToFinishAndRemainStable,
    testF8TypingAccelerationIsScopedAndExactlyTwoTimesFaster,
    testMultiTabRunPassesDoubleSpeedConfigIntoTheRealFillBoundary,
    testSubmitReadinessResetsWhenLoadingReturns,
    testSubmitWaitTimeoutNeverReportsBusyButtonReady,
    testSemanticLabelsDoNotMatchPaymentClassNoise,
    testSubmitRankingPrefersCheckoutAction,
    testClickMustDispatchAnObservableEvent,
    testBlockReasonsCoverRerenderAndOverlay,
    testRerenderedSubmitUsesFreshDomElement,
    testRerenderedSubmitMustRestabilizeBeforeClick,
    testCurrentAccessoryTargetFrameIsAddress,
    testTopPageStateVerificationAcceptsStripeThailandAliases,
    testStateDiagnosticIsIncludedInBlockingMessage,
    testTopPageEmailIsOutsideAddressContract,
    testTopPageCheckoutWithoutCountryControlTreatsCountryAsFixed,
    testTopPageFillAndPayloadSanitizerNeverUseEmail,
    testTopPageWrongDefaultCountryBlocksWithoutChangingIt,
    testPakistanTopPageStateDependsOnRenderedControl,
    testThaiPaymentNotApprovedStopsImmediately,
    testBrowserSavePromptFallbackDismissesOnlySavePrompts,
    testCountryStateAndAddressMatchingAreExact,
    testTopPageRepairsStateAfterPostalRerender,
    testStopDisarmsPendingSubmitBeforeClick,
    testIncompletePaymentAlwaysBlocksArming,
    testSuccessRequiresTransactionSpecificEvidence,
    testTimeoutIsUnknownAndMustAbortRun,
    testConflictingPaymentSignalsRemainUnknown,
    testPromoRemovedConfirmOverridesSuccessAndDoesNotCountAsCardFailure,
    testBillingTaxGateWaitsForBothSuccessfulRequests,
    testBillingTaxGateBlocksFailedOrIncompletePairs,
    testBillingTaxGateAcceptsCoalescedOrTaxOnlySettlements,
    testMultiTabTaxTrackingTimeoutFallsBackToStableSubmitReadiness,
    testLatePreviousSubmitResponseCannotAffectNewSubmit,
    testExplicitConfirmFailureRequiresTerminalEvidence,
    testEveryCheckoutErrorPermitsCleanReloadContinuation,
    testCheckoutReloadResumeUrlMustMatchSession,
    testTerminalFailureReloadsWithNextCardContinuation,
    testPaymentNotApprovedStopsRunAndRequestsProfileClose,
    testEveryUnknownOrErrorResultReloadsBeforeNextCard,
    testPreSubmitErrorsDoNotAdvanceToNextCard,
    testAuthenticationRedirectReturnsToCheckoutBeforeNextCard,
    testResumedRunStartsAtSavedNextCardIndex,
    testReloadedDocumentConsumesContinuationAndFillsNextCard,
    testThreeConsecutiveDocumentsKeepReloadingAfterFailures,
    testOtherTabCannotConsumeCheckoutReloadContinuation,
    testStoppedSessionCannotResumeAfterReloadOrDelayedStart,
    testLegacyContinuationHaltsWithoutSubmitting,
    testStopCancelsScheduledRuntimeStartEvenWhenPersistenceFails,
    testStopDuringContinuationSavePreventsNavigation,
    testStopAfterPendingSnapshotPreventsResume,
    testUnreadableCancellationStateBlocksSubmit,
    testStopWhileCancellationReadFailsToPersistStillBlocksClick,
    testCancellationAfterScrollBlocksActualClick,
    testTerminalFailureNeverReloadsAuthenticationRedirect,
    testStripeMessagesRequireExactOriginAndCurrentFrameSource,
    testStripeFrameTypeRecognizesHostedCheckoutCardFrameVariants,
    testPaymentFrameReadyRequiresRenderedCardInputs,
    testGenericStripeFrameDiagnosticReclassifiesPaymentTarget,
    testReloadResumeUsesLongCheckoutFieldWait,
    testSubmitResultHandlingHasNoFileLogger,
    testProfileToastIsIsolatedSafeAndDeduplicated,
    testImportedCardTextPreservesAssignedRoute,
    testAttemptFailureClassificationWaitsForFinalSignals,
    testFinalFailureSendsOnlyRequiredAttemptMetadata,
    testRunLogsOnlyFinalWebsiteFailure,
    testMultiTabDirectTriggerIsIdempotentPerDocumentSession
  ];
  for (const test of tests) {
    await test();
    console.log(`PASS ${test.name}`);
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { createHarness, FakeElement };
