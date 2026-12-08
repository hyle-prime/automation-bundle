'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function main() {
  const candidates = ['chromium-1228', 'chromium-1208'].map(version =>
    path.join(process.env.LOCALAPPDATA, 'ms-playwright', version, 'chrome-win64', 'chrome.exe'));
  const chromePath = process.env.SAF_CANARY_CHROME || candidates.find(file => fs.existsSync(file));
  assert.ok(chromePath, 'An isolated Chromium test binary is required');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'saf-batch-canary-'));
  const extension = path.join(root, 'extension');
  fs.mkdirSync(extension);
  for (const file of ['plus-checkout-shared.js', 'plus-checkout-background.js', 'graded-checkout-background.js',
    'plus-checkout-content.js', 'multi-tab-f8-background.js', 'background.js', 'billing-trusted-input.js',
    'timing-config.js', 'timing-utils.js', 'billing-trusted-client.js', 'content.js', 'page-bridge.js', 'iframe-filler.js']) {
    fs.copyFileSync(path.join(__dirname, '..', file), path.join(extension, file));
  }
  fs.writeFileSync(path.join(extension, 'manifest.json'), JSON.stringify({
    manifest_version: 3, name: 'Checkout batch fixture', version: '1.0',
    permissions: ['storage', 'tabs', 'scripting', 'alarms', 'webNavigation', 'nativeMessaging'],
    host_permissions: ['https://chatgpt.com/*'],
    background: { service_worker: 'worker.js' },
    content_scripts: [{ matches: ['https://chatgpt.com/*'],
      js: ['timing-config.js', 'timing-utils.js', 'billing-trusted-client.js', 'content.js', 'fixture-accept.js'], run_at: 'document_idle' }]
  }));
  fs.writeFileSync(path.join(extension, 'worker.js'), `
    self.__SAF_ENABLE_TEST_HOOKS__ = true;
    self.reports = []; self.fixtureAccepted = [];
    const originalSend = chrome.runtime.sendMessage;
    chrome.runtime.sendMessage = (message,...args) => {
      if(message.action==='STATUS_UPDATE') self.reports.push({text:message.text,type:message.type});
      return originalSend(message,...args);
    };
    chrome.runtime.sendNativeMessage = (_host,message,callback) => {
      if(message.action==='consumeUzbekistan') callback({ok:true,country:'Thailand',countryValue:'Thailand',
        billingText:'Test User\\nBangkok\\nBangkok\\n1 Test Road\\nUnit 2\\n10100',remainingLines:7,remainingEntries:1});
      else callback({ok:true,code:'saved',identifier:message.identifier||''});
    };
    importScripts('background.js');
    self.batch = self.__SAF_TEST_HOOKS__.MULTI_TAB_F8_BACKGROUND;
    chrome.runtime.onMessage.addListener((message,sender,reply)=>{
      if(message.action!=='FIXTURE_F8_ACCEPTED')return false;
      self.fixtureAccepted.push({tabId:sender.tab.id,at:Date.now(),sessionId:message.sessionId});
      reply({ok:true});return false;
    });
  `);
  // The real background/native handoff runs, but checkout execution is replaced
  // in the isolated content world. No card import, fill, submit or real request.
  fs.writeFileSync(path.join(extension, 'fixture-accept.js'), `
    if(location.pathname.includes('/checkout/')){
      window.__safRunAutoFill=(_billing,_cards,_config,sessionId)=>{
        if(window.__stripeAutoFillRunning)return 'already-running';
        window.__stripeAutoFillRunning=true;
        window.__safAutoFillSessionId=sessionId;
        chrome.runtime.sendMessage({action:'FIXTURE_F8_ACCEPTED',sessionId});
        if(location.pathname.endsWith('_one'))setTimeout(()=>location.href='https://chatgpt.com/payments/success?fixture=1',17000);
        if(location.pathname.endsWith('_two'))setTimeout(()=>document.body.innerHTML=
          '<form><h2>ไม่สามารถใช้ข้อเสนอนี้ได้</h2><p>คุณยังสมัครใช้งานได้โดยไม่ใช้ข้อเสนอนี้ ตรวจสอบราคาปกติก่อนสมัครใช้งาน</p><button type="submit">ตรวจสอบราคา</button></form>',8000);
        return 'started';
      };
    }
  `);
  const profile = path.join(root, 'profile');
  const child = spawn(chromePath, ['--headless=new','--disable-gpu','--no-first-run',
    '--disable-background-networking','--disable-default-apps','--remote-debugging-port=0',
    '--user-data-dir=' + profile, '--disable-extensions-except=' + extension, '--load-extension=' + extension,
    'about:blank'], { windowsHide: true, stdio: 'ignore' });
  let exited = false, socket, nextId = 1, firstOffer = true, loadedPricing = 0, failedNavigations = 0;
  const exitedPromise = new Promise(resolve => child.once('exit', () => { exited = true; resolve(); }));
  const pending = new Map(), sessions = new Map(), failures = [], browserLogs = [];
  child.on('error', error => failures.push(error));
  function send(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('CDP timeout: ' + method)); }, 10000);
      pending.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
  async function evaluate(sessionId, expression) {
    const response = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
    if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text);
    return response.result?.value;
  }
  async function onEvent(message) {
    if (message.method === 'Target.attachedToTarget') {
      const { sessionId, targetInfo } = message.params;
      sessions.set(targetInfo.targetId, { sessionId, type: targetInfo.type, url: targetInfo.url });
      if (targetInfo.type === 'page') {
        await send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] }, sessionId);
      }
      await send('Runtime.enable', {}, sessionId);
      await send('Runtime.runIfWaitingForDebugger', {}, sessionId);
    }
    if (message.method === 'Runtime.consoleAPICalled') {
      browserLogs.push(message.params.args.map(arg => arg.value || arg.description || '').join(' ').slice(0, 250));
    }
    if (message.method !== 'Fetch.requestPaused') return;
    const { requestId, request, resourceType } = message.params;
    const sessionId = message.sessionId;
    if (resourceType !== 'Document' || !request.url.startsWith('https://chatgpt.com/')) {
      return send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, sessionId);
    }
    const url = new URL(request.url);
    if (url.pathname === '/fixture-error') {
      failedNavigations++;
      return send('Fetch.failRequest', { requestId, errorReason: 'Failed' }, sessionId);
    }
    const html = '<!doctype html><meta charset="utf-8"><title>Fixture checkout</title>' +
      '<p>Checkout fixture ready</p><button type="submit" aria-busy="false" aria-label="สมัครใช้งาน"><span>สมัครใช้งาน</span></button>';
    await send('Fetch.fulfillRequest', { requestId, responseCode: 200,
      responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
      body: Buffer.from(html).toString('base64') }, sessionId);
  }
  try {
    const portFile = path.join(profile, 'DevToolsActivePort');
    const bootDeadline = Date.now() + 15000;
    while (!fs.existsSync(portFile)) {
      if (exited || Date.now() > bootDeadline || failures.length) throw failures[0] || new Error('Chromium did not start');
      await delay(50);
    }
    const [port, browserPath] = fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/);
    socket = new WebSocket('ws://127.0.0.1:' + port + browserPath);
    socket.addEventListener('message', event => {
      const message = JSON.parse(String(event.data));
      if (message.id) {
        const handler = pending.get(message.id);
        if (!handler) return;
        clearTimeout(handler.timer); pending.delete(message.id);
        message.error ? handler.reject(new Error(message.error.message)) : handler.resolve(message.result || {});
      } else onEvent(message).catch(error => failures.push(error));
    });
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', reject, { once: true });
    });
    await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true,
      filter: [{ type: 'page', exclude: false }, { type: 'service_worker', exclude: false }] });
    let worker;
    const deadline = Date.now() + 45000;
    while (!worker && Date.now() < deadline) {
      const targets = (await send('Target.getTargets')).targetInfos;
      const found = targets.find(item => item.type === 'service_worker' && item.url.endsWith('/worker.js'));
      if (found) {
        if (!sessions.has(found.targetId)) {
          const attached = await send('Target.attachToTarget', { targetId: found.targetId, flatten: true });
          sessions.set(found.targetId, { sessionId: attached.sessionId, type: found.type, url: found.url });
        }
        worker = sessions.get(found.targetId).sessionId;
      } else await delay(100);
    }
    assert.ok(worker, 'Fixture extension service worker did not load');
    while (await evaluate(worker, 'typeof self.batch') !== 'object' && Date.now() < deadline) await delay(100);
    assert.equal(await evaluate(worker, 'typeof self.batch'), 'object',
      JSON.stringify(await evaluate(worker, '({href:self.location.href,chromeKeys:Object.keys(chrome)})')));
    for(const name of ['one','two','three']){
      await send('Target.createTarget', { url: 'https://chatgpt.com/checkout/openai_llc/cs_live_fixture_'+name });
    }
    let initialId;
    while (!initialId && Date.now() < deadline) {
      initialId = await evaluate(worker, 'chrome.tabs.query({url:"https://chatgpt.com/*"}).then(tabs=>tabs.length===3?tabs[0]?.id:null)');
      if (!initialId) await delay(50);
    }
    assert.ok(initialId);
    while (!await evaluate(worker, 'chrome.tabs.query({url:"https://chatgpt.com/*"}).then(tabs=>tabs.every(tab=>tab.status==="complete"))')
      && Date.now() < deadline) await delay(50);
    assert.equal((await evaluate(worker, 'batch.start({id:' + initialId + '})')).ok, true);
    let state, reports;
    do {
      if (failures.length) throw failures[0];
      await delay(250);
      state = await evaluate(worker, 'batch.getActive()');
      reports = await evaluate(worker, 'self.reports');
    } while (state && Date.now() < deadline);
    const diagnostics = [];
    if (state) for (const item of sessions.values()) {
      if (item.type !== 'page') continue;
      try { diagnostics.push(await evaluate(item.sessionId, '({href:location.href,ready:document.readyState,text:document.body?.innerText,loaded:window.__SAF_PLUS_CHECKOUT_CONTENT_LOADED__})')); }
      catch (_) {}
    }
    assert.equal(state, null, JSON.stringify({ state, reports, loadedPricing, browserLogs, diagnostics }));
    const tabs = await evaluate(worker, 'chrome.tabs.query({}).then(tabs=>tabs.map(({id,url,status})=>({id,url,status})))');
    const accepts = await evaluate(worker, 'self.fixtureAccepted');
    assert.equal(new Set(accepts.map(item=>item.tabId)).size,3,JSON.stringify({accepts,reports}));
    const owned = tabs.filter(tab=>tab.url.startsWith('https://chatgpt.com/'));
    assert.equal(owned.length,1,JSON.stringify({tabs,reports}));
    assert.ok(owned[0].url.startsWith('https://chatgpt.com/payments/success?'));
    assert.ok(reports.some(report=>/đã nhận Ctrl\+Shift\+F8/.test(report.text)));
    assert.ok(reports.some(report=>/Đã đóng tab/.test(report.text)));
    assert.ok(reports.some(report=>/thành công/.test(report.text)&&report.type==='done'));
    console.log('PASS real background in isolated Chromium: three cs_live tabs accept F8, offer tab closes, success tab is retained; native/card execution is mocked');
  } finally {
    // Let this isolated browser release its profile handles before removal.
    if (!exited && socket?.readyState === 1) {
      try { await send('Browser.close'); } catch (_) {}
      await Promise.race([exitedPromise, delay(3000)]);
    }
    socket?.close();
    for (const handler of pending.values()) clearTimeout(handler.timer);
    if (!exited) child.kill();
    await Promise.race([exitedPromise, delay(3000)]);
    const resolved = path.resolve(root);
    if (exited && path.dirname(resolved) === path.resolve(os.tmpdir()) && path.basename(resolved).startsWith('saf-batch-canary-')) {
      await fs.promises.rm(resolved, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
