import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import test from "node:test";
import { mkdtemp } from "node:fs/promises";
import { ChatGptExtensionBridge } from "./core/chatgptExtensionBridge.js";

type Listener<T> = (value: T) => void;
class FakeEvent<T> {
  listeners: Listener<T>[] = [];
  addListener(listener: Listener<T>) { this.listeners.push(listener); }
  emit(value: T) { for (const listener of this.listeners) listener(value); }
}
class FakePort {
  readonly onMessage = new FakeEvent<Record<string, unknown>>();
  readonly onDisconnect = new FakeEvent<void>();
  readonly posted: unknown[] = [];
  disconnected = false;
  postMessage(message: unknown) { this.posted.push(message); }
  disconnect() { this.disconnected = true; this.onDisconnect.emit(); }
}

async function clientApi() {
  const sourcePath = fileURLToPath(new URL("../extensions/chatgpt-login-helper/native_bridge_client.js", import.meta.url));
  const source = await readFile(sourcePath, "utf8");
  const context = vm.createContext({ setTimeout, clearTimeout, Promise });
  vm.runInContext(source, context, { filename: sourcePath });
  return (context as unknown as { GlaNativeBridgeClient: {
    createNativeBridgeTransport(options: Record<string, unknown>): { request(path: string, payload: unknown): Promise<Record<string, unknown>> };
  } }).GlaNativeBridgeClient;
}
async function turn() { await new Promise(resolve => setImmediate(resolve)); }
const TEST_CHANNELS = {
  control: { timeoutMs: 12_000, idleMs: 5 },
  slowUi: { timeoutMs: 30_000, idleMs: 5 },
  screenshot: { timeoutMs: 30_000, idleMs: 5 }
};

test("persistent native client preserves FIFO order and enforces its pending bound", async () => {
  const ports: FakePort[] = [];
  const runtime = { connectNative: () => { const port = new FakePort(); ports.push(port); return port; } };
  const client = (await clientApi()).createNativeBridgeTransport({ runtime, hostName: "test", maxPending: 2, channels: TEST_CHANNELS });
  const first = client.request("/extension-event", { sequence: 1 });
  const second = client.request("/credential-request", { sequence: 2 });
  const rejected = await client.request("/totp-request", { sequence: 3 });
  assert.equal(rejected.ok, false); assert.equal(rejected.reason, "native_queue_full");
  assert.equal(ports.length, 1); assert.equal(ports[0].posted.length, 1);
  ports[0].onMessage.emit({ ok: true, sequence: 1 }); await turn();
  assert.equal(ports[0].posted.length, 2);
  ports[0].onMessage.emit({ ok: true, sequence: 2 });
  assert.equal((await first).sequence, 1); assert.equal((await second).sequence, 2);
  await new Promise(resolve => setTimeout(resolve, 10)); assert.equal(ports[0].disconnected, true);
});

test("timeout retires the port generation, ignores its late reply, and reconnects only queued unsent work", async () => {
  const ports: FakePort[] = [];
  const runtime = { connectNative: () => { const port = new FakePort(); ports.push(port); return port; } };
  const client = (await clientApi()).createNativeBridgeTransport({
    runtime, hostName: "test", maxPending: 4,
    channels: { ...TEST_CHANNELS, control: { timeoutMs: 15, idleMs: 5 } }
  });
  const timedOut = client.request("/extension-event", { sequence: 1 });
  const queued = client.request("/credential-request", { sequence: 2 });
  const timeoutResult = await timedOut;
  assert.equal(timeoutResult.ok, false); assert.equal(timeoutResult.reason, "native_timeout");
  await turn();
  assert.equal(ports[0].disconnected, true); assert.equal(ports.length, 2);
  ports[0].onMessage.emit({ ok: true, sequence: "late" });
  ports[1].onMessage.emit({ ok: true, sequence: 2 });
  assert.equal((await queued).sequence, 2);
  assert.equal(ports[0].posted.length, 1); assert.equal(ports[1].posted.length, 1);
});

test("disconnect before a response fails posted work without replay; disconnect after a response cannot replace it", async () => {
  const ports: FakePort[] = [];
  const runtime: { lastError?: { message: string }; connectNative(): FakePort } = {
    connectNative() { const port = new FakePort(); ports.push(port); return port; }
  };
  const client = (await clientApi()).createNativeBridgeTransport({ runtime, hostName: "test", channels: TEST_CHANNELS });
  const uncertain = client.request("/extension-event", { sequence: 1 });
  runtime.lastError = { message: "host closed" }; ports[0].onDisconnect.emit(); delete runtime.lastError;
  assert.match(String((await uncertain).reason), /^native_disconnected_/);
  assert.equal(ports[0].posted.length, 1);
  const completed = client.request("/extension-event", { sequence: 2 }); await turn();
  ports[1].onMessage.emit({ ok: true, sequence: 2 });
  ports[1].onDisconnect.emit();
  assert.deepEqual(await completed, { ok: true, sequence: 2 });
});

test("slow UI and screenshot requests cannot head-of-line block control requests", async () => {
  const ports: FakePort[] = [];
  const runtime = { connectNative: () => { const port = new FakePort(); ports.push(port); return port; } };
  const client = (await clientApi()).createNativeBridgeTransport({ runtime, hostName: "test", channels: TEST_CHANNELS });
  const slow = client.request("/registration-window-activation", {});
  const control = client.request("/extension-event", {});
  const screenshot = client.request("/claim-screenshot", {});
  assert.equal(ports.length, 3); assert.ok(ports.every(port => port.posted.length === 1));
  ports[1].onMessage.emit({ ok: true, kind: "control" });
  assert.equal((await control).kind, "control");
  ports[0].onMessage.emit({ ok: true }); ports[2].onMessage.emit({ ok: true });
  await Promise.all([slow, screenshot]);
});

test("legacy sendNativeMessage is used only when connectNative is absent", async () => {
  const calls: unknown[] = [];
  const runtime = {
    sendNativeMessage(host: string, message: unknown, callback: (response: unknown) => void) {
      calls.push({ host, message }); callback({ ok: true, legacy: true });
    }
  };
  const client = (await clientApi()).createNativeBridgeTransport({ runtime, hostName: "legacy" });
  assert.deepEqual(await client.request("/extension-event", { value: 1 }), { ok: true, legacy: true });
  assert.equal(calls.length, 1);
});

function frame(value: unknown) {
  const payload = Buffer.from(JSON.stringify(value));
  const header = Buffer.alloc(4); header.writeUInt32LE(payload.length);
  return Buffer.concat([header, payload]);
}
function responses(child: ChildProcessWithoutNullStreams) {
  let buffered = Buffer.alloc(0);
  const waiting: Array<(value: Record<string, unknown>) => void> = [];
  const ready: Record<string, unknown>[] = [];
  child.stdout.on("data", chunk => {
    buffered = Buffer.concat([buffered, chunk]);
    while (buffered.length >= 4 && buffered.length >= 4 + buffered.readUInt32LE(0)) {
      const length = buffered.readUInt32LE(0);
      const value = JSON.parse(buffered.subarray(4, 4 + length).toString("utf8"));
      buffered = buffered.subarray(4 + length);
      const resolve = waiting.shift(); if (resolve) resolve(value); else ready.push(value);
    }
  });
  return () => ready.length ? Promise.resolve(ready.shift()!) : new Promise<Record<string, unknown>>(resolve => waiting.push(resolve));
}

test("persistent relay accepts fragmented consecutive frames, rereads rotated auth, and exits on EOF", async () => {
  const folder = await mkdtemp(join(tmpdir(), "gla-persistent-relay-"));
  const authPath = join(folder, "auth.json");
  const executable = fileURLToPath(new URL("../extensions/chatgpt-login-helper/native-host/gla_chatgpt_native_relay_persistent.exe", import.meta.url));
  const child = spawn(executable, [], { env: { ...process.env, GLA_CHATGPT_BRIDGE_AUTH_PATH: authPath }, windowsHide: true });
  const nextResponse = responses(child);
  let bridge = new ChatGptExtensionBridge({ portRange: [0], nativeAuthStatePath: authPath });
  bridge.setStudentWorkflowHandler(async () => ({ ok: true, status: "first_auth" }));
  try {
    await bridge.start();
    const firstFrame = frame({ path: "/student-workflow", payload: { action: "probe" } });
    for (const byte of firstFrame) child.stdin.write(Buffer.from([byte]));
    assert.equal((await nextResponse()).status, "first_auth");

    await bridge.stop();
    bridge = new ChatGptExtensionBridge({ portRange: [0], nativeAuthStatePath: authPath });
    bridge.setStudentWorkflowHandler(async () => ({ ok: true, status: "rotated_auth" }));
    await bridge.start();
    child.stdin.write(frame({ path: "/student-workflow", payload: { action: "probe" } }));
    assert.equal((await nextResponse()).status, "rotated_auth");
    child.stdin.end();
    const exitCode = await new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
    assert.equal(exitCode, 0);
  } finally {
    if (!child.killed) child.kill();
    await bridge.stop();
  }
});
