'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function fixture(response = { ok: true, code: 'started' }) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8');
  const start = source.indexOf('  function installHotkeyListener() {');
  const end = source.indexOf('  chrome.runtime.onMessage.addListener((msg', start);
  assert.ok(start >= 0 && end > start);
  const listeners = {};
  const rootListeners = {};
  const messages = [];
  const toasts = [];
  const window = {
    location: { href: 'https://chatgpt.com/' },
    addEventListener(type, handler) { listeners[type] = handler; }
  };
  const attributes = new Map();
  const root = {
    isConnected: true,
    getAttribute(name) { return attributes.get(name) || null; },
    setAttribute(name, value) { attributes.set(name, value); },
    addEventListener(type, handler) { rootListeners[type] = handler; },
    dispatchEvent(event) { rootListeners[event.type]?.(event); return true; }
  };
  const document = { title: 'ChatGPT', documentElement: root, addEventListener() {} };
  const context = vm.createContext({
    window, document, WeakSet, Date,
    Event: class Event { constructor(type) { this.type = type; } },
    setTimeout(callback) { callback(); return 1; },
    IMPORTING_TITLE_MARKER: '[IMPORTING]',
    IMPORT_OK_TITLE_MARKER: '[IMPORT OK]',
    IMPORT_ERROR_TITLE_MARKER: '[IMPORT ERROR]',
    setImportTitleMarker() {},
    showProfileToast(text, type) { toasts.push({ text, type }); },
    log() {},
    sendRuntimeMessageSafe: async message => { messages.push(message); return response; }
  });
  vm.runInContext(source.slice(start, end) + '\ninstallHotkeyListener();', context);
  const startAutoCreateRequest = (requestId) => {
    root.setAttribute('data-gla-auto-create-graded-request', requestId);
    root.dispatchEvent({ type: 'gla:auto-create-graded-request' });
    assert.ok(!root.getAttribute('data-gla-auto-create-graded-status'));
    root.setAttribute('data-gla-auto-create-graded-commit', requestId);
    root.dispatchEvent({ type: 'gla:auto-create-graded-commit' });
  };
  return {
    messages, toasts,
    key(type, code = 'Digit9', extra = {}) {
      const event = {
        type, code, key: code === 'Digit9' ? '(' : '7', ctrlKey: true, shiftKey: true,
        altKey: false, repeat: false, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {},
        ...extra
      };
      listeners[type](event);
    },
    async autoCreateRequest(requestId = '12345678-1234-1234-1234-123456789012') {
      startAutoCreateRequest(requestId);
      await new Promise(resolve => setImmediate(resolve));
      return {
        requestId: root.getAttribute('data-gla-auto-create-graded-result'),
        status: root.getAttribute('data-gla-auto-create-graded-status')
      };
    },
    startAutoCreateRequest,
    cancelAutoCreateRequest(requestId) {
      root.setAttribute('data-gla-auto-create-graded-cancel', requestId);
      root.dispatchEvent({ type: 'gla:auto-create-graded-cancel' });
    },
    autoCreateStatus() {
      return root.getAttribute('data-gla-auto-create-graded-status');
    }
  };
}

test('Ctrl+Shift+9 on keydown gives immediate feedback and sends one start', async () => {
  const f = fixture();
  f.key('keydown');
  f.key('keyup');
  await Promise.resolve();
  assert.equal(f.messages.filter(message => message.action === 'SAF_GRADED_START').length, 1);
  assert.ok(f.toasts.some(toast => /Ctrl\+Shift\+9/.test(toast.text)));
});

test('Ctrl+Shift+9 also works when only keyup reaches the page', async () => {
  const f = fixture();
  f.key('keyup');
  await Promise.resolve();
  assert.equal(f.messages.filter(message => message.action === 'SAF_GRADED_START').length, 1);
});

test('page request, commit and cancellation cannot initiate a privileged handoff', async () => {
  const f = fixture();
  await f.autoCreateRequest();
  f.cancelAutoCreateRequest('12345678-1234-1234-1234-123456789012');
  assert.ok(!f.autoCreateStatus());
  assert.equal(f.messages.length, 0);
});

test('Ctrl+Shift+5 sends one profile-wide multi-tab F8 start', async () => {
  const f = fixture();
  f.key('keydown', 'Digit5', { key: '%', keyCode: 53 });
  f.key('keyup', 'Digit5', { key: '%', keyCode: 53 });
  await Promise.resolve();
  assert.equal(f.messages.filter(message => message.action === 'SAF_MULTI_F8_START').length, 1);
  assert.ok(f.toasts.some(toast => /Ctrl\+Shift\+5/.test(toast.text)));
});

test('Ctrl+Shift+7 still requests the original import', async () => {
  const f = fixture();
  f.key('keydown', 'Digit7');
  await Promise.resolve();
  assert.equal(f.messages.filter(message => message.action === 'SAF_IMPORT_DATA').length, 1);
  assert.equal(f.messages.some(message => message.action === 'SAF_GRADED_START'), false);
});

test('Ctrl+Shift+8 shows the reason when its current tab is blocked', async () => {
  const f = fixture({ ok: false, code: 'graded_workflow_running', error: 'Quy trình Ctrl+Shift+9 đang chạy trong tab này.' });
  f.key('keydown', 'Digit8', { key: '*', keyCode: 56 });
  await Promise.resolve();
  assert.equal(f.messages[0].action, 'SAF_PLUS_CHECKOUT_FROM_SHORTCUT');
  assert.ok(f.toasts.some(toast => toast.type === 'error' && /Ctrl\+Shift\+9/.test(toast.text)));
});
