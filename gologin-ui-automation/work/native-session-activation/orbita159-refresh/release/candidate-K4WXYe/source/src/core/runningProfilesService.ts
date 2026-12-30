import { getCachedProfileProxies } from "./profileProxyCacheService.js";
import { parseCountryFromProfileName } from "./countries.js";
import { sessionManager } from "./session.js";
import type { RunningProfile, RuntimeSettings } from "./types.js";
import { scanProfileRuntime } from "../gologin/profileRuntime.js";

function maskedFromRowProxy(text: string | null): string | null {
  if (!text) return null;
  return text.includes("***") ? text : `${text}:***`;
}

export async function scanRunningProfiles(settings: RuntimeSettings): Promise<RunningProfile[]> {
  const { page } = await sessionManager.get(settings);
  const [runtimeRows, cache] = await Promise.all([
    scanProfileRuntime(page),
    getCachedProfileProxies()
  ]);

  return runtimeRows
    .filter((row) => row.status === "running" || row.status === "unknown")
    .map((row) => {
      const cached = cache[row.profile];
      return {
        profile: row.profile,
        country: parseCountryFromProfileName(row.profile),
        status: row.status,
        currentProxy: cached?.maskedProxy ?? maskedFromRowProxy(row.rowProxyText),
        lastRotated: cached?.lastRotated ?? null,
        source: cached ? "cache" : row.rowProxyText ? "row" : "unknown",
        proxyProvider: cached?.provider ?? null
      };
    });
}
