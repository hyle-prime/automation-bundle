'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const IFRAME_FILLER_PATH = path.resolve(__dirname, '..', 'iframe-filler.js');
const CONTENT_PATH = path.resolve(__dirname, '..', 'content.js');

class FakeEvent {
  constructor(type) {
    this.type = type;
  }
}

class FakeInput {
  constructor(value = '') {
    this._value = value;
    this.tagName = 'INPUT';
    this.disabled = false;
    this.readOnly = false;
    this.required = false;
  }

  get value() { return this._value; }
  set value(value) { this._value = String(value ?? ''); }
  focus() {}
  click() {}
  scrollIntoView() {}
  dispatchEvent() { return true; }
  getAttribute() { return null; }
  getClientRects() { return [{ width: 200, height: 40 }]; }
}

class FakeSelect extends FakeInput {
  constructor(optionTexts, value) {
    super(value);
    this.tagName = 'SELECT';
    this.options = optionTexts.map((text) => ({ value: text, text, label: text }));
  }

  get selectedOptions() {
    const selected = this.options.find((option) => option.value === this.value);
    return selected ? [selected] : [];
  }
}

function createHarness({
  resetStateDuringVerification = false,
  legacyIframeRuntimeLoaded = false
} = {}) {
  const parentMessages = [];
  const listeners = {};
  let messageListenerAdds = 0;
  const staleState = new FakeSelect(['', 'Roi Et', 'Bangkok'], 'Roi Et');
  const refreshedState = new FakeSelect(['', 'Roi Et', 'Phatthalung'], 'Roi Et');
  const replacementState = new FakeSelect(['', 'Roi Et', 'Phatthalung'], '');
  let inspectionState = refreshedState;
  let activeFillState = refreshedState;
  let phase = 'fill';
  let stateQueryCount = 0;
  let stateReset = false;

  const resolveState = () => {
    if (phase === 'inspect') return inspectionState;
    stateQueryCount += 1;
    return stateQueryCount === 1 ? staleState : activeFillState;
  };

  const document = {
    body: {},
    documentElement: {},
    addEventListener() {},
    querySelector(selector) {
      if (selector === '#billingAddress-administrativeAreaInput') return resolveState();
      return null;
    },
    querySelectorAll(selector) {
      if (selector === 'input, select, textarea') {
        if (phase === 'fill' && resetStateDuringVerification && !stateReset) {
          stateReset = true;
          activeFillState = replacementState;
        }
        return [phase === 'inspect' ? inspectionState : activeFillState];
      }
      return [];
    }
  };

  const window = {
    location: { href: 'https://js.stripe.com/v3/elements-inner-address-test.html' },
    __stripeIframeFillerV4: legacyIframeRuntimeLoaded,
    HTMLInputElement: FakeInput,
    parent: {
      postMessage(message) {
        parentMessages.push(message);
      }
    },
    addEventListener(type, listener) {
      if (type === 'message') messageListenerAdds += 1;
      listeners[type] = listener;
    },
    getComputedStyle() {
      return { display: 'block', visibility: 'visible' };
    },
    StripeAutofillTimingConfig: {
      EXACT_FIELD_TIMINGS: { state: {} }
    },
    StripeAutofillTiming: {
      getFieldTiming() {
        return {
          typingMinMs: 0,
          typingMaxMs: 0,
          transitionMinMs: 0,
          transitionMaxMs: 0
        };
      },
      randomBetween() { return 0; },
      getDelayOptions() { return { deterministic: true }; },
      async typeIntoField(input, value, _timing, options) {
        options.setValue(input, String(value ?? ''));
        options.dispatchChangeEvent(input);
        return true;
      }
    }
  };

  const context = vm.createContext({
    window,
    document,
    chrome: {
      runtime: {
        sendMessage: async () => ({ ok: true })
      }
    },
    HTMLInputElement: FakeInput,
    Event: FakeEvent,
    InputEvent: FakeEvent,
    KeyboardEvent: FakeEvent,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    setTimeout(callback) {
      queueMicrotask(callback);
      return 1;
    },
    clearTimeout() {},
    setInterval() { return 1; },
    clearInterval() {},
    queueMicrotask,
    Date,
    WeakSet,
    console: { log() {}, warn() {}, error() {} }
  });

  const iframeFillerSource = fs.readFileSync(IFRAME_FILLER_PATH, 'utf8');
  vm.runInContext(iframeFillerSource, context, {
    filename: IFRAME_FILLER_PATH
  });

  return {
    parentMessages,
    refreshedState,
    replacementState,
    get messageListenerAdds() { return messageListenerAdds; },
    get messageListener() { return listeners.message; },
    dispatchMessage(data, overrides = {}) {
      return listeners.message({
        source: window.parent,
        origin: 'https://checkout.example.test',
        data,
        ...overrides
      });
    },
    reinject() {
      vm.runInContext(iframeFillerSource, context, { filename: IFRAME_FILLER_PATH });
    },
    inspectWith(state) {
      phase = 'inspect';
      inspectionState = state;
    }
  };
}

async function testWaitsForNewStateOptionsAndReplacesOldState() {
  const harness = createHarness();
  assert.equal(typeof harness.messageListener, 'function');

  await harness.dispatchMessage({
      type: 'STRIPE_AUTOFILL_DATA',
      cycleId: 1,
      billingInfo: { doSi: 'Phatthalung' },
      config: { deterministicTiming: true }
  });

  const done = harness.parentMessages.find((message) => (
    message.type === 'STRIPE_AUTOFILL_DONE' && message.cycleId === 1
  ));
  assert.ok(done, 'address frame did not report fill completion');
  assert.equal(harness.refreshedState.value, 'Phatthalung');
  assert.equal(done.results.doSi, true);
  assert.equal(done.results.completion.complete, true);
  assert.deepEqual(Array.from(done.results.completion.missingFields), []);
}

async function testRejectsAStaleNonEmptyState() {
  const harness = createHarness();
  const staleState = new FakeSelect(['', 'Roi Et', 'Suphan Buri'], 'Roi Et');
  harness.inspectWith(staleState);

  await harness.dispatchMessage({
      type: 'STRIPE_AUTOFILL_INSPECT',
      cycleId: 2,
      billingInfo: { doSi: 'Suphan Buri' }
  });

  const inspected = harness.parentMessages.find((message) => (
    message.type === 'STRIPE_AUTOFILL_INSPECTED' && message.cycleId === 2
  ));
  assert.ok(inspected, 'address frame did not report inspection');
  assert.equal(inspected.results.completion.complete, false);
  assert.deepEqual(Array.from(inspected.results.completion.missingFields), ['state']);
}

async function testRepairsStateAfterLateRerender() {
  const harness = createHarness({ resetStateDuringVerification: true });

  await harness.dispatchMessage({
      type: 'STRIPE_AUTOFILL_DATA',
      cycleId: 3,
      billingInfo: { doSi: 'Phatthalung' },
      config: { deterministicTiming: true }
  });

  const done = harness.parentMessages.find((message) => (
    message.type === 'STRIPE_AUTOFILL_DONE' && message.cycleId === 3
  ));
  assert.ok(done, 'address frame did not report fill completion after state rerender');
  assert.equal(harness.replacementState.value, 'Phatthalung');
  assert.equal(done.results.doSi, true);
  assert.equal(done.results.completion.complete, true);
  assert.deepEqual(Array.from(done.results.completion.missingFields), []);
}

async function testIframeReinjectionDoesNotAddAnotherListener() {
  const harness = createHarness();
  assert.equal(harness.messageListenerAdds, 1);
  harness.reinject();
  assert.equal(harness.messageListenerAdds, 1);

  const legacyHarness = createHarness({ legacyIframeRuntimeLoaded: true });
  assert.equal(legacyHarness.messageListenerAdds, 0);
}

function testContentSkipsHotReloadOverExistingRuntime() {
  const logs = [];
  const window = {
    __stripeAutoFillLoaded: true,
    __stripeAutoFillVersion: '1.0.14'
  };
  vm.runInNewContext(fs.readFileSync(CONTENT_PATH, 'utf8'), {
    window,
    console: {
      log(message) { logs.push(message); }
    }
  }, { filename: CONTENT_PATH });

  assert.equal(window.__stripeAutoFillVersion, '1.0.14');
  assert.ok(logs.some((message) => String(message).includes('reload the page')));
}

async function main() {
  await testWaitsForNewStateOptionsAndReplacesOldState();
  await testRejectsAStaleNonEmptyState();
  await testRepairsStateAfterLateRerender();
  await testIframeReinjectionDoesNotAddAnotherListener();
  testContentSkipsHotReloadOverExistingRuntime();
  process.stdout.write(JSON.stringify({
    stateReplacedAfterOptionsRefresh: true,
    staleStateRejected: true,
    lateRerenderRepaired: true,
    hotReloadGuarded: true
  }));
}

main().catch((error) => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
