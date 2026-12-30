import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { atomicUpdateJson } from "../utils/atomicFile.js";
import { AUTO_CREATE_PROFILE_ID, type AutoCreatePersistedSlot } from "./autoCreateTypes.js";

const textKeys = ["operationId", "profileId", "profileName", "accountCorrelationId", "accountRuntimeId",
  "localProfileDirectory", "browserProcessIdentity", "noiProcessIdentity", "closeIntentId"] as const;
type Identity = Record<typeof textKeys[number], string | null> & {
  ownerGeneration: number; slot: number; loginAttempts: number;
};
interface RecordV1 { version: 1; identity: Identity; dispatch: "intent" | "may_have_run" }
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

function validRecord(value: unknown): value is RecordV1 {
  const row = value as RecordV1 | null;
  return !!row && typeof row === "object" && Object.keys(row).length === 3
    && row.version === 1 && validIdentity(row.identity) && ["intent", "may_have_run"].includes(row.dispatch);
}

function sameIdentity(a: Identity, b: Identity): boolean {
  return identityKeys.every(key => a[key as keyof Identity] === b[key as keyof Identity]);
}

export interface AutoCreateSuccessCleanupStore {
  commitIntent(slot: AutoCreatePersistedSlot): Promise<void>;
  claimDispatch(slot: AutoCreatePersistedSlot): Promise<boolean>;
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
  return {
    async commitIntent(slot) {
      const identity = identityOf(slot);
      await atomicUpdateJson<RecordV1>(pathFor(identity), "success-cleanup-intent", validRecord,
        () => ({ version: 1, identity, dispatch: "intent" }), current => {
          if (!sameIdentity(current.identity, identity)) throw invalid();
          // Never reset an uncertain dispatch when the success event is repeated.
          return current;
        }, { backupMalformed: false });
    },
    async claimDispatch(slot) {
      const identity = identityOf(slot);
      try {
        await atomicUpdateJson<RecordV1>(pathFor(identity), "success-cleanup-claim", validRecord,
          () => { throw new Error("Success cleanup intent is missing."); }, current => {
            if (!sameIdentity(current.identity, identity)) throw invalid();
            if (current.dispatch === "may_have_run") throw alreadyClaimed;
            return { ...current, dispatch: "may_have_run" };
          }, { backupMalformed: false });
        return true;
      } catch (error) {
        if (error === alreadyClaimed) return false;
        // Read/write failures are not permission to dispatch, including an
        // ambiguous write that might have installed the durable claim.
        throw error;
      }
    }
  };
}
