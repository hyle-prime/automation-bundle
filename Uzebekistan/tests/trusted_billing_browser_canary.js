'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const EXTENSION_DIR = path.resolve(__dirname, '..');

function resolveChromePath() {
  if (process.env.SAF_CANARY_CHROME) return process.env.SAF_CANARY_CHROME;
  const candidates = [];
  const playwrightRoot = path.join(process.env.LOCALAPPDATA || '', 'ms-playwright');
  if (fs.existsSync(playwrightRoot)) {
    const versions = fs.readdirSync(playwrightRoot)
      .filter((name) => /^chromium-\d+$/.test(name))
      .sort((left, right) => Number(right.split('-')[1]) - Number(left.split('-')[1]));
    for (const version of versions) {
      candidates.push(path.join(playwrightRoot, version, 'chrome-win64', 'chrome.exe'));
    }
  }
  candidates.push('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe');
  return candidates.find((candidate) => fs.existsSync(candidate)) || candidates.at(-1);
}

const CHROME_PATH = resolveChromePath();

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class CdpConnection {
  constructor(url) {
    this.url = url;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Set();
  }

  async open() {
    this.socket = new WebSocket(this.url);
    this.socket.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data));
      if (message.id) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        if (message.error) pending.reject(new Error(message.error.message || 'CDP command failed'));
        else pending.resolve(message.result || {});
        return;
      }
      for (const listener of this.listeners) listener(message);
    });
    await new Promise((resolve, reject) => {
      this.socket.addEventListener('open', resolve, { once: true });
      this.socket.addEventListener('error', reject, { once: true });
    });
  }

  send(method, params = {}, sessionId = null) {
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.send(JSON.stringify(payload));
    });
  }

  onEvent(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  close() {
    try { this.socket?.close(); } catch {}
  }
}

async function waitForFile(filePath, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) return;
    await wait(50);
  }
  throw new Error(`Timed out waiting for ${path.basename(filePath)}`);
}

async function attachAndFindHelper(connection, targetId) {
  const attached = await connection.send('Target.attachToTarget', { targetId, flatten: true });
  const sessionId = attached.sessionId;
  const contexts = new Map();
  const removeListener = connection.onEvent((message) => {
    if (message.sessionId === sessionId && message.method === 'Runtime.executionContextCreated') {
      contexts.set(message.params.context.id, message.params.context);
    }
  });
  await connection.send('Runtime.enable', {}, sessionId);
  await wait(250);
  for (const context of contexts.values()) {
    try {
      const response = await connection.send('Runtime.evaluate', {
        expression: 'typeof globalThis.StripeAutofillTrustedBilling',
        contextId: context.id,
        returnByValue: true
      }, sessionId);
      if (response.result?.value === 'object') {
        removeListener();
        return { sessionId, contextId: context.id };
      }
    } catch {}
  }
  removeListener();
  await connection.send('Target.detachFromTarget', { sessionId });
  throw new Error('Trusted billing client execution context was not found.');
}

async function readFixtureResult(connection, targetId) {
  const attached = await connection.send('Target.attachToTarget', { targetId, flatten: true });
  try {
    await connection.send('Runtime.enable', {}, attached.sessionId);
    const response = await connection.send('Runtime.evaluate', {
      expression: 'document.body.dataset.safTrustedResult || ""',
      returnByValue: true
    }, attached.sessionId);
    return String(response.result?.value || '');
  } finally {
    await connection.send('Target.detachFromTarget', { sessionId: attached.sessionId }).catch(() => {});
  }
}

async function main() {
  assert.equal(fs.existsSync(CHROME_PATH), true, `Chrome not found: ${CHROME_PATH}`);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'saf-trusted-billing-'));
  const server = http.createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(`<!doctype html><html><body>
      <label>City <input id="billingLocality" name="billingLocality" autocomplete="billing address-level2"></label>
      <label>Country <select id="billingCountry" name="billingCountry" autocomplete="billing country">
        <option value="" disabled>Select</option><option value="TH">Thailand</option><option value="VN">Vietnam</option>
      </select></label>
    </body></html>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const child = spawn(CHROME_PATH, [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--disable-default-apps',
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    `--disable-extensions-except=${EXTENSION_DIR}`,
    `--load-extension=${EXTENSION_DIR}`,
    'about:blank'
  ], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  let connection = null;
  try {
    const activePortFile = path.join(profileDir, 'DevToolsActivePort');
    await waitForFile(activePortFile);
    const [debugPort, browserPath] = fs.readFileSync(activePortFile, 'utf8').trim().split(/\r?\n/);
    connection = new CdpConnection(`ws://127.0.0.1:${debugPort}${browserPath}`);
    await connection.open();
    const target = await connection.send('Target.createTarget', {
      url: `http://127.0.0.1:${port}/fixture`
    });
    await wait(750);
    const helper = await attachAndFindHelper(connection, target.targetId);
    const startExpression = `(() => {
      const city = document.querySelector('#billingLocality');
      const country = document.querySelector('#billingCountry');
      const events = [];
      for (const type of ['keydown', 'beforeinput', 'input', 'keyup', 'change']) {
        city.addEventListener(type, (event) => events.push({ type, trusted: event.isTrusted }));
        country.addEventListener(type, (event) => events.push({ type: 'country:' + type, trusted: event.isTrusted }));
      }
      setTimeout(async () => {
        try {
          const api = globalThis.StripeAutofillTrustedBilling;
          const timing = { typingMinMs: 0, typingMaxMs: 0, transitionMinMs: 0, transitionMaxMs: 0 };
          const cityResult = await api.fill(city, 'Bangkok', 'city', timing, { deterministicTiming: true });
          const option = Array.from(country.options).find((item) => item.value === 'VN');
          const countryResult = await api.select(country, option, 'country', timing, { deterministicTiming: true });
          document.body.dataset.safTrustedResult = JSON.stringify({
            cityResult, countryResult, cityValue: city.value, countryValue: country.value, events
          });
        } catch (error) {
          document.body.dataset.safTrustedResult = JSON.stringify({ error: String(error && error.message || error) });
        }
      }, 500);
      return 'scheduled';
    })()`;
    const scheduled = await connection.send('Runtime.evaluate', {
      expression: startExpression,
      contextId: helper.contextId,
      returnByValue: true
    }, helper.sessionId);
    assert.equal(scheduled.result?.value, 'scheduled');
    await connection.send('Target.detachFromTarget', { sessionId: helper.sessionId });

    const deadline = Date.now() + 10000;
    let raw = '';
    while (!raw && Date.now() < deadline) {
      await wait(250);
      raw = await readFixtureResult(connection, target.targetId);
    }
    assert.ok(raw, 'Trusted billing canary did not complete.');
    const result = JSON.parse(raw);
    assert.equal(result.error, undefined, result.error);
    assert.equal(result.cityResult, true);
    assert.equal(result.countryResult, true);
    assert.equal(result.cityValue, 'Bangkok');
    assert.equal(result.countryValue, 'VN');
    const typingEvents = result.events.filter((event) => ['keydown', 'beforeinput', 'input', 'keyup'].includes(event.type));
    assert.ok(typingEvents.length > 0, 'No keyboard/input events were observed.');
    assert.equal(typingEvents.every((event) => event.trusted === true), true, JSON.stringify(result.events));
    const countryEvents = result.events.filter((event) => event.type.startsWith('country:'));
    assert.ok(countryEvents.length > 0, 'No country select events were observed.');
    assert.equal(countryEvents.every((event) => event.trusted === true), true, JSON.stringify(result.events));
    process.stdout.write(JSON.stringify({
      extensionLoaded: true,
      cityTrusted: true,
      countryTrusted: true,
      paymentFieldsPresent: false,
      submitPresent: false
    }));
  } finally {
    try { await connection?.send('Browser.close'); } catch {}
    connection?.close();
    await new Promise((resolve) => server.close(resolve));
    if (child.exitCode === null && !child.killed) child.kill();
    if (child.exitCode === null) {
      await Promise.race([
        new Promise((resolve) => child.once('exit', resolve)),
        wait(2000)
      ]);
    }
    if (fs.existsSync(profileDir)) {
      const resolvedTemp = fs.realpathSync(os.tmpdir());
      const resolvedProfile = fs.realpathSync(profileDir);
      if (
        resolvedProfile.startsWith(`${resolvedTemp}${path.sep}`)
        && path.basename(resolvedProfile).startsWith('saf-trusted-billing-')
      ) {
        for (let attempt = 0; attempt < 5; attempt += 1) {
          try {
            fs.rmSync(resolvedProfile, { recursive: true, force: true });
            break;
          } catch (error) {
            if (attempt === 4) break;
            await wait(200);
          }
        }
      }
    }
  }
}

main().catch((error) => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
