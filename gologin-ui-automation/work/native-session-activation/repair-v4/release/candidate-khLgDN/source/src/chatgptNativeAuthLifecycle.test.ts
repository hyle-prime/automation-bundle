import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { ChatGptExtensionBridge } from "./core/chatgptExtensionBridge.js";

type Internals = {
  nativeAuthRenewalTimer?: NodeJS.Timeout;
  writeNativeAuthState(port: number): Promise<void>;
  removeNativeAuthState(): Promise<void>;
  replaceNativeAuthState(path: string, replace: (source: string, target: string) => Promise<void>, wait: (milliseconds: number) => Promise<void>): Promise<void>;
};

test('Windows sharing errors retry atomic state replacement with a bounded delay', async () => {
  const f = await fixture();
  const delays: number[] = [];
  let attempts = 0;
  await f.internals.replaceNativeAuthState('temporary', async () => {
    if (++attempts <= 3) throw Object.assign(new Error('locked'), { code: 'EPERM' });
  }, async delay => { delays.push(delay); });
  assert.equal(attempts, 4);
  assert.deepEqual(delays, [25, 50, 100]);
  attempts = 0;
  await assert.rejects(f.internals.replaceNativeAuthState('temporary', async () => {
    attempts++;
    throw Object.assign(new Error('locked'), { code: 'EPERM' });
  }, async () => {}), { code: 'EPERM' });
  assert.equal(attempts, 7);
  attempts = 0;
  await assert.rejects(f.internals.replaceNativeAuthState('temporary', async () => {
    attempts++;
    throw Object.assign(new Error('missing'), { code: 'ENOENT' });
  }, async () => {}), { code: 'ENOENT' });
  assert.equal(attempts, 1);
});
async function fixture(ttlMs = 90, persist = true) {
  const folder = await mkdtemp(join(tmpdir(), "gla-native-lifecycle-"));
  const path = join(folder, "auth.json");
  const bridge = new ChatGptExtensionBridge({ portRange: [0], credentialTtlMs: ttlMs, nativeAuthStatePath: path, persistNativeAuthState: persist });
  return { bridge, path, internals: bridge as unknown as Internals };
}
async function until(predicate: () => boolean | Promise<boolean>, timeout = 3000) {
  const deadline = Date.now() + timeout;
  while (!await predicate()) {
    if (Date.now() >= deadline) throw new Error("Lifecycle fixture timed out");
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}
async function absent(path: string) {
  await assert.rejects(readFile(path), { code: "ENOENT" });
}
async function relay(path: string): Promise<Record<string, unknown>> {
  const executable = new URL("../extensions/chatgpt-login-helper/native-host/gla_chatgpt_native_relay_persistent.exe", import.meta.url);
  const child = spawn(fileURLToPath(executable), [], { env: { ...process.env, GLA_CHATGPT_BRIDGE_AUTH_PATH: path }, windowsHide: true });
  const payload = Buffer.from(JSON.stringify({ path: "/student-workflow", payload: { action: "probe" } }));
  const header = Buffer.alloc(4); header.writeUInt32LE(payload.length);
  const chunks: Buffer[] = [];
  const result = new Promise<Record<string, unknown>>((resolve, reject) => {
    child.on("error", reject);
    child.stdout.on("data", chunk => chunks.push(chunk));
    child.on("close", code => {
      try {
        assert.equal(code, 0);
        const data = Buffer.concat(chunks);
        assert.equal(data.readUInt32LE(0), data.length - 4);
        resolve(JSON.parse(data.subarray(4).toString("utf8")));
      } catch (error) { reject(error); }
    });
  });
  child.stdin.end(Buffer.concat([header, payload]));
  return result;
}

test("idle bridge renews auth past its original TTL and the actual native relay still forwards", async () => {
  const f = await fixture(1500);
  f.bridge.setStudentWorkflowHandler(async () => ({ ok: true, status: "idle_probe" }));
  try {
    const endpoint = await f.bridge.start();
    const initial = JSON.parse(await readFile(f.path, "utf8"));
    await until(() => Date.now() > initial.expiresAt + 100);
    const renewed = JSON.parse(await readFile(f.path, "utf8"));
    assert.equal(renewed.secret, initial.secret); assert.equal(renewed.port, endpoint.port);
    assert.ok(renewed.expiresAt > Date.now()); assert.ok(renewed.createdAt > initial.createdAt);
    assert.equal((await fetch(`http://${endpoint.host}:${endpoint.port}/health`)).status, 200);
    const forwarded = await relay(f.path);
    assert.equal(forwarded.httpStatus, 200); assert.equal(forwarded.status, "idle_probe");
  } finally { await f.bridge.stop(); }
  await absent(f.path);
});

test("repeated start keeps one renewal timer and restart renews again", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const f = await fixture(600);
  try {
    const first = await f.bridge.start();
    const timer = f.internals.nativeAuthRenewalTimer;
    assert.ok(timer);
    for (let i = 0; i < 4; i++) {
      assert.deepEqual(await f.bridge.start(), first);
      assert.equal(f.internals.nativeAuthRenewalTimer, timer);
    }
    await f.bridge.stop(); await absent(f.path);
    assert.equal(f.internals.nativeAuthRenewalTimer, undefined);
    await f.bridge.start();
    const before = JSON.parse(await readFile(f.path, "utf8"));
    const renewal = t.mock.method(f.internals, "writeNativeAuthState");
    t.mock.timers.tick(199);
    assert.equal(renewal.mock.callCount(), 0);
    t.mock.timers.tick(1);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(renewal.mock.callCount(), 1);
    await renewal.mock.calls[0]!.result;
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.notEqual(f.internals.nativeAuthRenewalTimer, timer);
    const after = JSON.parse(await readFile(f.path, "utf8"));
    assert.ok(after.createdAt > before.createdAt);
    assert.ok(after.expiresAt > before.expiresAt);
    assert.ok(f.internals.nativeAuthRenewalTimer);
  } finally { await f.bridge.stop(); }
});

test("stop drains a pending renewal then removes auth without later recreation", async () => {
  const f = await fixture();
  let release!: () => void, pending = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await f.bridge.start();
  const write = f.internals.writeNativeAuthState.bind(f.bridge);
  f.internals.writeNativeAuthState = async port => { pending = true; await gate; await write(port); };
  try {
    await until(() => pending);
    const stop = f.bridge.stop();
    assert.equal(f.internals.nativeAuthRenewalTimer, undefined);
    let stopped = false; void stop.then(() => { stopped = true; });
    await new Promise(resolve => setTimeout(resolve, 20)); assert.equal(stopped, false);
    release(); await stop; await absent(f.path);
    await new Promise(resolve => setTimeout(resolve, 120)); await absent(f.path);
  } finally { release(); await f.bridge.stop(); }
});

test("temporary renewal write failure reports no secrets and recovers next cycle", async t => {
  const f = await fixture();
  await f.bridge.start();
  const initial = JSON.parse(await readFile(f.path, "utf8"));
  const warning = t.mock.method(console, "warn", () => {});
  const write = f.internals.writeNativeAuthState.bind(f.bridge);
  let attempts = 0;
  f.internals.writeNativeAuthState = async port => {
    if (++attempts === 1) throw new Error(`private detail ${initial.secret}`);
    await write(port);
  };
  try {
    await until(async () => attempts >= 2 && JSON.parse(await readFile(f.path, "utf8")).createdAt > initial.createdAt);
    assert.equal(warning.mock.calls.length, 1);
    assert.match(String(warning.mock.calls[0].arguments[0]), /retrying/);
    assert.ok(!String(warning.mock.calls[0].arguments[0]).includes(initial.secret));
  } finally { await f.bridge.stop(); }
});

test("persistNativeAuthState false never creates an auth file or renewal timer", async () => {
  const f = await fixture(30, false);
  try {
    await f.bridge.start(); await f.bridge.start();
    await new Promise(resolve => setTimeout(resolve, 60));
    await absent(f.path); assert.equal(f.internals.nativeAuthRenewalTimer, undefined);
  } finally { await f.bridge.stop(); }
});

test("auth cleanup failure remains visible and does not prevent a successful restart", async () => {
  const f = await fixture(600);
  const remove = f.internals.removeNativeAuthState.bind(f.bridge);
  let failOnce = true;
  f.internals.removeNativeAuthState = async () => {
    if (failOnce) {
      failOnce = false;
      throw Object.assign(new Error("Auth file temporarily locked"), { code: "EPERM" });
    }
    await remove();
  };
  try {
    await f.bridge.start();
    await assert.rejects(f.bridge.stop(), { code: "EPERM" });
    assert.equal(f.bridge.endpoint, null);
    assert.equal(f.internals.nativeAuthRenewalTimer, undefined);
    const endpoint = await f.bridge.start();
    const state = JSON.parse(await readFile(f.path, "utf8"));
    assert.equal(state.port, endpoint.port);
    assert.equal((await fetch(`http://${endpoint.host}:${endpoint.port}/health`)).status, 200);
    await until(async () => JSON.parse(await readFile(f.path, "utf8")).createdAt > state.createdAt);
  } finally { await f.bridge.stop(); }
  await absent(f.path);
});

test("concurrent Windows relay snapshots and repeated starts share one valid transport", { timeout: 20000 }, async () => {
  const f = await fixture(60000);
  f.bridge.setStudentWorkflowHandler(async () => ({ ok: true, status: "snapshot_probe" }));
  try {
    const endpoint = await f.bridge.start();
    const before = await readFile(f.path, "utf8");
    const calls = Array.from({ length: 6 }, () => relay(f.path));
    const replies = await Promise.all(calls);
    for (const response of replies) {
      assert.equal(response.httpStatus, 200);
      assert.equal(response.status, "snapshot_probe");
    }
    await Promise.all(Array.from({ length: 9 }, async () => assert.deepEqual(await f.bridge.start(), endpoint)));
    assert.equal(before === await readFile(f.path, "utf8"), true);
  } finally { await f.bridge.stop(); }
  await absent(f.path);
});
