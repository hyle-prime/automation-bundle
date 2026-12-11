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
      js: ['fixture-init.js', 'timing-config.js', 'timing-utils.js', 'billing-trusted-client.js', 'content.js', 'fixture-accept.js'], run_at: 'document_idle' }]
  }));
  fs.writeFileSync(path.join(extension, 'fixture-init.js'), 'self.__SAF_ENABLE_TEST_HOOKS__=true;');
  fs.writeFileSync(path.join(extension, 'worker.js'), `
    self.__SAF_ENABLE_TEST_HOOKS__ = true;
    self.reports = []; self.fixtureAccepted = []; self.fixtureAddressReady = [];
    self.activations = []; self.activationEvents = [];
    const originalUpdate = chrome.tabs.update.bind(chrome.tabs);
    chrome.tabs.update = (id, changes) => {
      if (changes.active) { self.activations.push(id); self.activationEvents.push({id,at:Date.now()}); }
      return originalUpdate(id, changes);
    };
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
      if(!['FIXTURE_F8_ACCEPTED','FIXTURE_ADDRESS_READY'].includes(message.action))return false;
      const list=message.action==='FIXTURE_F8_ACCEPTED'?self.fixtureAccepted:self.fixtureAddressReady;
      list.push({tabId:sender.tab.id,at:Date.now(),sessionId:message.sessionId});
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
        setTimeout(()=>{
          const postal=document.querySelector('#billingPostalCode'),province=document.querySelector('#billingAdministrativeArea');
          postal.value='10100';province.value='Bangkok';
          const postalCodeVerified=postal.value==='10100',provinceVerified=province.value==='Bangkok';
          window.__safMultiF8AddressCheckpoint={sessionId,postalCodeVerified,provinceVerified};
          chrome.runtime.sendMessage({action:'FIXTURE_ADDRESS_READY',sessionId});
          chrome.runtime.sendMessage({action:'SAF_MULTI_F8_ADDRESS_READY',
            sessionId,postalCodeVerified,provinceVerified});
        },location.pathname.endsWith('_one')?8000:4000);
        chrome.runtime.sendMessage({action:'FIXTURE_F8_ACCEPTED',sessionId});
        if(location.pathname.endsWith('_one'))setTimeout(()=>location.href='https://chatgpt.com/payments/success?fixture=1',26000);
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
      sessions.get(targetInfo.targetId).ready = true;
    }
    if (message.method === 'Runtime.consoleAPICalled') {
      browserLogs.push(message.params.args.map(arg => arg.value || arg.description || '').join(' ').slice(0, 250));
    }
    if (message.method === 'Runtime.exceptionThrown') {
      browserLogs.push(message.params.exceptionDetails.exception?.description || message.params.exceptionDetails.text);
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
      '<input id="billingPostalCode" aria-label="Postal code"><select id="billingAdministrativeArea" aria-label="จังหวัด">'
      + '<option value="">Select</option><option value="Bangkok">Bangkok</option></select>' +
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
      const marker = 'about:blank#handoff-fixture-' + name;
      const target = await send('Target.createTarget', { url: marker });
      while (!sessions.get(target.targetId)?.ready && Date.now() < deadline) await delay(50);
      assert.ok(sessions.get(target.targetId)?.ready, 'interception must precede navigation');
      const id = await evaluate(worker, 'chrome.tabs.query({}).then(tabs=>tabs.find(tab=>tab.url==='
        + JSON.stringify(marker) + ')?.id)');
      await evaluate(worker, 'chrome.tabs.update(' + id + ',{url:'
        + JSON.stringify('https://chatgpt.com/checkout/openai_llc/cs_live_fixture_' + name) + '})');
    }
    let initialId;
    while (!initialId && Date.now() < deadline) {
      initialId = await evaluate(worker, 'chrome.tabs.query({url:"https://chatgpt.com/*"}).then(tabs=>tabs.length===3?tabs[0]?.id:null)');
      if (!initialId) await delay(50);
    }
    assert.ok(initialId);
    while (!await evaluate(worker, 'chrome.tabs.query({url:"https://chatgpt.com/*"}).then(tabs=>tabs.every(tab=>tab.status==="complete"))')
      && Date.now() < deadline) await delay(50);
    const speedProbe = await evaluate(worker, `chrome.scripting.executeScript({target:{tabId:${initialId}},func:()=>{
      const normal=StripeAutofillTiming.getFieldTiming('fullName',{});
      const config=__SAF_TEST_HOOKS__.accelerateTypingConfig({typingDelayMinMs:90,typingDelayMaxMs:150},2);
      const faster=StripeAutofillTiming.getFieldTiming('fullName',config);
      return {normal,faster,config};
    }}).then(results=>results[0].result)`);
    assert.equal(speedProbe.config.typingSpeedMultiplier, 2);
    assert.equal(speedProbe.config.typingDelayMinMs, 45);
    assert.equal(speedProbe.config.typingDelayMaxMs, 75);
    for (const key of ['typingMinMs','typingMaxMs','transitionMinMs','transitionMaxMs']) {
      assert.equal(speedProbe.faster[key], Math.round(speedProbe.normal[key] / 2), key);
    }
    assert.equal((await evaluate(worker, 'batch.start({id:' + initialId + '})')).ok, true);
    assert.ok(await evaluate(worker, 'chrome.tabs.query({url:"https://chatgpt.com/*"}).then(tabs=>tabs.every(tab=>tab.autoDiscardable===false))'));
    while (await evaluate(worker, 'self.fixtureAccepted.length') < 2 && Date.now() < deadline) await delay(100);
    const interrupted = await evaluate(worker, 'batch.getActive()');
    const acceptedFirst = await evaluate(worker, 'self.fixtureAccepted[0]');
    assert.ok(interrupted, JSON.stringify({ accepted: await evaluate(worker, 'self.fixtureAccepted'),
      addresses: await evaluate(worker, 'self.fixtureAddressReady'), reports: await evaluate(worker, 'self.reports'), browserLogs }));
    assert.ok(interrupted.initializingTabId && interrupted.initializingTabId !== acceptedFirst.tabId);
    const token = '11111111-1111-4111-8111-111111111111';
    const submitSignal = action => evaluate(worker, `chrome.scripting.executeScript({target:{tabId:${acceptedFirst.tabId}},
      func:async(action,sessionId,token)=>chrome.runtime.sendMessage({action,sessionId,token,status:'error'}),
      args:${JSON.stringify([action, acceptedFirst.sessionId, token])}}).then(results=>results[0].result)`);
    assert.equal((await submitSignal('SAF_MULTI_F8_SUBMIT_READY')).granted, true);
    await submitSignal('SAF_MULTI_F8_SUBMIT_DISPATCHED');
    assert.equal(await evaluate(worker, 'chrome.tabs.get(' + acceptedFirst.tabId + ').then(tab=>tab.active)'), true);
    assert.equal(await evaluate(worker, 'self.fixtureAccepted.length'), 2);
    await submitSignal('SAF_MULTI_F8_SUBMIT_RESULT');
    assert.equal(await evaluate(worker, 'chrome.tabs.get(' + interrupted.initializingTabId + ').then(tab=>tab.active)'), true,
      'failed submit returns focus to unfinished address filling');
    while (await evaluate(worker, 'self.fixtureAccepted.length') < 3 && Date.now() < deadline) await delay(100);
    const activationsBefore = await evaluate(worker, 'self.activations.length');
    for (let i = 0; i < 3; i++) await evaluate(worker, 'batch.resume()');
    assert.equal(await evaluate(worker, 'self.activations.length'), activationsBefore, 'scans do not drive the independent rotation timer');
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
    const addresses = await evaluate(worker, 'self.fixtureAddressReady');
    assert.equal(new Set(accepts.map(item=>item.tabId)).size,3,JSON.stringify({accepts,reports}));
    assert.equal(addresses.length, 3);
    for (let i = 1; i < accepts.length; i++) {
      const previousAddress = addresses.find(item => item.tabId === accepts[i - 1].tabId);
      assert.ok(previousAddress && accepts[i].at >= previousAddress.at, JSON.stringify({ accepts, addresses }));
    }
    const activationEvents = await evaluate(worker, 'self.activationEvents');
    const addressFinishedAt = Math.max(...addresses.map(item => item.at));
    const idleRotations = activationEvents.filter(item => item.at > addressFinishedAt + 500
      && item.at < accepts[0].at + 25000);
    assert.ok(idleRotations.length >= 2, 'initialized tabs rotate while waiting: ' + JSON.stringify(activationEvents));
    for (let i = 1; i < idleRotations.length; i++) {
      assert.ok(idleRotations[i].at - idleRotations[i - 1].at >= 850, 'rotation must not become a rapid loop');
    }
    const owned = tabs.filter(tab=>tab.url.startsWith('https://chatgpt.com/'));
    assert.equal(owned.length,1,JSON.stringify({tabs,reports}));
    assert.ok(owned[0].url.startsWith('https://chatgpt.com/payments/success?'));
    assert.ok(reports.some(report=>/đã nhận Ctrl\+Shift\+F8/.test(report.text)));
    assert.ok(reports.some(report=>/Đã đóng tab/.test(report.text)));
    assert.ok(reports.some(report=>/thành công/.test(report.text)&&report.type==='done'));
    assert.equal(await evaluate(worker, 'chrome.tabs.get(' + owned[0].id + ').then(tab=>tab.autoDiscardable)'), true);

    const marker = 'about:blank#readiness-fixture';
    const target = await send('Target.createTarget', { url: marker });
    const readyDeadline = Date.now() + 10000;
    while (!sessions.get(target.targetId)?.ready && Date.now() < readyDeadline) await delay(50);
    assert.ok(sessions.get(target.targetId)?.ready);
    const probeId = await evaluate(worker, 'chrome.tabs.query({}).then(tabs=>tabs.find(tab=>tab.url==='
      + JSON.stringify(marker) + ')?.id)');
    await evaluate(worker, 'chrome.tabs.update(' + owned[0].id + ',{active:true})');
    await evaluate(worker, 'chrome.tabs.update(' + probeId + ',{url:"https://chatgpt.com/checkout/openai_llc/cs_live_fixture_observer"})');
    while (!await evaluate(worker, 'chrome.scripting.executeScript({target:{tabId:' + probeId
      + '},func:()=>Boolean(globalThis.__SAF_TEST_HOOKS__)}).then(results=>results[0]?.result).catch(()=>false)')) {
      assert.ok(Date.now() < readyDeadline, 'background content hooks did not load');
      await delay(50);
    }
    const readiness = await evaluate(worker, `chrome.scripting.executeScript({target:{tabId:${probeId}},func:async()=>{
      const button=document.querySelector('button[type="submit"]');
      button.disabled=true;button.setAttribute('aria-busy','true');
      let clicks=0;button.addEventListener('click',()=>clicks++);
      const NativeObserver=globalThis.MutationObserver;let observers=0;
      globalThis.MutationObserver=class extends NativeObserver{
        constructor(callback){super(callback);observers++;}
        disconnect(){super.disconnect();observers--;}
      };
      try{
        const hidden=document.hidden;
        const pending=__SAF_TEST_HOOKS__.waitForReadySubmitButton(10000,200);
        button.disabled=false;button.setAttribute('aria-busy','false');
        const result=await pending;
        return {hidden,ready:result.ready,clicks,observers};
      }finally{globalThis.MutationObserver=NativeObserver;}
    }}).then(results=>results[0].result)`);
    assert.deepEqual(readiness, { hidden: true, ready: true, clicks: 0, observers: 0 });
    console.log('PASS isolated Chromium: 2x F8 timing, one-second idle rotation, background readiness, discard protection, '
      + 'address-gated handoffs, submit preemption/return and success/error cleanup; native/card execution is mocked');
  } finally {
    socket?.close();
    for (const handler of pending.values()) clearTimeout(handler.timer);
    if (!exited) child.kill();
    await Promise.race([exitedPromise, delay(3000)]);
    const resolved = path.resolve(root);
    if (exited && path.dirname(resolved) === path.resolve(os.tmpdir()) && path.basename(resolved).startsWith('saf-batch-canary-')) {
      fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
