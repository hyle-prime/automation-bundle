'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

async function main() {
  const source = fs.readFileSync(path.resolve(__dirname, '..', 'popup.js'), 'utf8');
  const start = source.slice(source.indexOf('async function startAutofill('), source.indexOf('async function getActiveTab('));
  const handlerStart = source.indexOf("document.addEventListener('keydown', (event) => {");
  const handlerEnd = source.indexOf('\n});', handlerStart) + 4;
  assert.ok(handlerStart >= 0 && handlerEnd > handlerStart);
  const handler = source.slice(handlerStart, handlerEnd);
  const messages = [];
  const elements = {};
  const context = vm.createContext({
    console,
    Date,
    MAX_CARDS_PER_START: 10,
    PROGRESS_KEY: '_progress',
    ACTIVE_STATUS_SESSION_KEY: '_session',
    document: { addEventListener(type, fn) { if (type === 'keydown') context.keydown = fn; } },
    chrome: {
      storage: { local: { async set() {}, async remove() {} } },
      runtime: { async sendMessage(message) { messages.push(message); return { ok: true }; } }
    },
    $(id) { return elements[id] || (elements[id] = { textContent: '', click() {} }); },
    getFieldDataFromForm() { return { country: 'Thailand', cardList: '' }; },
    getConfigFromForm() { return {}; },
    buildInitialProgress() { return {}; },
    renderCardProgress() {},
    appendStatusHistory: async () => {},
    setStatus() {},
    addLog() {},
    getActiveTab: async () => ({ id: 7, url: 'https://example.test/', windowId: 1 })
  });
  vm.runInContext(start + '\n' + handler + '\nglobalThis.testStart = startAutofill;', context);
  let prevented = false;
  context.keydown({
    repeat: false, ctrlKey: true, shiftKey: true, altKey: false,
    code: 'F8', key: 'F8', preventDefault() { prevented = true; }
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(prevented, true);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].action, 'SAF_START_FROM_POPUP');
  assert.equal(messages[0].captureCheckoutLink, true);
  assert.equal(messages[0].targetTabId, 7);
  await context.testStart();
  assert.equal(messages[1].captureCheckoutLink, false);
  console.log('PASS popup Ctrl+Shift+F8 requests capture; ordinary Start stays unchanged');
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
