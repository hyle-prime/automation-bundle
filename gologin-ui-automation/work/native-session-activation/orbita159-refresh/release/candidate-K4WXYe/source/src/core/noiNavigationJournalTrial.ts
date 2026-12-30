import { createHash } from "node:crypto";
import { atomicUpdateJson } from "../utils/atomicFile.js";
import type { BootstrapClaim, BootstrapOwner } from "./noiBootstrapScopeTrial.js";

type RecordEntry = { key: string; operationId: string; profileId: string; generation: number; state: "MAY_HAVE_DISPATCHED" };
type Journal = { version: 1; entries: Record<string, RecordEntry> };
function valid(value: unknown): value is Journal {
  if (!value || typeof value !== "object") return false;
  const j = value as Journal;
  return j.version === 1 && !!j.entries && typeof j.entries === "object" && !Array.isArray(j.entries) &&
    Object.entries(j.entries).every(([key, row]) => /^[a-f0-9]{64}$/.test(key) && row && row.key === key &&
      typeof row.operationId === "string" && !!row.operationId && /^[a-f0-9]{24}$/.test(row.profileId) &&
      Number.isSafeInteger(row.generation) && row.generation >= 0 && row.state === "MAY_HAVE_DISPATCHED");
}

/** Separate durable receipt avoids advancing the owner revision during an
 * active native observation. It stores no nonce, email or document ID. */
export function createNoiNavigationJournalTrial(path: string) {
  async function reserve(owner: BootstrapOwner, claim: BootstrapClaim, signal: AbortSignal): Promise<"reserved" | "exists" | "rejected"> {
    if (signal.aborted || !/^[a-f0-9]{24}$/.test(owner.profileId) || !owner.operationId ||
      !Number.isSafeInteger(owner.generation) || owner.generation < 0 || !claim.nonce ||
      !claim.bootstrapAttemptId || !Number.isSafeInteger(claim.tabId) || claim.tabId < 0 || !claim.documentId) return "rejected";
    // One navigation for the operation, even if a tab/document is replaced
    // after an ambiguous dispatch. Never mint a new receipt for a new page.
    const key = createHash("sha256").update(JSON.stringify([owner.operationId, owner.profileId, owner.generation])).digest("hex");
    let result: "reserved" | "exists" | "rejected" = "rejected";
    await atomicUpdateJson(path, `noi-navigation-${key}`, valid, () => ({ version: 1, entries: {} }), current => {
      const journal = current as Journal;
      if (journal.entries[key]) { result = "exists"; return journal; }
      if (signal.aborted) return current;
      journal.entries[key] = { key, operationId: owner.operationId, profileId: owner.profileId,
        generation: owner.generation, state: "MAY_HAVE_DISPATCHED" };
      result = "reserved"; return journal;
    }, { backupMalformed: false });
    // If cancellation arrived after persistence, keep the receipt and never dispatch.
    return signal.aborted ? "rejected" : result;
  }
  return Object.freeze({ reserve });
}
