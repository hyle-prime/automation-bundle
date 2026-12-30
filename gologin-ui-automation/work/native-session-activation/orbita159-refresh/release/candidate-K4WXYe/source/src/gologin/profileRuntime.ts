import type { Locator, Page } from "playwright";
import { setCreationActionContext } from "./creationActionTrace.js";
import { goToProfileList } from "./navigator.js";
import {
  profileRows,
  revealProfileRow,
  type ProfileSearchMemo,
  type ProfileSearchResolutionDiagnostics
} from "./selectors.js";
import {
  identityFromProfileRowSnapshot,
  ProfileIdentityError,
  readRenderedLines,
  snapshotProfileRow,
  validateFreshProfileRowSnapshots,
  validateProfileIdentityEvidence,
  type ProfileRowSnapshot,
  type RuntimeState,
  type VerifiedProfileIdentity
} from "./profileIdentity.js";

export {
  identityFromProfileRowSnapshot,
  ProfileIdentityError,
  readRenderedLines,
  validateFreshProfileRowSnapshots,
  validateProfileIdentityEvidence
} from "./profileIdentity.js";
export type { ProfileRowSnapshot, RuntimeState, VerifiedProfileIdentity } from "./profileIdentity.js";

export interface ProfileRuntimeInfo {
  profile: string;
  status: RuntimeState;
  rowText: string;
  rowProxyText: string | null;
}

export interface OwnedProfileStart {
  identity: VerifiedProfileIdentity;
  operationToken: string;
  startedByOperation: true;
}

/** A Run input was attempted; failure to acknowledge it cannot prove failure
 * to launch. Reconcile the exact profile/helper before revoking its job. */
export class ProfileStartClickError extends Error {
  readonly code = "PROFILE_START_CLICK_AMBIGUOUS";
  constructor(readonly profileId: string, readonly profileName: string, cause: unknown) {
    super(cause instanceof Error ? cause.message : "Run acknowledgement was lost.", { cause });
    this.name = "ProfileStartClickError";
  }
}

/** Creation ownership is independent of measurement/start ownership. */
export interface SubmittedProfileCreationOwnership {
  jobId: string;
  attemptId: string;
  profileName: string;
  confirmedProfileId: string;
  submissionPerformed: true;
}

/** Stop only an exact current-batch creation, then prove it is stopped. */
export async function stopSubmittedCreationProfile(
  page: Page,
  ownership: SubmittedProfileCreationOwnership,
  expected: { profileName: string; profileId: string },
  timeoutMs = 30000,
  signal?: AbortSignal
): Promise<"stopped"> {
  signal?.throwIfAborted();
  if (!ownership.jobId || !ownership.attemptId || ownership.submissionPerformed !== true
    || ownership.profileName !== expected.profileName || ownership.confirmedProfileId !== expected.profileId) {
    throw new ProfileIdentityError("PROFILE_NOT_OWNED", "Creation ownership does not match the requested profile.");
  }
  await goToProfileList(page);
  const row = await revealProfileRow(page, expected.profileName, { expectedId: expected.profileId, timeoutMs });
  if (!row) throw new ProfileIdentityError("PROFILE_NOT_FOUND", "Submitted creation row was not found.");
  const initial = await snapshotProfileRow(row);
  identityFromProfileRowSnapshot(initial, expected.profileName, expected.profileId);
  const freshRow = await revealProfileRow(page, expected.profileName, { expectedId: expected.profileId, timeoutMs });
  if (!freshRow) throw new ProfileIdentityError("PROFILE_NOT_FOUND", "Submitted creation row disappeared.");
  const current = validateFreshProfileRowSnapshots(initial, await snapshotProfileRow(freshRow), expected.profileName, expected.profileId);
  if (current.status === "stopped") return "stopped";
  if (current.status !== "running") throw new ProfileIdentityError("PROFILE_RUNTIME_UNKNOWN", "Creation runtime state is unknown; Stop was refused.");
  const stop = await rowButton(freshRow, "Stop");
  if (!stop) throw new ProfileIdentityError("PROFILE_RUNTIME_UNKNOWN", "Unique Stop control was not found.");
  const beforeClick = validateFreshProfileRowSnapshots(initial, await snapshotProfileRow(freshRow), expected.profileName, expected.profileId);
  if (beforeClick.status === "stopped") return "stopped";
  if (beforeClick.status !== "running") throw new ProfileIdentityError("PROFILE_RUNTIME_UNKNOWN", "Creation runtime changed before Stop.");
  signal?.throwIfAborted();
  await stop.click({ timeout: timeoutMs });
  signal?.throwIfAborted();
  // Poll fresh exact-ID snapshots. Unknown, detached, or mismatched rows never
  // count as stopped and a timeout propagates before settings can be saved.
  const deadline = Date.now() + timeoutMs;
  do {
    signal?.throwIfAborted();
    const stoppedRow = await revealProfileRow(page, expected.profileName, { expectedId: expected.profileId, timeoutMs: 0 });
    if (!stoppedRow) throw new ProfileIdentityError("PROFILE_NOT_FOUND", "Creation row disappeared after Stop.");
    const identity = identityFromProfileRowSnapshot(await snapshotProfileRow(stoppedRow), expected.profileName, expected.profileId);
    signal?.throwIfAborted();
    if (identity.status === "stopped") return "stopped";
    if (identity.status === "unknown") throw new ProfileIdentityError("PROFILE_RUNTIME_UNKNOWN", "Creation runtime is unknown after Stop.");
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await page.waitForFunction(({ name, id }) => {
      const rows = [...document.querySelectorAll("div.gologin-table-row")].filter((item) =>
        (item as HTMLElement).innerText.trim().split(/\r?\n/)[0]?.trim() === name
        && Boolean(item.querySelector(`[data-status-cell-id="${id}"]`)));
      return rows.length === 1 && !/\bStop\b|running|starting/i.test((rows[0] as HTMLElement).innerText)
        && /\bRun\b|\bready\b|stopped/i.test((rows[0] as HTMLElement).innerText);
    }, { name: expected.profileName, id: expected.profileId }, { timeout: remaining });
    signal?.throwIfAborted();
  } while (Date.now() <= deadline);
  throw new ProfileIdentityError("PROFILE_RUNTIME_UNKNOWN", "Creation did not reach verified stopped state within the bound.");
}

export type RunControlUnavailableReason = "missing" | "ambiguous" | "detached" | "disabled" | "hidden" | "offscreen" | "clipped" | "occluded";

export interface ProfileStartDispatch {
  profile: string;
  profileId?: string;
  status: "requested" | "already_running" | "unavailable";
  errorCode?: "PROFILE_NOT_FOUND" | "PROFILE_ROW_DISCONNECTED" | "PROFILE_RUNTIME_UNKNOWN" | "RUN_CONTROL_UNAVAILABLE" | "PROFILE_START_NOT_NEEDED";
  retryable?: boolean;
  runControlReason?: RunControlUnavailableReason;
  lookupElapsedMs?: number;
  searchResolution?: ProfileSearchResolutionDiagnostics;
}

export interface ProfileStartRequestOptions {
  expectedProfileId?: string;
  signal?: AbortSignal;
  searchMemo?: ProfileSearchMemo;
  onSearchResolution?: (diagnostics: ProfileSearchResolutionDiagnostics) => void | Promise<void>;
  /** Recovery may become unnecessary while the fresh row is being looked up. */
  shouldStart?: () => boolean;
}


function profileNameFromRowText(text: string): string | null {
  return text.trim().split(/\r?\n/)[0]?.trim() || null;
}

function statusFromRowText(text: string): RuntimeState {
  if (/\bStop\b|running|starting/i.test(text)) return "running";
  if (/\bRun\b|\bready\b|stopped/i.test(text)) return "stopped";
  return "unknown";
}

function proxyTextFromRowText(text: string): string | null {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const candidate = lines.find((line) => /\d{1,3}(?:\.\d{1,3}){3}|[a-z0-9.-]+\.[a-z]{2,}/i.test(line));
  return candidate ?? null;
}

async function rowInfo(row: Locator): Promise<ProfileRuntimeInfo | null> {
  const text = await row.innerText().catch(() => "");
  const profile = profileNameFromRowText(text);
  if (!profile) return null;
  return {
    profile,
    status: statusFromRowText(text),
    rowText: text,
    rowProxyText: proxyTextFromRowText(text)
  };
}

export async function readProfileRuntime(
  page: Page,
  profile: string,
  timeoutMs = 30_000
): Promise<ProfileRuntimeInfo | null> {
  await goToProfileList(page);
  const row = await revealProfileRow(page, profile, timeoutMs);
  if (!row) return null;
  return rowInfo(row);
}

export async function scanProfileRuntime(page: Page): Promise<ProfileRuntimeInfo[]> {
  await goToProfileList(page);
  const rows = profileRows(page);
  await rows.first().waitFor({ state: "visible", timeout: 10000 }).catch(() => undefined);
  const seen = new Map<string, ProfileRuntimeInfo>();
  const count = await rows.count();
  for (let rowIndex = 0; rowIndex < count; rowIndex += 1) {
    const row = profileRows(page).nth(rowIndex);
    if (!(await row.isVisible().catch(() => false))) continue;
    const info = await rowInfo(row);
    if (info) seen.set(info.profile, info);
  }
  return [...seen.values()];
}

async function rowButton(row: Locator, name: "Run" | "Stop"): Promise<Locator | null> {
  const buttons = row.getByRole("button", { name, exact: true }).filter({ visible: true });
  if (await buttons.count() === 1) return buttons;
  const textControls = row.getByText(name, { exact: true }).filter({ visible: true });
  return await textControls.count() === 1 ? textControls : null;
}

async function identityFromRow(row: Locator, expectedName: string, expectedId?: string): Promise<VerifiedProfileIdentity> {
  return identityFromProfileRowSnapshot(await snapshotProfileRow(row), expectedName, expectedId);
}

async function freshVerifiedRow(
  page: Page,
  expected: { profileId: string; profileName: string },
  initialSnapshot: ProfileRowSnapshot,
  timeoutMs: number,
  searchMemo?: ProfileSearchMemo
): Promise<{ row: Locator; identity: VerifiedProfileIdentity }> {
  let disconnected = false;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const row = await revealProfileRow(page, expected.profileName, {
      timeoutMs,
      searchMemo
    });
    if (!row) throw new ProfileIdentityError("PROFILE_NOT_FOUND", `Profile ${expected.profileName} was not found.`);
    const freshSnapshot = await snapshotProfileRow(row);
    try {
      const identity = validateFreshProfileRowSnapshots(initialSnapshot, freshSnapshot, expected.profileName, expected.profileId);
      return { row, identity };
    } catch (error) {
      if (error instanceof ProfileIdentityError && error.code === "PROFILE_ROW_DISCONNECTED") {
        disconnected = true;
        continue;
      }
      throw error;
    }
  }
  throw new ProfileIdentityError(
    "PROFILE_ROW_DISCONNECTED",
    `Profile row for ${expected.profileName} remained detached after ${disconnected ? "re-querying" : "a fresh query"}.`
  );
}

export async function readVerifiedProfileIdentity(
  page: Page,
  expectedName: string,
  expectedId?: string,
  timeoutMs = 30000,
  requireUniqueCreateRow = false
): Promise<VerifiedProfileIdentity> {
  await goToProfileList(page);
  const row = await revealProfileRow(page, expectedName, timeoutMs);
  if (!row) throw new ProfileIdentityError("PROFILE_NOT_FOUND", `Profile ${expectedName} was not found.`);
  if (requireUniqueCreateRow) {
    // Never infer a Create ID from a URL, a first match, or the number of profiles.
    const matches = await profileRows(page).evaluateAll((nodes, name) => nodes.flatMap((node) => {
      if (!node.isConnected) return [];
      const lines = (node as HTMLElement).innerText?.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      if (lines?.[0] !== name) return [];
      const cells = [...node.querySelectorAll("[data-status-cell-id]")];
      const ids = cells.map((cell) => cell.getAttribute("data-status-cell-id"));
      const running = lines.slice(1).some((value) => /^(?:Stop|Running)$/i.test(value));
      return [{ ids, running }];
    }), expectedName);
    const [match] = matches;
    if (matches.length !== 1 || !match || !expectedId || !/^[a-f0-9]{24}$/.test(expectedId)
      || match.ids.length !== 1 || match.ids[0] !== expectedId) {
      throw new ProfileIdentityError("PROFILE_ID_MISMATCH", "A unique exact Create row was not verified.");
    }
    return { profileName: expectedName, profileId: expectedId, status: match.running ? "running" : "unknown" };
  }
  return identityFromRow(row, expectedName, expectedId);
}

/**
 * Recover the persistent profile ID only when one visible GoLogin row has the
 * exact previously-persisted name and that row exposes exactly one valid ID.
 * This is used after Create was submitted but its normal confirmation response
 * was lost. It never clicks Create or chooses a first/nth ambiguous match.
 */
export async function discoverUniqueProfileIdentityByName(
  page: Page,
  expectedName: string,
  timeoutMs = 30000
): Promise<VerifiedProfileIdentity> {
  await goToProfileList(page);
  const row = await revealProfileRow(page, expectedName, timeoutMs);
  if (!row) throw new ProfileIdentityError("PROFILE_NOT_FOUND", `Profile ${expectedName} was not found.`);
  const matches = await profileRows(page).evaluateAll((nodes, name) => nodes.flatMap((node) => {
    if (!node.isConnected) return [];
    const firstLine = (node as HTMLElement).innerText?.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
    if (firstLine !== name) return [];
    const ids = [...node.querySelectorAll("[data-status-cell-id]")]
      .map((cell) => cell.getAttribute("data-status-cell-id"))
      .filter((value): value is string => Boolean(value));
    return [{ ids }];
  }), expectedName);
  const [match] = matches;
  const [profileId] = match?.ids ?? [];
  if (matches.length !== 1 || !match || match.ids.length !== 1
    || !profileId || !/^[a-f0-9]{24}$/.test(profileId)) {
    throw new ProfileIdentityError("PROFILE_ID_MISMATCH", "A unique exact Create row ID was not verified.");
  }
  return readVerifiedProfileIdentity(page, expectedName, profileId, timeoutMs);
}

export async function startVerifiedProfile(
  page: Page,
  expected: { profileId: string; profileName: string },
  operationToken: string,
  timeoutMs: number
): Promise<OwnedProfileStart> {
  await goToProfileList(page);
  const row = await revealProfileRow(page, expected.profileName, timeoutMs);
  if (!row) throw new ProfileIdentityError("PROFILE_NOT_FOUND", `Profile ${expected.profileName} was not found.`);
  const initialSnapshot = await snapshotProfileRow(row);
  identityFromProfileRowSnapshot(initialSnapshot, expected.profileName, expected.profileId);
  const fresh = await freshVerifiedRow(page, expected, initialSnapshot, timeoutMs);
  const identity = fresh.identity;
  if (identity.status === "running") {
    throw new ProfileIdentityError("PROFILE_ALREADY_RUNNING", `Profile ${expected.profileName} is already running and is not owned by this measurement.`);
  }
  if (identity.status !== "stopped") {
    throw new ProfileIdentityError("PROFILE_RUNTIME_UNKNOWN", `Profile ${expected.profileName} runtime state is unknown; start was refused.`);
  }
  const run = await rowButton(fresh.row, "Run");
  if (!run) throw new ProfileIdentityError("PROFILE_RUNTIME_UNKNOWN", `Run control for ${expected.profileName} was not found.`);
  const beforeClick = await snapshotProfileRow(fresh.row);
  validateFreshProfileRowSnapshots(initialSnapshot, beforeClick, expected.profileName, expected.profileId);
  await run.click();
  await page.waitForFunction(
    ({ name, id }) => {
      const rows = [...document.querySelectorAll("div.gologin-table-row")];
      return rows.some((item) => {
        const text = (item as HTMLElement).innerText.replace(/\r\n?/g, "\n").split("\n").map((line) => line.trim()).find(Boolean);
        return text === name && item.querySelectorAll("[data-status-cell-id]").length === 1 && item.querySelector("[data-status-cell-id]")?.getAttribute("data-status-cell-id") === id && /\bStop\b|running|starting/i.test((item as HTMLElement).innerText);
      });
    },
    { name: expected.profileName, id: expected.profileId },
    { timeout: Math.max(30000, timeoutMs) }
  );
  return { identity: { ...identity, status: "running" }, operationToken, startedByOperation: true };
}

export async function stopOwnedVerifiedProfile(
  page: Page,
  owned: OwnedProfileStart,
  operationToken: string,
  timeoutMs: number,
  shouldStop?: () => boolean,
  verifyProcess?: () => Promise<boolean>
): Promise<RuntimeState> {
  if (!owned.startedByOperation || !owned.operationToken || owned.operationToken !== operationToken) {
    throw new ProfileIdentityError("PROFILE_NOT_OWNED", `Refusing to stop ${owned.identity.profileName}: ownership was not verified.`);
  }
  return stopSelectedVerifiedProfile(page, owned.identity, timeoutMs, shouldStop, verifyProcess);
}

// Execute in a single renderer task so a virtualized locator cannot retarget
// between the last identity check and dispatch.
export function clickBoundStop(control: Element, expected: { name: string; id: string }): boolean {
  const row = control.closest<HTMLElement>("div.gologin-table-row");
  if (!row?.isConnected || !control.isConnected || control.matches(":disabled,[aria-disabled=true]")) return false;
  const rows = [...row.ownerDocument.querySelectorAll<HTMLElement>("div.gologin-table-row")];
  const same = rows.filter(item => item.innerText.split(/\r?\n/).map(line => line.trim()).find(Boolean) === expected.name);
  const ids = [...row.querySelectorAll("[data-status-cell-id]")];
  if (same.length !== 1 || same[0] !== row || ids.length !== 1 || ids[0]?.getAttribute("data-status-cell-id") !== expected.id
      || [...row.querySelectorAll("a[href*='#/update/']")].some(link => link.getAttribute("href")?.split("#/update/")[1]?.split(/[/?#]/)[0] !== expected.id)
      || (control as HTMLElement).innerText.trim() !== "Stop" || !control.getClientRects().length) return false;
  (control as HTMLElement).click();
  return true;
}

export class StopNotDispatchedError extends Error {
  readonly code = "AUTO_CREATE_STOP_NOT_DISPATCHED";
  constructor(cause: unknown) {
    super("Auto Create Stop was not dispatched.", { cause });
  }
}

export async function stopSelectedVerifiedProfile(
  page: Page,
  identity: VerifiedProfileIdentity,
  timeoutMs: number,
  shouldStop: (() => boolean) | undefined,
  verifyProcess: (() => Promise<boolean>) | undefined
): Promise<RuntimeState> {
  // A failed renderer request may already have clicked. Only failures before
  // entering that request (or an explicit false response) prove non-dispatch.
  let dispatchAttempted = false;
  try {
    await goToProfileList(page);
    const row = await revealProfileRow(page, identity.profileName, timeoutMs);
    if (!row) throw new ProfileIdentityError("PROFILE_NOT_FOUND", `Owned profile ${identity.profileName} was not found before stop.`);
    const initialSnapshot = await snapshotProfileRow(row);
    identityFromProfileRowSnapshot(initialSnapshot, identity.profileName, identity.profileId);
    const fresh = await freshVerifiedRow(page, {
      profileId: identity.profileId,
      profileName: identity.profileName
    }, initialSnapshot, timeoutMs);
    const current = fresh.identity;
    if (current.status === "stopped") return "stopped";
    if (current.status !== "running") {
      throw new ProfileIdentityError("PROFILE_RUNTIME_UNKNOWN", `Refusing to stop ${identity.profileName}: runtime state is unknown.`);
    }
    const stop = await rowButton(fresh.row, "Stop");
    if (!stop) throw new ProfileIdentityError("PROFILE_RUNTIME_UNKNOWN", `Stop control for ${identity.profileName} was not found.`);
    const beforeClick = await snapshotProfileRow(fresh.row);
    validateFreshProfileRowSnapshots(initialSnapshot, beforeClick, identity.profileName, identity.profileId);
    if ((verifyProcess && !await verifyProcess()) || (shouldStop && !shouldStop())) {
      throw new ProfileIdentityError("PROFILE_NOT_OWNED", `Refusing to stop ${identity.profileName}: workflow fence changed.`);
    }
    dispatchAttempted = true;
    if (verifyProcess) {
      const clicked = await stop.evaluate(clickBoundStop, { name: identity.profileName, id: identity.profileId });
      if (clicked === false) {
        dispatchAttempted = false;
        throw new ProfileIdentityError("PROFILE_NOT_OWNED", "Stop target changed before dispatch.");
      }
      if (clicked !== true) throw new Error("Stop renderer acknowledgement is missing.");
    } else {
      await stop.click();
    }
    await page.waitForFunction(
      ({ name, id }) => {
        const rows = [...document.querySelectorAll("div.gologin-table-row")];
        return rows.some((item) => {
          const text = (item as HTMLElement).innerText.replace(/\r\n?/g, "\n").split("\n").map((line) => line.trim()).find(Boolean);
          return text === name && item.querySelectorAll("[data-status-cell-id]").length === 1 && item.querySelector("[data-status-cell-id]")?.getAttribute("data-status-cell-id") === id && /\bRun\b|\bready\b|stopped/i.test((item as HTMLElement).innerText);
        });
      },
      { name: identity.profileName, id: identity.profileId },
      { timeout: Math.max(30000, timeoutMs) }
    );
    return "stopped";
  } catch (error) {
    if (!dispatchAttempted) throw new StopNotDispatchedError(error);
    // Never let an error from the renderer or ACK carry a retry authorization.
    if (error instanceof Error && "code" in error && error.code === "AUTO_CREATE_STOP_NOT_DISPATCHED") {
      throw new Error("Stop dispatch is unconfirmed.", { cause: error });
    }
    throw error;
  }
}

export async function stopProfile(page: Page, profile: string, timeoutMs: number): Promise<RuntimeState> {
  await goToProfileList(page);
  const row = await revealProfileRow(page, profile, timeoutMs);
  if (!row) return "unknown";
  const before = await rowInfo(row);
  if (before?.status === "stopped") return "stopped";
  const stop = await rowButton(row, "Stop");
  if (!stop) return before?.status ?? "unknown";
  await stop.click();
  await page.waitForFunction(
    (name) => {
      const rows = [...document.querySelectorAll("div.gologin-table-row")];
      const row = rows.find((item) => item.textContent?.includes(String(name)));
      return Boolean(row?.textContent?.match(/\bRun\b|\bready\b|stopped/i));
    },
    profile,
    { timeout: Math.max(30000, timeoutMs) }
  ).catch(() => undefined);
  return (await readProfileRuntime(page, profile))?.status ?? "unknown";
}

export async function startProfile(page: Page, profile: string, timeoutMs: number): Promise<RuntimeState> {
  await goToProfileList(page);
  const row = await revealProfileRow(page, profile, timeoutMs);
  if (!row) return "unknown";
  const before = await rowInfo(row);
  if (before?.status === "running") return "running";
  const run = await rowButton(row, "Run");
  if (!run) return before?.status ?? "unknown";
  await run.click();
  await page.waitForFunction(
    (name) => {
      const rows = [...document.querySelectorAll("div.gologin-table-row")];
      const row = rows.find((item) => item.textContent?.includes(String(name)));
      return Boolean(row?.textContent?.match(/\bStop\b|running|starting/i));
    },
    profile,
    { timeout: Math.max(30000, timeoutMs) }
  ).catch(() => undefined);
  return (await readProfileRuntime(page, profile))?.status ?? "unknown";
}

/** The only permitted table scroll: uncover Run from the observed sticky footer. */
export function uncoverRunFromObservedFooter(
  element: Element,
  expected: { profileName: string; profileId: string }
): boolean {
  const button = element as HTMLButtonElement;
  if (!button.isConnected || button.disabled || button.getAttribute("aria-disabled") === "true" || button.closest("[inert]")) return false;
  const row = button.closest("div.gologin-table-row") as HTMLElement | null;
  if (!row || row.innerText.trim().split(/\r?\n/)[0]?.trim() !== expected.profileName
    || /\bStop\b|running|starting/i.test(row.innerText) || !/\bRun\b|\bready\b|stopped/i.test(row.innerText)) return false;
  const matchingRows = [...document.querySelectorAll("div.gologin-table-row")].filter((item) =>
    Boolean(item.querySelector(`[data-status-cell-id="${expected.profileId}"]`)));
  if (matchingRows.length !== 1 || matchingRows[0] !== row) return false;
  // Keep this serialized callback self-contained: a locally named function
  // can receive esbuild keepNames helpers which do not exist in the browser.
  const rect = button.getBoundingClientRect();
  const buttonStyle = getComputedStyle(button);
  if (rect.width <= 0 || rect.height <= 0 || buttonStyle.display === "none" || buttonStyle.visibility === "hidden") return false;
  for (const modal of document.querySelectorAll('[role="dialog"],[aria-modal="true"],.ant-modal-wrap,.ant-drawer-mask')) {
    const modalRect = modal.getBoundingClientRect();
    const modalStyle = getComputedStyle(modal);
    if (modalRect.width > 0 && modalRect.height > 0 && modalStyle.display !== "none" && modalStyle.visibility !== "hidden") return false;
  }
  const x = rect.left + rect.width / 2;
  const y = rect.top + rect.height / 2;
  if (x < 0 || x >= innerWidth) return false;
  const offscreen = y < 0 || y >= innerHeight;
  const hit = offscreen ? null : document.elementFromPoint(x, y);
  const footer = hit?.closest(".e14xlxkr4");
  let footerTop: number | undefined;
  if (!offscreen) {
    if (!footer) return false;
    const footerRect = footer.getBoundingClientRect();
    const footerStyle = getComputedStyle(footer);
    if (footerRect.width <= 0 || footerRect.height <= 0 || footerStyle.display === "none"
      || footerStyle.visibility === "hidden" || footerStyle.position !== "sticky") return false;
    if (x < footerRect.left || x >= footerRect.right || y < footerRect.top || y >= footerRect.bottom) return false;
    footerTop = footerRect.top;
  }
  // Never mutate the document, horizontal scroll, or an unrelated container.
  let container = button.parentElement;
  while (container && container !== document.body && container !== document.documentElement && container !== document.scrollingElement) {
    const style = getComputedStyle(container);
    if (/^(auto|scroll)$/.test(style.overflowY) && container.scrollHeight > container.clientHeight) break;
    container = container.parentElement;
  }
  if (!container || container === document.body || container === document.documentElement || container === document.scrollingElement) return false;
  if (footer && !container.contains(footer)) return false;
  // Offscreen recovery is restricted to the observed virtualized list itself.
  if (offscreen && (!container.classList.contains("ReactVirtualized__Grid")
    || !container.classList.contains("ReactVirtualized__List"))) {
    const virtualList = row.closest(".ReactVirtualized__Grid.ReactVirtualized__List");
    if (!container.classList.contains("eiga44m7") || !virtualList || !container.contains(virtualList)) return false;
    let observedStickyFooter = false;
    for (const candidate of container.querySelectorAll(".e14xlxkr4")) {
      const candidateRect = candidate.getBoundingClientRect();
      const candidateStyle = getComputedStyle(candidate);
      if (candidateStyle.position === "sticky" && candidateStyle.display !== "none" && candidateStyle.visibility !== "hidden"
        && candidateRect.width > 0 && candidateRect.height > 0) observedStickyFooter = true;
    }
    if (!observedStickyFooter) return false;
  }
  const bounds = container.getBoundingClientRect();
  const top = Math.max(0, bounds.top + container.clientTop);
  let bottom = Math.min(innerHeight, bounds.bottom);
  if (offscreen) {
    for (const observedFooter of container.querySelectorAll(".e14xlxkr4")) {
      const footerBounds = observedFooter.getBoundingClientRect();
      const style = getComputedStyle(observedFooter);
      if (style.position === "sticky" && style.display !== "none" && style.visibility !== "hidden"
        && footerBounds.width > 0 && footerBounds.height > 0 && x >= footerBounds.left && x < footerBounds.right
        && footerBounds.top > top && footerBounds.top < bottom) bottom = footerBounds.top;
    }
  }
  const targetY = footerTop !== undefined ? footerTop - 8 : y >= innerHeight ? bottom - 8 : top + 8;
  if (targetY <= top || targetY >= bottom) return false;
  const distance = y > targetY ? Math.ceil(y - targetY) : Math.floor(y - targetY);
  const before = container.scrollTop;
  if (distance === 0 || before + distance < 0 || before + distance > container.scrollHeight - container.clientHeight) return false;
  container.scrollTop = before + distance;
  return true;
}

/**
 * Click Run for one exact profile and return as soon as GoLogin accepts the
 * click. This deliberately does not wait for Orbita to reach running state so
 * callers can dispatch the next profile without being blocked by this one.
 */
export async function requestProfileStart(
  page: Page,
  profile: string,
  timeoutMs = 0,
  options: ProfileStartRequestOptions = {}
): Promise<ProfileStartDispatch> {
  setCreationActionContext(page, { phase: "login", profile, attemptId: undefined });
  options.signal?.throwIfAborted();
  const lookupStartedAt = Date.now();
  let searchResolution: ProfileSearchResolutionDiagnostics | undefined;
  const finish = (result: Omit<ProfileStartDispatch, "lookupElapsedMs" | "searchResolution">): ProfileStartDispatch => ({
    ...result,
    lookupElapsedMs: Math.max(0, Date.now() - lookupStartedAt),
    searchResolution
  });
  // Quick Create leaves GoLogin on the profile list. Re-running the global
  // "UI settled" navigation wait for every profile serialized otherwise
  // independent Run clicks for several seconds each. Navigate only when the
  // route actually requires it; revealProfileRow still performs a fresh,
  // exact rendered-row lookup below.
  if (!/#\/profileList/.test(page.url())) await goToProfileList(page);
  let row = await revealProfileRow(page, profile, {
    timeoutMs: Math.max(0, timeoutMs),
    expectedId: options.expectedProfileId,
    preferExactSearch: false,
    // Run dispatch must not wait for an optional Search control to appear.
    // Current rendered rows are verified below; misses join the batch retry.
    searchDetectionTimeoutMs: 0,
    preferCurrentViewport: true,
    searchMemo: options.searchMemo,
    signal: options.signal,
    onSearchResolution: async (diagnostics) => {
      searchResolution = diagnostics;
      await options.onSearchResolution?.(diagnostics);
    }
  });
  // Use optional Search only when the exact profile is not already rendered.
  // The common newly-created batch has all Run buttons in the current list.
  if (!row && !options.expectedProfileId) {
    row = await revealProfileRow(page, profile, {
      timeoutMs: 0,
      preferExactSearch: true,
      searchDetectionTimeoutMs: 0,
      searchMemo: options.searchMemo,
      signal: options.signal,
      onSearchResolution: async (diagnostics) => {
        searchResolution = diagnostics;
        await options.onSearchResolution?.(diagnostics);
      }
    });
  }
  if (!row) {
    return finish({
      profile,
      status: "unavailable",
      errorCode: "PROFILE_NOT_FOUND",
      retryable: true
    });
  }

  const initialSnapshot = await snapshotProfileRow(row);
  const initialIdentity = identityFromProfileRowSnapshot(
    initialSnapshot,
    profile,
    options.expectedProfileId
  );
  if (initialIdentity.status === "running") {
    return finish({ profile, profileId: initialIdentity.profileId, status: "already_running" });
  }
  if (initialIdentity.status !== "stopped") {
    return finish({
      profile,
      profileId: initialIdentity.profileId,
      status: "unavailable",
      errorCode: "PROFILE_RUNTIME_UNKNOWN",
      retryable: true
    });
  }

  // Both the exact-ID and exact-name reveal paths already re-query rows and
  // validate two connected identity snapshots. Reuse that proof for either
  // path, retaining the fresh identity and actionability check before click.
  let fresh: { row: Locator; identity: VerifiedProfileIdentity } = { row, identity: initialIdentity };
  if (fresh.identity.status === "running") {
    return finish({ profile, profileId: fresh.identity.profileId, status: "already_running" });
  }
  if (fresh.identity.status !== "stopped") {
    return finish({
      profile,
      profileId: fresh.identity.profileId,
      status: "unavailable",
      errorCode: "PROFILE_RUNTIME_UNKNOWN",
      retryable: true
    });
  }

  let run = await rowButton(fresh.row, "Run");
  if (!run) {
    const buttons = fresh.row.getByRole("button", { name: "Run", exact: true }).filter({ visible: true });
    const textControls = fresh.row.getByText("Run", { exact: true }).filter({ visible: true });
    const count = Math.max(await buttons.count(), await textControls.count());
    return finish({
      profile,
      profileId: fresh.identity.profileId,
      status: "unavailable",
      errorCode: "RUN_CONTROL_UNAVAILABLE",
      runControlReason: count > 1 ? "ambiguous" : "missing",
      retryable: true
    });
  }
  const beforeClick = await snapshotProfileRow(fresh.row);
  const beforeClickIdentity = validateFreshProfileRowSnapshots(
    initialSnapshot, beforeClick, profile, fresh.identity.profileId
  );
  if (beforeClickIdentity.status === "running") return finish({ profile, profileId: fresh.identity.profileId, status: "already_running" });
  if (beforeClickIdentity.status !== "stopped") return finish({ profile, profileId: fresh.identity.profileId,
    status: "unavailable", errorCode: "PROFILE_RUNTIME_UNKNOWN", retryable: false });
  // GoLogin ignores an untrusted HTMLElement.click() for some freshly-created
  // rows. Validate the exact control ourselves so Playwright does not spend
  // seconds re-scrolling the virtual table, then dispatch a real trusted mouse
  // event with actionability bypassed. This remains selector-bound: no screen
  // coordinates or ambiguous row lookup are used.
  const checkRunControl = (element: Element) => {
    const button = element as HTMLButtonElement;
    if (!button.isConnected) return "detached" as const;
    if (button.disabled || button.getAttribute("aria-disabled") === "true" || button.closest("[inert]")) return "disabled" as const;
    const rect = button.getBoundingClientRect();
    const style = getComputedStyle(button);
    if (!rect.width || !rect.height || style.display === "none" || style.visibility === "hidden") return "hidden" as const;
    const x = rect.left + (rect.width / 2);
    const y = rect.top + (rect.height / 2);
    if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return "offscreen" as const;
    for (let ancestor = button.parentElement; ancestor; ancestor = ancestor.parentElement) {
      const parentStyle = getComputedStyle(ancestor);
      const bounds = ancestor.getBoundingClientRect();
      const clipsX = /^(auto|scroll|hidden|clip)$/.test(parentStyle.overflowX);
      const clipsY = /^(auto|scroll|hidden|clip)$/.test(parentStyle.overflowY);
      if ((clipsX && (x < bounds.left || x >= bounds.right))
        || (clipsY && (y < bounds.top || y >= bounds.bottom))) return "clipped" as const;
    }
    const hit = document.elementFromPoint(x, y);
    return hit && (hit === button || button.contains(hit)) ? "ready" as const : "occluded" as const;
  };
  let clickReady = await run.evaluate(checkRunControl);
  let footerRecoveryAttempted = false;
  if ((clickReady === "occluded" || clickReady === "offscreen") && options.expectedProfileId) {
    options.signal?.throwIfAborted();
    if (options.shouldStart && !options.shouldStart()) return finish({ profile, profileId: fresh.identity.profileId,
      status: "unavailable", errorCode: "PROFILE_START_NOT_NEEDED", retryable: false });
    footerRecoveryAttempted = await run.evaluate(uncoverRunFromObservedFooter, {
      profileName: profile, profileId: options.expectedProfileId
    });
    options.signal?.throwIfAborted();
    if (footerRecoveryAttempted) {
      // Virtualization may replace or reorder rows after the container moves.
      // Drop both locators and require two fresh exact-name/ID snapshots.
      const firstRow = await revealProfileRow(page, profile, { expectedId: options.expectedProfileId, timeoutMs: 0, signal: options.signal });
      if (!firstRow) return finish({ profile, profileId: options.expectedProfileId, status: "unavailable",
        errorCode: "PROFILE_NOT_FOUND", retryable: true });
      const firstSnapshot = await snapshotProfileRow(firstRow);
      validateFreshProfileRowSnapshots(initialSnapshot, firstSnapshot, profile, options.expectedProfileId);
      const secondRow = await revealProfileRow(page, profile, { expectedId: options.expectedProfileId, timeoutMs: 0, signal: options.signal });
      if (!secondRow) return finish({ profile, profileId: options.expectedProfileId, status: "unavailable",
        errorCode: "PROFILE_NOT_FOUND", retryable: true });
      fresh = { row: secondRow, identity: validateFreshProfileRowSnapshots(firstSnapshot, await snapshotProfileRow(secondRow), profile, options.expectedProfileId) };
      if (fresh.identity.status === "running") return finish({ profile, profileId: fresh.identity.profileId, status: "already_running" });
      if (fresh.identity.status !== "stopped") return finish({ profile, profileId: fresh.identity.profileId,
        status: "unavailable", errorCode: "PROFILE_RUNTIME_UNKNOWN", retryable: false });
      run = await rowButton(fresh.row, "Run");
      if (!run) return finish({ profile, profileId: fresh.identity.profileId, status: "unavailable",
        errorCode: "RUN_CONTROL_UNAVAILABLE", runControlReason: "missing", retryable: true });
      const finalIdentity = validateFreshProfileRowSnapshots(firstSnapshot, await snapshotProfileRow(fresh.row), profile, options.expectedProfileId);
      if (finalIdentity.status === "running") return finish({ profile, profileId: finalIdentity.profileId, status: "already_running" });
      if (finalIdentity.status !== "stopped") return finish({ profile, profileId: finalIdentity.profileId,
        status: "unavailable", errorCode: "PROFILE_RUNTIME_UNKNOWN", retryable: false });
      clickReady = await run.evaluate(checkRunControl);
    }
  }
  if (clickReady !== "ready") {
    return finish({
      profile,
      profileId: fresh.identity.profileId,
      status: "unavailable",
      errorCode: "RUN_CONTROL_UNAVAILABLE",
      runControlReason: clickReady,
      // No Run has been dispatched. A bounded retry can re-query the exact
      // stopped owner after the virtual table finishes rendering.
      retryable: true
    });
  }
  options.signal?.throwIfAborted();
  if (options.shouldStart && !options.shouldStart()) {
    return finish({ profile, profileId: fresh.identity.profileId, status: "unavailable",
      errorCode: "PROFILE_START_NOT_NEEDED", retryable: false });
  }
  options.signal?.throwIfAborted();
  try {
    await run.click({ force: true, timeout: 2_000, noWaitAfter: true });
  } catch (error) {
    options.signal?.throwIfAborted();
    throw new ProfileStartClickError(fresh.identity.profileId, profile, error);
  }
  return finish({ profile, profileId: fresh.identity.profileId, status: "requested" });
}
