import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createECDH, createHash, createHmac, randomBytes } from "node:crypto";
import { rankCliproxy } from "../core/manualCliproxyLatency.js";
import { createNoiLatencyBridge } from "./noiLatencyBridge.js";

const preset = "a".repeat(32);
const origin = "chrome-extension://" + preset;
const id = () => randomBytes(16).toString("hex");
const firstBrowser = { pid: 12001, created: "133900000000000001" };
const otherBrowser = { pid: 12002, created: "133900000000000002" };

async function fixture(t: TestContext, rank: Parameters<typeof createNoiLatencyBridge>[0] =
  async () => { throw Error("Unexpected rank request"); }) {
  let now = 1_800_000_000_000;
  const bridge = createNoiLatencyBridge(rank, { port: 0, presetPairId: preset, now: () => now });
  t.after(() => bridge.close());
  assert.equal((await bridge.restore()).running, true);

  function admit(clientId = id()) {
    const client = createECDH("prime256v1");
    const claim = { origin, clientId, hello: client.generateKeys().toString("hex") };
    const admission = bridge.admitNative(claim);
    assert.ok(admission.ok);
    const key = createHash("sha256").update(client.computeSecret(Buffer.from(admission.hello, "hex")))
      .update(["noi-rank-v1", origin, clientId, claim.hello, admission.hello].join("\n")).digest();
    async function request(path: string, data: object) {
      const nonce = id(), stamp = String(now), body = JSON.stringify(data);
      const mac = createHmac("sha256", key).update(["request", path, nonce, stamp, body].join("\n")).digest("hex");
      const response = await fetch("http://127.0.0.1:" + bridge.boundPort() + path, { method: "POST", body,
        headers: { Origin: origin, "Content-Type": "application/json", "X-Noi-Client": clientId,
          "X-Noi-Nonce": nonce, "X-Noi-Time": stamp, "X-Noi-Mac": mac } });
      assert.equal(response.status, 200);
      return response.json();
    }
    async function start() {
      const ready = await request("/v1/ready", {});
      assert.equal(ready.paired, true);
      const job = { id: id(), epoch: ready.epoch };
      const reply = await request("/v1/start", { ...job, region: "VN", protocol: "http" });
      assert.equal(reply.ok, true);
      return { job, state: reply.state };
    }
    return { claim, admission, request, start,
      bind: (browser: typeof firstBrowser) => bridge.bindNativeBrowser(claim, admission, browser),
      release: () => bridge.releaseNativeSession(claim, admission) };
  }
  return { bridge, admit, advance: (ms: number) => { now += ms; } };
}

test("drain blocks on unknown pending admissions and malformed PIDs, without granting pairing", async t => {
  const { bridge, admit } = await fixture(t);
  assert.equal(bridge.isNativePidDrained(null), true);
  for (const pid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2147483648]) {
    assert.equal(bridge.isNativePidDrained(pid), false);
  }
  const pending = admit();
  assert.equal(bridge.isNativePidDrained(null), false);
  assert.equal(bridge.isNativePidDrained(otherBrowser.pid), false);
  for (const pid of [0, -1, 1.5, Number.NaN, 2147483648]) {
    assert.equal(pending.bind({ ...firstBrowser, pid }), false);
  }
  for (const created of ["", "0", "01", "-1", "123x", "9223372036854775808"]) {
    assert.equal(pending.bind({ ...firstBrowser, created }), false);
  }
  assert.equal(bridge.isNativePidDrained(otherBrowser.pid), false);
  const before = bridge.status();
  assert.equal(pending.bind(firstBrowser), true);
  assert.equal(bridge.isPendingNative(pending.claim, pending.admission), true);
  assert.equal(bridge.isNativePidDrained(firstBrowser.pid), false);
  assert.equal(bridge.isNativePidDrained(otherBrowser.pid), true);
  assert.deepEqual(bridge.status(), before);
  bridge.releasePendingNative(pending.claim, pending.admission);
  assert.equal(bridge.isNativePidDrained(null), true);
});

test("only the exact incarnation may bind and a mutable callback cannot move an existing binding", async t => {
  const { bridge, admit } = await fixture(t);
  const old = admit();
  assert.equal(old.release(), true);
  const next = admit(old.claim.clientId);
  assert.equal(old.bind(firstBrowser), false);
  assert.equal(bridge.bindNativeBrowser(next.claim, old.admission, firstBrowser), false);
  assert.equal(bridge.bindNativeBrowser({ ...next.claim, hello: old.claim.hello }, next.admission, firstBrowser), false);
  assert.equal(bridge.bindNativeBrowser({ ...next.claim, origin: origin + "x" }, next.admission, firstBrowser), false);
  assert.equal(bridge.bindNativeBrowser(next.claim, { ...next.admission, fingerprint: "invalid" }, firstBrowser), false);
  assert.equal(bridge.bindNativeBrowser(next.claim, { ok: false, error: "INVALID_INPUT" }, firstBrowser), false);
  assert.equal(bridge.isNativePidDrained(otherBrowser.pid), false);
  const browser = { ...firstBrowser };
  assert.equal(next.bind(browser), true);
  Object.assign(browser, otherBrowser);
  assert.equal(next.bind(firstBrowser), true);
  assert.equal(next.bind({ ...firstBrowser, created: otherBrowser.created }), false);
  assert.equal(next.bind(otherBrowser), false);
  assert.equal(old.release(), false);
  assert.equal(bridge.isNativePidDrained(firstBrowser.pid), false);
  assert.equal(bridge.isNativePidDrained(otherBrowser.pid), true);
  assert.equal(next.release(), true);
  assert.equal(bridge.isNativePidDrained(null), true);
});

test("all sessions for one browser must leave, and a different paired browser survives", async t => {
  const { bridge, admit } = await fixture(t);
  const a = admit(), b = admit(), survivor = admit();
  for (const peer of [a, b, survivor]) assert.equal((await peer.request("/v1/ready", {})).paired, true);
  assert.equal(a.bind(firstBrowser), true);
  assert.equal(b.bind(firstBrowser), true);
  assert.equal(survivor.bind(otherBrowser), true);
  assert.equal(a.release(), true);
  assert.equal(bridge.isNativePidDrained(firstBrowser.pid), false);
  assert.equal(b.release(), true);
  assert.equal(bridge.isNativePidDrained(firstBrowser.pid), true);
  assert.equal(bridge.isNativePidDrained(null), false);
  assert.equal(bridge.isNativePidDrained(otherBrowser.pid), false);
  assert.equal((await survivor.request("/v1/ready", {})).paired, true);
  assert.equal(bridge.status().nativeCapacity?.used, 1);
});

test("pending and paired lifetimes expire independently without permitting a late binding", async t => {
  const { bridge, admit, advance } = await fixture(t);
  const pending = admit(), paired = admit();
  assert.equal((await paired.request("/v1/ready", {})).paired, true);
  assert.equal(paired.bind(otherBrowser), true);
  advance(44_999);
  assert.equal(bridge.isNativePidDrained(firstBrowser.pid), false);
  advance(1);
  assert.equal(bridge.isNativePidDrained(firstBrowser.pid), true);
  assert.equal(pending.bind(firstBrowser), false);
  assert.equal(bridge.isNativePidDrained(null), false);
  advance(7_200_000 - 45_000);
  assert.equal(bridge.isNativePidDrained(null), true);
  assert.equal(paired.bind(otherBrowser), false);
  assert.equal(bridge.status().nativeCapacity?.used, 0);
});

function heldRank() {
  let finish!: () => void;
  const done = new Promise<void>(resolve => { finish = resolve; });
  const signals: AbortSignal[] = [];
  const rank: Parameters<typeof createNoiLatencyBridge>[0] = async (_input, options) => {
    signals.push(options!.signal!);
    await done;
    throw Error("Fake operation settled");
  };
  return { rank, signals, settle: async () => { finish(); await new Promise<void>(resolve => setImmediate(resolve)); } };
}

test("a canceled rank blocks its own PID until settlement even after replacement and queue cancellation", async t => {
  const held = heldRank();
  const { bridge, admit } = await fixture(t, held.rank);
  t.after(held.settle);
  const running = admit(), queued = admit();
  assert.equal((await running.start()).state, "running");
  assert.equal(running.bind(firstBrowser), true);
  assert.equal(queued.bind(otherBrowser), true);
  assert.equal((await queued.start()).state, "queued");
  assert.equal(queued.release(), true);
  assert.equal(bridge.isNativePidDrained(otherBrowser.pid), true);
  assert.equal(running.release(), true);
  assert.equal(held.signals.length, 1);
  assert.equal(held.signals[0].aborted, true);
  assert.equal(bridge.status().nativeCapacity?.used, 0);
  assert.equal(bridge.isNativePidDrained(null), false);
  assert.equal(bridge.isNativePidDrained(firstBrowser.pid), false);
  assert.equal(bridge.isNativePidDrained(otherBrowser.pid), true);
  const replacement = admit(running.claim.clientId);
  assert.equal(replacement.bind(otherBrowser), true);
  assert.equal(bridge.isNativePidDrained(firstBrowser.pid), false);
  await held.settle();
  assert.equal(held.signals.length, 1);
  assert.equal(bridge.isNativePidDrained(firstBrowser.pid), true);
  assert.equal(bridge.isNativePidDrained(otherBrowser.pid), false);
  assert.equal(replacement.release(), true);
  assert.equal(bridge.isNativePidDrained(null), true);
});

test("an unbound canceled rank still blocks all drain checks across bridge close and restore", async t => {
  const held = heldRank();
  const { bridge, admit } = await fixture(t, held.rank);
  t.after(held.settle);
  const running = admit();
  const { job } = await running.start();
  assert.equal((await running.request("/v1/cancel", job)).state, "canceled");
  assert.equal(held.signals[0].aborted, true);
  await bridge.close();
  assert.equal(bridge.isNativePidDrained(firstBrowser.pid), false);
  assert.equal(bridge.isNativePidDrained(null), false);
  assert.equal((await bridge.restore()).running, true);
  assert.equal(running.bind(firstBrowser), false);
  assert.equal(bridge.isNativePidDrained(otherBrowser.pid), false);
  await held.settle();
  assert.equal(bridge.isNativePidDrained(null), true);
  assert.equal(bridge.isNativePidDrained(otherBrowser.pid), true);
});

test("an expired running rank remains a blocker and drain observation does not trigger cancellation", async t => {
  const held = heldRank();
  const { bridge, admit, advance } = await fixture(t, held.rank);
  t.after(held.settle);
  const running = admit();
  assert.equal(running.bind(firstBrowser), true);
  assert.equal((await running.start()).state, "running");
  advance(7_200_000);
  assert.equal(bridge.isNativePidDrained(firstBrowser.pid), false);
  assert.equal(bridge.isNativePidDrained(otherBrowser.pid), true);
  assert.equal(held.signals[0].aborted, false);
  assert.equal(bridge.status().nativeCapacity?.used, 0);
  assert.equal(held.signals[0].aborted, true);
  assert.equal(bridge.isNativePidDrained(null), false);
  await held.settle();
  assert.equal(bridge.isNativePidDrained(null), true);
});

test("native Nối ranks one Cliproxy pool and returns the fastest public endpoint", async t => {
  const requests: URL[] = [];
  const { admit } = await fixture(t, (input, deps) => rankCliproxy(input, {
    ...deps,
    fetch: async url => {
      requests.push(new URL(String(url)));
      return new Response("8.8.8.8:80\n1.1.1.1:8080");
    },
    probe: async (host, protocol) => protocol !== "http" ? null : host === "8.8.8.8:80" ? 80 : 15
  }));
  const peer = admit();
  peer.bind(firstBrowser);
  const { job } = await peer.start();
  const status = await peer.request("/v1/status", job);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].origin + requests[0].pathname, "https://api.cliproxy.io/white/api");
  assert.deepEqual(Object.fromEntries(requests[0].searchParams),
    { region: "VN", num: "20", time: "10", format: "n", type: "txt" });
  assert.deepEqual(status, { ok: true, state: "done",
    winner: { proxy: "1.1.1.1:8080", protocol: "http", ms: 15, tested: 2, failed: 0 } });
});
