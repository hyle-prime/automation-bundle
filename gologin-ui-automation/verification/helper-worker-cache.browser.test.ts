import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';

test('fresh installed extension worker exposes the new crash guard without opening a verification page', { timeout: 30000 }, async () => {
  const extension = resolve('extensions/chatgpt-login-helper');
  const manifest = JSON.parse(readFileSync(resolve(extension, 'manifest.json'), 'utf8'));
  // Pin the release independently so a stale package cannot validate itself.
  const expected = { version: '0.1.212', entry: 'noi-free-worker.js' };
  assert.deepEqual({ version: manifest.version, entry: manifest.background.service_worker }, expected);
  const context = await chromium.launchPersistentContext('', {
    executablePath: process.env.TRUSTED_INPUT_TEST_BROWSER
      || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    headless: true,
    ignoreDefaultArgs: ['--disable-extensions'],
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`]
  });
  try {
    const worker = context.serviceWorkers()[0]
      || await context.waitForEvent('serviceworker', { timeout: 10000 });
    assert.equal(new URL(worker.url()).pathname, '/' + expected.entry);
    const metadata = await worker.evaluate(`(async () => {
      const manifest = chrome.runtime.getManifest();
      const guardLoaded = typeof authorizeHelperPage === 'function';
      const protectedPage = guardLoaded ? await authorizeHelperPage({
        id: chrome.runtime.id, frameId: 0, tab: { id: 0 },
        url: 'https://chatgpt.com/students/2026/'
      }) : null;
      return {
        version: manifest.version,
        entry: manifest.background.service_worker,
        guardLoaded,
        trustedLoaded: typeof GlaTrustedInput === 'object',
        protectedPageRejected: protectedPage?.reason === 'helper_page_scope_rejected'
      };
    })()`);
    assert.deepEqual(metadata, {
      ...expected,
      guardLoaded: true, trustedLoaded: true, protectedPageRejected: true
    });
  } finally {
    await context.close();
  }
});
