'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function main() {
  const pricingErrorMode = process.env.SAF_CANARY_PRICING_ERROR === '1';
  const candidates = ['chromium-1228', 'chromium-1208'].map(version =>
    path.join(process.env.LOCALAPPDATA, 'ms-playwright', version, 'chrome-win64', 'chrome.exe'));
  const chromePath = process.env.SAF_CANARY_CHROME || candidates.find(file => fs.existsSync(file));
  assert.ok(chromePath, 'An isolated Chromium test binary is required');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'saf-batch-canary-'));
  const extension = path.join(root, 'extension');
  fs.mkdirSync(extension);
  for (const file of ['plus-checkout-shared.js', 'plus-checkout-background.js', 'graded-checkout-background.js', 'plus-checkout-content.js']) {
    fs.copyFileSync(path.join(__dirname, '..', file), path.join(extension, file));
  }
  fs.writeFileSync(path.join(extension, 'manifest.json'), JSON.stringify({
    manifest_version: 3, name: 'Checkout batch fixture', version: '1.0',
    permissions: ['storage', 'tabs', 'scripting', 'alarms', 'webNavigation'],
    host_permissions: ['https://chatgpt.com/*'],
    background: { service_worker: 'worker.js' },
    content_scripts: [{ matches: ['https://chatgpt.com/*'],
      js: ['plus-checkout-shared.js', 'plus-checkout-content.js'], run_at: 'document_idle' }]
  }));
  fs.writeFileSync(path.join(extension, 'worker.js'), `
    importScripts('plus-checkout-shared.js','plus-checkout-background.js','graded-checkout-background.js');
    self.reports = [];
    const executeScript = chrome.scripting.executeScript.bind(chrome.scripting);
    chrome.scripting.executeScript = async details => {
      if (details.func?.name === 'inspectCheckoutSummary') self.summaryProbe = details.func;
      return executeScript(details);
    };
    self.batch = __SAF_GRADED_CHECKOUT_FACTORY__.create({
      getTab: async tab => tab, otherWorkflowActive: async () => false,
      report: async (text, type) => { self.reports.push({text,type}); },
      clickOffer: (run, message, sender) => __SAF_PLUS_CHECKOUT_BACKGROUND__.clickGradedOffer(run, message, sender)
    });
    chrome.runtime.onMessage.addListener((message,sender,reply) => {
      if (!message.action?.startsWith('SAF_GRADED_')) return false;
      batch.handleMessage(message,sender).then(reply).catch(error=>reply({ok:false,error:String(error)}));
      return true;
    });
    chrome.tabs.onUpdated.addListener(id=>batch.handleTabUpdated(id).catch(()=>{}));
    chrome.tabs.onRemoved.addListener(id=>batch.handleTabRemoved(id).catch(()=>{}));
    chrome.alarms.onAlarm.addListener(alarm=>batch.handleAlarm(alarm).catch(()=>{}));
    chrome.webNavigation.onErrorOccurred.addListener(details=>batch.handleNavigationError(details).catch(()=>{}));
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
    let html;
    if (url.pathname === '/') {
      loadedPricing++;
      const destination = firstOffer ? 'https://chatgpt.com/fixture-error'
        : 'https://chatgpt.com/checkout/openai_llc/oaics_' + String(loadedPricing).padStart(32, 'a');
      firstOffer = false;
      const pricingError = '<div data-testid="checkout-summary-column"><div data-checkout-part="summary-card"><div>'
        + '<div role="alert">ไม่สามารถดำเนินการชำระเงินให้เสร็จสิ้นได้ โปรดลองอีกครั้ง</div>'
        + '<button type="button">ลองใหม่</button></div></div></div>';
      const openCheckout = 'location.href=' + JSON.stringify(destination) + ';';
      const offerClick = pricingErrorMode
        ? 'document.body.innerHTML=' + JSON.stringify(pricingError) + ';'
          + 'document.querySelector("button").onclick=()=>{'
          + 'sessionStorage.setItem("pricingRetryClicks",String(+(sessionStorage.getItem("pricingRetryClicks")||0)+1));'
          + 'sessionStorage.setItem("pricingRetryUrl",location.href);'
          + 'setTimeout(()=>{' + openCheckout + '},100);};'
        : openCheckout;
      html = '<!doctype html><meta charset="utf-8"><title>Fixture pricing</title>' +
        '<div role="dialog"><section><h3 data-testid="pricing-column-plan-name"><span>Plus</span></h3>' +
        '<button type="button">รับสิทธิ์ฟรี</button></section></div><script>' +
        'document.querySelector("button").onclick=()=>{' + offerClick + '};</script>';
    } else {
      const variant = url.searchParams.get('case') || 'normal';
      const text = variant === 'wrong-error' ? 'A different error'
        : 'ไม่สามารถดำเนินการชำระเงินให้เสร็จสิ้นได้ โปรดลองอีกครั้ง';
      const button = '<button ' + (variant === 'submit' ? 'type="submit"' : 'type="button"')
        + (variant === 'disabled' ? ' disabled' : '')
        + (variant === 'busy' ? ' aria-busy="true"' : '') + '>ลองใหม่</button>';
      html = '<!doctype html><meta charset="utf-8"><title>Fixture checkout</title>'
        + '<div data-testid="checkout-summary-column"><div data-checkout-part="summary-card"><div>'
        + '<div role="alert">' + text + '</div>'
        + (variant === 'outside' ? '' : button) + (variant === 'ambiguous' ? button : '')
        + '</div></div></div>' + (variant === 'outside' ? button : '')
        + (variant === 'overlay' ? '<div style="position:fixed;inset:0;z-index:999;background:white">Overlay</div>' : '')
        + '<script>document.body.dataset.retryClicks="0";'
        + 'document.querySelectorAll("button").forEach(button=>button.onclick=()=>{'
        + 'document.body.dataset.retryClicks=String(+document.body.dataset.retryClicks+1);'
        + (url.pathname === '/fixture-summary' ? ''
          : 'setTimeout(()=>{document.querySelector("[role=alert]").remove();document.title="Recovered";},200);')
        + '});</script>';
    }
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
    const deadline = Date.now() + 90000;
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
    const initialMarker = 'about:blank#saf-initial-fixture';
    const created = await send('Target.createTarget', { url: initialMarker });
    while (!sessions.get(created.targetId)?.ready && Date.now() < deadline) await delay(50);
    assert.ok(sessions.get(created.targetId)?.ready, 'interception must be installed before navigation');
    let initialId;
    while (!initialId && Date.now() < deadline) {
      initialId = await evaluate(worker, 'chrome.tabs.query({}).then(tabs=>tabs.find(tab=>tab.url==='
        + JSON.stringify(initialMarker) + ')?.id)');
      if (!initialId) await delay(50);
    }
    assert.ok(created.targetId && initialId);
    await evaluate(worker, 'chrome.tabs.update(' + initialId + ',{url:"https://chatgpt.com/"})');
    while (await evaluate(worker, 'chrome.tabs.get(' + initialId + ').then(tab=>tab.status)') !== 'complete'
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
    const checkouts = tabs.filter(tab => /^https:\/\/chatgpt\.com\/checkout\/openai_llc\/oaics_[a-f0-9]{32}/.test(tab.url));
    assert.equal(checkouts.length, 6, JSON.stringify({ tabs, reports }));
    assert.ok(checkouts.every(tab => tab.status === 'complete'));
    assert.ok(failedNavigations >= 1, 'the failed navigation fixture must be exercised');
    assert.ok(reports.some(report => /thử lại trên tab này/.test(report.text)));
    assert.ok(reports.some(report => /đủ 6 tab/.test(report.text) && report.type === 'done'));
    const retryCounts = await evaluate(worker, `Promise.all(${JSON.stringify(checkouts.map(tab => tab.id))}.map(tabId=>
      chrome.scripting.executeScript({target:{tabId},func:()=>Number(document.body.dataset.retryClicks)})
        .then(results=>results[0].result)))`);
    assert.deepEqual(retryCounts, [1, 1, 1, 1, 1, 1], 'exactly one summary retry per document');
    if (pricingErrorMode) {
      const pricingRetries = await evaluate(worker, `Promise.all(${JSON.stringify(checkouts.map(tab => tab.id))}.map(tabId=>
        chrome.scripting.executeScript({target:{tabId},func:()=>({
          clicks:Number(sessionStorage.getItem('pricingRetryClicks')),url:sessionStorage.getItem('pricingRetryUrl')
        })}).then(results=>results[0].result)))`);
      assert.ok(pricingRetries.every(item => item.clicks >= 1 && item.url === 'https://chatgpt.com/#pricing'),
        'the retry handler must run while the error page still has the pricing URL: ' + JSON.stringify(pricingRetries));
    }
    for (const [variant, expected] of [
      ['normal', 'retry_dispatched'], ['wrong-error', 'summary_error_unrecognized'],
      ['disabled', 'retry_target_unavailable'], ['busy', 'retry_target_unavailable'],
      ['ambiguous', 'retry_target_unavailable'], ['outside', 'retry_target_unavailable'],
      ['submit', 'retry_target_unavailable'], ['overlay', 'retry_target_obscured']
    ]) {
      const url = 'https://chatgpt.com/fixture-summary?case=' + variant;
      const marker = 'about:blank#summary-fixture-' + variant;
      const target = await send('Target.createTarget', { url: marker });
      const readyDeadline = Date.now() + 5000;
      while (!sessions.get(target.targetId)?.ready && Date.now() < readyDeadline) await delay(50);
      assert.ok(sessions.get(target.targetId)?.ready, 'fixture interception was not installed');
      const tabId = await evaluate(worker, 'chrome.tabs.query({}).then(tabs=>tabs.find(tab=>tab.url==='
        + JSON.stringify(marker) + ')?.id)');
      assert.ok(tabId);
      await evaluate(worker, 'chrome.tabs.update(' + tabId + ',{url:' + JSON.stringify(url) + '})');
      while (!await evaluate(worker, 'chrome.tabs.get(' + tabId + ').then(tab=>tab.status==="complete"'
        + '&&tab.url===' + JSON.stringify(url) + '&&!tab.pendingUrl)')) {
        assert.ok(Date.now() < readyDeadline, 'fixture did not load: ' + JSON.stringify({ variant,
          tab: await evaluate(worker, 'chrome.tabs.get(' + tabId + ')'), failures: failures.map(String) }));
        await delay(50);
      }
      const probe = () => evaluate(worker, 'chrome.scripting.executeScript({target:{tabId:' + tabId
        + '},func:self.summaryProbe,args:[' + JSON.stringify(url) + ',"probe",true,Date.now()+10000]}).then(results=>results[0].result)');
      assert.equal((await probe()).state, expected, variant);
      if (variant === 'normal') assert.equal((await probe()).state, 'retry_pending', 'same render never clicked twice');
      const clicks = await evaluate(worker, 'chrome.scripting.executeScript({target:{tabId:' + tabId
        + '},func:()=>Number(document.body.dataset.retryClicks)}).then(results=>results[0].result)');
      assert.equal(clicks, variant === 'normal' ? 1 : 0, variant);
      await evaluate(worker, 'chrome.tabs.remove(' + tabId + ')');
    }
    console.log('PASS isolated Chromium: six checkout tabs, one verified retry per tab, '
      + (pricingErrorMode ? 'summary error retried at #pricing on every tab, ' : '')
      + 'eight DOM targeting cases; all page requests served by local fixtures');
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
