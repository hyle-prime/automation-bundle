import type { NoiBoundChannel, NoiOwner, NoiProfile } from "./autoCreateNoiPipeline.js";
import type { createNoiBootstrapWiringTrial } from "./noiBootstrapWiringTrial.js";

type Wiring = ReturnType<typeof createNoiBootstrapWiringTrial>;
type Observation = Parameters<Wiring["onObservation"]>[0] & { registerScopeHandler?: NoiBoundChannel["registerScopeHandler"]; command?: NoiBoundChannel["command"]; status?: NoiBoundChannel["status"]; route?: NoiBoundChannel["route"]; navigate?: NoiBoundChannel["navigate"]; ownerBind?: NoiBoundChannel["ownerBind"]; helperSession?: NoiBoundChannel["helperSession"] };
type Waiter = { owner: NoiOwner; profile: NoiProfile; run: (signal: AbortSignal, channel: NoiBoundChannel) => Promise<void> };

/** Trial-only rendezvous between the supervisor's pipeline and the live,
 * authenticated native observation. The actual gateway must call onObservation;
 * registering a waiter or receiving an HTTP claim is never authorization. */
export function createNoiBoundOwnerSchedulerTrial(wiring: Wiring, timeoutMs = 30_000) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) throw new Error("Invalid scope deadline");
  const waiting = new Map<string, Waiter>();

  async function withBoundOwner<T>(owner: NoiOwner, profile: NoiProfile, signal: AbortSignal,
    callback: (scopeSignal: AbortSignal, channel: NoiBoundChannel) => Promise<T>): Promise<T | undefined> {
    if (signal.aborted || !owner.operationId || !Number.isSafeInteger(owner.generation) ||
        !Number.isInteger(owner.slot) || owner.slot < 1 || owner.slot > 9 || !/^[a-f0-9]{24}$/.test(profile.profileId) ||
        waiting.has(owner.operationId)) return undefined;
    return new Promise<T | undefined>((resolve, reject) => {
      let settled = false; const lifetime = new AbortController();
      const finish = (value: T | undefined, error?: unknown) => {
        if (settled) return;
        settled = true; lifetime.abort(); clearTimeout(timer); signal.removeEventListener("abort", abort);
        if (waiting.get(owner.operationId) === waiter) waiting.delete(owner.operationId);
        if (error !== undefined) reject(error); else resolve(value);
      };
      const abort = () => finish(undefined);
      const timer = setTimeout(abort, timeoutMs);
      const waiter: Waiter = { owner: { ...owner }, profile: { ...profile }, async run(scopeSignal, channel) {
        if (settled || signal.aborted || scopeSignal.aborted) return finish(undefined);
        try { const result = await callback(AbortSignal.any([signal, scopeSignal, lifetime.signal]), channel);
          finish(signal.aborted || scopeSignal.aborted || lifetime.signal.aborted ? undefined : result);
        } catch (error) { finish(undefined, error); }
      } };
      waiting.set(owner.operationId, waiter);
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
    });
  }

  async function onObservation(value: Observation): Promise<void> {
    const waiter = value && waiting.get(value.operationId);
    if (!waiter || value.signal.aborted || waiter.owner.generation !== value.generation ||
        waiter.profile.profileId !== value.profileId || typeof value.command !== "function" ||
        !/^[a-f0-9]{32}$/.test(value.helperSession?.clientId ?? "") ||
        !/^04[a-f0-9]{128}$/.test(value.helperSession?.hello ?? "")) return;
    const local = new AbortController();
    const scopeSignal = AbortSignal.any([value.signal, local.signal]);
    const observed = wiring.onObservation({ ...value, signal: scopeSignal });
    try {
      const identity = { profileId: value.profileId, extensionNonce: value.claim.nonce };
      const claim = { nonce: value.claim.nonce, bootstrapAttemptId: value.claim.attemptId,
        tabId: value.claim.tabId, documentId: value.claim.documentId };
      if (!await wiring.identityVerifier(identity, claim) || scopeSignal.aborted ||
          waiting.get(value.operationId) !== waiter) return;
      const pinnedOwner = wiring.boundOwner(identity,claim);
      if(!pinnedOwner || !Number.isSafeInteger(pinnedOwner.revision) || pinnedOwner.revision<1)return;
      const current=()=>{
        const owner=wiring.boundOwner(identity,claim);
        return !scopeSignal.aborted && owner?.profileId===pinnedOwner.profileId &&
          owner.operationId===pinnedOwner.operationId && owner.generation===pinnedOwner.generation && owner.revision===pinnedOwner.revision;
      };
      const verify=async()=>current() && await wiring.identityVerifier(identity,claim) && current();
      const command = value.command, status = value.status, route = value.route, navigate = value.navigate, ownerBind = value.ownerBind;
      let registered=false;
      const channel: NoiBoundChannel = Object.freeze({ ownerRevision:pinnedOwner.revision, claim: Object.freeze({ ...value.claim }),
        helperSession: Object.freeze({ ...value.helperSession! }),
        ...(value.registerScopeHandler ? { registerScopeHandler(handler: (probeId:string,signal:AbortSignal)=>Promise<Record<string,unknown>|null>) {
          if(registered || !current() || typeof handler!=='function')throw new Error('Native scope handler unavailable');
          registered=true;
          value.registerScopeHandler!(async(probeId,signal)=>{
            const active=AbortSignal.any([signal,scopeSignal]);
            if(active.aborted || !/^[a-f0-9]{32}$/.test(probeId) || !await verify())return null;
            const result=await handler(probeId,active);
            return active.aborted || !await verify()?null:result;
          });
        } } : {}),
        async command(payload: Record<string, unknown>, signal: AbortSignal) {
          if (scopeSignal.aborted || signal.aborted || !await verify()) return "UNKNOWN";
          try { const result = await command(payload, AbortSignal.any([scopeSignal, signal]));
            return scopeSignal.aborted || signal.aborted || !current() ? "UNKNOWN" : result;
          } catch { return "UNKNOWN"; }
        },
        ...(status ? { async status(payload: Record<string, unknown>, signal: AbortSignal) {
          if (scopeSignal.aborted || signal.aborted || !await verify()) return "UNKNOWN";
          try { const result = await status(payload, AbortSignal.any([scopeSignal, signal]));
            return scopeSignal.aborted || signal.aborted || !current() ? "UNKNOWN" : result;
          } catch { return "UNKNOWN"; }
        } } : {}),
        ...(route ? { async route(payload: Record<string, unknown>, signal: AbortSignal) {
          const unknown = { state: "UNKNOWN" as const };
          if (scopeSignal.aborted || signal.aborted || !await verify()) return unknown;
          try { const result = await route(payload, AbortSignal.any([scopeSignal, signal]));
            if (scopeSignal.aborted || signal.aborted || !current() || !result ||
                (result.state === "CURRENT" && !/^[a-f0-9]{64}$/.test(result.revision ?? "")) ||
                !["CURRENT", "UNKNOWN", "REJECTED"].includes(result.state)) return unknown;
            return result;
          } catch { return unknown; }
        } } : {}),
        ...(ownerBind ? { async ownerBind(payload: Record<string, unknown>, signal: AbortSignal) {
          if (scopeSignal.aborted || signal.aborted || !await verify()) return "UNKNOWN";
          try { const result = await ownerBind(payload, AbortSignal.any([scopeSignal, signal]));
            return scopeSignal.aborted || signal.aborted || !current() ? "UNKNOWN" : result;
          } catch { return "UNKNOWN"; }
        } } : {}),
        ...(navigate ? { async navigate(payload: Record<string, unknown>, signal: AbortSignal) {
          if (scopeSignal.aborted || signal.aborted || !await verify() || !await wiring.verifier(identity, claim) || !current()) return "UNKNOWN";
          try { const result = await navigate(payload, AbortSignal.any([scopeSignal, signal]));
            return scopeSignal.aborted || signal.aborted || !current() ? "UNKNOWN" : result;
          } catch { return "UNKNOWN"; }
        } } : {}) });
      // Claim this waiter synchronously before invoking it. Duplicate native
      // observations cannot invoke a second proxy dispatch.
      waiting.delete(value.operationId);
      await waiter.run(scopeSignal, channel);
    } finally { local.abort(); await observed; }
  }
  return Object.freeze({ withBoundOwner, onObservation });
}
