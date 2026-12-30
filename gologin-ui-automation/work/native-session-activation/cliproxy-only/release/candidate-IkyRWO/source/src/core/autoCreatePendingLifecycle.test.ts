import assert from "node:assert/strict";
import test from "node:test";
import { AutoCreateSupervisor, type AutoCreateSupervisorDependencies } from "./autoCreateSupervisor.js";
import { AutoCreateProxyPool } from "./autoCreateProxyPool.js";
import { emptyAutoCreateRegistry, isAutoCreateRegistry } from "./autoCreateRegistry.js";
import type { AutoCreateAccountRuntime, AutoCreatePersistedSlot, AutoCreateRegistry } from "./autoCreateTypes.js";

type Path = "direct" | "pending";
type Observation = "APPLIED" | "PENDING" | "UNKNOWN" | "REJECTED";
type Harness = {
  registry: AutoCreateRegistry;
  accounts: Map<string, AutoCreateAccountRuntime>;
  controller: AbortController;
  pendingLoginTasks: Set<Promise<void>>;
  pendingNoiProxies: Map<string, unknown>;
  executeNoiAccount(slot: AutoCreatePersistedSlot, account: AutoCreateAccountRuntime,
    signal: AbortSignal, generation: number): Promise<void>;
  activeReconcileTasks: Map<string, Promise<void>>;
  scheduleNoiProxyStatuses(signal: AbortSignal, generation: number): void;
};

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function fixture(path: Path, hooks: {
  completion?: Promise<never>;
  status?: () => Promise<Observation>;
  waiting?: () => boolean;
  connectivity?: () => Promise<boolean>;
  login?: () => Promise<boolean>;
  fault?: (next: AutoCreatePersistedSlot) => "before" | "after" | undefined;
} = {}) {
  let now = Date.UTC(2026, 0, 1);
  const date = new Date(now).toISOString();
  const account: AutoCreateAccountRuntime = { correlationId: "runtime", account: {
    username: "", password: "", totpSecret: ""
  }, state: "reserved", attempts: 0 };
  const slot: AutoCreatePersistedSlot = { slot: 1, operationId: "owned", ownerGeneration: 3, ownerRevision: 1,
    networkMode: "noi", state: "CREATING", accountRuntimeId: "runtime", accountCorrelationId: "claim",
    accountState: "reserved", loginAttempts: 0, proxyFailureCount: 0, createdAt: date, updatedAt: date };
  let disk: AutoCreateRegistry = { ...emptyAutoCreateRegistry(1, date), runId: "run", generation: 3,
    mode: "running", slots: [structuredClone(slot)] };
  const applied: string[] = [], observed: string[] = [], loginEffects: string[] = [];
  const writes: AutoCreatePersistedSlot[] = [];
  const checks: string[] = [];
  const deps: AutoCreateSupervisorDependencies = {
    proxyPool: new AutoCreateProxyPool({ async fetchCandidates() { return []; }, async probe() { return 0; } }),
    now: () => now, schedule: () => 1, clearSchedule: () => {},
    loadRegistry: async () => ({ ...structuredClone(disk), mode: "stopped" }),
    saveRegistry: async registry => {
      const row = registry.slots[0];
      writes.push(structuredClone(row));
      const failure = hooks.fault?.(row);
      if (failure === "before") throw Error("offline pre-commit fault");
      disk = structuredClone(registry);
      if (failure === "after") throw Error("offline lost commit acknowledgement");
      return structuredClone(disk);
    },
    experimentalNoiAdapter: () => ({
      loginCompletion: hooks.completion,
      waitingForWindows: hooks.waiting,
      async createDirect(owner, _signal, record) {
        const profile = { name: "offline", profileId: "0123456789abcdef01234567",
          accountCorrelationId: "claim", accountJobId: owner.operationId };
        await record?.(profile);
        return profile;
      },
      async bindProfile() { return true; },
      async withBoundOwner(_owner, _profile, signal, run) {
        return run(signal, { claim: { nonce: "n", attemptId: "a", tabId: 1, documentId: "doc" },
          helperSession: { clientId: "client", hello: "hello" }, command: async () => "unused" });
      },
      async requestProxy(_owner, _profile, id) {
        applied.push(id);
        return path === "direct" ? "APPLIED" : "PENDING";
      },
      async readProxyStatus(_owner, _profile, id) {
        observed.push(id);
        return hooks.status ? hooks.status() : "APPLIED";
      },
      async verifyConnectivity(_owner, _profile, id) {
        checks.push(id);
        return hooks.connectivity ? hooks.connectivity() : true;
      },
      async beginLogin(_owner, profile) {
        loginEffects.push(profile.profileId);
        return hooks.login ? hooks.login() : true;
      }
    }),
    async inspectProfile() { return "running"; },
    async healthCheck() { return null; },
    async createProfile() { throw Error("unexpected legacy create"); },
    async retryProfile() { throw Error("unexpected legacy retry"); },
    async rotateRunningProfile() { throw Error("unexpected rotation"); },
    async stopOwnedProfile() { throw Error("unexpected cleanup"); },
    async deleteProfileCache() { throw Error("unexpected deletion"); }
  };
  const supervisor = new AutoCreateSupervisor(deps);
  const runner = supervisor as unknown as Harness;
  runner.registry = structuredClone(disk);
  runner.accounts.set("runtime", account);
  const start = () => runner.executeNoiAccount(slot, account, runner.controller.signal, 3);
  const poll = async (advance = 3000) => {
    now += advance;
    runner.scheduleNoiProxyStatuses(runner.controller.signal, 3);
    await Promise.all(runner.activeReconcileTasks.values());
  };
  return { start, poll, runner, supervisor, account, applied, observed, loginEffects, checks, writes,
    advance: (ms: number) => { now += ms; },
    restart: () => new AutoCreateSupervisor(deps), saved: () => structuredClone(disk.slots[0]),
    valid: () => isAutoCreateRegistry(disk),
    async drive() { await start(); if (path === "pending") await poll(); }
  };
}

type Fixture = ReturnType<typeof fixture>;

function assertReview(f: Fixture, login: boolean) {
  const saved = f.saved();
  assert.equal(saved.state, "STALE_ISOLATED");
  assert.equal(saved.reviewReason, login ? "login_unconfirmed" : "retry_unconfirmed");
  assert.equal(saved.accountCorrelationId, "claim");
  assert.equal(saved.noiRequestId, f.applied[0]);
  assert.equal(saved.closeIntentId, undefined);
  assert.equal(f.supervisor.snapshot().slots[0].reviewReason, saved.reviewReason);
  assert.equal(f.runner.pendingNoiProxies.size, 0);
  assert.equal(f.valid(), true);
  assert.equal(f.applied.length, 1);
  assert.ok(f.observed.every(id => id === saved.noiRequestId));
  assert.ok(!f.writes.some(row => row.state === "CLEANUP_PENDING"));
}

for (const path of ["direct", "pending"] as const) {
  for (const step of ["connectivity", "login"] as const) {
    for (const failure of ["false", "throw"] as const) {
      test(`Nối ${path} ${step} ${failure} retains last intent for review across restart`, async () => {
        const f = fixture(path, { [step]: async () => {
          if (failure === "throw") throw Error("receiver acknowledgement lost");
          return false;
        } });
        await f.drive();
        const login = step === "login";
        assert.deepEqual(f.checks, f.applied);
        assert.equal(f.loginEffects.length, login ? 1 : 0);
        assert.equal(f.saved().noiStage, login ? "LOGIN_MAY_HAVE_RUN" : "CONNECTIVITY_PENDING");
        assertReview(f, login);
        const restarted = f.restart();
        const snapshot = await restarted.status();
        assert.equal(snapshot.mode, "stopped");
        assert.equal(snapshot.slots[0].reviewReason, f.saved().reviewReason);
        assert.equal(snapshot.reservedSlots, 1);
        await f.poll();
        assert.equal(f.loginEffects.length, login ? 1 : 0);
        assert.equal(f.applied.length, 1);
      });
    }
  }
}

test("Nối pending polls same UUID until fresh evidence then dispatches once", async () => {
  let reads = 0;
  const f = fixture("pending", { status: async () => ++reads === 1 ? "PENDING" : "APPLIED" });
  await f.start();
  await f.poll();
  await f.poll(0);
  assert.equal(f.observed.length, 1);
  assert.equal(f.loginEffects.length, 0);
  await f.poll(10_000);
  await f.poll();
  assert.equal(f.applied.length, 1);
  assert.deepEqual(f.observed, [f.applied[0], f.applied[0]]);
  assert.deepEqual(f.checks, f.applied);
  assert.equal(f.loginEffects.length, 1);
  assert.equal(f.saved().noiStage, "LOGIN_DISPATCHED");
  assert.equal(f.runner.pendingNoiProxies.size, 0);
});

test("Nối pending expiration rejects even APPLIED after a suspended clock", async () => {
  const f = fixture("pending");
  await f.start();
  await f.poll(86_400_000);
  assert.equal(f.checks.length, 0);
  assert.equal(f.loginEffects.length, 0);
  assertReview(f, false);
});

for (const mutation of ["owner", "request", "abort"] as const) {
  test(`Nối ignores late APPLIED after ${mutation} fence changes`, async () => {
    const entered = deferred(), release = deferred();
    const f = fixture("pending", { status: async () => {
      entered.resolve(); await release.promise; return "APPLIED";
    } });
    await f.start();
    const polling = f.poll();
    await entered.promise;
    const row = f.runner.registry.slots[0];
    if (mutation === "owner") row.ownerGeneration = 4;
    if (mutation === "request") row.noiRequestId = "55555555-5555-4555-8555-555555555555";
    if (mutation === "abort") f.runner.controller.abort();
    const witness = structuredClone(row);
    release.resolve();
    await polling;
    assert.deepEqual(f.runner.registry.slots[0], witness);
    assert.equal(f.loginEffects.length, 0);
    assert.equal(f.checks.length, 0);
    assert.equal(f.applied.length, 1);
  });
}

for (const point of ["before", "after"] as const) {
  for (const stage of ["CONNECTIVITY_PENDING", "LOGIN_MAY_HAVE_RUN", "LOGIN_DISPATCHED"] as const) {
    test(`Nối ${point} write fault at ${stage} cannot replay or orphan pending owner`, async () => {
      let injected = false;
      const f = fixture("pending", { fault: row => {
        if (injected || row.noiStage !== stage) return;
        injected = true;
        return point;
      } });
      await f.drive();
      assert.equal(injected, true);
      await f.poll(15_000);
      const saved = f.saved();
      assert.equal(saved.state, "STALE_ISOLATED");
      assert.ok(saved.reviewReason);
      assert.equal(saved.accountCorrelationId, "claim");
      assert.equal(saved.noiRequestId, f.applied[0]);
      assert.equal(f.valid(), true);
      assert.equal(f.applied.length, 1);
      assert.equal(f.checks.length, stage === "CONNECTIVITY_PENDING" ? 0 : 1);
      assert.equal(f.loginEffects.length, stage === "LOGIN_DISPATCHED" ? 1 : 0);
      assert.equal(f.runner.pendingNoiProxies.size, 0);
    });
  }
}

test("Nối scheduled duplicate poll while status is in flight cannot dispatch twice", async () => {
  const entered = deferred(), release = deferred();
  const f = fixture("pending", { status: async () => {
    entered.resolve(); await release.promise; return "APPLIED";
  } });
  await f.start();
  const first = f.poll();
  await entered.promise;
  const second = f.poll();
  release.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(f.observed, f.applied);
  assert.deepEqual(f.checks, f.applied);
  assert.equal(f.loginEffects.length, 1);
  assert.equal(f.runner.activeReconcileTasks.size, 0);
});

test("Nối transient isolation write failure cannot drop review after login attempt", async () => {
  let injected = false;
  const f = fixture("pending", { login: async () => false, fault: row => {
    if (injected || row.state !== "STALE_ISOLATED") return;
    injected = true;
    return "before";
  } });
  await f.drive();
  assert.equal(injected, true);
  await f.poll(15_000);
  assertReview(f, true);
  assert.equal(f.loginEffects.length, 1);
});

test("Nối Stop retains owner and fences a running poll before it receives APPLIED", async () => {
  const entered = deferred(), release = deferred();
  const f = fixture("pending", { status: async () => {
    entered.resolve(); await release.promise; return "APPLIED";
  } });
  await f.start();
  const pending = f.saved();
  const polling = f.poll();
  await entered.promise;
  const stopping = f.supervisor.stop();
  release.resolve();
  await polling;
  const stopped = await stopping;
  assert.equal(stopped.mode, "stopped");
  assert.equal(stopped.reservedSlots, 1);
  assert.equal(stopped.stopCompletion?.phase, "owner-reconciliation");
  assert.equal(f.saved().noiRequestId, pending.noiRequestId);
  assert.equal(f.saved().accountCorrelationId, pending.accountCorrelationId);
  assert.equal(f.checks.length, 0);
  assert.equal(f.loginEffects.length, 0);
  assert.equal(f.applied.length, 1);
  assert.equal(f.runner.activeReconcileTasks.size, 0);
});

test("Nối restart while PENDING never authorizes fresh proxy request or login", async () => {
  const f = fixture("pending");
  await f.start();
  const pending = f.saved();
  const restarted = f.restart();
  const status = await restarted.status();
  assert.equal(status.mode, "stopped");
  assert.equal(status.reservedSlots, 1);
  assert.equal(status.retainedNoiOwners, true);
  assert.equal(f.saved().noiRequestId, pending.noiRequestId);
  assert.equal(f.saved().accountCorrelationId, "claim");
  assert.equal(f.applied.length, 1);
  assert.equal(f.observed.length, 0);
  assert.equal(f.loginEffects.length, 0);
});

test("Nối late APPLIED after an in-flight status crosses its deadline cannot start connectivity", async () => {
  const entered = deferred(), release = deferred();
  const f = fixture("pending", { status: async () => {
    entered.resolve(); await release.promise; return "APPLIED";
  } });
  await f.start();
  const polling = f.poll();
  await entered.promise;
  f.advance(86_400_000);
  release.resolve();
  await polling;
  await f.poll();
  assert.equal(f.checks.length, 0);
  assert.equal(f.loginEffects.length, 0);
  assertReview(f, false);
});

test("Nối missing authority is visible without issuing a second request", async () => {
  const f = fixture("pending", { status: async () => "UNKNOWN" });
  await f.drive();
  await f.poll(86_400_000);
  assertReview(f, false);
  assert.deepEqual(f.observed, f.applied);
  assert.equal(f.checks.length, 0);
  assert.equal(f.loginEffects.length, 0);
});

test("Nối review storage outage leaves durable login intent and never replays", async () => {
  let outage = true;
  const f = fixture("pending", { login: async () => false,
    fault: row => outage && row.state === "STALE_ISOLATED" ? "before" : undefined });
  await f.drive();
  await f.poll(10_000);
  assert.equal(f.saved().noiStage, "LOGIN_MAY_HAVE_RUN");
  assert.equal(f.saved().noiRequestId, f.applied[0]);
  assert.equal(f.loginEffects.length, 1);
  assert.equal(f.applied.length, 1);
  const snapshot = f.supervisor.snapshot();
  assert.ok(f.runner.pendingNoiProxies.size > 0 || snapshot.slots[0].reviewReason || snapshot.mode === "stopped",
    "after write failure either keep a reconciliation task, expose manual review, or fail closed");
  outage = false;
  await f.poll(10_000);
  assert.equal(f.loginEffects.length, 1);
  assert.equal(f.applied.length, 1);
  const recovered = await f.restart().status();
  assert.equal(recovered.reservedSlots, 1);
  assert.equal(recovered.retainedNoiOwners, true);
  assert.equal(f.saved().noiRequestId, f.applied[0]);
});
for (const path of ["direct", "pending"] as const) {
  test(path + " binds completion at durable LOGIN_DISPATCHED without a second write", async () => {
    let saves = 0;
    const f = fixture(path, { completion: new Promise<never>(() => {}), fault(row) {
      if (row.noiStage === "LOGIN_DISPATCHED" && ++saves > 1) return "before";
    } });
    await f.start();
    await f.poll();
    assert.equal(f.runner.pendingLoginTasks.size, 1);
    assert.equal(saves, 1);
    assert.equal(f.loginEffects.length, 1);
    assert.equal(f.runner.pendingNoiProxies.size, 0);
  });
}

test("unconfirmed proxy releases its polling slot after eight minutes without requesting another proxy", async () => {
  const f = fixture("pending", { status: async () => "UNKNOWN" });
  await f.start();
  await f.poll(470_000);
  assert.equal(f.saved().noiStage, "PROXY_MAY_HAVE_RUN");
  assert.equal(f.observed.length, 1);
  await f.poll(12_500);
  assert.equal(f.saved().state, "CLEANUP_PENDING");
  assert.equal(f.saved().closeReason, "noi_proxy_confirmation_timeout");
  assert.equal(f.runner.pendingNoiProxies.size, 0);
  assert.equal(f.applied.length, 1);
  assert.equal(f.loginEffects.length, 0);
  assert.equal(f.observed.length, 1);
});

test("an APPLIED response arriving after the confirmation deadline cannot admit login", async () => {
  let f: ReturnType<typeof fixture>;
  f = fixture("pending", { status: async () => { f.advance(20_000); return "APPLIED"; } });
  await f.start();
  await f.poll(470_000);
  assert.equal(f.saved().closeReason, "noi_proxy_confirmation_timeout");
  assert.equal(f.saved().state, "CLEANUP_PENDING");
  assert.equal(f.runner.pendingNoiProxies.size, 0);
  assert.equal(f.observed.length, 1);
  assert.equal(f.applied.length, 1);
  assert.equal(f.checks.length, 0);
  assert.equal(f.loginEffects.length, 0);
});

test("Windows wait is scoped to the pending owner and timeout is visible", async () => {
  let waiting = true;
  const f = fixture("pending", { waiting: () => waiting, status: async () => "PENDING" });
  await f.start();
  assert.equal(f.supervisor.snapshot().slots[0].waitingForWindows, true);
  waiting = false;
  await f.poll();
  assert.equal(f.supervisor.snapshot().slots[0].waitingForWindows, undefined);
  await f.poll(480000);
  assert.equal(f.supervisor.snapshot().slots[0].closeReason, "noi_proxy_confirmation_timeout");
  assert.equal(f.loginEffects.length,0);
});


for (const failure of ["before", "after"] as const) {
  test("proxy timeout retains only the cleanup write after " + failure + " commit failure", async () => {
    let fail=true;
    const f = fixture("pending", { fault: row => fail && row.closeReason === "noi_proxy_confirmation_timeout" ? failure : undefined });
    await f.start();
    await f.poll(480000);
    assert.equal(f.runner.pendingNoiProxies.size,1);
    assert.equal(f.observed.length,0);
    fail=false;
    await f.poll(5000);
    assert.equal(f.saved().state,"CLEANUP_PENDING");
    assert.equal(f.saved().closeReason,"noi_proxy_confirmation_timeout");
    assert.equal(f.runner.pendingNoiProxies.size,0);
    assert.equal(f.applied.length,1);
    assert.equal(f.observed.length,0);
    assert.equal(f.loginEffects.length,0);
    assert.equal(f.valid(),true);
  });
}

test("a status read that never settles is fenced at the remaining deadline", {timeout:3000}, async () => {
  let f: ReturnType<typeof fixture>;
  let finish!: (value: "APPLIED") => void;
  f = fixture("pending", { status: async () => {
    f.advance(10);
    return new Promise<"APPLIED">(resolve => { finish=resolve; });
  } });
  await f.start();
  await f.poll(479990);
  assert.equal(f.saved().closeReason,"noi_proxy_confirmation_timeout");
  finish("APPLIED");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.loginEffects.length,0);
  assert.equal(f.checks.length,0);
  assert.equal(f.applied.length,1);
  assert.equal(f.runner.pendingNoiProxies.size,0);
});

test("continuous Windows wait expires at 90 seconds without login", async () => {
  const f=fixture("pending",{waiting:()=>true,status:async()=>"PENDING"});
  await f.start();
  await f.poll(90000);
  assert.equal(f.supervisor.snapshot().slots[0].closeReason,"noi_windows_timeout");
  assert.equal(f.loginEffects.length,0);
});
