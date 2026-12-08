'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function fixture({ dialogs = [], looseButtons = [], bodyText = '', clickObserved = true } = {}) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8');
  const from = source.indexOf('  const BROWSER_SAVE_PROMPT_KEYWORDS');
  const to = source.indexOf('  function getStripeFrameDescriptor', from);
  assert.ok(from >= 0 && to > from);
  let observerCallback = null;
  const scheduled = [];
  let queryCount = 0;
  const logs = [];
  const body = { innerText: bodyText, textContent: bodyText };
  const document = {
    body, documentElement: {},
    querySelectorAll(selector) {
      queryCount++;
      if (selector.startsWith('button')) return [...looseButtons, ...dialogs.flatMap(dialog => dialog.buttons)];
      if (selector.includes('dialog') || selector.includes('aria-modal')) return dialogs;
      return [];
    }
  };
  for (const dialog of dialogs) {
    dialog.isConnected = true;
    dialog.visible = true;
    dialog.getAttribute = name => name === 'role' ? 'dialog' : null;
    dialog.closest = () => null;
    dialog.querySelectorAll = () => dialog.buttons;
    for (const button of dialog.buttons) {
      button.parentElement = dialog;
      button.closest = selector => selector.includes('dialog') || selector.includes('aria-modal') ? dialog : null;
    }
  }
  for (const button of looseButtons) button.parentElement = body;
  const window = {
    getComputedStyle(element) { return { display: element.visible === false ? 'none' : 'block', visibility: 'visible' }; }
  };
  const context = vm.createContext({
    window, document, WeakMap, Date,
    MutationObserver: class {
      constructor(callback) { observerCallback = callback; }
      observe() {}
    },
    setTimeout(callback) { scheduled.push(callback); return scheduled.length; },
    setInterval() {},
    normalizeText: value => String(value || '').replace(/\s+/g, ' ').trim(),
    isVisible: element => element?.visible !== false,
    isElementDisabled: element => element?.disabled === true,
    clickElement(element) { element.clicks++; return { eventObserved: clickObserved }; },
    log(message) { logs.push(message); }
  });
  vm.runInContext(source.slice(from, to)
    + '\nglobalThis.dismissForTest = dismissBrowserSavePromptOnce;'
    + '\nglobalThis.installForTest = installBrowserSavePromptSuppressor;', context);
  return {
    dismiss: () => context.dismissForTest(),
    install: () => context.installForTest(),
    mutate: () => observerCallback?.(),
    flush() { while (scheduled.length) scheduled.shift()(); },
    get scheduledCount() { return scheduled.length; },
    get queryCount() { return queryCount; },
    logs
  };
}

const button = text => ({ innerText: text, textContent: text, visible: true, clicks: 0 });
const dialog = (text, buttons) => ({ innerText: text, textContent: text, buttons });

test('Thai close-suggestions control is not treated as a save-prompt action', () => {
  const close = button('ปิดคำแนะนำ');
  const page = dialog('Plus วิธีการชำระเงิน บันทึกบัตร', [close]);
  const f = fixture({ dialogs: [page], bodyText: 'วิธีการชำระเงิน บันทึกบัตร' });
  assert.equal(f.dismiss(), false);
  assert.equal(close.clicks, 0);
});

test('unrelated dialog is not dismissed due to save-related text elsewhere on the page', () => {
  const cancel = button('ไม่เป็นไร');
  const unrelated = dialog('คำแนะนำทั่วไป', [cancel]);
  const f = fixture({ dialogs: [unrelated], bodyText: 'บันทึกบัตรไหม' });
  assert.equal(f.dismiss(), false);
  assert.equal(cancel.clicks, 0);
});

test('dismiss phrases embedded in a different action are not clicked', () => {
  for (const text of ['Cancel subscription', 'No thanks, manage settings', 'Dismiss suggestion']) {
    const action = button(text);
    const f = fixture({ dialogs: [dialog('Save this card?', [action])] });
    assert.equal(f.dismiss(), false);
    assert.equal(action.clicks, 0);
  }
});

test('a specific save-card dialog is dismissed once while it remains visible', () => {
  const cancel = button('No thanks');
  const save = button('Save');
  const prompt = dialog('Save this card? No thanks Save', [cancel, save]);
  const f = fixture({ dialogs: [prompt] });
  assert.equal(f.dismiss(), true);
  assert.equal(f.dismiss(), false);
  assert.equal(cancel.clicks, 1);
  assert.equal(save.clicks, 0);
  const replacement = button('No thanks');
  replacement.parentElement = prompt;
  replacement.closest = () => prompt;
  prompt.buttons = [replacement, save];
  assert.equal(f.dismiss(), false);
  assert.equal(replacement.clicks, 0);
});

test('a hidden save dialog may be dismissed again after being reopened', () => {
  const cancel = button('ไม่เป็นไร');
  const prompt = dialog('บันทึกบัตรไหม ไม่เป็นไร', [cancel]);
  const f = fixture({ dialogs: [prompt] });
  assert.equal(f.dismiss(), true);
  prompt.visible = false;
  assert.equal(f.dismiss(), false);
  prompt.visible = true;
  assert.equal(f.dismiss(), true);
  assert.equal(cancel.clicks, 2);
});

test('an uncertain click is not retried while the same dialog remains open', () => {
  const cancel = button('No thanks');
  const prompt = dialog('Save this card?', [cancel]);
  const f = fixture({ dialogs: [prompt], clickObserved: false });
  assert.equal(f.dismiss(), false);
  assert.equal(f.dismiss(), false);
  assert.equal(cancel.clicks, 1);
  assert.equal(f.logs.length, 0);
});

test('ambiguous save dialogs are not clicked', () => {
  const first = button('No thanks');
  const second = button('No thanks');
  const f = fixture({ dialogs: [dialog('Save this card?', [first]), dialog('Save address?', [second])] });
  assert.equal(f.dismiss(), false);
  assert.equal(first.clicks + second.clicks, 0);
});

test('a burst of DOM mutations is coalesced into one scheduled scan', () => {
  const f = fixture();
  f.install();
  assert.equal(f.queryCount, 1);
  for (let index = 0; index < 1000; index++) f.mutate();
  assert.equal(f.scheduledCount, 1);
  assert.equal(f.queryCount, 1);
  f.flush();
  assert.equal(f.queryCount, 2);
});
