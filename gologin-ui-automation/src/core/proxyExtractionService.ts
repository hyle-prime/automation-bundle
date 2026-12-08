import { fetchReservedCliproxyCredentials } from "./cliproxyAllocationService.js";
import {
  CLIPROXY_MAX_PORT,
  CLIPROXY_MIN_PORT,
  fetchCliproxyCredentials,
  resolveCliproxyKey,
  resolveSafeCliproxyStartingPort
} from "./cliproxyService.js";
import { isKnownCountry, normalizeCountryCode } from "./countries.js";
import {
  fetchNovProxyCredentials,
  resolveNovProxyKey,
  resolveSafeNovProxyStartingPort
} from "./novProxyService.js";
import {
  assertProxyPortsMatchReservation,
  releaseProxyPortRange,
  reserveProxyPortRange
} from "./proxyPortReservationService.js";
import { formatProxyCredential } from "./proxyTypes.js";
import type {
  ProxyExtractionRequest,
  ProxyExtractionResult,
  RuntimeSettings
} from "./types.js";

export interface ProxyExtractionDependencies {
  fetchCliproxy?: typeof fetchCliproxyCredentials;
  resolveCliproxyKey?: typeof resolveCliproxyKey;
  fetchNovProxy?: typeof fetchNovProxyCredentials;
  resolveNovProxyKey?: typeof resolveNovProxyKey;
  proxyPortRangeReserver?: typeof reserveProxyPortRange;
  proxyPortRangeReleaser?: typeof releaseProxyPortRange;
}

const QUICK_CREATE_MAX_QUANTITY = 60;

export function resolveProxyExtractionStartingPort(
  provider: ProxyExtractionRequest["provider"],
  configuredStartingPort: number,
  quantity: number,
  excludedPorts: Iterable<number> = []
): number {
  const resolveSafePort = provider === "cliproxy"
    ? resolveSafeCliproxyStartingPort
    : resolveSafeNovProxyStartingPort;
  const minPort = provider === "cliproxy" ? CLIPROXY_MIN_PORT : 1;
  const maxPort = provider === "cliproxy" ? CLIPROXY_MAX_PORT : 65_535;
  const reservedPorts = new Set<number>();

  for (let quickQuantity = 1; quickQuantity <= QUICK_CREATE_MAX_QUANTITY; quickQuantity += 1) {
    try {
      const start = resolveSafePort(configuredStartingPort, quickQuantity);
      for (let offset = 0; offset < quickQuantity; offset += 1) {
        reservedPorts.add(start + offset);
      }
    } catch {
      // Larger batches may not fit near a provider's upper port boundary.
    }
  }

  for (const port of excludedPorts) {
    if (Number.isInteger(port) && port >= minPort && port <= maxPort) {
      reservedPorts.add(port);
    }
  }

  const highestReserved = reservedPorts.size
    ? Math.max(...reservedPorts)
    : configuredStartingPort;
  const seenEffectiveStarts = new Set<number>();
  const candidates = function* () {
    for (let port = highestReserved + 1; port <= maxPort; port += 1) yield port;
    for (let port = minPort; port <= highestReserved; port += 1) yield port;
  };

  for (const candidate of candidates()) {
    let effectiveStart: number;
    try {
      effectiveStart = resolveSafePort(candidate, quantity);
    } catch {
      continue;
    }
    if (seenEffectiveStarts.has(effectiveStart)) continue;
    seenEffectiveStarts.add(effectiveStart);
    let overlapsQuickCreate = false;
    for (let offset = 0; offset < quantity; offset += 1) {
      if (reservedPorts.has(effectiveStart + offset)) {
        overlapsQuickCreate = true;
        break;
      }
    }
    if (!overlapsQuickCreate) return effectiveStart;
  }

  throw new Error(`No isolated ${provider === "cliproxy" ? "Cliproxy" : "NovProxy"} port range is available for extraction.`);
}

export async function extractProxyCredentials(
  request: ProxyExtractionRequest,
  settings: RuntimeSettings,
  dependencies: ProxyExtractionDependencies = {}
): Promise<ProxyExtractionResult> {
  const country = normalizeCountryCode(request.country);
  if (!isKnownCountry(country)) throw new Error("Choose a valid country before fetching proxies.");
  const quantity = Number(request.quantity);
  const maxQuantity = request.provider === "cliproxy" ? 200 : 60;
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > maxQuantity) {
    throw new Error(`${request.provider === "cliproxy" ? "Cliproxy" : "NovProxy"} quantity must be an integer from 1 to ${maxQuantity}.`);
  }

  if (request.provider === "cliproxy") {
    const keyStatus = await (dependencies.resolveCliproxyKey ?? resolveCliproxyKey)(settings.cliproxy);
    if (!keyStatus.key) {
      throw new Error("Cliproxy API key is not configured. Open Settings or set CLIPROXY_KEY in .env.local.");
    }
    const reservation = await (dependencies.proxyPortRangeReserver ?? reserveProxyPortRange)({
      provider: "cliproxy",
      configuredStartingPort: settings.cliproxy.startingPort,
      quantity,
      purpose: "proxy-extractor"
    });
    const startingPort = reservation.startingPort;
    try {
      const proxies = await fetchReservedCliproxyCredentials(
        reservation, keyStatus.key, country, dependencies.fetchCliproxy ?? fetchCliproxyCredentials
      );
      assertProxyPortsMatchReservation(proxies, reservation);
      return {
        provider: "cliproxy",
        country,
        quantity,
        protocol: "socks5",
        startingPort,
        proxies: proxies.map(formatProxyCredential)
      };
    } catch (error) {
      await (dependencies.proxyPortRangeReleaser ?? releaseProxyPortRange)(reservation.id).catch(() => false);
      throw error;
    }
  }

  const keyStatus = await (dependencies.resolveNovProxyKey ?? resolveNovProxyKey)(settings.novProxy);
  if (!keyStatus.key) {
    throw new Error("NovProxy API key is not configured. Open Settings or set NOVPROXY_KEY in .env.local.");
  }
  const reservation = await (dependencies.proxyPortRangeReserver ?? reserveProxyPortRange)({
    provider: "novproxy",
    configuredStartingPort: settings.novProxy.startingPort,
    quantity,
    purpose: "proxy-extractor"
  });
  const startingPort = reservation.startingPort;
  const proxies = await (dependencies.fetchNovProxy ?? fetchNovProxyCredentials)({
    key: keyStatus.key,
    country,
    state: settings.novProxy.state,
    city: settings.novProxy.city,
    port: startingPort,
    protocol: settings.novProxy.protocol,
    num: quantity
  });
  assertProxyPortsMatchReservation(proxies, reservation);
  return {
    provider: "novproxy",
    country,
    quantity,
    protocol: settings.novProxy.protocol,
    startingPort,
    proxies: proxies.map(formatProxyCredential)
  };
}
