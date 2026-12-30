import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { abortableDelay } from "../utils/retry.js";
import type { OtpGmailLease, OtpGmailOtpReceipt, OtpGmailServiceListResult, OtpGmailServiceSummary } from "./chatgptRegistrationTypes.js";

const API_BASE = "https://gmail94.com/api/";

export interface Gmail94Lease extends OtpGmailLease {
  provider: "gmail94";
  serviceCode: string;
}

export class Gmail94Error extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable = false,
    readonly retryAfterMs = 0
  ) {
    super(message);
    this.name = "Gmail94Error";
  }
}

export async function resolveGmail94Key(projectRoot = process.cwd()): Promise<{
  key?: string;
  source: "env" | "env-local" | "none";
}> {
  const environment = process.env.GMAIL94_API_KEY?.trim();
  if (environment) return { key: environment, source: "env" };
  try {
    const content = await readFile(resolve(projectRoot, ".env.local"), "utf8");
    for (const line of content.split(/\r?\n/)) {
      const match = line.trim().match(/^GMAIL94_API_KEY\s*=\s*(.*)$/);
      if (!match) continue;
      const key = match[1]!.trim().replace(/^['"]|['"]$/g, "");
      if (key) return { key, source: "env-local" };
    }
  } catch { /* Missing local config is reported as unconfigured, without its contents. */ }
  return { source: "none" };
}

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function unexpectedResponse(): Gmail94Error {
  return new Gmail94Error("PROVIDER_RESPONSE_INVALID", "Gmail94 returned an undocumented response shape; no OTP was accepted.");
}

function unknownOrderOutcome(): Gmail94Error {
  return new Gmail94Error(
    "PROVIDER_ORDER_OUTCOME_UNKNOWN",
    "Gmail94 order creation has an uncertain outcome. Check the provider dashboard before creating another order; automatic retry is disabled."
  );
}

export class Gmail94Client {
  readonly #key: string;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #sleep: typeof abortableDelay;

  constructor(key: string, dependencies: {
    fetch?: typeof fetch;
    now?: () => number;
    sleep?: typeof abortableDelay;
  } = {}) {
    if (!key.trim()) throw new Gmail94Error("PROVIDER_NOT_CONFIGURED", "GMAIL94_API_KEY is not configured.");
    this.#key = key.trim();
    this.#fetch = dependencies.fetch ?? fetch;
    this.#now = dependencies.now ?? Date.now;
    this.#sleep = dependencies.sleep ?? abortableDelay;
  }

  async #request(path: "profile" | "services" | "otp/create" | "otp/read", parameters: Record<string, string>, signal?: AbortSignal, timeoutMs = 15_000): Promise<Record<string, unknown>> {
    signal?.throwIfAborted();
    const creating = path === "otp/create";
    const url = new URL(path, API_BASE);
    // Services is public. Never send the token to the documenter, renderer, or another origin.
    if (path !== "services") url.searchParams.set("token", this.#key);
    for (const [key, value] of Object.entries(parameters)) url.searchParams.set(key, value);
    const timeout = AbortSignal.timeout(Math.max(1, Math.ceil(timeoutMs)));
    let response: Response;
    let payload: unknown;
    try {
      response = await this.#fetch(url, {
        method: "GET",
        redirect: "error",
        cache: "no-store",
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout
      });
    } catch {
      // A GET to otp/create purchases an order. Its transport failure is NOT safe to retry.
      if (creating) throw unknownOrderOutcome();
      signal?.throwIfAborted();
      throw new Gmail94Error("PROVIDER_NETWORK_ERROR", "Gmail94 could not be reached.", true);
    }
    if (response.status === 401 || response.status === 403) {
      throw new Gmail94Error("PROVIDER_AUTH_FAILED", "Gmail94 rejected GMAIL94_API_KEY (Unauthorized). Check the key for gmail94.com.");
    }
    if (response.status === 429) {
      const header = response.headers.get("retry-after")?.trim();
      const delay = header && /^\d+(?:\.\d+)?$/.test(header)
        ? Number(header) * 1000
        : header ? Date.parse(header) - this.#now() : 0;
      throw new Gmail94Error("PROVIDER_RATE_LIMITED", "Gmail94 rate limit reached.", !creating, Number.isFinite(delay) ? Math.max(0, delay) : 0);
    }
    if (response.status >= 500) {
      if (creating) throw unknownOrderOutcome();
      throw new Gmail94Error("PROVIDER_SERVER_ERROR", "Gmail94 returned a server error.", true);
    }
    if (!response.ok) {
      throw new Gmail94Error("PROVIDER_REQUEST_REJECTED", `Gmail94 rejected the request (HTTP ${response.status}).`);
    }
    try {
      payload = await response.json();
    } catch {
      if (creating) throw unknownOrderOutcome();
      signal?.throwIfAborted();
      throw unexpectedResponse();
    }
    if (!record(payload)) {
      if (creating) throw unknownOrderOutcome();
      throw unexpectedResponse();
    }
    if (payload.success === false || payload.status === false) {
      // Do not reflect provider messages: they may include the query token or mailbox contents.
      throw new Gmail94Error("PROVIDER_REQUEST_REJECTED", "Gmail94 reported success=false. No automatic order retry or OTP acceptance was performed.");
    }
    return payload;
  }

  async listServices(signal?: AbortSignal): Promise<OtpGmailServiceSummary[]> {
    // Public catalogue presence alone cannot validate an API key.
    const profile = await this.#request("profile", {}, signal);
    if (profile.success !== true || !record(profile.data)) throw unexpectedResponse();
    const payload = await this.#request("services", {}, signal);
    if (payload.status !== true || !Array.isArray(payload.data)) throw unexpectedResponse();
    return payload.data.map((service) => {
      if (!record(service) || typeof service.slug !== "string" || !service.slug.trim() || typeof service.name !== "string") throw unexpectedResponse();
      return { code: service.slug, name: service.name, status: null };
    });
  }

  async createOrder({ runId, serviceCode, signal }: { runId: string; serviceCode: string; signal?: AbortSignal }): Promise<Gmail94Lease> {
    if (!runId.trim() || !/^[a-z0-9_-]{1,100}$/i.test(serviceCode)) {
      throw new Gmail94Error("PROVIDER_INPUT_INVALID", "A run ID and valid Gmail94 service slug are required.");
    }
    const orderCreatedAt = new Date(this.#now()).toISOString();
    const payload = await this.#request("otp/create", { service: serviceCode }, signal);
    const data = payload.data;
    if (payload.success !== true || !record(data)
      || typeof data.order_id !== "string" || !data.order_id.trim()
      || typeof data.email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.email)) {
      throw unknownOrderOutcome();
    }
    return {
      provider: "gmail94", serviceCode, runId, orderId: data.order_id,
      email: data.email, orderCreatedAt, status: "waiting_code",
      lastSeenOtpCount: 0, usedOtpIndexes: []
    };
  }

  async waitForOtp({ lease, timeoutMs, signal }: { lease: Gmail94Lease; timeoutMs: number; signal?: AbortSignal }): Promise<{ lease: Gmail94Lease; receipt: OtpGmailOtpReceipt }> {
    signal?.throwIfAborted();
    if (lease.provider !== "gmail94" || !lease.runId || !lease.orderId || !lease.serviceCode || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new Gmail94Error("PROVIDER_INPUT_INVALID", "Invalid Gmail94 lease or OTP timeout.");
    }
    // The documented scalar OTP has no message ID, timestamp, or append-only index.
    // Never invent freshness metadata or reuse the first OTP for resend/MFA email verification.
    if (lease.lastSeenOtpCount > 0 || lease.usedOtpIndexes.length > 0) {
      throw new Gmail94Error("PROVIDER_NEW_OTP_UNSUPPORTED", "Gmail94 does not document message identity for subsequent OTPs. Resend or MFA email verification requires manual handling; the previous code will not be reused.");
    }
    const deadline = this.#now() + timeoutMs;
    while (this.#now() < deadline) {
      signal?.throwIfAborted();
      let delayMs = 4_000;
      try {
        const payload = await this.#request("otp/read", { order_id: lease.orderId, service: lease.serviceCode }, signal, Math.min(15_000, deadline - this.#now()));
        if (this.#now() >= deadline) break;
        if (payload.success !== true || !Object.hasOwn(payload, "otp")) throw unexpectedResponse();
        if (typeof payload.otp === "string" && /^\d{4,8}$/.test(payload.otp)) {
          const observedAt = new Date(this.#now()).toISOString();
          const updated: Gmail94Lease = { ...lease, status: "otp_available", lastSeenOtpCount: 1, usedOtpIndexes: [0] };
          return {
            lease: updated,
            receipt: { runId: lease.runId, orderId: lease.orderId, index: 0, code: payload.otp, receivedAt: null, observedAt }
          };
        }
        if (payload.otp !== null && payload.otp !== "") throw unexpectedResponse();
      } catch (error) {
        signal?.throwIfAborted();
        if (!(error instanceof Gmail94Error) || !error.retryable) throw error;
        delayMs = Math.max(delayMs, error.retryAfterMs);
      }
      await this.#sleep(Math.min(delayMs, Math.max(0, deadline - this.#now())), signal);
    }
    throw new Gmail94Error("OTP_TIMEOUT", "Timed out waiting for the first Gmail94 OTP. No replacement order was purchased.");
  }
}

export async function requireGmail94Client(projectRoot = process.cwd()): Promise<Gmail94Client> {
  const status = await resolveGmail94Key(projectRoot);
  return new Gmail94Client(status.key ?? "");
}

export async function listGmail94Services({ signal, projectRoot = process.cwd() }: { signal?: AbortSignal; projectRoot?: string } = {}): Promise<OtpGmailServiceListResult> {
  const status = await resolveGmail94Key(projectRoot);
  if (!status.key) return { configured: false, source: "none", services: [] };
  const services = await new Gmail94Client(status.key).listServices(signal);
  return { configured: true, source: status.source, services };
}
