import { chromium, type Browser, type BrowserContext, type Worker } from "playwright";
import { randomUUID } from "node:crypto";
import type { CreatedProfileSummary } from "./chatgptLoginTypes.js";
import type { NoiBoundChannel, NoiOwner, NoiPipelineAdapter, NoiProfile } from "./autoCreateNoiPipeline.js";

const HELPER_ID = "mkgohmbhiedjbkcaakpmfkpoffonapeb";
const NOI_EXTENSION_ID = "oelcilnmihgpeihnmngcabdaolmcfdpj";
const REQUEST_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const PROFILE_RE = /^[a-f0-9]{24}$/;

type NoiResult = {
  code?: string; state?: string; acceptance?: string; ok?: boolean; requestId?: string;
  historical?: boolean; proxy?: string; scheme?: string; ms?: number; tested?: number; failed?: number;
};
type CdpProfile = NoiProfile & CreatedProfileSummary & { cdpPort: number };

export type NoiAppliedReceipt = {
  requestId: string; proxy: string; scheme: "http" | "socks5";
  ms: number; tested: number; failed: number;
};

export type NoiRouteReadback = {
  incognitoSpecific?: boolean; levelOfControl?: string;
  value?: { mode?: string; rules?: { singleProxy?: { scheme?: string; host?: string; port?: number }; bypassList?: unknown[] } };
};

function cdpPort(profile: NoiProfile): number | undefined {
  const port = (profile as NoiProfile & { cdpPort?: unknown }).cdpPort;
  return Number.isInteger(port) && Number(port) > 0 && Number(port) <= 65535 ? Number(port) : undefined;
}

function validProfile(profile: NoiProfile): boolean {
  return PROFILE_RE.test(profile.profileId) && typeof profile.name === "string" && !!profile.name && !!cdpPort(profile);
}

function asCdpProfile(profile: CreatedProfileSummary): CdpProfile | undefined {
  const profileId = profile.profileId;
  const name = profile.name;
  const port = (profile as CreatedProfileSummary & { cdpPort?: unknown }).cdpPort;
  if (typeof profileId !== "string" || typeof name !== "string" || !PROFILE_RE.test(profileId)
    || !Number.isInteger(port) || Number(port) <= 0 || Number(port) > 65535) return undefined;
  return { ...profile, profileId, name, cdpPort: Number(port) } as CdpProfile;
}

function validProxy(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = /^(?:\d{1,3}\.){3}\d{1,3}:[1-9]\d{0,4}$/.exec(value);
  if (!match) return false;
  const [host, port] = value.split(":");
  return host.split(".").every((part) => Number(part) <= 255) && Number(port) <= 65535;
}

function appliedReceipt(value: NoiResult, requestId: string): NoiAppliedReceipt | undefined {
  if (value.code !== "APPLIED" || value.acceptance !== "ACCEPTED" || value.ok !== true
    || value.historical === true || value.requestId !== requestId || !validProxy(value.proxy)
    || (value.scheme !== "http" && value.scheme !== "socks5")
    || !Number.isFinite(value.ms) || (value.ms ?? -1) < 0
    || !Number.isInteger(value.tested) || (value.tested ?? 0) < 1
    || !Number.isInteger(value.failed) || (value.failed ?? -1) < 0
    || (value.failed ?? 0) >= (value.tested ?? 1)) return undefined;
  return { requestId, proxy: value.proxy as string, scheme: value.scheme as "http" | "socks5", ms: value.ms!,
    tested: value.tested!, failed: value.failed! };
}

export function routeMatchesNoiReceipt(route: NoiRouteReadback, receipt: NoiAppliedReceipt): boolean {
  const server = route.value?.rules?.singleProxy;
  const [host, portText] = receipt.proxy.split(":");
  return route.incognitoSpecific !== true
    && route.levelOfControl === "controlled_by_this_extension"
    && route.value?.mode === "fixed_servers"
    && !!server && server.scheme === receipt.scheme && server.host === host && server.port === Number(portText)
    && (!route.value.rules?.bypassList || route.value.rules.bypassList.length === 0);
}

async function waitExtensionWorker(context: BrowserContext, extensionId: string,
  signal: AbortSignal, timeoutMs = 12_000): Promise<Worker> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    signal.throwIfAborted();
    const worker = context.serviceWorkers().find((candidate) => candidate.url().startsWith(`chrome-extension://${extensionId}/`));
    if (worker) return worker;
    if (Date.now() >= deadline) throw new Error("Nối extension service worker is unavailable.");
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, 100);
      const abort = () => { clearTimeout(timer); reject(signal.reason ?? new Error("Nối CDP aborted.")); };
      signal.addEventListener("abort", abort, { once: true });
      timer.unref?.();
    });
  }
}

async function withExtensionWorker<T>(profile: NoiProfile, signal: AbortSignal, extensionId: string,
  callback: (worker: Worker) => Promise<T>): Promise<T> {
  if (!validProfile(profile)) throw new Error("Nối profile CDP binding is incomplete.");
  let browser: Browser | undefined;
  try {
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort(profile)}`, { timeout: 8_000 });
    signal.throwIfAborted();
    const context = browser.contexts()[0];
    if (!context) throw new Error("Nối profile CDP context is unavailable.");
    return await callback(await waitExtensionWorker(context, extensionId, signal));
  } finally {
    await browser?.close().catch(() => undefined);
  }
}

async function callNoi(profile: NoiProfile, requestId: string, action: "request" | "status",
  signal: AbortSignal): Promise<NoiResult> {
  if (!REQUEST_RE.test(requestId)) return { code: "INVALID_INPUT", acceptance: "NOT_SENT" };
  return withExtensionWorker(profile, signal, HELPER_ID, (worker) => worker.evaluate(async ({ requestId, action }) => {
    const api = (globalThis as typeof globalThis & {
      NoiProxy?: { requestProxy?: (input: { region: string; protocol: string; requestId: string }) => Promise<NoiResult>;
        getRequestStatus?: (requestId: string) => Promise<NoiResult> };
    }).NoiProxy;
    if (!api) return { code: "APP_NOT_READY", acceptance: "NOT_SENT" };
    if (action === "request" && api.requestProxy) return await api.requestProxy({ region: "TH", protocol: "socks5", requestId });
    if (action === "status" && api.getRequestStatus) return await api.getRequestStatus(requestId);
    return { code: "UNAVAILABLE", acceptance: "NOT_SENT" };
  }, { requestId, action }));
}

async function readNoiRoute(profile: NoiProfile, signal: AbortSignal): Promise<NoiRouteReadback | null> {
  return withExtensionWorker(profile, signal, NOI_EXTENSION_ID, (worker) => worker.evaluate(async () => {
    const chromeApi = (globalThis as typeof globalThis & {
      chrome?: { proxy?: { settings?: { get?: (details: { incognito: boolean }) => Promise<NoiRouteReadback> } } };
    }).chrome;
    const get = chromeApi?.proxy?.settings?.get;
    if (typeof get !== "function") return null;
    try { return await get({ incognito: false }); } catch { return null; }
  }));
}

type NoiObservation = { outcome: "APPLIED" | "PENDING" | "UNKNOWN" | "REJECTED"; receipt?: NoiAppliedReceipt };

function observeResult(value: NoiResult, requestId: string): NoiObservation {
  const receipt = appliedReceipt(value, requestId);
  if (receipt) return { outcome: "APPLIED", receipt };
  if (value.code === "PENDING" || ["starting", "queued", "running", "applying"].includes(String(value.state))) return { outcome: "PENDING" };
  if (["APP_NOT_READY", "NOT_PAIRED", "BUSY", "QUEUE_FULL", "RATE_LIMIT", "SESSION_LIMIT"].includes(String(value.code))) {
    return { outcome: "REJECTED" };
  }
  return { outcome: "UNKNOWN" };
}

function sameOwner(left: NoiOwner, right: NoiOwner): boolean {
  return left.operationId === right.operationId && left.generation === right.generation && left.slot === right.slot;
}

function channel(): NoiBoundChannel {
  const claim = { nonce: randomUUID().replace(/-/g, "").slice(0, 48), attemptId: randomUUID().replace(/-/g, "").slice(0, 48), tabId: 0, documentId: "cdp-extension-worker" };
  return { ownerRevision: 1, claim, helperSession: { clientId: "cdp-loopback", hello: "cdp-loopback" },
    command: async () => "UNKNOWN" };
}

export interface NoiCdpProxyBridge {
  forOwner(owner: NoiOwner): {
    operations: Omit<NoiPipelineAdapter, "persist" | "canDispatch" | "createDirect">;
    persistCreateIntent(name: string, signal: AbortSignal): Promise<boolean>;
    registerProfile(profile: CreatedProfileSummary, signal: AbortSignal): Promise<boolean>;
    verifyStarted(profile: CreatedProfileSummary, signal: AbortSignal): Promise<boolean>;
    verifyNetwork(profile: CreatedProfileSummary, attemptId: string): Promise<boolean>;
    verifyBootstrap(profile: CreatedProfileSummary, claim: { tabId: number; documentId: string; bootstrapAttemptId: string }): Promise<boolean>;
    observeBootstrap(profile: CreatedProfileSummary, nonce: string, claim: { tabId: number; documentId: string; bootstrapAttemptId: string }): Promise<void>;
  };
}

/**
 * Profile-bound adapter using the already running profile's loopback CDP
 * endpoint. A fresh, request-correlated receipt and a readback from the
 * profile's Nối worker are both required before credentials can be released.
 */
export function createNoiCdpProxyBridge(): NoiCdpProxyBridge {
  return {
    forOwner(owner) {
      const boundOwner = structuredClone(owner);
      let registered: CdpProfile | undefined;
      let activeRequestId: string | undefined;
      let freshReceipt: NoiAppliedReceipt | undefined;
      let verifiedRequestId: string | undefined;
      const matchesRegistered = (profile: NoiProfile) => !!registered && registered.profileId === profile.profileId
        && registered.name === profile.name && cdpPort(registered) === cdpPort(profile) && validProfile(profile);
      const matchesRegisteredSummary = (profile: CreatedProfileSummary) => !!registered
        && registered.profileId === profile.profileId && registered.name === profile.name;
      const record = async (profile: NoiProfile, requestId: string, action: "request" | "status", signal: AbortSignal): Promise<NoiObservation> => {
        if (!matchesRegistered(profile) || activeRequestId && activeRequestId !== requestId) return { outcome: "UNKNOWN" };
        if (action === "request") { activeRequestId = requestId; freshReceipt = undefined; verifiedRequestId = undefined; }
        // A freshly started profile may expose the helper worker before the
        // paired Nối worker has finished its native readiness handshake. That
        // is a safe pre-dispatch condition, so wait briefly instead of
        // abandoning the profile with no proxy and no login.
        for (let attempt = 0; attempt < 30; attempt += 1) {
          const raw = await callNoi(registered!, requestId, action, signal);
          const observation = observeResult(raw, requestId);
          if (observation.outcome !== "REJECTED"
            || !["APP_NOT_READY", "NOT_PAIRED"].includes(String(raw.code))) {
            if (observation.outcome === "APPLIED" && observation.receipt) freshReceipt = observation.receipt;
            return observation;
          }
          if (attempt < 29) await new Promise<void>((resolve) => setTimeout(resolve, 1_000));
        }
        return { outcome: "REJECTED" };
      };
      const verifyRoute = async (profile: NoiProfile, receipt: NoiAppliedReceipt, signal: AbortSignal) =>
        routeMatchesNoiReceipt(await readNoiRoute(profile, signal).catch(() => null) ?? {}, receipt);
      const operations: Omit<NoiPipelineAdapter, "persist" | "canDispatch" | "createDirect"> = {
        async withBoundOwner<T>(candidateOwner: NoiOwner, profile: NoiProfile, signal: AbortSignal,
          callback: (scopeSignal: AbortSignal, boundChannel: NoiBoundChannel) => Promise<T>) {
          signal.throwIfAborted();
          if (!sameOwner(boundOwner, candidateOwner) || !matchesRegistered(profile)) return undefined;
          return callback(signal, channel());
        },
        async bindProfile(candidateOwner: NoiOwner, profile: NoiProfile, signal: AbortSignal) {
          signal.throwIfAborted();
          return sameOwner(boundOwner, candidateOwner) && matchesRegistered(profile);
        },
        async requestProxy(candidateOwner: NoiOwner, profile: NoiProfile, requestId: string, signal: AbortSignal) {
          if (!sameOwner(boundOwner, candidateOwner)) return "UNKNOWN";
          return (await record(profile, requestId, "request", signal)).outcome;
        },
        async readProxyStatus(candidateOwner: NoiOwner, profile: NoiProfile, requestId: string, signal: AbortSignal) {
          if (!sameOwner(boundOwner, candidateOwner)) return "UNKNOWN";
          return (await record(profile, requestId, "status", signal)).outcome;
        },
        async verifyConnectivity(candidateOwner: NoiOwner, profile: NoiProfile, requestId: string, signal: AbortSignal) {
          if (!sameOwner(boundOwner, candidateOwner) || !matchesRegistered(profile)
            || activeRequestId !== requestId || freshReceipt?.requestId !== requestId) return false;
          const passed = await verifyRoute(registered!, freshReceipt!, signal);
          verifiedRequestId = passed ? requestId : undefined;
          return passed;
        },
        async beginLogin(candidateOwner: NoiOwner, profile: NoiProfile, signal: AbortSignal) {
          signal.throwIfAborted();
          return sameOwner(boundOwner, candidateOwner) && matchesRegistered(profile)
            && !!activeRequestId && verifiedRequestId === activeRequestId;
        }
      };
      return {
        operations,
        async persistCreateIntent(name, signal) { signal.throwIfAborted(); return typeof name === "string" && name.length > 0; },
        async registerProfile(profile, signal) {
          signal.throwIfAborted();
          const candidate = asCdpProfile(profile);
          if (!candidate || !validProfile(candidate)) return false;
          if (registered && (registered.profileId !== candidate.profileId || registered.name !== candidate.name
            || registered.cdpPort !== candidate.cdpPort)) return false;
          registered = structuredClone(candidate);
          return true;
        },
        async verifyStarted(profile, signal) {
          signal.throwIfAborted();
          const candidate = asCdpProfile(profile);
          return !!candidate && matchesRegistered(candidate);
        },
        async verifyNetwork(profile, attemptId) {
          if (!registered || !matchesRegisteredSummary(profile) || !REQUEST_RE.test(attemptId)
            || !freshReceipt || !activeRequestId || freshReceipt.requestId !== activeRequestId
            || verifiedRequestId !== activeRequestId) return false;
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(new Error("Nối route verification timed out.")), 8_000);
          try { return await verifyRoute(registered, freshReceipt, controller.signal); }
          finally { clearTimeout(timer); }
        },
        async verifyBootstrap(profile, claim) {
          return matchesRegisteredSummary(profile)
            && Number.isInteger(claim.tabId) && claim.tabId >= 0 && typeof claim.documentId === "string" && claim.documentId.length > 0
            && typeof claim.bootstrapAttemptId === "string" && claim.bootstrapAttemptId.length > 0
            && (!profile.bootstrapAttemptId || claim.bootstrapAttemptId === profile.bootstrapAttemptId);
        },
        async observeBootstrap(_profile, _nonce, _claim) { /* Presence is only a wake signal. */ }
      };
    }
  };
}
