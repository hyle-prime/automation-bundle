'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

// Uses an isolated browser and the supplied DOM fixture; no checkout is opened.
async function main() {
  const chromePath = process.env.SAF_CANARY_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'saf-offer-canary-'));
  const child = spawn(chromePath, ['--headless=new', '--disable-gpu', '--no-first-run',
    '--disable-background-networking', '--disable-default-apps', '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`, 'about:blank'], { windowsHide: true, stdio: 'ignore' });
  let socket;
  let exited = false;
  let spawnError;
  child.on('error', error => { spawnError = error; });
  const exitPromise = new Promise(resolve => child.once('exit', () => { exited = true; resolve(); }));
  const pending = new Map();
  let nextId = 1;
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 10000);
    pending.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ id, method, params, sessionId }));
  });
  try {
    const activePort = path.join(profileDir, 'DevToolsActivePort');
    const deadline = Date.now() + 10000;
    while (!fs.existsSync(activePort)) {
      if (spawnError) throw spawnError;
      if (exited || Date.now() >= deadline) throw new Error('Isolated Chrome did not start');
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const [port, browserPath] = fs.readFileSync(activePort, 'utf8').trim().split(/\r?\n/);
    socket = new WebSocket(`ws://127.0.0.1:${port}${browserPath}`);
    socket.addEventListener('message', event => {
      const message = JSON.parse(String(event.data));
      const handler = pending.get(message.id);
      if (!handler) return;
      pending.delete(message.id);
      clearTimeout(handler.timer);
      if (message.error) handler.reject(new Error(message.error.message));
      else handler.resolve(message.result);
    });
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', reject, { once: true });
    });
    const target = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
    const evaluate = async expression => {
      const response = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
      if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text);
      return response.result.value;
    };
    await evaluate(`(() => {
      globalThis.__SAF_ENABLE_TEST_HOOKS__ = true;
      const storage = { get: async () => ({}), set: async () => {}, remove: async () => {} };
      globalThis.chrome = { runtime: { onMessage: { addListener() {} }, sendMessage: async () => ({ ok: true }) },
        storage: { local: storage } };
    })()`);
    for (const script of ['timing-config.js', 'timing-utils.js', 'content.js']) {
      await evaluate(fs.readFileSync(path.resolve(__dirname, '..', script), 'utf8'));
    }
    const result = await evaluate(`(async () => {
      const api = globalThis.__SAF_TEST_HOOKS__;
      const title = 'ไม่สามารถใช้ข้อเสนอนี้ได้';
      const description = 'คุณยังสมัครใช้งานได้โดยไม่ใช้ข้อเสนอนี้ ตรวจสอบราคาปกติก่อนสมัครใช้งาน';
      const fixture = '<div><form><div><h2>' + title + '</h2><div><p>' + description +
        '</p></div></div><div><button type="button">ย้อนกลับไปที่แพ็กเกจ</button>' +
        '<button type="submit">ตรวจสอบราคา</button></div></form></div>';
      document.body.innerHTML = '<form><h2>' + title + '</h2></form>';
      const titleOnlyIgnored = api.findOfferUnavailableDialog() === null;
      document.body.innerHTML = fixture;
      const found = api.findOfferUnavailableDialog();
      document.querySelector('form').style.display = 'none';
      const hiddenIgnored = api.findOfferUnavailableDialog() === null;
      document.body.innerHTML = '';
      api.startSubmitMonitoring(77);
      const waiting = api.waitForSubmitResult(5000);
      document.body.innerHTML = fixture;
      const observed = await waiting;
      let clicks = 0;
      document.querySelector('form').addEventListener('submit', e => { e.preventDefault(); clicks += 1; });
      for (const button of document.querySelectorAll('button')) button.addEventListener('click', () => { clicks += 1; });
      api.prepareSubmitCycleForTest(78);
      const blocked = await api.clickSubmit({}, 78);
      document.body.innerHTML = '<div class="min-h-[44px] w-full"><div><button type="submit" form="_dynamic_"' +
        ' aria-busy="false" aria-label="สมัครใช้งาน"><span>สมัครใช้งาน</span></button></div></div>';
      const subscribe = document.querySelector('button');
      subscribe.addEventListener('click', () => { clicks += 1; });
      const subscribeReady = api.findReadySubscriptionButton() === subscribe;
      subscribe.setAttribute('aria-busy', 'true');
      const busyRejected = api.findReadySubscriptionButton() === null;
      return { titleOnlyIgnored, hiddenIgnored, message: found?.message, observed, blocked,
        subscribeReady, busyRejected, clicks };
    })()`);
    assert.equal(result.titleOnlyIgnored, true);
    assert.equal(result.hiddenIgnored, true);
    assert.equal(result.observed.message, result.message);
    assert.equal(result.observed.code, 'offer_unavailable');
    assert.equal(result.observed.status, 'error');
    assert.equal(result.observed.stopRun, true);
    assert.equal(result.blocked.reason, 'offer_unavailable');
    assert.equal(result.subscribeReady, true);
    assert.equal(result.busyRejected, true);
    assert.equal(result.clicks, 0);
    console.log('PASS real Chromium DOM: offer dialog and ready สมัครใช้งาน button detected without clicks');
  } finally {
    socket?.close();
    for (const handler of pending.values()) clearTimeout(handler.timer);
    if (!exited) child.kill();
    await Promise.race([exitPromise, new Promise(resolve => setTimeout(resolve, 3000))]);
    const resolved = path.resolve(profileDir);
    if (exited && path.dirname(resolved) === path.resolve(os.tmpdir()) && path.basename(resolved).startsWith('saf-offer-canary-')) {
      fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
