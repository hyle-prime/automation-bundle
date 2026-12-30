import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import test from 'node:test';

const source = readFileSync('extensions/chatgpt-login-helper/noi-proxy-worker-api.js', 'utf8');
test('readiness snapshot exposes only bounded evidence, never receipt identifiers', async () => {
  const now = Date.now();
  const row = { state: 'WAIT_WINDOWS', checkedAt: now - 1500, nextAt: now + 30000, failures: 2,
    sessionId: 'private-session', history: [{ trigger: 'startup', receipt: {
      native: 'UNCONFIRMED', rank: 'NOT_ALLOWED', requestId: 'private-request' } }] };
  const context: Record<string, any> = { Date, setTimeout, clearTimeout,
    location: { href: 'chrome-extension://mkgohmbhiedjbkcaakpmfkpoffonapeb/noi-free-worker.js' },
    chrome: { runtime: { id: 'mkgohmbhiedjbkcaakpmfkpoffonapeb' }, extension: { inIncognitoContext: false },
      storage: { session: { get: async () => ({ 'noi.auto.ready.v2': row }) } } } };
  runInNewContext(source, context);
  const result = await context.NoiProxy.getReadinessDiagnostic();
  assert.equal(result.readinessState, 'WAIT_WINDOWS');
  assert.equal(result.probeNative, 'UNCONFIRMED');
  assert.equal(result.probeRank, 'NOT_ALLOWED');
  assert.equal(result.probeTrigger, 'startup');
  assert.equal(result.probeFailures, 2);
  assert.ok(result.probeAgeMs >= 1500 && result.probeAgeMs < 5000);
  assert.ok(result.nextProbeInMs > 0 && result.nextProbeInMs <= 30000);
  assert.doesNotMatch(JSON.stringify(result), /private-session|private-request/);
});

test("active bootstrap advances a 240s check without spending or changing idle scheduling", async () => {
  const key = "noi.auto.ready.v2";
  let now = 1_000_000, ready = false, state = "WAIT_WINDOWS", sequence = 0;
  const session: Record<string, any> = { [key]: { state, checkedAt: now, nextAt: now + 240000,
    failures: 4, sessionId: "session", history: [] } };
  const local: Record<string, any> = {};
  const storage = (rows: Record<string, any>) => ({
    async get(k: string) { return { [k]: rows[k] }; },
    async set(data: object) { Object.assign(rows, data); }
  });
  const calls: string[] = [], alarms: number[] = [];
  const event = { addListener() {} };
  const id = "mkgohmbhiedjbkcaakpmfkpoffonapeb";
  const context: Record<string, any> = {
    Date: class extends Date { static now() { return now; } }, setTimeout, clearTimeout, importScripts() {},
    crypto: { randomUUID: () => "test-" + ++sequence }, location: { href: "chrome-extension://" + id + "/noi-autoconnect-20261217-r2.js" },
    chrome: { extension: { inIncognitoContext: false }, storage: { session: storage(session), local: storage(local) },
      alarms: { onAlarm: event, create: async (_name: string, data: { when: number }) => { alarms.push(data.when); } },
      runtime: { id, onStartup: event, onInstalled: event, async sendMessage(_target: string, m: any) {
        calls.push(m.type);
        return m.type === "noi.dual.ready"
          ? { ...m, mode: "NO_SPEND", native: ready ? "RECENT" : "UNCONFIRMED", rank: ready ? "ALLOWED" : "NOT_ALLOWED" }
          : { ...m, state };
      } }
    }
  };
  const settle = () => new Promise<void>(resolve => setImmediate(resolve));
  runInNewContext(source, context);
  runInNewContext(readFileSync("extensions/chatgpt-login-helper/noi-free-worker.js", "utf8"), context);
  await settle();
  assert.deepEqual(calls, []);
  assert.equal(alarms.at(-1), now + 240000);
  assert.equal((await context.NoiBootstrapReadiness()).nextProbeInMs, 45000);
  now += 45000;
  await Promise.all([context.NoiBootstrapReadiness(), context.NoiBootstrapReadiness()]);
  await settle();
  assert.deepEqual(calls, ["noi.dual.ready", "noi.dual.diagnostics"]);
  assert.equal(alarms.at(-1), now + 45000);
  assert.equal(session[key].state, "WAIT_WINDOWS");
  ready = true;
  now += 45000;
  await context.NoiBootstrapReadiness();
  await settle();
  assert.equal((await context.NoiBootstrapReadiness()).readinessState, "READY");
  assert.equal(alarms.at(-1), now + 30000);
  assert.deepEqual(calls, ["noi.dual.ready", "noi.dual.diagnostics", "noi.dual.ready"]);
  ready = false;
  state = "WAIT_PERMISSION";
  now += 30000;
  await context.NoiBootstrapReadiness();
  await settle();
  assert.equal((await context.NoiBootstrapReadiness()).readinessState, "WAIT_PERMISSION");
});
