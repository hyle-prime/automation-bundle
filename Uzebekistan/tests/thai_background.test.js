'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const source = fs.readFileSync(require.resolve('../background.js'), 'utf8');
function realFunction(name) {
  const start = source.indexOf('async function ' + name + '(');
  const end = source.indexOf('\nasync function ', start + 20);
  assert.ok(start >= 0 && end > start);
  return source.slice(start, end);
}
function record(id, extra = {}) {
  return { requestId: id, recordId: id, country: 'Thailand', region: 'Bangkok',
    billingText: ['Name ' + id, 'Province', 'City', 'Road', 'Unit', '10110'].join('\n'),
    remainingEntries: 10, ...extra };
}
function harness({ client = {}, manual = record('manual'), set = async () => {} } = {}) {
  const calls = { manual: 0, statuses: [], badges: [] };
  const context = vm.createContext({
    THAI_ADDRESS_CLIENT: client,
    STORAGE_FIELDS: [],
    chrome: {
      storage: { local: { get: async () => ({ country: 'another tab', billingText: 'another address' }), set } },
      runtime: { sendMessage: async () => {} }
    },
    consumeUzbekistanViaNativeHost: async () => { calls.manual++; return manual; },
    getConfigFromData: () => ({ cardDelay: 2, delayMinMs: 2, delayMaxMs: 3, typingDelayMinMs: 4, typingDelayMaxMs: 5 }),
    getImportErrorMessage: error => error.message,
    sendStatus: async (...args) => { calls.statuses.push(args); },
    setActionBadge: async (...args) => { calls.badges.push(args); }
  });
  vm.runInContext(realFunction('runImportUzbekistanData'), context);
  return { context, calls, run: options => context.runImportUzbekistanData(options) };
}
test('background preserves each tab result when the shared settings contain another address', async () => {
  const requests = [];
  const h = harness({ client: {
    initialForTab: async id => record('tab-' + id),
    nextForTab: async (...args) => { requests.push(args); return record('next-' + args[0]); }
  } });
  const results = await Promise.all([h.run({ tabId: 11 }), h.run({ tabId: 12, sessionId: 'run-12', index: 2 })]);
  assert.equal(results[0].billingText, record('tab-11').billingText);
  assert.equal(results[1].billingText, record('next-12').billingText);
  assert.deepEqual(requests, [[12, 'run-12', 2]]);
  assert.equal(h.calls.manual, 0);
});
test('background refuses a pending tab without allocating a manual replacement', async () => {
  const h = harness({ client: { initialForTab: async () => { throw new Error('pending allocation'); } } });
  const result = await h.run({ tabId: 11 });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'pending allocation');
  assert.equal(h.calls.manual, 0);
});
test('background acknowledges a manual allocation only after settings are saved', async () => {
  let release, entered, acknowledgements = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  const h = harness({
    manual: record('manual', { manualRequestKey: 'manual-key' }),
    set: async () => { entered(); await gate; },
    client: { finishManualImport: async result => { assert.equal(result.requestId, 'manual'); acknowledgements++; } }
  });
  const pending = h.run({});
  await started;
  assert.equal(acknowledgements, 0);
  release();
  assert.equal((await pending).ok, true);
  assert.equal(acknowledgements, 1);
});
test('background retains manual recovery state when saving settings fails', async () => {
  let acknowledgements = 0;
  const h = harness({
    manual: record('manual', { manualRequestKey: 'manual-key' }),
    set: async () => { throw new Error('storage unavailable'); },
    client: { finishManualImport: async () => { acknowledgements++; } }
  });
  assert.equal((await h.run({})).ok, false);
  assert.equal(acknowledgements, 0);
});
test('checkout runtime preserves the tab and run identity without duplicating progress messages', async () => {
  const requests = [];
  const h = harness({ client: { prepareTab: async (tabId, runId) => {
    requests.push({ tabId, runId }); return record(runId + '-' + tabId);
  } } });
  const start = source.indexOf('globalThis.__SAF_THAI_ADDRESS_RUNTIME__ =');
  const end = source.indexOf('\nconst DUPLICATE_HOTKEY_WINDOW_MS', start);
  vm.runInContext(source.slice(start, end), h.context);
  const result = await h.context.__SAF_THAI_ADDRESS_RUNTIME__.prepareTab(19, 'run');
  assert.equal(result.recordId, 'run-19');
  assert.deepEqual(requests, [{ tabId: 19, runId: 'run' }]);
  assert.equal(h.calls.statuses.length, 0);
});
