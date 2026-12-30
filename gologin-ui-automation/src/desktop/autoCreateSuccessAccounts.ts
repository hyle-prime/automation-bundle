import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { AUTO_CREATE_SUCCESS_ACCOUNTS_PATH } from "../core/autoCreatePaymentSuccess.js";
import { AutomationCoordinator } from "../core/automationCoordinator.js";
import { successLines } from "./autoCreateSuccessCount.js";

export type SuccessList = { rows: string[]; version: string };
export type ClearResult = "cleared" | "changed" | "busy" | "failed";

// Use the native host's named mutex and deny other writers on the same handle
// between the comparison and truncation. No account contents cross stdout.
const clearScript = String.raw`
$ErrorActionPreference = 'Stop'
$file = $env:OPERATOR_SUCCESS_FILE
$mutex = [Threading.Mutex]::new($false, 'Local\StripeAutofillAutoCreateSuccessAccountsLock')
$held = $false
try {
  try { $held = $mutex.WaitOne(2500) }
  catch [Threading.AbandonedMutexException] { $held = $true }
  if (!$held) { return 'busy' }
  $pending = [IO.Path]::Combine([IO.Path]::GetDirectoryName($file), 'auto_create_success_pending.jsonl')
  try {
    if (![string]::IsNullOrWhiteSpace([IO.File]::ReadAllText($pending))) { return 'busy' }
  } catch [IO.FileNotFoundException] {}
  if (![IO.File]::Exists($file)) { return 'changed' }
  if ([IO.File]::GetAttributes($file) -band [IO.FileAttributes]::ReparsePoint) { return 'failed' }
  $stream = [IO.File]::Open($file, 'Open', 'ReadWrite', 'None')
  try {
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $hash = [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '') }
    finally { $sha.Dispose() }
    if (!$stream.Length -or $hash -ne $env:OPERATOR_SUCCESS_VERSION) { return 'changed' }
    $stream.SetLength(0)
    $stream.Flush($true)
    return 'cleared'
  } finally { $stream.Dispose() }
} finally {
  if ($held) { $mutex.ReleaseMutex() }
  $mutex.Dispose()
}
`;

export function createSuccessAccounts(path = AUTO_CREATE_SUCCESS_ACCOUNTS_PATH) {
  const coordinator = new AutomationCoordinator(path + ".lock");
  async function list(): Promise<SuccessList | null> {
    try {
      const info = await lstat(path);
      if (!info.isFile() || info.nlink !== 1) return null;
      const bytes = await readFile(path);
      const rows = successLines(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      return { rows, version: createHash("sha256").update(bytes).digest("hex") };
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? { rows: [], version: "" } : null;
    }
  }

  async function clear(version: unknown): Promise<ClearResult> {
    if (typeof version !== "string" || !/^[a-f0-9]{64}$/.test(version)) return "changed";
    try {
      return await coordinator.runExclusive("clear-success-accounts", async (): Promise<ClearResult> => {
        const current = await list();
        if (!current) return "failed";
        if (!current.rows.length || current.version !== version) return "changed";
        const shell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
        const { stdout } = await promisify(execFile)(shell,
          ["-NoProfile", "-NonInteractive", "-Command", clearScript], {
            windowsHide: true, timeout: 10_000,
            env: { ...process.env, OPERATOR_SUCCESS_FILE: path, OPERATOR_SUCCESS_VERSION: version }
          });
        const result = stdout.trim();
        return result === "cleared" || result === "changed" || result === "busy" ? result : "failed";
      });
    } catch { return "failed"; }
  }
  return { list, clear };
}
