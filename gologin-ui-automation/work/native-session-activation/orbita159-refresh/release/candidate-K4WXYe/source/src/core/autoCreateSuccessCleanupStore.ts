import { createHash, randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { atomicUpdateJson } from "../utils/atomicFile.js";
import { AUTO_CREATE_PROFILE_ID, type AutoCreatePersistedSlot } from "./autoCreateTypes.js";

const textKeys = ["operationId", "profileId", "profileName", "accountCorrelationId", "accountRuntimeId",
  "localProfileDirectory", "browserProcessIdentity", "noiProcessIdentity", "closeIntentId"] as const;
type Identity = Record<typeof textKeys[number], string | null> & {
  ownerGeneration: number; slot: number; loginAttempts: number;
};
interface RecordV1 { version: 1; identity: Identity; dispatch: "intent" | "may_have_run" }
// Legacy claims have no attempt identifier and can never be released.
type JournalRecord = RecordV1 | { version: 2; identity: Identity; dispatch: "may_have_run"; claimId: string };
const identityKeys = [...textKeys, "ownerGeneration", "slot", "loginAttempts"] as const;
const invalid = () => new Error("Success cleanup identity or journal is invalid.");

function validIdentity(value: unknown): value is Identity {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Identity;
  return Object.keys(row).length === identityKeys.length
    && Object.keys(row).every(key => identityKeys.includes(key as typeof identityKeys[number]))
    && textKeys.every(key => row[key] === null || typeof row[key] === "string" && !!row[key]?.trim())
    && ["operationId", "profileId", "profileName", "closeIntentId"].every(key => typeof row[key as keyof Identity] === "string")
    && AUTO_CREATE_PROFILE_ID.test(row.profileId ?? "")
    && Number.isSafeInteger(row.ownerGeneration) && row.ownerGeneration >= 0
    && Number.isSafeInteger(row.slot) && row.slot >= 1 && row.slot <= 9
    && Number.isSafeInteger(row.loginAttempts) && row.loginAttempts >= 0;
}

function identityOf(slot: AutoCreatePersistedSlot): Identity {
  // Explicit allowlist: never serialize the account, proxy, error or evidence payload.
  const identity = { ownerGeneration: slot.ownerGeneration, slot: slot.slot, loginAttempts: slot.loginAttempts,
    ...Object.fromEntries(textKeys.map(key => [key, slot[key] ?? null])) } as Identity;
  if (!validIdentity(identity)) throw invalid();
  return identity;
}

function validRecord(value: unknown): value is JournalRecord {
  const row = value as JournalRecord | null;
  if (!row || typeof row !== "object" || !validIdentity(row.identity)) return false;
  if (row.version === 1) return Object.keys(row).length === 3 && ["intent", "may_have_run"].includes(row.dispatch);
  return row.version === 2 && Object.keys(row).length === 4 && row.dispatch === "may_have_run"
    && typeof row.claimId === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(row.claimId);
}

function sameIdentity(a: Identity, b: Identity): boolean {
  return identityKeys.every(key => a[key as keyof Identity] === b[key as keyof Identity]);
}

export interface AutoCreateSuccessCleanupStore {
  commitIntent(slot: AutoCreatePersistedSlot): Promise<void>;
  commitIntentWithPhysicalEnrichment(slot: AutoCreatePersistedSlot): Promise<void>;
  claimDispatch(slot: AutoCreatePersistedSlot): Promise<boolean>;
  claimStop(slot: AutoCreatePersistedSlot): Promise<SuccessStopClaim | undefined>;
}

export interface SuccessStopClaim {
  releaseUndispatched(active: () => boolean): Promise<void>;
}

/** A durable Stop claim, not a success receipt or proof of physical closure.
 * Crashes after claim but before dispatch deliberately leave an ambiguous claim.
 * Existing owners may be reconciled explicitly; this journal never adopts them.
 */
export function createAutoCreateSuccessCleanupStore(root?: string): AutoCreateSuccessCleanupStore {
  const directory = resolve(root ?? join(process.env.LOCALAPPDATA || process.env.XDG_STATE_HOME || process.env.TMP || ".",
    "GoLogin UI Automation", "success-cleanup"));
  const pathFor = (identity: Identity) => join(directory,
    `${identity.ownerGeneration}-${createHash("sha256").update(identity.operationId!).digest("hex")}.json`);
  const alreadyClaimed = new Error("Success cleanup dispatch already claimed.");
  const missingIntent = (): never => { throw new Error("Success cleanup intent is missing."); };
  async function commitIntent(slot: AutoCreatePersistedSlot, allowPhysicalEnrichment: boolean): Promise<void> {
    const identity = identityOf(slot);
    await atomicUpdateJson<JournalRecord>(pathFor(identity), "success-cleanup-intent", validRecord,
      () => ({ version: 1, identity, dispatch: "intent" }), current => {
        if (sameIdentity(current.identity, identity)) return current;
        // A completion can add physical evidence while an intent write awaits.
        // Only the exact unclaimed operation may add previously absent fields.
        // Known identities are immutable; claims remain uncertain even if no
        // receiver acknowledgement was observed. The atomic lock also orders
        // this amendment against concurrent claimDispatch/claimStop callers.
        const physicalKeys = ["localProfileDirectory", "browserProcessIdentity", "noiProcessIdentity"] as const;
        const canEnrich = allowPhysicalEnrichment && current.dispatch === "intent"
          && identityKeys.every(key => current.identity[key] === identity[key]
            || (physicalKeys.includes(key as typeof physicalKeys[number])
              && current.identity[key] === null && typeof identity[key] === "string"));
        if (!canEnrich) throw invalid();
        return { version: 1, identity, dispatch: "intent" };
      }, { backupMalformed: false });
  }
  async function claim(identity: Identity, claimId?: string): Promise<boolean> {
    try {
      await atomicUpdateJson<JournalRecord>(pathFor(identity), "success-cleanup-claim", validRecord,
        missingIntent, current => {
          if (!sameIdentity(current.identity, identity)) throw invalid();
          if (current.dispatch === "may_have_run") throw alreadyClaimed;
          return claimId ? { version: 2, identity, dispatch: "may_have_run", claimId }
            : { version: 1, identity, dispatch: "may_have_run" };
        }, { backupMalformed: false });
      return true;
    } catch (error) {
      if (error === alreadyClaimed) return false;
      // A failed write may already have installed the durable claim.
      throw error;
    }
  }
  return {
    async commitIntent(slot) { await commitIntent(slot, false); },
    async commitIntentWithPhysicalEnrichment(slot) { await commitIntent(slot, true); },
    async claimDispatch(slot) { return claim(identityOf(slot)); },
    async claimStop(slot) {
      const identity = identityOf(slot);
      const claimId = randomUUID();
      if (!await claim(identity, claimId)) return undefined;
      // Only the caller that won this attempt gets a release handle. Check
      // ownership and attempt again under the same lock as the durable write.
      let consumed = false;
      return {
        async releaseUndispatched(active) {
          if (consumed) throw invalid();
          consumed = true;
          await atomicUpdateJson<JournalRecord>(pathFor(identity), "success-cleanup-unsent", validRecord,
            missingIntent, current => {
              if (current.version !== 2 || current.claimId !== claimId ||
                !sameIdentity(current.identity, identity) || !active()) throw invalid();
              return { version: 1, identity, dispatch: "intent" };
            }, { backupMalformed: false });
        }
      };
    }
  };
}
