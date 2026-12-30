import { resolve } from "node:path";
import { maskProxy } from "./novProxyService.js";
import type { ProfileProxyProvider, ProxyCredential } from "./proxyTypes.js";
import type { NovProxyProtocol } from "./types.js";
import { atomicUpdateJson, readJsonStrict } from "../utils/atomicFile.js";

export interface CachedProfileProxy {
  profile: string;
  country: string;
  provider: ProfileProxyProvider;
  protocol: NovProxyProtocol;
  host: string;
  port: number;
  maskedProxy: string;
  updatedAt: string;
  lastRotated: string | null;
}

const CACHE_PATH = resolve("artifacts", "novproxy-profile-cache.local.json");

interface VersionedProxyCache {
  version: 2;
  entries: Record<string, CachedProfileProxy>;
}

type LegacyCachedProfileProxy = Omit<CachedProfileProxy, "provider">;

interface VersionedProxyCacheV1 {
  version: 1;
  entries: Record<string, LegacyCachedProfileProxy>;
}

type PersistedProxyCache = VersionedProxyCache
  | VersionedProxyCacheV1
  | Record<string, CachedProfileProxy | LegacyCachedProfileProxy>;

function isLegacyCachedProfileProxy(value: unknown): value is LegacyCachedProfileProxy {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Partial<LegacyCachedProfileProxy>;
  return typeof item.profile === "string"
    && typeof item.country === "string"
    && (item.protocol === "socks5" || item.protocol === "http")
    && typeof item.host === "string"
    && typeof item.port === "number"
    && typeof item.maskedProxy === "string"
    && typeof item.updatedAt === "string"
    && (item.lastRotated === null || typeof item.lastRotated === "string");
}

function isCachedProfileProxy(value: unknown): value is CachedProfileProxy {
  if (!isLegacyCachedProfileProxy(value)) return false;
  const provider = (value as Partial<CachedProfileProxy>).provider;
  return provider === "novproxy" || provider === "cliproxy" || provider === "pasted";
}

function isPersistedProxyCache(value: unknown): value is PersistedProxyCache {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const entries = record.version === 1 || record.version === 2 ? record.entries : record;
  const validator = record.version === 2 ? isCachedProfileProxy : isLegacyCachedProfileProxy;
  return Boolean(entries)
    && typeof entries === "object"
    && !Array.isArray(entries)
    && Object.values(entries as Record<string, unknown>).every(validator);
}

export function normalizeCachedProfileProxy(
  item: CachedProfileProxy | LegacyCachedProfileProxy
): CachedProfileProxy {
  const candidate = "provider" in item ? item.provider : undefined;
  const provider: ProfileProxyProvider = candidate === "cliproxy" || candidate === "pasted"
    ? candidate
    : "novproxy";
  return {
    profile: item.profile,
    country: item.country,
    provider,
    protocol: item.protocol,
    host: item.host,
    port: item.port,
    maskedProxy: item.maskedProxy,
    updatedAt: item.updatedAt,
    lastRotated: item.lastRotated
  };
}

function cacheEntries(state: PersistedProxyCache): Record<string, CachedProfileProxy> {
  const entries = "version" in state && (state.version === 1 || state.version === 2) ? state.entries : state;
  return Object.fromEntries(Object.entries(entries).map(([key, item]) => [key, normalizeCachedProfileProxy(item)]));
}

async function readCache(): Promise<Record<string, CachedProfileProxy>> {
  const state = await readJsonStrict(CACHE_PATH, isPersistedProxyCache);
  return state ? cacheEntries(state) : {};
}

export async function getCachedProfileProxy(profile: string): Promise<CachedProfileProxy | null> {
  const cache = await readCache();
  return cache[profile] ?? null;
}

export async function getCachedProfileProxies(): Promise<Record<string, CachedProfileProxy>> {
  return readCache();
}

export async function recordProfileProxy(
  profile: string,
  country: string,
  protocol: NovProxyProtocol,
  proxy: ProxyCredential,
  rotated: boolean,
  provider: ProfileProxyProvider = "novproxy"
): Promise<CachedProfileProxy> {
  const now = new Date().toISOString();
  let item!: CachedProfileProxy;
  await atomicUpdateJson<PersistedProxyCache>(
    CACHE_PATH,
    `proxy-cache:${profile}`,
    isPersistedProxyCache,
    () => ({ version: 2, entries: {} }),
    (state) => {
      const cache = cacheEntries(state);
      const existing = cache[profile];
      item = {
        profile,
        country,
        provider,
    protocol,
    host: proxy.host,
    port: proxy.port,
    maskedProxy: maskProxy(proxy) ?? "unknown",
    updatedAt: now,
    lastRotated: rotated ? now : existing?.lastRotated ?? null
      };
      cache[profile] = item;
      return { version: 2, entries: cache };
    }
  );
  return item;
}
