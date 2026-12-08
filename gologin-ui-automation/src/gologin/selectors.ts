import type { Locator, Page } from "playwright";
import {
  identityFromProfileRowSnapshot,
  ProfileIdentityError,
  profileIdFromSnapshot,
  readRenderedLines,
  snapshotProfileRow,
  validateFreshProfileRowSnapshots,
  type ProfileRowSnapshot,
  type VerifiedProfileIdentity
} from "./profileIdentity.js";
import { visibleFirst } from "./formControls.js";

export const uiText = {
  addProfile: "Add profile",
  addMultiple: "Add multiple profiles",
  defaultSettings: "Edit default profile settings",
  createProfile: "Create Profile",
  allProfiles: "All profiles",
  advanced: "Advanced",
  profileSettings: "Settings"
} as const;

export const placeholders = {
  profileName: "Profile Name",
  folder: "No folder",
  userAgentCreate: "User-Agent",
  userAgentExisting: "Enter user agent",
  acceptLanguage: "Accept language",
  platform: "Platform",
  startUrl: "Add start URL",
  launchArgs: /Launch arguments/,
  customDns: "Custom DNS",
  proxyHost: "IP Address",
  proxyPort: "port",
  proxyUsername: "Proxy Username",
  proxyPassword: "Proxy Password",
  extensionSearch: "Search extensions..."
} as const;

export function addProfileButton(page: Page) {
  return page.getByRole("button", { name: uiText.addProfile, exact: true });
}

export function profileRows(page: Page) {
  // GoLogin 4.3.3 has no useful row role. This is the only version-specific fallback.
  return page.locator("div.gologin-table-row");
}

export function profileRowByName(page: Page, name: string) {
  return page.getByText(name, { exact: true }).locator(
    'xpath=ancestor::div[contains(concat(" ", normalize-space(@class), " "), " gologin-table-row ")][1]'
  ).first();
}

export interface ProfileRowPollDiagnostics {
  pollNumber: number;
  elapsedMs: number;
  visibleRowCount: number;
  tableLoading: boolean;
  route: string;
  searchApplied: boolean;
  scrollPosition: number | null;
  targetFound: boolean;
  finalPoll?: boolean;
}

export interface RevealProfileRowOptions {
  timeoutMs?: number;
  expectedId?: string;
  /** Apply GoLogin's exact profile-name filter before reading rendered rows. */
  preferExactSearch?: boolean;
  /** Batch-scoped best-effort Search availability cache. */
  searchMemo?: ProfileSearchMemo;
  /** Maximum time spent detecting an already-visible Search input. */
  searchDetectionTimeoutMs?: number;
  onSearchResolution?: (diagnostics: ProfileSearchResolutionDiagnostics) => void | Promise<void>;
  /**
   * Compatibility hint retained for callers. Automatic table scrolling is
   * disabled; every lookup uses only a fresh rendered-row snapshot.
   */
  preferCurrentViewport?: boolean;
  signal?: AbortSignal;
  onPoll?: (diagnostics: ProfileRowPollDiagnostics) => void | Promise<void>;
  now?: () => number;
  wait?: (delayMs: number, previousSignature: string) => Promise<void>;
}

export class ProfileRowSearchError extends Error {
  constructor(
    public readonly code: "DUPLICATE_PROFILE_NAME_DETECTED",
    message: string,
    public readonly profileIds: string[] = []
  ) {
    super(message);
    this.name = "ProfileRowSearchError";
  }
}

interface ExactRowEvidence {
  row: Locator;
  snapshot: ProfileRowSnapshot;
  identity: VerifiedProfileIdentity;
  scrollPosition: number | null;
}

interface ProfileTableScan {
  matches: ExactRowEvidence[];
  visibleRowCount: number;
  tableLoading: boolean;
  scrollPosition: number | null;
  signature: string;
}

export const PROFILE_SEARCH_DETECTION_TIMEOUT_MS = 1_250;

export interface ProfileSearchMemo {
  scopeKey?: string;
  availability: "unknown" | "available" | "unavailable";
}

export interface ProfileSearchResolutionDiagnostics {
  route: string;
  elapsedMs: number;
  detectionTimeoutMs: number;
  outcome: "applied" | "unavailable" | "skipped";
  reason:
    | "visible_search_input"
    | "search_input_not_visible_before_deadline"
    | "search_input_became_hidden"
    | "search_input_unusable"
    | "memoized_search_unavailable";
  memoized: boolean;
  scopeResetReason?: "route_or_document_changed";
}

export function createProfileSearchMemo(): ProfileSearchMemo {
  return { availability: "unknown" };
}

export async function runNoScrollProfileRowSearchPlan<T>(input: {
  scanCurrentViewport: () => Promise<T | null>;
}): Promise<{ result: T | null; usedAutomaticScroll: false }> {
  return { result: await input.scanCurrentViewport(), usedAutomaticScroll: false };
}

interface FreshPollScan<T> {
  value?: T;
  diagnostics: Omit<ProfileRowPollDiagnostics, "pollNumber" | "elapsedMs">;
  signature: string;
}

function safePageRoute(page: Page): string {
  try {
    const url = new URL(page.url());
    return url.hash || url.pathname;
  } catch {
    return "unknown";
  }
}

export function exactProfileIdentitiesFromSnapshots(
  snapshots: ProfileRowSnapshot[],
  expectedName: string,
  expectedId?: string
): VerifiedProfileIdentity[] {
  const matches = new Map<string, VerifiedProfileIdentity>();
  for (const snapshot of snapshots) {
    if ((readRenderedLines(snapshot)[0] ?? "") !== expectedName) continue;
    if (!profileIdFromSnapshot(snapshot)) continue;
    try {
      const identity = identityFromProfileRowSnapshot(snapshot, expectedName, expectedId);
      matches.set(identity.profileId, identity);
    } catch (error) {
      if (error instanceof ProfileIdentityError && error.code === "PROFILE_ROW_DISCONNECTED") continue;
      throw error;
    }
  }
  const unique = [...matches.values()];
  if (unique.length > 1) {
    throw new ProfileRowSearchError(
      "DUPLICATE_PROFILE_NAME_DETECTED",
      `More than one exact row exists for profile ${expectedName}; selection was refused.`,
      unique.map((identity) => identity.profileId)
    );
  }
  return unique;
}

export async function pollFreshSnapshots<T>(input: {
  timeoutMs: number;
  scan: () => Promise<FreshPollScan<T>>;
  wait: (delayMs: number, previousSignature: string) => Promise<void>;
  now?: () => number;
  signal?: AbortSignal;
  onPoll?: (diagnostics: ProfileRowPollDiagnostics) => void | Promise<void>;
}): Promise<T | null> {
  const now = input.now ?? Date.now;
  const startedAt = now();
  const deadline = startedAt + Math.max(0, input.timeoutMs);
  let pollNumber = 0;
  while (true) {
    input.signal?.throwIfAborted();
    pollNumber += 1;
    const scanned = await input.scan();
    const elapsedMs = Math.max(0, now() - startedAt);
    const remaining = deadline - now();
    await input.onPoll?.({
      pollNumber,
      elapsedMs,
      ...scanned.diagnostics,
      finalPoll: scanned.value === undefined && remaining <= 0
    });
    if (scanned.value !== undefined) return scanned.value;
    if (remaining <= 0) return null;
    const interval = elapsedMs < 3000 ? 200 : Math.min(600, 400 + Math.floor((elapsedMs - 3000) / 5000) * 100);
    await input.wait(Math.min(interval, remaining), scanned.signature);
  }
}

async function tableLoading(page: Page): Promise<boolean> {
  const indicators = page.locator('[aria-busy="true"],[role="progressbar"],.loading,.spinner');
  for (let index = 0; index < await indicators.count().catch(() => 0); index += 1) {
    if (await indicators.nth(index).isVisible().catch(() => false)) return true;
  }
  return false;
}

async function visibleProfileSearchInput(page: Page, timeoutMs = 0): Promise<Locator | null> {
  const inputs = page.getByPlaceholder("Search...");
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (true) {
    const visible = await visibleFirst(inputs);
    if (visible) return visible;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return null;
    await page.waitForTimeout(Math.min(25, remaining));
  }
}

async function profileSearchScope(page: Page): Promise<{ route: string; key: string }> {
  const route = safePageRoute(page);
  const documentTimeOrigin = await page.evaluate(() => performance.timeOrigin).catch(() => "unknown");
  return { route, key: `${route}|${documentTimeOrigin}` };
}

export async function applyExactProfileNameFilter(
  page: Page,
  profileName: string,
  options: {
    memo?: ProfileSearchMemo;
    detectionTimeoutMs?: number;
    onResolution?: (diagnostics: ProfileSearchResolutionDiagnostics) => void | Promise<void>;
  } = {}
): Promise<boolean> {
  const startedAt = Date.now();
  const detectionTimeoutMs = Math.min(
    1_500,
    Math.max(0, options.detectionTimeoutMs ?? PROFILE_SEARCH_DETECTION_TIMEOUT_MS)
  );
  const scope = await profileSearchScope(page);
  let scopeResetReason: ProfileSearchResolutionDiagnostics["scopeResetReason"];
  if (options.memo && options.memo.scopeKey !== scope.key) {
    if (options.memo.scopeKey !== undefined) scopeResetReason = "route_or_document_changed";
    options.memo.scopeKey = scope.key;
    options.memo.availability = "unknown";
  }
  const report = async (
    outcome: ProfileSearchResolutionDiagnostics["outcome"],
    reason: ProfileSearchResolutionDiagnostics["reason"],
    memoized: boolean
  ) => options.onResolution?.({
    route: scope.route,
    elapsedMs: Math.max(0, Date.now() - startedAt),
    detectionTimeoutMs,
    outcome,
    reason,
    memoized,
    scopeResetReason
  });

  if (options.memo?.availability === "unavailable") {
    await report("skipped", "memoized_search_unavailable", true);
    return false;
  }

  let search = await visibleProfileSearchInput(page, detectionTimeoutMs);
  if (!search) {
    if (options.memo) options.memo.availability = "unavailable";
    await report("unavailable", "search_input_not_visible_before_deadline", false);
    return false;
  }

  // Re-query the duplicate placeholder set immediately before use. GoLogin can
  // retain a hidden Search input while rendering a second visible one.
  search = await visibleFirst(page.getByPlaceholder("Search..."));
  if (!search) {
    if (options.memo) options.memo.availability = "unavailable";
    await report("unavailable", "search_input_became_hidden", false);
    return false;
  }

  try {
    const current = await search.inputValue({ timeout: 500 });
    if (current !== profileName) {
      await search.fill(profileName, { timeout: 500 });
      // This remains a render debounce only. Exact row identity and all caller
      // deadlines are unchanged.
      await page.waitForTimeout(200);
    }
  } catch {
    if (options.memo) options.memo.availability = "unavailable";
    await report("unavailable", "search_input_unusable", false);
    return false;
  }

  if (options.memo) options.memo.availability = "available";
  await report("applied", "visible_search_input", false);
  return true;
}

async function visibleExactRows(
  page: Page,
  expectedName: string,
  expectedId: string | undefined,
  scrollPosition: number | null
): Promise<{ matches: ExactRowEvidence[]; visibleRowCount: number; signature: string }> {
  const matches: ExactRowEvidence[] = [];
  const rows = profileRows(page);
  const renderedRows = await rows.evaluateAll((elements) => elements.flatMap((element, index) => {
    const item = element as HTMLElement;
    const style = getComputedStyle(item);
    const rect = item.getBoundingClientRect();
    if (
      !item.isConnected
      || style.visibility === "hidden"
      || style.visibility === "collapse"
      || rect.width <= 0
      || rect.height <= 0
    ) return [];
    const cells = element.querySelectorAll('[role="cell"],td,[data-field],[data-column-id]');
    const renderedText = typeof item.innerText === "string" ? item.innerText : "";
    return [{
      index,
      snapshot: {
        renderedText,
        cellTexts: [...cells].map((cell) => {
          const cellItem = cell as HTMLElement;
          return typeof cellItem.innerText === "string" ? cellItem.innerText : "";
        }),
        html: element.outerHTML,
        rowText: renderedText,
        connected: element.isConnected
      }
    }];
  }));
  const signatureParts: string[] = [];
  for (const candidate of renderedRows) {
    const { index, snapshot } = candidate;
    const renderedName = readRenderedLines(snapshot)[0] ?? "";
    signatureParts.push(`${renderedName}:${snapshot.connected ? "1" : "0"}`);
    if (renderedName !== expectedName) continue;
    const identity = exactProfileIdentitiesFromSnapshots([snapshot], expectedName, expectedId)[0];
    if (identity) matches.push({ row: rows.nth(index), snapshot, identity, scrollPosition });
  }
  return {
    matches,
    visibleRowCount: renderedRows.length,
    signature: signatureParts.join("|")
  };
}

function uniqueMatches(matches: ExactRowEvidence[], expectedName: string): ExactRowEvidence[] {
  const byId = new Map<string, ExactRowEvidence>();
  for (const match of matches) byId.set(match.identity.profileId, match);
  const unique = [...byId.values()];
  if (unique.length > 1) {
    throw new ProfileRowSearchError(
      "DUPLICATE_PROFILE_NAME_DETECTED",
      `More than one exact row exists for profile ${expectedName}; selection was refused.`,
      unique.map((match) => match.identity.profileId)
    );
  }
  return unique;
}

async function waitForProfileRowsRender(page: Page, delayMs: number, previousSignature: string): Promise<void> {
  const baseline = await page.evaluate(() => {
    const rows = [...document.querySelectorAll("div.gologin-table-row")];
    return `${location.hash}|${rows.map((row) => {
      const item = row as HTMLElement;
      return `${item.innerText || ""}:${item.isConnected ? "1" : "0"}`;
    }).join("|")}`;
  }).catch(() => previousSignature);
  await page.waitForFunction(
    (previous) => {
      const rows = [...document.querySelectorAll("div.gologin-table-row")];
      const signature = `${location.hash}|${rows.map((row) => {
        const item = row as HTMLElement;
        return `${item.innerText || ""}:${item.isConnected ? "1" : "0"}`;
      }).join("|")}`;
      return signature !== previous;
    },
    baseline,
    { timeout: Math.max(1, delayMs), polling: Math.min(100, Math.max(25, delayMs)) }
  ).catch(() => undefined);
}

async function scanCurrentViewportOnce(
  page: Page,
  expectedName: string,
  expectedId: string | undefined
): Promise<ProfileTableScan | null> {
  if (expectedId && /^[a-f0-9]{24}$/i.test(expectedId)) {
    // GoLogin 4.6.0 exposes the persistent profile ID on the row's status
    // cell. Prefer that stable data attribute when the caller already owns a
    // confirmed ID, then retain the same two-snapshot identity validation used
    // by the table scan. Older DOM versions safely fall back below.
    const exactRows = profileRows(page).filter({
      has: page.locator(`[data-status-cell-id="${expectedId.toLowerCase()}"]`)
    });
    const visibleRows: Locator[] = [];
    for (let index = 0; index < await exactRows.count(); index += 1) {
      const row = exactRows.nth(index);
      if (await row.isVisible().catch(() => false)) visibleRows.push(row);
    }
    if (visibleRows.length > 1) {
      throw new ProfileRowSearchError(
        "DUPLICATE_PROFILE_NAME_DETECTED",
        `More than one rendered row exposes profile ID ${expectedId}; selection was refused.`,
        [expectedId]
      );
    }
    const firstRow = visibleRows[0];
    if (firstRow) {
      const firstSnapshot = await snapshotProfileRow(firstRow);
      const firstIdentity = exactProfileIdentitiesFromSnapshots(
        [firstSnapshot],
        expectedName,
        expectedId
      )[0];
      const freshRows = profileRows(page).filter({
        has: page.locator(`[data-status-cell-id="${expectedId.toLowerCase()}"]`)
      });
      if (firstIdentity && await freshRows.count() === 1) {
        const freshRow = freshRows.first();
        if (await freshRow.isVisible().catch(() => false)) {
          const freshSnapshot = await snapshotProfileRow(freshRow);
          const freshIdentity = exactProfileIdentitiesFromSnapshots(
            [freshSnapshot],
            expectedName,
            expectedId
          )[0];
          if (freshIdentity && freshSnapshot.connected) {
            validateFreshProfileRowSnapshots(
              firstSnapshot,
              freshSnapshot,
              expectedName,
              expectedId
            );
            return {
              matches: [{
                row: freshRow,
                snapshot: freshSnapshot,
                identity: freshIdentity,
                scrollPosition: null
              }],
              visibleRowCount: 1,
              tableLoading: await tableLoading(page),
              scrollPosition: null,
              signature: `${safePageRoute(page)}|profile-id:${expectedId}`
            };
          }
        }
      }
    }
  }
  const first = await visibleExactRows(page, expectedName, expectedId, null);
  const firstMatches = uniqueMatches(first.matches, expectedName);
  const found = firstMatches[0];
  if (!found) return null;

  // Re-query every visible row so a table re-render cannot leave the
  // caller holding the snapshot/locator that was observed above.
  const second = await visibleExactRows(page, expectedName, expectedId, null);
  const secondMatches = uniqueMatches(second.matches, expectedName);
  const current = secondMatches[0];
  if (!current || !current.snapshot.connected) return null;
  validateFreshProfileRowSnapshots(
    found.snapshot,
    current.snapshot,
    expectedName,
    current.identity.profileId
  );
  return {
    matches: [current],
    visibleRowCount: second.visibleRowCount,
    tableLoading: await tableLoading(page),
    scrollPosition: null,
    signature: `${safePageRoute(page)}|viewport:${second.signature}`
  };
}

async function scanProfileTableOnce(
  page: Page,
  expectedName: string,
  expectedId: string | undefined
): Promise<ProfileTableScan> {
  const planned = await runNoScrollProfileRowSearchPlan({
    scanCurrentViewport: () => scanCurrentViewportOnce(page, expectedName, expectedId)
  });
  if (!planned.result) {
    const visible = await visibleExactRows(page, expectedName, expectedId, null);
    return {
      matches: [],
      visibleRowCount: visible.visibleRowCount,
      tableLoading: await tableLoading(page),
      scrollPosition: null,
      signature: `${safePageRoute(page)}|no-scroll:${visible.signature}`
    };
  }
  return planned.result;
}

export async function revealProfileRow(
  page: Page,
  name: string,
  timeoutOrOptions: number | RevealProfileRowOptions = 30000
): Promise<Locator | null> {
  const options: RevealProfileRowOptions = typeof timeoutOrOptions === "number"
    ? { timeoutMs: timeoutOrOptions }
    : timeoutOrOptions;
  const timeoutMs = options.timeoutMs ?? 30000;
  const now = options.now ?? Date.now;
  const searchApplied = options.preferExactSearch !== false && !options.expectedId
    ? await applyExactProfileNameFilter(page, name, {
        memo: options.searchMemo,
        detectionTimeoutMs: options.searchDetectionTimeoutMs,
        onResolution: options.onSearchResolution
      }).catch(() => false)
    : false;
  return pollFreshSnapshots({
    timeoutMs,
    now,
    signal: options.signal,
    onPoll: options.onPoll,
    scan: async () => {
      const scanned = await scanProfileTableOnce(page, name, options.expectedId);
      return {
        value: scanned.matches[0]?.row,
        diagnostics: {
          visibleRowCount: scanned.visibleRowCount,
          tableLoading: scanned.tableLoading,
          route: safePageRoute(page),
          searchApplied,
          scrollPosition: scanned.scrollPosition,
          targetFound: scanned.matches.length === 1
        },
        signature: scanned.signature
      };
    },
    wait: options.wait ?? ((delayMs, previousSignature) => waitForProfileRowsRender(page, delayMs, previousSignature))
  });
}

export function actionText(page: Page, name: string) {
  return page.getByText(name, { exact: true }).first();
}
