import { DEFAULT_PROXY_BATCH_SIZE } from "./autoCreateLimits.js";
import type { AutoCreateProxyProvider, AutoCreateProxyRuntime, AutoCreateProxySource } from "./autoCreateTypes.js";

export interface AutoCreateProxyCandidate {
  endpoint: string;
  provider: AutoCreateProxyProvider;
}

export interface AutoCreateProxyPoolDependencies {
  fetchCandidates(quantity: number, signal?: AbortSignal, options?: {
    source: AutoCreateProxySource;
    trustSourceApiUrl: string;
    protocol: "socks5" | "http";
  }): Promise<Array<string | AutoCreateProxyCandidate>>;
  probe(endpoint: string, protocol: "socks5" | "http", signal?: AbortSignal): Promise<number | null>;
  now?: () => Date;
}

export interface AutoCreateProxyPoolOptions {
  batchSize?: number;
  maxLatencyMs?: number;
  protocol?: "socks5" | "http";
  source?: AutoCreateProxySource;
  trustSourceApiUrl?: string;
  probeConcurrency?: number;
}

export class AutoCreateProxyPool {
  private readonly candidates = new Set<string>();
  private readonly assigned = new Set<string>();
  /** Endpoints already issued in the current Auto Create batch. */
  private readonly used = new Set<string>();
  private readonly measured = new Map<string, number>();
  private readonly providers = new Map<string, AutoCreateProxyProvider>();
  private acquisitionTail: Promise<void> = Promise.resolve();
  private readonly fetchCandidates: AutoCreateProxyPoolDependencies["fetchCandidates"];
  private readonly probe: AutoCreateProxyPoolDependencies["probe"];
  private readonly now: () => Date;
  batchSize: number;
  maxLatencyMs: number;
  protocol: "socks5" | "http";
  source: AutoCreateProxySource;
  trustSourceApiUrl: string;
  probeConcurrency: number;

  constructor(dependencies: AutoCreateProxyPoolDependencies, options: AutoCreateProxyPoolOptions = {}) {
    if (options.source === "noi") throw new Error("Nối cannot use the legacy proxy pool");
    this.fetchCandidates = dependencies.fetchCandidates;
    this.probe = dependencies.probe;
    this.now = dependencies.now ?? (() => new Date());
    this.batchSize = options.batchSize ?? DEFAULT_PROXY_BATCH_SIZE;
    this.maxLatencyMs = options.maxLatencyMs ?? 3000;
    this.protocol = options.protocol === "http" ? "http" : "socks5";
    this.source = options.source === "trustsource" || options.source === "trustsource_fallback"
      ? options.source : "cliproxy";
    this.trustSourceApiUrl = options.trustSourceApiUrl ?? "";
    this.probeConcurrency = Math.max(1, Math.min(12, options.probeConcurrency ?? 6));
  }

  get availableCount(): number { return [...this.candidates].filter((endpoint) =>
    !this.assigned.has(endpoint) && !this.used.has(endpoint)).length; }
  get activeEndpoints(): string[] { return [...this.assigned]; }
  get usedEndpoints(): string[] { return [...this.used]; }

  beginBatch(): void {
    this.candidates.clear();
    this.assigned.clear();
    this.used.clear();
    this.measured.clear();
    this.providers.clear();
  }

  configure(options: AutoCreateProxyPoolOptions): void {
    if (options.source === "noi") throw new Error("Nối cannot use the legacy proxy pool");
    if (options.batchSize !== undefined) this.batchSize = Math.max(1, Math.min(60, Math.floor(options.batchSize)));
    if (options.maxLatencyMs !== undefined) this.maxLatencyMs = Math.max(100, Math.min(30_000, Math.floor(options.maxLatencyMs)));
    if (options.protocol !== undefined) this.protocol = options.protocol === "http" ? "http" : "socks5";
    if (options.source !== undefined) this.source = options.source === "trustsource" || options.source === "trustsource_fallback"
      ? options.source : "cliproxy";
    if (options.trustSourceApiUrl !== undefined) this.trustSourceApiUrl = options.trustSourceApiUrl;
    if (options.probeConcurrency !== undefined) this.probeConcurrency = Math.max(1, Math.min(12, Math.floor(options.probeConcurrency)));
  }

  reserve(endpoint: string, provider: AutoCreateProxyProvider = "cliproxy"): void {
    const normalized = String(endpoint || "").trim();
    if (!/^[^\s:]+:\d{1,5}$/.test(normalized)) return;
    this.candidates.add(normalized);
    this.assigned.add(normalized);
    this.used.add(normalized);
    this.providers.set(normalized, provider);
    this.measured.delete(normalized);
  }

  private async refill(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const fetched = await this.fetchCandidates(this.batchSize, signal, {
      source: this.source, trustSourceApiUrl: this.trustSourceApiUrl, protocol: this.protocol
    });
    signal?.throwIfAborted();
    for (const candidate of fetched) {
      const endpoint = typeof candidate === "string" ? candidate : candidate.endpoint;
      const provider = typeof candidate === "string" ? "cliproxy" : candidate.provider;
      const normalized = String(endpoint || "").trim();
      if (/^[^\s:]+:\d{1,5}$/.test(normalized)
        && !this.assigned.has(normalized) && !this.used.has(normalized)) {
        this.candidates.add(normalized);
        this.providers.set(normalized, provider);
      }
    }
  }

  private async rankedUnused(signal?: AbortSignal): Promise<Array<{ endpoint: string; ms: number }>> {
    const endpoints = [...this.candidates].filter((endpoint) => !this.assigned.has(endpoint) && !this.used.has(endpoint)
      && !this.measured.has(endpoint));
    let cursor = 0;
    const measured: Array<{ endpoint: string; ms: number }> = [];
    const workers = Array.from({ length: Math.min(this.probeConcurrency, endpoints.length) }, async () => {
      while (cursor < endpoints.length) {
        const endpoint = endpoints[cursor++]!;
        signal?.throwIfAborted();
        const ms = await this.probe(endpoint, this.protocol, signal);
        signal?.throwIfAborted();
        if (ms !== null && Number.isFinite(ms) && ms >= 0 && ms <= this.maxLatencyMs) {
          this.measured.set(endpoint, ms);
          measured.push({ endpoint, ms });
        } else {
          this.candidates.delete(endpoint);
          this.measured.delete(endpoint);
        }
      }
    });
    await Promise.all(workers);
    const cached = [...this.measured].filter(([endpoint]) => this.candidates.has(endpoint)
      && !this.assigned.has(endpoint) && !this.used.has(endpoint))
      .map(([endpoint, ms]) => ({ endpoint, ms }));
    return cached.sort((left, right) => left.ms - right.ms || left.endpoint.localeCompare(right.endpoint));
  }

  private async acquireUnlocked(signal?: AbortSignal): Promise<AutoCreateProxyRuntime> {
    signal?.throwIfAborted();
    for (let batch = 0; batch < 2; batch += 1) {
      if (!this.availableCount) await this.refill(signal);
      const ranked = await this.rankedUnused(signal);
      const selected = ranked[0];
      if (!selected) {
        this.candidates.clear();
        this.measured.clear();
        continue;
      }
      signal?.throwIfAborted();
      this.assigned.add(selected.endpoint);
      this.used.add(selected.endpoint);
      return { endpoint: selected.endpoint, protocol: this.protocol,
        provider: this.providers.get(selected.endpoint) ?? "cliproxy", latencyMs: selected.ms,
        measuredAt: this.now().toISOString() };
    }
    throw new Error("No unused proxy candidate passed the current latency threshold.");
  }

  async acquire(signal?: AbortSignal): Promise<AutoCreateProxyRuntime> {
    const result = this.acquisitionTail.catch(() => undefined).then(() => this.acquireUnlocked(signal));
    this.acquisitionTail = result.then(() => undefined, () => undefined);
    return result;
  }

  async check(endpoint: string, signal?: AbortSignal): Promise<number | null> {
    signal?.throwIfAborted();
    const ms = await this.probe(endpoint, this.protocol, signal);
    signal?.throwIfAborted();
    return ms !== null && Number.isFinite(ms) && ms >= 0 && ms <= this.maxLatencyMs ? ms : null;
  }

  release(endpoint: string, reusable = true): void {
    this.assigned.delete(endpoint);
    this.measured.delete(endpoint);
    // Used endpoints remain excluded until beginBatch(), even after their
    // profile stops or a retry fails.
    this.candidates.delete(endpoint);
    this.providers.delete(endpoint);
  }
}
