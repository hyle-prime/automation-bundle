import type { Page } from "playwright";
import { identityFromProfileRowSnapshot, readRenderedLines, snapshotProfileRow } from "../gologin/profileIdentity.js";
import { profileRows } from "../gologin/selectors.js";
import { getCachedProfileProxies } from "./profileProxyCacheService.js";
import type { ReserveProxyPortRangeOptions } from "./proxyPortReservationService.js";

/** Only visible, exact, stopped UI rows grant permission to reuse an assignment. */
export async function collectCliproxyRecycleEvidence(page: Page): Promise<ReserveProxyPortRangeOptions["recycleEvidence"]> {
  const cache = await getCachedProfileProxies();
  const stoppedProfiles: string[] = [];
  const protectedPorts = new Set<number>();
  const seen = new Set<string>();
  let running = 0;
  const rows = profileRows(page);
  for (let index = 0, count = await rows.count(); index < count; index += 1) {
    const row = rows.nth(index);
    if (!await row.isVisible()) continue;
    const snapshot = await snapshotProfileRow(row);
    const name = readRenderedLines(snapshot)[0] ?? "";
    if (seen.has(name)) return undefined;
    seen.add(name);
    let status = "unknown";
    try { status = identityFromProfileRowSnapshot(snapshot, name).status; } catch { /* Preserve uncertain assignments. */ }
    if (status === "running") running += 1;
    const entry = cache[name];
    if (!entry || entry.provider !== "cliproxy") continue;
    if (status === "stopped" && await row.getByRole("button", { name: "Run", exact: true }).count() === 1) {
      stoppedProfiles.push(name);
    } else protectedPorts.add(entry.port);
  }
  // A viewport-only scan must not be mistaken for a complete running inventory.
  const text = await page.locator("body").innerText();
  const total = text.match(/Currently running:\s*(\d+)/i);
  if (!total || Number(total[1]) !== running) return undefined;
  return { observedAt: Date.now(), stoppedProfiles, protectedPorts: [...protectedPorts] };
}
