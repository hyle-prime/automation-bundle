import { resolveNovProxyKey, redactNovProxyUrl, type ProxyCredential } from "../src/core/novProxyService.js";

interface Variant {
  name: string;
  path: "/api/getIpInfo" | "/online";
  params: Record<string, string>;
}

interface DiagnosticResult {
  variant: string;
  http: string;
  bodyLength: number;
  proxyLines: number;
  parsed: string;
  notes: string;
}

const BASE_URL = "https://s5api.novproxy.com";

function maskProxy(proxy: ProxyCredential): string {
  return `${proxy.host}:${proxy.port}:${proxy.username}:***`;
}

function parseProxyLine(line: string): ProxyCredential | null {
  const trimmed = line.trim();
  const hostFirst = trimmed.match(/^([^:\s@]+):(\d{1,5}):([^:\s@]+):(.+)$/);
  if (hostFirst) {
    const port = Number(hostFirst[2]);
    if (port >= 1 && port <= 65535) {
      return {
        host: hostFirst[1]!,
        port,
        username: hostFirst[3]!,
        password: hostFirst[4]!
      };
    }
  }

  const authFirst = trimmed.match(/^([^:\s@]+):([^@\s]+)@([^:\s@]+):(\d{1,5})$/);
  if (authFirst) {
    const port = Number(authFirst[4]);
    if (port >= 1 && port <= 65535) {
      return {
        host: authFirst[3]!,
        port,
        username: authFirst[1]!,
        password: authFirst[2]!
      };
    }
  }

  return null;
}

function extractProxyLines(body: string): ProxyCredential[] {
  const lines = body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.flatMap((line) => {
    const parsed = parseProxyLine(line);
    return parsed ? [parsed] : [];
  });
}

function buildUrl(variant: Variant, key: string): URL {
  const url = new URL(variant.path, BASE_URL);
  url.searchParams.set("key", key);
  for (const [name, value] of Object.entries(variant.params)) {
    url.searchParams.set(name, value);
  }
  return url;
}

async function runVariant(variant: Variant, key: string): Promise<DiagnosticResult> {
  const url = buildUrl(variant, key);
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(30000) });
    const body = await response.text();
    const proxies = extractProxyLines(body);
    return {
      variant: variant.name,
      http: String(response.status),
      bodyLength: body.length,
      proxyLines: proxies.length,
      parsed: proxies.length ? proxies.map(maskProxy).join(", ") : "-",
      notes: response.ok
        ? proxies.length ? "supported proxy format found" : "empty or no supported proxy format"
        : `non-2xx from ${redactNovProxyUrl(url.toString())}`
    };
  } catch (error) {
    return {
      variant: variant.name,
      http: "request failed",
      bodyLength: 0,
      proxyLines: 0,
      parsed: "-",
      notes: error instanceof Error ? error.message : String(error)
    };
  }
}

function table(results: DiagnosticResult[]): string {
  const header = "| Variant | HTTP | Body Length | Proxy Lines | Parsed | Notes |\n|---|---|---:|---:|---|---|";
  const rows = results.map((result) => [
    result.variant,
    result.http,
    String(result.bodyLength),
    String(result.proxyLines),
    result.parsed,
    result.notes
  ].map((value) => value.replace(/\|/g, "\\|")).join(" | "));
  return [header, ...rows.map((row) => `| ${row} |`)].join("\n");
}

const keyStatus = await resolveNovProxyKey();
const key = keyStatus.key ?? "";
console.log(`NOVPROXY_KEY loaded: ${key ? "yes" : "no"}`);
console.log(`key length: ${key.length}`);

if (!key) {
  process.exitCode = 1;
} else {
  const variants: Variant[] = [
    {
      name: "A minimal US 443",
      path: "/api/getIpInfo",
      params: { port: "443", country: "US", num: "1" }
    },
    {
      name: "B explicit type=2 US 443",
      path: "/api/getIpInfo",
      params: { port: "443", country: "US", type: "2", num: "1", format: "n" }
    },
    {
      name: "C lowercase country us",
      path: "/api/getIpInfo",
      params: { port: "443", country: "us", type: "2", num: "1", format: "n" }
    },
    {
      name: "D state/city Random US",
      path: "/api/getIpInfo",
      params: { country: "US", state: "Random", city: "Random", port: "443", type: "2", num: "1", format: "n" }
    },
    {
      name: "E type=2 US",
      path: "/api/getIpInfo",
      params: { country: "US", port: "443", type: "2", num: "1", format: "n" }
    },
    {
      name: "E type=3 US",
      path: "/api/getIpInfo",
      params: { country: "US", port: "443", type: "3", num: "1", format: "n" }
    },
    {
      name: "F port=443 US",
      path: "/api/getIpInfo",
      params: { country: "US", port: "443", type: "2", num: "1", format: "n" }
    },
    {
      name: "F port=780 US",
      path: "/api/getIpInfo",
      params: { country: "US", port: "780", type: "2", num: "1", format: "n" }
    },
    ...["US", "GB", "DE", "FR", "TH", "SG"].map((country): Variant => ({
      name: `G country ${country}`,
      path: "/api/getIpInfo",
      params: { country, state: "Random", city: "Random", port: "443", type: "2", num: "1", format: "n" }
    })),
    {
      name: "online",
      path: "/online",
      params: {}
    }
  ];

  const results: DiagnosticResult[] = [];
  for (const variant of variants) {
    results.push(await runVariant(variant, key));
  }

  console.log(table(results));
  const working = results.filter((result) => result.proxyLines > 0);
  console.log(`working variants: ${working.length ? working.map((result) => result.variant).join(", ") : "none"}`);
}
