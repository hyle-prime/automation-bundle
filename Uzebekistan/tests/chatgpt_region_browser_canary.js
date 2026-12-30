'use strict';
// Isolated Chromium with every page request fulfilled locally or blocked by CDP.
// No user profile, real ChatGPT session, native host, payment or production DB.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function main() {
  const binary = ['chromium-1228', 'chromium-1208'].map(version =>
    path.join(process.env.LOCALAPPDATA, 'ms-playwright', version, 'chrome-win64', 'chrome.exe')).find(fs.existsSync);
  assert.ok(binary, 'Isolated Chromium test binary required');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'saf-region-canary-'));
  const extension = path.join(root, 'extension'), profile = path.join(root, 'profile');
  fs.mkdirSync(extension);
  for (const file of ['chatgpt-region-observer.js', 'thai-address-client.js', 'page-bridge.js'])
    fs.copyFileSync(path.join(__dirname, '..', file), path.join(extension, file));
  fs.writeFileSync(path.join(extension, 'worker.js'), "importScripts('thai-address-client.js');");
  const production = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'manifest.json'), 'utf8'));
  const observer = production.content_scripts.find(item => item.js.includes('chatgpt-region-observer.js'));
  fs.writeFileSync(path.join(extension, 'manifest.json'), JSON.stringify({
    manifest_version: 3, name: 'ChatGPT region isolated canary', version: '1.0',
    permissions: ['tabs', 'scripting'], host_permissions: ['https://chatgpt.com/*'],
    background: { service_worker: 'worker.js' },
    content_scripts: [observer, { matches: ['https://chatgpt.com/*'], js: ['page-bridge.js'],
      run_at: 'document_start', world: 'MAIN', all_frames: false }]
  }));
  const child = spawn(binary, ['--headless=new', '--disable-gpu', '--no-first-run', '--disable-background-networking',
    '--disable-default-apps', '--remote-debugging-port=0', '--user-data-dir=' + profile,
    '--disable-extensions-except=' + extension, '--load-extension=' + extension, 'about:blank'],
  { stdio: 'ignore', windowsHide: true });
  let socket, next = 0, exited = false;
  const sessions = new Map(), pending = new Map(), errors = [], traffic = [];
  child.on('error', error => errors.push(error)); child.on('exit', () => { exited = true; });
  function send(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      const id = ++next;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('CDP timeout ' + method)); }, 15000);
      pending.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
  async function evaluate(sessionId, expression) {
    const value = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (value.exceptionDetails) throw new Error(value.exceptionDetails.exception?.description || value.exceptionDetails.text);
    return value.result?.value;
  }
  async function until(fn) {
    const deadline = Date.now() + 15000;
    for (;;) {
      if (errors.length) throw errors[0];
      const value = await fn(); if (value) return value;
      assert.ok(!exited && Date.now() < deadline, 'Canary condition timed out');
      await delay(40);
    }
  }
  async function event(message) {
    const { sessionId, params } = message;
    if (message.method === 'Target.attachedToTarget') {
      const item = { sessionId: params.sessionId, type: params.targetInfo.type, ready: false };
      sessions.set(params.targetInfo.targetId, item);
      if (item.type === 'page') await send('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, item.sessionId);
      await send('Runtime.runIfWaitingForDebugger', {}, item.sessionId);
      item.ready = true;
    }
    if (message.method !== 'Fetch.requestPaused') return;
    const url = new URL(params.request.url);
    traffic.push(url.origin + url.pathname);
    if (url.origin !== 'https://chatgpt.com')
      return send('Fetch.failRequest', { requestId: params.requestId, errorReason: 'BlockedByClient' }, sessionId);
    let body, type;
    if (url.pathname === '/backend-api/me') {
      type = 'application/json';
      body = JSON.stringify({ country: 'TH', region: url.searchParams.get('region'), region_code: '10',
        email: 'private-canary@example.test', token: 'private-canary-value' });
    } else if (params.resourceType === 'Document') {
      type = 'text/html';
      const region = url.pathname.endsWith('/second') ? 'Nonthaburi' : 'Bangkok';
      const script = url.pathname.endsWith('/missing') ? '' :
        "window.pageResponse=fetch('/backend-api/me?region=" + region + "').then(r=>r.json()).then(v=>{window.pageBody=v;return v});";
      body = '<!doctype html><meta charset="utf-8"><title>Offline region fixture</title><script>' + script + '</script>';
    } else return send('Fetch.failRequest', { requestId: params.requestId, errorReason: 'BlockedByClient' }, sessionId);
    await send('Fetch.fulfillRequest', { requestId: params.requestId, responseCode: 200,
      responseHeaders: [{ name: 'Content-Type', value: type + '; charset=utf-8' }],
      body: Buffer.from(body).toString('base64') }, sessionId);
  }
  try {
    const portFile = path.join(profile, 'DevToolsActivePort');
    await until(() => fs.existsSync(portFile));
    const [port, endpoint] = fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/);
    socket = new WebSocket('ws://127.0.0.1:' + port + endpoint);
    socket.addEventListener('message', message => {
      const value = JSON.parse(String(message.data));
      if (!value.id) { event(value).catch(error => errors.push(error)); return; }
      const handler = pending.get(value.id); if (!handler) return;
      clearTimeout(handler.timer); pending.delete(value.id);
      value.error ? handler.reject(new Error(value.error.message)) : handler.resolve(value.result || {});
    });
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true });
    });
    await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true,
      filter: [{ type: 'page', exclude: false }, { type: 'service_worker', exclude: false }] });
    const worker = await until(async () => {
      const target = (await send('Target.getTargets')).targetInfos.find(item => item.type === 'service_worker' && item.url.endsWith('/worker.js'));
      if (!target) return;
      return sessions.get(target.targetId)?.ready && sessions.get(target.targetId).sessionId;
    });
    await until(() => evaluate(worker, "typeof __SAF_THAI_ADDRESS_CLIENT__ === 'object'"));
    const tabs = [];
    for (const name of ['first', 'second']) {
      const marker = 'about:blank#region-' + name;
      const target = await send('Target.createTarget', { url: marker });
      const page = await until(() => sessions.get(target.targetId)?.ready && sessions.get(target.targetId));
      const id = await evaluate(worker, 'chrome.tabs.query({}).then(tabs=>tabs.find(tab=>tab.url===' + JSON.stringify(marker) + ').id)');
      await evaluate(worker, 'chrome.tabs.update(' + id + ',{url:' + JSON.stringify('https://chatgpt.com/checkout/openai_llc/' + name) + '})');
      await until(() => evaluate(page.sessionId, "typeof window.__SAF_CHATGPT_REGION_V1__ === 'object' && window.__SAF_CHATGPT_REGION_V1__.read().state === 'ready'"));
      const geo = await evaluate(worker, '__SAF_THAI_ADDRESS_CLIENT__.fetchChatgptLocation(' + id + ')');
      assert.deepEqual(geo, { success: true, country: 'Thailand', country_code: 'TH', region: name === 'first' ? 'Bangkok' : 'Nonthaburi' });
      assert.equal(await evaluate(page.sessionId, 'window.pageBody.email'), 'private-canary@example.test');
      const snapshot = await evaluate(page.sessionId, 'window.__SAF_CHATGPT_REGION_V1__.read()');
      assert.equal(snapshot.email, undefined); assert.equal(snapshot.token, undefined);
      tabs.push({ id, ...page });
    }
    await evaluate(tabs[0].sessionId, `new Promise(resolve=>{const frame=document.createElement('iframe');frame.srcdoc="<script>fetch('/backend-api/me?region=WrongIframe').then(()=>parent.postMessage('fixture-done','*'))<\\/script>";window.addEventListener('message',e=>{if(e.data==='fixture-done')resolve(true)},{once:true});document.body.append(frame)})`);
    assert.equal((await evaluate(worker, '__SAF_THAI_ADDRESS_CLIENT__.fetchChatgptLocation(' + tabs[0].id + ')')).region, 'Bangkok');
    await evaluate(worker, 'chrome.tabs.update(' + tabs[0].id + ',{url:"https://chatgpt.com/checkout/openai_llc/missing"})');
    await until(() => evaluate(tabs[0].sessionId, "location.pathname.endsWith('/missing') && window.__SAF_CHATGPT_REGION_V1__?.read().state==='waiting'"));
    const missing = await evaluate(worker, '__SAF_THAI_ADDRESS_CLIENT__.fetchChatgptLocation(' + tabs[0].id + ').then(()=>({unexpected:true}),error=>({error:error.message}))');
    assert.match(missing.error, /Chưa đọc được vùng ChatGPT/);
    assert.equal((await evaluate(worker, '__SAF_THAI_ADDRESS_CLIENT__.fetchChatgptLocation(' + tabs[1].id + ')')).region, 'Nonthaburi');
    assert.ok(traffic.every(url => !url.includes('ipwho.is')));
    assert.equal(errors.length, 0, errors.map(String).join('\n'));
    console.log(JSON.stringify({ pass: true, realManifestObserver: true, checkoutDocumentStart: true,
      pageBridgeCompatible: true, separateTabs: true, iframeIgnored: true,
      navigationClearsRegion: true, originalBodyPreserved: true, externalGeolocationRequests: 0, fixture: root }));
  } finally {
    for (const handler of pending.values()) clearTimeout(handler.timer);
    socket?.close();
    if (!exited) { child.kill(); await Promise.race([new Promise(resolve => child.once('exit', resolve)), delay(3000)]); }
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
