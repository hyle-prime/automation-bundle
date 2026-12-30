import type { Logger } from "../utils/logger.js";
import { fetchCliproxyCredentials } from "./cliproxyService.js";
import { assertProxyPortsMatchReservation, reservedProxyPorts, type ProxyPortReservation } from "./proxyPortReservationService.js";
import type { ProxyCredential } from "./proxyTypes.js";

export async function fetchReservedCliproxyCredentials(
  reservation: ProxyPortReservation,
  key: string,
  country: string,
  fetcher: typeof fetchCliproxyCredentials = fetchCliproxyCredentials,
  logger?: Logger
): Promise<ProxyCredential[]> {
  const ports = reservedProxyPorts(reservation);
  const ranges: Array<{ port: number; num: number }> = [];
  for (const port of ports) {
    const last = ranges.at(-1);
    if (last && last.port + last.num === port) last.num += 1;
    else ranges.push({ port, num: 1 });
  }
  await logger?.write({
    action: "proxy:allocation:reserved", status: "success",
    message: `Reserved ${ports.length} Cliproxy ports across ${ranges.length} range(s)`,
    details: { provider: "cliproxy", quantity: ports.length, ranges }
  });
  const proxies: ProxyCredential[] = [];
  for (const range of ranges) {
    const batch = await fetcher({ key, country, ...range }, logger);
    assertProxyPortsMatchReservation(batch, { provider: "cliproxy", startingPort: range.port, quantity: range.num });
    proxies.push(...batch);
  }
  assertProxyPortsMatchReservation(proxies, reservation);
  return proxies;
}
