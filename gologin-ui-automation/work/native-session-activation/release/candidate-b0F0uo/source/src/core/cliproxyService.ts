import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Logger } from "../utils/logger.js";
import { isKnownCountry, normalizeCountryCode } from "./countries.js";
import { maskProxy } from "./novProxyService.js";
import type { ProxyCredential } from "./proxyTypes.js";
import type { CliproxySettings } from "./types.js";

const CLIPROXY_ENDPOINT = "https://webipapi.cliproxy.com/api/getIpInfo";
export const CLIPROXY_MIN_PORT = 443;
export const CLIPROXY_MAX_PORT = 3000;
const CLIPROXY_MAX_QUANTITY = 200;
const UNSAFE_PROXY_PORTS = new Set([445]);

export interface CliproxyFetchOptions {
  key: string;
  country: string;
  port: number;
  num: number;
}

export interface CliproxyKeyStatus {
  key?: string;
  source: "env" | "settings" | "none";
}

function looksMasked(value: string): boolean {
  return /^\*+$/.test(value.trim()) || value.trim() === "";
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && ((trimmed.startsWith('"') && trimmed.endsWith('"'))
    || (trimmed.startsWith("'") && trimmed.endsWith("'")))) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

async function readNamedEnvLocal(projectRoot: string): Promise<string | undefined> {
  try {
    const content = await readFile(resolve(projectRoot, ".env.local"), "utf8");
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const match = line.match(/^CLIPROXY_KEY\s*=\s*(.*)$/);
      if (!match) continue;
      return unquote(match[1] ?? "") || undefined;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export async function resolveCliproxyKey(
  settings?: Partial<CliproxySettings>,
  projectRoot = process.cwd()
): Promise<CliproxyKeyStatus> {
  const envKey = process.env.CLIPROXY_KEY?.trim() || await readNamedEnvLocal(projectRoot);
  if (envKey) return { key: envKey, source: "env" };
  const settingsKey = settings?.apiKey?.trim();
  if (settingsKey && !looksMasked(settingsKey)) return { key: settingsKey, source: "settings" };
  return { source: "none" };
}

export function resolveSafeCliproxyStartingPort(startingPort: number, quantity: number): number {
  if (!Number.isInteger(startingPort) || startingPort < CLIPROXY_MIN_PORT || startingPort > CLIPROXY_MAX_PORT) {
    throw new Error(`Cliproxy starting port must be an integer from ${CLIPROXY_MIN_PORT} to ${CLIPROXY_MAX_PORT}.`);
  }
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > CLIPROXY_MAX_QUANTITY) {
    throw new Error(`Cliproxy quantity must be an integer from 1 to ${CLIPROXY_MAX_QUANTITY}.`);
  }

  let effectivePort = startingPort;
  for (const unsafePort of UNSAFE_PROXY_PORTS) {
    if (effectivePort <= unsafePort && unsafePort < effectivePort + quantity) {
      effectivePort = unsafePort + 1;
    }
  }
  if (effectivePort + quantity - 1 > CLIPROXY_MAX_PORT) {
    throw new Error(`Cliproxy port range exceeds ${CLIPROXY_MAX_PORT} after excluding unsafe ports.`);
  }
  return effectivePort;
}

export function assertSafeCliproxyCredentials(proxies: ProxyCredential[]): void {
  const unsafe = proxies.find((proxy) => UNSAFE_PROXY_PORTS.has(proxy.port));
  if (unsafe) {
    throw new Error(`Cliproxy returned blocked proxy port ${unsafe.port}; allocation was rejected before profile creation.`);
  }
}

export function redactCliproxyUrl(value: string): string {
  return value.replace(/([?&]key=)[^&\s]+/i, "$1***");
}

export function buildCliproxyUrl(options: CliproxyFetchOptions): URL {
  const country = normalizeCountryCode(options.country);
  if (!isKnownCountry(country)) throw new Error(`Unsupported Cliproxy country: ${country}`);
  if (!Number.isInteger(options.num) || options.num < 1 || options.num > CLIPROXY_MAX_QUANTITY) {
    throw new Error(`Cliproxy quantity must be an integer from 1 to ${CLIPROXY_MAX_QUANTITY}.`);
  }
  if (!Number.isInteger(options.port) || options.port < CLIPROXY_MIN_PORT || options.port > CLIPROXY_MAX_PORT) {
    throw new Error(`Cliproxy starting port must be an integer from ${CLIPROXY_MIN_PORT} to ${CLIPROXY_MAX_PORT}.`);
  }

  const url = new URL(CLIPROXY_ENDPOINT);
  url.searchParams.set("key", options.key);
  url.searchParams.set("country", country);
  url.searchParams.set("port", String(options.port));
  url.searchParams.set("type", "2");
  url.searchParams.set("num", String(options.num));
  return url;
}

function parseProxyLine(line: string, index: number): ProxyCredential {
  const match = line.match(/^([^:\s@]+):(\d{1,5}):([^:\s@]+):(.+)$/);
  if (!match) throw new Error(`Cliproxy response line ${index + 1} is malformed.`);
  const port = Number(match[2]);
  if (!match[1] || !match[3] || !match[4] || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Cliproxy response line ${index + 1} has invalid proxy fields.`);
  }
  return { host: match[1], port, username: match[3], password: match[4] };
}

function stringsFromPayload(value: unknown): string[] {
  if (typeof value === "string") return value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (Array.isArray(value)) return value.flatMap(stringsFromPayload);
  if (!value || typeof value !== "object") return [];

  const record = value as Record<string, unknown>;
  const host = typeof record.host === "string" ? record.host : typeof record.ip === "string" ? record.ip : undefined;
  const port = typeof record.port === "number" || typeof record.port === "string" ? Number(record.port) : undefined;
  const username = typeof record.username === "string" ? record.username : typeof record.user === "string" ? record.user : undefined;
  const password = typeof record.password === "string" ? record.password : typeof record.pass === "string" ? record.pass : undefined;
  if (host && Number.isInteger(port) && username && password) {
    return [`${host}:${port}:${username}:${password}`];
  }

  return ["data", "list", "proxies", "proxy", "result", "rows", "ipInfo"]
    .flatMap((key) => stringsFromPayload(record[key]));
}

function providerMessage(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const candidate = record.msg ?? record.message ?? record.error;
  return typeof candidate === "string" && candidate.trim() ? candidate.trim().slice(0, 240) : null;
}

export function parseCliproxyResponse(body: string, expectedCount: number): ProxyCredential[] {
  if (!Number.isInteger(expectedCount) || expectedCount < 1 || expectedCount > CLIPROXY_MAX_QUANTITY) {
    throw new Error(`Cliproxy quantity must be an integer from 1 to ${CLIPROXY_MAX_QUANTITY}.`);
  }
  const trimmed = body.trim();
  if (!trimmed) throw new Error("Cliproxy returned an empty response.");

  let lines: string[];
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    let payload: unknown;
    try {
      payload = JSON.parse(trimmed);
    } catch {
      throw new Error("Cliproxy returned invalid JSON.");
    }
    lines = stringsFromPayload(payload);
    if (!lines.length) {
      const message = providerMessage(payload);
      throw new Error(message ? `Cliproxy API rejected the request: ${message}` : "Cliproxy returned no proxy credentials.");
    }
  } else {
    lines = trimmed.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  }

  let proxies: ProxyCredential[];
  try {
    proxies = lines.map(parseProxyLine);
  } catch (error) {
    if (lines.length === 1 && !lines[0]!.includes(":")) {
      throw new Error(`Cliproxy API rejected the request: ${lines[0]!.slice(0, 240)}`);
    }
    throw error;
  }
  if (proxies.length < expectedCount) {
    throw new Error(`Cliproxy returned ${proxies.length} proxies, but ${expectedCount} were requested.`);
  }
  const selected = proxies.slice(0, expectedCount);
  assertSafeCliproxyCredentials(selected);
  return selected;
}

export async function fetchCliproxyCredentials(
  options: CliproxyFetchOptions,
  logger?: Logger
): Promise<ProxyCredential[]> {
  const effectiveStartingPort = resolveSafeCliproxyStartingPort(options.port, options.num);
  const effectiveOptions = { ...options, port: effectiveStartingPort };
  const url = buildCliproxyUrl(effectiveOptions);
  await logger?.write({
    action: "proxy:fetch:start",
    status: "started",
    message: `Fetching ${options.num} ${normalizeCountryCode(options.country)} proxies from Cliproxy`,
    details: {
      provider: "cliproxy",
      url: redactCliproxyUrl(url.toString()),
      country: normalizeCountryCode(options.country),
      num: options.num,
      protocol: "socks5",
      configuredStartingPort: options.port,
      effectiveStartingPort,
      skippedUnsafePort: effectiveStartingPort === options.port ? undefined : 445
    }
  });

  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(30000) });
    const body = await response.text();
    if (!response.ok) throw new Error(`Cliproxy API failed with HTTP ${response.status}.`);
    const proxies = parseCliproxyResponse(body, options.num);
    await logger?.write({
      action: "proxy:fetch:complete",
      status: "success",
      message: `Fetched ${proxies.length} Cliproxy proxies`,
      details: {
        provider: "cliproxy",
        country: normalizeCountryCode(options.country),
        num: proxies.length,
        proxies: proxies.map(maskProxy)
      }
    });
    return proxies;
  } catch (error) {
    await logger?.write({
      action: "proxy:fetch:failed",
      status: "failed",
      message: error instanceof Error ? error.message : String(error),
      details: { provider: "cliproxy", url: redactCliproxyUrl(url.toString()) }
    });
    throw error;
  }
}
