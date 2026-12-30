import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { atomicUpdateJson } from "../utils/atomicFile.js";
import {
  CLIPROXY_MAX_PORT,
  CLIPROXY_MIN_PORT,
  resolveSafeCliproxyStartingPort
} from "./cliproxyService.js";
import { resolveSafeNovProxyStartingPort } from "./novProxyService.js";
import { getCachedProfileProxies } from "./profileProxyCacheService.js";
import type { ApiProxyProvider, ProxyCredential } from "./proxyTypes.js";

export type ProxyPortReservationPurpose = "quick-create" | "proxy-extractor" | "rotate-proxy";

export interface ProxyPortReservation {
  id: string;
  provider: ApiProxyProvider;
  purpose: ProxyPortReservationPurpose;
  startingPort: number;
  quantity: number;
  /** Explicit ports when a Cliproxy allocation spans multiple free ranges. */
  ports?: number[];
  createdAt: string;
}

interface ProxyPortReservationState {
  version: 1 | 2 | 3;
  reservations: ProxyPortReservation[];
  retiredAssignments?: string[];
}

export interface ReserveProxyPortRangeOptions {
  provider: ApiProxyProvider;
  configuredStartingPort: number;
  quantity: number;
  purpose: ProxyPortReservationPurpose;
  recycleEvidence?: { observedAt: number; stoppedProfiles: string[]; protectedPorts: number[] };
}

interface ProxyPortReservationDependencies {
  path?: string;
  getCachedProfileProxies?: typeof getCachedProfileProxies;
}

const RESERVATION_PATH = resolve("artifacts", "proxy-port-reservations.local.json");
const QUICK_CREATE_MAX_QUANTITY = 60;
const CLIPROXY_RESERVATION_LEASE_MS = 24 * 60 * 60 * 1000;

function isProxyPortReservation(value: unknown): value is ProxyPortReservation {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Partial<ProxyPortReservation>;
  return typeof item.id === "string"
    && (item.provider === "novproxy" || item.provider === "cliproxy")
    && (item.purpose === "quick-create" || item.purpose === "proxy-extractor" || item.purpose === "rotate-proxy")
    && Number.isInteger(item.startingPort)
    && Number.isInteger(item.quantity)
    && (item.quantity ?? 0) > 0
    && (item.ports === undefined || (item.provider === "cliproxy"
      && Array.isArray(item.ports) && item.ports.length === item.quantity
      && item.ports[0] === item.startingPort && new Set(item.ports).size === item.ports.length
      && item.ports.every((port) => Number.isInteger(port)
        && port >= CLIPROXY_MIN_PORT && port <= CLIPROXY_MAX_PORT && port !== 445)))
    && typeof item.createdAt === "string";
}

function isProxyPortReservationState(value: unknown): value is ProxyPortReservationState {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const state = value as Partial<ProxyPortReservationState>;
  return (state.version === 1 || state.version === 2 || state.version === 3)
    && (state.retiredAssignments === undefined || (Array.isArray(state.retiredAssignments)
      && state.retiredAssignments.every((value) => typeof value === "string")))
    && Array.isArray(state.reservations)
    && state.reservations.every(isProxyPortReservation);
}

function providerLimits(provider: ApiProxyProvider): { min: number; max: number; maxExtractionQuantity: number } {
  return provider === "cliproxy"
    ? { min: CLIPROXY_MIN_PORT, max: CLIPROXY_MAX_PORT, maxExtractionQuantity: 200 }
    : { min: 1, max: 65_535, maxExtractionQuantity: 60 };
}

function reservationBlocksAllocation(reservation: ProxyPortReservation, nowMs: number): boolean {
  if (reservation.provider !== "cliproxy") return true;
  const { min, max } = providerLimits(reservation.provider);
  const ports = reservedProxyPorts(reservation);
  const createdAtMs = Date.parse(reservation.createdAt);
  return ports.every((port) => port >= min && port <= max)
    && Number.isFinite(createdAtMs)
    && createdAtMs >= nowMs - CLIPROXY_RESERVATION_LEASE_MS;
}

function safePortResolver(provider: ApiProxyProvider): (startingPort: number, quantity: number) => number {
  return provider === "cliproxy"
    ? resolveSafeCliproxyStartingPort
    : resolveSafeNovProxyStartingPort;
}

function addRange(target: Set<number>, startingPort: number, quantity: number): void {
  for (let offset = 0; offset < quantity; offset += 1) {
    target.add(startingPort + offset);
  }
}

export function resolveAvailableProxyStartingPort(
  provider: ApiProxyProvider,
  configuredStartingPort: number,
  quantity: number,
  excludedPorts: Iterable<number> = []
): number {
  const resolveSafePort = safePortResolver(provider);
  const { min, max } = providerLimits(provider);
  resolveSafePort(configuredStartingPort, quantity);

  const excluded = new Set<number>();
  for (const port of excludedPorts) {
    if (Number.isInteger(port) && port >= min && port <= max) excluded.add(port);
  }

  const seenEffectiveStarts = new Set<number>();
  const candidates = function* () {
    for (let port = configuredStartingPort; port <= max; port += 1) yield port;
    for (let port = min; port < configuredStartingPort; port += 1) yield port;
  };

  for (const candidate of candidates()) {
    let effectiveStartingPort: number;
    try {
      effectiveStartingPort = resolveSafePort(candidate, quantity);
    } catch {
      continue;
    }
    if (seenEffectiveStarts.has(effectiveStartingPort)) continue;
    seenEffectiveStarts.add(effectiveStartingPort);

    let overlaps = false;
    for (let offset = 0; offset < quantity; offset += 1) {
      if (excluded.has(effectiveStartingPort + offset)) {
        overlaps = true;
        break;
      }
    }
    if (!overlaps) return effectiveStartingPort;
  }

  throw new Error(`No unused ${provider === "cliproxy" ? "Cliproxy" : "NovProxy"} port range is available.`);
}

export function assertProxyPortsMatchReservation(
  proxies: ProxyCredential[],
  reservation: Pick<ProxyPortReservation, "provider" | "startingPort" | "quantity" | "ports">
): void {
  if (proxies.length !== reservation.quantity) {
    const provider = reservation.provider === "cliproxy" ? "Cliproxy" : "NovProxy";
    throw new Error(`${provider} returned ${proxies.length} proxies, but ${reservation.quantity} were requested.`);
  }
  const ports = reservedProxyPorts(reservation);
  for (let index = 0; index < reservation.quantity; index += 1) {
    const expectedPort = ports[index];
    if (proxies[index]?.port !== expectedPort) {
      const provider = reservation.provider === "cliproxy" ? "Cliproxy" : "NovProxy";
      throw new Error(`${provider} returned an unexpected proxy port; allocation was rejected before profile mutation.`);
    }
  }
}

export function reservedProxyPorts(reservation: Pick<ProxyPortReservation, "startingPort" | "quantity" | "ports">): number[] {
  return reservation.ports ?? Array.from({ length: reservation.quantity }, (_, index) => reservation.startingPort + index);
}

export function resolveAvailableCliproxyPorts(start: number, quantity: number, excludedPorts: Iterable<number>): number[] {
  resolveSafeCliproxyStartingPort(start, quantity);
  const excluded = new Set(excludedPorts);
  try {
    const contiguous = resolveAvailableProxyStartingPort("cliproxy", start, quantity, excluded);
    return Array.from({ length: quantity }, (_, index) => contiguous + index);
  } catch {
    // Enough free ports may remain even when no single contiguous range fits.
  }
  const ranges: number[][] = [];
  let current: number[] = [];
  for (let port = CLIPROXY_MIN_PORT; port <= CLIPROXY_MAX_PORT; port += 1) {
    if (port === 445 || excluded.has(port)) { current = []; continue; }
    if (!current.length) ranges.push(current);
    current.push(port);
  }
  const available = ranges.reduce((sum, range) => sum + range.length, 0);
  if (available < quantity) {
    throw new Error(`Cliproxy has only ${available} unused ports; ${quantity} were requested. Existing assignments were preserved.`);
  }
  // Largest gaps first minimize provider calls without reusing occupied ports.
  ranges.sort((a, b) => b.length - a.length || a[0]! - b[0]!);
  const selected: number[] = [];
  for (const range of ranges) {
    selected.push(...range.slice(0, quantity - selected.length));
    if (selected.length === quantity) break;
  }
  return selected.sort((a, b) => a - b);
}

function legacyExtractionPorts(
  provider: ApiProxyProvider,
  configuredStartingPort: number,
  cachedPorts: Iterable<number>
): number[] {
  const resolveSafePort = safePortResolver(provider);
  const { maxExtractionQuantity } = providerLimits(provider);
  const legacyReserved = new Set<number>(cachedPorts);

  for (let quickQuantity = 1; quickQuantity <= QUICK_CREATE_MAX_QUANTITY; quickQuantity += 1) {
    try {
      addRange(legacyReserved, resolveSafePort(configuredStartingPort, quickQuantity), quickQuantity);
    } catch {
      // Larger historical Quick Create ranges may not fit near the provider boundary.
    }
  }

  const legacyStartingPort = resolveAvailableProxyStartingPort(
    provider,
    configuredStartingPort,
    maxExtractionQuantity,
    legacyReserved
  );
  return Array.from({ length: maxExtractionQuantity }, (_, index) => legacyStartingPort + index);
}

export async function reserveProxyPortRange(
  options: ReserveProxyPortRangeOptions,
  dependencies: ProxyPortReservationDependencies = {}
): Promise<ProxyPortReservation> {
  const cache = await (dependencies.getCachedProfileProxies ?? getCachedProfileProxies)();
  const cachedPorts = Object.values(cache)
    .filter((entry) => entry.provider === options.provider)
    .map((entry) => entry.port);
  // Cliproxy now has a small, provider-enforced port range. Explicit leases
  // supersede the old permanently reserved extraction block for this provider.
  const legacyPorts = options.provider === "cliproxy"
    ? []
    : legacyExtractionPorts(options.provider, options.configuredStartingPort, cachedPorts);
  const path = dependencies.path ?? RESERVATION_PATH;
  const nowMs = Date.now();
  let reservation!: ProxyPortReservation;

  await atomicUpdateJson<ProxyPortReservationState>(
    path,
    `reserve-${options.provider}-${options.purpose}-${randomUUID()}`,
    isProxyPortReservationState,
    () => ({ version: 1, reservations: [] }),
    (state) => {
      const retired = new Set(state.retiredAssignments ?? []);
      const assignmentKey = (entry: { profile: string; port: number; updatedAt: string }) =>
        JSON.stringify([entry.profile, entry.port, entry.updatedAt]);
      const entries = Object.values(cache).filter(entry => entry.provider === options.provider
        && !retired.has(assignmentKey(entry)));
      const excludedPorts = new Set<number>([...entries.map(entry => entry.port), ...legacyPorts]);
      const evidence = options.provider === "cliproxy" && options.recycleEvidence
        && nowMs - options.recycleEvidence.observedAt >= 0
        && nowMs - options.recycleEvidence.observedAt < 10000 ? options.recycleEvidence : undefined;
      const stopped = new Set(evidence?.stoppedProfiles ?? []);
      const protectedPorts = new Set(evidence?.protectedPorts ?? []);
      const reusable = new Set<number>();
      for (const entry of entries) {
        if (!protectedPorts.has(entry.port) && stopped.has(entry.profile)
          && entries.filter(owner => owner.port === entry.port).every(owner => stopped.has(owner.profile))) {
          reusable.add(entry.port);
        }
      }
      for (const existing of state.reservations) {
        if (existing.provider === options.provider && reservationBlocksAllocation(existing, nowMs)) {
          for (const port of reservedProxyPorts(existing)) {
            excludedPorts.add(port);
            // A new/in-flight reservation always wins over stale UI evidence.
            const assignedAfterLease = entries.some(entry => entry.port === port
              && Date.parse(entry.updatedAt) >= Date.parse(existing.createdAt));
            if (!assignedAfterLease) reusable.delete(port);
          }
        }
      }
      for (const port of reusable) excludedPorts.delete(port);
      for (const port of protectedPorts) excludedPorts.add(port);

      const ports = options.provider === "cliproxy"
        ? resolveAvailableCliproxyPorts(options.configuredStartingPort, options.quantity, excludedPorts)
        : undefined;
      const startingPort = ports?.[0] ?? resolveAvailableProxyStartingPort(
        options.provider,
        options.configuredStartingPort,
        options.quantity,
        excludedPorts
      );
      reservation = {
        id: randomUUID(),
        provider: options.provider,
        purpose: options.purpose,
        startingPort,
        quantity: options.quantity,
        ...(ports && ports.some((port, index) => port !== startingPort + index) ? { ports } : {}),
        createdAt: new Date().toISOString()
      };
      const selected = new Set(reservedProxyPorts(reservation));
      for (const entry of entries) {
        if (reusable.has(entry.port) && selected.has(entry.port)) retired.add(assignmentKey(entry));
      }
      return {
        version: retired.size ? 3 : 2,
        ...(retired.size ? { retiredAssignments: [...retired] } : {}),
        reservations: [...state.reservations, reservation]
      };
    }
  );

  return reservation;
}

export async function releaseProxyPortRange(
  reservationId: string,
  dependencies: Pick<ProxyPortReservationDependencies, "path"> = {}
): Promise<boolean> {
  const path = dependencies.path ?? RESERVATION_PATH;
  let released = false;
  await atomicUpdateJson<ProxyPortReservationState>(
    path,
    `release-proxy-port-reservation-${reservationId}`,
    isProxyPortReservationState,
    () => ({ version: 1, reservations: [] }),
    (state) => {
      const reservations = state.reservations.filter((reservation) => reservation.id !== reservationId);
      released = reservations.length !== state.reservations.length;
      return { ...state, reservations };
    }
  );
  return released;
}
