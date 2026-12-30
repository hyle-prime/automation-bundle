/** Trial-only scoped rendezvous. A scope is an observation, not a grant. */
export type BootstrapClaim = { nonce: string; bootstrapAttemptId: string; tabId: number; documentId: string };
export type BootstrapOwner = { profileId: string; operationId: string; generation: number; revision: number };
export type BootstrapScope = { owner: BootstrapOwner; claim: BootstrapClaim; signal: AbortSignal;
  /** Kernel-backed liveness and document challenge supplied by the gateways. */
  verifyPeerAndDocument(signal: AbortSignal): Promise<boolean> };

const equalOwner = (a: BootstrapOwner, b: BootstrapOwner) => a.profileId === b.profileId &&
  a.operationId === b.operationId && a.generation === b.generation && a.revision === b.revision;
const equalClaim = (a: BootstrapClaim, b: BootstrapClaim) => a.nonce === b.nonce &&
  a.bootstrapAttemptId === b.bootstrapAttemptId && a.tabId === b.tabId && a.documentId === b.documentId;

/** Requires an independently authenticated route authority, and an atomic
 * effect fence for actual navigation. A true result is only a short-lived
 * readiness hint; it cannot itself authorize a browser action. */
export function createNoiBootstrapScopeTrial(deps: {
  current(owner: BootstrapOwner, claim: BootstrapClaim): boolean;
  verifyRoute(owner: BootstrapOwner, claim: BootstrapClaim, signal: AbortSignal): Promise<boolean>;
}) {
  const scopes = new Map<string, BootstrapScope>();
  async function withinScope(scope: BootstrapScope, callback: () => Promise<void>): Promise<void> {
    if (!scope || scope.signal.aborted || scopes.has(scope.claim.nonce) ||
        !deps.current(scope.owner, scope.claim)) return;
    scopes.set(scope.claim.nonce, scope);
    try { await callback(); }
    finally { if (scopes.get(scope.claim.nonce) === scope) scopes.delete(scope.claim.nonce); }
  }
  async function check(owner: BootstrapOwner, claim: BootstrapClaim, requireRoute: boolean): Promise<boolean> {
    const scope = scopes.get(claim.nonce);
    const current = () => !!scope && scopes.get(claim.nonce) === scope && !scope.signal.aborted &&
      equalOwner(scope.owner, owner) && equalClaim(scope.claim, claim) && deps.current(owner, claim);
    if (!current() || !scope) return false;
    try {
      if (!await scope.verifyPeerAndDocument(scope.signal) || !current()) return false;
      if (requireRoute && (!await deps.verifyRoute(owner, claim, scope.signal) || !current())) return false;
      return await scope.verifyPeerAndDocument(scope.signal) === true && current();
    } catch { return false; }
  }
  // Identity alone is sufficient to ask the worker to acquire its first
  // proxy; requiring a route here would deadlock before any proxy exists.
  // It is not sufficient to navigate or disclose credentials.
  const identityReady = (owner: BootstrapOwner, claim: BootstrapClaim) => check(owner, claim, false);
  const ready = (owner: BootstrapOwner, claim: BootstrapClaim) => check(owner, claim, true);
  /** Never treat a ready hint as an effect lease: execute while the same
   * native scope is live and require a separate durable reservation. */
  async function withLiveScope<T>(owner: BootstrapOwner, claim: BootstrapClaim,
    callback: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> {
    const scope = scopes.get(claim.nonce);
    if (!scope || !await ready(owner, claim) || scopes.get(claim.nonce) !== scope || scope.signal.aborted) return undefined;
    return callback(scope.signal);
  }
  async function withIdentityScope<T>(owner: BootstrapOwner, claim: BootstrapClaim,
    callback: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> {
    const scope = scopes.get(claim.nonce);
    if (!scope || !await identityReady(owner, claim) || scopes.get(claim.nonce) !== scope || scope.signal.aborted) return undefined;
    return callback(scope.signal);
  }
  return Object.freeze({ withinScope, identityReady, ready, withLiveScope, withIdentityScope });
}

/** Connect a scoped observation to the existing QuickCreate bootstrap verifier
 * contract. onObservation must only be called by the pinned native join, and
 * neither this adapter nor its verifier is installed in the live application.
 * The real navigation adapter must still recheck owner, document and route. */
export function createNoiScopedBootstrapAdapter(deps: {
  current(owner: BootstrapOwner, claim: BootstrapClaim): boolean;
  verifyRoute(owner: BootstrapOwner, claim: BootstrapClaim, signal: AbortSignal): Promise<boolean>;
}) {
  const authority = createNoiBootstrapScopeTrial(deps);
  const live = new Map<string, BootstrapOwner>();
  async function onObservation(scope: BootstrapScope): Promise<void> {
    if (!scope || scope.signal.aborted || live.has(scope.claim.nonce)) return;
    await authority.withinScope(scope, async () => {
      live.set(scope.claim.nonce, scope.owner);
      try {
        await new Promise<void>(resolve => {
          if (scope.signal.aborted) return resolve();
          scope.signal.addEventListener("abort", () => resolve(), { once: true });
          if (scope.signal.aborted) resolve();
        });
      } finally { if (live.get(scope.claim.nonce) === scope.owner) live.delete(scope.claim.nonce); }
    });
  }
  async function verifier(profile: { profileId?: string; extensionNonce?: string },
    claim: { tabId: number; documentId: string; bootstrapAttemptId: string }): Promise<boolean> {
    if (!profile.profileId || !profile.extensionNonce) return false;
    const owner = live.get(profile.extensionNonce);
    if (!owner || owner.profileId !== profile.profileId) return false;
    return authority.ready(owner, { ...claim, nonce: profile.extensionNonce });
  }
  async function identityVerifier(profile: { profileId?: string; extensionNonce?: string },
    claim: { tabId: number; documentId: string; bootstrapAttemptId: string }): Promise<boolean> {
    if (!profile.profileId || !profile.extensionNonce) return false;
    const owner = live.get(profile.extensionNonce);
    if (!owner || owner.profileId !== profile.profileId) return false;
    return authority.identityReady(owner, { ...claim, nonce: profile.extensionNonce });
  }
  return Object.freeze({ onObservation, verifier, identityVerifier, withLiveScope: authority.withLiveScope,
    withIdentityScope: authority.withIdentityScope });
}
