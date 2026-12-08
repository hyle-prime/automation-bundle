import WebSocket from "ws";
import { validateBrowserIdentity } from "../profileOwnership.js";
import { guardCdpEndpoint } from "./cdpAdapter.js";

const SECRET_KEY = /token|password|secret|authorization|cookie|email|session|payment.?link|checkout.?url|client.?key/i;
function decodedText(value: string): string {
  // Decode common form/URL encodings before detecting credentials in text.
  for (let i = 0; i < 2; i++) {
    try { const decoded = decodeURIComponent(value); if (decoded === value) break; value = decoded; } catch { break; }
  }
  return value;
}
export function redactNetwork(value: unknown, depth = 0): unknown {
  if (depth > 12) return "[depth limit]";
  if (typeof value === "string") return decodedText(value.slice(0, 16_000))
    .replace(/\bBearer\s+[\w.\-]+/gi, "Bearer [redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[redacted token]")
    .replace(/\bcs_(?:live|test)_[A-Za-z0-9_]+\b/g, "[redacted session]")
    .replace(/\b(?:sk|pk)_(?:live|test)_[A-Za-z0-9_]+\b/g, "[redacted key]")
    .replace(/\b(?:access_token|refresh_token|token|password|secret|session(?:_id)?|email)\s*[:=]\s*["']?[^\s"'&,<>]+/gi, "[redacted credential]")
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[redacted email]")
    .replace(/https?:\/\/[^\s"'<>]+/gi, "[redacted URL]");
  if (Array.isArray(value)) return value.slice(0, 100).map(item => redactNetwork(item, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value).slice(0, 100)) {
      const decodedKey = decodedText(key);
      // Header data is never part of this tool's output.
      if (/headers/i.test(decodedKey)) continue;
      out[String(redactNetwork(decodedKey)).slice(0, 160)] = SECRET_KEY.test(decodedKey) ? "[redacted]" : redactNetwork(item, depth + 1);
    }
    return out;
  }
  return value;
}
export function networkBody(raw: string): unknown {
  if (Buffer.byteLength(raw) > 64 * 1024) return { omitted: "body exceeds 64 KiB" };
  try { return redactNetwork(JSON.parse(raw)); } catch {
    if (/^[^=&\s]+=[\s\S]*$/.test(raw)) return redactNetwork(Object.fromEntries(new URLSearchParams(raw)));
    return redactNetwork(raw);
  }
}
function safeUrl(raw: string): string {
  try {
    const url = new URL(raw); url.search = ""; url.hash = ""; url.username = ""; url.password = "";
    const segments = url.pathname.split("/");
    const safe = segments.map((segment, index) => {
      const decoded = decodedText(segment);
      if (SECRET_KEY.test(decodedText(segments[index - 1] ?? "")) || /@|cs_(?:live|test)_|[A-Za-z0-9_-]{32,}/i.test(decoded)) return "[redacted-id]";
      return String(redactNetwork(decoded));
    });
    url.pathname = safe.join("/");
    return url.href;
  } catch { return "<unavailable>"; }
}
type RecordItem = { index: number; method: string; url: string; payload?: unknown; statusCode?: number; response?: unknown; state: string };
type Pending = { resolve(v: any): void; reject(e: Error): void; timer: ReturnType<typeof setTimeout> };

/** Passive target-scoped Network observation. Never intercepts, replays, or changes requests. */
export class NetworkCapture {
  private socket?: WebSocket;
  private sequence = 0;
  private sessionId?: string;
  private readonly pending = new Map<number, Pending>();
  private readonly active = new Map<string, RecordItem>();
  private readonly records: RecordItem[] = [];
  private readonly reading = new Set<Promise<void>>();
  private timer?: ReturnType<typeof setTimeout>;
  private closing?: Promise<void>;
  private state = "starting";
  constructor(private readonly options: { urlContains: string; method?: string; durationMs: number; maxRequests: number }) {}
  private command(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<any> {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return Promise.reject(new Error("Network capture disconnected"));
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error("Network command timed out")); }, 5000);
      this.pending.set(id, { resolve, reject, timer });
      this.socket!.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }), error => {
        if (error) { clearTimeout(timer); this.pending.delete(id); reject(new Error("Network command send failed")); }
      });
    });
  }
  async connect(endpoint: string, target: { targetId: string; url: string }, expectedBrowserIdentity?: string): Promise<void> {
    const url = guardCdpEndpoint(endpoint);
    if (!["http:", "https:"].includes(url.protocol)) throw new Error("Network discovery requires HTTP");
    const response = await fetch(new URL("/json/version", url), { redirect: "error", signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error("Network browser metadata unavailable");
    const metadataText = await response.text();
    if (Buffer.byteLength(metadataText) > 64 * 1024) throw new Error("Network metadata exceeds limit");
    const identity = validateBrowserIdentity(JSON.parse(metadataText), Number(url.port));
    if (expectedBrowserIdentity && identity !== expectedBrowserIdentity) throw new Error("Network browser identity changed");
    const socket = new WebSocket(identity, { followRedirects: false, handshakeTimeout: 5000, maxPayload: 2 * 1024 * 1024 });
    this.socket = socket;
    socket.on("message", raw => {
      let message: any; try { message = JSON.parse(raw.toString()); } catch { return; }
      const pending = this.pending.get(message.id);
      if (pending) {
        clearTimeout(pending.timer); this.pending.delete(message.id);
        if (message.error) pending.reject(new Error("Network command rejected")); else pending.resolve(message.result);
      } else if (message.sessionId === this.sessionId && this.sessionId) this.event(message.method, message.params);
    });
    socket.on("error", () => {});
    socket.on("close", () => {
      for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(new Error("Network capture closed")); }
      this.pending.clear(); if (this.state === "capturing") this.state = "disconnected";
    });
    try {
      await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", () => reject(new Error("Network connection failed"))); });
      const info = (await this.command("Target.getTargetInfo", { targetId: target.targetId })).targetInfo;
      if (info.targetId !== target.targetId || info.type !== "page" || info.url !== target.url) throw new Error("Network target changed");
      this.sessionId = (await this.command("Target.attachToTarget", { targetId: target.targetId, flatten: true })).sessionId;
      this.state = "arming";
      await this.command("Network.enable", { maxTotalBufferSize: 1024 * 1024, maxResourceBufferSize: 128 * 1024, maxPostDataSize: 64 * 1024 }, this.sessionId);
      this.state = "capturing";
      this.timer = setTimeout(() => { void this.stop(); }, this.options.durationMs);
      this.timer.unref();
    } catch { await this.stop(); throw new Error("Network capture initialization failed"); }
  }
  private event(method: string, params: any): void {
    if (!["arming", "capturing"].includes(this.state) || !params || typeof params.requestId !== "string") return;
    const id = params.requestId;
    if (method === "Network.requestWillBeSent") {
      const previous = this.active.get(id);
      if (previous && params.redirectResponse) {
        previous.statusCode = params.redirectResponse.status; previous.state = "redirected"; this.active.delete(id);
      }
      const request = params.request;
      if (!request || typeof request.url !== "string" || !request.url.includes(this.options.urlContains) || (this.options.method && request.method !== this.options.method)) return;
      if (this.records.length >= this.options.maxRequests) return;
      const record: RecordItem = { index: this.records.length + 1, method: request.method, url: safeUrl(request.url), state: "pending" };
      if (typeof request.postData === "string") record.payload = networkBody(request.postData);
      else if (request.hasPostData) record.payload = { unavailable: "CDP omitted request payload" };
      this.records.push(record); this.active.set(id, record);
    } else {
      const record = this.active.get(id); if (!record) return;
      if (method === "Network.responseReceived") record.statusCode = params.response?.status;
      if (method === "Network.loadingFailed") { record.state = "network_failed"; this.active.delete(id); }
      if (method === "Network.loadingFinished") {
        this.active.delete(id);
        if (params.encodedDataLength > 128 * 1024) { record.state = "complete"; record.response = { omitted: "response exceeds capture limit" }; return; }
        const read = (async () => {
          try {
            const result = await this.command("Network.getResponseBody", { requestId: id }, this.sessionId);
            record.response = networkBody(result.base64Encoded ? Buffer.from(result.body, "base64").toString("utf8") : result.body);
            record.state = "complete";
          } catch { record.state = "body_unavailable"; }
        })();
        this.reading.add(read); void read.finally(() => this.reading.delete(read));
      }
    }
  }
  read(): Record<string, unknown> { return { state: this.state, requests: structuredClone(this.records), headersIncluded: false, intercepted: false }; }
  stop(): Promise<void> {
    if (!this.closing) this.closing = (async () => {
      if (this.timer) clearTimeout(this.timer);
      this.state = "stopped";
      await Promise.allSettled([...this.reading]);
      if (this.sessionId && this.socket?.readyState === WebSocket.OPEN) {
        await this.command("Network.disable", {}, this.sessionId).catch(() => {});
        await this.command("Target.detachFromTarget", { sessionId: this.sessionId }).catch(() => {});
      }
      this.sessionId = undefined;
      for (const record of this.active.values()) if (record.state === "pending") record.state = "incomplete";
      this.active.clear(); this.socket?.close(); this.socket = undefined;
    })();
    return this.closing;
  }
}
