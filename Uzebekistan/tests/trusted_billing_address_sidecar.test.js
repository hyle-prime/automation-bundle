'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const CONTENT_PATH = path.resolve(__dirname, '..', 'content.js');
const IFRAME_FILLER_PATH = path.resolve(__dirname, '..', 'iframe-filler.js');

// This test-only policy is the boundary for a future trusted address adapter.
// The hosted checkout supplies country; payment and submit stay outside it.
const TRUSTED_BILLING_ADDRESS_FIELD_KEYS = Object.freeze([
  'fullName',
  'state',
  'city',
  'address1',
  'address2',
  'postalCode'
]);

const TOP_PAGE_ADDRESS_ORDER = Object.freeze([
  'fullName',
  'state',
  'city',
  'address1',
  'address2',
  'postalCode'
]);

const IFRAME_ADDRESS_ORDER = Object.freeze([
  'fullName',
  'city',
  'address1',
  'address2',
  'postalCode',
  'state'
]);
const WHOLE_FIELD_ADDRESS_ORDER = Object.freeze([
  'state', 'fullName', 'city', 'address1', 'address2', 'postalCode'
]);

function isTrustedBillingAddressFieldKey(fieldKey) {
  return TRUSTED_BILLING_ADDRESS_FIELD_KEYS.includes(String(fieldKey || ''));
}

class FakeEvent {
  constructor(type, options = {}) {
    this.type = type;
    Object.assign(this, options);
  }
}

class FakeInput {
  constructor(options = {}) {
    this.fieldKey = options.fieldKey || '';
    this.id = options.id || '';
    this.name = options.name || '';
    this.type = options.type || 'text';
    this.tagName = String(options.tagName || 'INPUT').toUpperCase();
    this.disabled = options.disabled === true;
    this.readOnly = options.readOnly === true;
    this.required = options.required === true;
    this.isConnected = options.isConnected !== false;
    this.labels = [];
    this._value = String(options.value ?? '');
    this._events = options.events || [];
    this._attributes = { ...(options.attributes || {}) };
  }

  get value() {
    return this._value;
  }

  set value(value) {
    this._value = String(value ?? '');
  }

  focus() {}
  click() {}
  scrollIntoView() {}
  addEventListener() {}
  removeEventListener() {}
  closest() { return null; }
  matches() { return false; }

  dispatchEvent(event) {
    if (
      this.fieldKey &&
      (event?.type === 'input' || event?.type === 'change') &&
      !this._events.includes(this.fieldKey)
    ) {
      this._events.push(this.fieldKey);
    }
    return true;
  }

  getAttribute(name) {
    if (name === 'id') return this.id || null;
    if (name === 'name') return this.name || null;
    if (name === 'type') return this.type || null;
    return Object.prototype.hasOwnProperty.call(this._attributes, name)
      ? this._attributes[name]
      : null;
  }

  getClientRects() {
    return [{ width: 220, height: 40 }];
  }

  getBoundingClientRect() {
    return { left: 20, top: 20, right: 240, bottom: 60, width: 220, height: 40 };
  }
}

class FakeSelect extends FakeInput {
  constructor(options = {}) {
    super({ ...options, tagName: 'SELECT' });
    this.options = (options.options || []).map((option) => ({
      value: String(option.value ?? ''),
      text: String(option.text ?? option.label ?? option.value ?? ''),
      label: String(option.label ?? option.text ?? option.value ?? ''),
      disabled: option.disabled === true
    }));
  }

  get selectedOptions() {
    const selected = this.options.find((option) => option.value === this.value);
    return selected ? [selected] : [];
  }
}

function createTimingAdapter() {
  return {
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
  };
}

function createContentHarness() {
  const events = [];
  const selectorMap = new Map();
  const makeInput = (fieldKey, id) => new FakeInput({ fieldKey, id, events });
  const fields = {
    fullName: makeInput('fullName', 'billingName'),
    country: new FakeSelect({
      fieldKey: 'country',
      id: 'billingCountry',
      value: 'TH',
      events,
      options: [
        { value: '', text: 'Select country', disabled: true },
        { value: 'TH', text: 'Thailand', label: 'Thailand' }
      ]
    }),
    state: new FakeSelect({
      fieldKey: 'state',
      id: 'billingAdministrativeArea',
      events,
      options: [
        { value: '', text: 'Select state', disabled: true },
        { value: 'Bangkok', text: 'Bangkok', label: 'Bangkok' }
      ]
    }),
    city: makeInput('city', 'billingLocality'),
    address1: makeInput('address1', 'billingAddressLine1'),
    address2: makeInput('address2', 'billingAddressLine2'),
    postalCode: makeInput('postalCode', 'billingPostalCode')
  };

  const selectors = {
    '#billingName': fields.fullName,
    '#billingCountry': fields.country,
    '#billingAdministrativeArea': fields.state,
    '#billingLocality': fields.city,
    '#billingAddressLine1': fields.address1,
    '#billingAddressLine2': fields.address2,
    '#billingPostalCode': fields.postalCode
  };
  Object.entries(selectors).forEach(([selector, field]) => selectorMap.set(selector, field));

  const document = {
    body: new FakeInput({ tagName: 'BODY' }),
    documentElement: new FakeInput({ tagName: 'HTML' }),
    title: 'Address fixture',
    addEventListener() {},
    createElement(tagName) { return new FakeInput({ tagName }); },
    querySelector(selector) { return selectorMap.get(selector) || null; },
    querySelectorAll() { return []; },
    elementFromPoint() { return null; }
  };
  const window = {
    location: { href: 'https://checkout.example.test/address-fixture' },
    innerWidth: 1280,
    innerHeight: 720,
    addEventListener() {},
    getComputedStyle() { return { display: 'block', visibility: 'visible' }; },
    StripeAutofillTimingConfig: { EXACT_FIELD_TIMINGS: {} },
    StripeAutofillTiming: createTimingAdapter()
  };
  const context = vm.createContext({
    __SAF_ENABLE_TEST_HOOKS__: true,
    chrome: {
      runtime: {
        onMessage: { addListener() {} },
        sendMessage() { return Promise.resolve({ ok: true }); }
      },
      storage: {
        local: {
          get() { return Promise.resolve({}); },
          set() { return Promise.resolve(); },
          remove() { return Promise.resolve(); }
        }
      }
    },
    console: { log() {}, warn() {}, error() {} },
    document,
    window,
    Element: FakeInput,
    Event: FakeEvent,
    InputEvent: FakeEvent,
    KeyboardEvent: FakeEvent,
    MouseEvent: FakeEvent,
    PointerEvent: FakeEvent,
    MutationObserver: class { observe() {} disconnect() {} },
    URL,
    WeakSet,
    queueMicrotask,
    setInterval() { return 1; },
    clearInterval() {},
    setTimeout(callback) {
      if (callback?.name === 'checkPendingCommand') return 1;
      queueMicrotask(callback);
      return 1;
    },
    clearTimeout() {}
  });

  vm.runInContext(fs.readFileSync(CONTENT_PATH, 'utf8'), context, {
    filename: CONTENT_PATH
  });
  return { api: context.__SAF_TEST_HOOKS__, events };
}

function createIframeHarness() {
  const events = [];
  const parentMessages = [];
  const listeners = {};
  const makeInput = (fieldKey, id, name = '') => new FakeInput({
    fieldKey,
    id,
    name,
    events
  });
  const fields = {
    fullName: makeInput('fullName', 'billingAddress-nameInput', 'name'),
    country: new FakeSelect({
      fieldKey: 'country',
      id: 'billingAddress-countryInput',
      name: 'country',
      value: 'TH',
      events,
      options: [
        { value: '', text: 'Select country', disabled: true },
        { value: 'TH', text: 'Thailand', label: 'Thailand' }
      ]
    }),
    state: new FakeSelect({
      fieldKey: 'state',
      id: 'billingAddress-administrativeAreaInput',
      name: 'administrativeArea',
      events,
      options: [
        { value: '', text: 'Select state', disabled: true },
        { value: 'Bangkok', text: 'Bangkok', label: 'Bangkok' }
      ]
    }),
    city: makeInput('city', 'billingAddress-localityInput', 'locality'),
    address1: makeInput('address1', 'billingAddress-addressLine1Input', 'addressLine1'),
    address2: makeInput('address2', 'billingAddress-addressLine2Input', 'addressLine2'),
    postalCode: makeInput('postalCode', 'billingAddress-postalCodeInput', 'postalCode')
  };
  const selectorMap = new Map([
    ['#billingAddress-nameInput', fields.fullName],
    ['input[name="name"]', fields.fullName],
    ['#billingAddress-countryInput', fields.country],
    ['select[name="country"]', fields.country],
    ['#billingAddress-administrativeAreaInput', fields.state],
    ['select[name="administrativeArea"]', fields.state],
    ['select[autocomplete="billing address-level1"]', fields.state],
    ['#billingAddress-localityInput', fields.city],
    ['input[name="locality"]', fields.city],
    ['#billingAddress-addressLine1Input', fields.address1],
    ['input[name="addressLine1"]', fields.address1],
    ['#billingAddress-addressLine2Input', fields.address2],
    ['input[name="addressLine2"]', fields.address2],
    ['#billingAddress-postalCodeInput', fields.postalCode],
    ['input[name="postalCode"]', fields.postalCode]
  ]);
  const allFields = Object.values(fields);
  const document = {
    body: {},
    documentElement: {},
    addEventListener() {},
    querySelector(selector) { return selectorMap.get(selector) || null; },
    querySelectorAll(selector) {
      if (selector === 'input, select, textarea') return allFields;
      const field = selectorMap.get(selector);
      return field ? [field] : [];
    }
  };
  const window = {
    location: { href: 'https://js.stripe.com/v3/elements-inner-address-test.html' },
    HTMLInputElement: FakeInput,
    parent: { postMessage(message) { parentMessages.push(message); } },
    addEventListener(type, listener) { listeners[type] = listener; },
    getComputedStyle() { return { display: 'block', visibility: 'visible' }; },
    StripeAutofillTimingConfig: { EXACT_FIELD_TIMINGS: {} },
    StripeAutofillTiming: createTimingAdapter()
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
    setTimeout(callback) {
      if (callback?.name === 'sendDiagnostic') return 1;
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

  vm.runInContext(fs.readFileSync(IFRAME_FILLER_PATH, 'utf8'), context, {
    filename: IFRAME_FILLER_PATH
  });
  return { events, parentMessages, messageListener: listeners.message, parentWindow: window.parent };
}

function readBetween(source, startMarker, endMarker, label) {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, `${label}: start marker not found`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, `${label}: end marker not found`);
  return source.slice(start, end);
}

function testTrustedBillingAddressWhitelistRejectsPaymentAndSubmitKeys() {
  assert.deepEqual(TRUSTED_BILLING_ADDRESS_FIELD_KEYS, TOP_PAGE_ADDRESS_ORDER);
  for (const fieldKey of TRUSTED_BILLING_ADDRESS_FIELD_KEYS) {
    assert.equal(isTrustedBillingAddressFieldKey(fieldKey), true, `${fieldKey} must be allowed`);
  }
  for (const paymentOrSubmitKey of [
    'country',
    'cardNumber',
    'cardExpiry',
    'cardCvc',
    'clickSubmit',
    'payment',
    'submit',
    'unknown'
  ]) {
    assert.equal(
      isTrustedBillingAddressFieldKey(paymentOrSubmitKey),
      false,
      `${paymentOrSubmitKey} must not be accepted by the trusted address policy`
    );
  }
}

async function testTopPageAddressFillOrderSkipsCountry() {
  const { api, events } = createContentHarness();
  assert.equal(typeof api?.fillTopPageCheckout, 'function');

  const result = await api.fillTopPageCheckout(
    {
      fullName: 'Example Person',
      country: 'Thailand',
      doSi: 'Bangkok',
      city: 'Bangkok',
      address1: 'Example Road',
      address2: 'Example Suite',
      postalCode: '10100'
    },
    {},
    { deterministicTiming: true },
    { includePayment: false, includeAddress: true }
  );

  assert.equal(result.PAYMENT, null, 'the address fixture must not invoke payment filling');
  assert.equal(result.ADDRESS.results.completion.complete, true);
  assert.deepEqual(events, TOP_PAGE_ADDRESS_ORDER);
}

async function testIframeAddressFillOrderSkipsCountry() {
  const { events, parentMessages, messageListener, parentWindow } = createIframeHarness();
  assert.equal(typeof messageListener, 'function', 'address frame did not install a listener');

  await messageListener({
    source: parentWindow,
    origin: 'https://checkout.example.test',
    data: {
      type: 'STRIPE_AUTOFILL_DATA',
      cycleId: 1,
      billingInfo: {
        fullName: 'Example Person',
        country: 'Thailand',
        doSi: 'Bangkok',
        city: 'Bangkok',
        address1: 'Example Road',
        address2: 'Example Suite',
        postalCode: '10100'
      },
      config: { deterministicTiming: true, typeDelay: 0 }
    }
  });

  const done = parentMessages.find((message) => (
    message.type === 'STRIPE_AUTOFILL_DONE' && message.cycleId === 1
  ));
  assert.ok(done, 'address frame did not report completion');
  assert.equal(done.success, true);
  assert.equal(done.results.completion.complete, true);
  assert.deepEqual(events, IFRAME_ADDRESS_ORDER);
}

async function testIframeFillsWholeBillingBatchWithoutPerFieldTaxHandshake() {
  const { events, parentMessages, messageListener, parentWindow } = createIframeHarness();
  await messageListener({
    source: parentWindow,
    origin: 'https://checkout.example.test',
    data: {
      type: 'STRIPE_AUTOFILL_DATA', cycleId: 9,
      billingInfo: {
        fullName: 'Example Person', country: 'Thailand', doSi: 'Bangkok', city: 'Bangkok',
        address1: 'Example Road', address2: 'Example Suite', postalCode: '10100'
      },
      config: { deterministicTiming: true, typeDelay: 0, billingWholeField: true }
    }
  });
  const commits = parentMessages.filter(message => message.type === 'STRIPE_BILLING_FIELD_COMMITTED');
  assert.deepEqual(commits, []);
  assert.deepEqual(events, WHOLE_FIELD_ADDRESS_ORDER);
  assert.ok(parentMessages.some(message => message.type === 'STRIPE_AUTOFILL_DONE' && message.success === true));
}

async function testTopPageWholeBillingSelectsStateBeforeTextFields() {
  const { api, events } = createContentHarness();
  const result = await api.fillTopPageCheckout({
    fullName: 'Example Person', country: 'Thailand', doSi: 'Bangkok', city: 'Bangkok',
    address1: 'Example Road', address2: 'Example Suite', postalCode: '10100'
  }, {}, { deterministicTiming: true, billingWholeField: true }, {
    includePayment: false, includeAddress: true
  });
  assert.equal(result.ADDRESS.results.completion.complete, true);
  assert.deepEqual(events, WHOLE_FIELD_ADDRESS_ORDER);
}

function testPaymentAndSubmitFunctionsRemainOnLegacyPaths() {
  const contentSource = fs.readFileSync(CONTENT_PATH, 'utf8');
  const iframeSource = fs.readFileSync(IFRAME_FILLER_PATH, 'utf8');
  const topPayment = readBetween(
    contentSource,
    'async function fillTopPageCheckout',
    '    if (includeAddress)',
    'top-page payment segment'
  );
  const iframePayment = readBetween(
    iframeSource,
    'async function fillPayment',
    '  async function fillAddress',
    'iframe payment function'
  );
  const submit = readBetween(
    contentSource,
    'async function clickSubmit',
    '  function waitForSubmitResult',
    'submit function'
  );

  assert.match(topPayment, /typeIntoTopField\([^\n]+['"]cardNumber['"]\)/);
  assert.match(topPayment, /typeIntoTopField\([^\n]+['"]cardExpiry['"]\)/);
  assert.match(topPayment, /typeIntoTopField\([^\n]+['"]cardCvc['"]\)/);
  assert.doesNotMatch(topPayment, /trusted/iu);

  assert.match(iframePayment, /typeInto\([^\n]+['"]cardNumber['"]\)/);
  assert.match(iframePayment, /typeInto\([^\n]+['"]cardExpiry['"]\)/);
  assert.match(iframePayment, /typeInto\([^\n]+['"]cardCvc['"]\)/);
  assert.doesNotMatch(iframePayment, /trusted/iu);

  assert.match(submit, /clickElement\(submitBtn\)/);
  assert.doesNotMatch(submit, /trusted/iu);
}

async function main() {
  testTrustedBillingAddressWhitelistRejectsPaymentAndSubmitKeys();
  await testTopPageAddressFillOrderSkipsCountry();
  await testIframeAddressFillOrderSkipsCountry();
  await testIframeFillsWholeBillingBatchWithoutPerFieldTaxHandshake();
  await testTopPageWholeBillingSelectsStateBeforeTextFields();
  testPaymentAndSubmitFunctionsRemainOnLegacyPaths();

  process.stdout.write(JSON.stringify({
    trustedAddressWhitelist: TRUSTED_BILLING_ADDRESS_FIELD_KEYS,
    topPageAddressOrder: TOP_PAGE_ADDRESS_ORDER,
    iframeAddressOrder: IFRAME_ADDRESS_ORDER,
    paymentAndSubmitRemainLegacy: true
  }));
}

main().catch((error) => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
