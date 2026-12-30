import test from "node:test";
import assert from "node:assert/strict";
import { runFreshNoiPipeline, resumeNoiProxyPipeline, type NoiCheckpoint, type NoiPipelineAdapter, type NoiPipelineDiagnostic } from "./autoCreateNoiPipeline.js";
import { AutoCreateProxyPool } from "./autoCreateProxyPool.js";

const owner = { operationId: "op-1", generation: 1, slot: 1 };
const requestId = "01234567-89ab-4cde-8fab-0123456789ab";
const profile = { name: "profile", profileId: "0123456789abcdef01234567" };

test("legacy pool rejects Nối explicitly instead of normalizing to CliProxy", () => {
  const dependencies = { async fetchCandidates() { return []; }, async probe() { return null; } };
  assert.throws(() => new AutoCreateProxyPool(dependencies, { source: "noi" }), /legacy proxy pool/);
  const pool = new AutoCreateProxyPool(dependencies);
  assert.throws(() => pool.configure({ source: "noi" }), /legacy proxy pool/);
});

function fixture() {
  const steps: string[] = [];
  const journal: NoiCheckpoint[] = [];
  const adapter: NoiPipelineAdapter = {
    async persist(value) { steps.push(`persist:${value.stage}`); journal.push(value); return true; },
    async canDispatch() { return true; },
    async createDirect() { steps.push("createDirect"); return profile; },
    async bindProfile() { steps.push("bind"); return true; },
    async withBoundOwner(_owner, _profile, signal, callback) { return callback(signal, { claim: { nonce: "n", attemptId: "a", tabId: 1, documentId: "d" }, helperSession: { clientId: "c", hello: "h" }, async command() { return "UNKNOWN"; } }); },
    async requestProxy(_owner, _profile, id) { assert.equal(id, requestId); steps.push("proxy"); return "APPLIED"; },
    async verifyConnectivity() { steps.push("probe"); return true; },
    async beginLogin() { steps.push("login"); return true; }
  };
  return { adapter, steps, journal };
}

test("diagnostics isolate pre-proxy failure without exposing exception text", async () => {
  const f = fixture(); const events: NoiPipelineDiagnostic[] = [];
  f.adapter.diagnostic = event => events.push(event);
  f.adapter.createDirect = async () => { throw new Error("sensitive-test-value"); };
  await assert.rejects(runFreshNoiPipeline(owner, requestId, f.adapter, new AbortController().signal));
  assert.deepEqual(events.at(-1), { phase: "create_direct", outcome: "failed", reason: "exception" });
  assert.ok(!JSON.stringify(events).includes("sensitive-test-value"));
  assert.ok(!f.steps.includes("proxy"));
});

test("diagnostics report binding mismatch, fence failure and missing scope", async () => {
  {
    const f = fixture(); const events: NoiPipelineDiagnostic[] = [];
    f.adapter.diagnostic = event => events.push(event);
    f.adapter.createDirect = async (_owner, _signal, record) => {
      await record!(profile); return { ...profile, name: "another-profile" };
    };
    await assert.rejects(runFreshNoiPipeline(owner, requestId, f.adapter, new AbortController().signal));
    assert.ok(events.some(e => e.phase === "profile_binding" && e.reason === "binding_mismatch"));
  }
  {
    const f = fixture(); const events: NoiPipelineDiagnostic[] = []; let gates = 0;
    f.adapter.diagnostic = event => events.push(event);
    f.adapter.canDispatch = async () => ++gates === 1;
    await assert.rejects(runFreshNoiPipeline(owner, requestId, f.adapter, new AbortController().signal));
    assert.ok(events.some(e => e.phase === "profile_gate" && e.reason === "gate_rejected"));
    assert.deepEqual(events.at(-1), { phase: "profile_gate", outcome: "failed", reason: "exception" });
  }
  {
    const f = fixture(); const events: NoiPipelineDiagnostic[] = []; let writes = 0;
    f.adapter.diagnostic = event => events.push(event);
    f.adapter.persist = async () => ++writes === 1;
    await assert.rejects(runFreshNoiPipeline(owner, requestId, f.adapter, new AbortController().signal));
    assert.ok(events.some(e => e.phase === "created_persist" && e.reason === "persist_rejected"));
    assert.ok(!f.steps.includes("proxy"));
  }
  {
    const f = fixture(); const events: NoiPipelineDiagnostic[] = [];
    f.adapter.diagnostic = event => events.push(event);
    f.adapter.withBoundOwner = async () => undefined;
    assert.equal((await runFreshNoiPipeline(owner, requestId, f.adapter, new AbortController().signal)).state, "RECONCILE_REQUIRED");
    assert.deepEqual(events.at(-1), { phase: "owner_scope", outcome: "unconfirmed", reason: "scope_unavailable" });
  }
});

test("telemetry callback failures do not alter pipeline effects", async () => {
  const f = fixture(); f.adapter.diagnostic = () => { throw new Error("logger failure"); };
  assert.equal((await runFreshNoiPipeline(owner, requestId, f.adapter, new AbortController().signal)).state, "LOGIN_DISPATCHED");
  assert.equal(f.steps.filter(s => s === "proxy").length, 1);
  assert.equal(f.steps.filter(s => s === "login").length, 1);
});

test('confirmed profile is persisted before bootstrap observation and proxy does not wait for login hello',async()=>{
  const f=fixture();let hello!:()=>void;const loginHello=new Promise<void>(resolve=>{hello=resolve;});
  f.adapter.createDirect=async(_owner,signal,recordCreated)=>{
    assert.ok(recordCreated);await recordCreated(profile);
    assert.equal(f.journal.at(-1)?.profile?.profileId,profile.profileId);
    // Run and placement have finished; login hello is still pending behind proxy.
    signal.throwIfAborted();return profile;
  };
  f.adapter.requestProxy=async()=>{assert.ok(!f.steps.includes('login'));return 'APPLIED';};
  f.adapter.beginLogin=async()=>{f.steps.push('login');hello();return true;};
  assert.equal((await runFreshNoiPipeline(owner,requestId,f.adapter,new AbortController().signal)).state,'LOGIN_DISPATCHED');
  await loginHello;
  assert.equal(f.journal.filter(c=>c.stage==='BOOTSTRAP_PENDING').length,1);
});

test("direct creation, binding and route verification precede login", async () => {
  const { adapter, steps } = fixture();
  const result = await runFreshNoiPipeline(owner, requestId, adapter, new AbortController().signal);
  assert.equal(result.state, "LOGIN_DISPATCHED");
  assert.deepEqual(steps, ["persist:CREATE_MAY_HAVE_RUN", "createDirect", "persist:BOOTSTRAP_PENDING",
    "persist:PROXY_MAY_HAVE_RUN", "bind", "proxy", "persist:CONNECTIVITY_PENDING", "probe",
    "persist:LOGIN_MAY_HAVE_RUN", "login", "persist:LOGIN_DISPATCHED"]);
});

test("uncertain proxy never starts login and retains request identity", async () => {
  const { adapter, steps, journal } = fixture();
  adapter.requestProxy = async () => "UNKNOWN";
  const result = await runFreshNoiPipeline(owner, requestId, adapter, new AbortController().signal);
  assert.equal(result.state, "PROXY_PENDING");
  assert.equal(journal.at(-1)?.requestId, requestId);
  assert.equal(journal.at(-1)?.stage, "PROXY_MAY_HAVE_RUN");
  assert.ok(!steps.includes("login"));
});

test("pending proxy resumes through new scopes with the original UUID, without issuing twice", async () => {
  const { adapter, steps, journal } = fixture();
  let scopes = 0, statusCalls = 0;
  const scoped = adapter.withBoundOwner;
  adapter.withBoundOwner = async (...args) => { scopes++; return scoped(...args); };
  adapter.requestProxy = async (_owner, _profile, id) => { assert.equal(id, requestId); steps.push("proxy"); return "PENDING"; };
  adapter.readProxyStatus = async (_owner, _profile, id) => {
    assert.equal(id, requestId); steps.push("status"); return ++statusCalls === 1 ? "PENDING" : "APPLIED";
  };
  const initial = await runFreshNoiPipeline(owner, requestId, adapter, new AbortController().signal);
  assert.equal(initial.state, "PROXY_PENDING");
  assert.equal(journal.at(-1)?.stage, "PROXY_MAY_HAVE_RUN");
  const pending = await resumeNoiProxyPipeline(initial.checkpoint, adapter, new AbortController().signal);
  assert.equal(pending.state, "PROXY_PENDING");
  assert.ok(!steps.includes("login"));
  const complete = await resumeNoiProxyPipeline(pending.checkpoint, adapter, new AbortController().signal);
  assert.equal(complete.state, "LOGIN_DISPATCHED");
  assert.equal(scopes, 3);
  assert.equal(steps.filter(step => step === "proxy").length, 1);
  assert.equal(steps.filter(step => step === "bind").length, 3);
  assert.equal(steps.filter(step => step === "status").length, 2);
  assert.ok(steps.indexOf("probe") < steps.indexOf("login"));
});

test("unknown proxy result can resolve to applied without another change request", async () => {
  const { adapter, steps } = fixture();
  adapter.requestProxy = async () => { steps.push("proxy"); return "UNKNOWN"; };
  let checks = 0;
  adapter.readProxyStatus = async () => ++checks === 1 ? "UNKNOWN" : "APPLIED";
  const first = await runFreshNoiPipeline(owner, requestId, adapter, new AbortController().signal);
  const pending = await resumeNoiProxyPipeline(first.checkpoint, adapter, new AbortController().signal);
  assert.equal(pending.state, "PROXY_PENDING");
  const complete = await resumeNoiProxyPipeline(pending.checkpoint, adapter, new AbortController().signal);
  assert.equal(complete.state, "LOGIN_DISPATCHED");
  assert.equal(steps.filter(step => step === "proxy").length, 1);
});

test("unknown after a saved pending operation never reissues the proxy or begins login", async () => {
  const { adapter, steps } = fixture();
  adapter.requestProxy = async () => { steps.push("proxy"); return "PENDING"; };
  adapter.readProxyStatus = async () => "UNKNOWN";
  const initial = await runFreshNoiPipeline(owner, requestId, adapter, new AbortController().signal);
  const result = await resumeNoiProxyPipeline(structuredClone(initial.checkpoint), adapter, new AbortController().signal);
  assert.equal(result.state, "PROXY_PENDING");
  assert.equal(steps.filter(step => step === "proxy").length, 1);
  assert.ok(!steps.includes("login"));
});

test("lost bound scope cannot dispatch or accept a proxy response", async () => {
  for (const when of ["before-dispatch", "during-dispatch"] as const) {
    const { adapter, steps } = fixture();
    const scope = new AbortController();
    adapter.withBoundOwner = async (_owner, _profile, _signal, callback) => callback(scope.signal, { claim: { nonce: "n", attemptId: "a", tabId: 1, documentId: "d" }, helperSession: { clientId: "c", hello: "h" }, async command() { return "UNKNOWN"; } });
    if (when === "before-dispatch") adapter.bindProfile = async () => { scope.abort(); return true; };
    else adapter.requestProxy = async () => { steps.push("proxy"); scope.abort(); return "APPLIED"; };
    const result = await runFreshNoiPipeline(owner, requestId, adapter, new AbortController().signal);
    assert.equal(result.state, "RECONCILE_REQUIRED");
    assert.ok(!steps.includes("login"));
    if (when === "before-dispatch") assert.ok(!steps.includes("proxy"));
    else assert.equal(result.checkpoint.stage, "PROXY_MAY_HAVE_RUN");
  }
});

test("failed persistence or lost fence never executes next effect", async () => {
  for (const mode of ["persist", "fence"] as const) {
    const { adapter, steps } = fixture();
    if (mode === "persist") adapter.persist = async () => false;
    else adapter.canDispatch = async () => false;
    await assert.rejects(runFreshNoiPipeline(owner, requestId, adapter, new AbortController().signal));
    assert.ok(!steps.includes("createDirect"));
  }
});

test("unverified bootstrap or connectivity cannot dispatch login", async () => {
  for (const mode of ["bootstrap", "connectivity"] as const) {
    const { adapter, steps } = fixture();
    if (mode === "bootstrap") adapter.bindProfile = async () => false;
    else adapter.verifyConnectivity = async () => false;
    assert.equal((await runFreshNoiPipeline(owner, requestId, adapter, new AbortController().signal)).state, "RECONCILE_REQUIRED");
    assert.ok(!steps.includes("login"));
  }
});

test("atomic initial reservation admits at most one concurrent create", async () => {
  const { adapter, steps } = fixture();
  let admitted = false;
  adapter.persist = async value => {
    if (value.stage === "CREATE_MAY_HAVE_RUN") {
      if (admitted) return false;
      admitted = true;
    }
    return true;
  };
  const outcomes = await Promise.allSettled([
    runFreshNoiPipeline(owner, requestId, adapter, new AbortController().signal),
    runFreshNoiPipeline(owner, requestId, adapter, new AbortController().signal)
  ]);
  assert.equal(outcomes.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(steps.filter(step => step === "createDirect").length, 1);
});

for (const repeat of ["serial", "concurrent"]) test("one physical effect per bound scope despite " + repeat + " delivery", async () => {
  const f = fixture();
  const accepted: string[] = [];
  const enter = f.adapter.withBoundOwner;
  f.adapter.withBoundOwner = async (...args) => {
    const first = enter(...args);
    if (repeat === "serial") await first;
    await enter(...args);
    return first;
  };
  f.adapter.requestProxy = async (_owner, _profile, id) => {
    assert.equal(f.journal.at(-1)?.stage, "PROXY_MAY_HAVE_RUN");
    accepted.push(id);
    return "APPLIED";
  };
  const result = await runFreshNoiPipeline(owner, requestId, f.adapter, new AbortController().signal);
  assert.deepEqual(accepted, [requestId]);
  assert.equal(result.state, "LOGIN_DISPATCHED");
});

test("a scope ACK without a matching receiver result cannot promote the checkpoint", async () => {
  const f = fixture();
  f.adapter.withBoundOwner = async <T>() => "APPLIED" as T;
  const result = await runFreshNoiPipeline(owner, requestId, f.adapter, new AbortController().signal);
  assert.equal(result.state, "RECONCILE_REQUIRED");
  assert.equal(f.journal.at(-1)?.stage, "PROXY_MAY_HAVE_RUN");
  assert.equal(f.steps.includes("login"), false);
});

test("a scope ACK cannot substitute for a failed status read on resume", async () => {
  const f = fixture();
  const call = f.adapter.withBoundOwner;
  f.adapter.withBoundOwner = async <T>(...args: Parameters<typeof call<T>>) => { await call(...args); return "APPLIED" as T; };
  f.adapter.readProxyStatus = async () => "UNKNOWN";
  const result = await resumeNoiProxyPipeline({ owner, profile, requestId, stage: "PROXY_MAY_HAVE_RUN" },
    f.adapter, new AbortController().signal);
  assert.notEqual(result.state, "LOGIN_DISPATCHED");
  assert.deepEqual(f.journal, []);
  assert.equal(f.steps.includes("login"), false);
});

for (const phase of ["scope", "connectivity", "login"]) test("revocation during " + phase + " blocks subsequent writes and effects", async () => {
  const f = fixture();
  let valid = true;
  const enter = f.adapter.withBoundOwner;
  f.adapter.withBoundOwner = async (...args) => {
    if (phase === "scope") valid = false;
    return enter(...args);
  };
  const receiver = { bindings: 0, logins: 0 };
  f.adapter.canDispatch = async () => valid;
  f.adapter.bindProfile = async () => { receiver.bindings++; return true; };
  f.adapter.verifyConnectivity = async () => { if (phase === "connectivity") valid = false; return true; };
  f.adapter.beginLogin = async () => { receiver.logins++; valid = false; return true; };
  await assert.rejects(runFreshNoiPipeline(owner, requestId, f.adapter, new AbortController().signal), /fence/);
  assert.equal(receiver.bindings, phase === "scope" ? 0 : 1);
  assert.equal(receiver.logins, phase === "login" ? 1 : 0);
  assert.equal(f.journal.at(-1)?.stage, phase === "scope" ? "PROXY_MAY_HAVE_RUN" :
    phase === "connectivity" ? "CONNECTIVITY_PENDING" : "LOGIN_MAY_HAVE_RUN");
});

test("a late callback cannot use a closed scope", async () => {
  const f = fixture();
  let late!: () => Promise<unknown>;
  const enter = f.adapter.withBoundOwner;
  f.adapter.withBoundOwner = async (...args) => { late = () => enter(...args); return undefined; };
  const result = await runFreshNoiPipeline(owner, requestId, f.adapter, new AbortController().signal);
  assert.equal(result.state, "RECONCILE_REQUIRED");
  await late();
  assert.equal(f.steps.includes("bind"), false);
  assert.equal(f.steps.includes("proxy"), false);
});

for (const stage of ["PROXY_MAY_HAVE_RUN", "LOGIN_MAY_HAVE_RUN", "LOGIN_DISPATCHED"]) {
  for (const after of [false, true]) test("lost write " + stage + ", committed=" + after, async () => {
    const f = fixture(), disk = new Map<string, NoiCheckpoint>(), received: string[] = [];
    f.adapter.persist = async checkpoint => {
      if (after || checkpoint.stage !== stage) disk.set("checkpoint", structuredClone(checkpoint));
      if (checkpoint.stage === stage) throw new Error("interrupted");
      return true;
    };
    f.adapter.requestProxy = async () => {
      assert.equal(disk.get("checkpoint")?.stage, "PROXY_MAY_HAVE_RUN");
      received.push("proxy"); return "APPLIED";
    };
    f.adapter.beginLogin = async () => {
      assert.equal(disk.get("checkpoint")?.stage, "LOGIN_MAY_HAVE_RUN");
      received.push("login"); return true;
    };
    await assert.rejects(runFreshNoiPipeline(owner, requestId, f.adapter, new AbortController().signal), /interrupted/);
    const saved = structuredClone(disk.get("checkpoint")!);
    assert.equal(saved.stage, after ? stage : stage === "PROXY_MAY_HAVE_RUN" ? "BOOTSTRAP_PENDING" :
      stage === "LOGIN_MAY_HAVE_RUN" ? "CONNECTIVITY_PENDING" : "LOGIN_MAY_HAVE_RUN");
    f.adapter.readProxyStatus = async () => "UNKNOWN";
    await resumeNoiProxyPipeline(saved, f.adapter, new AbortController().signal);
    assert.deepEqual(received, stage === "PROXY_MAY_HAVE_RUN" ? [] :
      stage === "LOGIN_MAY_HAVE_RUN" ? ["proxy"] : ["proxy", "login"]);
  });
}
