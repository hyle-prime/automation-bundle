import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Logger } from "../utils/logger.js";
import type { NovProxyProtocol, NovProxySettings } from "./types.js";
import { isKnownCountry, normalizeCountryCode } from "./countries.js";
import type { ProxyCredential } from "./proxyTypes.js";

export type { ProxyCredential } from "./proxyTypes.js";

const UNSAFE_PROXY_PORTS = new Set([445]);

export function resolveSafeNovProxyStartingPort(startingPort: number, quantity: number): number {
  if (!Number.isInteger(startingPort) || startingPort < 1 || startingPort > 65535) {
    throw new Error("NovProxy starting port must be an integer from 1 to 65535.");
  }
  if (!Number.isInteger(quantity) || quantity < 1) {
    throw new Error("NovProxy quantity must be a positive integer.");
  }

  let effectivePort = startingPort;
  for (const unsafePort of UNSAFE_PROXY_PORTS) {
    if (effectivePort <= unsafePort && unsafePort < effectivePort + quantity) {
      effectivePort = unsafePort + 1;
    }
  }
  if (effectivePort + quantity - 1 > 65535) {
    throw new Error("NovProxy port range exceeds 65535 after excluding unsafe ports.");
  }
  return effectivePort;
}

export function assertSafeNovProxyCredentials(proxies: ProxyCredential[]): void {
  const unsafe = proxies.find((proxy) => UNSAFE_PROXY_PORTS.has(proxy.port));
  if (unsafe) {
    throw new Error(`NovProxy returned blocked proxy port ${unsafe.port}; allocation was rejected before profile creation.`);
  }
}

export interface NovProxyFetchOptions {
  key: string;
  country: string;
  state: string;
  city: string;
  port: number;
  protocol: NovProxyProtocol;
  num: number;
}

export interface NovProxyKeyStatus {
  key?: string;
  source: "env" | "settings" | "none";
}

const NOVPROXY_ENDPOINT = "https://s5api.novproxy.com/api/getIpInfo";

function looksMasked(value: string): boolean {
  return /^\*+$/.test(value.trim()) || value.trim() === "";
}

function shouldSendLocationParam(value: string): boolean {
  const normalized = value.trim();
  return Boolean(normalized) && !/^random$/i.test(normalized);
}

async function readEnvLocal(projectRoot = process.cwd()): Promise<string | undefined> {
  try {
    const content = await readFile(resolve(projectRoot, ".env.local"), "utf8");
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const match = line.match(/^NOVPROXY_KEY\s*=\s*(.*)$/);
      if (!match) {
        if (!line.includes("=")) return line;
        continue;
      }
      const value = match[1]!.trim().replace(/^['"]|['"]$/g, "");
      return value || undefined;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export async function resolveNovProxyKey(settings?: Partial<NovProxySettings>): Promise<NovProxyKeyStatus> {
  const envKey = process.env.NOVPROXY_KEY?.trim() || await readEnvLocal();
  if (envKey) return { key: envKey, source: "env" };
  const settingsKey = settings?.apiKey?.trim();
  if (settingsKey && !looksMasked(settingsKey)) return { key: settingsKey, source: "settings" };
  return { source: "none" };
}

export function maskApiKey(value: string | undefined): string {
  if (!value) return "";
  return "********";
}

export function maskProxy(proxy: ProxyCredential | null | undefined): string | null {
  if (!proxy) return null;
  const user = proxy.username || "user";
  return `${proxy.host}:${proxy.port}:${user}:***`;
}

export function redactNovProxyUrl(value: string): string {
  return value.replace(/([?&]key=)[^&\s]+/i, "$1***");
}

export function buildNovProxyUrl(options: NovProxyFetchOptions): URL {
  const country = normalizeCountryCode(options.country);
  if (!isKnownCountry(country)) throw new Error(`Unsupported NovProxy country: ${country}`);
  if (!Number.isInteger(options.num) || options.num < 1) {
    throw new Error("NovProxy quantity must be a positive integer.");
  }
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
    throw new Error("NovProxy starting port must be an integer from 1 to 65535.");
  }
  const url = new URL(NOVPROXY_ENDPOINT);
  url.searchParams.set("key", options.key);
  url.searchParams.set("country", country);
  if (shouldSendLocationParam(options.state)) url.searchParams.set("state", options.state.trim());
  if (shouldSendLocationParam(options.city)) url.searchParams.set("city", options.city.trim());
  url.searchParams.set("port", String(options.port));
  url.searchParams.set("type", "2");
  url.searchParams.set("num", String(options.num));
  url.searchParams.set("format", "n");
  return url;
}

function parseProxyLine(line: string, index: number): ProxyCredential {
  const hostFirst = line.match(/^([^:\s@]+):(\d{1,5}):([^:\s@]+):(.+)$/);
  if (hostFirst) {
    const port = Number(hostFirst[2]);
    if (hostFirst[1] && hostFirst[3] && hostFirst[4] && Number.isInteger(port) && port >= 1 && port <= 65535) {
      return { host: hostFirst[1], port, username: hostFirst[3], password: hostFirst[4] };
    }
    throw new Error(`NovProxy response line ${index + 1} has invalid proxy fields.`);
  }

  const authFirst = line.match(/^([^:\s@]+):([^@\s]+)@([^:\s@]+):(\d{1,5})$/);
  if (authFirst) {
    const port = Number(authFirst[4]);
    if (authFirst[1] && authFirst[2] && authFirst[3] && Number.isInteger(port) && port >= 1 && port <= 65535) {
      return { host: authFirst[3], port, username: authFirst[1], password: authFirst[2] };
    }
    throw new Error(`NovProxy response line ${index + 1} has invalid proxy fields.`);
  }

  if (!line.includes("@") && line.split(":").length === 4) {
    throw new Error(`NovProxy response line ${index + 1} has invalid proxy fields.`);
  }

  throw new Error(`NovProxy response line ${index + 1} is malformed.`);
}

export function parseNovProxyResponse(body: string, expectedCount: number): ProxyCredential[] {
  const lines = body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const proxies = lines.map(parseProxyLine);

  if (proxies.length < expectedCount) {
    throw new Error(`NovProxy returned ${proxies.length} proxies, but ${expectedCount} were requested.`);
  }
  return proxies.slice(0, expectedCount);
}

export async function fetchNovProxyCredentials(
  options: NovProxyFetchOptions,
  logger?: Logger
): Promise<ProxyCredential[]> {
  const effectiveStartingPort = resolveSafeNovProxyStartingPort(options.port, options.num);
  const effectiveOptions = { ...options, port: effectiveStartingPort };
  const url = buildNovProxyUrl(effectiveOptions);
  await logger?.write({
    action: "proxy:fetch:start",
    status: "started",
    message: `Fetching ${options.num} ${normalizeCountryCode(options.country)} proxies from NovProxy`,
    details: {
      url: redactNovProxyUrl(url.toString()),
      country: normalizeCountryCode(options.country),
      num: options.num,
      protocol: options.protocol,
      configuredStartingPort: options.port,
      effectiveStartingPort,
      skippedUnsafePort: effectiveStartingPort === options.port ? undefined : 445
    }
  });

  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(30000) });
    const body = await response.text();
    if (!response.ok) {
      throw new Error(`NovProxy API failed with HTTP ${response.status}: ${body.slice(0, 300)}`);
    }
    const proxies = parseNovProxyResponse(body, options.num);
    assertSafeNovProxyCredentials(proxies);
    await logger?.write({
      action: "proxy:fetch:complete",
      status: "success",
      message: `Fetched ${proxies.length} NovProxy proxies`,
      details: {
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
      details: { url: redactNovProxyUrl(url.toString()) }
    });
    throw error;
  }
}
