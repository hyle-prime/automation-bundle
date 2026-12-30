import { execFile } from "node:child_process";
import { isIPv4 } from "node:net";
import { win32 } from "node:path";

export interface RankCliproxyRequest {
  region: string;
  quantity: number;
  duration: number;
  protocol: "http" | "socks5";
  runId: string;
}
export interface CliproxyProgress {
  runId: string;
  phase: "fetching" | "measuring" | "done";
  requested: number;
  total: number;
  completed: number;
  rows: Array<{ proxy: string; status: "queued" | "running" | "ok" | "failed"; ms: number | null }>;
}
export interface RankCliproxyResult {
  requested: number;
  tested: number;
  failed: number;
  ranked: Array<{ proxy: string; ms: number }>;
}
const api = "https://api.cliproxy.io/white/api";
const target = "https://example.com/";
const maxBatch = 60;
const maxBody = 32768;
const apiError = "Không lấy được danh sách từ CliProxy. Kiểm tra gói, hạn mức, vùng và whitelist IP công cộng của máy này.";

function integerIn(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

function validatedRequest(input: unknown): RankCliproxyRequest {
  if (!input || typeof input !== "object") throw new Error("Yêu cầu đo không hợp lệ.");
  const { region, quantity, duration, protocol, runId } = input as Partial<RankCliproxyRequest>;
  if (typeof runId !== "string" || runId.length < 1 || runId.length > 64 || /[^A-Za-z0-9_-]/.test(runId)) {
    throw new Error("Mã lượt đo không hợp lệ.");
  }
  if (typeof region !== "string" || !/^(?:Rand|[A-Z]{2})$/i.test(region)
      || !integerIn(quantity, 1, maxBatch) || !integerIn(duration, 1, 120)
      || (protocol !== "http" && protocol !== "socks5")) {
    throw new Error("Chọn vùng Rand hoặc mã quốc gia hai chữ, số ứng viên 1–60 và thời lượng 1–120.");
  }
  return { region: region.toLowerCase() === "rand" ? "Rand" : region.toUpperCase(), quantity, duration, protocol, runId };
}

function publicIPv4(ip: string): boolean {
  if (!isIPv4(ip)) return false;
  const [a, b, c] = ip.split(".").map(Number);
  return !(a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99)))
    || (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100)))
    || (a === 203 && b === 0 && c === 113));
}

export function parseCliproxyCandidates(text: string, limit: number): string[] {
  const pool = new Set<string>();
  for (const row of text.split(/\r\n|\r|\n/)) {
    const m = /^([0-9.]{7,15}):([0-9]{1,5})$/.exec(row.trim());
    if (!m || !publicIPv4(m[1]) || !integerIn(Number(m[2]), 1, 65535)) continue;
    pool.add(m[1] + ":" + Number(m[2]));
    if (pool.size >= limit) break;
  }
  return [...pool];
}

async function readBody(response: Response): Promise<string> {
  if (!response.ok || !response.body || Number(response.headers.get("content-length")) > maxBody) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(apiError);
  }
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const packet = await reader.read();
      if (packet.done) break;
      length += packet.value.byteLength;
      if (length > maxBody) {
        await reader.cancel();
        throw new Error(apiError);
      }
      parts.push(packet.value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(parts).toString("utf8");
}

export interface ProxyProbeAuth { username: string; password: string }
export type CliproxyProbe = (proxy: string, protocol: "http" | "socks5", signal?: AbortSignal,
  auth?: ProxyProbeAuth) => Promise<number | null>;

export function latencyCurlArgs(proxy: string, protocol: "http" | "socks5", auth?: ProxyProbeAuth): string[] {
  return ["--disable", "--silent", "--head", "--noproxy", "", "--proto", "=https", "--max-redirs", "0",
    "--proxy", (protocol === "socks5" ? "socks5h://" : "http://") + proxy,
    ...(auth ? ["--proxy-user", `${auth.username}:${auth.password}`] : []),
    "--connect-timeout", "5", "--max-time", "8", "--output", "NUL",
    "--write-out", "%{http_code} %{time_starttransfer}", "--url", target];
}
export const probeCliproxyEndpoint: CliproxyProbe = (proxy, protocol, signal, auth) => new Promise((resolve, reject) => {
  const curl = win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "curl.exe");
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(?:(?:all|http|https|no)_proxy|sslkeylogfile|qlogdir)$/i.test(k)) delete env[k];
  }
  if (signal?.aborted) { reject(signal.reason ?? new Error("Proxy probe stopped.")); return; }
  const child = execFile(curl, latencyCurlArgs(proxy, protocol, auth), {
    windowsHide: true, timeout: 10000, maxBuffer: 8192, encoding: "utf8", env
  }, (error, stdout) => {
    signal?.removeEventListener("abort", onAbort);
    if (signal?.aborted) { reject(signal.reason ?? new Error("Proxy probe stopped.")); return; }
    if (error && (error as NodeJS.ErrnoException).code === "ENOENT") {
      reject(new Error("Không tìm thấy curl.exe của Windows.")); return;
    }
    const m = /^2\d\d\s+(\d+(?:\.\d+)?)$/.exec(stdout.trim());
    const ms = m ? Number(m[1]) * 1000 : NaN;
    resolve(!error && Number.isFinite(ms) ? Math.round(ms * 100) / 100 : null);
  });
  // Keep the batch gate while Windows is still terminating curl.
  const onAbort = () => { child.kill(); };
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) onAbort();
});

export async function rankCliproxy(
  input: unknown, deps: { fetch?: typeof fetch; probe?: CliproxyProbe; onProgress?: (snapshot: CliproxyProgress) => void;
    signal?: AbortSignal } = {}
): Promise<RankCliproxyResult> {
  const req = validatedRequest(input);
  let rows: CliproxyProgress["rows"] = [];
  let completed = 0;
  const publish = (phase: CliproxyProgress["phase"]) => {
    if (!deps.onProgress) return;
    try {
      deps.onProgress({
        runId: req.runId, phase, requested: req.quantity, total: rows.length, completed,
        rows: rows.map(row => ({ ...row }))
      });
    } catch { /* A renderer that has closed or navigated cannot block the run. */ }
  };

  publish("fetching");
  try {
    const url = new URL(api);
    url.search = new URLSearchParams({ region: req.region, num: String(req.quantity), time: String(req.duration),
      format: "n", type: "txt" }).toString();
    let text: string;
    try {
      const fetchSignal = deps.signal
        ? AbortSignal.any([deps.signal, AbortSignal.timeout(12000)])
        : AbortSignal.timeout(12000);
      const response = await (deps.fetch || fetch)(url, {
        method: "GET", redirect: "error", signal: fetchSignal, credentials: "omit",
        cache: "no-store", headers: { Accept: "text/plain" }
      });
      text = await readBody(response);
    } catch { throw new Error(apiError); }
    const pool = parseCliproxyCandidates(text, req.quantity);
    if (!pool.length) throw new Error(apiError);
    rows = pool.map(proxy => ({ proxy, status: "queued", ms: null }));
    publish("measuring");

    let cursor = 0;
    let fatal: Error | undefined;
    const probe = deps.probe || probeCliproxyEndpoint;
    async function worker() {
      while (!fatal && !deps.signal?.aborted && cursor < rows.length) {
        const row = rows[cursor++];
        row.status = "running";
        publish("measuring");
        try {
          const ms = await probe(row.proxy, req.protocol, deps.signal);
          if (ms !== null && Number.isFinite(ms) && ms >= 0) {
            row.status = "ok";
            row.ms = ms;
          } else row.status = "failed";
        } catch {
          row.status = "failed";
          fatal = new Error("Không thể chạy công cụ đo. Kiểm tra curl.exe trên Windows.");
        }
        completed += 1;
        publish("measuring");
      }
    }
    await Promise.all(Array.from({ length: Math.min(6, rows.length) }, worker));
    if (deps.signal?.aborted) throw deps.signal.reason ?? new Error("Proxy probe stopped.");
    if (fatal) throw fatal;
    const ranked = rows.flatMap(({ proxy, ms }) => ms === null ? [] : [{ proxy, ms }])
      .sort((a, b) => a.ms - b.ms);
    return { requested: req.quantity, tested: rows.length, failed: rows.length - ranked.length, ranked };
  } finally {
    publish("done");
  }
}
