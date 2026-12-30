import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { webcrypto } from 'node:crypto';
import test from 'node:test';
import vm from 'node:vm';

function fixture(nativeResponse: Record<string,unknown> = { ok: false,reason:'student_workflow_unavailable' }) {
  const listeners: Function[] = [];
  const commands: Function[] = [];
  const session: Record<string, unknown> = {};
  const local: Record<string, unknown> = {};
  const calls = { attach: 0, capture: 0, native: 0 };
  const externalMessages: Array<{ extensionId: string; payload: any }> = [];
  let externalReply: (payload: any) => unknown = () => ({ ok: false, code: 'fixture_unavailable' });
  let url = 'https://chatgpt.com/';
  let pendingUrl: string | undefined;
  const storage = (values: Record<string, unknown>) => ({
    get: async () => ({ ...values }),
    set: async (items: Record<string, unknown>) => Object.assign(values, items),
    remove: async (keys: string | string[]) => {
      for (const key of typeof keys === 'string' ? [keys] : keys) delete values[key];
    },
    setAccessLevel: async () => {}
  });
  const chrome = {
    runtime: {
      id: 'fixture-helper', lastError: undefined as unknown,
      getManifest: () => ({ version: 'fixture' }),
      getURL: (path: string) => `chrome-extension://fixture-helper/${path}`,
      onInstalled: { addListener: () => {} },
      onMessage: { addListener: (fn: Function) => listeners.push(fn) },
      sendMessage: async (extensionId: string, payload: any) => {
        externalMessages.push({ extensionId, payload });
        return externalReply(payload);
      },
      sendNativeMessage: (_host: string, _request: unknown, callback: Function) => {
        calls.native++;
        callback(nativeResponse);
      }
    },
    storage: { session: storage(session), local: storage(local) },
    tabs: {
      get: async () => ({ id: 7, windowId: 8, url, pendingUrl }),
      onRemoved: { addListener: () => {} },
      captureVisibleTab: () => { calls.capture++; throw new Error('Unexpected capture'); }
    },
    commands: { onCommand: { addListener: (fn: Function) => commands.push(fn) } },
    debugger: {
      onDetach: { addListener: () => {} },
      attach: (_target: unknown, _version: string, callback: Function) => {
        calls.attach++;
        chrome.runtime.lastError = { message: 'Fixture blocks native attachment' };
        callback();
        chrome.runtime.lastError = undefined;
      },
      sendCommand: () => { throw new Error('Unexpected debugger command'); }
    }
  };
  const realm = vm.createContext({ chrome, URL, crypto: webcrypto, console: { info: () => {} },
    setTimeout, clearTimeout, AbortController, TextEncoder, Uint8Array, atob });
  const root = resolve('extensions/chatgpt-login-helper');
  realm.importScripts = (...paths: string[]) => {
    for (const path of paths) vm.runInContext(readFileSync(resolve(root, path.split('?')[0]), 'utf8'), realm);
  };
  const manifest = JSON.parse(readFileSync(resolve(root, 'manifest.json'), 'utf8'));
  realm.importScripts(manifest.background.service_worker);
  const sender = (senderUrl = url) => ({ id: chrome.runtime.id, frameId: 0,
    tab: { id: 7, windowId: 8 }, url: senderUrl });
  const message = (type: string, payload: unknown, source = sender()) => new Promise<any>((resolveMessage, reject) => {
    let handled = false;
    for (const listener of listeners) handled = listener({ source: 'gla_chatgpt_helper', type, payload }, source, resolveMessage) === true || handled;
    if (!handled) reject(new Error('Message was not handled'));
  });
  return { realm, calls, commands, sender, message,session,local,externalMessages,
    setExternalReply: (reply: (payload: any) => unknown) => { externalReply = reply; },
    navigate: (next: string, pending?: string) => { url = next; pendingUrl = pending; } };
}

test('Auto Create presence waits for the exact profile binding and does not return the email to the page', async () => {
  const nonce = 'fixture-nonce-123', profileId = 'a'.repeat(24);
  const f = fixture({ ok: true, mode: 'login', autoCreateOfferGate: true,
    autoCreateAccountBinding: { jobId: nonce, profileId, email: 'winner@example.test' },
    loginExpiresAt: Date.now() + 60_000 });
  await f.message('gla_chatgpt_nonce_set', { nonce });
  const payload = { type: 'presence', nonce, domain: 'chatgpt.com', state: 'boot' };
  assert.equal((await f.message('gla_chatgpt_extension_event', payload)).ok, false);
  f.setExternalReply((message) => ({ ok: true, profileId: message.profileId, jobId: message.jobId }));
  const response = await f.message('gla_chatgpt_extension_event', payload);
  assert.equal(response.ok, true);
  assert.equal(response.autoCreateAccountBinding, undefined);
  assert.equal(f.externalMessages.at(-1)?.extensionId, 'oeiofggfobphplhofdknonobekddbpgm');
  assert.deepEqual(JSON.parse(JSON.stringify(f.local.gla_auto_create_account_binding_v1)), { profileId, jobId: nonce });
  assert.equal(JSON.stringify(f.local.gla_auto_create_account_binding_v1).includes('@'), false);
  const count = f.externalMessages.length;
  assert.equal((await f.message('gla_chatgpt_extension_event', payload)).ok, true);
  assert.equal(f.externalMessages.length, count);
});

test('full worker blocks login debugger and screenshots on student pages before attachment', async () => {
  const f = fixture();
  await f.message('gla_chatgpt_nonce_set', { nonce: 'fixture-nonce' });
  for (const path of ['/students', '/students/2026/', '/students/claim']) {
    f.navigate(`https://chatgpt.com${path}`);
    const result = await f.message('gla_chatgpt_trusted_input', {
      nonce: 'fixture-nonce', domain: 'chatgpt.com', token: webcrypto.randomUUID(), action: 'click'
    });
    assert.equal(result.reason, 'helper_page_scope_rejected');
    assert.equal(result.inputDispatched, false);
    assert.equal(result.fallbackAllowed, false);
    for (const notes of ['login_stall_public_shell', 'fixture']) {
      const capture = await f.message('gla_chatgpt_capture_visible_tab', {
        nonce: 'fixture-nonce', domain: 'chatgpt.com', notes
      });
      assert.equal(capture.reason, 'helper_page_scope_rejected');
    }
  }
  assert.deepEqual(f.calls, { attach: 0, capture: 0, native: 0 });
});

test('shortcut rejection records its finite cause without retrying or exposing the native body', async () => {
  for (const rejectionCode of ['student_client_already_started','private-value']) {
    const f = fixture({ok:false,reason:'student_workflow_request_rejected',rejectionCode,httpStatus:409,password:'private-value',error:'private-value'});
    f.commands[0]('start-student-verification');
    for (let i=0;i<30 && !(f.local['operator.student.diagnostics'] as any[])?.some(row => row.event==='start_failed');i++) await new Promise(resolve => setTimeout(resolve,0));
    const rows = f.local['operator.student.diagnostics'] as any[];
    const failed = rows.find(row => row.event==='start_failed');
    assert.ok(failed);
    assert.equal(failed.nativeCode,'student_workflow_request_rejected');
    assert.equal(failed.rejectionCode,rejectionCode==='private-value' ? undefined : rejectionCode);
    assert.equal(failed.httpStatus,409);
    assert.equal(JSON.stringify(rows).includes('private-value'),false);
    const state = f.session['operator.student.workflow'] as any;
    assert.equal(state.state,'error');
    assert.equal(state.message.includes('student_client_already_started'),rejectionCode!=='private-value');
    assert.deepEqual(f.calls,{attach:0,capture:0,native:1});
  }
});

test('live and pending student navigation revoke stale sender requests; unrelated login stays authorized', async () => {
  const f = fixture();
  const previous = f.sender();
  await f.message('gla_chatgpt_nonce_set', { nonce: 'fixture-nonce' });
  for (const [current, pending] of [
    ['https://chatgpt.com/students/2026/', undefined],
    ['https://chatgpt.com/', 'https://chatgpt.com/students/2026/']
  ]) {
    f.navigate(current!, pending);
    const result = await f.message('gla_chatgpt_trusted_input', {
      nonce: 'fixture-nonce', domain: 'chatgpt.com', token: webcrypto.randomUUID(), action: 'click'
    }, previous);
    assert.equal(result.reason, 'helper_page_scope_rejected');
  }
  assert.equal(f.calls.attach, 0);
  f.navigate('https://chatgpt.com/');
  realmAssign(f.realm, 'fixtureSender', f.sender());
  assert.equal((await vm.runInContext('authorizeTrustedInput({nonce:"fixture-nonce",domain:"chatgpt.com",action:"click"}, fixtureSender)', f.realm)).ok, true);
  f.navigate('https://auth.openai.com/log-in/password');
  realmAssign(f.realm, 'fixtureSender', f.sender());
  assert.equal((await vm.runInContext('authorizeHelperPage(fixtureSender)', f.realm)).ok, true);
  assert.equal((await vm.runInContext('authorizeHelperPage(fixtureSender, true)', f.realm)).ok, false);
});

function realmAssign(realm: vm.Context, name: string, value: unknown) { realm[name] = value; }

test('unavailable or unrelated live tabs fail closed before debugger attachment', async () => {
  const f = fixture();
  const previous = f.sender();
  await f.message('gla_chatgpt_nonce_set', { nonce: 'fixture-nonce' });
  for (const current of ['about:blank', 'https://example.invalid/', 'not a URL']) {
    f.navigate(current);
    const result = await f.message('gla_chatgpt_trusted_input', {
      nonce: 'fixture-nonce', domain: 'chatgpt.com', token: webcrypto.randomUUID(), action: 'click'
    }, previous);
    assert.equal(result.ok, false);
    assert.equal(result.inputDispatched, false);
    assert.equal(result.fallbackAllowed, false);
  }
  assert.equal(f.calls.attach, 0);
});

test('shortcut startup with unavailable bridge never attaches debugger or retries a real workflow', async () => {
  const f = fixture();
  assert.equal(f.commands.length, 1);
  f.commands[0]('start-student-verification');
  for (let i = 0; i < 10; i++) await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(f.calls.native, 1);
  assert.equal(f.calls.attach, 0);
  assert.equal(f.calls.capture, 0);
  assert.equal((await f.message('gla_chatgpt_ping', {})).crashGuardBuild, '20261012-live-page-scope');
});

test('manifest uses the cache-isolated worker entrypoint containing the crash guard', () => {
  const root = resolve('extensions/chatgpt-login-helper');
  const manifest = JSON.parse(readFileSync(resolve(root, 'manifest.json'), 'utf8'));
  assert.equal(manifest.version, '0.1.211');
  assert.equal(manifest.background.service_worker, 'noi-autoconnect-20261217-r2.js');
  assert.ok(readFileSync(resolve(root, manifest.background.service_worker), 'utf8').includes("importScripts('noi-free-worker.js')"));
  assert.ok(readFileSync(resolve(root, 'noi-free-worker.js'), 'utf8').includes('importScripts("service_worker_20261216_account_binding.js")'));
  const loader = readFileSync(resolve(root, "service_worker_20261216_account_binding.js"), 'utf8');
  assert.match(loader, /service_worker\.js\?build=20261216-auto-create-account-binding/);
});
