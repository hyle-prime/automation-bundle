import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { atomicWriteFile, readJsonStrict } from "./atomicFile.js";

const receiptDirectory = resolve("artifacts", "dry-run-receipts");

async function hashFile(path: string): Promise<string> {
  return createHash("sha256").update(await readFile(resolve(path))).digest("hex");
}

function hashValue(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

async function writeReceipt(hash: string, source: string): Promise<string> {
  const path = join(receiptDirectory, `${hash}.json`);
  await atomicWriteFile(path, JSON.stringify({ version: 1, hash, source, dryRunAt: new Date().toISOString() }, null, 2));
  return path;
}

interface DryRunReceipt { version?: 1; hash: string; source: string; dryRunAt: string }
function isDryRunReceipt(value: unknown): value is DryRunReceipt {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const receipt = value as Partial<DryRunReceipt>;
  return (receipt.version === undefined || receipt.version === 1)
    && typeof receipt.hash === "string"
    && typeof receipt.source === "string"
    && typeof receipt.dryRunAt === "string";
}

export async function recordConfigDryRun(path: string): Promise<string> {
  return writeReceipt(await hashFile(path), resolve(path));
}

export async function assertConfigDryRun(path: string): Promise<void> {
  const hash = await hashFile(path);
  try {
    const receipt = await readJsonStrict(join(receiptDirectory, `${hash}.json`), isDryRunReceipt);
    if (!receipt || receipt.hash !== hash) throw new Error("Dry-run receipt hash mismatch.");
  } catch {
    throw new Error(`Execution refused: this exact config has not completed a dry-run: ${resolve(path)}`);
  }
}

export async function recordValueDryRun(value: string): Promise<string> {
  return writeReceipt(hashValue(value), "<command-value>");
}

export async function assertValueDryRun(value: string): Promise<void> {
  const hash = hashValue(value);
  try {
    const receipt = await readJsonStrict(join(receiptDirectory, `${hash}.json`), isDryRunReceipt);
    if (!receipt || receipt.hash !== hash) throw new Error("Dry-run receipt hash mismatch.");
  } catch {
    throw new Error("Execution refused: run the same command once without --execute first.");
  }
}

export function isCsv(path: string): boolean {
  return extname(path).toLowerCase() === ".csv";
}
