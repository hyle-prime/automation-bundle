import { createNoiScopedBootstrapAdapter, type BootstrapClaim, type BootstrapOwner } from "./noiBootstrapScopeTrial.js";

type BridgeRow = { nonce: string; bootstrapAttemptId: string; profileId: string; tabId: number; documentId: string; revision: number };
type RegistryRow = { profileId: string; operationId: string; generation: number; ownerRevision: number };
type Observation = { profileId: string; operationId: string; generation: number;
  claim: { nonce: string; attemptId: string; tabId: number; documentId: string }; signal: AbortSignal;
  verifyPeerAndDocument(signal: AbortSignal): Promise<boolean> };

/** Trial wiring for the actual bridge/supervisor snapshot APIs. Only the
 * authenticated, scoped native join may call onObservation. Route proof and
 * final navigation fencing remain separate mandatory authorities. */
export function createNoiBootstrapWiringTrial(deps: {
  bridgeSnapshot(): BridgeRow[];
  registrySnapshot(): RegistryRow[];
  verifyRoute(owner: BootstrapOwner, claim: BootstrapClaim, signal: AbortSignal): Promise<boolean>;
}) {
  const captured = new Map<string, { owner: BootstrapOwner; claim: BootstrapClaim; bridgeRevision: number }>();
  const current = (owner: BootstrapOwner, claim: BootstrapClaim): boolean => {
    const row = captured.get(claim.nonce);
    if (!row || row.owner.profileId !== owner.profileId || row.owner.operationId !== owner.operationId ||
        row.owner.generation !== owner.generation || row.owner.revision !== owner.revision) return false;
    const registry = deps.registrySnapshot().filter(r => r.profileId === owner.profileId);
    const bridge = deps.bridgeSnapshot().filter(r => r.nonce === claim.nonce);
    return registry.length === 1 && registry[0]!.operationId === owner.operationId &&
      registry[0]!.generation === owner.generation && registry[0]!.ownerRevision === owner.revision &&
      bridge.length === 1 && bridge[0]!.profileId === owner.profileId &&
      bridge[0]!.bootstrapAttemptId === claim.bootstrapAttemptId && bridge[0]!.tabId === claim.tabId &&
      bridge[0]!.documentId === claim.documentId && bridge[0]!.revision === row.bridgeRevision;
  };
  const adapter = createNoiScopedBootstrapAdapter({ current, verifyRoute: deps.verifyRoute });
  async function onObservation(value: Observation): Promise<void> {
    if (!value || value.signal.aborted || typeof value.verifyPeerAndDocument !== "function" || captured.has(value.claim.nonce)) return;
    const owners = deps.registrySnapshot().filter(r => r.profileId === value.profileId);
    const claims = deps.bridgeSnapshot().filter(r => r.nonce === value.claim.nonce);
    if (owners.length !== 1 || claims.length !== 1 || owners[0]!.operationId !== value.operationId ||
        owners[0]!.generation !== value.generation || claims[0]!.profileId !== value.profileId ||
        claims[0]!.bootstrapAttemptId !== value.claim.attemptId || claims[0]!.tabId !== value.claim.tabId ||
        claims[0]!.documentId !== value.claim.documentId) return;
    const owner: BootstrapOwner = { profileId: value.profileId, operationId: value.operationId,
      generation: value.generation, revision: owners[0]!.ownerRevision };
    const claim: BootstrapClaim = { nonce: value.claim.nonce, bootstrapAttemptId: value.claim.attemptId,
      tabId: value.claim.tabId, documentId: value.claim.documentId };
    const record = { owner, claim, bridgeRevision: claims[0]!.revision };
    captured.set(claim.nonce, record);
    try { await adapter.onObservation({ owner, claim, signal: value.signal, verifyPeerAndDocument: value.verifyPeerAndDocument }); }
    finally { if (captured.get(claim.nonce) === record) captured.delete(claim.nonce); }
  }
  /** Reserve a single navigation before dispatch. Caller must atomically
   * persist intent and check document+route again inside receiver callback;
   * UNKNOWN is never retried without explicit reconciliation. */
  async function navigateOnce(profile: { profileId?: string; extensionNonce?: string }, claim: BootstrapClaim,
    effect: {
      reserve(owner: BootstrapOwner, claim: BootstrapClaim, signal: AbortSignal): Promise<"reserved" | "exists" | "rejected">;
      dispatch(owner: BootstrapOwner, claim: BootstrapClaim, signal: AbortSignal): Promise<boolean>;
    }): Promise<"DISPATCHED" | "UNKNOWN" | "REJECTED"> {
    if (!profile.profileId || !profile.extensionNonce || profile.extensionNonce !== claim.nonce ||
      typeof effect?.reserve !== "function" || typeof effect?.dispatch !== "function") return "REJECTED";
    const row = captured.get(claim.nonce);
    if (!row || row.owner.profileId !== profile.profileId || !current(row.owner, claim)) return "REJECTED";
    const result = await adapter.withLiveScope(row.owner, claim, async signal => {
      if (signal.aborted || !current(row.owner, claim)) return "REJECTED" as const;
      let reserved: "reserved" | "exists" | "rejected";
      try { reserved = await effect.reserve(row.owner, claim, signal); } catch { return "UNKNOWN" as const; }
      if (reserved === "exists") return "UNKNOWN" as const;
      if (reserved !== "reserved") return "REJECTED" as const;
      if (signal.aborted || !await adapter.verifier(profile, claim)) return "UNKNOWN" as const;
      try {
        // Receiver must perform its own final fenced check before side effect.
        if (signal.aborted || !current(row.owner, claim)) return "UNKNOWN" as const;
        const ok = await effect.dispatch(row.owner, claim, signal);
        return ok && !signal.aborted && current(row.owner, claim) ? "DISPATCHED" as const : "UNKNOWN" as const;
      } catch { return "UNKNOWN" as const; }
    });
    return result ?? "REJECTED";
  }
  /** Initial acquisition is fenced by the same native identity scope but must
   * not require a route before it can create one. A missing ACK is ambiguous;
   * the caller must reconcile this same requestId instead of replaying it. */
  async function requestInitialProxyOnce(profile: { profileId?: string; extensionNonce?: string }, claim: BootstrapClaim,
    requestId: string, effect: {
      reserve(owner: BootstrapOwner, claim: BootstrapClaim, requestId: string, signal: AbortSignal): Promise<"reserved" | "exists" | "rejected">;
      dispatch(owner: BootstrapOwner, claim: BootstrapClaim, requestId: string, signal: AbortSignal): Promise<boolean>;
    }): Promise<"DISPATCHED" | "UNKNOWN" | "REJECTED"> {
    if (!profile.profileId || !profile.extensionNonce || profile.extensionNonce !== claim.nonce ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(requestId) ||
      typeof effect?.reserve !== "function" || typeof effect?.dispatch !== "function") return "REJECTED";
    const row = captured.get(claim.nonce);
    if (!row || row.owner.profileId !== profile.profileId || !current(row.owner, claim)) return "REJECTED";
    const result = await adapter.withIdentityScope(row.owner, claim, async signal => {
      let reserved: "reserved" | "exists" | "rejected";
      try { reserved = await effect.reserve(row.owner, claim, requestId, signal); } catch { return "UNKNOWN" as const; }
      if (reserved === "exists") return "UNKNOWN" as const;
      if (reserved !== "reserved") return "REJECTED" as const;
      if (signal.aborted || !current(row.owner, claim) || !await adapter.identityVerifier(profile, claim)) return "UNKNOWN" as const;
      try {
        // Dispatch must recheck document/owner on the receiving worker at the
        // actual effect boundary; an HTTP ACK does not satisfy that contract.
        if (signal.aborted || !current(row.owner, claim)) return "UNKNOWN" as const;
        const ok = await effect.dispatch(row.owner, claim, requestId, signal);
        return ok && !signal.aborted && current(row.owner, claim) ? "DISPATCHED" as const : "UNKNOWN" as const;
      } catch { return "UNKNOWN" as const; }
    });
    return result ?? "REJECTED";
  }
  function boundOwner(profile: {profileId?:string;extensionNonce?:string}, claim: BootstrapClaim): BootstrapOwner | undefined {
    if(!profile.profileId || !profile.extensionNonce || profile.extensionNonce!==claim.nonce)return;
    const row=captured.get(claim.nonce);
    if(!row || row.owner.profileId!==profile.profileId || !current(row.owner,claim))return;
    return Object.freeze({...row.owner});
  }
  return Object.freeze({ onObservation, boundOwner, verifier: adapter.verifier, identityVerifier: adapter.identityVerifier,
    requestInitialProxyOnce, navigateOnce });
}
