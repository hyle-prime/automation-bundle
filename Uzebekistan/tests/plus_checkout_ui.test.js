'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');

function fixture({ requestOnClick = 1, busyAfterClick = false, checkoutText = 'ChatGPT Plus THB 0.00 free', legacy = true, cardNames = [], claimLabels = [], planHeadings = [] } = {}) {
  let available = false;
  let duplicate = false;
  let listener;
  let pageListener;
  let clicks = 0;
  const messages = [];
  const logs = [];
  let elapsed = 0;
  const clock = class extends Date { static now() { return Date.now() + elapsed; } };
  const attrs = new Map();
  let button = { textContent: 'Upgrade Plus', isConnected: true, getClientRects: () => [{}],
    getAttribute: key => attrs.get(key) ?? null,
    setAttribute: (key, value) => attrs.set(key, value), removeAttribute: key => attrs.delete(key) };
  const dialog = { isConnected: true, textContent: 'Free ChatGPT Plus Pro', getClientRects: () => [{}] };
  const cards = cardNames.map((name, index) => {
    const claimLabel = claimLabels[index] || 'รับสิทธิ์ฟรี';
    const card = { textContent: `${name} LIMITED TIME ฿699 ฿0 ${claimLabel}`, parentElement: dialog };
    const claimAttrs = new Map();
    const claim = { textContent: claimLabel, isConnected: true, parentElement: { textContent: claimLabel, parentElement: card,
      querySelectorAll: selector => selector === 'button,[role="button"]' ? [claim] : [] }, getClientRects: () => [{}], closest: selector => selector === '[role="dialog"]' ? dialog : null,
      getAttribute: key => claimAttrs.get(key) ?? null, setAttribute: (key, value) => claimAttrs.set(key, value),
      removeAttribute: key => claimAttrs.delete(key) };
    const names = (planHeadings[index] || []).map(name => ({ textContent: name }));
    const headings = (planHeadings[index] || []).map(name => ({ textContent: `${name}LIMITED TIME`,
      querySelectorAll: selector => selector === ':scope > span:not([data-testid="pricing-column-badge"])' ? names : [] }));
    card.querySelectorAll = selector => {
      if (selector === 'button,[role="button"]') return [claim];
      if (selector === 'h3[data-testid="pricing-column-plan-name"]') return headings;
      if (selector === 'h3[data-testid="pricing-column-plan-name"] > span:not([data-testid="pricing-column-badge"])') return names;
      return [];
    };
    return { card, claim, headings, names };
  });
  dialog.querySelectorAll = () => [button, ...cards.map(entry => entry.claim)];
  const window = { location: { href: 'https://chatgpt.com/?promo_campaign=plus-1-month-free#pricing' },
    addEventListener(type, fn) { if (type === 'message') pageListener = fn; },
    postMessage(message) {
      if (message.event === 'INSTALL_HOOK') queueMicrotask(() => pageListener({ source: window, data: {
        source: 'SAF_PLUS_CHECKOUT_MAIN', event: 'HOOK_READY', runId: message.runId
      } }));
    }, getComputedStyle: () => ({ display: 'block', visibility: 'visible' }) };
  const document = { readyState: 'complete', body: { children: [{}], innerText: checkoutText },
    querySelectorAll(selector) {
      if (selector === 'button[data-testid="select-plan-button-plus-upgrade"]') return available && legacy ? (duplicate ? [button, button] : [button]) : [];
      if (selector === 'button, [role="button"]') return available ? [...(legacy ? [button] : []), ...cards.map(entry => entry.claim)] : [];
      return available ? [button] : [];
    } };
  const context = vm.createContext({ URL, Date: clock, queueMicrotask, console: { info: (...args) => logs.push(args.join(' ')) }, crypto: webcrypto, setTimeout, clearTimeout, setInterval, clearInterval, window, document,
    __SAF_ENABLE_TEST_HOOKS__: true,
    chrome: { runtime: { onMessage: { addListener(fn) { listener = fn; } }, async sendMessage(message) {
      messages.push(message);
      if (message.action === 'SAF_PLUS_CHECKOUT_TRUSTED_CLICK') {
        clicks++;
        if (busyAfterClick) (legacy ? button : cards[0].claim).disabled = true;
        if (clicks === requestOnClick) pageListener({ source: window, data: {
          source: 'SAF_PLUS_CHECKOUT_MAIN', event: 'CHECKOUT_REQUEST_STARTED', runId: message.runId
        } });
      }
      return { ok: true, code: 'checkout_ready', owned: true };
    } } } });
  for (const file of ['plus-checkout-shared.js', 'plus-checkout-content.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), context);
  }
  return { cards, logs, get button() { return button; },
    rerender() { button.isConnected = false; button = { ...button, isConnected: true }; },
    requestStarted() { pageListener({ source: window, data: { source: 'SAF_PLUS_CHECKOUT_MAIN', event: 'CHECKOUT_REQUEST_STARTED', runId: '' } }); },
    clicks: () => clicks,
    advance(ms) { elapsed += ms; },
    hooks: context.__SAF_PLUS_CHECKOUT_CONTENT_TEST_HOOKS__, messages, window,
    show() { available = true; }, duplicate() { available = true; duplicate = true; },
    message(value) { listener(value, {}, () => {}); } };
}

test('promo workflow waits for delayed pricing render and clicks only the observed Plus CTA', async () => {
  const f = fixture();
  const pending = f.hooks.runVerifiedPlusUi({ settleMs: 10 });
  assert.equal(f.messages.filter(m => m.action === 'SAF_PLUS_CHECKOUT_TRUSTED_CLICK').length, 0);
  f.show();
  assert.equal((await pending).code, 'plus_ui_triggered');
  assert.equal(f.messages.filter(m => m.action === 'SAF_PLUS_CHECKOUT_TRUSTED_CLICK').length, 1);
});

test('ambiguous visible Plus CTAs are rejected without clicking', async () => {
  const f = fixture(); f.duplicate();
  await assert.rejects(f.hooks.runVerifiedPlusUi(), /multiple visible controls/);
  assert.equal(f.messages.filter(m => m.action === 'SAF_PLUS_CHECKOUT_TRUSTED_CLICK').length, 0);
});

test('a slow checkout request is observed without dispatching another offer click', async () => {
  const f = fixture({ requestOnClick: 0 }); f.show();
  const pending = f.hooks.activatePromoOffer(10, 0);
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(f.clicks(), 1);
  f.requestStarted();
  assert.equal((await pending).code, 'plus_ui_triggered');
  assert.equal(f.clicks(), 1);
});

test('busy offer is left alone even before the request becomes observable', async () => {
  const f = fixture({ requestOnClick: 0, busyAfterClick: true }); f.show();
  const pending = f.hooks.activatePromoOffer(10, 5);
  await new Promise(resolve => setTimeout(resolve, 250));
  f.requestStarted();
  assert.equal((await pending).code, 'plus_ui_triggered');
  assert.equal(f.messages.filter(m => m.action === 'SAF_PLUS_CHECKOUT_TRUSTED_CLICK').length, 1);
});

test('a ready offer is clicked immediately without the old five-second pause', async () => {
  const f = fixture(); f.show();
  const startedAt = Date.now();
  const pending = f.hooks.activatePromoOffer();
  assert.equal((await pending).code, 'plus_ui_triggered');
  const elapsedMs = Date.now() - startedAt;
  assert.ok(elapsedMs < 1000, `ready offer waited ${elapsedMs}ms`);
  assert.equal(f.messages.filter(m => m.action === 'SAF_PLUS_CHECKOUT_TRUSTED_CLICK').length, 1);
});

test('graded workflow waits for the Thai Plus offer and dispatches only once', async () => {
  const f = fixture({ legacy: false, cardNames: ['ChatGPT Plus'] });
  f.window.location.href = 'https://chatgpt.com/#pricing';
  assert.equal(f.hooks.startGradedOffer({ runId: 'grade-fixture', attemptId: 'attempt-1' }).code, 'waiting_offer');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(f.messages.filter(m => m.action === 'SAF_GRADED_OFFER_CLICK').length, 0);
  f.cards[0].claim.disabled = true;
  f.show();
  await new Promise(resolve => setTimeout(resolve, 220));
  assert.equal(f.messages.filter(m => m.action === 'SAF_GRADED_OFFER_CLICK').length, 0);
  f.cards[0].claim.disabled = false;
  await new Promise(resolve => setTimeout(resolve, 220));
  assert.equal(f.messages.filter(m => m.action === 'SAF_GRADED_OFFER_CLICK').length, 1);
  assert.equal(f.messages.find(m => m.action === 'SAF_GRADED_OFFER_CLICK').attemptId, 'attempt-1');
  await new Promise(resolve => setTimeout(resolve, 220));
  assert.equal(f.messages.filter(m => m.action === 'SAF_GRADED_OFFER_CLICK').length, 1);
});

test('graded workflow does not click an English or wrong-plan offer', async () => {
  const f = fixture({ legacy: false, cardNames: ['ChatGPT Plus'], claimLabels: ['Claim free offer'] });
  f.window.location.href = 'https://chatgpt.com/#pricing';
  f.show();
  f.hooks.startGradedOffer({ runId: 'grade-fixture', attemptId: 'attempt-1' });
  await new Promise(resolve => setTimeout(resolve, 220));
  assert.equal(f.messages.filter(m => m.action === 'SAF_GRADED_OFFER_CLICK').length, 0);
  f.message({ action: 'SAF_GRADED_CLEANUP', runId: 'grade-fixture' });
});

test('the removed scoring return cannot click a checkout back button', async () => {
  const f = fixture();
  const identifier = 'a'.repeat(32);
  f.window.location.href = 'https://chatgpt.com/checkout/openai_llc/oaics_' + identifier;
  f.show();
  let clicks = 0;
  f.button.click = () => { clicks++; };
  f.message({ action: 'SAF_GRADED_WAIT_BACK', runId: 'grade-back', identifier });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(f.messages.filter(m => m.action === 'SAF_GRADED_BACK_READY').length, 0);
  assert.equal(clicks, 0);
});

test('an offer arriving after ten minutes still clicks when it becomes enabled', async () => {
  const f = fixture({ legacy: false, cardNames: ['Plus'], planHeadings: [['Plus']] });
  const pending = f.hooks.activatePromoOffer();
  f.advance(10 * 60_000);
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(f.clicks(), 0);
  f.cards[0].claim.disabled = true;
  f.show();
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(f.clicks(), 0);
  f.cards[0].claim.disabled = false;
  assert.equal((await pending).code, 'plus_ui_triggered');
  assert.equal(f.clicks(), 1);
});

test('closing the workflow cancels an indefinite wait without clicking', async () => {
  const f = fixture();
  const pending = f.hooks.begin({ runId: 'fixture-wait' });
  assert.equal((await pending).code, 'waiting_offer');
  f.advance(10 * 60_000);
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(f.clicks(), 0);
  // The short acknowledgement leaves the document waiting, independent of an
  // extension message channel's lifetime.
  f.message({ action: 'SAF_PLUS_CHECKOUT_CLEANUP', runId: 'fixture-wait' });
  f.show();
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(f.clicks(), 0);
  assert.equal(f.messages.filter(message => message.event === 'UI_FAILED').length, 0);
});

test('SPA checkout navigation reports rendered evidence without reloading the content script', async () => {
  const f = fixture(); f.show();
  f.window.location.href = 'https://chatgpt.com/checkout/openai_llc/cs_live_fixture_spa';
  f.message({ action: 'SAF_PLUS_CHECKOUT_MARK_OWNED', runId: 'fixture' });
  await new Promise(resolve => setTimeout(resolve, 10));
  const ready = f.messages.filter(m => m.action === 'SAF_PLUS_CHECKOUT_PAGE_READY');
  assert.equal(ready.length, 1);
  assert.equal(ready[0].evidence.currency, 'THB');
  assert.equal(ready[0].evidence.amountDueToday, 0);
});

test('Thai baht symbol on checkout is recognized as THB zero due today', async () => {
  const f = fixture({ checkoutText: 'ChatGPT Plus ฿0.00 due today' });
  f.show();
  f.window.location.href = 'https://chatgpt.com/checkout/openai_llc/cs_live_fixture_thb_symbol';
  f.message({ action: 'SAF_PLUS_CHECKOUT_MARK_OWNED', runId: 'fixture-thb-symbol' });
  await new Promise(resolve => setTimeout(resolve, 10));
  const ready = f.messages.filter(m => m.action === 'SAF_PLUS_CHECKOUT_PAGE_READY');
  assert.equal(ready.length, 1);
  assert.equal(ready[0].evidence.currency, 'THB');
  assert.equal(ready[0].evidence.amountDueToday, 0);
});

test('THB zero evidence accepts complete zero amounts and rejects fractional charges', () => {
  for (const amount of ['฿0', '฿0.00', 'THB 0.00', '0.00 THB', '0,00 THB']) {
    const evidence = fixture({ checkoutText: `ChatGPT Plus ${amount} due today` }).hooks.collectCheckoutEvidence();
    assert.equal(evidence.currency, 'THB', amount);
    assert.equal(evidence.amountDueToday, 0, amount);
  }
  for (const amount of ['฿0.50', 'THB 0.50', '0.50 THB', '฿0.005', '฿00.50', '฿10.00', '-0.50 THB']) {
    const evidence = fixture({ checkoutText: `ChatGPT Plus ${amount} free trial` }).hooks.collectCheckoutEvidence();
    assert.equal(evidence.amountDueToday, null, amount);
  }
});

test('foreign currency checkout evidence cannot satisfy the THB workflow', () => {
  for (const amount of ['USD 0.00', '$0.00', 'PKR 0.00', '₨0.00', 'UZS 0.00']) {
    const evidence = fixture({ checkoutText: `ChatGPT Plus ${amount} free` }).hooks.collectCheckoutEvidence();
    assert.equal(evidence.currency, '', amount);
    assert.equal(evidence.amountDueToday, null, amount);
  }
});


test('observed Thai claim without testid is accepted only inside the Plus card of a mixed pricing dialog', async () => {
  const f = fixture({ legacy: false, cardNames: ['Free', 'ChatGPT Plus', 'ChatGPT Pro'] }); f.show();
  assert.equal(f.hooks.findPromoOffer().element, f.cards[1].claim);
  assert.equal((await f.hooks.activatePromoOffer(10, 5)).code, 'plus_ui_triggered');
  assert.equal(f.messages.filter(m => m.action === 'SAF_PLUS_CHECKOUT_TRUSTED_CLICK').length, 1);
});

test('Thai claim rejects Pro, wrong card, outside dialog, and multiple card actions', () => {
  for (const name of ['ChatGPT Pro', 'Free', 'Offers for ChatGPT Plus', 'ChatGPT PlusPro']) {
    const f = fixture({ legacy: false, cardNames: [name] }); f.show();
    assert.equal(f.hooks.findPromoOffer(), null, name);
  }
  const f = fixture({ legacy: false, cardNames: ['ChatGPT Plus'] }); f.show();
  f.cards[0].claim.closest = () => null;
  assert.equal(f.hooks.findPromoOffer(), null);
  f.cards[0].claim.closest = selector => selector === '[role="dialog"]' ? f.cards[0].card.parentElement : null;
  f.cards[0].card.querySelectorAll = selector => selector === 'button,[role="button"]' ? [f.cards[0].claim, f.button] : [];
  assert.equal(f.hooks.findPromoOffer(), null);
  f.cards[0].card.querySelectorAll = selector => selector === 'button,[role="button"]' ? [f.cards[0].claim] : [];
  f.cards[0].claim.textContent = 'รับสิทธิ์ฟรี now';
  assert.equal(f.hooks.findPromoOffer(), null);
});

test('duplicate guarded Thai cards and separate legacy/new controls reject without clicking', async () => {
  for (const options of [{ legacy: false, cardNames: ['ChatGPT Plus', 'ChatGPT Plus'] },
    { legacy: true, cardNames: ['ChatGPT Plus'] }]) {
    const f = fixture(options); f.show();
    await assert.rejects(f.hooks.activatePromoOffer(10, 5), /multiple visible controls/);
    assert.equal(f.messages.filter(m => m.action === 'SAF_PLUS_CHECKOUT_TRUSTED_CLICK').length, 0);
  }
});

test('disabled or busy Thai offer never passes the stable finder and does not click', async () => {
  for (const state of ['disabled', 'busy']) {
    const f = fixture({ legacy: false, cardNames: ['ChatGPT Plus'] }); f.show();
    if (state === 'disabled') f.cards[0].claim.disabled = true;
    else f.cards[0].claim.setAttribute('aria-busy', 'true');
    await assert.rejects(f.hooks.waitForStableFinder(f.hooks.findPromoOffer, 100, 5), /did not remain stable/);
    assert.equal(f.messages.filter(m => m.action === 'SAF_PLUS_CHECKOUT_TRUSTED_CLICK').length, 0);
  }
});

test('offer node rerender resets stability before activation', async () => {
  const f = fixture(); f.show();
  const pending = f.hooks.activatePromoOffer(10, 300);
  await new Promise(resolve => setTimeout(resolve, 150));
  f.rerender();
  const replacedAt = Date.now();
  assert.equal((await pending).code, 'plus_ui_triggered');
  assert.ok(Date.now() - replacedAt >= 300);
});

test('offer descriptor and invalid state changes reset stability', async () => {
  for (const change of ['descriptor', 'disabled', 'busy']) {
    const f = fixture({ legacy: false, cardNames: ['ChatGPT Plus'] }); f.show();
    const pending = f.hooks.activatePromoOffer(10, 300);
    await new Promise(resolve => setTimeout(resolve, 150));
    if (change === 'descriptor') f.cards[0].card.textContent += ' terms updated';
    else if (change === 'disabled') f.cards[0].claim.disabled = true;
    else f.cards[0].claim.setAttribute('aria-busy', 'true');
    await new Promise(resolve => setTimeout(resolve, 110));
    f.cards[0].claim.disabled = false;
    f.cards[0].claim.removeAttribute('aria-busy');
    const restoredAt = Date.now();
    assert.equal((await pending).code, 'plus_ui_triggered');
    assert.ok(Date.now() - restoredAt >= (change === 'descriptor' ? 200 : 300));
  }
});

test('request starts during stability wait and stops before any click', async () => {
  const f = fixture({ legacy: false, cardNames: ['ChatGPT Plus'] }); f.show();
  const pending = f.hooks.activatePromoOffer(10, 300);
  await new Promise(resolve => setTimeout(resolve, 120));
  f.requestStarted();
  assert.equal((await pending).code, 'plus_ui_triggered');
  assert.equal(f.messages.filter(m => m.action === 'SAF_PLUS_CHECKOUT_TRUSTED_CLICK').length, 0);
});


test('stable selector helper retains its element-returning API', async () => {
  const f = fixture(); f.show();
  assert.equal(await f.hooks.waitForStableSelector('button[data-testid="select-plan-button-plus-upgrade"]', 100, 0), f.button);
});

test('an offer that becomes busy before dispatch waits until it is ready again', async () => {
  const f = fixture({ legacy: false, cardNames: ['ChatGPT Plus'] }); f.show();
  const pending = f.hooks.activatePromoOffer(10, 0);
  f.cards[0].claim.setAttribute('aria-busy', 'true');
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(f.messages.filter(m => m.action === 'SAF_PLUS_CHECKOUT_TRUSTED_CLICK').length, 0);
  f.cards[0].claim.removeAttribute('aria-busy');
  assert.equal((await pending).code, 'plus_ui_triggered');
});

test('Thai offer retries use the guarded finder and leave a processing control alone', async () => {
  const f = fixture({ legacy: false, cardNames: ['ChatGPT Plus'], requestOnClick: 0, busyAfterClick: true }); f.show();
  const pending = f.hooks.activatePromoOffer(10, 5);
  await new Promise(resolve => setTimeout(resolve, 250));
  f.requestStarted();
  assert.equal((await pending).code, 'plus_ui_triggered');
  assert.equal(f.messages.filter(m => m.action === 'SAF_PLUS_CHECKOUT_TRUSTED_CLICK').length, 1);
});


test('observed English claim without testid accepts only the Plus card', async () => {
  const f = fixture({ legacy: false, cardNames: ['Free', 'ChatGPT Plus', 'ChatGPT Pro'],
    claimLabels: ['Claim free offer', 'Claim free offer', 'Claim free offer'] }); f.show();
  assert.equal(f.hooks.findPromoOffer().element, f.cards[1].claim);
  assert.equal(f.hooks.findPromoOffer().branch, 'english-plus-card');
  assert.equal((await f.hooks.activatePromoOffer(10, 5)).code, 'plus_ui_triggered');
  assert.equal(f.messages.filter(m => m.action === 'SAF_PLUS_CHECKOUT_TRUSTED_CLICK').length, 1);
});

test('English claim excludes wrong plans, outside cards/dialogs, and inexact labels', () => {
  for (const name of ['Free', 'ChatGPT Pro', 'Offers for ChatGPT Plus', 'ChatGPT PlusPro']) {
    const f = fixture({ legacy: false, cardNames: [name], claimLabels: ['Claim free offer'] }); f.show();
    assert.equal(f.hooks.findPromoOffer(), null, name);
  }
  const f = fixture({ legacy: false, cardNames: ['ChatGPT Plus'], claimLabels: ['Claim free offer'] }); f.show();
  f.cards[0].claim.closest = () => null;
  assert.equal(f.hooks.findPromoOffer(), null);
  f.cards[0].claim.closest = selector => selector === '[role="dialog"]' ? f.cards[0].card.parentElement : null;
  f.cards[0].claim.parentElement = f.cards[0].card.parentElement;
  assert.equal(f.hooks.findPromoOffer(), null);
  f.cards[0].claim.parentElement = f.cards[0].card;
  f.cards[0].card.querySelectorAll = selector => selector === 'button,[role="button"]' ? [f.cards[0].claim, f.button] : [];
  assert.equal(f.hooks.findPromoOffer(), null);
  f.cards[0].card.querySelectorAll = selector => selector === 'button,[role="button"]' ? [f.cards[0].claim] : [];
  f.cards[0].claim.textContent = 'Claim free offer now';
  assert.equal(f.hooks.findPromoOffer(), null);
});

test('duplicate English and mixed locale Plus claims reject without clicking', async () => {
  for (const options of [
    { legacy: false, cardNames: ['ChatGPT Plus', 'ChatGPT Plus'], claimLabels: ['Claim free offer', 'Claim free offer'] },
    { legacy: false, cardNames: ['ChatGPT Plus', 'ChatGPT Plus'], claimLabels: ['Claim free offer', 'รับสิทธิ์ฟรี'] },
    { legacy: true, cardNames: ['ChatGPT Plus'], claimLabels: ['Claim free offer'] }
  ]) {
    const f = fixture(options); f.show();
    await assert.rejects(f.hooks.activatePromoOffer(10, 5), /multiple visible controls/);
    assert.equal(f.messages.filter(m => m.action === 'SAF_PLUS_CHECKOUT_TRUSTED_CLICK').length, 0);
  }
});

test('disabled or busy English offer cannot pass stability or click', async () => {
  for (const state of ['disabled', 'busy']) {
    const f = fixture({ legacy: false, cardNames: ['ChatGPT Plus'], claimLabels: ['Claim free offer'] }); f.show();
    if (state === 'disabled') f.cards[0].claim.disabled = true;
    else f.cards[0].claim.setAttribute('aria-busy', 'true');
    await assert.rejects(f.hooks.waitForStableFinder(f.hooks.findPromoOffer, 100, 5), /did not remain stable/);
    assert.equal(f.messages.filter(m => m.action === 'SAF_PLUS_CHECKOUT_TRUSTED_CLICK').length, 0);
  }
});


test('display-contents dialog is accepted while hidden ancestors still block the offer', () => {
  const f = fixture({ legacy: false, cardNames: ['ChatGPT Plus'], claimLabels: ['Claim free offer'] }); f.show();
  const dialog = f.cards[0].card.parentElement;
  dialog.getClientRects = () => [];
  f.window.getComputedStyle = element => ({ display: element === dialog ? 'contents' : 'block', visibility: 'visible' });
  assert.ok(f.logs.some(line => line.includes('revision=plus-offer-wait-20261119')));
  assert.equal(f.hooks.findPromoOffer()?.element, f.cards[0].claim);
  dialog.hidden = true;
  for (let poll = 0; poll < 20; poll++) assert.equal(f.hooks.findPromoOffer(), null);
  const discarded = f.logs.filter(line => line.includes('offer discarded'));
  assert.equal(discarded.length, 1);
  const data = JSON.parse(discarded[0].slice(discarded[0].indexOf('{')));
  assert.equal(data.reason, 'dialog-not-visible');
  assert.equal(data.buttonRectCount, 1);
  assert.equal(data.dialogRectCount, 0);
  assert.equal(data.dialogDisplay, 'contents');
  assert.equal(data.dialogConnected, true);
  assert.equal(data.ancestorHidden, true);
  assert.equal(discarded[0].includes('Claim free offer'), false);
  dialog.hidden = false;
  dialog.getClientRects = () => [{}];
  f.cards[0].card.textContent = 'ChatGPT Pro';
  assert.equal(f.hooks.findPromoOffer(), null);
  const cardFailure = f.logs.find(line => line.includes('card-guard-failed'));
  assert.ok(cardFailure);
  assert.equal(JSON.parse(cardFailure.slice(cardFailure.indexOf('{'))).cardGuardCount, 2);
});


test('observed heading name accepts Plus when raw badge text concatenates without whitespace', async () => {
  const f = fixture({ legacy: false, cardNames: ['ChatGPT Plus'], claimLabels: ['Claim free offer'],
    planHeadings: [['ChatGPT Plus']] }); f.show();
  f.cards[0].card.textContent = 'ChatGPT PlusLIMITED TIME Your AI assistant Claim free offer';
  assert.equal(f.hooks.findPromoOffer().element, f.cards[0].claim);
  assert.equal((await f.hooks.activatePromoOffer(10, 5)).code, 'plus_ui_triggered');
  assert.equal(f.messages.filter(m => m.action === 'SAF_PLUS_CHECKOUT_TRUSTED_CLICK').length, 1);
});

test('observed Thai Plus heading ignores its limited-time badge and accepts the claim', async () => {
  const f = fixture({ legacy: false, cardNames: ['Plus'], claimLabels: ['รับสิทธิ์ฟรี'], planHeadings: [['Plus']] });
  f.show();
  f.cards[0].card.textContent = 'Plusเวลาจำกัดทดลองใช้ Plus ฟรี 1 เดือนรับสิทธิ์ฟรี';
  assert.equal(f.hooks.findPromoOffer()?.element, f.cards[0].claim);
  assert.equal((await f.hooks.activatePromoOffer()).code, 'plus_ui_triggered');
  assert.equal(f.clicks(), 1);
});

test('heading evidence overrides raw Plus prefix for wrong, ambiguous, or inexact plan names', () => {
  for (const headingNames of [['ChatGPT Pro'], ['ChatGPT PlusPro'], ['ChatGPT Plus LIMITED TIME'],
    ['ChatGPT Plus', 'ChatGPT Plus'], ['ChatGPT Plus', 'ChatGPT Pro']]) {
    const f = fixture({ legacy: false, cardNames: ['ChatGPT Plus'], claimLabels: ['Claim free offer'],
      planHeadings: [headingNames] }); f.show();
    assert.equal(f.hooks.findPromoOffer(), null, headingNames.join(','));
  }
  const f = fixture({ legacy: false, cardNames: ['ChatGPT Plus'], claimLabels: ['Claim free offer'],
    planHeadings: [['ChatGPT Plus']] }); f.show();
  f.cards[0].names.push({ textContent: 'ChatGPT Plus' });
  assert.equal(f.hooks.findPromoOffer(), null);
  f.cards[0].names.length = 0;
  assert.equal(f.hooks.findPromoOffer(), null);
});

test('Pro claim cannot borrow adjacent Plus heading and Plus heading cannot bypass multiple actions', () => {
  const f = fixture({ legacy: false, cardNames: ['ChatGPT Pro', 'ChatGPT Plus'],
    claimLabels: ['Claim free offer', 'Claim free offer'], planHeadings: [['ChatGPT Pro'], ['ChatGPT Plus']] }); f.show();
  f.cards[0].card.textContent = 'ChatGPT Plus misleading raw text Claim free offer';
  assert.equal(f.hooks.findPromoOffer().element, f.cards[1].claim);
  const originalQuery = f.cards[1].card.querySelectorAll;
  f.cards[1].card.querySelectorAll = selector => selector === 'button,[role="button"]'
    ? [f.cards[1].claim, f.button] : originalQuery(selector);
  assert.equal(f.hooks.findPromoOffer(), null);
});


test('Thai Plus pricing classification is exact, scoped and never clicks', () => {
  for (const [label, expected] of [['เริ่มต้นใช้งาน', 'start'], ['รับสิทธิ์ฟรี', 'free']]) {
    const f = fixture({ legacy: false, cardNames: ['ChatGPT Plus'], claimLabels: [label] });
    f.show();
    assert.equal(f.hooks.classifyThaiPlusPricingAction().kind, expected);
    assert.equal(f.clicks(), 0);
    f.cards[0].claim.disabled = true;
    assert.equal(f.hooks.classifyThaiPlusPricingAction(), null);
    f.cards[0].claim.disabled = false;
    f.cards[0].claim.getClientRects = () => [];
    assert.equal(f.hooks.classifyThaiPlusPricingAction(), null);
  }
  const other = fixture({ legacy: false, cardNames: ['ChatGPT Pro'], claimLabels: ['เริ่มต้นใช้งาน'] });
  other.show();
  assert.equal(other.hooks.classifyThaiPlusPricingAction(), null);
  const duplicate = fixture({ legacy: false, cardNames: ['ChatGPT Plus', 'ChatGPT Plus'], claimLabels: ['เริ่มต้นใช้งาน', 'รับสิทธิ์ฟรี'] });
  duplicate.show();
  assert.equal(duplicate.hooks.classifyThaiPlusPricingAction(), null);
  const substring = fixture({ legacy: false, cardNames: ['ChatGPT Plus'], claimLabels: ['เริ่มต้นใช้งาน now'] });
  substring.show();
  assert.equal(substring.hooks.classifyThaiPlusPricingAction(), null);
});
