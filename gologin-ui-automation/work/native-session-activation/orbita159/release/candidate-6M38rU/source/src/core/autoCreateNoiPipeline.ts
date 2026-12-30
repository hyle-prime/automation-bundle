/** Experimental adapter boundary for an owned Auto Create slot.
 * The caller must atomically persist the reservation and implement fencing.
 * Production supplies the durable supervisor and the scoped receiver. */
export type NoiStage = "CREATE_MAY_HAVE_RUN" | "BOOTSTRAP_PENDING" | "PROXY_MAY_HAVE_RUN" |
  "CONNECTIVITY_PENDING" | "LOGIN_MAY_HAVE_RUN" | "LOGIN_DISPATCHED";

export interface NoiOwner { operationId: string; generation: number; slot: number }
export interface NoiProfile { profileId: string; name: string; localProfileDirectory?: string;
  noiProcessIdentity?: string;
  accountCorrelationId?: string; accountJobId?: string; cdpPort?: number }
/** Ephemeral transport valid only during one authenticated paired scope. */
export interface NoiBoundChannel {
  ownerRevision?: number;
  registerScopeHandler?(handler: (probeId: string, signal: AbortSignal) => Promise<Record<string, unknown> | null>): void;
  claim: { nonce: string; attemptId: string; tabId: number; documentId: string };
  helperSession: { clientId: string; hello: string };
  ownerBind?(value: Record<string, unknown>, signal: AbortSignal): Promise<string>;
  command(value: Record<string, unknown>, signal: AbortSignal): Promise<string>;
  status?(value: Record<string, unknown>, signal: AbortSignal): Promise<string>;
  route?(value: Record<string, unknown>, signal: AbortSignal): Promise<{ state: "CURRENT" | "UNKNOWN" | "REJECTED"; revision?: string }>;
  navigate?(value: Record<string, unknown>, signal: AbortSignal): Promise<string>;
}
export interface NoiCheckpoint {
  owner: NoiOwner;
  stage: NoiStage;
  profile?: NoiProfile;
  requestId?: string;
}
export interface NoiPipelineDiagnostic {
  phase: "initial_persist" | "initial_gate" | "create_direct" | "profile_binding" |
    "created_persist" | "profile_gate" | "proxy_intent_persist" | "proxy_gate" |
    "owner_scope" | "bind_profile" | "bound_gate" | "proxy_request" | "post_proxy";
  outcome: "started" | "failed" | "unconfirmed";
  reason?: "aborted" | "exception" | "invalid_profile" | "binding_mismatch" | "scope_unavailable" | "bind_rejected" |
    "persist_rejected" | "gate_rejected";
}
export interface NoiPipelineAdapter {
  /** Optional, best-effort telemetry. Never include exception text or identity secrets. */
  diagnostic?(event: NoiPipelineDiagnostic): void;
  /** Atomically verifies reservation/generation and records intent. For the
   * initial CREATE_MAY_HAVE_RUN this must be a create-if-absent operation:
   * an existing journal for the operation MUST be rejected, even if equal. */
  persist(checkpoint: NoiCheckpoint, signal: AbortSignal): Promise<boolean>;
  /** Must verify reservation, generation, and cancellation at the effect boundary. */
  canDispatch(owner: NoiOwner, signal: AbortSignal): Promise<boolean>;
  /** Must create and start an owned profile in direct mode, without opening
   * the login URL and without exposing any account credentials. */
  createDirect(owner: NoiOwner, signal: AbortSignal,
    recordCreated?: (profile: NoiProfile) => Promise<void>, requestId?: string): Promise<NoiProfile>;
  /** Requires independent peer/process proof, not just a caller-provided ID. */
  bindProfile(owner: NoiOwner, profile: NoiProfile, signal: AbortSignal, channel: NoiBoundChannel): Promise<boolean>;
  /** Keep the verified peer scope live across bind and dispatch. The receiver
   * must recheck ownership and document at its effect boundary. */
  withBoundOwner<T>(owner: NoiOwner, profile: NoiProfile, signal: AbortSignal,
    callback: (scopeSignal: AbortSignal, channel: NoiBoundChannel) => Promise<T>): Promise<T | undefined>;
  /** APPLIED means a fresh, correlated result for this owner and request ID;
   * historical results and missing acknowledgements must return UNKNOWN. */
  requestProxy(owner: NoiOwner, profile: NoiProfile, requestId: string, signal: AbortSignal,
    channel: NoiBoundChannel): Promise<"APPLIED" | "PENDING" | "UNKNOWN" | "REJECTED">;
  /** Query the original UUID in a new scope; never issue initial-proxy. */
  readProxyStatus?(owner: NoiOwner, profile: NoiProfile, requestId: string, signal: AbortSignal,
    channel: NoiBoundChannel): Promise<"APPLIED" | "PENDING" | "UNKNOWN" | "REJECTED">;
  /** Must prove this profile's current route and connectivity, not just a
   * successful request or that a proxy configuration was once applied. */
  verifyConnectivity(owner: NoiOwner, profile: NoiProfile, requestId: string, signal: AbortSignal): Promise<boolean>;
  beginLogin(owner: NoiOwner, profile: NoiProfile, signal: AbortSignal): Promise<boolean>;
}

export type NoiPipelineResult = { state: "LOGIN_DISPATCHED" | "PROXY_PENDING" | "RECONCILE_REQUIRED"; checkpoint: NoiCheckpoint };

const requestIdPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
function validIdentity(owner: NoiOwner, requestId: string): boolean {
  return Boolean(owner.operationId) && Number.isSafeInteger(owner.generation) && owner.generation >= 0 &&
    Number.isInteger(owner.slot) && owner.slot >= 1 && owner.slot <= 9 && requestIdPattern.test(requestId);
}

async function continueAfterApplied(checkpoint: NoiCheckpoint, adapter: NoiPipelineAdapter,
  signal: AbortSignal): Promise<NoiPipelineResult> {
  const owner = checkpoint.owner, profile = checkpoint.profile!, requestId = checkpoint.requestId!;
  const persist = async () => {
    signal.throwIfAborted();
    if (!await adapter.persist(structuredClone(checkpoint), signal)) throw new Error("Nối reservation not current");
  };
  const gate = async () => {
    signal.throwIfAborted();
    if (!await adapter.canDispatch(owner, signal)) throw new Error("Nối owner fence lost");
    signal.throwIfAborted();
  };
  checkpoint = { ...checkpoint, stage: "CONNECTIVITY_PENDING" };
  await persist();
  await gate();
  if (!await adapter.verifyConnectivity(owner, profile, requestId, signal)) return { state: "RECONCILE_REQUIRED", checkpoint };
  await gate();
  checkpoint = { ...checkpoint, stage: "LOGIN_MAY_HAVE_RUN" };
  await persist();
  await gate();
  if (!await adapter.beginLogin(owner, profile, signal)) return { state: "RECONCILE_REQUIRED", checkpoint };
  await gate();
  checkpoint = { ...checkpoint, stage: "LOGIN_DISPATCHED" };
  await persist();
  return { state: "LOGIN_DISPATCHED", checkpoint };
}

/** Single fresh attempt. Unknown results remain journaled; never call again as a retry. */
export async function runFreshNoiPipeline(owner: NoiOwner, requestId: string, adapter: NoiPipelineAdapter,
  signal: AbortSignal): Promise<NoiPipelineResult> {
  if (!validIdentity(owner, requestId)) {
    throw new Error("Invalid Nối pipeline owner or request ID");
  }
  let phase: NoiPipelineDiagnostic["phase"] = "initial_persist";
  const emit = (outcome: NoiPipelineDiagnostic["outcome"], reason?: NoiPipelineDiagnostic["reason"]) => {
    try { adapter.diagnostic?.({ phase, outcome, ...(reason ? { reason } : {}) }); } catch { /* telemetry must not change behavior */ }
  };
  const step = (next: NoiPipelineDiagnostic["phase"]) => { phase = next; emit("started"); };
  let checkpoint: NoiCheckpoint = { owner: { ...owner }, stage: "CREATE_MAY_HAVE_RUN" };
  const persist = async () => {
    signal.throwIfAborted();
    if (!await adapter.persist(structuredClone(checkpoint), signal)) {
      emit("failed", "persist_rejected");
      throw new Error("Nối reservation not current");
    }
  };
  const gate = async () => {
    signal.throwIfAborted();
    if (!await adapter.canDispatch(owner, signal)) {
      emit("failed", "gate_rejected");
      throw new Error("Nối owner fence lost");
    }
    signal.throwIfAborted();
  };
  try {
  step("initial_persist"); await persist();
  step("initial_gate"); await gate();
  let recorded: NoiProfile | undefined;
  const recordCreated = async (profile: NoiProfile) => {
    if(recorded || !profile || !/^[a-f0-9]{24}$/.test(profile.profileId) || !profile.name) throw new Error('Invalid Nối created binding');
    checkpoint = {owner:{...owner},stage:'BOOTSTRAP_PENDING',profile:{...profile}};
    step("created_persist");
    try { await persist(); recorded={...profile}; }
    catch (error) { emit("failed", signal.aborted ? "aborted" : "exception"); throw error; }
    finally { step("create_direct"); }
  };
  step("create_direct");
  const profile = await adapter.createDirect(owner, signal, recordCreated, requestId);
  step("profile_binding");
  if (!profile || !/^[a-f0-9]{24}$/.test(profile.profileId) || !profile.name) {
    emit("unconfirmed", "invalid_profile");
    return { state: "RECONCILE_REQUIRED", checkpoint };
  }
  if(recorded && (recorded.profileId!==profile.profileId || recorded.name!==profile.name ||
      recorded.accountJobId!==profile.accountJobId || recorded.accountCorrelationId!==profile.accountCorrelationId)) {
    emit("failed", "binding_mismatch");
    throw new Error('Nối created profile changed after binding');
  }
  if(!recorded) { step("created_persist"); await recordCreated(profile); }
  step("profile_gate"); await gate();
  // State writes advance ownerRevision, so save the intent before the scope is
  // captured. A missing scope leaves an ambiguous intent, not permission to retry.
  checkpoint = { owner: { ...owner }, stage: "PROXY_MAY_HAVE_RUN", profile, requestId };
  step("proxy_intent_persist"); await persist();
  step("proxy_gate"); await gate();
  step("owner_scope");
  // The scope may deliver its callback twice, or settle before calling it.
  // Close its authority on return and require matching evidence from inside.
  const scope = { entered: false, uncertain: false, applied: false };
  const lifetime = new AbortController();
  const result = await adapter.withBoundOwner(owner, profile, signal, async (scopeSignal, channel) => {
    if (scope.entered || lifetime.signal.aborted) return "UNKNOWN" as const;
    scope.entered = true;
    const active = AbortSignal.any([signal, scopeSignal, lifetime.signal]);
    await gate();
    step("bind_profile");
    if (active.aborted || !await adapter.bindProfile(owner, profile, active, channel) || active.aborted) {
      emit("unconfirmed", active.aborted ? "aborted" : "bind_rejected");
      return "UNKNOWN" as const;
    }
    step("bound_gate"); await gate();
    if (active.aborted) return "UNKNOWN" as const;
    step("proxy_request");
    const response = await adapter.requestProxy(owner, profile, requestId, active, channel);
    scope.uncertain = !active.aborted && response === "UNKNOWN";
    scope.applied = !active.aborted && response === "APPLIED";
    return active.aborted ? "UNKNOWN" as const : response;
  }).finally(() => lifetime.abort());
  if (result === "PENDING" || (result === "UNKNOWN" && scope.uncertain)) return { state: "PROXY_PENDING", checkpoint };
  if (result !== "APPLIED" || !scope.applied) {
    if (!scope.entered) emit("unconfirmed", "scope_unavailable");
    return { state: "RECONCILE_REQUIRED", checkpoint };
  }
  step("post_proxy");
  await gate();
  return continueAfterApplied(checkpoint, adapter, signal);
  } catch (error) {
    emit("failed", signal.aborted ? "aborted" : "exception");
    throw error;
  }
}

/** Query the saved UUID only. Never re-create or re-send after a lost ACK. */
export async function resumeNoiProxyPipeline(saved: NoiCheckpoint, adapter: NoiPipelineAdapter,
  signal: AbortSignal): Promise<NoiPipelineResult> {
  const checkpoint = structuredClone(saved), { owner, profile, requestId } = checkpoint;
  if (checkpoint.stage !== "PROXY_MAY_HAVE_RUN" || !profile || !/^[a-f0-9]{24}$/.test(profile.profileId) ||
      !profile.name || !requestId || !validIdentity(owner, requestId) || !adapter.readProxyStatus) {
    return { state: "RECONCILE_REQUIRED", checkpoint };
  }
  signal.throwIfAborted();
  if (!await adapter.canDispatch(owner, signal)) throw new Error("Nối owner fence lost");
  signal.throwIfAborted();
  const lifetime = new AbortController();
  let entered = false, applied = false;
  const result = await adapter.withBoundOwner(owner, profile, signal, async (scopeSignal, channel) => {
    if (entered || lifetime.signal.aborted) return "UNKNOWN" as const;
    entered = true;
    const active = AbortSignal.any([signal, scopeSignal, lifetime.signal]);
    if (active.aborted || !await adapter.canDispatch(owner, active) ||
        active.aborted || !await adapter.bindProfile(owner, profile, active, channel) || active.aborted ||
        !await adapter.canDispatch(owner, active) || active.aborted) return "UNKNOWN" as const;
    const response = await adapter.readProxyStatus!(owner, profile, requestId, active, channel);
    applied = !active.aborted && response === "APPLIED";
    return active.aborted ? "UNKNOWN" as const : response;
  }).finally(() => lifetime.abort());
  if (result === "PENDING" || result === "UNKNOWN") return { state: "PROXY_PENDING", checkpoint };
  if (result !== "APPLIED" || !applied) return { state: "RECONCILE_REQUIRED", checkpoint };
  signal.throwIfAborted();
  if (!await adapter.canDispatch(owner, signal)) throw new Error("Nối owner fence lost");
  return continueAfterApplied(checkpoint, adapter, signal);
}
