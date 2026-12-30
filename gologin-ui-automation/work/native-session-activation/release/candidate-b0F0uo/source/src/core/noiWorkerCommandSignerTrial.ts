import { createPublicKey, randomBytes, sign, type KeyObject } from "node:crypto";

// Isolated trial: callers must supply a signer key and a scoped, authenticated
// capability. This is NOT an installation signer or a production authority.
const origin = "chrome-extension://mkgohmbhiedjbkcaakpmfkpoffonapeb";
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const hex = (v: unknown, n: number): v is string => typeof v === "string" && new RegExp(`^[a-f0-9]{${n}}$`).test(v);
type Owner = { profileId: string; operationId: string; generation: number; ownerRevision: number };
type Claim = { nonce: string; attemptId: string; tabId: number; documentId: string };
type Session = { clientId: string; hello: string };
type Action = { op: "owner-bind" } | { op: "initial-proxy" | "proxy-status" | "proxy-route"; requestId: string } |
  { op: "navigation-fenced"; requestId: string; revision: string };
type ProofAction = { op: "scope-probe"; probeId: string };
export type NoiCommandContext = { owner: Owner; claim: Claim; session: Session };

/** reserve must atomically check the authoritative current owner/claim/session,
 * consume this command ID and reject replay. revalidate must check the same
 * native/document/route scope after every await. No HTTP caller may supply an
 * implementation of those trusted capabilities. */
export function createNoiWorkerCommandSignerTrial(options: {
  key: KeyObject; context: NoiCommandContext; signal: AbortSignal;
  reserve(context: NoiCommandContext, commandId: string, action: Action | ProofAction): Promise<boolean>;
  revalidate(context: NoiCommandContext, action: Action | ProofAction): Promise<boolean>;
  now?: () => number; randomId?: () => string;
}) {
  const { key, signal } = options, now = options.now ?? Date.now;
  if (key?.type !== "private" || key.asymmetricKeyType !== "ec" ||
      key.asymmetricKeyDetails?.namedCurve !== "prime256v1" ||
      typeof options.reserve !== "function" || typeof options.revalidate !== "function") throw new Error("Invalid trial signer authority");
  const context = structuredClone(options.context);
  const { owner, claim, session } = context;
  if (!owner || !hex(owner.profileId, 24) || !/^[A-Za-z0-9_-]{1,100}$/.test(owner.operationId) ||
      !Number.isSafeInteger(owner.generation) || owner.generation < 0 || !Number.isSafeInteger(owner.ownerRevision) || owner.ownerRevision < 1 ||
      !claim || !hex(claim.nonce, 48) || !hex(claim.attemptId, 48) || !Number.isSafeInteger(claim.tabId) || claim.tabId < 0 ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(claim.documentId) || !session || !hex(session.clientId, 32) ||
      !/^04[a-f0-9]{128}$/.test(session.hello)) throw new Error("Invalid trial signer context");
  const spki = createPublicKey(key).export({ type: "spki", format: "der" }).toString("base64url");
  const nextId = options.randomId ?? (() => randomBytes(16).toString("hex"));
  async function issue(action: Action): Promise<Record<string, unknown> | null> {
    if (signal.aborted || !action || !["owner-bind", "initial-proxy", "proxy-status", "proxy-route", "navigation-fenced"].includes(action.op) ||
      (action.op !== "owner-bind" && !uuid.test(action.requestId)) ||
      (action.op === "navigation-fenced" && !hex(action.revision, 64))) return null;
    const commandId = nextId(); if (!hex(commandId, 32)) return null;
    const expiresAt = now() + 4000;
    if (!Number.isSafeInteger(expiresAt)) return null;
    try {
      if (!await options.reserve(structuredClone(context), commandId, structuredClone(action)) || signal.aborted || now() >= expiresAt ||
          !await options.revalidate(structuredClone(context), structuredClone(action)) || signal.aborted || now() >= expiresAt) return null;
      const common = { v: 1, op: action.op, commandId, nonce: claim.nonce, attemptId: claim.attemptId,
        tabId: claim.tabId, documentId: claim.documentId, expiresAt };
      const tail = action.op === "owner-bind" ? [owner.profileId, owner.operationId, owner.generation, owner.ownerRevision,
        claim.nonce, claim.attemptId, claim.tabId, claim.documentId, expiresAt] : [owner.profileId, owner.operationId, owner.generation, owner.ownerRevision, action.requestId,
        claim.nonce, claim.attemptId, claim.tabId, claim.documentId, expiresAt, ...(action.op === "navigation-fenced" ? [action.revision] : [])];
      const transcript = Buffer.from(JSON.stringify(["noi-worker-command-v1", origin, session.clientId, session.hello, action.op, commandId, ...tail]));
      const signature = sign("sha256", transcript, { key, dsaEncoding: "ieee-p1363" }).toString("hex");
      if (signal.aborted || now() >= expiresAt || !await options.revalidate(structuredClone(context), structuredClone(action)) || signal.aborted || now() >= expiresAt) return null;
      return action.op === "owner-bind" ? { ...common, ...owner, signature } :
        { ...common, ...owner, requestId: action.requestId, ...(action.op === "navigation-fenced" ? { revision: action.revision } : {}), signature };
    } catch { return null; }
  }
  /** A short-lived proof for a caller-provided unique challenge, never an
   * authorization by itself. reserve must reject challenge replay, including
   * across process restart. The verifier separately checks route at effect. */
  async function issueScopeProof(probeId: string): Promise<Record<string, unknown> | null> {
    if (signal.aborted || !hex(probeId, 32)) return null;
    const expiresAt = now() + 800, action: ProofAction = { op: "scope-probe", probeId };
    if (!Number.isSafeInteger(expiresAt)) return null;
    try {
      if (!await options.reserve(structuredClone(context), probeId, action) || signal.aborted || now() >= expiresAt ||
          !await options.revalidate(structuredClone(context), action) || signal.aborted || now() >= expiresAt) return null;
      const transcript = Buffer.from(JSON.stringify(["noi-worker-scope-v1", origin, session.clientId, session.hello,
        probeId, owner.profileId, owner.operationId, owner.generation, owner.ownerRevision,
        claim.nonce, claim.attemptId, claim.tabId, claim.documentId, expiresAt]));
      const signature = sign("sha256", transcript, { key, dsaEncoding: "ieee-p1363" }).toString("hex");
      if (signal.aborted || now() >= expiresAt || !await options.revalidate(structuredClone(context), action) || signal.aborted || now() >= expiresAt) return null;
      return { v: 1, op: "scope-proof", probeId, ...session, ...owner, ...claim, expiresAt, signature };
    } catch { return null; }
  }
  return Object.freeze({ spki, issue, issueScopeProof });
}
