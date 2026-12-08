'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const IFRAME_FILLER_PATH = path.resolve(__dirname, '..', 'iframe-filler.js');
const THAILAND_GEOGRAPHY_PATH = path.resolve(__dirname, '..', 'data', 'thailand_geography.json');

class FakeEvent {
  constructor(type, options = {}) {
    this.type = type;
    Object.assign(this, options);
  }
}

class FakeInput {
  constructor({
    id = '',
    name = '',
    autocomplete = '',
    role = '',
    type = 'text',
    value = '',
    disabled = false,
    visible = true,
    required = false,
    ariaRequired = null,
    ariaLabel = null,
    placeholder = '',
    inputMode = '',
    labelText = ''
  } = {}) {
    this._value = String(value);
    this.valueWrites = 0;
    this.focusCount = 0;
    this.clickCount = 0;
    this.events = [];
    this.tagName = 'INPUT';
    this.id = id;
    this.name = name;
    this.type = type;
    this.inputMode = inputMode;
    this.placeholder = placeholder;
    this.disabled = disabled;
    this.readOnly = false;
    this.required = required;
    this.isConnected = true;
    this.visible = visible;
    this.labels = labelText ? [{ innerText: labelText, textContent: labelText }] : [];
    this.attributes = { autocomplete, role, ariaRequired, ariaLabel };
  }

  get value() { return this._value; }
  set value(value) { this.valueWrites += 1; this._value = String(value ?? ''); }
  focus() { this.focusCount += 1; }
  click() { this.clickCount += 1; }
  blur() {}
  scrollIntoView() {}
  dispatchEvent(event) { this.events.push(event.type); return true; }
  getClientRects() { return this.visible ? [{ width: 200, height: 40 }] : []; }
  getAttribute(name) {
    if (name === 'name') return this.name || null;
    if (name === 'type') return this.type || null;
    if (name === 'inputmode') return this.inputMode || null;
    if (name === 'autocomplete') return this.attributes.autocomplete || null;
    if (name === 'role') return this.attributes.role || null;
    if (name === 'aria-hidden') return null;
    if (name === 'aria-required') return this.attributes.ariaRequired;
    if (name === 'aria-label') return this.attributes.ariaLabel;
    if (name === 'placeholder') return this.placeholder || null;
    return null;
  }
}

class FakeSelect extends FakeInput {
  constructor(options = [], config = {}) {
    super(config);
    this.tagName = 'SELECT';
    this.setOptions(options);
  }

  setOptions(options) {
    this.options = options.map((option) => {
      if (typeof option === 'string') {
        return { value: option, text: option, label: option, disabled: false };
      }
      return {
        value: String(option.value ?? ''),
        text: String(option.text ?? option.label ?? option.value ?? ''),
        label: String(option.label ?? option.text ?? option.value ?? ''),
        disabled: option.disabled === true
      };
    });
  }

  get selectedOptions() {
    const selected = this.options.find((option) => option.value === this.value);
    return selected ? [selected] : [];
  }
}

class AsciiDigitInput extends FakeInput {
  get value() { return this._value; }
  set value(value) {
    this.valueWrites += 1;
    this._value = String(value ?? '').replace(/[๐-๙]/g, (digit) => (
      String(digit.charCodeAt(0) - 0x0E50)
    ));
  }
}

const PLACEHOLDER_OPTION = Object.freeze({
  value: '',
  text: 'Select',
  label: 'Select',
  disabled: true
});

// Captured from Stripe's official Address Element demo with country=TH on
// 2026-08-01. The left value is what gen_thai.py emits; the right value is
// Stripe's actual option.value. This contract catches spelling drift on either
// side while avoiding any customer/card data.
const THAILAND_PROVINCE_CONTRACT = Object.freeze([
  ['Amnat Charoen', 'Amnat Charoen'],
  ['Ang Thong', 'Ang Thong'],
  ['Bangkok', 'Bangkok'],
  ['Bueng Kan', 'Bueng Kan'],
  ['Buri Ram', 'Buri Ram'],
  ['Chachoengsao', 'Chachoengsao'],
  ['Chai Nat', 'Chai Nat'],
  ['Chaiyaphum', 'Chaiyaphum'],
  ['Chanthaburi', 'Chanthaburi'],
  ['Chiang Mai', 'Chiang Mai'],
  ['Chiang Rai', 'Chiang Rai'],
  ['Chon Buri', 'Chon Buri'],
  ['Chumphon', 'Chumpon'],
  ['Kalasin', 'Kalasin'],
  ['Kamphaeng Phet', 'Kamphaeng Phet'],
  ['Kanchanaburi', 'Kanchanaburi'],
  ['Khon Kaen', 'Khon Kaen'],
  ['Krabi', 'Krabi'],
  ['Lampang', 'Lampang'],
  ['Lamphun', 'Lamphun'],
  ['Loburi', 'Lop Buri'],
  ['Loei', 'Loei'],
  ['Mae Hong Son', 'Mae Hong Son'],
  ['Maha Sarakham', 'Maha Sarakham'],
  ['Mukdahan', 'Mukdahan'],
  ['Nakhon Nayok', 'Nakhon Nayok'],
  ['Nakhon Pathom', 'Nakhon Pathom'],
  ['Nakhon Phanom', 'Nakhon Phanom'],
  ['Nakhon Ratchasima', 'Nakhon Ratchasima'],
  ['Nakhon Sawan', 'Nakhon Sawan'],
  ['Nakhon Si Thammarat', 'Nakhon Si Thammarat'],
  ['Nan', 'Nan'],
  ['Narathiwat', 'Narathiwat'],
  ['Nong Bua Lam Phu', 'Nong Bua Lam Phu'],
  ['Nong Khai', 'Nong Khai'],
  ['Nonthaburi', 'Nonthaburi'],
  ['Pathum Thani', 'Pathum Thani'],
  ['Pattani', 'Pattani'],
  ['Phangnga', 'Phang Nga'],
  ['Phatthalung', 'Phattalung'],
  ['Phayao', 'Phayao'],
  ['Phetchabun', 'Phetchabun'],
  ['Phetchaburi', 'Phetchaburi'],
  ['Phichit', 'Phichit'],
  ['Phitsanulok', 'Phitsanulok'],
  ['Phra Nakhon Si Ayutthaya', 'Phra Nakhon Si Ayutthaya'],
  ['Phrae', 'Phrae'],
  ['Phuket', 'Phuket'],
  ['Prachin Buri', 'Prachin Buri'],
  ['Prachuap Khiri Khan', 'Prachuap Khiri Khan'],
  ['Ranong', 'Ranong'],
  ['Ratchaburi', 'Ratchaburi'],
  ['Rayong', 'Rayong'],
  ['Roi Et', 'Roi Et'],
  ['Sa Kaeo', 'Sa Kaeo'],
  ['Sakon Nakhon', 'Sakon Nakhon'],
  ['Samut Prakan', 'Samut Prakan'],
  ['Samut Sakhon', 'Samut Sakhon'],
  ['Samut Songkhram', 'Samut Songkhram'],
  ['Saraburi', 'Saraburi'],
  ['Satun', 'Satun'],
  ['Si Sa Ket', 'Si Sa Ket'],
  ['Sing Buri', 'Sing Buri'],
  ['Songkhla', 'Songkhla'],
  ['Sukhothai', 'Sukhothai'],
  ['Suphan Buri', 'Suphanburi'],
  ['Surat Thani', 'Surat Thani'],
  ['Surin', 'Surin'],
  ['Tak', 'Tak'],
  ['Trang', 'Trang'],
  ['Trat', 'Trat'],
  ['Ubon Ratchathani', 'Ubon Ratchathani'],
  ['Udon Thani', 'Udon Thani'],
  ['Uthai Thani', 'Uthai Thani'],
  ['Uttaradit', 'Uttaradit'],
  ['Yala', 'Yala'],
  ['Yasothon', 'Yasothon']
]);

function createHarness({
  stateResolver,
  initialCountry = 'US',
  countryPresent = true,
  emailControl = null,
  addressControls = [],
  extraControls = [],
  url = 'https://js.stripe.com/v3/elements-inner-accessory-target-test.html#componentName=address'
} = {}) {
  let now = 0;
  const parentMessages = [];
  const listeners = {};
  const country = new FakeSelect([
    PLACEHOLDER_OPTION,
    { value: 'US', text: 'United States', label: 'United States' },
    { value: 'PA', text: 'Panama', label: 'Panama' },
    { value: 'TH', text: 'Thailand', label: 'Thailand' },
    { value: 'PK', text: 'Pakistan', label: 'Pakistan' }
  ], {
    id: 'billingAddress-countryInput',
    name: 'country',
    autocomplete: 'billing country',
    value: initialCountry
  });

  const resolveState = () => typeof stateResolver === 'function' ? stateResolver(now) : null;
  const selectorMatchesState = (selector, state) => {
    if (!state) return false;
    if (selector === '#billingAddress-administrativeAreaInput') {
      return state.id === 'billingAddress-administrativeAreaInput';
    }
    if (selector === '#shippingAddress-administrativeAreaInput') {
      return state.id === 'shippingAddress-administrativeAreaInput';
    }
    if (selector === 'select[name="administrativeArea"]') {
      return state.tagName === 'SELECT' && state.name === 'administrativeArea';
    }
    if (selector === 'input[name="administrativeArea"]') {
      return state.tagName === 'INPUT' && state.name === 'administrativeArea';
    }
    const autocompleteMatch = selector.match(/^(input|select)\[autocomplete="([^"]+)"\]$/);
    return !!autocompleteMatch &&
      state.tagName === autocompleteMatch[1].toUpperCase() &&
      state.getAttribute('autocomplete') === autocompleteMatch[2];
  };

  const document = {
    body: {},
    documentElement: {},
    addEventListener() {},
    querySelector(selector) {
      if (selector === '#billingAddress-countryInput' || selector === 'select[name="country"]') {
        return countryPresent ? country : null;
      }
      const addressControl = addressControls.find((control) =>
        selector === `#${control.id}` || selector === `input[name="${control.name}"]`
      );
      if (addressControl) return addressControl;
      if (
        emailControl &&
        (
          selector === 'input[name="email"]' ||
          selector === 'input[type="email"]' ||
          selector === '#email'
        )
      ) return emailControl;
      const state = resolveState();
      return selectorMatchesState(selector, state) ? state : null;
    },
    querySelectorAll(selector) {
      const state = resolveState();
      if (selector === 'input, select, textarea') {
        return [countryPresent ? country : null, state, emailControl, ...addressControls, ...extraControls].filter(Boolean);
      }
      return selectorMatchesState(selector, state) ? [state] : [];
    }
  };

  class VirtualDate extends Date {
    static now() { return now; }
  }

  const window = {
    location: { href: url },
    HTMLInputElement: FakeInput,
    parent: {
      postMessage(message) { parentMessages.push(message); }
    },
    addEventListener(type, listener) { listeners[type] = listener; },
    getComputedStyle(element) {
      return {
        display: element.visible === false ? 'none' : 'block',
        visibility: element.visible === false ? 'hidden' : 'visible'
      };
    },
    StripeAutofillTimingConfig: {
      EXACT_FIELD_TIMINGS: { country: {}, state: {} }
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
    chrome: { runtime: { sendMessage: async () => ({ ok: true }) } },
    HTMLInputElement: FakeInput,
    Event: FakeEvent,
    InputEvent: FakeEvent,
    KeyboardEvent: FakeEvent,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    setTimeout(callback, delay = 0) {
      // The production one-shot diagnostic is unrelated to state readiness and
      // must not advance the virtual clock before a fill command starts.
      if (callback?.name === 'sendDiagnostic') return 1;
      now += Math.max(0, Number(delay) || 0);
      queueMicrotask(callback);
      return 1;
    },
    clearTimeout() {},
    setInterval() { return 1; },
    clearInterval() {},
    queueMicrotask,
    Date: VirtualDate,
    WeakSet,
    console: { log() {}, warn() {}, error() {} }
  });

  vm.runInContext(fs.readFileSync(IFRAME_FILLER_PATH, 'utf8'), context, {
    filename: IFRAME_FILLER_PATH
  });

  return {
    country,
    emailControl,
    parentMessages,
    get now() { return now; },
    get messageListener() { return listeners.message; },
    async fill(cycleId, billingInfo) {
      assert.equal(typeof listeners.message, 'function', 'address frame did not install its listener');
      await listeners.message({
        source: window.parent,
        origin: 'https://checkout.example.test',
        data: {
          type: 'STRIPE_AUTOFILL_DATA',
          cycleId,
          billingInfo,
          config: { deterministicTiming: true, typeDelay: 0 }
        }
      });
      return parentMessages.findLast((message) => (
        message.type === 'STRIPE_AUTOFILL_DONE' && message.cycleId === cycleId
      ));
    }
  };
}

function buildProvinceSelect(optionValues) {
  return new FakeSelect([
    PLACEHOLDER_OPTION,
    ...optionValues.map((value) => ({ value, text: value, label: value }))
  ], {
    id: 'billingAddress-administrativeAreaInput',
    name: 'administrativeArea',
    autocomplete: 'billing address-level1'
  });
}

async function testRecognizesCurrentAccessoryTargetAddressFrame() {
  const state = buildProvinceSelect(['Bangkok']);
  const harness = createHarness({ stateResolver: () => state });
  const ready = harness.parentMessages.find((message) => message.type === 'STRIPE_IFRAME_READY');

  assert.ok(ready, 'current Stripe accessory-target frame did not announce readiness');
  assert.equal(ready.frameType, 'ADDRESS');
  assert.equal(typeof harness.messageListener, 'function');
}

async function testIframeRejectsMessagesFromNonParentSource() {
  const state = buildProvinceSelect(['Bangkok']);
  const harness = createHarness({ stateResolver: () => state });
  await harness.messageListener({
    source: {},
    origin: 'https://checkout.example.test',
    data: {
      type: 'STRIPE_AUTOFILL_DATA',
      cycleId: 999,
      billingInfo: { doSi: 'Bangkok' }
    }
  });
  assert.equal(harness.parentMessages.some((message) => message.cycleId === 999), false);
  assert.equal(state.value, '');
}

async function testAllGeneratedThailandProvincesMatchLiveStripeContract() {
  assert.equal(THAILAND_PROVINCE_CONTRACT.length, 77);
  const geographyRows = JSON.parse(fs.readFileSync(THAILAND_GEOGRAPHY_PATH, 'utf8'));
  const datasetProvinces = Array.from(new Set(
    geographyRows.map((row) => String(row?.provinceNameEn || '').trim()).filter(Boolean)
  )).sort();
  const contractProvinces = THAILAND_PROVINCE_CONTRACT.map(([generated]) => generated).sort();
  assert.deepEqual(datasetProvinces, contractProvinces, 'Thailand dataset province names drifted from the Stripe contract fixture');

  const state = buildProvinceSelect(THAILAND_PROVINCE_CONTRACT.map(([, stripe]) => stripe));
  const harness = createHarness({ stateResolver: () => state });

  for (let index = 0; index < THAILAND_PROVINCE_CONTRACT.length; index += 1) {
    const [generated, stripe] = THAILAND_PROVINCE_CONTRACT[index];
    state.value = '';
    const done = await harness.fill(index + 1, { doSi: generated });
    assert.ok(done, `no completion response for ${generated}`);
    assert.equal(done.results.doSi, true, `state fill failed for ${generated}`);
    assert.equal(done.results.completion.complete, true, `completion failed for ${generated}`);
    assert.equal(state.value, stripe, `${generated} selected the wrong Stripe option`);
  }
}

async function testWaitsThroughAbsentAndPlaceholderStateWithDefaultCountry() {
  const placeholder = buildProvinceSelect([]);
  const readyState = buildProvinceSelect(['Lop Buri']);
  const harness = createHarness({
    initialCountry: 'TH',
    stateResolver(now) {
      if (now < 300) return null;
      if (now < 700) return placeholder;
      return readyState;
    }
  });

  const done = await harness.fill(100, { country: 'Thailand', doSi: 'Loburi' });
  assert.ok(done);
  assert.equal(harness.country.value, 'TH');
  assert.equal(harness.country.valueWrites, 0);
  assert.equal(harness.country.focusCount, 0);
  assert.equal(harness.country.clickCount, 0);
  assert.deepEqual(harness.country.events, []);
  assert.equal(readyState.value, 'Lop Buri');
  assert.equal(done.results.doSi, true);
  assert.equal(done.results.completion.complete, true);
  assert.equal(done.results.stateDiagnostic.outcome, 'stable');
  assert.ok(done.results.stateDiagnostic.elapsedMs >= 700);
}

async function testWaitsForOptionsAddedToSameStateControl() {
  const state = buildProvinceSelect([]);
  let populated = false;
  const harness = createHarness({
    stateResolver(now) {
      if (now >= 500 && !populated) {
        populated = true;
        state.setOptions([
          PLACEHOLDER_OPTION,
          { value: 'Phattalung', text: 'Phattalung', label: 'Phattalung' }
        ]);
      }
      return state;
    }
  });

  const done = await harness.fill(101, { doSi: 'Phatthalung' });
  assert.ok(done);
  assert.equal(state.value, 'Phattalung');
  assert.equal(done.results.doSi, true);
  assert.equal(done.results.completion.complete, true);
}

async function testWaitsForDisabledStateControlToBecomeAvailable() {
  const state = buildProvinceSelect(['Bangkok']);
  state.disabled = true;
  const harness = createHarness({
    stateResolver(now) {
      if (now >= 400) state.disabled = false;
      return state;
    }
  });

  const done = await harness.fill(104, { doSi: 'Bangkok' });
  assert.ok(done);
  assert.equal(state.value, 'Bangkok');
  assert.equal(done.results.doSi, true);
  assert.equal(done.results.completion.complete, true);
}

async function testAbsentEmailControlNeverBlocksAddressCompletion() {
  const state = buildProvinceSelect(['Bangkok']);
  const harness = createHarness({ stateResolver: () => state });
  const done = await harness.fill(105, {
    doSi: 'Bangkok',
    email: 'ignored@example.test'
  });

  assert.ok(done);
  assert.equal(done.results.completion.complete, true);
  assert.deepEqual(Array.from(done.results.completion.missingFields), []);
  assert.equal(Object.prototype.hasOwnProperty.call(done.results, 'email'), false);
}

async function testRequiredEmailControlIsNeitherFilledNorValidated() {
  const cases = [
    ['type', { type: 'email' }],
    ['inputmode', { inputMode: 'email' }],
    ['autocomplete', { autocomplete: 'billing email' }],
    ['name', { name: 'billingEmail' }],
    ['id', { id: 'billingAddress-emailInput' }],
    ['aria-label', { ariaLabel: 'E-mail address' }],
    ['placeholder', { placeholder: 'Email address' }],
    ['associated-label', { labelText: 'Email address' }]
  ];

  for (const [label, identity] of cases) {
    const state = buildProvinceSelect(['Bangkok']);
    const requiredEmail = new FakeInput({
      ...identity,
      type: identity.type || 'text',
      required: true,
      ariaRequired: 'true'
    });
    const harness = createHarness({
      stateResolver: () => state,
      emailControl: requiredEmail
    });
    const done = await harness.fill(106, {
      doSi: 'Bangkok',
      email: 'must-not-be-filled@example.test'
    });

    assert.ok(done, label);
    assert.equal(requiredEmail.value, '', label);
    assert.equal(done.results.completion.complete, true, label);
    assert.deepEqual(Array.from(done.results.completion.missingFields), [], label);
    assert.equal(Object.prototype.hasOwnProperty.call(done.results, 'email'), false, label);
  }
}

async function testRequiredNonEmailControlStillBlocksCompletion() {
  const state = buildProvinceSelect(['Bangkok']);
  const requiredTaxId = new FakeInput({
    id: 'billingAddress-taxIdInput',
    name: 'taxId',
    required: true,
    ariaRequired: 'true'
  });
  const harness = createHarness({
    stateResolver: () => state,
    extraControls: [requiredTaxId]
  });
  const done = await harness.fill(107, { doSi: 'Bangkok' });

  assert.ok(done);
  assert.equal(done.results.completion.complete, false);
  assert.deepEqual(Array.from(done.results.completion.missingFields), ['taxid']);
}

async function testStableMissingOptionFailsFastWithActionableDiagnostic() {
  const liveOptions = THAILAND_PROVINCE_CONTRACT.map(([, stripe]) => stripe);
  const state = buildProvinceSelect(liveOptions);
  const harness = createHarness({ stateResolver: () => state });
  const done = await harness.fill(102, { doSi: 'Definitely Missing Province' });

  assert.ok(done);
  assert.equal(done.results.doSi, false);
  assert.equal(done.results.completion.complete, false);
  assert.deepEqual(Array.from(done.results.completion.missingFields), ['state']);
  assert.equal(done.results.stateDiagnostic.outcome, 'no-option-match');
  assert.equal(done.results.stateDiagnostic.controls[0].optionCount, 78);
  assert.ok(harness.now < 2500, `no-option-match used ${harness.now}ms instead of failing fast`);
}

async function testMissingControlUsesOneBoundedTimeout() {
  const harness = createHarness({ initialCountry: 'TH', stateResolver: () => null });
  const done = await harness.fill(103, { country: 'Thailand', doSi: 'Bangkok' });

  assert.ok(done);
  assert.equal(done.results.doSi, false);
  assert.equal(done.results.stateDiagnostic.outcome, 'control-not-found');
  assert.equal(done.results.stateDiagnostic.controlCount, 0);
  assert.ok(harness.now >= 10000);
  assert.ok(harness.now < 11000, `missing control stacked timeouts to ${harness.now}ms`);
}

async function testPakistanWithoutStateControlCanComplete() {
  const harness = createHarness({ initialCountry: 'PK', stateResolver: () => null });
  const done = await harness.fill(108, { country: 'Pakistan', doSi: 'پنجاب' });

  assert.ok(done);
  assert.equal(harness.country.value, 'PK');
  assert.equal(harness.country.valueWrites, 0);
  assert.equal(harness.country.focusCount, 0);
  assert.equal(harness.country.clickCount, 0);
  assert.deepEqual(harness.country.events, []);
  assert.equal(done.results.stateNotApplicable, true);
  assert.equal(done.results.stateDiagnostic.outcome, 'not-present-for-pakistan');
  assert.equal(done.results.completion.complete, true);
  assert.deepEqual(Array.from(done.results.completion.missingFields), []);
}

async function testPakistanWithUnselectedStateStillBlocks() {
  const state = buildProvinceSelect(['سندھ']);
  const harness = createHarness({ initialCountry: 'PK', stateResolver: () => state });
  const done = await harness.fill(109, { country: 'Pakistan', doSi: 'پنجاب' });

  assert.ok(done);
  assert.equal(done.results.stateNotApplicable, false);
  assert.equal(done.results.completion.complete, false);
  assert.deepEqual(Array.from(done.results.completion.missingFields), ['state']);
}

async function testPakistanWithHiddenUnusableStateBlocks() {
  const state = buildProvinceSelect(['پنجاب']);
  state.visible = false;
  const harness = createHarness({ initialCountry: 'PK', stateResolver: () => state });
  const done = await harness.fill(111, { country: 'Pakistan', doSi: 'پنجاب' });

  assert.ok(done);
  assert.equal(done.results.stateNotApplicable, false);
  assert.equal(done.results.stateDiagnostic.outcome, 'control-unavailable');
  assert.equal(done.results.completion.complete, false);
  assert.deepEqual(Array.from(done.results.completion.missingFields), ['state']);
}

async function testPakistanUrduStateMatchesEnglishStripeOption() {
  const statePairs = [
    ['پنجاب', 'Punjab'],
    ['سندھ', 'Sindh'],
    ['خیبر پختونخوا', 'Khyber Pakhtunkhwa'],
    ['بلوچستان', 'Balochistan'],
    ['وفاقی دارالحکومت', 'Islamabad Capital Territory'],
    ['آزاد کشمیر', 'Azad Kashmir'],
    ['گلگت بلتستان', 'Gilgit Baltistan']
  ];
  const state = buildProvinceSelect(statePairs.map(([, english]) => english));
  const harness = createHarness({ initialCountry: 'PK', stateResolver: () => state });
  for (let index = 0; index < statePairs.length; index += 1) {
    const [urdu, english] = statePairs[index];
    state.value = '';
    const done = await harness.fill(114 + index, { country: 'Pakistan', doSi: urdu });
    assert.ok(done);
    assert.equal(state.value, english);
    assert.equal(done.results.doSi, true);
    assert.equal(done.results.completion.complete, true);
  }
}

async function testPakistanTruncatedStateNeverMatches() {
  const state = buildProvinceSelect(['پنج']);
  const harness = createHarness({ initialCountry: 'PK', stateResolver: () => state });
  const done = await harness.fill(115, { country: 'Pakistan', doSi: 'پنجاب' });

  assert.ok(done);
  assert.equal(done.results.doSi, false);
  assert.equal(done.results.completion.complete, false);
  assert.deepEqual(Array.from(done.results.completion.missingFields), ['state']);
}

async function testPanamaCountryCodeNeverMatchesPakistan() {
  const harness = createHarness({ initialCountry: 'PA', stateResolver: () => null });
  const done = await harness.fill(116, { country: 'Pakistan' });

  assert.ok(done);
  assert.equal(done.results.country, false);
  assert.equal(done.results.completion.complete, false);
  assert.deepEqual(Array.from(done.results.completion.missingFields), ['country']);
}

async function testCheckoutWithoutCountryControlTreatsCountryAsFixed() {
  const state = buildProvinceSelect(['Tak']);
  const harness = createHarness({
    countryPresent: false,
    initialCountry: 'US',
    stateResolver: () => state
  });
  const done = await harness.fill(119, { country: 'Thailand', doSi: 'Tak' });

  assert.ok(done);
  assert.equal(done.results.countryNotApplicable, true);
  assert.equal(done.results.doSi, true);
  assert.equal(done.results.completion.complete, true);
  assert.deepEqual(Array.from(done.results.completion.missingFields), []);
  assert.equal(harness.country.valueWrites, 0);
  assert.equal(harness.country.focusCount, 0);
  assert.equal(harness.country.clickCount, 0);
  assert.deepEqual(harness.country.events, []);
}

async function testPakistanDoesNotHideAnotherRequiredField() {
  const requiredTaxId = new FakeInput({ id: 'tax-id', name: 'taxId', required: true });
  const harness = createHarness({ initialCountry: 'PK', stateResolver: () => null, extraControls: [requiredTaxId] });
  const done = await harness.fill(110, { country: 'Pakistan', doSi: 'پنجاب' });

  assert.ok(done);
  assert.equal(done.results.stateNotApplicable, true);
  assert.equal(done.results.completion.complete, false);
  assert.deepEqual(Array.from(done.results.completion.missingFields), ['taxid']);
}

async function testDefaultCountryDoesNotDisturbOtherAddressFields() {
  const state = buildProvinceSelect(['Bangkok']);
  const addressControls = [
    new FakeInput({ id: 'billingAddress-nameInput', name: 'name' }),
    new FakeInput({ id: 'billingAddress-localityInput', name: 'locality' }),
    new FakeInput({ id: 'billingAddress-addressLine1Input', name: 'addressLine1' }),
    new FakeInput({ id: 'billingAddress-addressLine2Input', name: 'addressLine2' }),
    new FakeInput({ id: 'billingAddress-postalCodeInput', name: 'postalCode' })
  ];
  const harness = createHarness({ initialCountry: 'TH', stateResolver: () => state, addressControls });
  const billing = {
    fullName: 'Test User', country: 'Thailand', doSi: 'Bangkok',
    city: 'Bangkok', address1: '1 Test Road', address2: 'Floor 2', postalCode: '10100'
  };
  const done = await harness.fill(112, billing);

  assert.ok(done);
  assert.equal(done.results.completion.complete, true);
  assert.equal(done.results.country, true);
  assert.equal(state.value, 'Bangkok');
  assert.deepEqual(addressControls.map((field) => field.value), [
    billing.fullName, billing.city, billing.address1, billing.address2, billing.postalCode
  ]);
  assert.equal(harness.country.valueWrites, 0);
  assert.equal(harness.country.focusCount, 0);
  assert.equal(harness.country.clickCount, 0);
  assert.deepEqual(harness.country.events, []);
}

async function testProvinceRerenderRepairsAddressLineOne() {
  const state = buildProvinceSelect(['Sukhothai']);
  const addressControls = [
    new FakeInput({ id: 'billingAddress-nameInput', name: 'name' }),
    new FakeInput({ id: 'billingAddress-localityInput', name: 'locality' }),
    new FakeInput({ id: 'billingAddress-addressLine1Input', name: 'addressLine1' }),
    new FakeInput({ id: 'billingAddress-addressLine2Input', name: 'addressLine2' }),
    new FakeInput({ id: 'billingAddress-postalCodeInput', name: 'postalCode' })
  ];
  const address1 = addressControls[2];
  const originalDispatch = state.dispatchEvent.bind(state);
  let clearedAfterProvince = false;
  state.dispatchEvent = (event) => {
    const dispatched = originalDispatch(event);
    if (event.type === 'change' && !clearedAfterProvince) {
      clearedAfterProvince = true;
      address1._value = '';
    }
    return dispatched;
  };

  const harness = createHarness({ initialCountry: 'TH', stateResolver: () => state, addressControls });
  const billing = {
    fullName: 'นิทัศน์ ธนาเสฐียร นิลสุพรรณ',
    country: 'Thailand',
    doSi: 'Sukhothai',
    city: 'เมืองสุโขทัย',
    address1: 'บ้านเลขที่ ๕๒๐๕, หมู่ ๑, บ้านตาลเดี่ยว',
    address2: 'ตำบล ตาลเดี่ยว',
    postalCode: '64220'
  };
  const done = await harness.fill(117, billing);

  assert.equal(clearedAfterProvince, true);
  assert.equal(state.value, 'Sukhothai');
  assert.equal(address1.value, billing.address1);
  assert.ok(address1.valueWrites >= 2, 'address line 1 should be typed again after province rerender');
  assert.equal(done.results.completion.complete, true);
  assert.deepEqual(Array.from(done.results.completion.missingFields), []);
}

async function testThaiAddressDigitsVerifyAcrossEquivalentScripts() {
  const state = buildProvinceSelect(['Sukhothai']);
  const addressControls = [
    new FakeInput({ id: 'billingAddress-nameInput', name: 'name' }),
    new FakeInput({ id: 'billingAddress-localityInput', name: 'locality' }),
    new AsciiDigitInput({ id: 'billingAddress-addressLine1Input', name: 'addressLine1' }),
    new FakeInput({ id: 'billingAddress-addressLine2Input', name: 'addressLine2' }),
    new FakeInput({ id: 'billingAddress-postalCodeInput', name: 'postalCode' })
  ];
  const harness = createHarness({ initialCountry: 'TH', stateResolver: () => state, addressControls });
  const billing = {
    fullName: 'นิทัศน์ ธนาเสฐียร นิลสุพรรณ',
    country: 'Thailand',
    doSi: 'Sukhothai',
    city: 'เมืองสุโขทัย',
    address1: 'บ้านเลขที่ ๕๒๐๕, หมู่ ๑, บ้านตาลเดี่ยว',
    address2: 'ตำบล ตาลเดี่ยว',
    postalCode: '64220'
  };
  const done = await harness.fill(118, billing);

  assert.match(addressControls[2].value, /5205/);
  assert.equal(done.results.completion.complete, true);
  assert.deepEqual(Array.from(done.results.completion.missingFields), []);
}

async function testWrongDefaultCountryBlocksWithoutChangingIt() {
  const harness = createHarness({ initialCountry: 'US', stateResolver: () => null });
  const done = await harness.fill(113, { country: 'Pakistan', doSi: 'پنجاب' });

  assert.ok(done);
  assert.equal(done.results.country, false);
  assert.equal(done.results.completion.complete, false);
  assert.deepEqual(Array.from(done.results.completion.missingFields), ['country']);
  assert.equal(harness.country.value, 'US');
  assert.equal(harness.country.valueWrites, 0);
  assert.equal(harness.country.focusCount, 0);
  assert.equal(harness.country.clickCount, 0);
  assert.deepEqual(harness.country.events, []);
}

async function main() {
  await testRecognizesCurrentAccessoryTargetAddressFrame();
  await testIframeRejectsMessagesFromNonParentSource();
  await testAllGeneratedThailandProvincesMatchLiveStripeContract();
  await testWaitsThroughAbsentAndPlaceholderStateWithDefaultCountry();
  await testWaitsForOptionsAddedToSameStateControl();
  await testWaitsForDisabledStateControlToBecomeAvailable();
  await testAbsentEmailControlNeverBlocksAddressCompletion();
  await testRequiredEmailControlIsNeitherFilledNorValidated();
  await testRequiredNonEmailControlStillBlocksCompletion();
  await testStableMissingOptionFailsFastWithActionableDiagnostic();
  await testMissingControlUsesOneBoundedTimeout();
  await testPakistanWithoutStateControlCanComplete();
  await testPakistanWithUnselectedStateStillBlocks();
  await testPakistanWithHiddenUnusableStateBlocks();
  await testPakistanUrduStateMatchesEnglishStripeOption();
  await testPakistanTruncatedStateNeverMatches();
  await testPanamaCountryCodeNeverMatchesPakistan();
  await testCheckoutWithoutCountryControlTreatsCountryAsFixed();
  await testPakistanDoesNotHideAnotherRequiredField();
  await testDefaultCountryDoesNotDisturbOtherAddressFields();
  await testProvinceRerenderRepairsAddressLineOne();
  await testThaiAddressDigitsVerifyAcrossEquivalentScripts();
  await testWrongDefaultCountryBlocksWithoutChangingIt();

  process.stdout.write(JSON.stringify({
    accessoryTargetRecognized: true,
    thailandProvinceContract: THAILAND_PROVINCE_CONTRACT.length,
    delayedControlHandled: true,
    sameControlOptionRefreshHandled: true,
    disabledControlHandled: true,
    emailExcludedFromAddressContract: true,
    nonEmailRequiredStillEnforced: true,
    unmatchedOptionFailsFast: true,
    missingControlHasSingleTimeout: true
  }));
}

main().catch((error) => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
