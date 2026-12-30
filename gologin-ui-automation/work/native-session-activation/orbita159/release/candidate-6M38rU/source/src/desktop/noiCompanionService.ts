export type NoiCompanionObservation = "ready" | "absent" | "conflict" | "native-missing" | "broker-missing" | "proof-missing";
export type NoiCompanionPhase = "idle" | "checking" | "starting" | "ready" | "unconfirmed" | "conflict" | "invalid-installation" | "closed";
export type NoiCompanionLaunchExit = "failed-absent" | "deferred" | "unconfirmed";
type Dispatch = (signal: AbortSignal) => Promise<void | { exit: Promise<NoiCompanionLaunchExit> }>;

export interface NoiCompanionDependencies {
  verifyInstalled(): Promise<boolean>;
  /** Must inspect the listener's exact process identity, never just a TCP response. */
  inspect(): Promise<NoiCompanionObservation>;
  observe?(event: "verified" | Exclude<NoiCompanionObservation,"ready"> | "invalid-installation" | "inspect-error" | "timeout" | "launch-error" | "verify-error"): void;
  /** A resolved launch is not a readiness receipt. */
  launch: Dispatch;
  recover?: Dispatch;
  now?: () => number;
  timeoutMs?: number;
  pollMs?: number;
  cooldownMs?: number;
  healthTtlMs?: number;
}

/** Owns startup coordination only. Authentication stays in the signed companion. */
export function createNoiCompanionService(deps: NoiCompanionDependencies) {
  const now = deps.now ?? Date.now;
  const timeoutMs = deps.timeoutMs ?? 15_000;
  const pollMs = deps.pollMs ?? 250;
  const cooldownMs = deps.cooldownMs ?? 15_000;
  const healthTtlMs = deps.healthTtlMs ?? 5_000;
  if (![timeoutMs, pollMs, cooldownMs, healthTtlMs].every(n => Number.isFinite(n) && n > 0)) throw Error("Invalid companion timing.");
  const lifetime = new AbortController();
  let phase: NoiCompanionPhase = "idle", inFlight: Promise<boolean> | undefined;
  let checkingFresh = false, queuedFresh: Promise<boolean> | undefined;
  let nextLaunchAt = 0, launchPending = false, retried = false;
  let claim: { exit: NoiCompanionLaunchExit } | undefined;
  let lastObservation: NoiCompanionObservation | undefined;
  let recoveries = 0, missingAt: number | undefined, stableAt: number | undefined;
  let readyAt = 0, readyUntil = 0;
  const isReady = () => {
    const at = now();
    return !lifetime.signal.aborted && !queuedFresh && phase === "ready" && at >= readyAt && at < readyUntil;
  };

  function pause(ms: number, signal: AbortSignal) {
    return new Promise<void>(resolve => {
      const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
      const timer = setTimeout(done, ms);
      signal.addEventListener("abort", done, { once: true });
      if (signal.aborted) done();
    });
  }
  async function dispatch(start: Dispatch, signal: AbortSignal) {
    // Only a receipt from this exact child can qualify its own attempt for retry.
    const current: NonNullable<typeof claim> = { exit: "unconfirmed" };
    claim = current;
    launchPending = true;
    try {
      const result = await start(signal);
      if (result) void result.exit.then(exit => {
        if (!lifetime.signal.aborted && claim === current) {
          current.exit = exit;
          if (exit === "failed-absent") deps.observe?.("launch-error");
        }
      }, () => {
        if (!lifetime.signal.aborted && claim === current) deps.observe?.("launch-error");
      });
    } catch (error) {
      if (!signal.aborted) deps.observe?.("launch-error");
      throw error;
    } finally { launchPending = false; }
  }
  async function check(signal: AbortSignal): Promise<boolean> {
    phase = "checking";
    readyUntil = 0;
    let installed: boolean;
    try { installed = await deps.verifyInstalled(); }
    catch (error) { if (!signal.aborted) deps.observe?.("verify-error"); throw error; }
    if (!installed || signal.aborted) {
      if (!signal.aborted) { phase = "invalid-installation"; deps.observe?.("invalid-installation"); }
      return false;
    }
    for (;;) {
      // Evidence must predate the sample. An exit during inspect needs another sample.
      const priorExit = claim?.exit;
      let observation: NoiCompanionObservation;
      try { observation = await deps.inspect(); }
      catch (error) { if (!signal.aborted) deps.observe?.("inspect-error"); throw error; }
      if (signal.aborted) return false;
      lastObservation = observation;
      deps.observe?.(observation === "ready" ? "verified" : observation);
      if (observation === "ready") {
        missingAt = undefined;
        stableAt ??= now();
        if (now() - stableAt >= 60_000) recoveries = 0;
        phase = "ready"; readyAt = now(); readyUntil = readyAt + healthTtlMs;
        claim = undefined;
        retried = false;
        return true;
      }
      stableAt = undefined;
      if (!observation.endsWith("-missing")) missingAt = undefined;
      if (observation.endsWith("-missing")) {
        missingAt ??= now();
        if (deps.recover && !launchPending && (!claim || priorExit === "deferred") &&
            recoveries < 2 && now() - missingAt >= 20_000 && now() >= nextLaunchAt) {
          recoveries++;
          nextLaunchAt = now() + 60_000;
          await dispatch(deps.recover, signal);
          if (signal.aborted) return false;
        }
        phase = "unconfirmed";
        if (!claim || (recoveries > 0 && now() >= nextLaunchAt - 30_000)) return false;
        await pause(pollMs, signal);
        if (signal.aborted) return false;
        continue;
      }
      if (observation !== "absent") { phase = "conflict"; return false; }
      if (!launchPending && (!claim || (priorExit === "failed-absent" && !retried)) && now() >= nextLaunchAt) {
        // At most one retry per outage. A timeout or ordinary exit cannot authorize one.
        if (claim) retried = true;
        nextLaunchAt = now() + cooldownMs;
        phase = "starting";
        await dispatch(deps.launch, signal);
        if (signal.aborted) return false;
      }
      await pause(pollMs, signal);
      if (signal.aborted) return false;
    }
  }
  function ensure(force = false): Promise<boolean> {
    if (lifetime.signal.aborted) return Promise.resolve(false);
    if (queuedFresh) return queuedFresh;
    if (inFlight) {
      if (!force || checkingFresh) return inFlight;
      // A background check may already have sampled Windows before Start.
      // Start callers share one subsequent check, never that earlier sample.
      queuedFresh = inFlight.then(() => {
        queuedFresh = undefined;
        return ensure(true);
      });
      return queuedFresh;
    }
    if (!force && isReady()) return Promise.resolve(true);
    checkingFresh = force;
    const attempt = new AbortController();
    const signal = AbortSignal.any([lifetime.signal, attempt.signal]);
    let cancel!: () => void;
    const canceled = new Promise<boolean>(resolve => {
      cancel = () => resolve(false);
      signal.addEventListener("abort", cancel, { once: true });
    });
    const timer = setTimeout(() => { attempt.abort(); deps.observe?.("timeout"); }, timeoutMs);
    const work = check(signal).catch(() => false);
    inFlight = Promise.race([work, canceled]).then(ok => {
      if (!ok && !lifetime.signal.aborted && !["conflict", "invalid-installation"].includes(phase)) phase = "unconfirmed";
      return ok;
    }).finally(() => {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      attempt.abort();
      inFlight = undefined;
    });
    return inFlight;
  }
  return {
    ensure,
    isReady,
    status: () => ({ phase, lastObservation }),
    close() { lifetime.abort(); phase = "closed"; }
  };
}
