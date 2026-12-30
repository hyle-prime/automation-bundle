import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ChatGptExtensionBridge, nativeAuthFailureFields } from "./core/chatgptExtensionBridge.js";

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "auth-io-"));
  const path = join(dir, "auth.json");
  let now = 1000;
  const bridge = new ChatGptExtensionBridge({ nativeAuthStatePath: path, credentialTtlMs: 600, now: () => now });
  const io = bridge as unknown as {
    queueNativeAuthStateWrite(port: number): Promise<void>;
    replaceNativeAuthState(path: string, replace?: typeof rename, wait?: () => Promise<void>): Promise<void>;
  };
  return { dir, path, io, bridge, tick: (ms: number) => { now += ms; }, read: () => readFile(path, "utf8") };
}

test("auth reuse validates disk and skips redundant replacements until renewal", async t => {
  const f = await fixture();
  t.after(() => rm(f.dir, { recursive: true }));
  const spy = t.mock.method(f.io, "replaceNativeAuthState");
  const save = (port = 1234) => f.io.queueNativeAuthStateWrite(port);
  await save();
  const original = await f.read();
  f.tick(199);
  await Promise.all([save(), save(), save()]);
  assert.equal(spy.mock.callCount(), 1);
  assert.ok(await f.read() === original);
  f.tick(1);
  await save();
  assert.equal(JSON.parse(await f.read()).expiresAt, 1800);
  await unlink(f.path);
  await save();
  await writeFile(f.path, "{}");
  await save();
  assert.equal(JSON.parse(await f.read()).version, 1);
  await save(1235);
  assert.equal(JSON.parse(await f.read()).port, 1235);
  assert.equal(spy.mock.callCount(), 5);
});

test("exhausted rename reports only safe metadata and preserves the previous file", async t => {
  const f = await fixture();
  t.after(() => rm(f.dir, { recursive: true }));
  await f.io.queueNativeAuthStateWrite(1234);
  const original = await f.read();
  const replace = f.io.replaceNativeAuthState.bind(f.io);
  f.io.replaceNativeAuthState = path => replace(path, async () => {
    throw Object.assign(new Error("canary"), { code: "EPERM", syscall: "rename", path: "canary" });
  }, async () => {});
  f.tick(200);
  await assert.rejects(f.io.queueNativeAuthStateWrite(1234), (error: any) => {
    assert.deepEqual(nativeAuthFailureFields(new Error("init", {cause: error})), {
      authCode: "EPERM", authOperation: "auth_replace", authSyscall: "rename", authAttempts: 7
    });
    assert.equal(nativeAuthFailureFields(Object.assign(new Error("private"), { operation: "auth_replace" })), undefined);
    assert.equal(error.code, "EPERM");
    assert.equal(error.syscall, "rename");
    assert.equal(error.operation, "auth_replace");
    assert.equal(error.attempts, 7);
    assert.doesNotMatch(String(error) + JSON.stringify(error), /canary/);
    return true;
  });
  assert.ok(await f.read() === original);
  assert.deepEqual((await readdir(f.dir)).filter(name => name.endsWith(".tmp")), []);
  assert.ok((await readdir(f.dir)).includes("auth.json"));
  f.io.replaceNativeAuthState = replace;
  await f.io.queueNativeAuthStateWrite(1234);
  assert.equal(JSON.parse(await f.read()).expiresAt, 1800);
});

test("shutdown of a prior publisher preserves a replacement publication", async t => {
  const f = await fixture();
  t.after(() => rm(f.dir, { recursive: true }));
  await f.io.queueNativeAuthStateWrite(1234);
  const replacement = new ChatGptExtensionBridge({ nativeAuthStatePath: f.path });
  const second = replacement as unknown as typeof f.io;
  await second.queueNativeAuthStateWrite(1235);
  const after = await f.read();
  await (f.io as unknown as { removeNativeAuthState(): Promise<void> }).removeNativeAuthState();
  assert.ok(await f.read() === after);
  assert.equal(JSON.parse(after).port, 1235);
});

test("auth refresh returns to the base lease once the last long job ends", async t => {
  const f = await fixture();
  t.after(() => rm(f.dir, { recursive: true }));
  const spy = t.mock.method(f.io, "replaceNativeAuthState");
  const publish = () => f.io.queueNativeAuthStateWrite(1234);
  await publish();
  const nonce = "d".repeat(48);
  f.bridge.registerJob({ nonce, profileName: "fixture", loginUntilStopped: true,
    account: { username: "offline@example.invalid", password: "synthetic", totpSecret: "" } });
  await publish();
  f.tick(400);
  await publish();
  assert.ok(JSON.parse(await f.read()).expiresAt > 2000);
  assert.equal(spy.mock.callCount(), 2);
  f.bridge.clearNonce(nonce);
  await publish();
  assert.equal(JSON.parse(await f.read()).expiresAt, 2000);
  assert.equal(spy.mock.callCount(), 3);
});
