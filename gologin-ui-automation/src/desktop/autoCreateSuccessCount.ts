import { readFile, lstat } from "node:fs/promises";
import { AUTO_CREATE_SUCCESS_ACCOUNTS_PATH } from "../core/autoCreatePaymentSuccess.js";

export function successLines(text: string) {
  return text.split(/\r\n?|\n/).map(line => line.trim()).filter(Boolean);
}

// Background polling only returns a count. Never accept a path over IPC.
export function createSuccessCountReader(path = AUTO_CREATE_SUCCESS_ACCOUNTS_PATH) {
  let cached: { key: string; count: number } | undefined;
  let pending: Promise<number | null> | undefined;
  async function read() {
    try {
      const info = await lstat(path, { bigint: true });
      if (!info.isFile() || info.nlink !== 1n) return null;
      const key = [info.ino, info.size, info.mtimeNs, info.ctimeNs].join("/");
      if (cached?.key === key) return cached.count;
      const text = new TextDecoder("utf-8", { fatal: true }).decode(await readFile(path));
      const count = successLines(text).length;
      cached = { key, count };
      return count;
    } catch (error) {
      cached = undefined;
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? 0 : null;
    }
  }
  return () => pending ??= read().finally(() => { pending = undefined; });
}
