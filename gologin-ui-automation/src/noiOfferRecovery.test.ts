import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const apiSource = readFileSync('extensions/chatgpt-login-helper/noi-proxy-worker-api.js', 'utf8');
const rotationSource = readFileSync('extensions/chatgpt-login-helper/noi-auto-offer-rotation.js', 'utf8');
const first = '11111111-1111-4111-8111-111111111111';
const second = '22222222-2222-4222-8222-222222222222';

function fixture() {
  const local: Record<string, any> = {};
  const session: Record<string, any> = {
    gla_chatgpt_helper_nonce: 'current-job', gla_chatgpt_helper_port: 38477,
    'noi.auto.ready.v2': { state: 'READY', checkedAt: Date.now() - 1000, expiresAt: Date.now() + 60000 }
  };
  let listener: any, api: any, doc = 'original', starts = 0, statuses = 0, loseCommit = false;
  const area = (rows: Record<string, any>) => ({
    get: async (keys: string | string[]) => Object.fromEntries((Array.isArray(keys) ? keys : [keys])
      .map(key => [key, structuredClone(rows[key])])),
    set: async (values: Record<string, any>) => {
      if (loseCommit && values.gla_noi_rotation_pending_v1?.['current-job']?.counted) {
        loseCommit = false;
        throw Error('interrupted after provider applied');
      }
      Object.assign(rows, structuredClone(values));
    },
    remove: async (key: string) => { delete rows[key]; }
  });
  const chrome = {
    runtime: { id: 'mkgohmbhiedjbkcaakpmfkpoffonapeb', onMessage: { addListener: (fn: any) => { listener = fn; } },
      sendMessage: async (_target: string, message: any) => {
        if (message.type === 'noi.dual.session') return { v: 2, type: message.type, requestId: message.requestId,
          code: 'SESSION', session: 'a'.repeat(32), requestPrefix: 'b'.repeat(16) };
        if (message.type === 'noi.dual.start') starts++;
        if (message.type === 'noi.dual.status') statuses++;
        return { v: 2, type: 'noi.dual.result', requestId: message.requestId, code: 'APPLIED', ok: true,
          state: 'applied', proxy: '192.0.2.1:1080', scheme: 'socks5', ms: 20, tested: 1, failed: 0 };
      } },
    extension: { inIncognitoContext: false }, storage: { local: area(local), session: area(session) },
    webNavigation: { getFrame: async () => ({ documentId: doc }) }
  };
  const boot = () => {
    const context: any = { chrome, Date, Promise, crypto: { randomUUID: () => first }, setTimeout, clearTimeout,
      navigator: { locks: { request: async (_key: string, _options: unknown, fn: any) => fn({}) } },
      location: { href: 'chrome-extension://mkgohmbhiedjbkcaakpmfkpoffonapeb/noi-autoconnect-20261217-r2.js' },
      verifyNoiLoginAttempt: async () => true };
    runInNewContext(apiSource + '\n' + rotationSource, context);
    api = context.NoiProxy;
  };
  boot();
  const send = (requestId: string, type = 'gla_noi_request_proxy') => new Promise<any>(resolve => {
    listener({ source: 'gla_chatgpt_helper', type, payload: { requestId, nonce: 'current-job',
      bridgePort: 38477, loginAttemptId: 'current-attempt' } },
    { id: chrome.runtime.id, tab: { id: 1 }, frameId: 0, documentId: doc }, resolve);
  });
  return { local, session, boot, send, get api() { return api; }, get starts() { return starts; },
    get statuses() { return statuses; }, loseCommit() { loseCommit = true; }, navigate() { doc = 'reloaded'; } };
}

test('APPLIED stays verifiable in the same browser session across worker restart', async () => {
  const f = fixture();
  assert.equal((await f.api.requestProxy({ requestId: first, region: 'TH', protocol: 'socks5' })).code, 'APPLIED');
  f.boot();
  const receipt = await f.api.getRequestStatus(first);
  assert.equal(receipt.code, 'APPLIED');
  assert.notEqual(receipt.historical, true);
  assert.equal(f.starts, 1);
  assert.equal(f.statuses, 1);
});

test('lost APPLIED commit recovers once by status, then permits the next upgrade rotation', async () => {
  const f = fixture();
  f.loseCommit();
  assert.equal((await f.send(first)).ok, false);
  f.boot();
  f.navigate();
  const recovered = await f.send(second, 'gla_noi_rotation_receipt');
  assert.equal(recovered.code, 'APPLIED');
  assert.equal(recovered.counterCommitted, true);
  assert.equal(f.local['gla_noi_offer_rotation_count_v1:current-job'].count, 1);
  assert.equal((await f.send(first, 'gla_noi_ack_proxy')).code, 'ACKNOWLEDGED');
  assert.equal((await f.send(second)).code, 'APPLIED');
  assert.equal(f.local['gla_noi_offer_rotation_count_v1:current-job'].count, 2);
  assert.equal(f.starts, 2);
});

test('a browser restart still makes an old APPLIED receipt historical', async () => {
  const f = fixture();
  await f.api.requestProxy({ requestId: first, region: 'TH', protocol: 'socks5' });
  delete f.session['noi.worker.requests.v2'];
  f.boot();
  assert.equal((await f.api.getRequestStatus(first)).historical, true);
  assert.equal(f.starts, 1);
});
