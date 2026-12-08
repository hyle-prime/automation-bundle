'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const IFRAME_FILLER_PATH = path.resolve(__dirname, '..', 'iframe-filler.js');

class FakeEvent {
  constructor(type, options = {}) {
    this.type = type;
    Object.assign(this, options);
  }
}

class FakeInput {
  constructor({ id = '', name = '', autocomplete = '', value = '' } = {}) {
    this.id = id;
    this.name = name;
    this.type = 'text';
    this.tagName = 'INPUT';
    this.placeholder = '';
    this.inputMode = '';
    this.disabled = false;
    this.readOnly = false;
    this.required = false;
    this.isConnected = true;
    this.labels = [];
    this.attributes = { autocomplete };
    this.events = [];
    this._value = String(value || '');
  }

  get value() { return this._value; }
  set value(value) { this._value = String(value ?? ''); }
  focus() {}
  blur() {}
  click() {}
  scrollIntoView() {}
  dispatchEvent(event) { this.events.push(event.type); return true; }
  getClientRects() { return [{ width: 200, height: 40 }]; }
  getAttribute(name) {
    if (name === 'id') return this.id || null;
    if (name === 'name') return this.name || null;
    if (name === 'autocomplete') return this.attributes.autocomplete || null;
    if (name === 'type') return this.type || null;
    if (name === 'aria-hidden') return null;
    if (name === 'aria-required') return null;
    if (name === 'aria-label') return null;
    if (name === 'placeholder') return this.placeholder || null;
    return null;
  }
}

function createHarness() {
  const parentMessages = [];
  const listeners = {};
  const number = new FakeInput({ id: 'Field-numberInput', name: 'cardnumber', autocomplete: 'cc-number' });
  const expiry = new FakeInput({ id: 'Field-expiryInput', name: 'exp-date', autocomplete: 'cc-exp' });
  const cvc = new FakeInput({ id: 'Field-cvcInput', name: 'cvc', autocomplete: 'cc-csc' });
  const controls = [number, expiry, cvc];

  const matchesSelector = (control, selector) => {
    if (selector === `#${control.id}`) return true;
    const name = selector.match(/^input\[name="([^"]+)"\]$/)?.[1];
    if (name && control.name === name) return true;
    const autocomplete = selector.match(/^input\[autocomplete="([^"]+)"\]$/)?.[1];
    if (autocomplete && control.getAttribute('autocomplete') === autocomplete) return true;
    return false;
  };

  const document = {
    body: {},
    documentElement: {},
    referrer: 'https://chatgpt.com/checkout/openai_llc/cs_live_test',
    addEventListener() {},
    querySelector(selector) {
      return controls.find((control) => matchesSelector(control, selector)) || null;
    },
    querySelectorAll(selector) {
      if (selector === 'input, select, textarea') return controls.slice();
      return controls.filter((control) => matchesSelector(control, selector));
    }
  };

  const window = {
    location: { href: 'https://js.stripe.com/v3/controller-test-frame.html' },
    HTMLInputElement: FakeInput,
    parent: { postMessage(message) { parentMessages.push(message); } },
    addEventListener(type, listener) { listeners[type] = listener; },
    getComputedStyle() { return { display: 'block', visibility: 'visible' }; },
    StripeAutofillTimingConfig: { EXACT_FIELD_TIMINGS: { cardNumber: {}, cardExpiry: {}, cardCvc: {} } },
    StripeAutofillTiming: {
      getFieldTiming() { return { typingMinMs: 0, typingMaxMs: 0, transitionMinMs: 0, transitionMaxMs: 0 }; },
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
    chrome: { runtime: { sendMessage: async () => ({ ok: true }) } },
    HTMLInputElement: FakeInput,
    Event: FakeEvent,
    InputEvent: FakeEvent,
    KeyboardEvent: FakeEvent,
    MutationObserver: class { observe() {} disconnect() {} },
    setTimeout(callback) { if (callback?.name !== 'sendDiagnostic') queueMicrotask(callback); return 1; },
    clearTimeout() {},
    setInterval() { return 1; },
    clearInterval() {},
    queueMicrotask,
    Date,
    WeakSet,
    console: { log() {}, warn() {}, error() {} }
  });

  vm.runInContext(fs.readFileSync(IFRAME_FILLER_PATH, 'utf8'), context, { filename: IFRAME_FILLER_PATH });
  return { parentMessages, listeners, number, expiry, cvc, window };
}

async function testUnknownStripeFrameClassifiesPaymentFromRenderedInputs() {
  const harness = createHarness();
  assert.equal(typeof harness.listeners.message, 'function', 'listener must stay installed for initially OTHER frames');
  assert.equal(harness.parentMessages[0]?.frameType, 'OTHER');

  await harness.listeners.message({
    source: harness.window.parent,
    origin: 'https://chatgpt.com',
    data: {
      type: 'STRIPE_AUTOFILL_DATA',
      cycleId: 42,
      card: { number: '4242424242424242', expiry: '12/34', cvc: '123' },
      config: { deterministicTiming: true, typeDelay: 0 }
    }
  });

  const done = harness.parentMessages.findLast((message) => (
    message.type === 'STRIPE_AUTOFILL_DONE' && message.cycleId === 42
  ));
  assert.ok(done, 'payment frame should respond');
  assert.equal(done.frameType, 'PAYMENT');
  assert.equal(done.success, true);
  assert.equal(harness.number.value.replace(/\D/g, ''), '4242424242424242');
  assert.equal(harness.expiry.value.replace(/\D/g, ''), '1234');
  assert.equal(harness.cvc.value, '123');
}

async function main() {
  await testUnknownStripeFrameClassifiesPaymentFromRenderedInputs();
  console.log('PASS testUnknownStripeFrameClassifiesPaymentFromRenderedInputs');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
