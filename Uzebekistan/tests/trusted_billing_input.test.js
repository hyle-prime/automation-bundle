'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const TRUSTED_INPUT_PATH = path.resolve(__dirname, '..', 'billing-trusted-input.js');
const TRUSTED_CLIENT_PATH = path.resolve(__dirname, '..', 'billing-trusted-client.js');

function createHarness() {
  const runtimeListeners = [];
  const forbiddenCalls = [];
  const chrome = {
    runtime: {
      id: 'test-extension',
      onMessage: { addListener(listener) { runtimeListeners.push(listener); } }
    },
    get debugger() {
      forbiddenCalls.push('debugger');
      throw new Error('production must never access chrome.debugger');
    },
    get scripting() {
      forbiddenCalls.push('scripting');
      throw new Error('fallback must not dispatch input');
    }
  };
  const context = vm.createContext({ chrome, URL, Date, Map, Set, Promise });
  vm.runInContext(fs.readFileSync(TRUSTED_INPUT_PATH, 'utf8'), context, {
    filename: TRUSTED_INPUT_PATH
  });
  return {
    api: context.StripeAutofillTrustedBillingInput,
    forbiddenCalls,
    runtimeListeners
  };
}

function sender() {
  return {
    id: 'test-extension',
    frameId: 7,
    url: 'https://js.stripe.com/v3/elements-inner-address-test.html',
    tab: { id: 11, windowId: 12 }
  };
}

function request(fieldKey, extra = {}) {
  return {
    token: '12345678-1234-4234-8234-123456789abc',
    fieldKey,
    action: 'fill',
    value: 'Bangkok',
    delays: Array.from('Bangkok', () => 0),
    ...extra
  };
}

function testProductionWhitelist() {
  const { api } = createHarness();
  assert.deepEqual(Array.from(api.allowedFields), [
    'fullName', 'country', 'state', 'city', 'address1', 'address2', 'postalCode'
  ]);
  for (const fieldKey of api.allowedFields) {
    const value = fieldKey === 'address2' ? '' : 'x';
    assert.equal(api.validateRequest(request(fieldKey, {
      value,
      delays: Array.from(value, () => 0)
    }), sender()).ok, true, fieldKey);
  }
  for (const fieldKey of ['cardNumber', 'cardExpiry', 'cardCvc', 'payment', 'submit']) {
    assert.equal(api.validateRequest(request(fieldKey), sender()).ok, false, fieldKey);
  }
}

function testClientRejectsPaymentDomTargets() {
  const context = vm.createContext({
    chrome: { runtime: { sendMessage: async () => ({ ok: true }) } },
    crypto: {
      randomUUID() { return '12345678-1234-4234-8234-123456789abc'; },
      getRandomValues(value) { return value; }
    },
    Uint8Array,
    console: { log() {}, warn() {}, error() {} },
    setTimeout(callback) { callback(); return 1; },
    clearTimeout() {}
  });
  vm.runInContext(fs.readFileSync(TRUSTED_CLIENT_PATH, 'utf8'), context, {
    filename: TRUSTED_CLIENT_PATH
  });
  const api = context.StripeAutofillTrustedBilling;
  const element = (id, name, autocomplete = '') => ({
    id,
    disabled: false,
    readOnly: false,
    tagName: 'INPUT',
    closest() { return null; },
    getAttribute(key) {
      if (key === 'name') return name;
      if (key === 'autocomplete') return autocomplete;
      if (key === 'type') return 'text';
      return null;
    }
  });
  assert.equal(api.targetAllowed(element('billingLocality', 'billingLocality'), 'city', 'fill'), true);
  assert.equal(api.targetAllowed(element('cardNumber', 'cardNumber', 'cc-number'), 'city', 'fill'), false);
  assert.equal(api.targetAllowed(element('billingLocality', 'billingLocality'), 'cardNumber', 'fill'), false);
}

function assertSafeFallback(result) {
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'debugger_unavailable');
  assert.equal(result.inputDispatched, false);
  assert.equal(result.released, true);
  assert.equal(result.fallbackAllowed, true);
  for (const timing of ['attachMs', 'commandMs', 'waitMs', 'detachMs']) {
    assert.equal(result[timing], 0, timing);
  }
  assert.ok(result.queueMs >= 0);
  assert.ok(result.elapsedMs >= result.queueMs);
  assert.equal(Object.hasOwn(result, 'value'), false);
}

async function testProductionAlwaysUsesSafeFallback() {
  const { api, forbiddenCalls } = createHarness();
  for (const fieldKey of api.allowedFields) {
    const value = fieldKey === 'address2' ? '' : 'เชียงใหม่';
    const payload = request(fieldKey, { value, delays: Array.from(value, () => 0) });
    assertSafeFallback(await api.dispatch(payload, sender()));
    assert.equal(payload.value, '', 'address data is cleared after dispatch');
  }
  for (const fieldKey of ['country', 'state']) {
    assertSafeFallback(await api.dispatch(request(fieldKey, {
      action: 'select', value: 'TH', optionRank: 0, delays: undefined
    }), sender()));
  }
  assert.deepEqual(forbiddenCalls, []);
}

async function testInvalidRequestsNeverAllowFallback() {
  const { api, forbiddenCalls } = createHarness();
  const cases = [
    [request('cardNumber'), sender(), 'invalid_trusted_billing_request'],
    [request('city', { token: 'bad-token' }), sender(), 'invalid_trusted_billing_request'],
    [request('city', { delays: [] }), sender(), 'invalid_trusted_billing_request'],
    [request('city', { delays: Array(7).fill(-1) }), sender(), 'invalid_trusted_billing_request'],
    [request('city', { action: 'submit' }), sender(), 'invalid_trusted_billing_request'],
    [request('city', { action: 'select', optionRank: 0 }), sender(), 'invalid_trusted_billing_request'],
    [request('country', { action: 'select', optionRank: -1 }), sender(), 'invalid_trusted_billing_request'],
    [request('city'), { ...sender(), id: 'another-extension' }, 'trusted_sender_rejected'],
    [request('city'), { ...sender(), url: 'chrome://settings' }, 'trusted_sender_rejected'],
    [request('city'), { ...sender(), frameId: undefined }, 'trusted_sender_rejected'],
    [request('city'), { ...sender(), tab: { id: 11 } }, 'trusted_sender_rejected']
  ];
  for (const [payload, source, reason] of cases) {
    const result = await api.dispatch(payload, source);
    assert.equal(result.ok, false);
    assert.equal(result.reason, reason);
    assert.equal(result.inputDispatched, false);
    assert.equal(result.fallbackAllowed, false);
    assert.equal(Object.hasOwn(result, 'value'), false);
  }
  assert.deepEqual(forbiddenCalls, []);
}

async function testRuntimeMessageUsesSafeFallback() {
  const { api, forbiddenCalls, runtimeListeners } = createHarness();
  assert.equal(runtimeListeners.length, 1);
  const listener = runtimeListeners[0];
  assert.equal(listener({ type: 'other-message' }, sender(), () => {
    assert.fail('unrelated messages must not receive a response');
  }), false);
  const result = await new Promise((resolve) => {
    assert.equal(listener({ type: api.MESSAGE_TYPE, payload: request('city') }, sender(), resolve), true);
  });
  assertSafeFallback(result);
  assert.deepEqual(forbiddenCalls, []);
}

async function testClientHandsOffToExistingDomFallback() {
  const backend = createHarness();
  let messages = 0;
  const context = vm.createContext({
    chrome: { runtime: { sendMessage(message) {
      messages += 1;
      return backend.api.dispatch(message.payload, sender());
    } } },
    crypto: { randomUUID() { return '12345678-1234-4234-8234-123456789abc'; } },
    Uint8Array,
    setTimeout(callback) { callback(); return 1; },
    clearTimeout() {}
  });
  vm.runInContext(fs.readFileSync(TRUSTED_CLIENT_PATH, 'utf8'), context, {
    filename: TRUSTED_CLIENT_PATH
  });
  const attributes = new Map([['type', 'text'], ['name', 'billingLocality']]);
  const element = {
    id: 'billingLocality', tagName: 'INPUT', value: 'existing address',
    isConnected: true, disabled: false, readOnly: false,
    closest() { return null; }, focus() {}, select() {}, scrollIntoView() {},
    getAttribute(key) { return attributes.get(key) ?? null; },
    setAttribute(key, value) { attributes.set(key, value); },
    removeAttribute(key) { attributes.delete(key); }
  };
  const timing = { typingMinMs: 0, typingMaxMs: 0, transitionMinMs: 0, transitionMaxMs: 0 };
  const client = context.StripeAutofillTrustedBilling;
  assert.equal(await client.fill(element, 'Bangkok', 'city', timing), null);
  assert.equal(element.value, 'existing address', 'client hands off before input');
  const option = { value: 'TH', disabled: false };
  element.tagName = 'SELECT';
  element.options = [option];
  assert.equal(await client.select(element, option, 'country', timing), null);
  assert.equal(messages, 2);
  assert.equal(attributes.has('data-saf-trusted-billing-target'), false);
  assert.equal(attributes.has('data-saf-trusted-billing-field'), false);
  assert.deepEqual(backend.forbiddenCalls, []);
}

async function main() {
  testProductionWhitelist();
  testClientRejectsPaymentDomTargets();
  await testProductionAlwaysUsesSafeFallback();
  await testInvalidRequestsNeverAllowFallback();
  await testRuntimeMessageUsesSafeFallback();
  await testClientHandsOffToExistingDomFallback();
  process.stdout.write(JSON.stringify({
    productionWhitelist: true,
    paymentDomTargetsRejected: true,
    productionDebuggerNeverAccessed: true,
    billingAddressFallback: true,
    invalidRequestsDenyFallback: true,
    runtimeMessageFallback: true,
    clientDomFallbackHandoff: true
  }));
}

main().catch((error) => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
