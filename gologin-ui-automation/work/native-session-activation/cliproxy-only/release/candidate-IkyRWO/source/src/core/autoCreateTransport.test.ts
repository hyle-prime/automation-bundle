import test from "node:test";
import assert from "node:assert/strict";
import { assertAutoCreateTransport, preflightAutoCreateStart, noiTransportSupportedInBuild } from "./autoCreateTransport.js";
import { AutoCreateSupervisor, type AutoCreateSupervisorDependencies } from "./autoCreateSupervisor.js";
import { normalizeAutoCreateSettings, type AutoCreateSnapshot, type AutoCreateRegistry } from "./autoCreateTypes.js";
import { AutoCreateProxyPool } from "./autoCreateProxyPool.js";
import { autoCreateStartErrorMessage } from "../desktop/renderer/autoCreateStartError.js";

const settings = normalizeAutoCreateSettings({ proxySource: "noi" });
const status = (mode: "paused" | "stopped", source: "noi" | "cliproxy", available = false) => ({
  mode, settings: { ...settings, proxySource: source }, noiTransportAvailable: available
} as AutoCreateSnapshot);

test("source build does not advertise a native transport that cannot start", () => {
  assert.equal(noiTransportSupportedInBuild(false, true), false);
  assert.equal(noiTransportSupportedInBuild(true, false), false);
  assert.equal(noiTransportSupportedInBuild(true, true), true);
});

test("disabled core transport rejects before account parsing, registry or effects", async () => {
  let reads = 0, writes = 0, creates = 0;
  const deps = { noiTransportAvailable: false,
    proxyPool: new AutoCreateProxyPool({ async fetchCandidates() { throw Error("pool must not run"); }, async probe() { return 1; } }),
    async loadRegistry() { reads++; throw Error("must not read"); },
    async saveRegistry() { writes++; throw Error("must not write"); },
    async createProfile() { creates++; throw Error("must not create"); }
  } as unknown as AutoCreateSupervisorDependencies;
  const supervisor = new AutoCreateSupervisor(deps);
  // Availability can change after the renderer preflight; core still fences it.
  await preflightAutoCreateStart(async () => status("stopped", "noi", true), settings);
  await assert.rejects(supervisor.start({ accountsText: "invalid secret", settings }), /AC_START_NOI_TRANSPORT_UNAVAILABLE/);
  assert.deepEqual({ reads, writes, creates }, { reads: 0, writes: 0, creates: 0 });
});

test("paused run settings determine admission, renderer selection cannot override them", async () => {
  await assert.rejects(preflightAutoCreateStart(async () => status("paused", "noi"), { ...settings, proxySource: "cliproxy" }), /AC_START_NOI_TRANSPORT_UNAVAILABLE/);
  await preflightAutoCreateStart(async () => status("paused", "cliproxy"), settings);
  await assert.rejects(preflightAutoCreateStart(async () => status("stopped", "cliproxy"), settings), /AC_START_NOI_TRANSPORT_UNAVAILABLE/);
  await preflightAutoCreateStart(async () => status("stopped", "noi"), { ...settings, proxySource: "cliproxy" });
});

test("failed read-only preflight retains account input and gives a fixed diagnostic", async () => {
  let input = "private account text", submitted = false;
  try {
    await preflightAutoCreateStart(async () => status("stopped", "noi"), settings);
    input = ""; submitted = true;
    assert.fail("must not dispatch");
  } catch (error) {
    const message = autoCreateStartErrorMessage(error, submitted);
    assert.match(message, /AC_START_NOI_TRANSPORT_UNAVAILABLE/);
    assert.match(message, /Input retained/);
    assert.doesNotMatch(message, /private account text/);
  }
  assert.equal(input, "private account text");
  assert.equal(submitted, false);
});

test("verified replacement can explicitly enable Nối; other modes remain usable", async () => {
  await preflightAutoCreateStart(async () => status("stopped", "noi", true), settings);
  assert.doesNotThrow(() => assertAutoCreateTransport("cliproxy", false));
  assert.doesNotThrow(() => assertAutoCreateTransport("trustsource", false));
  assert.doesNotThrow(() => assertAutoCreateTransport("noi", true));
});

test("core disabled transport blocks paused Nối without persisting, while Status and Stop remain callable", async () => {
  const { emptyAutoCreateRegistry } = await import("./autoCreateRegistry.js");
  let stored = emptyAutoCreateRegistry(), writes = 0;
  const supervisor = new AutoCreateSupervisor({
    noiTransportAvailable: false,
    proxyPool: new AutoCreateProxyPool({ async fetchCandidates() { return []; }, async probe() { return 1; } }),
    async loadRegistry() { return structuredClone(stored); },
    async saveRegistry(next: AutoCreateRegistry) { writes++; stored = structuredClone(next); return structuredClone(next); }
  } as unknown as AutoCreateSupervisorDependencies);
  await supervisor.status();
  const internal = supervisor as unknown as { settings: typeof settings; registry: typeof stored };
  internal.settings = settings;
  internal.registry.mode = "paused";
  await assert.rejects(supervisor.resume(), /AC_START_NOI_TRANSPORT_UNAVAILABLE/);
  assert.equal(writes, 0);
  assert.equal((await supervisor.status()).noiTransportAvailable, false);
  await supervisor.stop();
  assert.equal((await supervisor.status()).mode, "stopped");
});



test("restored paused Nối ownership overrides default legacy settings before setup", async () => {
  let setup = 0;
  const restored = { ...status("paused", "cliproxy"), retainedNoiOwners: true };
  await assert.rejects(async () => {
    await preflightAutoCreateStart(async () => restored, { ...settings, proxySource: "cliproxy" });
    setup++;
  }, /AC_START_NOI_TRANSPORT_UNAVAILABLE/);
  assert.equal(setup, 0);
  await preflightAutoCreateStart(async () => ({ ...restored, retainedNoiOwners: false }), settings);
});

test("core Resume rejects hydrated paused Nối owner even with default source", async () => {
  const { emptyAutoCreateRegistry } = await import("./autoCreateRegistry.js");
  const stored = emptyAutoCreateRegistry();
  stored.mode = "paused";
  stored.slots = [{ networkMode: "noi", slot: 1, operationId: "restored", state: "STARTING", loginAttempts: 0,
    proxyFailureCount: 0, createdAt: "", updatedAt: "" }];
  let writes = 0;
  const supervisor = new AutoCreateSupervisor({ noiTransportAvailable: false,
    proxyPool: new AutoCreateProxyPool({ async fetchCandidates() { return []; }, async probe() { return 1; } }),
    async loadRegistry() { return structuredClone(stored); },
    async saveRegistry(next: AutoCreateRegistry) { writes++; return next; }
  } as unknown as AutoCreateSupervisorDependencies);
  assert.equal((await supervisor.status()).retainedNoiOwners, true);
  await assert.rejects(supervisor.resume(), /AC_START_NOI_TRANSPORT_UNAVAILABLE/);
  assert.equal(writes, 0);
});


test("missing capability is unavailable and cleared-input reporting stays accurate", () => {
  assert.throws(() => assertAutoCreateTransport("noi", undefined), /AC_START_NOI_TRANSPORT_UNAVAILABLE/);
  const error = new Error("[AC_START_NOI_TRANSPORT_UNAVAILABLE]");
  assert.match(autoCreateStartErrorMessage(error, true), /Input cleared/);
  assert.doesNotMatch(autoCreateStartErrorMessage(error, true), /Input retained/);
});

test("stopped workflow reconciliation is reported before account submission", async () => {
  const current = { ...status("stopped", "noi", true), pendingNoiWorkflowCount: 64 };
  await assert.rejects(preflightAutoCreateStart(async () => current, settings), error =>
    autoCreateStartErrorMessage(error, false).includes("[AC_START_OWNER_RECONCILE] Input retained."));
  await preflightAutoCreateStart(async () => ({ ...current, pendingNoiWorkflowCount: 0 }), settings);
});
