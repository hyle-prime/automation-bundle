'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function createPopup(options = {}) {
  const storage = { ...options.storage };
  const calls = { messages: [], status: [] };
  const context = vm.createContext({
    __calls: calls,
    chrome: {
      storage: { local: {
        async get() {
          if (options.failRead) throw new Error('read unavailable');
          return { ...storage };
        },
        async set(values) {
          if (options.failWrite) throw new Error('write unavailable');
          Object.assign(storage, values);
        }
      } },
      tabs: {
        async query() { return [{ id: 7 }]; },
        async sendMessage(tabId, message) {
          calls.messages.push({ tabId, message, storageAtSend: { ...storage } });
          return options.stopResponse || { ok: true };
        }
      }
    }
  });
  const source = fs.readFileSync(path.resolve(__dirname, '..', 'popup.js'), 'utf8');
  // Exercise the actual Stop function; initialization and presentation use stubs.
  vm.runInContext(source.slice(0, source.indexOf("document.addEventListener('DOMContentLoaded'")) + `
    renderCardProgress = () => {};
    setStatus = (text) => __calls.status.push(text);
    addLog = () => {};
    appendStatusHistory = async () => {};
    globalThis.stopAutofillForTest = stopAutofill;
  `, context);
  return { storage, calls, stop: context.stopAutofillForTest };
}

async function testPopupPersistsStopBeforeSendingMessage() {
  for (const initialStorage of [
    { _activeStatusSessionId: 'popup-stop' },
    { _pendingCommand: { action: 'START_AUTOFILL', sessionId: 'popup-stop' } }
  ]) {
    const popup = createPopup({ storage: initialStorage });
    await popup.stop();
    assert.equal(popup.calls.messages.length, 1);
    const { message, storageAtSend } = popup.calls.messages[0];
    assert.equal(message.action, 'STOP_AUTOFILL');
    assert.equal(message.sessionId, 'popup-stop');
    assert.equal(storageAtSend._pendingCommand.action, 'STOP');
    assert.ok(storageAtSend['_autofillCancelledSession_popup-stop']);
    assert.equal(popup.calls.status.at(-1), 'Stopped');
  }
}

async function testPopupStillSendsStopWhenStorageFails() {
  for (const failRead of [false, true]) {
    const popup = createPopup({
      storage: { _activeStatusSessionId: 'popup-stop' },
      failRead,
      failWrite: true,
      stopResponse: { ok: false, reason: 'cancellation_persistence_failed' }
    });
    await popup.stop();
    assert.equal(popup.calls.messages.length, 1, 'storage failure must not suppress local STOP');
    assert.equal(popup.calls.messages[0].message.action, 'STOP_AUTOFILL');
    assert.match(popup.calls.status.at(-1), /Stop could not be saved/);
  }
}

async function main() {
  for (const test of [testPopupPersistsStopBeforeSendingMessage, testPopupStillSendsStopWhenStorageFails]) {
    await test();
    console.log(`PASS ${test.name}`);
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
