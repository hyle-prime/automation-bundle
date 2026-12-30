import { readFile, stat } from "node:fs/promises";
import { AUTO_CREATE_SUCCESS_ACCOUNTS_PATH } from "../core/autoCreatePaymentSuccess.js";

// The renderer can request a count only. Never accept a path over IPC.
export function createSuccessCountReader(path = AUTO_CREATE_SUCCESS_ACCOUNTS_PATH) {
  let cached: { key: string; count: number } | undefined;
  let pending: Promise<number | null> | undefined;
  async function read() {
    try {
      const info = await stat(path, { bigint: true });
      if (!info.isFile()) return null;
      const key = [info.ino, info.size, info.mtimeNs, info.ctimeNs].join("/");
      if (cached?.key === key) return cached.count;
      const text = await readFile(path, "utf8");
      const count = text.split(/\r\n?|\n/).filter(line => line.trim()).length;
      cached = { key, count };
      return count;
    } catch (error) {
      cached = undefined;
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? 0 : null;
    }
  }
  return () => pending ??= read().finally(() => { pending = undefined; });
}
