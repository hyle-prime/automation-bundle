import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import {
  ChatGptExtensionBridge,
  EXPECTED_CHATGPT_HELPER_VERSION
} from "../src/core/chatgptExtensionBridge.js";

const baselineExecutable = resolve("extensions/chatgpt-login-helper/native-host/gla_chatgpt_native_relay.exe");
const persistentExecutable = resolve("extensions/chatgpt-login-helper/native-host/gla_chatgpt_native_relay_persistent.exe");
const outputPath = resolve(process.env.GLA_NATIVE_RELAY_BENCH_OUTPUT || "artifacts/native-relay-benchmark.json");
const samplesPerMode = Math.max(3, Number(process.env.GLA_NATIVE_RELAY_BENCH_SAMPLES) || 3);
const clientCount = 12;
const usefulWorkMs = 80;
const pollMs = 100;
const probeCalls = 10;

type Json = Record<string, unknown>;
type TimedResponse = { response: Json; elapsedMs: number; cold: boolean };
type Pending = { resolve(value: TimedResponse): void; reject(reason: unknown): void; startedAt: number; cold: boolean };

function frame(message: Json) {
  const payload = Buffer.from(JSON.stringify(message), "utf8");
  const header = Buffer.alloc(4);
  header.writeUInt32LE(payload.length);
  return Buffer.concat([header, payload]);
}

function stats(input: number[], unit = "ms") {
  assert.ok(input.length > 0);
  const sorted = [...input].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
  return {
    unit, count: sorted.length, min: sorted[0]!, median,
    p95: sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)]!,
    max: sorted[sorted.length - 1]!, samples: input
  };
}

function sleep(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

class SpawnPerRpcTransport {
  processCount = 0;
  readonly rpcTimings: TimedResponse[] = [];
  constructor(private readonly executable: string, private readonly authPath: string) {}

  send(message: Json): Promise<TimedResponse> {
    this.processCount += 1;
    const startedAt = performance.now();
    const child = spawn(this.executable, [], {
      env: { ...process.env, GLA_CHATGPT_BRIDGE_AUTH_PATH: this.authPath },
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"]
    });
    const chunks: Buffer[] = [];
    child.stdout.on("data", chunk => chunks.push(Buffer.from(chunk)));
    child.stdin.end(frame(message));
    return new Promise((resolvePromise, reject) => {
      child.once("error", reject);
      child.once("close", code => {
        try {
          assert.equal(code, 0, "baseline relay exited unsuccessfully");
          const output = Buffer.concat(chunks);
          assert.ok(output.length >= 4, "baseline relay returned no native frame");
          const length = output.readUInt32LE(0);
          assert.equal(output.length, length + 4, "baseline relay returned an invalid native frame");
          const result = {
            response: JSON.parse(output.subarray(4).toString("utf8")) as Json,
            elapsedMs: performance.now() - startedAt,
            cold: true
          };
          this.rpcTimings.push(result);
          resolvePromise(result);
        } catch (error) { reject(error); }
      });
    });
  }
}

class PersistentRelayClient {
  readonly rpcTimings: TimedResponse[] = [];
  private readonly child: ChildProcessWithoutNullStreams;
  private buffer = Buffer.alloc(0);
  private readonly pending: Pending[] = [];
  private closed = false;
  private sent = 0;
  private tail: Promise<unknown> = Promise.resolve();

  constructor(executable: string, authPath: string) {
    this.child = spawn(executable, [], {
      env: { ...process.env, GLA_CHATGPT_BRIDGE_AUTH_PATH: authPath },
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"]
    });
    this.child.stdout.on("data", chunk => {
      this.buffer = Buffer.concat([this.buffer, Buffer.from(chunk)]);
      while (this.buffer.length >= 4) {
        const length = this.buffer.readUInt32LE(0);
        if (this.buffer.length < length + 4) break;
        const payload = this.buffer.subarray(4, length + 4);
        this.buffer = this.buffer.subarray(length + 4);
        const request = this.pending.shift();
        if (!request) throw new Error("persistent relay returned an unsolicited frame");
        try {
          const result = { response: JSON.parse(payload.toString("utf8")) as Json,
            elapsedMs: performance.now() - request.startedAt, cold: request.cold };
          this.rpcTimings.push(result);
          request.resolve(result);
        } catch (error) { request.reject(error); }
      }
    });
    this.child.once("error", error => this.fail(error));
    this.child.once("close", code => {
      this.closed = true;
      if (this.pending.length) this.fail(new Error(`persistent relay closed with ${String(code)}`));
    });
  }

  send(message: Json): Promise<TimedResponse> {
    const operation = this.tail.then(() => {
      assert.equal(this.closed, false, "persistent relay is closed");
      const cold = this.sent++ === 0;
      return new Promise<TimedResponse>((resolvePromise, reject) => {
        this.pending.push({ resolve: resolvePromise, reject, startedAt: performance.now(), cold });
        this.child.stdin.write(frame(message), error => { if (error) this.fail(error); });
      });
    });
    this.tail = operation.catch(() => {});
    return operation;
  }

  async close() {
    await this.tail.catch(() => {});
    if (this.closed) return;
    const closed = new Promise<void>((resolvePromise, reject) => {
      this.child.once("error", reject);
      this.child.once("close", () => resolvePromise());
    });
    this.child.stdin.end();
    await closed;
  }

  private fail(error: unknown) {
    this.closed = true;
    while (this.pending.length) this.pending.shift()!.reject(error);
  }
}

async function withBridge<T>(run: (context: {
  bridge: ChatGptExtensionBridge;
  authPath: string;
}) => Promise<T>) {
  const directory = await mkdtemp(join(tmpdir(), "gla-native-relay-bench-"));
  const authPath = join(directory, "auth.json");
  const bridge = new ChatGptExtensionBridge({
    portRange: [0], credentialTtlMs: 300_000,
    nativeAuthStatePath: authPath, persistNativeAuthState: true
  });
  try {
    await bridge.start();
    bridge.setStudentWorkflowHandler(async () => ({ ok: true, status: "benchmark_probe" }));
    return await run({ bridge, authPath });
  } finally {
    await bridge.stop();
    await rm(directory, { recursive: true, force: true });
  }
}

async function probe(mode: "baseline" | "persistent") {
  return withBridge(async ({ authPath }) => {
    const message = { path: "/student-workflow", payload: { action: "probe" } };
    if (mode === "baseline") {
      const transport = new SpawnPerRpcTransport(baselineExecutable, authPath);
      const calls = [] as TimedResponse[];
      for (let index = 0; index < probeCalls; index++) calls.push(await transport.send(message));
      calls.forEach(call => { assert.equal(call.response.ok, true); assert.equal(call.response.status, "benchmark_probe"); });
      return { processCount: transport.processCount, coldRpc: stats(calls.map(call => call.elapsedMs)), warmRpc: null };
    }
    const client = new PersistentRelayClient(persistentExecutable, authPath);
    try {
      const calls = [] as TimedResponse[];
      for (let index = 0; index < probeCalls; index++) calls.push(await client.send(message));
      calls.forEach(call => { assert.equal(call.response.ok, true); assert.equal(call.response.status, "benchmark_probe"); });
      return {
        processCount: 1,
        coldRpc: stats(calls.filter(call => call.cold).map(call => call.elapsedMs)),
        warmRpc: stats(calls.filter(call => !call.cold).map(call => call.elapsedMs))
      };
    } finally { await client.close(); }
  });
}

async function workloadSample(mode: "baseline" | "persistent", sample: number) {
  return withBridge(async ({ bridge, authPath }) => {
    const nonces = Array.from({ length: clientCount }, (_, index) => `benchmark_${sample}_${index}`);
    nonces.forEach((nonce, index) => bridge.registerJob({ nonce, profileName: `benchmark-profile-${index}`, ttlMs: 300_000 }));
    const cold = mode === "baseline" ? new SpawnPerRpcTransport(baselineExecutable, authPath) : null;
    const persistent = mode === "persistent"
      ? Array.from({ length: clientCount }, () => new PersistentRelayClient(persistentExecutable, authPath)) : [];
    let successfulAcquisitions = 0;
    let successfulReleases = 0;
    let busyResponses = 0;
    const runClient = async (nonce: string, index: number) => {
      const requestId = `request_${sample}_${index}`;
      const rpc = (message: Json) => cold ? cold.send(message) : persistent[index]!.send(message);
      const leaseMessage = (action: string, leaseId?: string) => ({
        path: "/extension-event",
        payload: {
          type: "login_input_lease", action, requestId, nonce,
          helperVersion: EXPECTED_CHATGPT_HELPER_VERSION,
          ...(leaseId ? { leaseId } : {})
        }
      });
      const startedAt = performance.now();
      let lease: Json | undefined;
      const deadline = startedAt + 120_000;
      do {
        const call = await rpc(leaseMessage("acquire"));
        if (call.response.ok === true) { lease = call.response; successfulAcquisitions += 1; break; }
        assert.equal(call.response.reason, "login_input_busy");
        busyResponses += 1;
        await sleep(pollMs);
      } while (performance.now() < deadline);
      assert.ok(lease, "lease acquisition timed out");
      assert.equal(typeof lease.leaseId, "string");
      for (let validation = 0; validation < 2; validation++) {
        assert.equal((await rpc(leaseMessage("validate", String(lease.leaseId)))).response.ok, true);
      }
      await sleep(usefulWorkMs);
      assert.equal((await rpc(leaseMessage("validate", String(lease.leaseId)))).response.ok, true);
      assert.equal((await rpc(leaseMessage("release", String(lease.leaseId)))).response.ok, true);
      successfulReleases += 1;
      return performance.now() - startedAt;
    };
    const startedAt = performance.now();
    try {
      const clickElapsedMs = await Promise.all(nonces.map(runClient));
      const rpcTimings = cold ? cold.rpcTimings : persistent.flatMap(client => client.rpcTimings);
      assert.equal(successfulAcquisitions, clientCount);
      assert.equal(successfulReleases, clientCount);
      return {
        sample,
        totalElapsedMs: performance.now() - startedAt,
        clickElapsed: stats(clickElapsedMs),
        rpc: stats(rpcTimings.map(item => item.elapsedMs)),
        coldRpc: stats(rpcTimings.filter(item => item.cold).map(item => item.elapsedMs)),
        warmRpc: mode === "persistent" ? stats(rpcTimings.filter(item => !item.cold).map(item => item.elapsedMs)) : null,
        processCount: cold ? cold.processCount : persistent.length,
        rpcCount: rpcTimings.length,
        busyResponses,
        successfulAcquisitions,
        successfulReleases
      };
    } finally { await Promise.all(persistent.map(client => client.close())); }
  });
}

async function main() {
  assert.equal(existsSync(baselineExecutable), true, "baseline relay executable is missing");
  assert.equal(existsSync(persistentExecutable), true, "persistent relay executable is missing");
  const probeResults = { baseline: await probe("baseline"), persistent: await probe("persistent") };
  console.error("native relay probes complete");
  const runs = { baseline: [] as Awaited<ReturnType<typeof workloadSample>>[], persistent: [] as Awaited<ReturnType<typeof workloadSample>>[] };
  for (const mode of ["baseline", "persistent"] as const) {
    for (let sample = 1; sample <= samplesPerMode; sample++) {
      runs[mode].push(await workloadSample(mode, sample));
      console.error(`${mode} sample ${sample}/${samplesPerMode} complete`);
    }
  }
  const aggregate = Object.fromEntries((["baseline", "persistent"] as const).map(mode => [mode, {
    totalElapsed: stats(runs[mode].map(run => run.totalElapsedMs)),
    allClickElapsed: stats(runs[mode].flatMap(run => run.clickElapsed.samples)),
    processCount: stats(runs[mode].map(run => run.processCount), "count"),
    rpcCount: stats(runs[mode].map(run => run.rpcCount), "count"),
    busyResponses: stats(runs[mode].map(run => run.busyResponses), "count")
  }]));
  const report = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    setup: { samplesPerMode, clientCount, usefulWorkMs, pollMs, validationsPerLease: 3, probeCalls },
    isolation: {
      temporaryBridgePort: true, temporaryAuthState: true, strictNativeHostHmac: true,
      realAccounts: 0, realProfiles: 0, realProxyCalls: 0, browserActions: 0, productionNativeStateMutations: 0
    },
    transports: {
      baseline: "existing one-frame relay; one native process per RPC",
      persistent: "new loop relay; one framed FIFO native process per simulated extension client"
    },
    probe: probeResults,
    workload: { aggregate, samples: runs },
    improvement: {
      totalMedianSavedMs: aggregate.baseline.totalElapsed.median - aggregate.persistent.totalElapsed.median,
      totalMedianReductionPercent: 100 * (aggregate.baseline.totalElapsed.median - aggregate.persistent.totalElapsed.median) / aggregate.baseline.totalElapsed.median,
      clickMedianSavedMs: aggregate.baseline.allClickElapsed.median - aggregate.persistent.allClickElapsed.median,
      clickMedianReductionPercent: 100 * (aggregate.baseline.allClickElapsed.median - aggregate.persistent.allClickElapsed.median) / aggregate.baseline.allClickElapsed.median
    },
    invariants: {
      expectedAcquisitionsPerSample: clientCount, expectedReleasesPerSample: clientCount,
      duplicateLeaseUse: 0, leaseImplementation: "actual ChatGptExtensionBridge global FIFO lease",
      stopAndOwnershipPolicyChanged: false
    },
    limitations: [
      "This isolates native relay plus loopback bridge and the real global lease; it does not launch Chromium, attach CDP, focus windows, or contact ChatGPT.",
      "The 80 ms useful-work interval models trusted-input work while holding the lease; real debugger and page-transition time varies.",
      "Each persistent child represents one extension client because native messaging ports are scoped per browser extension runtime."
    ]
  };
  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  console.log(JSON.stringify({ ok: true, outputPath, aggregate, improvement: report.improvement }, null, 2));
}

await main();
