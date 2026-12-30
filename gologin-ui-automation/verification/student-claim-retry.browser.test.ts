import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { chromium, type Frame, type Page } from 'playwright';

const programId = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const verificationId = 'cccccccccccccccccccccccc';
const formUrl = `https://services.sheerid.com/verify/${programId}/?verificationId=${verificationId}`;
const claimUrl = 'https://chatgpt.com/students/claim';
const shell = (body: string) => `<!doctype html><html><head><meta charset="utf-8"></head><body>${body}</body></html>`;
const invoke = (surface: Page | Frame, operation: string, extra: object = {}) =>
  surface.evaluate(({ operation, extra }) => new Promise<any>(resolve => {
    const listener = (window as any).__studentFixtureListener;
    listener({ namespace: 'operator.student', operation, ...extra }, { id: 'helper' }, resolve);
  }), { operation, extra });

test('observed ChatGPT claim gate clicks once and exposes a fresh SheerID form in a browser fixture', async () => {
  const source = await readFile('extensions/chatgpt-login-helper/student_content.js', 'utf8');
  const browser = await chromium.launch({ headless: true,
    executablePath: process.env.STUDENT_TEST_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe' });
  try {
    const context = await browser.newContext();
    await context.addInitScript(`window.chrome = {runtime: {id: 'helper',onMessage: {addListener: fn => {window.__studentFixtureListener = fn;}}}};\n${source}`);
    const page = await context.newPage();
    let gateClicks = 0; let entryClicks = 0;
    const destination = `${claimUrl}?campaign=students_2026&students_entry_id=12345678-1234-1234-1234-123456789abc`;
    await page.exposeFunction('recordGateClick', () => { gateClicks++; });
    await page.exposeFunction('recordEntryClick', () => { entryClicks++; });
    await context.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin === 'https://services.sheerid.com') {
        return route.fulfill({ contentType: 'text/html', body: shell('<input id="sid-first-name">') });
      }
      if (url.origin === 'https://chatgpt.com') {
        if (url.pathname === '/students/2026/') {
          return route.fulfill({ contentType: 'text/html',body: shell(
            Array.from({ length: 3 }, () => `<a href="${destination}" target="_self">Claim free offer</a>`).join('') +
            '<script>document.querySelectorAll("a").forEach(a => a.addEventListener("click", () => window.recordEntryClick()));</script>'
          ) });
        }
        const body = url.searchParams.has('direct')
          ? `<iframe src="${formUrl}"></iframe>`
          : `<h1>We couldn’t verify your eligibility</h1>
            <button type="button">Try again</button>
            <a href="https://help.openai.com/" target="_blank">Contact support</a>
            <script>document.querySelector('button').addEventListener('click', () => {
              window.recordGateClick();
              document.body.innerHTML = '<iframe src="${formUrl}"></iframe>';
            });</script>`;
        return route.fulfill({ contentType: 'text/html', body: shell(body) });
      }
      return route.abort();
    });
    await page.goto('https://chatgpt.com/students/2026/');
    const entry = await invoke(page, 'entry');
    assert.equal(entry.result.clicked, true);
    await page.waitForURL(destination);
    assert.equal(entryClicks, 1, 'Equivalent landing anchors must lead to only one entry click');
    assert.equal((await invoke(page, 'entryRetry', { allowEntryRetry: true })).result.gateClicked, true);
    await page.waitForFunction(() => [...document.querySelectorAll('iframe')].length === 1);
    await invoke(page, 'entryRetry', { allowEntryRetry: true });
    assert.equal(gateClicks, 1);
    assert.equal(context.pages().length, 1, 'Contact support must not open a tab');
    const frame = await page.locator('iframe').elementHandle().then(el => el!.contentFrame());
    assert.ok(frame);
    await frame.locator('#sid-first-name').waitFor({ state: 'visible' });
    const response = await invoke(frame, 'probe', { verificationId, allowEntryRetry: false });
    assert.deepEqual(response.result, { ready: true, programId, verificationId });

    await page.goto(`${claimUrl}?direct=1`);
    assert.equal((await invoke(page, 'entryRetry', { allowEntryRetry: true })).result.waiting, true);
    const directFrame = await page.locator('iframe').elementHandle().then(el => el!.contentFrame());
    assert.ok(directFrame);
    await directFrame.locator('#sid-first-name').waitFor({ state: 'visible' });
    assert.equal((await invoke(directFrame, 'probe', { verificationId, allowEntryRetry: false })).result.ready, true);
    assert.equal(gateClicks, 1, 'Direct form must not trigger a retry');
  } finally { await browser.close(); }
});
