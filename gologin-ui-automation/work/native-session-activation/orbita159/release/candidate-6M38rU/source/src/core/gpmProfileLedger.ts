import { join } from "node:path";
import { atomicUpdateJson, readJsonStrict } from "../utils/atomicFile.js";
import type { ProfileRef } from "./browserProviders/types.js";

export interface GpmProfileLedgerEntry {
  jobId: string;
  itemId: string;
  instanceId: string;
  profile?: ProfileRef;
  correlation: string;
  name: string;
  status: "intent" | "created" | "confirmed" | "unknown";
  createdAt: string;
}

interface GpmProfileLedger { version: 1; entries: GpmProfileLedgerEntry[] }
function valid(value: unknown): value is GpmProfileLedger {
  return Boolean(value) && typeof value === "object" && (value as { version?: unknown }).version === 1 && Array.isArray((value as { entries?: unknown }).entries);
}
function path(): string {
  return join(process.env.LOCALAPPDATA || process.env.APPDATA || process.cwd(), "GoLogin UI Automation", "gpm-profile-ledger.json");
}
export async function readGpmProfileLedger(): Promise<GpmProfileLedgerEntry[]> {
  return (await readJsonStrict(path(), valid))?.entries ?? [];
}
export async function recordGpmProfile(entry: GpmProfileLedgerEntry): Promise<void> {
  await atomicUpdateJson(path(), `gpm-profile-${entry.itemId}`, valid, () => ({ version: 1 as const, entries: [] }), (ledger) => ({
    version: 1 as const,
    entries: [...ledger.entries.filter((current) => current.itemId !== entry.itemId), entry]
  }));
}
