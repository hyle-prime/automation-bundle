import { DEFAULT_PROXY_BATCH_SIZE } from "../core/autoCreateLimits.js";
import { createECDH, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { rankCliproxy } from "../core/manualCliproxyLatency.js";
import type { NoiLatencyResume } from "./noiLatencyStore.js";
import type { NativeBrowserPeer } from "./noiNativeGateway.js";

export interface NoiLatencyBridgeState {
  nativeCapacity?: { used: number; pending: number; limit: number; refusals: number; lastRefusalAt?: number };
  companion?: boolean;
  companionPhase?: string;
  running: boolean;
  enabled: boolean;
  needsSetup: boolean;
  presetPairId?: string;
  paused: boolean;
  saved: number;
  pairingUntil?: number;
  error?: "STORAGE" | "LISTEN";
  pending: { clientId: string; fingerprint: string }[];
  paired: number;
  queued: number;
  busy: boolean;
}
type Protocol = "http" | "socks5";
type Winner = { proxy: string; protocol: Protocol; ms: number; tested: number; failed: number };
type State = "queued" | "running" | "done" | "failed" | "canceled";
type Job = { id: string; region: string; protocol: Protocol; state: State; time: number; controller: AbortController; winner?: Winner };
type Peer = { origin: string; key: Buffer; fingerprint: string; created: number; paired: boolean; hello: string; clientHello: string;
  nonces: Map<string, number>; ids: Set<string>; job?: Job; lastAccepted: number; expires?: number; native?: true;
  nativeBrowser?: Readonly<NativeBrowserPeer> };
type WorkItem = { peer: Peer; job: Job };
type Body = Record<string, unknown>;
export type NoiNativeAdmission =
  | {ok:true; hello:string; fingerprint:string}
  | {ok:false; error:"BRIDGE_OFF"|"FORBIDDEN"|"INVALID_INPUT"|"PAIR_CONFLICT"|"PAIR_FULL"};

const host = "127.0.0.1";
const paths = new Set(["/v1/probe", "/v1/pair", "/v1/ready", "/v1/start", "/v1/status", "/v1/cancel", "/v1/revoke"]);
const corsHeaders = new Set(["content-type", "x-noi-client", "x-noi-nonce", "x-noi-time", "x-noi-mac"]);
const idPattern = /^[a-f0-9]{32}$/;
const codePattern = /^[a-f0-9]{12}$/;
const idOK = (id: unknown): id is string => typeof id === "string" && idPattern.test(id);
const validNativePid = (pid: number) => Number.isSafeInteger(pid) && pid > 0 && pid <= 2147483647;
const isActive = (job: Job | undefined) => job?.state === "queued" || job?.state === "running";
const sha = (data: string | Buffer) => createHash("sha256").update(data).digest();
const mac = (key: Buffer, text: string) => createHmac("sha256", key).update(text, "utf8").digest();
const same = (a: Buffer, b: Buffer) => a.length === b.length && timingSafeEqual(a, b);
const bodyShape = (data: Body, ...keys: string[]) => Object.keys(data).length === keys.length && keys.every(k => Object.hasOwn(data, k));
const failure = (error: string) => ({ ok: false, error });
const success = { ok: true };
const pairWindow = 120_000, peerLifetime = 7 * 24 * 3_600_000, jobLifetime = 300_000;
const maxQueue = 4, maxPeers = 16, maxBody = 1024;
const maxNativePeers = 32, nativeLifetime = 2 * 3_600_000, nativePendingLifetime = 45_000;
const nativeRoutes = new Set(["/v1/ready", "/v1/start", "/v1/status", "/v1/cancel", "/v1/revoke"]);

function exchange(origin:string, clientId:string, clientHello:string) {
  const ecdh = createECDH("prime256v1");
  const hello = ecdh.generateKeys().toString("hex");
  const shared = ecdh.computeSecret(Buffer.from(clientHello,"hex"));
  try {
    const transcript = Buffer.from("noi-rank-v1\n" + origin + "\n" + clientId + "\n" + clientHello + "\n" + hello,"ascii");
    const key = sha(Buffer.concat([shared, transcript]));
    return { hello,key,fingerprint:sha(key).toString("hex").slice(0,12) };
  } finally { shared.fill(0); }
}

function safeWinner(result: Awaited<ReturnType<typeof rankCliproxy>>, protocol: Protocol): Winner | undefined {
  const candidate = result.ranked[0];
  if (!candidate || !Number.isFinite(candidate.ms) || candidate.ms < 0 || candidate.ms > 10_000) return;
  const match = /^(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}):([1-9]\d{0,4})$/.exec(candidate.proxy);
  if (!match || Number(match[2]) > 65535) return;
  const octets = match[1].split(".");
  if (octets.some(x => Number(x) > 255 || String(Number(x)) !== x)) return;
  const [a,b,c] = octets.map(Number);
  if (a === 0 || a === 10 || a === 127 || a >= 224 || a === 100 && b >= 64 && b <= 127 ||
      a === 169 && b === 254 || a === 172 && b >= 16 && b <= 31 ||
      a === 192 && (b === 168 || b === 0 && (c === 0 || c === 2) || b === 88 && c === 99) ||
      a === 198 && (b === 18 || b === 19 || b === 51 && c === 100) ||
      a === 203 && b === 0 && c === 113) return;
  if (!Number.isInteger(result.tested) || result.tested < 1 || result.tested > 30
      || !Number.isInteger(result.failed) || result.failed < 0 || result.failed >= result.tested) return;
  return { proxy: candidate.proxy, protocol, ms: candidate.ms, tested: result.tested, failed: result.failed };
}

async function parseBody(req: IncomingMessage): Promise<{ raw: string; data: Body } | null> {
  if (req.headers["content-type"] !== "application/json" ||
      typeof req.headers["content-length"] === "string" && Number(req.headers["content-length"]) > maxBody) return null;
  let size = 0;
  const parts: Buffer[] = [];
  try {
    for await (const part of req) {
      const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part);
      size += chunk.length;
      if (size > maxBody) return null;
      parts.push(chunk);
    }
    const raw = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts));
    const data = JSON.parse(raw) as unknown;
    if (!data || typeof data !== "object" || Array.isArray(data)) return null;
    return { raw, data: data as Body };
  } catch { return null; }
}

export function createNoiLatencyBridge(rank: typeof rankCliproxy,
    test: { port?: 0; now?: () => number; cooldownMs?: number; presetPairId?: string;
      store?: { load(): NoiLatencyResume | null; write(value: NoiLatencyResume): void } } = {}) {
  const now = test.now ?? Date.now;
  const presetPairId = /^[a-p]{32}$/.test(test.presetPairId ?? "") ? test.presetPairId : undefined;
  const presetOrigin = presetPairId ? "chrome-extension://" + presetPairId : undefined;
  const pendingPaths = new Set(["/v1/probe", "/v1/pair", "/v1/ready", "/v1/revoke"]);
  const peers = new Map<string, Peer>();
  let nativeRefusals = 0, lastRefusalAt: number | undefined;
  const allowed = new Map<string, number>();
  let queue: WorkItem[] = [];
  let server: Server | undefined, starting: Promise<void> | undefined, stopping: Promise<void> | undefined;
  let enabled = false, restored = false, error: "STORAGE" | "LISTEN" | undefined;
  let epoch = "", temporaryTimer: ReturnType<typeof setTimeout> | undefined;
  const resumed = new Map<string, NoiLatencyResume["peers"][number]>();
  function save(nextEnabled: boolean, entries = [...resumed.values()]) {
    try { test.store?.write({enabled:nextEnabled, peers:entries}); error=undefined; }
    catch { error="STORAGE"; throw new Error("Không lưu được ghép nối an toàn."); }
  }
  function load() {
    if (restored) return;
    const previous = test.store?.load();
    // A new installation listens, but does not admit any Origin until
    // the operator opens a pairing window for an exact extension ID.
    enabled = previous?.enabled !== false;
    for (const row of previous?.peers ?? []) if (row.expires > now()) resumed.set(row.clientId,row);
    restored=true;
  }
  function trusted(row: NoiLatencyResume["peers"][number]): Peer {
    return { origin:row.origin, key:Buffer.from(row.key,"hex"), fingerprint:"", hello:"", clientHello:"",
      created:now(), paired:true, expires:row.expires, nonces:new Map(), ids:new Set(), lastAccepted:-Infinity };
  }
  function installPeers() {
    for (const row of resumed.values()) if (!peers.has(row.clientId)) peers.set(row.clientId,trusted(row));
  }
  let active: WorkItem | undefined, manual = false;
  const boundPort = () => {
    const address = server?.address();
    return address && typeof address !== "string" ? address.port : undefined;
  };

  function cancel(job: Job) {
    if (!isActive(job)) return;
    job.state = "canceled";
    job.time = now();
    job.controller.abort();
    queue = queue.filter(item => item.job !== job);
  }
  function drop(id: string, peer: Peer) {
    if (peer.job) cancel(peer.job);
    peers.delete(id);
    peer.key.fill(0);
  }
  function prune() {
    const t = now();
    for (const [id, peer] of peers) {
      if ((peer.native && !isPresetOrigin(peer.origin)) ||
          (peer.native || peer.paired ? (peer.expires ?? 0) <= t : t - peer.created >= pairWindow)) { drop(id, peer); continue; }
      const job = peer.job;
      if (!job || t - job.time < jobLifetime) continue;
      if (isActive(job)) cancel(job); else delete peer.job;
    }
    for (const [origin, expiry] of allowed) {
      if (expiry <= t) allowed.delete(origin);
    }
    for (const [id,row] of resumed) if (row.expires <= t) resumed.delete(id);
  }
  function status(): NoiLatencyBridgeState {
    prune();
    return {
      ...(presetPairId ? { nativeCapacity: {
        used: [...peers.values()].filter(p => p.native).length,
        pending: [...peers.values()].filter(p => p.native && !p.paired).length,
        limit: maxNativePeers, refusals: nativeRefusals,
        ...(lastRefusalAt !== undefined ? { lastRefusalAt } : {})
      } } : {}),
      running: !!server?.listening, enabled, saved:resumed.size, error,
      needsSetup: !!server?.listening && enabled && !presetPairId && resumed.size === 0 && allowed.size === 0,
      presetPairId,
      paused: restored && !enabled,
      pairingUntil: allowed.size ? Math.max(...allowed.values()) : undefined,
      pending: [...peers].filter(([,p]) => !p.native && !p.paired).map(([clientId,p]) => ({ clientId, fingerprint:p.fingerprint })),
      paired: [...peers.values()].filter(p => p.paired).length,
      queued: queue.length, busy: !!active || manual
    };
  }

  function done(job: Job) {
    if (job.state === "queued") return { ok: true, state: job.state, position: queue.findIndex(item => item.job === job) + 1 };
    if (job.state === "done") return { ok: true, state: job.state, winner: job.winner };
    return { ok: true, state: job.state };
  }

  function pump() {
    prune();
    if (!server?.listening || stopping || active || manual || !queue.length) return;
    // Keep the original peer through settlement, even if cancellation drops
    // its session and a replacement is admitted under the same client ID.
    active = queue.shift()!;
    const { job } = active;
    job.state = "running";
    job.time = now();
    const cutoff = setTimeout(() => cancel(job), 75_000);
    cutoff.unref();
    void (async () => {
      try {
        const data = await rank({ region:job.region, protocol:job.protocol, quantity: DEFAULT_PROXY_BATCH_SIZE, duration: 10, runId:job.id },
          { signal:job.controller.signal });
        if (job.state === "running") {
          job.winner = safeWinner(data, job.protocol);
          job.state = job.winner ? "done" : "failed";
          job.time = now();
        }
      } catch {
        if (job.state === "running") { job.state = "failed"; job.time = now(); }
      } finally {
        clearTimeout(cutoff);
        active = undefined;
        pump();
      }
    })();
  }

  const send = (res: ServerResponse, value: unknown, signing?: { key:Buffer; path:string; nonce:string; stamp:string }, status = 200) => {
    if (res.destroyed || res.writableEnded) return;
    const raw = JSON.stringify(value);
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (signing) res.setHeader("X-Noi-Mac", mac(signing.key,
      "response\n" + signing.path + "\n" + signing.nonce + "\n" + signing.stamp + "\n" + raw).toString("hex"));
    res.writeHead(status);
    res.end(raw);
  };

  function doPair(origin: string, data: Body) {
    if (!isAllowedOrigin(origin,"/v1/pair")) {
      return failure("PAIR_CLOSED");
    }
    if (!bodyShape(data,"clientId","hello") || !idOK(data.clientId)
        || typeof data.hello !== "string" || !/^04[a-f0-9]{128}$/.test(data.hello)) return failure("INVALID_INPUT");
    if (resumed.has(data.clientId) && !peers.has(data.clientId)) return failure("PAIR_CONFLICT");
    const current = peers.get(data.clientId);
    if (current) {
      if (current.native || current.origin !== origin || current.clientHello !== data.hello || current.paired) return failure("PAIR_CONFLICT");
      return { ok:true, hello:current.hello, fingerprint:current.fingerprint };
    }
    if (new Set([...peers].filter(([,peer])=>!peer.native).map(([id])=>id).concat([...resumed.keys()])).size >= maxPeers ||
        [...peers.values()].filter(row => !row.native && !row.paired && row.origin === origin).length >= 4) return failure("PAIR_FULL");
    try {
      const {hello,key,fingerprint}=exchange(origin,data.clientId,data.hello);
      peers.set(data.clientId, { origin, key, fingerprint, created:now(), paired:false, hello,
        clientHello:data.hello, nonces:new Map(), ids:new Set(), lastAccepted:-Infinity });
      return { ok:true, hello, fingerprint };
    } catch { return failure("INVALID_INPUT"); }
  }

  function isPresetOrigin(origin: string) {
    return typeof presetPairId === "string" && /^[a-p]{32}$/.test(presetPairId)
      && origin === "chrome-extension://" + presetPairId;
  }

  // Called only by the app's independently verified native host IPC. No
  // HTTP or renderer IPC handler reaches this capability.
  function admitNative(input: unknown): NoiNativeAdmission {
    prune();
    if (!server?.listening || stopping || !epoch || !enabled) return {ok:false,error:"BRIDGE_OFF"};
    if (!input || typeof input !== "object" || Array.isArray(input) || !bodyShape(input as Body,"origin","clientId","hello")) {
      return {ok:false,error:"INVALID_INPUT"};
    }
    const {origin,clientId,hello:clientHello}=input as Body;
    if (typeof origin !== "string" || !isPresetOrigin(origin)) return {ok:false,error:"FORBIDDEN"};
    if (!idOK(clientId) || typeof clientHello !== "string" || !/^04[a-f0-9]{128}$/.test(clientHello)) {
      return {ok:false,error:"INVALID_INPUT"};
    }
    if (peers.has(clientId) || resumed.has(clientId)) return {ok:false,error:"PAIR_CONFLICT"};
    if ([...peers.values()].filter(peer=>peer.native).length >= maxNativePeers) {
      nativeRefusals++;
      lastRefusalAt = now();
      return {ok:false,error:"PAIR_FULL"};
    }
    try {
      const {hello,key,fingerprint}=exchange(origin,clientId,clientHello);
      const created=now();
      peers.set(clientId,{origin,key,fingerprint,created,paired:false,hello,clientHello,native:true,
        expires:created+nativePendingLifetime,nonces:new Map(),ids:new Set(),lastAccepted:-Infinity});
      return {ok:true,hello,fingerprint};
    } catch { return {ok:false,error:"INVALID_INPUT"}; }
  }

  type NativeInput = {origin:string;clientId:string;hello:string};
  type PendingAdmission = {ok:true;hello:string;fingerprint:string} | {ok:false;error:string};
  function matchingPendingNative(input:NativeInput, admission:PendingAdmission) {
    const p=peers.get(input.clientId);
    if(!admission.ok || !p?.native || p.paired || p.origin!==input.origin ||
       p.clientHello!==input.hello || p.hello!==admission.hello ||
       p.fingerprint!==admission.fingerprint)return undefined;
    return p;
  }
  function isPendingNative(input:NativeInput, admission:PendingAdmission) {
    const pending=matchingPendingNative(input,admission);
    return !!pending && !!server?.listening && !stopping && !!epoch && enabled &&
      isPresetOrigin(input.origin) && (pending.expires??0)>now();
  }
  function releasePendingNative(input:NativeInput, admission:PendingAdmission) {
    const pending=matchingPendingNative(input,admission);
    if(pending)drop(input.clientId,pending);
  }

  // Private native-host lifecycle capability. The authenticated broker and
  // independent OS observer must establish that this browser incarnation
  // ended. Never expose this through HTTP, renderer IPC or profile identifiers.
  // Both hellos identify one admission, so an old callback cannot remove a
  // replacement peer even if it reuses the same client ID.
  function releaseNativeSession(input:NativeInput, admission:PendingAdmission):boolean {
    const peer=peers.get(input.clientId);
    if(!admission.ok || !peer?.native || peer.origin!==input.origin ||
       peer.clientHello!==input.hello || peer.hello!==admission.hello ||
       peer.fingerprint!==admission.fingerprint)return false;
    drop(input.clientId,peer);
    pump();
    return true;
  }
  function isCurrentNativeSession(input:NativeInput, admission:PendingAdmission):boolean {
    const peer=peers.get(input.clientId);
    return admission.ok && peer?.native===true && peer.origin===input.origin &&
      peer.clientHello===input.hello && peer.hello===admission.hello &&
      peer.fingerprint===admission.fingerprint && (peer.expires??0)>now();
  }

  // In-memory lifecycle evidence from the trusted broker only. This binding
  // grants no authority to pair, dispatch, or revoke a session.
  function bindNativeBrowser(input: NativeInput, admission: PendingAdmission, browser: NativeBrowserPeer): boolean {
    if (!browser || !isCurrentNativeSession(input, admission)) return false;
    const { pid, created } = browser;
    if (!validNativePid(pid) || typeof created !== "string" || !/^[1-9][0-9]{0,18}$/.test(created) ||
        BigInt(created) > 9223372036854775807n) return false;
    const peer = peers.get(input.clientId)!;
    if (peer.nativeBrowser) return peer.nativeBrowser.pid === pid && peer.nativeBrowser.created === created;
    peer.nativeBrowser = { pid, created };
    return true;
  }

  function isNativePidDrained(pid: number | null): boolean {
    if (pid !== null && !validNativePid(pid)) return false;
    const blocks = (peer: Peer) => peer.native && (pid === null || !peer.nativeBrowser || peer.nativeBrowser.pid === pid);
    // Observation must not prune peers, cancel jobs or start the queue.
    const time = now();
    for (const peer of peers.values()) {
      if (blocks(peer) && !(peer.expires !== undefined && peer.expires <= time)) return false;
    }
    if (active && blocks(active.peer)) return false;
    return !queue.some(item => blocks(item.peer));
  }

  function isAllowedOrigin(origin: string, path: string) {
    return (allowed.get(origin) ?? 0) > now() || enabled && (
      origin === presetOrigin && pendingPaths.has(path) ||
      [...resumed.values()].some(row => row.origin === origin && row.expires > now())
    );
  }

  function permitsOrigin(req: IncomingMessage, origin:string, path:string) {
    const id=req.headers["x-noi-client"];
    const peer=idOK(id) ? peers.get(id) : undefined;
    const nativeEligible=enabled && nativeRoutes.has(path) && isPresetOrigin(origin);
    if (peer?.native) return nativeEligible && peer.origin === origin;
    if (isAllowedOrigin(origin,path)) return true;
    // Preflight does not carry the client's headers. Only enable CORS for a
    // native operation when this exact Origin has an active native peer.
    return nativeEligible && req.method === "OPTIONS"
      && [...peers.values()].some(value=>value.native && value.origin === origin);
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    prune();
    const origin = req.headers.origin, path = req.url;
    const requestEpoch = epoch;
    if (!server?.listening || stopping || !requestEpoch ||
        req.socket.remoteAddress !== host || req.headers.host !== host + ":" + boundPort() ||
        typeof origin !== "string" || !path || !paths.has(path) ||
        !permitsOrigin(req,origin,path)) {
      send(res, failure("FORBIDDEN"), undefined, 403); return;
    }
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Expose-Headers", "X-Noi-Mac");
    if (req.method === "OPTIONS") {
      const requested = String(req.headers["access-control-request-headers"] ?? "");
      if (req.headers["access-control-request-method"] !== "POST"
          || requested.split(",").filter(x => x.trim()).some(x => !corsHeaders.has(x.trim().toLowerCase()))) {
        send(res, failure("FORBIDDEN"), undefined, 403); return;
      }
      res.setHeader("Access-Control-Allow-Methods","POST");
      res.setHeader("Access-Control-Allow-Headers",[...corsHeaders].join(", "));
      if (req.headers["access-control-request-private-network"] === "true") res.setHeader("Access-Control-Allow-Private-Network","true");
      res.writeHead(204); res.end(); return;
    }
    if (req.method !== "POST") { send(res, failure("FORBIDDEN"), undefined, 405); return; }
    const id = req.headers["x-noi-client"], nonce = req.headers["x-noi-nonce"],
      stamp = req.headers["x-noi-time"], signature = req.headers["x-noi-mac"];
    const peer = idOK(id) ? peers.get(id) : undefined;
    if (path !== "/v1/pair" && path !== "/v1/probe" && (!peer || peer.origin !== origin || !idOK(id) || !idOK(nonce)
        || typeof stamp !== "string" || !/^\d{13}$/.test(stamp) || Math.abs(now()-Number(stamp)) > 30_000
        || typeof signature !== "string" || !/^[a-f0-9]{64}$/.test(signature))) {
      send(res, failure("FORBIDDEN"), undefined, 403); return;
    }
    const parsed = await parseBody(req);
    prune();
    if (!permitsOrigin(req,origin,path)) {
      res.removeHeader("Access-Control-Allow-Origin");
      res.removeHeader("Access-Control-Expose-Headers");
      send(res, failure("FORBIDDEN"), undefined, 403); return;
    }
    if (!parsed || stopping || !server?.listening || requestEpoch !== epoch) {
      send(res, failure("INVALID_INPUT"), undefined, 400); return;
    }
    const { raw, data } = parsed;
    if (path === "/v1/probe") { send(res,bodyShape(data) ? {ok:true,ready:true} : failure("INVALID_INPUT")); return; }
    if (path === "/v1/pair") { send(res, doPair(origin,data)); return; }
    if (!peer || !idOK(id) || peers.get(id) !== peer || !idOK(nonce) || typeof stamp !== "string"
        || Math.abs(now()-Number(stamp)) > 30_000 || typeof signature !== "string" || !same(Buffer.from(signature,"hex"),
          mac(peer.key, "request\n" + path + "\n" + nonce + "\n" + stamp + "\n" + raw))) {
      send(res, failure("FORBIDDEN"), undefined, 403); return;
    }
    const respond = (value: unknown) => send(res,value,{key:peer.key,path,nonce,stamp});
    for (const [n,t] of peer.nonces) if (t < now() - 30_000) peer.nonces.delete(n);
    if (peer.nonces.has(nonce)) { respond(failure("REPLAY")); return; }
    if (peer.nonces.size >= 256) { respond(failure("RATE_LIMIT")); return; }
    peer.nonces.set(nonce, Number(stamp));
    if (path === "/v1/ready") {
      if (!bodyShape(data)) { respond(failure("INVALID_INPUT")); return; }
      if (peer.native && !peer.paired) {
        if (!enabled || !isPresetOrigin(origin)) { respond(failure("NOT_PAIRED")); return; }
        peer.paired=true;
        peer.expires=now()+nativeLifetime;
      }
      respond({ok:true,paired:peer.paired,epoch:requestEpoch}); return;
    }
    if (path === "/v1/revoke") {
      if (!bodyShape(data,"epoch")) { respond(failure("INVALID_INPUT")); return; }
      if (data.epoch !== requestEpoch) { respond(failure("SESSION_RESTARTED")); return; }
      if (peer.paired && !peer.native) {
        if (!enabled) { respond(failure("NOT_PAIRED")); return; }
        try { save(enabled,[...resumed.values()].filter(row => row.clientId !== id)); }
        catch { respond(failure("STORAGE")); return; }
        resumed.delete(id);
      }
      respond(success); drop(id,peer); pump(); return;
    }
    if (!peer.paired || !enabled) { respond(failure("NOT_PAIRED")); return; }
    if (data.epoch !== requestEpoch) { respond(failure("SESSION_RESTARTED")); return; }
    if (!idOK(data.id)) { respond(failure("INVALID_INPUT")); return; }
    const job = peer.job;
    if (path === "/v1/start") {
      if (!bodyShape(data,"id","region","protocol","epoch") || typeof data.region !== "string"
          || !/^(Rand|[a-z]{2})$/i.test(data.region) || (data.protocol !== "http" && data.protocol !== "socks5")) {
        respond(failure("INVALID_INPUT")); return;
      }
      const region = data.region.toLowerCase() === "rand" ? "Rand" : data.region.toUpperCase();
      if (job?.id === data.id) { respond(job.region === region && job.protocol === data.protocol ? done(job) : failure("CONFLICT")); return; }
      if (peer.ids.has(data.id)) { respond(failure("EXPIRED_JOB")); return; }
      if (isActive(job)) { respond(failure("BUSY")); return; }
      if (peer.ids.size >= 64) { respond(failure("SESSION_LIMIT")); return; }
      if (queue.length >= maxQueue) { respond(failure("QUEUE_FULL")); return; }
      if (now() - peer.lastAccepted < (test.cooldownMs ?? 15_000)) { respond(failure("RATE_LIMIT")); return; }
      const next: Job = { id:data.id, protocol:data.protocol, region, time:now(), state:"queued", controller:new AbortController() };
      peer.lastAccepted=now(); peer.ids.add(next.id); peer.job=next; queue.push({peer,job:next});
      pump(); respond(done(next)); return;
    }
    if (!bodyShape(data,"id","epoch")) { respond(failure("INVALID_INPUT")); return; }
    if (!job || job.id !== data.id) { respond(failure("UNKNOWN_JOB")); return; }
    if (path === "/v1/cancel") { cancel(job); pump(); }
    respond(done(job));
  }

  async function bind() {
    if (stopping) await stopping;
    if (server) { if (starting) await starting; return; }
    const next = createServer({ requestTimeout:5000, headersTimeout:4000, keepAliveTimeout:1000, maxHeaderSize:4096 },
      (req,res) => { void handle(req,res).catch(() => send(res,failure("BRIDGE_ERROR"),undefined,500)); });
    next.maxConnections=24;
    next.setTimeout(5000, socket => socket.destroy());
    epoch=randomBytes(16).toString("hex");
    server=next;
    starting=new Promise<void>((resolve,reject) => {
      next.once("error", reject);
      next.listen(test.port ?? 18479,host,() => {
        next.removeListener("error",reject);
        next.on("error",() => { error="LISTEN"; void close(); });
        resolve();
      });
    });
    try { await starting; }
    catch {
      if (server === next) { server=undefined; epoch=""; }
      error="LISTEN";
      throw new Error("Không mở được kết nối Nối trên máy này.");
    }
    finally { starting=undefined; }
    error=undefined;
  }
  // IPC registration calls this only after Electron is ready. No pairing window
  // is opened here and no old job or replay metadata is instantiated.
  async function restore() {
    try { load(); }
    catch { error="STORAGE"; return status(); }
    if (enabled) {
      try { await bind(); if (enabled && server?.listening) installPeers(); }
      catch { /* status reports an occupied or unavailable listener */ }
    }
    return status();
  }
  async function enable() {
    try { load(); }
    catch { error="STORAGE"; return status(); }
    prune();
    try {
      await bind();
      if (!enabled) { save(true); enabled=true; }
      installPeers();
    } catch {
      if (error === "STORAGE") await close();
    }
    return status();
  }
  async function start(extensionId:string) {
    if (!/^[a-p]{32}$/.test(extensionId)) throw new Error("ID tiện ích không hợp lệ.");
    try { load(); }
    catch { error="STORAGE"; return status(); }
    prune();
    try { await bind(); }
    catch { return status(); }
    const origin = "chrome-extension://" + extensionId;
    if (allowed.size >= maxPeers && !allowed.has(origin)) throw new Error("Phiên đã đủ cặp ghép.");
    if (!enabled) {
      if (temporaryTimer) clearTimeout(temporaryTimer);
      temporaryTimer=setTimeout(() => { if (!enabled) void close(); },pairWindow);
      temporaryTimer.unref();
    }
    allowed.set(origin, now() + pairWindow);
    return status();
  }
  function approve(clientId:string, fingerprint:string) {
    prune();
    const peer=idOK(clientId) ? peers.get(clientId) : undefined;
    if (!server?.listening || !peer || peer.native || peer.paired || !codePattern.test(fingerprint)
        || !same(Buffer.from(peer.fingerprint,"hex"), Buffer.from(fingerprint,"hex"))) throw new Error("Mã ghép nối không còn hiệu lực.");
    const approved={origin:peer.origin,clientId,key:peer.key.toString("hex"),expires:now()+peerLifetime};
    try { save(true,[...resumed.values(),approved]); } catch { return status(); }
    resumed.set(clientId,approved);
    peer.expires=approved.expires; peer.paired=true;
    enabled=true;
    if (temporaryTimer) clearTimeout(temporaryTimer);
    installPeers();
    return status();
  }
  async function close() {
    if (stopping) return stopping;
    if (starting) { await starting.catch(() => {}); if (stopping) return stopping; }
    const previous=server;
    server=undefined; epoch="";
    if (temporaryTimer) clearTimeout(temporaryTimer);
    for (const [id,peer] of peers) drop(id,peer);
    queue=[]; allowed.clear();
    if (!previous?.listening) return;
    stopping=new Promise<void>(resolve => {
      previous.close(() => resolve());
      previous.closeAllConnections();
    }).finally(() => { stopping=undefined; });
    await stopping;
  }
  async function stop() {
    // Close immediately even if the opt-out cannot be committed to disk.
    // Return STORAGE to the visible UI rather than claiming a durable opt-out.
    try {
      load();
      save(false);
    } catch { error="STORAGE"; }
    enabled=false;
    await close();
    return status();
  }
  async function runManual<T>(fn:()=>Promise<T>): Promise<T> {
    prune();
    if (active || manual || queue.length) throw new Error("Đang có lượt đo CliProxy. Hãy đợi hoàn tất.");
    manual=true;
    try { return await fn(); } finally { manual=false; pump(); }
  }
  return {start,status,approve,stop,enable,restore,close,runManual,boundPort,admitNative,isPendingNative,releasePendingNative,
    releaseNativeSession,isCurrentNativeSession,bindNativeBrowser,isNativePidDrained};
}
