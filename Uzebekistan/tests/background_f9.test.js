'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const BACKGROUND_PATH = path.resolve(__dirname, '..', 'background.js');
const THAILAND_GEOGRAPHY_PATH = path.resolve(
  __dirname,
  '..',
  'data',
  'thailand_geography.json'
);
const VALID_PROGRESS = {
  cardNumber: '4242 4242 4242 4242',
  expiry: '04/30',
  routeLength: 8,
  routePrefix: '42424242'
};

function createEvent() {
  const listeners = new Set();
  return {
    addListener(listener) { listeners.add(listener); },
    removeListener(listener) { listeners.delete(listener); },
    emit(...args) { listeners.forEach((listener) => listener(...args)); }
  };
}

function createStorageArea(initialData, setLog) {
  const data = { ...(initialData || {}) };
  return {
    data,
    async get(keys) {
      if (keys === null || keys === undefined) return { ...data };
      const result = {};
      const requested = Array.isArray(keys) ? keys : [keys];
      requested.forEach((key) => {
        if (Object.prototype.hasOwnProperty.call(data, key)) result[key] = data[key];
      });
      return result;
    },
    async set(values) {
      Object.assign(data, values);
      setLog.push(JSON.parse(JSON.stringify(values)));
    },
    async remove(keys) {
      (Array.isArray(keys) ? keys : [keys]).forEach((key) => delete data[key]);
    }
  };
}

function createHarness(options = {}) {
  const calls = {
    native: [],
    runtimeMessages: [],
    storageLocalSets: [],
    storageSessionSets: [],
    tabQueries: [],
    tabUpdates: [],
    tabMessages: [],
    scriptExecutions: [],
    frameQueries: [],
    privacyGets: [],
    privacySets: [],
    windowsRemoved: [],
    events: []
  };
  const state = {
    activeTabId: options.activeTabId || 11
  };
  const onUpdated = createEvent();
  const onMessage = createEvent();
  const onCommand = createEvent();
  const onInstalled = createEvent();
  const onStartup = createEvent();
  const local = createStorageArea(options.localData, calls.storageLocalSets);
  const session = createStorageArea(options.sessionData, calls.storageSessionSets);

  const chrome = {
    storage: {
      local,
      session
    },
    runtime: {
      lastError: null,
      onInstalled,
      onStartup,
      onMessage,
      async sendMessage(message) {
        calls.runtimeMessages.push(message);
        return { ok: true };
      },
      sendNativeMessage(host, message, callback) {
        calls.native.push({ host, message });
        calls.events.push(`native:${message.action}`);
        Promise.resolve()
          .then(() => options.nativeHandler(message, state, calls))
          .then((response) => callback(response));
      }
    },
    privacy: {
      services: {
        autofillCreditCardEnabled: {
          get(details, callback) {
            calls.privacyGets.push({ setting: 'autofillCreditCardEnabled', details });
            callback({
              value: options.creditCardAutofillValue ?? true,
              levelOfControl: options.creditCardAutofillControl || 'controllable_by_this_extension'
            });
          },
          set(details, callback) {
            calls.privacySets.push({ setting: 'autofillCreditCardEnabled', details: JSON.parse(JSON.stringify(details)) });
            callback();
          }
        },
        autofillAddressEnabled: {
          get(details, callback) {
            calls.privacyGets.push({ setting: 'autofillAddressEnabled', details });
            callback({
              value: options.addressAutofillValue ?? true,
              levelOfControl: options.addressAutofillControl || 'controllable_by_this_extension'
            });
          },
          set(details, callback) {
            calls.privacySets.push({ setting: 'autofillAddressEnabled', details: JSON.parse(JSON.stringify(details)) });
            callback();
          }
        }
      }
    },
    tabs: {
      onUpdated,
      async query(queryInfo) {
        calls.tabQueries.push(queryInfo);
        return [{
          id: state.activeTabId,
          status: 'complete',
          url: 'https://checkout.example.test/'
        }];
      },
      async update(tabId, updateInfo) {
        calls.tabUpdates.push({ tabId, updateInfo });
        calls.events.push('tab:update');
        if (options.tabUpdateHandler) {
          return options.tabUpdateHandler(tabId, updateInfo, state, calls);
        }
        return { id: tabId, status: 'complete', url: updateInfo.url };
      },
      async get(tabId) {
        return {
          id: tabId,
          status: 'complete',
          url: 'https://chatgpt.com/settings/account'
        };
      },
      async sendMessage(tabId, message) {
        calls.tabMessages.push({ tabId, message: JSON.parse(JSON.stringify(message)) });
        return { ok: true };
      }
    },
    scripting: {
      async executeScript(details) {
        calls.scriptExecutions.push(details);
        if (details.func?.name === 'readChatgptRegionFromDocument') {
          assert.equal(details.world, 'MAIN');
          calls.events.push('geo');
          return [{ frameId: 0, result: { state: 'ready', country: 'TH', region: 'Bangkok', region_code: '10' } }];
        }
        if (details.func && details.func.name === 'readChatGptAccountEmailFromDocument') {
          return options.scriptHandler
            ? options.scriptHandler(details, state, calls)
            : [{
              result: {
                ok: true,
                code: 'email_found',
                requestId: details.args[3],
                email: 'User@Test.com'
              }
            }];
        }
        return [{ result: 'started' }];
      }
    },
    webNavigation: {
      async getAllFrames(details) {
        calls.frameQueries.push(details);
        return options.frames || [];
      }
    },
    action: {
      async setBadgeText() {},
      async setBadgeBackgroundColor() {}
    },
    windows: {
      async remove(windowId) {
        calls.windowsRemoved.push(windowId);
        calls.events.push(`window:remove:${windowId}`);
      }
    },
    commands: {
      onCommand
    }
  };

  const context = vm.createContext({
    chrome,
    console,
    URL,
    crypto: require('node:crypto').webcrypto,
    AbortController,
    async fetch() { throw new Error('External geolocation must not be called'); },
    __SAF_ENABLE_TEST_HOOKS__: true,
    setTimeout(callback, delay, ...args) {
      const timer = setTimeout(callback, delay, ...args);
      timer.unref?.();
      return timer;
    },
    clearTimeout
  });
  if (options.withThaiClient) {
    vm.runInContext(fs.readFileSync(path.resolve(__dirname, '..', 'thai-address-client.js'), 'utf8'), context);
  }
  vm.runInContext(fs.readFileSync(BACKGROUND_PATH, 'utf8'), context, {
    filename: BACKGROUND_PATH
  });
  return {
    api: context.__SAF_TEST_HOOKS__,
    calls,
    chrome,
    state
  };
}

function workflowMessage(trigger = 'keyboard') {
  return {
    type: 'SAF_RUN_F9_WORKFLOW',
    trigger,
    triggeredAt: Date.now(),
    progress: VALID_PROGRESS
  };
}

function wait(ms = 0) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getStatusTexts(calls, type) {
  return calls.runtimeMessages
    .filter((message) => (
      message.action === 'STATUS_UPDATE'
      && (!type || message.type === type)
    ))
    .map((message) => message.text);
}

function successfulNativeResponse(message) {
  if (message.action === 'consumeThaiAddress') {
    return {
      ok: true, requestId: message.requestId, profileKey: message.profileKey,
      requestedCountry: message.country, requestedCountryCode: message.countryCode,
      requestedRegion: message.region, selectionMode: message.selectionMode,
      country: 'Thailand', countryCode: 'TH', region: 'Bangkok',
      provinceCode: '10', provinceTh: 'กรุงเทพมหานคร', recordId: 'fixture-' + message.requestId,
      billingText: 'Test User\nกรุงเทพมหานคร\nDistrict\nRoad\nUnit\n10100',
      resolvedMode: 'matched', remainingEntries: 1
    };
  }
  if (message.action === 'appendSuccessfulPaymentCard') {
    return {
      schemaVersion: 1,
      ok: true,
      code: 'successful_card_saved',
      requestId: message.requestId,
      attempts: 1
    };
  }
  if (message.action === 'appendSuccessCard') {
    return {
      schemaVersion: 1,
      ok: true,
      code: 'card_and_attempt_saved',
      requestId: message.requestId,
      attempts: 1
    };
  }
  return {
    schemaVersion: 1,
    ok: true,
    code: 'updated',
    requestId: message.requestId,
    row: 128,
    previousStatus: 'Đang xử lý',
    currentStatus: 'Sẵn sàng',
    attempts: 1
  };
}

async function testEmailNormalization() {
  const harness = createHarness({ nativeHandler: successfulNativeResponse });
  const normalize = harness.api.normalizeChatGptAccountEmail;
  const cases = [
    ['Emailabc@gmail.com', 'abc@gmail.com'],
    ['Email abc@gmail.com', 'abc@gmail.com'],
    [' ABC@GMAIL.COM ', 'abc@gmail.com'],
    ['abc+tag@gmail.com', 'abc+tag@gmail.com'],
    ['abc@gmail.com extra text', 'abc@gmail.com']
  ];
  cases.forEach(([input, expected]) => assert.equal(normalize(input), expected));
  assert.throws(() => normalize('abc@'), /valid email/i);
}

async function testCheckoutBillingModelExcludesLegacyEmail() {
  const harness = createHarness({ nativeHandler: successfulNativeResponse });
  const billingInfo = harness.api.buildBillingInfoFromData({
    email: 'legacy-checkout-email@example.test',
    country: 'Thailand',
    billingText: 'Test User\nBangkok\nBangkok\n1 Test Road\nUnit 2\n10100'
  });

  assert.equal(Object.prototype.hasOwnProperty.call(billingInfo, 'email'), false);
  assert.equal(billingInfo.country, 'Thailand');
  assert.equal(billingInfo.postalCode, '10100');
}

async function testThaiAddressFieldsNormalizeOnlyAtCheckoutBoundary() {
  const harness = createHarness({ nativeHandler: successfulNativeResponse });
  const billingInfo = harness.api.buildBillingInfoFromData({
    country: 'Thailand',
    billingText: [
      'กิตติ ปาลกะวงศ์ ณ อยุธยา',
      'เชียงใหม่',
      'เมืองเชียงใหม่',
      'บ้านเลขที่ ๙๙, ถนน ราชดำเนิน',
      'ตำบล ศรีภูมิ',
      '50200'
    ].join('\n')
  });

  assert.equal(billingInfo.country, 'Thailand');
  assert.equal(billingInfo.doSi, 'Chiang Mai');
  assert.equal(billingInfo.fullName, 'กิตติ ปาลกะวงศ์ ณ อยุธยา');
  assert.equal(billingInfo.city, 'เมืองเชียงใหม่');
  assert.equal(billingInfo.address1, 'บ้านเลขที่ ๙๙, ถนน ราชดำเนิน');
  assert.equal(billingInfo.address2, 'ตำบล ศรีภูมิ');

  const mapping = JSON.parse(JSON.stringify(
    harness.api.THAILAND_PROVINCE_EN_BY_TH
  ));
  const rows = JSON.parse(fs.readFileSync(THAILAND_GEOGRAPHY_PATH, 'utf8'));
  const expected = new Map();
  rows.forEach((row) => {
    const code = String(row.provinceCode).padStart(2, '0');
    let english = String(row.provinceNameEn).trim();
    if (code === '16') english = 'Lop Buri';
    if (code === '82') english = 'Phang Nga';
    expected.set(String(row.provinceNameTh).trim(), english);
  });

  assert.equal(expected.size, 77);
  assert.equal(Object.keys(mapping).length, 77);
  expected.forEach((english, thai) => assert.equal(mapping[thai], english));
}

async function testLegacyCheckoutEmailMigrationPreservesF9Email() {
  const harness = createHarness({
    nativeHandler: successfulNativeResponse,
    localData: {
      email: 'obsolete-checkout-email@example.test',
      _chatGptAccountEmail: 'f9-account@example.test'
    }
  });

  assert.equal(harness.chrome.storage.local.data.email, undefined);
  assert.equal(harness.chrome.storage.local.data._chatGptAccountEmail, 'f9-account@example.test');
}

async function testCheckoutResultFileBridgeIsRemoved() {
  const harness = createHarness({ nativeHandler: successfulNativeResponse });
  let responseCalled = false;
  harness.chrome.runtime.onMessage.emit({
    action: 'SAF_APPEND_CARD_RESULT'
  }, {}, () => { responseCalled = true; });
  await Promise.resolve();

  assert.equal(responseCalled, false);
  assert.equal(harness.calls.native.length, 0);
  const source = fs.readFileSync(BACKGROUND_PATH, 'utf8');
  assert.equal(source.includes('appendCardResult'), false);
  assert.equal(source.includes('SAF_APPEND_CARD_RESULT'), false);
  assert.equal(source.includes('logs.txt'), false);
}

async function testBrowserAutofillPromptsAreDisabledOnStartup() {
  const harness = createHarness({ nativeHandler: successfulNativeResponse });
  await wait(0);

  assert.deepEqual(
    harness.calls.privacyGets.map((entry) => entry.setting).sort(),
    ['autofillAddressEnabled', 'autofillCreditCardEnabled']
  );
  assert.equal(harness.calls.privacySets.length, 2);
  assert.deepEqual(
    harness.calls.privacySets
      .map((entry) => [entry.setting, entry.details.value])
      .sort((a, b) => a[0].localeCompare(b[0])),
    [
      ['autofillAddressEnabled', false],
      ['autofillCreditCardEnabled', false]
    ]
  );
  assert.ok(
    harness.calls.runtimeMessages.some((message) => (
      message.action === 'LOG'
      && /Credit card autofill disabled/.test(message.text)
    ))
  );
  assert.ok(
    harness.calls.runtimeMessages.some((message) => (
      message.action === 'LOG'
      && /Address autofill disabled/.test(message.text)
    ))
  );
}

async function testLegacyF8BrowserCommandStartsAutofillWithPlusAllowance() {
  const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'manifest.json'), 'utf8'));
  assert.equal(manifest.commands?.['saf-legacy-start']?.suggested_key?.default, 'Ctrl+Shift+F8');

  const harness = createHarness({
    nativeHandler(message) {
      if (message.action === 'consumeUzbekistan') {
        return {
          ok: true,
          country: 'Thailand',
          countryValue: 'Thailand',
          billingText: 'Test User\nBangkok\nBangkok\n1 Test Road\nUnit 2\n10100',
          remainingLines: 10,
          remainingEntries: 1
        };
      }
      return successfulNativeResponse(message);
    }
  });

  harness.chrome.commands.onCommand.emit('saf-legacy-start', {
    id: 11,
    url: 'https://chatgpt.com/checkout/openai_llc/cs_live_fixture'
  });

  const deadline = Date.now() + 1000;
  while (!harness.chrome.storage.local.data._pendingCommand && Date.now() < deadline) {
    await wait(10);
  }

  const pending = harness.chrome.storage.local.data._pendingCommand;
  assert.equal(pending?.action, 'START_AUTOFILL');
  assert.equal(pending.allowPlusCheckout, true);
  assert.equal(pending.billingWholeField, true);
  assert.equal(pending.lazyCards, true);
  assert.equal(pending.cardLimit, 10);
  assert.equal(pending.billingInfo.country, 'Thailand');
  assert.ok(harness.calls.scriptExecutions.some((details) => (
    Array.isArray(details.files) && details.files.includes('content.js')
  )));
  assert.ok(harness.calls.runtimeMessages.some((message) => (
    message.action === 'STATUS_UPDATE'
    && /Run queued/.test(message.text)
  )));
}

async function testLegacyF8RuntimeMessageStartsAutofillWithPlusAllowance() {
  const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'manifest.json'), 'utf8'));
  assert.equal(manifest.commands?.['saf-legacy-start'], undefined);
  assert.ok(
    !Object.values(manifest.commands || {}).some((command) => (
      command?.suggested_key?.default === 'Ctrl+Shift+F8'
    )),
    'Ctrl+Shift+F8 is handled by content/popup listeners, not by manifest.commands'
  );

  const harness = createHarness({
    withThaiClient: true,
    nativeHandler: successfulNativeResponse
  });

  const response = await new Promise((resolve) => {
    harness.chrome.runtime.onMessage.emit({
      action: 'SAF_START_FROM_SHORTCUT',
      source: 'content-hotkey',
      hotkey: 'Ctrl+Shift+F8',
      allowPlusCheckout: true
    }, {
      tab: {
        id: 11,
        url: 'https://chatgpt.com/checkout/openai_llc/cs_live_fixture'
      }
    }, resolve);
  });

  const deadline = Date.now() + 1000;
  while (!harness.chrome.storage.local.data._pendingCommand && Date.now() < deadline) {
    await wait(10);
  }

  assert.equal(response.ok, true);
  const pending = harness.chrome.storage.local.data._pendingCommand;
  assert.equal(pending?.action, 'START_AUTOFILL');
  assert.equal(pending.allowPlusCheckout, true);
  assert.equal(pending.lazyCards, true);
  assert.equal(pending.cardLimit, 10);
  assert.equal(pending.billingInfo.country, 'Thailand');
  assert.ok(harness.calls.scriptExecutions.some((details) => (
    Array.isArray(details.files) && details.files.includes('content.js')
  )));
}

async function testPopupStartUsesExplicitTargetTabWhenSenderHasNoTab() {
  const harness = createHarness({
    activeTabId: 11,
    nativeHandler(message) {
      if (message.action === 'consumeUzbekistan') {
        return {
          ok: true,
          country: 'Thailand',
          countryValue: 'Thailand',
          billingText: 'Test User\nBangkok\nBangkok\n1 Test Road\nUnit 2\n10100',
          remainingLines: 10,
          remainingEntries: 1
        };
      }
      return successfulNativeResponse(message);
    }
  });

  const response = await new Promise((resolve) => {
    harness.chrome.runtime.onMessage.emit({
      action: 'SAF_START_FROM_POPUP',
      source: 'popup',
      sessionId: 'popup-start-explicit-tab',
      config: {},
      allowPlusCheckout: true,
      targetTabId: 77,
      targetWindowId: 770,
      targetTabUrl: 'https://chatgpt.com/checkout/openai_llc/cs_live_fixture'
    }, {}, resolve);
  });

  assert.equal(response.ok, true);
  assert.equal(harness.chrome.storage.local.data._pendingCommand?.action, 'START_AUTOFILL');
  assert.equal(harness.chrome.storage.local.data._pendingCommand.allowPlusCheckout, true);
  assert.ok(harness.calls.scriptExecutions.some((details) => (
    details.target?.tabId === 77
    && Array.isArray(details.files)
    && details.files.includes('content.js')
  )));
  assert.ok(!harness.calls.scriptExecutions.some((details) => details.target?.tabId === 11));
}

async function testOaicsCaptureIsPerTabAndCsliveClearsAssociation() {
  const a = 'a'.repeat(32);
  const b = 'b'.repeat(32);
  const harness = createHarness({
    nativeHandler(message) {
      if (message.action === 'saveOaicsLink') {
        const identifier = message.url.match(/oaics_([0-9a-f]{32})/)[1];
        return { ok: true, code: 'saved', identifier };
      }
      if (message.action === 'markOaicsLink') {
        return { ok: true, code: 'marked', identifier: message.identifier };
      }
      return successfulNativeResponse(message);
    }
  });
  const url = (id) => 'https://chatgpt.com/checkout/openai_llc/oaics_' + id + '?x=1';
  assert.equal(harness.api.getOaicsIdentifier(url(a)), a);
  assert.equal(harness.api.getOaicsIdentifier('https://example.com/?oaics_' + a), '');
  await harness.api.queueOaicsSave({ id: 11, url: url(a) });
  await harness.api.queueOaicsSave({ id: 12, url: url(b) });
  await harness.api.markSavedOaicsForTab(11);
  assert.deepEqual(
    harness.calls.native.filter(({ message }) => message.action === 'markOaicsLink')
      .map(({ message }) => message.identifier),
    [a]
  );
  await harness.api.queueOaicsSave({
    id: 11,
    url: 'https://chatgpt.com/checkout/openai_llc/cs_live_fixture'
  });
  await harness.api.markSavedOaicsForTab(11);
  await harness.api.markSavedOaicsForTab(12);
  assert.deepEqual(
    harness.calls.native.filter(({ message }) => message.action === 'markOaicsLink')
      .map(({ message }) => message.identifier),
    [a, b]
  );
  assert.equal(harness.calls.native.filter(({ message }) => message.action === 'saveOaicsLink').length, 2);
}

async function testOaicsF9RefusesDifferentCurrentOaics() {
  const id = 'a'.repeat(32);
  const other = 'b'.repeat(32);
  const harness = createHarness({
    sessionData: { _safOaicsLinkTab_11: { identifier: id } },
    nativeHandler: successfulNativeResponse
  });
  const result = await harness.api.handleF9WorkflowRequest(
    { ...workflowMessage(), pageUrl: 'https://chatgpt.com/checkout/openai_llc/oaics_' + other },
    { tab: { id: 11 } }
  );
  assert.equal(result.ok, true);
  assert.equal(harness.calls.native.some(({ message }) => message.action === 'markOaicsLink'), false);
  assert.ok(getStatusTexts(harness.calls, 'error').some((text) => /khác link đã lưu/.test(text)));
}

async function testOaicsF9WaitsForPendingF8BeforeLocalSave() {
  const id = 'c'.repeat(32);
  let releaseSave;
  const saveGate = new Promise((resolve) => { releaseSave = resolve; });
  const harness = createHarness({
    async nativeHandler(message) {
      if (message.action === 'saveOaicsLink') {
        await saveGate;
        return { ok: true, code: 'saved', identifier: id };
      }
      if (message.action === 'markOaicsLink') {
        return { ok: true, code: 'marked', identifier: message.identifier };
      }
      return successfulNativeResponse(message);
    }
  });
  const save = harness.api.queueOaicsSave({
    id: 11, url: 'https://chatgpt.com/checkout/openai_llc/oaics_' + id
  });
  const workflow = harness.api.handleF9WorkflowRequest(workflowMessage(), { tab: { id: 11 } });
  await wait(10);
  assert.equal(harness.calls.native.some(({ message }) => message.action === 'markOaicsLink'), false);
  releaseSave();
  await save;
  const result = await workflow;
  assert.equal(result.ok, true);
  assert.ok(
    harness.calls.events.indexOf('native:markOaicsLink')
      < harness.calls.events.indexOf('native:appendSuccessCard')
  );
  assert.equal(harness.calls.tabUpdates.length, 1);
  assert.equal(harness.calls.native.find(({ message }) => message.action === 'markOaicsLink').message.identifier, id);
}

async function testOaicsF8RuntimeSavesBeforeAutofill() {
  const id = 'd'.repeat(32);
  const harness = createHarness({
    withThaiClient: true,
    nativeHandler(message) {
      if (message.action === 'saveOaicsLink') return { ok: true, code: 'saved', identifier: id };
      return successfulNativeResponse(message);
    }
  });
  const url = 'https://chatgpt.com/checkout/openai_llc/oaics_' + id + '?source=test';
  const response = await new Promise((resolve) => {
    harness.chrome.runtime.onMessage.emit({
      action: 'SAF_START_FROM_SHORTCUT', source: 'content-hotkey',
      hotkey: 'Ctrl+Shift+F8', allowPlusCheckout: true, pageUrl: url
    }, { tab: { id: 11, url } }, resolve);
  });
  assert.equal(response.ok, true);
  assert.ok(harness.calls.events.indexOf('geo') > harness.calls.events.indexOf('native:saveOaicsLink'));
  assert.ok(harness.calls.events.indexOf('native:consumeThaiAddress') > harness.calls.events.indexOf('geo'));
  assert.equal(harness.chrome.storage.session.data._safOaicsLinkTab_11.identifier, id);
}

async function testOaicsMarkFailureDoesNotPreventExistingF9Workflow() {
  const id = 'e'.repeat(32);
  const harness = createHarness({
    sessionData: { _safOaicsLinkTab_11: { identifier: id } },
    nativeHandler(message) {
      if (message.action === 'markOaicsLink') return { ok: false, code: 'not_found' };
      return successfulNativeResponse(message);
    }
  });
  const result = await harness.api.handleF9WorkflowRequest(workflowMessage(), { tab: { id: 11 } });
  assert.equal(result.ok, true);
  assert.ok(getStatusTexts(harness.calls, 'error').some((text) => /Không thể đánh dấu link OAICS/.test(text)));
  assert.ok(harness.calls.events.includes('native:appendSuccessCard'));
  assert.equal(harness.calls.events.includes('tab:update'), true);
}

async function testEnsureStripeIframeFillersTargetsStripeElementsFramesOnly() {
  const harness = createHarness({
    nativeHandler: successfulNativeResponse,
    frames: [
      { frameId: 0, url: 'https://chatgpt.com/checkout/openai_llc/cs_live_fixture' },
      { frameId: 2, url: 'https://js.stripe.com/v3/elements-inner-payment-abc.html#foo' },
      { frameId: 3, url: 'https://js.stripe.com/v3/three-ds-2-challenge.html' },
      { frameId: 4, url: 'https://example.test/frame.html' },
      { frameId: 5, url: 'https://js.stripe.com/v3/elements-inner-address-def.html?componentName=address' }
    ]
  });

  const response = await new Promise((resolve) => {
    harness.chrome.runtime.onMessage.emit({
      action: 'SAF_ENSURE_STRIPE_IFRAME_FILLERS',
      reason: 'unit-test'
    }, {
      tab: {
        id: 44,
        url: 'https://chatgpt.com/checkout/openai_llc/cs_live_fixture'
      }
    }, resolve);
  });

  assert.equal(response.ok, true);
  assert.equal(response.frameCount, 2);
  assert.equal(response.injected, 2);
  assert.equal(response.failed, 0);
  assert.deepEqual(JSON.parse(JSON.stringify(harness.calls.frameQueries)), [{ tabId: 44 }]);
  const injectedFrameIds = harness.calls.scriptExecutions
    .map((details) => details.target?.frameIds?.[0])
    .filter((frameId) => Number.isInteger(frameId));
  assert.deepEqual(injectedFrameIds, [2, 5]);
  assert.ok(harness.calls.scriptExecutions.every((details) => (
    Array.isArray(details.files)
    && details.files.includes('iframe-filler.js')
  )));
}

async function testPaymentNotApprovedCloseProfileMessageClosesSenderWindow() {
  const harness = createHarness({ nativeHandler: successfulNativeResponse });
  const response = await new Promise((resolve) => {
    harness.chrome.runtime.onMessage.emit({
      action: 'SAF_CLOSE_PROFILE',
      reason: 'payment_not_approved',
      sessionId: 'terminal-payment'
    }, {
      tab: { id: 44, windowId: 880 }
    }, resolve);
  });
  await wait(600);

  assert.equal(response.ok, true);
  assert.equal(response.code, 'profile_close_scheduled');
  assert.equal(response.windowId, 880);
  assert.deepEqual(harness.calls.windowsRemoved, [880]);
  assert.equal(harness.chrome.storage.local.data._pendingCommand, undefined);
  assert.equal(harness.chrome.storage.local.data._autoFillProgress, undefined);
  assert.equal(harness.chrome.storage.local.data._activeStatusSessionId, undefined);
  assert.ok(
    harness.calls.runtimeMessages.some((message) => (
      message.action === 'STATUS_UPDATE'
      && message.sessionId === 'terminal-payment'
      && /Payment not approved/.test(message.text)
    ))
  );
}

async function testCounterAwareSheetFailureMessages() {
  const harness = createHarness({ nativeHandler: successfulNativeResponse });
  const notFound = harness.api.getF9StatusMessage('email_not_found', {
    email: 'missing@example.test'
  });
  const duplicate = harness.api.getF9StatusMessage('duplicate_email', {
    email: 'duplicate@example.test',
    matchCount: 2
  });
  const missingHeader = harness.api.getF9StatusMessage('header_not_found');
  const duplicateHeader = harness.api.getF9StatusMessage('duplicate_header');

  [notFound, duplicate, missingHeader, duplicateHeader].forEach((message) => {
    assert.match(message, /I1/);
  });
  assert.match(notFound, /Không đổi trạng thái hàng nào/);
  assert.match(duplicate, /Không đổi trạng thái hàng nào/);
  assert.equal(notFound.includes('Không có dòng nào được thêm hoặc thay đổi'), false);
  assert.match(harness.api.getF9StatusMessage('invalid_counter'), /I1/);
  assert.match(harness.api.getF9StatusMessage('invalid_counter'), /số nguyên/);
}

async function testWorkflowGuardAndRelease() {
  let releaseFirstSave;
  let firstSave = true;
  const firstSaveGate = new Promise((resolve) => { releaseFirstSave = resolve; });
  const harness = createHarness({
    nativeHandler: async (message) => {
      if (message.action === 'appendSuccessCard' && firstSave) {
        firstSave = false;
        await firstSaveGate;
      }
      return successfulNativeResponse(message);
    }
  });
  const sender = { tab: { id: 11 } };
  const first = harness.api.handleF9WorkflowRequest(workflowMessage(), sender);
  const second = await harness.api.handleF9WorkflowRequest(workflowMessage(), sender);
  assert.equal(second.code, 'workflow_already_running');

  releaseFirstSave();
  const firstResult = await first;
  assert.equal(firstResult.code, 'card_and_attempt_saved');
  const third = await harness.api.handleF9WorkflowRequest(workflowMessage(), sender);
  assert.equal(third.code, 'card_and_attempt_saved');
  assert.equal(harness.chrome.storage.session.data._safF9Workflow, undefined);
  const persistedSensitiveCardData = harness.calls.storageSessionSets.some((entry) => {
    const workflow = entry._safF9Workflow;
    return workflow && ['cardNumber', 'maskedNumber', 'expiry', 'cvc'].some((key) => (
      Object.prototype.hasOwnProperty.call(workflow, key)
    ));
  });
  assert.equal(persistedSensitiveCardData, false);
}

async function testCapturedPopupTabDoesNotDrift() {
  const harness = createHarness({
    activeTabId: 7,
    nativeHandler(message, state) {
      if (message.action === 'appendSuccessCard') state.activeTabId = 99;
      return successfulNativeResponse(message);
    }
  });
  const result = await harness.api.handleF9WorkflowRequest(
    workflowMessage('popup_button'),
    {}
  );
  assert.equal(result.ok, true);
  assert.equal(harness.calls.tabQueries.length, 1);
  assert.equal(harness.calls.tabUpdates.length, 1);
  assert.equal(harness.calls.tabUpdates[0].tabId, 7);
  assert.equal(harness.calls.tabUpdates[0].updateInfo.url, 'https://chatgpt.com/settings/account');
  assert.equal(harness.calls.scriptExecutions.length, 1);
  assert.deepEqual(
    harness.calls.native.map(({ message }) => message.action),
    ['appendSuccessCard']
  );
}

async function testSuccessfulWorkflowReportsEveryCompletedStepOnce() {
  const harness = createHarness({ nativeHandler: successfulNativeResponse });
  const result = await harness.api.handleF9WorkflowRequest(
    workflowMessage(),
    { tab: { id: 11 } }
  );
  assert.equal(result.ok, true);
  const savedCard = harness.calls.native.find(({ message }) => message.action === 'appendSuccessCard');
  assert.equal(savedCard.message.routeLength, VALID_PROGRESS.routeLength);
  assert.equal(savedCard.message.routePrefix, VALID_PROGRESS.routePrefix);
  assert.equal(Object.prototype.hasOwnProperty.call(savedCard.message, 'cvc'), false);

  const doneTexts = getStatusTexts(harness.calls, 'done');
  const expectedPatterns = [
    /Đã lưu Live Card/,
    /Đã mở ChatGPT Account/,
    /Đã điền Account Email: user@test\.com/,
    /Workflow F9 đã lưu card và cập nhật Account Email/
  ];
  expectedPatterns.forEach((pattern) => {
    assert.equal(
      doneTexts.filter((text) => pattern.test(text)).length,
      1,
      `Expected exactly one success notification matching ${pattern}`
    );
  });
  assert.equal(doneTexts.length, expectedPatterns.length);
  assert.equal(doneTexts.some((text) => /I1|KHO PLUS|Google/.test(text)), false);
  assert.equal(harness.calls.tabUpdates.length, 1);
  assert.equal(harness.calls.tabUpdates[0].updateInfo.url, 'https://chatgpt.com/settings/account');
  assert.equal(harness.calls.scriptExecutions.length, 1);
  assert.equal(harness.calls.scriptExecutions[0].args[0], '#account-email span.select-text');
  assert.equal(harness.chrome.storage.local.data._chatGptAccountEmail, 'user@test.com');
  assert.deepEqual(
    harness.calls.native.map(({ message }) => message.action),
    ['appendSuccessCard']
  );
  assert.ok(harness.calls.tabMessages.length > doneTexts.length);
  assert.ok(harness.calls.tabMessages.every(({ tabId, message }) => (
    tabId === 11
    && message.action === 'SAF_SHOW_TOAST'
    && typeof message.eventId === 'string'
    && message.eventId.length > 0
  )));
  const toastDoneTexts = harness.calls.tabMessages
    .filter(({ message }) => message.type === 'done')
    .map(({ message }) => message.text);
  assert.deepEqual(toastDoneTexts, doneTexts);
}

async function testPaymentSuccessPersistsExactAttemptCardWithoutCvc() {
  const attemptId = '12345678-1234-4234-9234-123456789012';
  const sessionId = 'multi-f8-fixture-session';
  const key = '_safLastSuccessfulPaymentCard';
  const harness = createHarness({
    nativeHandler: successfulNativeResponse,
    localData: { [key]: { schemaVersion: 1, sessionId, attemptId,
      cardNumber: VALID_PROGRESS.cardNumber, expiry: VALID_PROGRESS.expiry,
      routeLength: VALID_PROGRESS.routeLength, routePrefix: VALID_PROGRESS.routePrefix,
      recordedAt: Date.now() } }
  });
  const originalPreview = structuredClone(harness.chrome.storage.local.data[key]);
  const result = await harness.api.persistSuccessfulPaymentCard({ sessionIds: { '11': sessionId } }, { id: 11 });
  assert.equal(result.ok, true);
  const recorded = harness.calls.native.find(call => call.message.action === 'appendAttemptResult');
  assert.equal(recorded.message.requestId, 'f9-success-url-' + attemptId);
  assert.equal(recorded.message.attemptId, attemptId);
  assert.equal(recorded.message.outcome, 'success');
  const saved = harness.calls.native.find(call => call.message.action === 'appendSuccessfulPaymentCard');
  assert.equal(saved.message.requestId, 'f9-successful-card-' + attemptId);
  assert.equal(saved.message.attemptId, attemptId);
  assert.equal(saved.message.cardNumber.replace(/\D/g, ''), VALID_PROGRESS.cardNumber.replace(/\D/g, ''));
  assert.equal(Object.hasOwn(saved.message, 'cvc'), false);
  assert.deepEqual(harness.chrome.storage.local.data[key], originalPreview);
}

async function testPaymentSuccessRecoversFromInFlightProgressAfterRedirect() {
  const attemptId = '12345678-1234-4234-9234-123456789013';
  const sessionId = 'multi-f8-redirect-session';
  const harness = createHarness({
    nativeHandler: successfulNativeResponse,
    localData: { _autoFillProgress: { schemaVersion: 1, sessionId, attemptId,
      cardNumber: VALID_PROGRESS.cardNumber, expiry: VALID_PROGRESS.expiry,
      routeLength: VALID_PROGRESS.routeLength, routePrefix: VALID_PROGRESS.routePrefix,
      updatedAt: Date.now() } }
  });
  const originalPreview = structuredClone(harness.chrome.storage.local.data['_autoFillProgress']);
  const result = await harness.api.persistSuccessfulPaymentCard({ sessionIds: { '11': sessionId } }, { id: 11 });
  assert.equal(result.ok, true);
  assert.deepEqual(harness.calls.native.map(call => call.message.action),
    ['appendAttemptResult', 'appendSuccessfulPaymentCard']);
  assert.deepEqual(harness.chrome.storage.local.data['_autoFillProgress'], originalPreview);
}

async function testPersistentGuardAndStaleRecovery() {
  const activeHarness = createHarness({
    nativeHandler: successfulNativeResponse,
    sessionData: {
      _safF9Workflow: {
        id: 'f9-20260716T020000Z-active1',
        state: 'READING_EMAIL',
        tabId: 11,
        startedAt: Date.now() - 1000,
        updatedAt: Date.now() - 1000
      }
    }
  });
  const blocked = await activeHarness.api.handleF9WorkflowRequest(
    workflowMessage(),
    { tab: { id: 11 } }
  );
  assert.equal(blocked.code, 'workflow_already_running');
  assert.equal(activeHarness.calls.native.length, 0);

  const staleHarness = createHarness({
    nativeHandler: successfulNativeResponse,
    sessionData: {
      _safF9Workflow: {
        id: 'f9-20260716T010000Z-stale1',
        state: 'NAVIGATING_CHATGPT',
        tabId: 11,
        startedAt: Date.now() - 130000,
        updatedAt: Date.now() - 130000
      }
    }
  });
  const recovered = await staleHarness.api.handleF9WorkflowRequest(
    workflowMessage(),
    { tab: { id: 11 } }
  );
  assert.equal(recovered.code, 'card_and_attempt_saved');
  assert.equal(staleHarness.chrome.storage.session.data._safF9Workflow, undefined);
}

async function testSaveFailureStopsCriticalPath() {
  const harness = createHarness({
    nativeHandler(message) {
      return {
        schemaVersion: 1,
        ok: false,
        code: 'card_save_failed',
        requestId: message.requestId,
        attempts: 1
      };
    }
  });
  const result = await harness.api.handleF9WorkflowRequest(
    workflowMessage(),
    { tab: { id: 11 } }
  );
  assert.equal(result.code, 'card_save_failed');
  assert.equal(/I1|KHO PLUS|Google/.test(result.error), false);
  assert.equal(harness.calls.tabUpdates.length, 0);
  assert.equal(harness.calls.scriptExecutions.length, 0);
  assert.deepEqual(harness.calls.native.map(({ message }) => message.action), ['appendSuccessCard']);
  const doneTexts = getStatusTexts(harness.calls, 'done');
  assert.equal(doneTexts.some((text) => /Đã lưu Live Card/.test(text)), false);
  assert.equal(doneTexts.some((text) => /Workflow F9 đã hoàn tất/.test(text)), false);
}

async function testEmailTimeoutReleasesWorkflow() {
  const harness = createHarness({
    nativeHandler: successfulNativeResponse,
    scriptHandler(details) {
      return [{
        result: {
          ok: false,
          code: 'email_timeout',
          requestId: details.args[3],
          error: 'selector timeout'
        }
      }];
    }
  });
  const result = await harness.api.handleF9WorkflowRequest(
    workflowMessage(),
    { tab: { id: 11 } }
  );
  assert.equal(result.code, 'email_timeout');
  assert.equal(/I1|KHO PLUS|Google/.test(result.error), false);
  assert.deepEqual(harness.calls.native.map(({ message }) => message.action), ['appendSuccessCard']);
  assert.equal(harness.calls.tabUpdates.length, 1);
  assert.equal(harness.calls.scriptExecutions.length, 1);
  assert.equal(harness.chrome.storage.session.data._safF9Workflow, undefined);
  assert.ok(harness.calls.storageSessionSets.some((entry) => (
    entry._safF9Workflow?.state === 'FAILED'
  )));
}

async function testDeadProfileProxyStillCountsBeforeNavigationFailure() {
  const neverAcknowledged = new Promise(() => {});
  const harness = createHarness({
    nativeHandler(message) {
      if (message.action === 'increment_google_sheet_counter') {
        return neverAcknowledged;
      }
      return successfulNativeResponse(message);
    },
    tabUpdateHandler() {
      throw new Error('net::ERR_PROXY_CONNECTION_FAILED');
    }
  });
  const result = await harness.api.handleF9WorkflowRequest(
    workflowMessage(),
    { tab: { id: 11 } }
  );

  assert.equal(result.code, 'navigation_failed');
  assert.equal(result.counterRequestSent, true);
  assert.equal(result.counterAcknowledged, false);
  assert.equal(result.counterCounted, false);
  assert.equal(result.counterValue, undefined);
  assert.match(result.error, /I1/);
  assert.match(result.error, /kiểm tra I1/);
  assert.deepEqual(
    harness.calls.native.map(({ message }) => message.action),
    ['increment_google_sheet_counter', 'appendSuccessCard']
  );
  assert.ok(
    harness.calls.events.indexOf('native:increment_google_sheet_counter')
      < harness.calls.events.indexOf('tab:update')
  );
  assert.equal(
    harness.calls.native.some(({ message }) => message.action === 'update_google_sheet_status'),
    false
  );
}

async function testCounterAcknowledgementTimeoutDoesNotBlockStatusUpdate() {
  const neverAcknowledged = new Promise(() => {});
  const harness = createHarness({
    nativeHandler(message) {
      if (message.action === 'increment_google_sheet_counter') {
        return neverAcknowledged;
      }
      if (message.action === 'update_google_sheet_status') {
        return {
          schemaVersion: 1,
          ok: true,
          code: 'updated',
          requestId: message.requestId,
          row: 128,
          previousStatus: 'Đang xử lý',
          currentStatus: 'Sẵn sàng',
          counterCell: 'I1',
          counterValue: 42,
          counterIncremented: false,
          counterDeduplicated: true,
          attempts: 1
        };
      }
      return successfulNativeResponse(message);
    }
  });

  const startedAt = Date.now();
  const result = await Promise.race([
    harness.api.handleF9WorkflowRequest(
      workflowMessage(),
      { tab: { id: 11 } }
    ),
    new Promise((_, reject) => {
      setTimeout(() => reject(new Error('Workflow blocked on counter acknowledgement.')), 1000);
    })
  ]);

  assert.equal(result.code, 'updated');
  assert.equal(result.counterRequestSent, true);
  assert.equal(result.counterAcknowledged, false);
  assert.equal(result.counterCounted, true);
  assert.equal(result.counterValue, 42);
  assert.ok(Date.now() - startedAt < 1000);
  assert.deepEqual(
    harness.calls.native.map(({ message }) => message.action),
    [
      'increment_google_sheet_counter',
      'appendSuccessCard',
      'update_google_sheet_status'
    ]
  );
  const statusRequest = harness.calls.native.find(({ message }) => (
    message.action === 'update_google_sheet_status'
  ));
  assert.equal(statusRequest.message.counterPreincremented, false);
  const doneTexts = getStatusTexts(harness.calls, 'done');
  assert.equal(doneTexts.filter((text) => /KHO PLUS I1 = 42/.test(text)).length, 1);
  assert.equal(doneTexts.filter((text) => /Workflow F9 đã hoàn tất/.test(text)).length, 1);
}

async function testAttemptEventNativeBridgeOmitsCvcAndPreservesRoute() {
  const harness = createHarness({
    nativeHandler(message) {
      if (message.action === 'appendAttemptEvent') {
        return {
          schemaVersion: 1,
          ok: true,
          code: 'attempt_event_saved',
          requestId: message.requestId,
          eventSequence: 1,
          attemptId: 'att-000001',
          attempts: 1
        };
      }
      return successfulNativeResponse(message);
    }
  });
  const response = await harness.api.appendAttemptEventViaNativeHost({
    schemaVersion: 1,
    requestId: 'f9-attempt-background-fixture',
    outcome: 'failure',
    failureReasonRaw: 'บัตรของคุณถูกปฏิเสธ',
    failureClass: 'issuer_decline',
    countsAsFailure: true,
    cardNumber: '6262780323456789',
    expiry: '12/27',
    routeLength: 10,
    routePrefix: '6262780323'
  });
  assert.equal(response.attemptId, 'att-000001');
  const request = harness.calls.native.find(({ message }) => message.action === 'appendAttemptEvent').message;
  assert.equal(request.source, 'live_attempt');
  assert.equal(request.routeLength, 10);
  assert.equal(request.routePrefix, '6262780323');
  assert.equal(Object.prototype.hasOwnProperty.call(request, 'cvc'), false);
}

async function testImportedCardStoragePreservesAssignedRoute() {
  const harness = createHarness({ nativeHandler: successfulNativeResponse });
  const routed = harness.api.cardTextWithAssignedRoute(
    '6262780323456789|12/27|123',
    { routeLength: 9, routePrefix: '626278032' }
  );
  assert.equal(routed, '6262780323456789|12/27|123|9|626278032');
  assert.equal(
    harness.api.cardTextWithAssignedRoute('6262780323456789|12/27|123', { routeLength: 10, routePrefix: '6262780324' }),
    '6262780323456789|12/27|123'
  );
}

async function testAuditLifecycleNativeBridgeAndF9Uuid() {
  const id = '11111111-1111-4111-8111-111111111111';
  const harness = createHarness({
    nativeHandler(message) {
      return { ...successfulNativeResponse(message), attemptId: id };
    }
  });
  const base = { requestId: 'f9-audit-background-started', cardNumber: '4242424242424242',
    expiry: '12/30', routeLength: 8, routePrefix: '42424242', cvc: '123' };
  await harness.api.appendAttemptEventViaNativeHost({ ...base, eventType: 'attempt_started' });
  await harness.api.appendAttemptEventViaNativeHost({ ...base, requestId: 'f9-audit-background-result',
    attemptId: id, eventType: 'attempt_result', outcome: 'success' });
  assert.equal(harness.calls.native[0].message.action, 'appendAttemptStarted');
  assert.equal(harness.calls.native[1].message.action, 'appendAttemptResult');
  assert.equal(harness.calls.native[1].message.attemptId, id);
  assert.equal(harness.calls.native.some(call => Object.hasOwn(call.message, 'cvc')), false);
  const message = workflowMessage();
  message.progress = { ...message.progress, attemptId: id };
  assert.equal((await harness.api.handleF9WorkflowRequest(message, { tab: { id: 11 } })).ok, true);
  const saved = harness.calls.native.find(call => call.message.action === 'appendSuccessCard');
  assert.equal(saved.message.attemptId, id);
}

async function testF9AcceptsNoRouteButRejectsIncompleteOrInvalidRoute() {
  for (const route of [{}, { routeLength: null, routePrefix: null }]) {
    const harness = createHarness({ nativeHandler: successfulNativeResponse });
    const message = workflowMessage();
    message.progress = { cardNumber: VALID_PROGRESS.cardNumber, expiry: VALID_PROGRESS.expiry, ...route };
    const response = await harness.api.handleF9WorkflowRequest(message, { tab: { id: 11 } });
    assert.equal(response.ok, true);
    const saved = harness.calls.native.find(call => call.message.action === 'appendSuccessCard');
    assert.equal(saved.message.routeLength, null);
    assert.equal(saved.message.routePrefix, null);
  }
  for (const route of [
    { routeLength: 8 }, { routePrefix: '42424242' },
    { routeLength: 12, routePrefix: '424242424242' },
    { routeLength: 8, routePrefix: '55555555' }
  ]) {
    const harness = createHarness({ nativeHandler: successfulNativeResponse });
    const message = workflowMessage();
    message.progress = { cardNumber: VALID_PROGRESS.cardNumber, expiry: VALID_PROGRESS.expiry, ...route };
    assert.equal((await harness.api.handleF9WorkflowRequest(message, { tab: { id: 11 } })).ok, false);
    assert.equal(harness.calls.native.some(call => call.message.action === 'appendSuccessCard'), false);
  }
}

async function testAutoCreateBindingAndSuccessUseExactProfileAndJob() {
  const profileId = 'a'.repeat(24), jobId = 'fixture-job-0001';
  const harness = createHarness({ nativeHandler(message) {
    return { schemaVersion: 1, ok: true, requestId: message.requestId,
      code: message.action === 'persistAutoCreateAccountBinding' ? 'account_binding_saved' : 'success_account_saved',
      profileId: message.profileId, jobId: message.jobId };
  } });
  await wait();
  const request = { profileId, jobId, email: 'winner@example.test' };
  assert.equal((await harness.api.bindAutoCreateAccount(request, { id: 'untrusted-extension' })).ok, false);
  assert.equal(harness.calls.native.length, 0);
  assert.equal((await harness.api.bindAutoCreateAccount(request,
    { id: 'mkgohmbhiedjbkcaakpmfkpoffonapeb' })).ok, true);
  assert.deepEqual(JSON.parse(JSON.stringify(harness.chrome.storage.local.data._safAutoCreateBindingV1)), { profileId, jobId });
  assert.equal(JSON.stringify(harness.chrome.storage.local.data._safAutoCreateBindingV1).includes(request.email), false);
  const wrongProfile = { ...request, profileId: 'b'.repeat(24), jobId: 'fixture-job-0002' };
  assert.equal((await harness.api.bindAutoCreateAccount(wrongProfile,
    { id: 'mkgohmbhiedjbkcaakpmfkpoffonapeb' })).code, 'account_profile_conflict');
  assert.equal((await harness.api.recordAutoCreateSuccess()).ok, true);
  const saved = harness.calls.native.find(call => call.message.action === 'appendAutoCreateSuccessAccount').message;
  assert.equal(saved.profileId, profileId);
  assert.equal(saved.jobId, jobId);
  assert.equal(Object.hasOwn(saved, 'email'), false);
  assert.deepEqual(JSON.parse(JSON.stringify(harness.chrome.storage.local.data._safAutoCreateSuccessOutboxV1)), {});
  for (const url of ['http://chatgpt.com/payments/success', 'https://chatgpt.com.evil.test/payments/success',
    'https://chatgpt.com/payments/successful']) assert.equal(harness.api.isAutoCreateSuccessUrl(url), false);
  assert.equal(harness.api.isAutoCreateSuccessUrl('https://chatgpt.com/payments/success?x=1'), true);
}

async function testAutoCreateSuccessOutboxSurvivesWorkerRestartAndLostAcknowledgement() {
  const binding = { profileId: 'a'.repeat(24), jobId: 'fixture-job-0001' };
  let calls = 0;
  const first = createHarness({ localData: { _safAutoCreateBindingV1: binding }, nativeHandler(message) {
    calls++;
    return { schemaVersion: 1, ok: false, code: 'local_write_io_failed', requestId: message.requestId };
  } });
  await wait();
  const result = await first.api.recordAutoCreateSuccess();
  assert.equal(result.ok, false);
  const outbox = first.chrome.storage.local.data._safAutoCreateSuccessOutboxV1;
  assert.equal(Object.keys(outbox).length, 1);
  assert.equal(JSON.stringify(outbox).includes('@'), false);
  const second = createHarness({ localData: first.chrome.storage.local.data, nativeHandler(message) {
    calls++;
    return { schemaVersion: 1, ok: true, code: 'success_account_already_saved', requestId: message.requestId,
      profileId: message.profileId, jobId: message.jobId };
  } });
  await second.api.retryAutoCreateSuccessOutbox();
  assert.deepEqual(JSON.parse(JSON.stringify(second.chrome.storage.local.data._safAutoCreateSuccessOutboxV1)), {});
  assert.ok(calls >= 2);
}

async function main() {
  const tests = [
    testEmailNormalization,
    testCheckoutBillingModelExcludesLegacyEmail,
    testThaiAddressFieldsNormalizeOnlyAtCheckoutBoundary,
    testLegacyCheckoutEmailMigrationPreservesF9Email,
    testCheckoutResultFileBridgeIsRemoved,
    testBrowserAutofillPromptsAreDisabledOnStartup,
    testLegacyF8RuntimeMessageStartsAutofillWithPlusAllowance,
    testOaicsCaptureIsPerTabAndCsliveClearsAssociation,
    testOaicsF9RefusesDifferentCurrentOaics,
    testOaicsF9WaitsForPendingF8BeforeLocalSave,
    testOaicsF8RuntimeSavesBeforeAutofill,
    testOaicsMarkFailureDoesNotPreventExistingF9Workflow,
    testPopupStartUsesExplicitTargetTabWhenSenderHasNoTab,
    testEnsureStripeIframeFillersTargetsStripeElementsFramesOnly,
    testPaymentNotApprovedCloseProfileMessageClosesSenderWindow,
    testWorkflowGuardAndRelease,
    testCapturedPopupTabDoesNotDrift,
    testSuccessfulWorkflowReportsEveryCompletedStepOnce,
    testPaymentSuccessPersistsExactAttemptCardWithoutCvc,
    testPaymentSuccessRecoversFromInFlightProgressAfterRedirect,
    testPersistentGuardAndStaleRecovery,
    testSaveFailureStopsCriticalPath,
    testEmailTimeoutReleasesWorkflow,
    testAttemptEventNativeBridgeOmitsCvcAndPreservesRoute,
    testImportedCardStoragePreservesAssignedRoute,
    testAuditLifecycleNativeBridgeAndF9Uuid,
    testF9AcceptsNoRouteButRejectsIncompleteOrInvalidRoute,
    testAutoCreateBindingAndSuccessUseExactProfileAndJob,
    testAutoCreateSuccessOutboxSurvivesWorkerRestartAndLostAcknowledgement
  ];
  for (const test of tests) {
    await test();
    console.log(`PASS ${test.name}`);
  }
}

module.exports = { createHarness };
if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
