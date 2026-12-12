import { parsePastedProxyLines, type PastedProxyCredential } from "./pastedProxyParser.js";

type Protocol = "http" | "socks5";
type Failure = "missing" | "invalid" | "ambiguous" | "unmatched";
type ExportResult = { ok: true; text: string } | { ok: false; reason: Failure };

/** Top N probes IP-whitelisted endpoints, not credentials. Bind only supplied credentials
 * for the exact winners and selected protocol. Never return a partial authenticated list. */
export function formatCliproxyTopNExport(
  endpoints: readonly string[], protocol: Protocol, credentialsText: string
): ExportResult {
  if (!credentialsText.trim()) return { ok: false, reason: "missing" };
  if (!endpoints.length) return { ok: false, reason: "unmatched" };
  if (credentialsText.length > 500_000) return { ok: false, reason: "invalid" };
  const wanted = new Set(endpoints);
  const byEndpoint = new Map<string, string>();
  try {
    // Here a bare credential line describes the protocol selected in this tab.
    // The exported lines always have a scheme, including HTTP, to avoid the importer's SOCKS5 default.
    const lines = credentialsText.split(/\r\n?|\n/).map(line => line.trim())
      .filter(line => line && !line.startsWith("#"));
    if (!lines.length) return { ok: false, reason: "missing" };
    for (const raw of lines) {
      // The main importer also accepts optional labels and auth-first forms. Here those
      // are intentionally not accepted: a colon in a secret must not become a lost label.
      const fields = /^(?:([a-z0-9]+):\/\/)?([^:\s]+):(\d{1,5}):([^:\r\n]+):([^:\r\n]+)$/i.exec(raw);
      if (!fields) return { ok: false, reason: "invalid" };
      const type = (fields[1] ?? protocol).toLowerCase();
      const [, , host, port, username, password] = fields;
      const endpoint = host + ":" + Number(port);
      const line = type + "://" + endpoint + ":" + username + ":" + password;
      const check: PastedProxyCredential | undefined = parsePastedProxyLines(line)[0];
      if (!check || check.host !== host || check.port !== Number(port) || check.type !== type
          || check.username !== username || check.password !== password || check.label !== undefined) {
        return { ok: false, reason: "invalid" };
      }
      if (type !== protocol || !wanted.has(endpoint)) continue;
      const previous = byEndpoint.get(endpoint);
      if (previous !== undefined && previous !== line) return { ok: false, reason: "ambiguous" };
      byEndpoint.set(endpoint, line);
    }
  } catch {
    return { ok: false, reason: "invalid" };
  }
  if (endpoints.some(endpoint => !byEndpoint.has(endpoint))) return { ok: false, reason: "unmatched" };
  return { ok: true, text: endpoints.map(endpoint => byEndpoint.get(endpoint)!).join("\r\n") };
}
