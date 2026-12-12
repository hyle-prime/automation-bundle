'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

test('popup exposes the five-tab checkout workflow', async () => {
  const root = path.join(__dirname, '..');
  const html = fs.readFileSync(path.join(root, 'popup.html'), 'utf8');
  const js = fs.readFileSync(path.join(root, 'popup.js'), 'utf8');
  assert.match(html, /id="btnGradedCheckout"/);
  assert.match(html, /Mở 5 tab checkout/);
  assert.match(js, /\$\('btnGradedCheckout'\)\.addEventListener\('click', startGradedCheckout\)/);
  const from = js.indexOf('async function startGradedCheckout() {');
  const to = js.indexOf('async function stopAutofill()', from);
  assert.ok(from >= 0 && to > from);
  const calls = [];
  const statuses = [];
  const context = vm.createContext({
    chrome: { runtime: { async sendMessage(message) { calls.push(message); return { ok: true }; } } },
    getActiveTab: async () => ({ id: 11, url: 'https://chatgpt.com/' }),
    setStatus: (text, type) => statuses.push({ text, type }),
    addLog() {}
  });
  vm.runInContext(js.slice(from, to) + '\nglobalThis.testStart = startGradedCheckout;', context);
  await context.testStart();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].action, 'SAF_GRADED_START');
  assert.equal(calls[0].targetTabId, 11);
  assert.equal(statuses.at(-1).type, 'running');
  assert.match(statuses.at(-1).text, /5 tab checkout.*thử lại/);
});

test('popup exposes the profile-wide Ctrl+Shift+5 workflow', () => {
  const root = path.join(__dirname, '..');
  const html = fs.readFileSync(path.join(root, 'popup.html'), 'utf8');
  const js = fs.readFileSync(path.join(root, 'popup.js'), 'utf8');
  assert.match(html, /id="btnMultiTabF8"/);
  assert.match(html, /Ctrl\+Shift\+5/);
  assert.match(js, /action:\s*'SAF_MULTI_F8_START'/);
  assert.match(js, /action:\s*'SAF_MULTI_F8_CANCEL'/);
});
