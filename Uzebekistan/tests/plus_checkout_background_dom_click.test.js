'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const ATTRIBUTE = 'data-saf-plus-click-token';
const TOKEN = '12345678-1234-4234-8234-123456789abc';
const RUN_ID = 'plus-dom-click-fixture';

function loadFixture(options = {}) {
  let clicks = 0;
  let injections = 0;
  let debuggerCalls = 0;
  const attributes = new Map([[ATTRIBUTE, TOKEN], ['data-testid', 'select-plan-button-plus-upgrade']]);
  const element = {
    tagName: 'BUTTON', textContent: 'Get Plus', isConnected: true, disabled: false,
    getAttribute: (name) => attributes.get(name) ?? null,
    removeAttribute: (name) => attributes.delete(name),
    closest: (selector) => selector === '[inert]' && options.inert ? {}
      : options.dialogText && selector.includes('[role="dialog"]') ? { textContent: options.dialogText } : null,
    getBoundingClientRect: () => ({ left: 10, top: 10, width: options.zeroSize ? 0 : 100, height: 40 }),
    scrollIntoView() {},
    contains: (child) => child === element || child === options.child,
    focus() {
      if (!options.notFocusable) document.activeElement = element;
      options.onFocus?.(element, attributes);
    },
    click() { clicks += 1; }
  };
  if (options.disabled) element.disabled = true;
  if (options.ariaDisabled) attributes.set('aria-disabled', 'true');
  if (options.descriptor) element.textContent = options.descriptor;
  if (options.testId) attributes.set('data-testid', options.testId);
  if (options.profileMenu) attributes.set('data-testid', 'accounts-profile-button');
  const document = {
    activeElement: null,
    querySelectorAll: () => options.duplicate ? [element, element] : [element],
    elementFromPoint: () => options.obscured ? {} : options.child || element
  };
  const page = vm.createContext({
    URL, document, location: { href: options.url || 'https://chatgpt.com/?promo_campaign=plus-1-month-free#pricing' },
    getComputedStyle: () => ({ display: options.hidden ? 'none' : 'block', visibility: 'visible', opacity: options.transparent ? '0' : '1' })
  });
  const stored = {
    _safPlusCheckoutWorkflow: {
      id: RUN_ID, tabId: 9, state: 'INSTALLING_HOOK', updatedAt: Date.now(), startedAt: Date.now()
    }
  };
  const forbiddenDebugger = () => { debuggerCalls += 1; throw new Error('Debugger must never be used by Plus clicks'); };
  const chrome = {
    runtime: { id: 'fixture-extension' },
    debugger: { attach: forbiddenDebugger, sendCommand: forbiddenDebugger, detach: forbiddenDebugger },
    storage: { session: {
      async get(key) { return { [key]: stored[key] }; },
      async set(values) { Object.assign(stored, values); },
      async remove(key) { delete stored[key]; }
    } },
    scripting: {
      async executeScript(details) {
        injections += 1;
        assert.equal(details.target.tabId, 9);
        assert.deepEqual(Array.from(details.target.frameIds), [0]);
        page.clickArgs = details.args;
        return [{ result: vm.runInContext(`(${details.func.toString()})(...clickArgs)`, page) }];
      }
    }
  };
  const background = vm.createContext({ URL, chrome, Date, Math });
  for (const file of ['plus-checkout-shared.js', 'plus-checkout-background.js']) {
    vm.runInContext(fs.readFileSync(path.join(PROJECT_ROOT, file), 'utf8'), background, { filename: file });
  }
  return {
    element, attributes,
    get clicks() { return clicks; },
    get injections() { return injections; },
    async click(message = {}, sender = {}) {
      const result = await background.__SAF_PLUS_CHECKOUT_BACKGROUND__.handleRuntimeMessage({
        action: 'SAF_PLUS_CHECKOUT_TRUSTED_CLICK', runId: RUN_ID, token: TOKEN, intent: 'plus', ...message
      }, { id: 'fixture-extension', tab: { id: 9 }, frameId: 0, ...sender });
      assert.equal(debuggerCalls, 0);
      return result;
    },
    async gradedClick(sender = {}) {
      const result = await background.__SAF_PLUS_CHECKOUT_BACKGROUND__.clickGradedOffer(
        { tabId: 9 }, { token: TOKEN },
        { id: 'fixture-extension', tab: { id: 9 }, frameId: 0, ...sender }
      );
      assert.equal(debuggerCalls, 0);
      return result;
    }
  };
}

test('verified Plus target clicks exactly once and consumes its token without debugger', async () => {
  const fixture = loadFixture();
  assert.equal((await fixture.click()).ok, true);
  assert.equal(fixture.clicks, 1);
  assert.equal(fixture.injections, 1);
  assert.equal((await fixture.click()).code, 'click_target_changed');
  assert.equal(fixture.clicks, 1);
});

test('queued duplicate clicks execute once', async () => {
  const fixture = loadFixture();
  const results = await Promise.all([fixture.click(), fixture.click()]);
  assert.equal(results.filter((result) => result.ok).length, 1);
  assert.equal(fixture.clicks, 1);
});

test('graded workflow clicks a Thai Plus offer on the plain pricing route', async () => {
  const fixture = loadFixture({
    descriptor: 'รับสิทธิ์ฟรี', testId: 'offer-button',
    dialogText: 'ChatGPT Plus รับสิทธิ์ฟรี', url: 'https://chatgpt.com/#pricing'
  });
  assert.equal((await fixture.gradedClick()).ok, true);
  assert.equal(fixture.clicks, 1);
});

test('graded click rejects a message from a different tab', async () => {
  const fixture = loadFixture();
  assert.equal((await fixture.gradedClick({ tab: { id: 10 } })).code, 'trusted_click_sender_rejected');
  assert.equal(fixture.clicks, 0);
});

for (const [name, options, code] of [
  ['disabled', { disabled: true }, 'click_target_unavailable'],
  ['aria-disabled', { ariaDisabled: true }, 'click_target_unavailable'],
  ['inert', { inert: true }, 'click_target_unavailable'],
  ['hidden', { hidden: true }, 'click_target_unavailable'],
  ['transparent', { transparent: true }, 'click_target_unavailable'],
  ['zero-sized', { zeroSize: true }, 'click_target_unavailable'],
  ['obscured', { obscured: true }, 'click_target_obscured'],
  ['duplicate token', { duplicate: true }, 'click_target_changed'],
  ['unfocusable', { notFocusable: true }, 'click_target_not_focusable'],
  ['payment control', { descriptor: 'Plus Confirm Payment' }, 'payment_action_rejected'],
  ['wrong intent descriptor', { descriptor: 'Get Pro', testId: 'select-plan-button-pro-upgrade' }, 'plus_target_changed'],
  ['detached by focus', { onFocus: (element) => { element.isConnected = false; } }, 'click_target_changed'],
  ['token changed by focus', { onFocus: (_element, attributes) => attributes.set(ATTRIBUTE, 'changed') }, 'click_target_changed'],
  ['disabled by focus', { onFocus: (element) => { element.disabled = true; } }, 'click_target_unavailable']
]) {
  test(`${name} target is rejected without clicking or using debugger`, async () => {
    const fixture = loadFixture(options);
    assert.equal((await fixture.click()).code, code);
    assert.equal(fixture.clicks, 0);
  });
}

for (const [name, message, sender, code] of [
  ['invalid token', { token: 'bad' }, {}, 'trusted_click_invalid'],
  ['wrong token', { token: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }, {}, 'click_target_changed'],
  ['invalid intent', { intent: 'pay' }, {}, 'trusted_click_invalid'],
  ['wrong profile intent', { intent: 'profile-menu' }, {}, 'profile_menu_target_changed'],
  ['wrong run', { runId: 'different-run' }, {}, 'no_active_workflow'],
  ['wrong extension', {}, { id: 'other-extension' }, 'trusted_click_sender_rejected'],
  ['wrong tab', {}, { tab: { id: 10 } }, 'no_active_workflow']
]) {
  test(`${name} request is rejected`, async () => {
    const fixture = loadFixture();
    assert.equal((await fixture.click(message, sender)).code, code);
    assert.equal(fixture.clicks, 0);
  });
}

test('topmost child is accepted for its verified parent control', async () => {
  const fixture = loadFixture({ child: {} });
  assert.equal((await fixture.click()).ok, true);
  assert.equal(fixture.clicks, 1);
});

test('free offer text is accepted on the promo route', async () => {
  const fixture = loadFixture({ descriptor: 'Claim free offer', testId: 'offer-button' });
  assert.equal((await fixture.click()).ok, true);
  assert.equal(fixture.clicks, 1);
});

test('verified profile menu intent retains its original target validation', async () => {
  const fixture = loadFixture({ profileMenu: true, descriptor: 'Account menu' });
  assert.equal((await fixture.click({ intent: 'profile-menu' })).ok, true);
  assert.equal(fixture.clicks, 1);
});

test('free offer text outside the promo route is rejected', async () => {
  const fixture = loadFixture({ descriptor: 'Claim free offer', testId: 'offer-button', url: 'https://chatgpt.com/' });
  assert.equal((await fixture.click()).code, 'plus_target_changed');
  assert.equal(fixture.clicks, 0);
});
