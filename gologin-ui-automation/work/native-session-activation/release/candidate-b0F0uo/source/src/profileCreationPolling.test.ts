import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Page } from "playwright";
import {
  applyExactProfileNameFilter,
  createProfileSearchMemo,
  exactProfileIdentitiesFromSnapshots,
  pollFreshSnapshots,
  PROFILE_SEARCH_DETECTION_TIMEOUT_MS,
  ProfileRowSearchError,
  runNoScrollProfileRowSearchPlan,
  type ProfileRowPollDiagnostics,
  type ProfileSearchResolutionDiagnostics
} from "./gologin/selectors.js";
import type { ProfileRowSnapshot } from "./gologin/profileIdentity.js";
import { visibleFirst } from "./gologin/formControls.js";
import {
  ProfileCreationRejectedError,
  runProfileCreationFlow
} from "./gologin/profileCreationFlow.js";
import {
  creationPollLogger,
  profileCreationTerminalWriter,
  shouldReconcileCreationBeforeSubmit,
  shouldSettleProfileListAfterCreation,
  type ProfileCreationOutcome
} from "./gologin/profiles.js";
import {
  readProfileCreationNames,
  readProfileCreationLedgerForTest,
  recordProfileCreationAttempt,
  type ProfileCreationLedgerEntry
} from "./core/profileCreationLedger.js";
import { Logger, type LogRecord } from "./utils/logger.js";

const PROFILE_ID = "1234567890abcdef12345678";
const OTHER_ID = "abcdef1234567890abcdef12";

test("visible control selection skips a hidden first duplicate", async () => {
  const candidates = [
    { id: "hidden", isVisible: async () => false },
    { id: "visible", isVisible: async () => true }
  ];
  const locator = {
    count: async () => candidates.length,
    nth: (index: number) => candidates[index]
  } as unknown as Parameters<typeof visibleFirst>[0];
  const selected = await visibleFirst(locator);
  assert.equal(selected, candidates[1]);
});

test("Search detection is bounded to the requested fail-fast window", () => {
  assert.equal(PROFILE_SEARCH_DETECTION_TIMEOUT_MS, 1_250);
});

test("unavailable Search is memoized for the batch and reset on route change", async () => {
  let route = "#/profileList";
  let timeOrigin = 100;
  let value = "";
  let placeholderQueries = 0;
  let candidates: Array<{ isVisible: () => Promise<boolean>; inputValue: () => Promise<string>; fill: (next: string) => Promise<void> }> = [];
  const page = {
    url: () => `http://localhost/${route}`,
    evaluate: async () => timeOrigin,
    waitForTimeout: async () => undefined,
    getByPlaceholder: () => {
      placeholderQueries += 1;
      return {
        count: async () => candidates.length,
        nth: (index: number) => candidates[index]
      };
    }
  } as unknown as Page;
  const visibleSearch = {
    isVisible: async () => true,
    inputValue: async () => value,
    fill: async (next: string) => { value = next; }
  };
  const memo = createProfileSearchMemo();
  const diagnostics: ProfileSearchResolutionDiagnostics[] = [];

  assert.equal(await applyExactProfileNameFilter(page, "profile-01", {
    memo,
    detectionTimeoutMs: 0,
    onResolution: (entry) => { diagnostics.push(entry); }
  }), false);
  const queriesAfterDetection = placeholderQueries;
  candidates = [visibleSearch];

  assert.equal(await applyExactProfileNameFilter(page, "profile-02", {
    memo,
    detectionTimeoutMs: 0,
    onResolution: (entry) => { diagnostics.push(entry); }
  }), false);
  assert.equal(placeholderQueries, queriesAfterDetection);
  assert.equal(diagnostics.at(-1)?.reason, "memoized_search_unavailable");

  route = "#/other-profile-list";
  assert.equal(await applyExactProfileNameFilter(page, "Profile-UPPER", {
    memo,
    detectionTimeoutMs: 0,
    onResolution: (entry) => { diagnostics.push(entry); }
  }), true);
  assert.equal(value, "Profile-UPPER");
  assert.equal(diagnostics.at(-1)?.scopeResetReason, "route_or_document_changed");

  candidates = [];
  assert.equal(await applyExactProfileNameFilter(page, "missing", { memo, detectionTimeoutMs: 0 }), false);
  candidates = [visibleSearch];
  timeOrigin = 200;
  assert.equal(await applyExactProfileNameFilter(page, "after-restart", { memo, detectionTimeoutMs: 0 }), true);
  assert.equal(value, "after-restart");
});

test("a new batch memo probes Search again instead of inheriting unavailable state", async () => {
  let available = false;
  let queryCount = 0;
  const candidate = {
    isVisible: async () => available,
    inputValue: async () => "",
    fill: async () => undefined
  };
  const page = {
    url: () => "http://localhost/#/profileList",
    evaluate: async () => 100,
    waitForTimeout: async () => undefined,
    getByPlaceholder: () => {
      queryCount += 1;
      return { count: async () => 1, nth: () => candidate };
    }
  } as unknown as Page;

  assert.equal(await applyExactProfileNameFilter(page, "profile-01", {
    memo: createProfileSearchMemo(),
    detectionTimeoutMs: 0
  }), false);
  available = true;
  assert.equal(await applyExactProfileNameFilter(page, "profile-02", {
    memo: createProfileSearchMemo(),
    detectionTimeoutMs: 0
  }), true);
  assert.ok(queryCount >= 2);
});

test("creation reconcile shares one Search memo per batch and logs timing plus skip reason", async () => {
  const source = await readFile(join(process.cwd(), "src", "gologin", "profiles.ts"), "utf8");
  const createStart = source.indexOf("export async function createProfiles");
  const batchMemo = source.indexOf("const searchMemo = createProfileSearchMemo()", createStart);
  const profileLoop = source.indexOf("for (const profile of plannedProfiles)", createStart);
  assert.ok(batchMemo > createStart && batchMemo < profileLoop);
  assert.match(source.slice(createStart), /searchMemo,\s*\n\s*onSearchResolution:/);
  assert.match(source, /action: "profile:search-resolution"/);
  assert.match(source, /lookupPhase: input\.lookupPhase/);
  assert.match(source.slice(createStart), /action: "profile:create-reconcile-complete"/);
  assert.match(source.slice(createStart), /elapsedMs: Math\.max\(0, Date\.now\(\) - reconcileStartedAt\)/);
});

test("rendered profile-table scans use one renderer snapshot instead of one CDP call per row", async () => {
  const source = await readFile(join(process.cwd(), "src", "gologin", "selectors.ts"), "utf8");
  const start = source.indexOf("async function visibleExactRows");
  const end = source.indexOf("\nfunction uniqueMatches", start);
  assert.ok(start >= 0 && end > start);
  const body = source.slice(start, end);
  assert.match(body, /rows\.evaluateAll\(/);
  assert.doesNotMatch(body, /for \(let index = 0; index < await?\s*rows\.count/);
  assert.match(body, /getBoundingClientRect\(\)/);
  assert.match(body, /element\.isConnected/);
});

function snapshot(name: string, id = PROFILE_ID, connected = true): ProfileRowSnapshot {
  const renderedText = `${name}\nSettings\nRun\nready`;
  return {
    renderedText,
    cellTexts: [name, "Settings", "Run", "ready"],
    html: `<div class="gologin-table-row"><a href="#/update/${id}">${name}</a></div>`,
    rowText: renderedText,
    connected
  };
}

const diagnostics = (targetFound = false): Omit<ProfileRowPollDiagnostics, "pollNumber" | "elapsedMs"> => ({
  visibleRowCount: 3,
  tableLoading: false,
  route: "#/profileList",
  searchApplied: false,
  scrollPosition: 0,
  targetFound
});

async function pollSequence<T>(sequence: Array<T | undefined>, timeoutMs = 2000) {
  let now = 0;
  let scans = 0;
  let waits = 0;
  const polls: ProfileRowPollDiagnostics[] = [];
  const result = await pollFreshSnapshots({
    timeoutMs,
    now: () => now,
    scan: async () => {
      const value = sequence[Math.min(scans, sequence.length - 1)];
      scans += 1;
      return { value, diagnostics: diagnostics(value !== undefined), signature: `scan-${scans}` };
    },
    wait: async (delayMs) => {
      waits += 1;
      now += delayMs;
    },
    onPoll: (value) => { polls.push(value); }
  });
  return { result, scans, waits, polls, now };
}

test("late row on poll three succeeds without a one-snapshot false negative", async () => {
  const result = await pollSequence([undefined, undefined, "target"]);
  assert.equal(result.result, "target");
  assert.equal(result.scans, 3);
  assert.equal(result.waits, 2);
  assert.equal(result.polls.at(-1)?.targetFound, true);
});

test("existing table rows do not stop polling before a later refresh exposes target", async () => {
  const result = await pollSequence([undefined, undefined, undefined, "target"]);
  assert.equal(result.result, "target");
  assert.equal(result.scans, 4);
});

test("row search returns a fresh visible exact row without automatic scrolling", async () => {
  let viewportScans = 0;
  const found = await runNoScrollProfileRowSearchPlan({
    scanCurrentViewport: async () => {
      viewportScans += 1;
      return { profileId: PROFILE_ID };
    }
  });
  assert.deepEqual(found, {
    result: { profileId: PROFILE_ID },
    usedAutomaticScroll: false
  });
  assert.equal(viewportScans, 1);
});

test("row search fails closed when the exact row is not rendered", async () => {
  const found = await runNoScrollProfileRowSearchPlan({
    scanCurrentViewport: async () => null
  });
  assert.equal(found.result, null);
  assert.equal(found.usedAutomaticScroll, false);
});

test("virtual table reorder finds exact target without using its row index", async () => {
  const expected = "fp-runtime-e2e-v5-01";
  const polls = [
    [snapshot("A"), snapshot("B"), snapshot("C")],
    [snapshot("C"), snapshot("A"), snapshot(expected)]
  ];
  let index = 0;
  const result = await pollFreshSnapshots({
    timeoutMs: 1000,
    scan: async () => {
      const identities = exactProfileIdentitiesFromSnapshots(polls[Math.min(index++, polls.length - 1)]!, expected);
      return { value: identities[0]?.profileId, diagnostics: diagnostics(Boolean(identities.length)), signature: String(index) };
    },
    wait: async () => undefined
  });
  assert.equal(result, PROFILE_ID);
  assert.equal(index, 2);
});

test("detached matching row is discarded and a fresh connected row is required", async () => {
  const expected = "fp-runtime-e2e-v5-01";
  const polls = [[snapshot(expected, PROFILE_ID, false)], [snapshot(expected, PROFILE_ID, true)]];
  let index = 0;
  const result = await pollFreshSnapshots({
    timeoutMs: 1000,
    scan: async () => {
      const identities = exactProfileIdentitiesFromSnapshots(polls[Math.min(index++, polls.length - 1)]!, expected);
      return { value: identities[0]?.profileId, diagnostics: diagnostics(Boolean(identities.length)), signature: String(index) };
    },
    wait: async () => undefined
  });
  assert.equal(result, PROFILE_ID);
  assert.equal(index, 2);
});

test("similar prefix never satisfies exact rendered-name identity", () => {
  const identities = exactProfileIdentitiesFromSnapshots(
    [snapshot("fp-runtime-e2e-v5-010")],
    "fp-runtime-e2e-v5-01"
  );
  assert.deepEqual(identities, []);
});

test("partially rendered exact row without a 24-character ID stays unconfirmed", () => {
  const partial = snapshot("profile-1");
  partial.html = '<div class="gologin-table-row">profile-1</div>';
  assert.deepEqual(exactProfileIdentitiesFromSnapshots([partial], "profile-1"), []);
});

test("expected profile ID mismatch fails closed", () => {
  assert.throws(
    () => exactProfileIdentitiesFromSnapshots([snapshot("profile-1", OTHER_ID)], "profile-1", PROFILE_ID),
    /Expected profile ID/
  );
});

test("two exact names with different IDs fail closed as duplicate", () => {
  assert.throws(
    () => exactProfileIdentitiesFromSnapshots(
      [snapshot("duplicate", PROFILE_ID), snapshot("duplicate", OTHER_ID)],
      "duplicate"
    ),
    (error: unknown) => error instanceof ProfileRowSearchError
      && error.code === "DUPLICATE_PROFILE_NAME_DETECTED"
  );
});

test("late success immediately before deadline is accepted", async () => {
  let now = 0;
  let scans = 0;
  const result = await pollFreshSnapshots({
    timeoutMs: 1000,
    now: () => now,
    scan: async () => ({
      value: now >= 800 ? "target" : undefined,
      diagnostics: diagnostics(now >= 800),
      signature: String(scans++)
    }),
    wait: async (delayMs) => { now += delayMs; }
  });
  assert.equal(result, "target");
  assert.ok(now <= 1000);
});

test("condition deadline returns null instead of busy-looping forever", async () => {
  const result = await pollSequence([undefined], 750);
  assert.equal(result.result, null);
  assert.equal(result.now, 750);
  assert.ok(result.scans >= 2);
});

test("confirmed submit with no row is typed unknown and clicks exactly once", async () => {
  let prepareCount = 0;
  let clickCount = 0;
  const outcome = await runProfileCreationFlow({
    priorAttempt: null,
    reconcile: async () => ({ found: false }),
    prepare: async () => { prepareCount += 1; },
    submitOnce: async () => { clickCount += 1; return true; },
    confirm: async () => ({ found: false })
  });
  assert.equal(outcome.status, "unknown");
  assert.equal(outcome.errorCode, "PROFILE_CREATION_CONFIRMATION_TIMEOUT");
  assert.equal(outcome.submissionPerformed, true);
  assert.equal(outcome.profileMayExist, true);
  assert.equal(prepareCount, 1);
  assert.equal(clickCount, 1);
});

test("deferred confirmation returns immediately after one submit without polling the row", async () => {
  let clickCount = 0;
  let confirmationCount = 0;
  const outcome = await runProfileCreationFlow({
    priorAttempt: null,
    reconcile: async () => ({ found: false }),
    prepare: async () => undefined,
    submitOnce: async () => { clickCount += 1; return true; },
    confirm: async () => { confirmationCount += 1; return { found: false }; },
    deferConfirmation: true
  });
  assert.equal(outcome.status, "unknown");
  assert.equal(outcome.errorCode, "PROFILE_CREATION_CONFIRMATION_DEFERRED");
  assert.equal(outcome.submissionPerformed, true);
  assert.equal(outcome.profileMayExist, true);
  assert.equal(clickCount, 1);
  assert.equal(confirmationCount, 0);
});

test("disabled confirmation treats accepted submit as success without row polling", async () => {
  let confirmationCount = 0;
  const outcome = await runProfileCreationFlow({
    priorAttempt: null,
    reconcile: async () => ({ found: false }),
    prepare: async () => undefined,
    submitOnce: async () => true,
    confirm: async () => { confirmationCount += 1; return { found: false }; },
    skipConfirmation: true
  });
  assert.equal(outcome.status, "success");
  assert.equal(outcome.rowConfirmed, false);
  assert.equal(outcome.confirmationSkipped, true);
  assert.equal(confirmationCount, 0);
});

test("fresh prevalidated Quick Create names skip pre-submit polling but retries never do", () => {
  assert.equal(shouldReconcileCreationBeforeSubmit(null, true), false);
  assert.equal(shouldReconcileCreationBeforeSubmit(null, false), true);
  assert.equal(shouldReconcileCreationBeforeSubmit(priorAttempt("unknown"), true), true);
  assert.equal(shouldReconcileCreationBeforeSubmit(priorAttempt("pending"), true), true);
});

test("deferred Quick Create skips redundant profile-table settling between submits", () => {
  assert.equal(shouldSettleProfileListAfterCreation(true), false);
  assert.equal(shouldSettleProfileListAfterCreation(false, true), false);
  assert.equal(shouldSettleProfileListAfterCreation(false), true);
});

test("explicit UI rejection is failed rather than confirmation timeout", async () => {
  let clickCount = 0;
  const outcome = await runProfileCreationFlow({
    priorAttempt: null,
    reconcile: async () => ({ found: false }),
    prepare: async () => undefined,
    submitOnce: async () => {
      clickCount += 1;
      throw new ProfileCreationRejectedError("explicit rejection");
    },
    confirm: async () => { throw new Error("confirmation must not run"); }
  });
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.errorCode, "PROFILE_CREATION_REJECTED");
  assert.equal(outcome.profileMayExist, false);
  assert.equal(clickCount, 1);
});

function priorAttempt(status: ProfileCreationLedgerEntry["confirmationStatus"]): ProfileCreationLedgerEntry {
  return {
    jobId: "job-old",
    profileName: "profile-retry",
    attemptId: "attempt-old",
    submissionPerformed: true,
    submittedAt: "2026-07-12T00:00:00.000Z",
    confirmationStatus: status,
    updatedAt: "2026-07-12T00:00:00.000Z"
  };
}

test("retry reconciles an exact existing row and never resubmits", async () => {
  let prepareCount = 0;
  let clickCount = 0;
  const outcome = await runProfileCreationFlow({
    priorAttempt: priorAttempt("unknown"),
    reconcile: async () => ({ found: true, profileId: PROFILE_ID }),
    prepare: async () => { prepareCount += 1; },
    submitOnce: async () => { clickCount += 1; return true; },
    confirm: async () => ({ found: false })
  });
  assert.equal(outcome.status, "success");
  assert.equal(outcome.recovered, true);
  assert.equal(outcome.confirmedProfileId, PROFILE_ID);
  assert.equal(prepareCount, 0);
  assert.equal(clickCount, 0);
});

test("pending prior attempt is not resubmitted while reconciliation is unresolved", async () => {
  let clickCount = 0;
  const outcome = await runProfileCreationFlow({
    priorAttempt: priorAttempt("pending"),
    reconcile: async () => ({ found: false }),
    prepare: async () => undefined,
    submitOnce: async () => { clickCount += 1; return true; },
    confirm: async () => ({ found: false })
  });
  assert.equal(outcome.status, "unknown");
  assert.equal(outcome.errorCode, "PROFILE_CREATION_RECONCILIATION_PENDING");
  assert.equal(clickCount, 0);
});

test("unknown prior submission is not resubmitted while reconciliation is unresolved", async () => {
  let clickCount = 0;
  const outcome = await runProfileCreationFlow({
    priorAttempt: priorAttempt("unknown"),
    reconcile: async () => ({ found: false }),
    prepare: async () => undefined,
    submitOnce: async () => { clickCount += 1; return true; },
    confirm: async () => ({ found: false })
  });
  assert.equal(outcome.status, "unknown");
  assert.equal(outcome.errorCode, "PROFILE_CREATION_RECONCILIATION_PENDING");
  assert.equal(outcome.profileMayExist, true);
  assert.equal(clickCount, 0);
});

test("a failed attempt that already submitted is reconciled without another Create", async () => {
  let clicks = 0;
  const outcome = await runProfileCreationFlow({
    priorAttempt: { ...priorAttempt("failed"), errorCode: "PROFILE_CREATION_LEDGER_FAILED" },
    reconcile: async () => ({ found: false }),
    prepare: async () => undefined,
    submitOnce: async () => { clicks++; return true; },
    confirm: async () => ({ found: false })
  });
  assert.equal(outcome.errorCode, "PROFILE_CREATION_RECONCILIATION_PENDING");
  assert.equal(outcome.profileMayExist, true);
  assert.equal(clicks, 0);
});

test("an explicitly rejected prior submission may retry only when the exact row is absent", async () => {
  let clicks = 0;
  const outcome = await runProfileCreationFlow({
    priorAttempt: { ...priorAttempt("failed"), errorCode: "PROFILE_CREATION_REJECTED" },
    reconcile: async () => ({ found: false }),
    prepare: async () => undefined,
    submitOnce: async () => { clicks++; return true; },
    confirm: async () => ({ found: true, profileId: PROFILE_ID })
  });
  assert.equal(outcome.status, "success");
  assert.equal(clicks, 1);
});

test("a prior ledger row that never submitted does not block a genuinely absent name", async () => {
  let clickCount = 0;
  const outcome = await runProfileCreationFlow({
    priorAttempt: { ...priorAttempt("confirmed"), submissionPerformed: false },
    reconcile: async () => ({ found: false }),
    prepare: async () => undefined,
    submitOnce: async () => { clickCount += 1; return true; },
    confirm: async () => ({ found: true, profileId: PROFILE_ID })
  });
  assert.equal(outcome.status, "success");
  assert.equal(clickCount, 1);
});

test("untracked existing exact profile is duplicate and is never submitted again", async () => {
  let clickCount = 0;
  const outcome = await runProfileCreationFlow({
    priorAttempt: null,
    reconcile: async () => ({ found: true, profileId: PROFILE_ID }),
    prepare: async () => undefined,
    submitOnce: async () => { clickCount += 1; return true; },
    confirm: async () => ({ found: false })
  });
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.errorCode, "DUPLICATE_PROFILE_NAME_DETECTED");
  assert.equal(clickCount, 0);
});

test("creation ledger persists unknown and recovered confirmation without credentials", async () => {
  const root = await mkdtemp(join(tmpdir(), "profile-creation-ledger-"));
  const path = join(root, "ledger.json");
  try {
    await recordProfileCreationAttempt(priorAttempt("unknown"), path);
    await recordProfileCreationAttempt({
      ...priorAttempt("confirmed"),
      jobId: "job-new",
      attemptId: "attempt-new",
      confirmedProfileId: PROFILE_ID,
      recoveredFromAttemptId: "attempt-old",
      updatedAt: "2026-07-12T00:01:00.000Z"
    }, path);
    const ledger = await readProfileCreationLedgerForTest(path);
    const names = await readProfileCreationNames(path);
    assert.equal(ledger?.["profile-retry"]?.confirmationStatus, "confirmed");
    assert.equal(ledger?.["profile-retry"]?.recoveredFromAttemptId, "attempt-old");
    assert.deepEqual(names, ["profile-retry"]);
    assert.doesNotMatch(JSON.stringify(ledger), /password|totp|credential|token/i);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("poll logs are correlated and terminal writer enforces exactly one terminal event", async () => {
  const root = await mkdtemp(join(tmpdir(), "profile-create-logs-"));
  const records: LogRecord[] = [];
  try {
    const logger = new Logger("profile-create-test", root, (record) => { records.push(record); });
    const writePoll = creationPollLogger({
      logger,
      jobId: "job-1",
      profileName: "profile-1",
      attemptId: "attempt-1",
      startedAt: Date.now()
    });
    await writePoll({ pollNumber: 1, elapsedMs: 0, ...diagnostics(false) });
    await writePoll({ pollNumber: 2, elapsedMs: 200, ...diagnostics(false) });
    await writePoll({ pollNumber: 3, elapsedMs: 400, ...diagnostics(true) });
    const writeTerminal = profileCreationTerminalWriter({
      logger,
      jobId: "job-1",
      profileName: "profile-1",
      attemptId: "attempt-1",
      startedAt: Date.now()
    });
    const outcome: ProfileCreationOutcome = {
      name: "profile-1",
      status: "unknown",
      attemptId: "attempt-1",
      errorCode: "PROFILE_CREATION_CONFIRMATION_TIMEOUT",
      retryable: true,
      submissionPerformed: true,
      profileMayExist: true,
      rowConfirmed: false
    };
    await writeTerminal(outcome);
    await assert.rejects(writeTerminal(outcome), /Duplicate profile:create-terminal/);
    const terminal = records.filter((record) => record.action === "profile:create-terminal");
    assert.equal(terminal.length, 1);
    assert.equal(terminal[0]?.attemptId, "attempt-1");
    assert.equal((terminal[0]?.details as { profileMayExist?: boolean }).profileMayExist, true);
    assert.equal(records.filter((record) => record.action === "profile:create-confirmation-poll").length, 2);
    assert.ok(records.every((record) => record.jobId === "job-1" && record.attemptId === "attempt-1"));
    assert.doesNotMatch(JSON.stringify(records), /outerHTML|rawDom|<div/i);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
