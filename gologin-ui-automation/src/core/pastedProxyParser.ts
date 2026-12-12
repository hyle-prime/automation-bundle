import type { ProfileConfig } from "../config/schema.js";
import type { ProxyCredential } from "./novProxyService.js";

type ProxyConfig = NonNullable<ProfileConfig["proxy"]>;
export type PastedProxyProtocol = ProxyConfig["type"];

export interface PastedProxyCredential extends ProxyCredential {
  type: PastedProxyProtocol;
  label?: string;
  lineNumber: number;
}

type PastedProxyEndpoint = Pick<ProxyCredential, "host" | "port"> & {
  type: PastedProxyProtocol;
  username?: never;
  password?: never;
  label?: never;
  lineNumber: number;
};
type CreatePastedProxy = PastedProxyCredential | PastedProxyEndpoint;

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

function isValidEndpointHost(host: string): boolean {
  const name = host.endsWith(".") ? host.slice(0, -1) : host;
  const labels = name.split(".");
  if (/^[\d.]+$/.test(name)) {
    return name === host && labels.length === 4 && labels.every(label =>
      /^(?:0|[1-9]\d{0,2})$/.test(label) && Number(label) <= 255);
  }
  return name.length <= 253 && labels.every(label =>
    /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(label));
}

function parsePastedProxyLine(rawLine: string, lineNumber: number, allowEndpoint: false): PastedProxyCredential;
function parsePastedProxyLine(rawLine: string, lineNumber: number, allowEndpoint: true): CreatePastedProxy;
function parsePastedProxyLine(rawLine: string, lineNumber: number, allowEndpoint: boolean): CreatePastedProxy {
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
  if (allowEndpoint && parts.length === 2) {
    const [host, portText] = parts;
    if (!host || !isValidEndpointHost(host)) {
      throw new Error(`Proxy line ${lineNumber} has an invalid host.`);
    }
    if (!portText || !/^\d{1,5}$/.test(portText)) {
      throw new Error(`Proxy line ${lineNumber} has an invalid port.`);
    }
    return { type, host, port: parsePort(portText, lineNumber), lineNumber };
  }
  if (parts.length < 4) {
    const formats = allowEndpoint
      ? "host:port or host:port:username:password, optionally prefixed with protocol://"
      : "host:port:username:password or protocol://host:port:username:password";
    throw new Error(`Proxy line ${lineNumber} must use ${formats}.`);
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

function pastedProxyRows(text: string) {
  return text
    .split(/\r?\n/)
    .map((line, index) => ({ line, lineNumber: index + 1 }))
    .filter(({ line }) => line.trim() && !line.trim().startsWith("#"));
}

// Credential-only consumers, including the authenticated Top N export, retain strict validation.
export function parsePastedProxyLines(text: string): PastedProxyCredential[] {
  return pastedProxyRows(text).map(({ line, lineNumber }) => parsePastedProxyLine(line, lineNumber, false));
}

export function parseCreatePastedProxyLines(text: string): CreatePastedProxy[] {
  return pastedProxyRows(text).map(({ line, lineNumber }) => parsePastedProxyLine(line, lineNumber, true));
}

export function toProxyConfig(proxy: CreatePastedProxy): ProxyConfig {
  const { type, host, port, username, password } = proxy;
  return username === undefined ? { type, host, port } : { type, host, port, username, password };
}

export function maskPastedProxy(proxy: CreatePastedProxy | null | undefined): string | null {
  if (!proxy) return null;
  const address = `${proxy.type}://${proxy.host}:${proxy.port}`;
  if (proxy.username === undefined) return address;
  const label = proxy.label ? `:${proxy.label}` : "";
  return `${address}:***:***${label}`;
}
