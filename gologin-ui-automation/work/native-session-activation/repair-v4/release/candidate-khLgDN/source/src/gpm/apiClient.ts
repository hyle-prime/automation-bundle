import { z, type ZodType } from "zod";
import {
  gpmEnvelopeSchema,
  gpmPagedProfilesSchema,
  gpmProfileSchema,
  gpmRuntimeSchema,
  gpmV3PagedProfilesEnvelopeSchema,
  gpmV3RuntimeSchema,
  type GpmProfile,
  type GpmRuntime
} from "./schemas.js";

export interface GpmClientOptions {
  host?: "127.0.0.1";
  apiVersion?: "v1" | "v3";
  port?: number;
  timeoutMs?: number;
  fetcher?: typeof fetch;
}
export interface GpmStartOptions {
  windowPosition?: { x: number; y: number };
  windowSize?: { width: number; height: number };
  windowScale?: number;
  /** Trusted local extension path prepared by the backend. Never accept this from renderer input. */
  helperExtensionPath?: string;
  /** Chromium launch locale for GPMLogin 4; its v3 create API has no documented language field. */
  languageCode?: "th-TH";
}

export interface GpmConnectionInfo {
  apiVersion: "v1" | "v3";
  port: number;
  sender: string;
  profiles: number;
  groups: number;
  groupOptions: Array<{ id: string; name: string }>;
  chromiumVersions: string[];
  helper: { installed: boolean; active: boolean; version?: string; source?: "global" | "launch" };
  checkedAt: string;
}

const listSchema = z.object({ data: z.array(z.record(z.string(), z.unknown())) }).passthrough();
const browserVersionsSchema = z.union([
  z.object({ chromium: z.array(z.string()) }).passthrough(),
  z.array(z.object({ name: z.string(), versions: z.array(z.string()) }).passthrough())
]);
// Opening a browser can take much longer than a normal local API read,
// especially when GPM is starting several profiles in one batch.
const GPM_START_TIMEOUT_MS = 120_000;
function safeBusinessMessage(value: string): string {
  const sanitized = value
    .replace(/"(password|raw_proxy|proxy|token|secret)"\s*:\s*"[^"]*"/gi, '"$1":"<redacted>"')
    .replace(/(?:https?|socks5):\/\/[^\s]+/gi, "<redacted-proxy>")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}:\d+:[^\s:]+:[^\s]+/g, "<redacted-proxy>")
    .replace(/[\r\n\t]+/g, " ")
    .trim()
    .slice(0, 300);
  return sanitized || "No safe detail was returned.";
}

export class GpmApiError extends Error {
  constructor(message: string, readonly code: "offline" | "timeout" | "contract" | "business") {
    super(message);
  }
}

export class GpmApiClient {
  readonly baseUrl: string;
  readonly apiVersion: "v1" | "v3";
  readonly port: number;
  private readonly timeoutMs: number;
  private readonly fetcher: typeof fetch;

  constructor(options: GpmClientOptions = {}) {
    const host = options.host ?? "127.0.0.1";
    this.apiVersion = options.apiVersion === "v3" ? "v3" : "v1";
    const port = options.port ?? (this.apiVersion === "v3" ? 19995 : 9495);
    if (host !== "127.0.0.1" || !Number.isInteger(port) || port < 1024 || port > 65535) {
      throw new Error("GPM endpoint must be 127.0.0.1 with a port from 1024 to 65535.");
    }
    this.baseUrl = `http://${host}:${port}/api/${this.apiVersion}`;
    this.port = port;
    this.timeoutMs = Math.max(1_000, Math.min(120_000, options.timeoutMs ?? 15_000));
    this.fetcher = options.fetcher ?? fetch;
  }

  private async request<T>(path: string, schema: ZodType<T>, init: RequestInit = {}, signal?: AbortSignal, timeoutMs = this.timeoutMs): Promise<{ data: T; sender: string }> {
    const timeout = AbortSignal.timeout(timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let response: Response;
    try {
      response = await this.fetcher(`${this.baseUrl}${path}`, { ...init, redirect: "error", signal: combined });
    } catch (error) {
      const timedOut = timeout.aborted && !signal?.aborted;
      throw new GpmApiError(timedOut ? `GPM request timed out: ${path}` : `Cannot reach GPM at ${this.baseUrl}: ${error instanceof Error ? error.message : String(error)}`, timedOut ? "timeout" : "offline");
    }
    if (!response.ok) throw new GpmApiError(`GPM HTTP ${response.status} for ${path}`, "business");
    let raw: unknown;
    try { raw = await response.json(); } catch (error) {
      if (timeout.aborted && !signal?.aborted) throw new GpmApiError(`GPM request timed out while reading ${path}`, "timeout");
      throw new GpmApiError(`GPM returned invalid JSON for ${path}: ${error instanceof Error ? error.message : String(error)}`, "contract");
    }
    const envelope = gpmEnvelopeSchema.safeParse(raw);
    if (!envelope.success) throw new GpmApiError(`GPM response contract mismatch for ${path}`, "contract");
    if (!envelope.data.success) throw new GpmApiError(`GPM rejected ${path}: ${safeBusinessMessage(envelope.data.message)}`, "business");
    const parsed = schema.safeParse(envelope.data.data);
    if (!parsed.success) throw new GpmApiError(`GPM data contract mismatch for ${path}`, "contract");
    return { data: parsed.data, sender: envelope.data.sender };
  }

  private async requestV3Page(path: string, signal?: AbortSignal): Promise<z.infer<typeof gpmV3PagedProfilesEnvelopeSchema>> {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let response: Response;
    try {
      response = await this.fetcher(`${this.baseUrl}${path}`, { redirect: "error", signal: combined });
    } catch (error) {
      const timedOut = timeout.aborted && !signal?.aborted;
      throw new GpmApiError(timedOut ? `GPM request timed out: ${path}` : `Cannot reach GPM at ${this.baseUrl}: ${error instanceof Error ? error.message : String(error)}`, timedOut ? "timeout" : "offline");
    }
    if (!response.ok) throw new GpmApiError(`GPM HTTP ${response.status} for ${path}`, "business");
    let raw: unknown;
    try { raw = await response.json(); } catch (error) {
      if (timeout.aborted && !signal?.aborted) throw new GpmApiError(`GPM request timed out while reading ${path}`, "timeout");
      throw new GpmApiError(`GPM returned invalid JSON for ${path}: ${error instanceof Error ? error.message : String(error)}`, "contract");
    }
    const parsed = gpmV3PagedProfilesEnvelopeSchema.safeParse(raw);
    if (!parsed.success) throw new GpmApiError(`GPM response contract mismatch for ${path}`, "contract");
    if (!parsed.data.success) throw new GpmApiError(`GPM rejected ${path}: ${safeBusinessMessage(parsed.data.message)}`, "business");
    return parsed.data;
  }

  async listProfiles(signal?: AbortSignal): Promise<GpmProfile[]> {
    const result: GpmProfile[] = [];
    for (let page = 1; page <= 10_000; page += 1) {
      if (this.apiVersion === "v3") {
        const response = await this.requestV3Page(`/profiles?page=${page}&per_page=100`, signal);
        result.push(...response.data);
        if (page >= response.pagination.total_page) return result;
        if (response.data.length === 0) throw new GpmApiError("GPM profile pagination ended before total_page", "contract");
        continue;
      }
      const { data } = await this.request(`/profiles?page=${page}&page_size=100`, gpmPagedProfilesSchema, {}, signal);
      result.push(...data.data);
      if (page >= data.last_page) return result;
      if (data.data.length === 0) throw new GpmApiError("GPM profile pagination ended before last_page", "contract");
    }
    throw new GpmApiError("GPM profile pagination exceeded the safety limit", "contract");
  }

  async getProfile(id: string, signal?: AbortSignal): Promise<GpmProfile> {
    // The legacy documentation heading says /profile/{id}, but its example
    // and the observed GPMLogin 4.3.0 runtime both use /profiles/{id}.
    return (await this.request(`/profiles/${encodeURIComponent(id)}`, gpmProfileSchema, {}, signal)).data;
  }

  async createProfile(body: Record<string, unknown>, signal?: AbortSignal): Promise<GpmProfile> {
    return (await this.request("/profiles/create", gpmProfileSchema, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body)
    }, signal)).data;
  }

  async updateProfile(id: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<GpmProfile> {
    await this.request(`/profiles/update/${encodeURIComponent(id)}`, z.unknown(), {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body)
    }, signal);
    return this.getProfile(id, signal);
  }

  async deleteProfile(id: string, signal?: AbortSignal): Promise<void> {
    if (!id.trim()) throw new Error("GPM profile ID is required for deletion.");
    // Global v1 uses mode=hard; the legacy v3 SDK maps Full deletion to mode=2.
    // Always request complete removal before claiming capacity for a new batch.
    const query = this.apiVersion === "v1" ? "?mode=hard" : "?mode=2";
    await this.request(`/profiles/delete/${encodeURIComponent(id)}${query}`, z.unknown(), { method: "GET" }, signal);
  }

  async startProfile(id: string, signal?: AbortSignal, options: GpmStartOptions = {}): Promise<GpmRuntime> {
    const params = new URLSearchParams();
    if (options.windowPosition) params.set(this.apiVersion === "v3" ? "win_pos" : "window_pos", `${Math.round(options.windowPosition.x)},${Math.round(options.windowPosition.y)}`);
    if (options.windowSize) params.set(this.apiVersion === "v3" ? "win_size" : "window_size", `${Math.max(1, Math.round(options.windowSize.width))},${Math.max(1, Math.round(options.windowSize.height))}`);
    if (options.windowScale !== undefined) {
      const maximum = this.apiVersion === "v3" ? 1 : 2;
      if (!Number.isFinite(options.windowScale) || options.windowScale <= 0 || options.windowScale > maximum) throw new Error(`GPM window scale must be greater than 0 and no more than ${maximum}.`);
      params.set(this.apiVersion === "v3" ? "win_scale" : "window_scale", String(options.windowScale));
    }
    const launchArguments: string[] = [];
    if (options.helperExtensionPath) {
      if (this.apiVersion !== "v3") throw new Error("GPM helper launch arguments are supported only by legacy API v3.");
      if (/["\r\n,]/.test(options.helperExtensionPath)) throw new Error("GPM helper path contains unsupported launch argument characters.");
      launchArguments.push(`--load-extension="${options.helperExtensionPath}"`);
    }
    if (options.languageCode) {
      if (this.apiVersion !== "v3" || options.languageCode !== "th-TH") throw new Error("GPM launch language must be Thai on legacy API v3.");
      launchArguments.push("--lang=th-TH", "--accept-lang=th-TH,th");
    }
    if (launchArguments.length) params.set("addination_args", launchArguments.join(" "));
    const query = params.size ? `?${params.toString()}` : "";
    let runtime: GpmRuntime;
    if (this.apiVersion === "v3") {
      const legacy = (await this.request(`/profiles/start/${encodeURIComponent(id)}${query}`, gpmV3RuntimeSchema, {}, signal, Math.max(this.timeoutMs, GPM_START_TIMEOUT_MS))).data;
      const endpoint = parseLegacyDebuggingAddress(legacy.remote_debugging_address);
      runtime = {
        profile_id: legacy.profile_id,
        remote_debugging_port: endpoint.port,
        addition_info: {
          remote_debugging_address: legacy.remote_debugging_address,
          browser_location: legacy.browser_location,
          driver_path: legacy.driver_path
        }
      };
    } else {
      runtime = (await this.request(`/profiles/start/${encodeURIComponent(id)}${query}`, gpmRuntimeSchema, {}, signal, Math.max(this.timeoutMs, GPM_START_TIMEOUT_MS))).data;
    }
    if (runtime.profile_id !== id) throw new GpmApiError("GPM started a different profile than requested", "contract");
    if (runtime.websocket_debugging_url) {
      const endpoint = new URL(runtime.websocket_debugging_url);
      if (endpoint.hostname !== "127.0.0.1" && endpoint.hostname !== "localhost") throw new GpmApiError("GPM returned a non-loopback browser endpoint", "contract");
    }
    return runtime;
  }

  async stopProfile(id: string, signal?: AbortSignal): Promise<void> {
    try {
      const action = this.apiVersion === "v3" ? "close" : "stop";
      await this.request(`/profiles/${action}/${encodeURIComponent(id)}`, z.unknown(), {}, signal);
    } catch (error) {
      if (error instanceof GpmApiError && error.code === "business" && error.message.endsWith(": OK")) return;
      throw error;
    }
  }

  async inspectConnection(signal?: AbortSignal): Promise<GpmConnectionInfo> {
    if (this.apiVersion === "v3") {
      const [profiles, groups] = await Promise.all([
        this.requestV3Page("/profiles?page=1&per_page=1", signal),
        this.request("/groups", z.array(z.record(z.string(), z.unknown())), {}, signal)
      ]);
      return {
        apiVersion: "v3",
        port: this.port,
        sender: "GPMLogin v4 Legacy",
        profiles: profiles.pagination.total,
        groups: groups.data.length,
        groupOptions: groups.data.map((row) => ({ id: String(row.id ?? ""), name: String(row.name ?? row.id ?? "") })).filter((row) => row.id),
        chromiumVersions: [],
        helper: { installed: false, active: false },
        checkedAt: new Date().toISOString()
      };
    }
    const [profiles, groups, browsers, extensions] = await Promise.all([
      this.request("/profiles?page=1&page_size=1", gpmPagedProfilesSchema, {}, signal),
      this.request("/groups?page=1&page_size=100", listSchema, {}, signal),
      this.request("/browsers/versions", browserVersionsSchema, {}, signal),
      this.request("/extensions", z.array(z.record(z.string(), z.unknown())), {}, signal)
    ]);
    const flattened = Array.isArray(browsers.data)
      ? browsers.data.filter((row) => row.name.toLowerCase() === "chromium" || row.name.toLowerCase() === "chrome").flatMap((row) => row.versions)
      : browsers.data.chromium;
    const helperRow = extensions.data.find((row) => String(row.name ?? "").trim().toLowerCase() === "chatgpt login helper");
    return {
      apiVersion: this.apiVersion,
      port: this.port,
      sender: profiles.sender || groups.sender || browsers.sender,
      profiles: Number((profiles.data as { total?: number }).total ?? profiles.data.data.length),
      groups: Number((groups.data as { total?: number }).total ?? groups.data.data.length),
      groupOptions: groups.data.data.map((row) => ({ id: String(row.id ?? ""), name: String(row.name ?? row.id ?? "") })).filter((row) => row.id),
      chromiumVersions: [...new Set(flattened)],
      helper: {
        installed: Boolean(helperRow),
        active: helperRow?.is_active === true,
        version: typeof helperRow?.version === "string" ? helperRow.version : undefined,
        source: "global"
      },
      checkedAt: new Date().toISOString()
    };
  }

  /** Retry only the read-only preflight while GPM's Local API is starting. */
  async inspectConnectionWhenReady(retryDelaysMs: readonly number[] = [350, 700, 1_400, 2_500]): Promise<GpmConnectionInfo> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.inspectConnection();
      } catch (error) {
        if (!(error instanceof GpmApiError) || (error.code !== "offline" && error.code !== "timeout")) throw error;
        if (attempt >= retryDelaysMs.length) {
          const product = this.apiVersion === "v3" ? "GPMLogin 4.x" : "GPM Global 5";
          throw new GpmApiError(`${error.message}. Open ${product}, enable its Local API, and check that it uses port ${this.port}.`, error.code);
        }
        await new Promise<void>((resolve) => setTimeout(resolve, retryDelaysMs[attempt]));
      }
    }
  }
}

function parseLegacyDebuggingAddress(value: string): { host: "127.0.0.1"; port: number } {
  const match = value.trim().match(/^127\.0\.0\.1:(\d{1,5})$/);
  const port = match ? Number(match[1]) : Number.NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new GpmApiError("GPM returned an invalid or non-loopback browser endpoint", "contract");
  }
  return { host: "127.0.0.1", port };
}
