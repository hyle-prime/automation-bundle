import { createHash } from "node:crypto";
import { join } from "node:path";
import { atomicUpdateJson, readJsonStrict } from "../utils/atomicFile.js";

export interface LoginReceiptIdentity {
  generation: number;
  operationId: string;
  slot: number;
  profileId: string;
  accountCorrelationId: string;
  attempt: number;
  bridgeAttemptId: string;
}

export interface LoginReceipt extends LoginReceiptIdentity {
  id: string;
  state: string;
  status: string;
  createdAt: string;
  conflict: boolean;
}

interface ReceiptJournal { version: 1; receipts: Record<string, LoginReceipt> }

export function loginReceiptId(identity: LoginReceiptIdentity): string {
  return createHash("sha256").update(JSON.stringify([identity.generation, identity.operationId, identity.slot,
    identity.profileId, identity.accountCorrelationId, identity.attempt, identity.bridgeAttemptId])).digest("base64url");
}

function validReceipt(value: unknown): value is LoginReceipt {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as LoginReceipt;
  const keys = ["id", "generation", "operationId", "slot", "profileId", "accountCorrelationId", "attempt",
    "bridgeAttemptId", "state", "status", "createdAt", "conflict"];
  return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
    && Number.isSafeInteger(r.generation) && r.generation >= 0 && typeof r.operationId === "string"
    && r.operationId.length > 0 && r.operationId.length <= 128 && Number.isInteger(r.slot) && r.slot >= 1 && r.slot <= 9
    && /^[a-f0-9]{24}$/.test(r.profileId) && /^[A-Za-z0-9_-]{20,128}$/.test(r.accountCorrelationId)
    && Number.isSafeInteger(r.attempt) && r.attempt >= 1 && /^[A-Za-z0-9_-]{8,96}$/.test(r.bridgeAttemptId)
    && /^[a-z0-9_]{1,64}$/.test(r.state) && /^[a-z0-9_]{1,64}$/.test(r.status)
    && typeof r.createdAt === "string" && typeof r.conflict === "boolean" && r.id === loginReceiptId(r);
}

function validJournal(value: unknown): value is ReceiptJournal {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const journal = value as ReceiptJournal;
  return journal.version === 1 && Boolean(journal.receipts) && typeof journal.receipts === "object"
    && !Array.isArray(journal.receipts) && Object.keys(journal).every(key => ["version", "receipts"].includes(key))
    && Object.entries(journal.receipts).every(([key, receipt]) => validReceipt(receipt) && key === receipt.id);
}

export function defaultLoginReceiptPath(): string {
  const base = process.env.LOCALAPPDATA || process.env.XDG_STATE_HOME || process.env.TMP || ".";
  return join(base, "GoLogin UI Automation", "auto-create-login-receipts.json");
}

export function createLoginReceiptStore(path = defaultLoginReceiptPath()) {
  return {
    async record(identity: LoginReceiptIdentity, state: string, status: string): Promise<"stored" | "duplicate" | "conflict"> {
      const id = loginReceiptId(identity);
      const proposed: LoginReceipt = { ...identity, id, state, status, createdAt: new Date().toISOString(), conflict: false };
      if (!validReceipt(proposed)) throw new Error("Invalid login receipt identity.");
      let result: "stored" | "duplicate" | "conflict" = "stored";
      await atomicUpdateJson<ReceiptJournal>(path, `login-receipt-${id.slice(0, 16)}`, validJournal,
        () => ({ version: 1, receipts: {} }), journal => {
          const prior = journal.receipts[id];
          if (prior) {
            if (prior.conflict || prior.state !== state || prior.status !== status) {
              result = "conflict";
              journal.receipts[id] = { ...prior, conflict: true };
            } else result = "duplicate";
          } else journal.receipts[id] = proposed;
          return journal;
        }, { backupMalformed: false });
      return result;
    },
    async list(): Promise<LoginReceipt[]> {
      return Object.values((await readJsonStrict(path, validJournal, { backupMalformed: false }))?.receipts ?? {});
    }
  };
}
