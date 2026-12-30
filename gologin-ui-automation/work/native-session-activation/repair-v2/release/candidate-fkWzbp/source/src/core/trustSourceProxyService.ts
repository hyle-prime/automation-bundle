import type { AutoCreateProxyCandidate } from "./autoCreateProxyPool.js";

interface TrustSourceResponse {
  code?: unknown;
  success?: unknown;
  data?: unknown;
}

const TRUSTSOURCE_HOST = "as.rotgbapi.trustsource.live";
const TRUSTSOURCE_PORT = "8089";

export function trustSourceRequestUrl(
  rawUrl: string,
  quantity: number,
  protocol: "socks5" | "http"
): URL {
  let url: URL;
  try { url = new URL(rawUrl); }
  catch { throw new Error("TrustSource API URL is invalid."); }
  if (url.protocol !== "http:" || url.hostname.toLocaleLowerCase() !== TRUSTSOURCE_HOST
    || url.port !== TRUSTSOURCE_PORT || url.pathname !== "/gen" || url.username || url.password) {
    throw new Error("TrustSource API endpoint is not approved.");
  }
  if (url.searchParams.get("zone") !== "custom" || url.searchParams.get("ptype") !== "1") {
    throw new Error("TrustSource API plan parameters are invalid.");
  }
  url.searchParams.set("region", "TH");
  url.searchParams.set("count", String(Math.max(1, Math.min(60, Math.floor(quantity)))));
  url.searchParams.set("proto", protocol);
  url.searchParams.set("stype", "json");
  url.searchParams.set("sessType", "sticky");
  url.searchParams.set("sessTime", "20");
  url.searchParams.set("sessAuto", "1");
  url.searchParams.delete("split");
  return url;
}

export async function fetchTrustSourceCandidates(input: {
  apiUrl: string;
  quantity: number;
  protocol: "socks5" | "http";
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<AutoCreateProxyCandidate[]> {
  input.signal?.throwIfAborted();
  const url = trustSourceRequestUrl(input.apiUrl, input.quantity, input.protocol);
  const timeout = AbortSignal.timeout(15_000);
  const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
  const response = await (input.fetchImpl ?? fetch)(url, {
    method: "GET",
    headers: { accept: "application/json" },
    cache: "no-store",
    signal
  });
  if (!response.ok) throw new Error("TrustSource API request failed.");
  const body = await response.json() as TrustSourceResponse;
  if (body.code !== 200 || body.success !== "success" || !Array.isArray(body.data)) {
    throw new Error("TrustSource API response is invalid.");
  }
  const unique = new Set<string>();
  for (const entry of body.data) {
    if (!entry || typeof entry !== "object") continue;
    const ip = String((entry as Record<string, unknown>).ip ?? "").trim();
    const port = Number((entry as Record<string, unknown>).port);
    if (!/^(?:\d{1,3}\.){3}\d{1,3}$/.test(ip) || !Number.isInteger(port) || port < 1 || port > 65535) continue;
    if (ip.split(".").some((part) => Number(part) > 255)) continue;
    unique.add(`${ip}:${port}`);
  }
  if (!unique.size) throw new Error("TrustSource returned no usable proxy endpoint.");
  return [...unique].map((endpoint) => ({ endpoint, provider: "trustsource" as const }));
}
