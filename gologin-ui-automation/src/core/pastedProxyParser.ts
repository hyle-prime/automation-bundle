import type { ProfileConfig } from "../config/schema.js";
import type { ProxyCredential } from "./novProxyService.js";

type ProxyConfig = NonNullable<ProfileConfig["proxy"]>;
export type PastedProxyProtocol = ProxyConfig["type"];

export interface PastedProxyCredential extends ProxyCredential {
  type: PastedProxyProtocol;
  label?: string;
  lineNumber: number;
}

const SUPPORTED_PROTOCOLS = new Set(["http", "https", "socks4", "socks5"]);

function parseProtocol(raw: string | undefined): PastedProxyProtocol {
  if (!raw) return "socks5";
  const protocol = raw.toLowerCase();
  if (!SUPPORTED_PROTOCOLS.has(protocol)) {
    throw new Error(`Unsupported proxy protocol: ${raw}`);
  }
  return protocol as PastedProxyProtocol;
}

function parsePort(value: string, lineNumber: number): number {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Proxy line ${lineNumber} has an invalid port.`);
  }
  return port;
}

function parsePastedProxyLine(rawLine: string, lineNumber: number): PastedProxyCredential {
  const line = rawLine.trim();
  const schemeMatch = line.match(/^([a-z0-9]+):\/\/(.+)$/i);
  const type = parseProtocol(schemeMatch?.[1]);
  const body = schemeMatch?.[2] ?? line;

  const authFirst = body.match(/^([^:\s@]+):([^@\s]+)@([^:\s@]+):(\d{1,5})(?::(.+))?$/);
  if (authFirst) {
    return {
      type,
      host: authFirst[3]!,
      port: parsePort(authFirst[4]!, lineNumber),
      username: authFirst[1]!,
      password: authFirst[2]!,
      label: authFirst[5]?.trim() || undefined,
      lineNumber
    };
  }

  const parts = body.split(":");
  if (parts.length < 4) {
    throw new Error(`Proxy line ${lineNumber} must use host:port:username:password or protocol://host:port:username:password.`);
  }
  const [host, portText, username, password, ...labelParts] = parts;
  if (!host?.trim() || !username?.trim() || !password?.trim()) {
    throw new Error(`Proxy line ${lineNumber} has empty host, username, or password.`);
  }

  return {
    type,
    host: host.trim(),
    port: parsePort(portText ?? "", lineNumber),
    username: username.trim(),
    password: password.trim(),
    label: labelParts.join(":").trim() || undefined,
    lineNumber
  };
}

export function parsePastedProxyLines(text: string): PastedProxyCredential[] {
  return text
    .split(/\r?\n/)
    .map((line, index) => ({ line, lineNumber: index + 1 }))
    .filter(({ line }) => line.trim() && !line.trim().startsWith("#"))
    .map(({ line, lineNumber }) => parsePastedProxyLine(line, lineNumber));
}

export function toProxyConfig(proxy: PastedProxyCredential): ProxyConfig {
  return {
    type: proxy.type,
    host: proxy.host,
    port: proxy.port,
    username: proxy.username,
    password: proxy.password
  };
}

export function maskPastedProxy(proxy: PastedProxyCredential | null | undefined): string | null {
  if (!proxy) return null;
  const label = proxy.label ? `:${proxy.label}` : "";
  return `${proxy.type}://${proxy.host}:${proxy.port}:***:***${label}`;
}
