import WebSocket from "ws";
import { BrowserActionError, guardCdpEndpoint } from "./cdpAdapter.js";
import { validateBrowserIdentity } from "../profileOwnership.js";
import { McpControlError } from "../contracts.js";

// Parameters are deliberately enumerated: callers cannot smuggle CDP options or
// switch a read into a write. Runtime.evaluate has its own side-effect gate.
const PARAMS = {
  "DOM.getDocument": "depth pierce", "DOM.querySelector": "nodeId selector", "DOM.querySelectorAll": "nodeId selector",
  "DOM.getOuterHTML": "nodeId backendNodeId objectId", "DOM.getAttributes": "nodeId", "DOM.getBoxModel": "nodeId backendNodeId objectId",
  "DOM.describeNode": "nodeId backendNodeId objectId depth pierce", "DOM.getNodeForLocation": "x y includeUserAgentShadowDOM ignorePointerEventsNone",
  "CSS.enable": "", "CSS.disable": "", "CSS.getComputedStyleForNode": "nodeId", "CSS.getMatchedStylesForNode": "nodeId",
  "CSS.getInlineStylesForNode": "nodeId", "CSS.getStyleSheetText": "styleSheetId",
  "Runtime.enable": "", "Runtime.disable": "", "Runtime.getProperties": "objectId ownProperties accessorPropertiesOnly generatePreview nonIndexedPropertiesOnly",
  "Runtime.getHeapUsage": "", "Runtime.releaseObject": "objectId",
  "Debugger.enable": "maxScriptsCacheSize", "Debugger.disable": "", "Debugger.getScriptSource": "scriptId",
  "Debugger.searchInContent": "scriptId query caseSensitive isRegex", "Debugger.getPossibleBreakpoints": "start end restrictToFunction",
  "Debugger.pause": "", "Debugger.resume": "", "Debugger.stepInto": "breakOnAsyncCall skipList", "Debugger.stepOver": "skipList",
  "Debugger.stepOut": "", "Debugger.setBreakpoint": "location", "Debugger.setBreakpointByUrl": "lineNumber url columnNumber",
  "Debugger.removeBreakpoint": "breakpointId", "Debugger.setPauseOnExceptions": "state",
  "Profiler.enable": "", "Profiler.disable": "", "Profiler.start": "", "Profiler.stop": "",
  "Profiler.startPreciseCoverage": "callCount detailed allowTriggeredUpdates", "Profiler.takePreciseCoverage": "", "Profiler.stopPreciseCoverage": "",
  "Profiler.getBestEffortCoverage": "", "DOMStorage.enable": "", "DOMStorage.disable": "", "DOMStorage.getDOMStorageItems": "storageId",
  "Network.enable": "", "Network.disable": "", "Network.getResponseBody": "requestId", "Network.getRequestPostData": "requestId",
  "Network.getCookies": "urls", "Storage.getUsageAndQuota": "origin", "Storage.getStorageKeyForFrame": "frameId",
  "IndexedDB.enable": "", "IndexedDB.disable": "", "IndexedDB.requestDatabaseNames": "securityOrigin",
  "IndexedDB.requestDatabase": "securityOrigin databaseName", "IndexedDB.requestData": "securityOrigin databaseName objectStoreName indexName skipCount pageSize keyRange",
  "CacheStorage.requestCacheNames": "securityOrigin", "CacheStorage.requestEntries": "cacheId skipCount pageSize pathFilter",
  "CacheStorage.requestCachedResponse": "cacheId requestURL requestHeaders",
  "Page.getFrameTree": "", "Page.getLayoutMetrics": "", "Page.getResourceTree": "", "Page.getResourceContent": "frameId url",
  "Page.getAppManifest": "", "Page.captureScreenshot": "format quality clip fromSurface captureBeyondViewport optimizeForSpeed",
  "ServiceWorker.enable": "", "ServiceWorker.disable": "", "Performance.enable": "timeDomain", "Performance.getMetrics": "", "Performance.disable": "",
  "Memory.getDOMCounters": "", "HeapProfiler.enable": "", "HeapProfiler.disable": "", "HeapProfiler.startSampling": "samplingInterval includeObjectsCollectedByMajorGC includeObjectsCollectedByMinorGC",
  "HeapProfiler.getSamplingProfile": "", "HeapProfiler.stopSampling": "", "Security.enable": "", "Security.disable": "",
  "Accessibility.enable": "", "Accessibility.disable": "", "Accessibility.getFullAXTree": "depth frameId",
  "Accessibility.getPartialAXTree": "nodeId backendNodeId objectId fetchRelatives", "Audits.enable": "", "Audits.disable": "",
  "DOMDebugger.getEventListeners": "objectId depth pierce",
  "Tracing.start": "", "Tracing.end": "",
} as const;
export const DEVTOOLS_METHODS = Object.freeze(Object.keys(PARAMS)) as readonly [keyof typeof PARAMS, ...(keyof typeof PARAMS)[]];
export const DEVTOOLS_MUTATIONS: ReadonlySet<string> = new Set([
  "Debugger.pause", "Debugger.resume", "Debugger.stepInto", "Debugger.stepOver", "Debugger.stepOut",
  "Debugger.setBreakpoint", "Debugger.setBreakpointByUrl", "Debugger.removeBreakpoint", "Debugger.setPauseOnExceptions",
]);
const SECRET = /auth|token|password|passwd|secret|credential|jwt|csrf|xsrf|gla[_-](?:job|port)|\botp\b|totp|cookie|session|api.?key|client.?key|email|payment|checkout/i;
function decoded(text: string): string {
  for (let i = 0; i < 3; i++) { try { const next = decodeURIComponent(text); if (next === text) break; text = next; } catch { break; } }
  return text;
}
function safeText(text: string): string {
  const urls: string[] = [];
  const safe = text.slice(0, 131072).replace(/https?:\/\/[^\s"'<>]+/gi, raw => {
    try { const url = new URL(raw); url.username = ""; url.password = "";
      for (const key of [...url.searchParams.keys()]) if (SECRET.test(decoded(key))) url.searchParams.set(key, "[redacted]");
      url.hash = ""; urls.push(url.href); return `__DEVTOOLS_URL_${urls.length - 1}__`;
    } catch { return "[invalid URL]"; }
  }).replace(/\bBearer\s+[\w.\-]+/gi, "Bearer [redacted]")
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+\b/g, "[redacted]")
    .replace(/\b(?:auth|token|password|secret|session|api_key)["']?\s*[:=]\s*["']?[^\s"'&,<>]+/gi, "[redacted credential]")
    .replace(/(<input\b[^>]*\bvalue\s*=\s*)("[^"]*"|'[^']*'|[^\s>]+)/gi, "$1\"[redacted]\"")
    .replace(/(<textarea\b[^>]*>)[\s\S]*?(<\/textarea>)/gi, "$1[redacted]$2");
  return safe.replace(/__DEVTOOLS_URL_(\d+)__/g, (marker, index) => urls[Number(index)] ?? marker);
}
/** Structural redaction also handles cookie objects and web-storage tuples. */
export function redactDevtools(value: unknown, depth = 0): unknown {
  if (depth > 12) return "[depth limit]";
  if (typeof value === "string") return safeText(value);
  if (Array.isArray(value)) {
    if (value.length === 2 && typeof value[0] === "string" && SECRET.test(decoded(value[0]))) return [safeText(value[0]), "[redacted]"];
    return value.slice(0, 500).map(item => redactDevtools(item, depth + 1));
  }
  if (value && typeof value === "object") {
    const input = value as Record<string, unknown>, out: Record<string, unknown> = {};
    const cookie = typeof input.name === "string" && ("domain" in input || "httpOnly" in input || "expires" in input);
    const sensitiveName = typeof input.name === "string" && SECRET.test(decoded(input.name));
    const inputNode = /^(INPUT|TEXTAREA)$/i.test(String(input.nodeName ?? input.localName));
    for (const [key, item] of Object.entries(input).slice(0, 500)) {
      const name = decoded(key);
      // CDP raw header blocks bypass structural header-name redaction. Only
      // retain the structured headers map, whose credential keys are masked.
      if (/headersText$/i.test(name)) continue;
      if (name === "postDataEntries") out[key] = "[omitted encoded request data]";
      else if (name === "postData" && typeof item === "string") {
        try { out[key] = redactDevtools(JSON.parse(item), depth + 1); } catch { out[key] = safeText(item); }
      }
      else if (SECRET.test(name) || ((cookie || sensitiveName || inputNode) && /^(value|nodeValue)$/i.test(name))) out[key] = "[redacted]";
      else if (inputNode && name === "children") out[key] = "[redacted form value]";
      else if (name === "attributes" && Array.isArray(item)) {
        out[key] = item.map((v, i) => i % 2 && (SECRET.test(decoded(String(item[i - 1]))) || String(item[i - 1]).toLowerCase() === "value") ? "[redacted]" : redactDevtools(v, depth + 1));
      } else out[key] = redactDevtools(item, depth + 1);
    }
    return out;
  }
  return value;
}
type Pending = { method: string; resolve(value: Record<string, any>): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> };
type Options = { durationMs: number; maxEvents: number; maxBytes: number; onClose?: () => void };
/** An independent flattened CDP session; all handles and instrumentation die on navigation. */
export class DevtoolsSession {
  private socket?: WebSocket;
  private sessionId?: string;
  private target?: { targetId: string; url: string };
  private sequence = 0;
  private eventSequence = 0;
  private state = "starting";
  private readonly pending = new Map<number, Pending>();
  private readonly records: Record<string, unknown>[] = [];
  private recordBytes = 0;
  private readonly enabled = new Set<string>();
  private readonly handles = new Map<string, Set<string>>();
  private readonly breakpoints = new Set<string>();
  private readonly caches = new Set<string>();
  private readonly frames = new Set<string>();
  private readonly resources = new Set<string>();
  private readonly requests = new Set<string>();
  private timer?: ReturnType<typeof setTimeout>;
  private closing?: Promise<void>;
  private ownPause = false;
  private pauseRequested = false;
  private cpu = false;
  private coverage = false;
  private heap = false;
  private tracing = false;
  private traceEvents = false;
  private traceFinished?: () => void;
  private traceStartState: "idle" | "pending" | "uncertain" | "owned" = "idle";
  private traceAck?: Promise<void>;
  private traceAckResolved?: () => void;
  private readonly maxBytes: number;
  private readonly maxEvents: number;
  constructor(private readonly options: Options) {
    if (!Number.isFinite(options.durationMs) || options.durationMs < 1 || options.durationMs > 300_000) throw new Error("Invalid DevTools duration");
    if (!Number.isFinite(options.maxBytes) || options.maxBytes < 256 || !Number.isFinite(options.maxEvents) || options.maxEvents < 1) throw new Error("Invalid DevTools limits");
    this.maxBytes = Math.min(128 * 1024, Math.floor(options.maxBytes)); this.maxEvents = Math.min(500, Math.floor(options.maxEvents));
  }
  get alive(): boolean { return this.state === "active"; }
  private rpc(method: string, params: Record<string, unknown> = {}, scoped = true, timeoutMs = 5000): Promise<Record<string, any>> {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return Promise.reject(new Error("DevTools disconnected"));
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        // Keep the single ambiguous global start correlated for a late ACK. It
        // is bounded by the diagnostic lifetime and never grants permission to end.
        if (method !== "Tracing.start") this.pending.delete(id);
        reject(new BrowserActionError("DevTools command timed out; execution may still be running", true));
      }, timeoutMs);
      this.pending.set(id, { method, resolve, reject, timer });
      this.socket!.send(JSON.stringify({ id, method, params, ...(scoped ? { sessionId: this.sessionId } : {}) }), error => {
        if (error) { clearTimeout(timer); this.pending.delete(id); reject(new BrowserActionError("DevTools send failed", true)); }
      });
    });
  }
  async connect(endpoint: string, target: { targetId: string; url: string }, expectedBrowserIdentity?: string): Promise<void> {
    if (this.socket || this.state !== "starting") throw new Error("DevTools session cannot be reused");
    const page = new URL(target.url);
    if (!["http:", "https:"].includes(page.protocol) || page.username || page.password) throw new Error("DevTools requires an HTTP(S) page");
    const url = guardCdpEndpoint(endpoint);
    let identity: string;
    if (["ws:", "wss:"].includes(url.protocol)) identity = validateBrowserIdentity({ webSocketDebuggerUrl: url.href }, Number(url.port));
    else {
      const response = await fetch(new URL("/json/version", url), { redirect: "error", signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw new Error("DevTools browser metadata unavailable");
      const text = await response.text(); if (Buffer.byteLength(text) > 65536) throw new Error("DevTools metadata exceeds limit");
      identity = validateBrowserIdentity(JSON.parse(text), Number(url.port));
    }
    if (expectedBrowserIdentity && identity !== expectedBrowserIdentity) throw new Error("DevTools browser identity changed");
    this.target = target;
    const socket = new WebSocket(identity, { followRedirects: false, handshakeTimeout: 5000, maxPayload: 2 * 1024 * 1024 }); this.socket = socket;
    socket.on("message", raw => {
      let message: any; try { message = JSON.parse(raw.toString()); } catch { return; }
      const pending = this.pending.get(message.id);
      if (pending) {
        clearTimeout(pending.timer); this.pending.delete(message.id);
        if (pending.method === "Tracing.start") {
          this.traceStartState = message.error ? "idle" : "owned"; this.tracing = !message.error;
          if (message.error) this.traceEvents = false;
          this.traceAckResolved?.(); this.traceAckResolved = undefined;
        }
        if (message.error) pending.reject(new McpControlError(message.error.code === -32601 ? "unsupported" : "cdp_rejected", `${pending.method} rejected (${message.error.code ?? "unknown"}); browser version or current state may not support it`));
        else pending.resolve(message.result ?? {});
      } else if (message.method === "Target.detachedFromTarget" && message.params?.sessionId === this.sessionId || message.method === "Target.targetDestroyed" && message.params?.targetId === target.targetId) void this.close();
      else if (this.sessionId && message.sessionId === this.sessionId) this.event(message.method, message.params ?? {});
      else if (this.traceEvents && message.method?.startsWith("Tracing.")) { this.event(message.method, { ...message.params, scope: "browser", observedPage: this.target!.url }); if (message.method === "Tracing.tracingComplete") { this.traceEvents = false; this.tracing = false; this.traceStartState = "idle"; this.traceFinished?.(); } }
    });
    socket.on("error", () => { void this.close(); }); socket.on("close", () => { void this.close(); });
    try {
      await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", () => reject(new Error("DevTools connection failed"))); });
      await this.validateTarget();
      this.sessionId = (await this.rpc("Target.attachToTarget", { targetId: target.targetId, flatten: true }, false)).sessionId;
      if (!this.sessionId) throw new Error("Missing DevTools target session");
      await this.validateTarget();
      this.state = "arming";
      for (const domain of ["Page", "Runtime", "Log"]) { await this.rpc(`${domain}.enable`); this.enabled.add(domain); }
      this.remember(await this.rpc("Page.getFrameTree"));
      await this.validateTarget();
      if (this.closing) throw new Error("DevTools target changed during attach");
      this.state = "active";
      this.timer = setTimeout(() => { void this.close(); }, this.options.durationMs); this.timer.unref();
    } catch (error) { await this.close(); throw error; }
  }
  private async validateTarget(): Promise<void> {
    const info = (await this.rpc("Target.getTargetInfo", { targetId: this.target!.targetId }, false)).targetInfo;
    if (!info || info.targetId !== this.target!.targetId || info.type !== "page" || info.url !== this.target!.url) throw new Error("DevTools target identity changed");
  }
  private remember(value: unknown, depth = 0): void {
    if (depth > 15 || !value || typeof value !== "object") return;
    if (Array.isArray(value)) { for (const item of value.slice(0, 500)) this.remember(item, depth + 1); return; }
    const obj = value as Record<string, unknown>;
    for (const [key, item] of Object.entries(obj).slice(0, 500)) {
      if (["nodeId", "backendNodeId", "objectId", "scriptId", "styleSheetId", "executionContextId"].includes(key) && (typeof item === "string" || typeof item === "number")) {
        let set = this.handles.get(key); if (!set) this.handles.set(key, set = new Set()); if (set.size < 2000) set.add(String(item));
      }
      if (key === "frame" && item && typeof item === "object") { const frame = item as any; try { if (typeof frame.id === "string" && this.frames.size < 500 && frame.url && new URL(frame.url).origin === new URL(this.target!.url).origin) this.frames.add(frame.id); } catch { /* Non-web child frame. */ } }
      if (key === "cacheId" && typeof item === "string" && this.caches.size < 500) this.caches.add(item);
      if (key === "url" && typeof item === "string" && this.resources.size < 1000) this.resources.add(item);
      this.remember(item, depth + 1);
    }
  }
  private bounded(value: Record<string, unknown>): Record<string, unknown> {
    const safe = redactDevtools(value) as Record<string, unknown>;
    if (Buffer.byteLength(JSON.stringify(safe)) <= this.maxBytes) return safe;
    // Source/body/text outputs retain a useful bounded prefix, with an explicit limitation.
    for (const key of ["scriptSource", "text", "outerHTML", "content"]) if (typeof safe[key] === "string") {
      safe[key] = (safe[key] as string).slice(0, Math.max(0, Math.floor((this.maxBytes - 256) / 6))); safe.truncated = true;
      if (Buffer.byteLength(JSON.stringify(safe)) <= this.maxBytes) return safe;
    }
    return { truncated: true, omitted: "Result exceeds DevTools byte limit", maxBytes: this.maxBytes };
  }
  private event(method: string, params: Record<string, unknown>): void {
    if (!["arming", "active"].includes(this.state)) return;
    if (method === "Page.frameNavigated" && !(params.frame as any)?.parentId || method === "Page.navigatedWithinDocument" && this.frames.has(String(params.frameId)) || method === "Inspector.detached") { void this.close(); return; }
    if (method === "Debugger.paused") this.ownPause = this.pauseRequested || (Array.isArray(params.hitBreakpoints) && params.hitBreakpoints.some(id => this.breakpoints.has(String(id))));
    if (method === "Debugger.resumed") { this.ownPause = false; this.pauseRequested = false; }
    if (method === "Network.requestWillBeSent" && typeof params.requestId === "string" && this.requests.size < 1000) this.requests.add(params.requestId);
    this.remember(params);
    // Large trace batches are split so useful target timings survive byte bounds.
    if (method === "Tracing.dataCollected" && Array.isArray(params.value) && params.value.length > 1) {
      for (const item of params.value.slice(0, this.maxEvents)) this.event(method, { value: [item], scope: "browser", observedPage: this.target!.url });
      return;
    }
    const safeParams = this.bounded(params);
    const record = { index: ++this.eventSequence, method, params: safeParams }; const bytes = Buffer.byteLength(JSON.stringify(record));
    if (bytes + 128 > this.maxBytes) return;
    while (this.records.length && (this.records.length >= this.maxEvents || this.recordBytes + bytes + 128 > this.maxBytes)) this.recordBytes -= Buffer.byteLength(JSON.stringify(this.records.shift()));
    this.records.push(record); this.recordBytes += bytes;
  }
  events(after = 0, limit = 100): Record<string, unknown> {
    if (!Number.isInteger(after) || after < 0 || !Number.isInteger(limit) || limit < 1 || limit > 500) throw new Error("Invalid DevTools event cursor");
    const events = this.records.filter(record => Number(record.index) > after).slice(0, limit);
    return this.bounded({ state: this.state, traceState: this.traceStartState, events, next: events.length ? Number(events.at(-1)!.index) : after, latest: this.eventSequence, droppedBefore: this.records.length ? Number(this.records[0].index) : this.eventSequence + 1 });
  }
  private checkParams(method: keyof typeof PARAMS, params: Record<string, unknown>): void {
    const walk = (value: unknown, depth: number): void => {
      if (depth > 8) throw new Error("DevTools parameters exceed nesting limit");
      if (typeof value === "string" && value.length > 16384) throw new Error("DevTools parameter exceeds limit");
      if (value && typeof value === "object") { if (Object.keys(value).length > 100) throw new Error("Too many DevTools parameters"); for (const item of Object.values(value)) walk(item, depth + 1); }
      else if (!["string", "number", "boolean", "undefined"].includes(typeof value) && value !== null) throw new Error("Invalid DevTools parameter");
    }; walk(params, 0);
    if (!params || Array.isArray(params) || typeof params !== "object" || Buffer.byteLength(JSON.stringify(params)) > 32768) throw new Error("Invalid DevTools parameters");
    const keys = PARAMS[method].split(" "); for (const key of Object.keys(params)) if (!keys.includes(key)) throw new Error(`Unsupported ${method} parameter: ${key}`);
    const origin = new URL(this.target!.url).origin;
    const sameOrigin = (raw: unknown) => { if (typeof raw !== "string" || new URL(raw).origin !== origin) throw new Error("DevTools foreign origin rejected"); };
    if ("origin" in params) { sameOrigin(params.origin); if (params.origin !== origin) throw new Error("Expected exact storage origin"); }
    if ("securityOrigin" in params) { sameOrigin(params.securityOrigin); if (params.securityOrigin !== origin) throw new Error("Expected exact storage origin"); }
    if (method === "Network.getCookies") {
      if (!Array.isArray(params.urls) || params.urls.length !== 1) throw new Error("Cookies require the current page URL");
      if (params.urls[0] !== this.target!.url) throw new Error("Cookies require the current page URL");
    }
    if (method === "DOMStorage.getDOMStorageItems") {
      const id = params.storageId as any;
      if (!id || Object.keys(id).some(key => !["securityOrigin", "isLocalStorage"].includes(key)) || id.securityOrigin !== origin || typeof id.isLocalStorage !== "boolean") throw new Error("Invalid current-origin storage ID");
    }
    if (method.startsWith("IndexedDB.") || method === "CacheStorage.requestCacheNames" || method === "Storage.getUsageAndQuota") {
      if ((params.securityOrigin ?? params.origin) !== origin && !method.endsWith("enable") && !method.endsWith("disable")) throw new Error("Current storage origin required");
    }
    if ("cacheId" in params && !this.caches.has(String(params.cacheId))) throw new Error("Unknown DevTools cache ID");
    if ("requestId" in params && !this.requests.has(String(params.requestId))) throw new Error("Unknown target request ID");
    if ("requestURL" in params) { sameOrigin(params.requestURL); if (JSON.stringify(params.requestHeaders ?? []).length > 2) throw new Error("Cached response accepts no request credentials"); }
    if ("frameId" in params && !this.frames.has(String(params.frameId))) throw new Error("Unknown current-origin frame ID");
    if (method === "Page.getResourceContent" && (!this.resources.has(String(params.url)) || !this.frames.has(String(params.frameId)))) throw new Error("Unknown target resource");
    if ("url" in params) sameOrigin(params.url);
    if (method === "Debugger.removeBreakpoint" && !this.breakpoints.has(String(params.breakpointId))) throw new Error("Unknown owned breakpoint");
    const handles = (obj: Record<string, unknown>): void => {
      for (const [key, item] of Object.entries(obj)) {
        if (this.handles.has(key) && !this.handles.get(key)!.has(String(item))) throw new Error(`Unknown DevTools ${key}`);
        if (["nodeId", "backendNodeId", "objectId", "scriptId", "styleSheetId"].includes(key) && !this.handles.get(key)?.has(String(item))) throw new Error(`Unknown DevTools ${key}`);
        if (item && typeof item === "object" && !Array.isArray(item)) handles(item as Record<string, unknown>);
      }
    }; handles(params);
    for (const key of ["pageSize", "skipCount", "depth", "lineNumber", "columnNumber"]) if (key in params && (!Number.isInteger(params[key]) || Number(params[key]) < (key === "depth" ? -1 : 0) || Number(params[key]) > (key === "pageSize" ? 100 : 100000))) throw new Error(`Invalid ${key}`);
    if (method === "IndexedDB.requestData" || method === "CacheStorage.requestEntries") params.pageSize = Math.min(100, Number(params.pageSize ?? 100));
  }
  async command(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    if (!Object.hasOwn(PARAMS, method)) throw new Error("Unsupported DevTools command");
    if (!this.alive) throw new Error("DevTools session is closed");
    params = structuredClone(params); this.checkParams(method as keyof typeof PARAMS, params);
    if (method === "Tracing.start") {
      if (this.traceStartState !== "idle") throw new Error("Trace start is active or uncertain; do not retry");
      this.traceStartState = "pending"; this.traceEvents = true;
      this.traceAck = new Promise<void>(resolve => { this.traceAckResolved = resolve; });
      try {
        const result = await this.rpc(method, { categories: "devtools.timeline,blink.user_timing,v8", transferMode: "ReportEvents" }, false);
        return this.bounded({ ...result, scope: "browser", observedPage: this.target!.url, screenshotsIncluded: false });
      } catch (error) {
        if (error instanceof BrowserActionError && this.traceStartState === "pending") this.traceStartState = "uncertain";
        throw error;
      }
    }
    if (method === "Tracing.end") {
      if (!this.tracing) throw new Error("This session does not own a trace");
      const finished = new Promise<void>(resolve => { this.traceFinished = resolve; });
      const result = await this.rpc(method, {}, false);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try { await Promise.race([finished, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new BrowserActionError("Trace end dispatched; final trace data may still be arriving", true)), 5000); })]); }
      finally { if (timer) clearTimeout(timer); this.traceFinished = undefined; }
      return this.bounded({ ...result, scope: "browser", complete: true });
    }
    if (method.startsWith("Debugger.") && method !== "Debugger.enable" && method !== "Debugger.disable" && !this.enabled.has("Debugger")) throw new Error("Enable Debugger before using Sources controls");
    if (DEVTOOLS_MUTATIONS.has(method)) {
      if (method !== "Debugger.removeBreakpoint") await this.rpc("Debugger.setSkipAllPauses", { skip: false });
      if (method === "Debugger.pause") this.pauseRequested = true;
    }
    if (method === "Page.captureScreenshot") params = { format: "jpeg", quality: 40, fromSurface: true, captureBeyondViewport: false };
    if (method === "Network.enable") params = { maxTotalBufferSize: 1048576, maxResourceBufferSize: 131072, maxPostDataSize: 65536 };
    // These instruments belong to this target session. An ambiguous start must
    // still be stopped on detach; a definitive rejection does not acquire it.
    const starts = ["Profiler.start", "Profiler.startPreciseCoverage", "HeapProfiler.startSampling"].includes(method);
    if (method === "Profiler.start" && this.cpu || method === "Profiler.startPreciseCoverage" && this.coverage || method === "HeapProfiler.startSampling" && this.heap) throw new Error("Instrumentation start is active or uncertain; do not retry");
    if (method === "Profiler.start") this.cpu = true;
    if (method === "Profiler.startPreciseCoverage") this.coverage = true;
    if (method === "HeapProfiler.startSampling") this.heap = true;
    let result: Record<string, any>;
    try { result = await this.rpc(method, params); }
    catch (error) {
      if (starts && !(error instanceof BrowserActionError && error.dispatched)) {
        if (method === "Profiler.start") this.cpu = false;
        if (method === "Profiler.startPreciseCoverage") this.coverage = false;
        if (method === "HeapProfiler.startSampling") this.heap = false;
      }
      throw error;
    }
    if (method.endsWith(".enable")) {
      const domain = method.split(".")[0]; this.enabled.add(domain);
      if (domain === "Debugger") await this.rpc("Debugger.setSkipAllPauses", { skip: true });
    }
    if (method.endsWith(".disable")) this.enabled.delete(method.split(".")[0]);
    if (typeof result.breakpointId === "string") this.breakpoints.add(result.breakpointId);
    if (method === "Debugger.removeBreakpoint") this.breakpoints.delete(String(params.breakpointId));
    if (method === "Debugger.resume") this.ownPause = false;
    if (method === "Profiler.start") this.cpu = true; if (method === "Profiler.stop") this.cpu = false;
    if (method === "Profiler.startPreciseCoverage") this.coverage = true; if (method === "Profiler.stopPreciseCoverage") this.coverage = false;
    if (method === "HeapProfiler.startSampling") this.heap = true; if (method === "HeapProfiler.stopSampling") this.heap = false;
    this.remember(result);
    const normalizeText = (container: Record<string, any>, key: string, base64: boolean): boolean => {
      if (typeof container[key] !== "string") return true;
      const bytes = Buffer.from(container[key], base64 ? "base64" : "utf8");
      if (bytes.length > this.maxBytes || bytes.includes(0) || bytes.toString("utf8").includes("\uFFFD")) return false;
      const text = bytes.toString("utf8");
      try { container[key] = redactDevtools(JSON.parse(text)); } catch { container[key] = safeText(text); }
      return true;
    };
    const content = method === "CacheStorage.requestCachedResponse" ? result.response : result;
    const contentKey = method === "Page.getResourceContent" ? "content" : "body";
    if (content && !normalizeText(content, contentKey, method === "CacheStorage.requestCachedResponse" || Boolean(result.base64Encoded))) return { omitted: "Binary or oversized response content", base64Encoded: false };
    if (typeof result.postData === "string" && !normalizeText(result, "postData", false)) return { omitted: "Oversized request content" };
    if (method === "CacheStorage.requestCachedResponse" || "base64Encoded" in result) result.base64Encoded = false;
    if (method === "Page.captureScreenshot") {
      const image = { ...result, format: "jpeg", pixelsRedacted: false };
      if (Buffer.byteLength(JSON.stringify(image)) > this.maxBytes) return { omitted: "Screenshot exceeds DevTools byte limit", maxBytes: this.maxBytes, pixelsRedacted: false };
      return image;
    }
    return this.bounded(result);
  }
  async evaluate(expression: string, options: { allowSideEffects?: boolean; awaitPromise?: boolean; timeoutMs?: number } = {}): Promise<Record<string, unknown>> {
    if (!this.alive) throw new Error("DevTools session is closed");
    if (typeof expression !== "string" || !expression.trim() || expression.length > 16384 || Object.keys(options).some(key => !["allowSideEffects", "awaitPromise", "timeoutMs"].includes(key))) throw new Error("Invalid DevTools evaluation");
    const timeout = options.timeoutMs ?? 3000;
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 10000 || options.allowSideEffects !== undefined && typeof options.allowSideEffects !== "boolean" || options.awaitPromise !== undefined && typeof options.awaitPromise !== "boolean") throw new Error("Invalid DevTools evaluation options");
    const result = await this.rpc("Runtime.evaluate", { expression, throwOnSideEffect: !options.allowSideEffects, awaitPromise: options.awaitPromise ?? false, timeout, returnByValue: true, generatePreview: false }, true, timeout + 250);
    this.remember(result); return this.bounded(result);
  }
  close(): Promise<void> {
    if (!this.closing) {
      this.state = "closed"; if (this.timer) clearTimeout(this.timer);
      // Revoke the controller capability immediately, before asynchronous detach.
      try { this.options.onClose?.(); } catch { /* Registry cleanup must not prevent detach. */ }
      this.closing = (async () => {
        if (this.sessionId && this.socket?.readyState === WebSocket.OPEN) {
          const cleanup = async (method: string, params = {}) => { await this.rpc(method, params, true, 300).catch(() => {}); };
          if (this.ownPause) await cleanup("Debugger.resume");
          for (const breakpointId of this.breakpoints) await cleanup("Debugger.removeBreakpoint", { breakpointId });
          if (this.cpu) await cleanup("Profiler.stop"); if (this.coverage) await cleanup("Profiler.stopPreciseCoverage"); if (this.heap) await cleanup("HeapProfiler.stopSampling");
          if (["pending", "uncertain"].includes(this.traceStartState) && this.traceAck) {
            let timer: ReturnType<typeof setTimeout> | undefined;
            await Promise.race([this.traceAck, new Promise<void>(resolve => { timer = setTimeout(resolve, 300); })]);
            if (timer) clearTimeout(timer);
          }
          if (this.tracing) { await this.rpc("Tracing.end", {}, false, 300).catch(() => {}); this.tracing = false; }
          for (const domain of this.enabled) await cleanup(`${domain}.disable`);
          await this.rpc("Target.detachFromTarget", { sessionId: this.sessionId }, false, 300).catch(() => {});
        }
        for (const entry of this.pending.values()) { clearTimeout(entry.timer); entry.reject(new BrowserActionError("DevTools closed after dispatch", true)); }
        this.pending.clear(); this.sessionId = undefined; this.socket?.close(); this.socket = undefined;
        this.handles.clear(); this.breakpoints.clear(); this.caches.clear(); this.frames.clear(); this.resources.clear(); this.requests.clear();
      })();
    }
    return this.closing;
  }
}
