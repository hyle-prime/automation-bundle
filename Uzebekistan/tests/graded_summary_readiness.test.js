'use strict';

// Offline only: evaluate the four named production functions, not the extension.
// Stop at nextTab: no navigation, follow-up workflow, timers or real storage.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '..', 'graded-checkout-background.js'), 'utf8');

function production(name, context) {
  const head = new RegExp('^( +)(?:async )?function ' + name + '\\(', 'm').exec(source);
  assert.ok(head, 'Missing production function: ' + name);
  const end = source.indexOf('\n' + head[1] + '}', head.index);
  assert.ok(end > head.index, 'Missing function end: ' + name);
  const body = source.slice(head.index, end + head[1].length + 2);
  return vm.runInContext('(' + body + ')', context, { timeout: 1000 });
}

function fixture() {
  const tab = { id: 11, url: 'https://fixture.invalid/summary', status: 'complete' };
  const run = { version: 2, id: 'fixture', tabId: tab.id, completed: [],
    state: 'WAIT_CHECKOUT', stepStartedAt: 1000, retryAt: 0 };
  const effects = { completions: 0, clicks: 0, created: 0 };
  const inspections = [];
  let cards = [];
  const nothing = async () => {};
  const context = vm.createContext({
    Date: { now: () => 1000 }, location: { href: tab.url },
    document: { readyState: 'complete', querySelectorAll(selector) {
      assert.equal(selector, '[data-testid="checkout-summary-column"] [data-checkout-part="summary-card"]');
      return cards;
    } },
    chrome: {
      tabs: { get: async () => ({ ...tab }), create: async () => { effects.created++; } },
      scripting: { executeScript: async ({ func, args }) => {
        const result = func(...args);
        inspections.push(result.state);
        return [{ frameId: 0, result }];
      } }
    },
    checkoutIdentity: () => ({ identifier: 'synthetic', url: tab.url }),
    isCsLiveCheckout: () => false,
    active: async () => true, bounded: task => task(), save: nothing,
    wake: nothing, tell: nothing, report: nothing, storage: { set: nothing },
    DONE_KEY_PREFIX: 'fixture-', RETRY_DELAY_MS: 5000, STEP_TIMEOUT_MS: 60000,
    TARGET_COUNT: 5, nextTab: async () => ({ code: 'fixture_boundary' })
  }, { codeGeneration: { strings: false, wasm: false } });
  context.inspectCheckoutSummary = production('inspectCheckoutSummary', context);
  context.checkLoadedPage = production('checkLoadedPage', context);
  const complete = production('complete', context);
  context.complete = (...args) => { effects.completions++; return complete(...args); };
  const pump = production('pump', context);

  async function render(present, options = {}) {
    Object.assign(tab, options);
    cards = present ? [{
      querySelectorAll(selector) { assert.equal(selector, '[role="alert"]'); return []; },
      click() { effects.clicks++; }
    }] : [];
    return pump(run);
  }
  function expectCounts(n) {
    assert.deepEqual(effects, { completions: n, clicks: 0, created: 0 });
    assert.equal(run.completed.length, n);
  }
  return { render, expectCounts, inspections,
    inspectWithoutIdentity: () => context.checkLoadedPage(run, tab, null) };
}

test('missing summary without alerts is not ready', async () => {
  const f = fixture();
  const result = await f.render(false);
  f.expectCounts(0);
  assert.equal(result.code, 'summary_not_ready');
  assert.deepEqual(f.inspections, ['summary_not_ready']);
});

test('one summary without alerts completes once', async () => {
  const f = fixture();
  await f.render(true);
  f.expectCounts(1);
  assert.deepEqual(f.inspections, ['ready']);
});

test('late summary completes only once it appears', async () => {
  const f = fixture();
  await f.render(false);
  f.expectCounts(0);
  await f.render(true);
  f.expectCounts(1);
  assert.deepEqual(f.inspections, ['summary_not_ready', 'ready']);
});

test('re-render after completion does not complete or click twice', async () => {
  const f = fixture();
  await f.render(true);
  f.expectCounts(1);
  await f.render(true);
  f.expectCounts(1);
  assert.deepEqual(f.inspections, ['ready']);
});

test('loading or pending navigation still prevents completion', async () => {
  for (const options of [{ status: 'loading' }, { pendingUrl: 'https://fixture.invalid/pending' }]) {
    const f = fixture();
    await f.render(true, options);
    f.expectCounts(0);
    assert.deepEqual(f.inspections, []);
  }
});

test('no summary without a checkout identity never reports ready', async () => {
  const f = fixture();
  assert.equal(await f.inspectWithoutIdentity(), null);
  f.expectCounts(0);
  assert.deepEqual(f.inspections, ['summary_not_ready']);
});
