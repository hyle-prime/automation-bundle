import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import test from 'node:test';

const source = readFileSync('extensions/chatgpt-login-helper/noi-proxy-worker-api.js', 'utf8');
const requestId = '11111111-1111-4111-8111-111111111111';

async function run(readyAfter: number, nextProbe?: number, bootstrap = false) {
  let now = 1_000_000, starts = 0, grants = 0;
  const began = now, session: Record<string, unknown> = {}, local: Record<string, unknown> = {};
  const context: Record<string, any> = {
    Date: class extends Date { static now() { return now; } },
    location: { href: 'chrome-extension://mkgohmbhiedjbkcaakpmfkpoffonapeb/noi-free-worker.js' },
    navigator: { locks: { request: async (_key: string, _options: unknown, fn: (v: object) => unknown) => fn({}) } },
    crypto: { randomUUID: () => '22222222-2222-4222-8222-222222222222' },
    setTimeout: (fn: () => void, ms: number) => { if (ms === 1000) { now += ms; queueMicrotask(fn); } return 1; },
    clearTimeout: () => {},
    chrome: {
      extension: { inIncognitoContext: false },
      runtime: { id: 'mkgohmbhiedjbkcaakpmfkpoffonapeb', sendMessage: async (_target: string, m: any) => {
        if (m.type === 'noi.dual.session') { grants++; return { v: 2, type: m.type, requestId: m.requestId, code: 'SESSION', session: 'a'.repeat(32), requestPrefix: 'b'.repeat(16) }; }
        starts++;
        return { v: 2, type: 'noi.dual.result', requestId: m.requestId, code: 'APPLIED', ok: true,
          state: 'applied', proxy: '192.0.2.1:1080', scheme: 'socks5', ms: 20, tested: 1, failed: 0 };
      } },
      storage: {
        local: { get: async (key: string) => ({ [key]: local[key] }), set: async (v: object) => Object.assign(local, v) },
        session: { get: async (key: string) => ({ [key]: key === 'noi.auto.ready.v2'
          ? (now - began >= readyAfter ? {state: 'READY', checkedAt: now, expiresAt: now + 75000} : {state: 'WAIT_WINDOWS', nextAt: nextProbe && began + nextProbe})
          : session[key] }), set: async (v: object) => Object.assign(session, v), remove: async (key: string) => { delete session[key]; } }
      }
    }
  };
  runInNewContext(source, context);
  const result = await context.NoiProxy.requestProxy({ requestId, region: 'TH', protocol: 'socks5' }, bootstrap);
  const diagnostic = context.NoiProxy.getRequestDiagnostic(requestId);
  return { result, grants, starts, elapsed: now - began, diagnostic };
}

test('a readiness observation at 45 seconds permits one proxy request', async () => {
  const result = await run(45000);
  assert.equal(result.elapsed, 45000);
  assert.equal(result.result.code, 'APPLIED');
  assert.equal(result.grants, 1);
  assert.equal(result.starts, 1);
  assert.equal(result.diagnostic.readyWaitMs, 45000);
  assert.equal(result.diagnostic.requestPhase, 'complete');
});

test('missing readiness times out without dispatching any proxy request', async () => {
  const result = await run(Infinity);
  assert.equal(result.elapsed, 65000);
  assert.equal(result.result.code, 'APP_NOT_READY');
  assert.equal(result.result.acceptance, 'NOT_SENT');
  assert.equal(result.grants, 0);
  assert.equal(result.starts, 0);
  assert.equal(result.diagnostic.failurePhase, 'wait_ready');
  assert.equal(result.diagnostic.requestFailure, 'readiness_timeout');
  assert.equal(result.diagnostic.readyWaitMs, 65000);
  assert.doesNotMatch(JSON.stringify(result.diagnostic), /192\.0\.2|session|11111111/);
});

test('unavailable lock produces bounded failure diagnostics without attempting dispatch', async () => {
  const context: Record<string, any> = {
    location: { href: 'chrome-extension://mkgohmbhiedjbkcaakpmfkpoffonapeb/noi-free-worker.js' },
    navigator: {},
    chrome: { extension: { inIncognitoContext: false }, runtime: { id: 'mkgohmbhiedjbkcaakpmfkpoffonapeb' } }
  };
  runInNewContext(source, context);
  const result = await context.NoiProxy.requestProxy({ requestId, region: 'TH', protocol: 'socks5' });
  const diagnostic = context.NoiProxy.getRequestDiagnostic(requestId);
  assert.equal(result.code, 'UNAVAILABLE');
  assert.equal(diagnostic.requestFailure, 'lock_unavailable');
  assert.equal(diagnostic.failurePhase, 'lock');
  assert.equal(diagnostic.requestPhase, 'complete');
  assert.doesNotMatch(JSON.stringify(diagnostic), /11111111|TH|socks5/);
});

test("scheduled checks can complete after the old 65 second cutoff", async () => {
  for (const scheduled of [90000,180000,240000]) {
    const outcome = await run(scheduled + 9500, scheduled);
    assert.equal(outcome.result.code, "APPLIED");
    assert.equal(outcome.starts, 1);
    assert.equal(outcome.grants, 1);
  }
  const stale = await run(Infinity, 240000, true);
  assert.equal(stale.result.code, "APP_NOT_READY");
  assert.equal(stale.result.acceptance, "NOT_SENT");
  assert.equal(stale.elapsed, 0);
  assert.equal(stale.grants + stale.starts, 0);
});
