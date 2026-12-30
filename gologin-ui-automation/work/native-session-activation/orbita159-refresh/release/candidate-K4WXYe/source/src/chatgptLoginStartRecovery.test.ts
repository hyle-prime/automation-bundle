import assert from "node:assert/strict";
import test from "node:test";
import {
  autoCreateStartupFailureStatus, ChatGptHelperStartupError,
  isChatGptHelperDispatchEvidenceEvent, isChatGptHelperStartupEvent,
  monitorChatGptHelperStartup, reconcileProfileStartDispatchWithHelper
} from "./core/chatgptLoginBatchService.js";
import { EXPECTED_CHATGPT_HELPER_VERSION, type ChatGptExtensionEvent } from "./core/chatgptExtensionBridge.js";
import type { Locator, Page } from "playwright";
import { chromium } from "playwright";
import { existsSync } from "node:fs";
import { discoverUniqueProfileIdentityByName, ProfileStartClickError, requestProfileStart,
  type ProfileStartDispatch } from "./gologin/profileRuntime.js";
import type { WorkerPoolItemResult } from "./core/workerPool.js";

test("only a browser which failed to remain running requests a new proxy", () => {
  assert.equal(autoCreateStartupFailureStatus(new ChatGptHelperStartupError("PROFILE_START_FAILED")), "proxy_or_page_slow");
  assert.equal(autoCreateStartupFailureStatus(new ChatGptHelperStartupError("PROFILE_START_IDENTITY_UNAVAILABLE")), "failed");
  assert.equal(autoCreateStartupFailureStatus(new ChatGptHelperStartupError("CHATGPT_EXTENSION_NOT_READY")), "failed");
  assert.equal(autoCreateStartupFailureStatus(new Error("selector failed")), "failed");
});

test("lost Create confirmation recovers only one exact named row and its persistent ID", async () => {
  const executablePath = [chromium.executablePath(), "C:/Program Files/Google/Chrome/Application/chrome.exe"].find(existsSync);
  assert.ok(executablePath);
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage();
    await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: `<body>
      <div class="gologin-table-row"><div>profile-recovered</div>
        <div data-status-cell-id="1234567890abcdef12345678"><button>Run</button><div>ready</div></div></div>
    </body>` }));
    await page.goto("https://fixture.invalid/#/profileList");
    const identity = await discoverUniqueProfileIdentityByName(page, "profile-recovered", 1_000);
    assert.equal(identity.profileId, "1234567890abcdef12345678");
    assert.equal(identity.profileName, "profile-recovered");
    assert.equal(identity.status, "stopped");
  } finally { await browser.close(); }
});

test("lost Create confirmation refuses duplicate exact names", async () => {
  const executablePath = [chromium.executablePath(), "C:/Program Files/Google/Chrome/Application/chrome.exe"].find(existsSync);
  assert.ok(executablePath);
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage();
    await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: `<body>
      <div class="gologin-table-row"><div>profile-duplicate</div><div data-status-cell-id="1234567890abcdef12345678"><button>Run</button></div></div>
      <div class="gologin-table-row"><div>profile-duplicate</div><div data-status-cell-id="abcdef1234567890abcdef12"><button>Run</button></div></div>
    </body>` }));
    await page.goto("https://fixture.invalid/#/profileList");
    await assert.rejects(discoverUniqueProfileIdentityByName(page, "profile-duplicate", 1_000),
      /More than one exact row|unique exact Create row ID/);
  } finally { await browser.close(); }
});

test("a retried Run lookup waits for the newly created exact row to render", async () => {
  const executablePath = [chromium.executablePath(), "C:/Program Files/Google/Chrome/Application/chrome.exe"].find(existsSync);
  assert.ok(executablePath);
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage();
    await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: "<body></body>" }));
    await page.goto("https://fixture.invalid/#/profileList");
    const options = { expectedProfileId: "1234567890abcdef12345678" };
    const first = await requestProfileStart(page, "delayed-profile", 0, options);
    assert.equal(first.status, "unavailable");
    assert.equal(first.errorCode, "PROFILE_NOT_FOUND");
    await page.evaluate(() => {
      setTimeout(() => {
        document.body.innerHTML = `<div class="gologin-table-row"><div>delayed-profile</div>
          <div data-status-cell-id="1234567890abcdef12345678"><button onclick="document.body.dataset.started='yes'">Run</button><div>ready</div></div></div>`;
      }, 300);
    });
    const retry = await requestProfileStart(page, "delayed-profile", 1000, options);
    assert.equal(retry.status, "requested");
    assert.equal(retry.profileId, options.expectedProfileId);
    assert.equal(await page.locator("body").getAttribute("data-started"), "yes");
  } finally { await browser.close(); }
});

function fixture({ readyAt, runtime = "stopped", retryConnects = false, lookupConnects = false }: {
  readyAt?: number; runtime?: "running" | "stopped" | "unknown";
  retryConnects?: boolean; lookupConnects?: boolean;
} = {}) {
  let now = 0;
  let ready = false;
  let retries = 0;
  const reconciliations: boolean[] = [];
  const args = {
    startedAt: 0, firstGraceMs: 60, startupTimeoutMs: 240,
    now: () => now, isReady: () => ready,
    wait: async (ms: number) => { now += ms; if (readyAt !== undefined && now >= readyAt) ready = true; },
    reconcile: async (allowRetry: boolean) => {
      reconciliations.push(allowRetry);
      if (lookupConnects) ready = true;
      if (ready) return "ready" as const;
      if (allowRetry && runtime === "stopped") { retries++; if (retryConnects) ready = true; }
      return runtime;
    }
  };
  return { args, now: () => now, retries: () => retries, reconciliations };
}

test("helper already present never triggers runtime inspection or retry", async () => {
  const f = fixture();
  await monitorChatGptHelperStartup({ ...f.args, isReady: () => true });
  assert.deepEqual(f.reconciliations, []);
  assert.equal(f.now(), 0);
});

test("helper connecting during grace ends startup monitoring without retry", async () => {
  const f = fixture({ readyAt: 30 });
  await monitorChatGptHelperStartup(f.args);
  assert.deepEqual(f.reconciliations, []);
});

test("stopped startup retries once and accepts subsequent helper connection", async () => {
  const f = fixture({ retryConnects: true });
  await monitorChatGptHelperStartup(f.args);
  assert.equal(f.retries(), 1);
  assert.deepEqual(f.reconciliations, [true]);
});

test("helper connection during fresh-row lookup prevents the stopped retry", async () => {
  const f = fixture({ lookupConnects: true });
  await monitorChatGptHelperStartup(f.args);
  assert.equal(f.retries(), 0);
  assert.deepEqual(f.reconciliations, [true]);
});

for (const runtime of ["stopped", "unknown", "running"] as const) {
  test(`startup deadline classifies ${runtime} without repeated retries or an authentication-length wait`, async () => {
    const f = fixture({ runtime });
    await assert.rejects(monitorChatGptHelperStartup(f.args), (error) => {
      assert.ok(error instanceof ChatGptHelperStartupError);
      assert.equal(error.code, runtime === "running" ? "CHATGPT_EXTENSION_NOT_READY" : "PROFILE_START_FAILED");
      return true;
    });
    assert.equal(f.now(), 240);
    assert.equal(f.retries(), runtime === "stopped" ? 1 : 0);
    assert.deepEqual(f.reconciliations, [true, false]);
  });
}

test("a monitor admitted after its absolute deadline never retries a stopped profile", async () => {
  const f = fixture();
  await assert.rejects(monitorChatGptHelperStartup({ ...f.args, now: () => 500 }), ChatGptHelperStartupError);
  assert.equal(f.retries(), 0);
  assert.deepEqual(f.reconciliations, [false, false]);
});

test("cancellation stops readiness wait before any UI reconciliation", async () => {
  const f = fixture();
  const controller = new AbortController();
  const reason = new Error("test cancellation");
  await assert.rejects(monitorChatGptHelperStartup({ ...f.args, signal: controller.signal,
    wait: async () => { controller.abort(reason); }
  }), (error) => error === reason);
  assert.deepEqual(f.reconciliations, []);
});

test("startup readiness accepts valid helper events and terminal results, but rejects stale or unbound presence", () => {
  const event = { nonce: "fixture-nonce", timestamp: "fixture", type: "hello",
    helperVersion: EXPECTED_CHATGPT_HELPER_VERSION } as ChatGptExtensionEvent;
  assert.equal(isChatGptHelperStartupEvent(event), true);
  assert.equal(isChatGptHelperStartupEvent({ ...event, type: "state" }), true);
  assert.equal(isChatGptHelperStartupEvent({ ...event, helperVersion: "old" }), false);
  assert.equal(isChatGptHelperStartupEvent({ ...event, type: "presence" }), false);
  assert.equal(isChatGptHelperStartupEvent({ ...event, type: "result", helperVersion: "old" }), true);
  assert.equal(isChatGptHelperStartupEvent({ ...event, status: "extension_not_reloaded" }), true);
});

test("dispatch evidence requires a live current helper event", () => {
  const event = { nonce: "fixture-nonce", timestamp: "fixture", type: "hello",
    profileName: "fixture-profile", helperVersion: EXPECTED_CHATGPT_HELPER_VERSION } as ChatGptExtensionEvent;
  const expected = { nonce: event.nonce, profileName: event.profileName! };
  assert.equal(isChatGptHelperDispatchEvidenceEvent(event, expected), true);
  assert.equal(isChatGptHelperDispatchEvidenceEvent({ ...event, type: "state" }, expected), true);
  assert.equal(isChatGptHelperDispatchEvidenceEvent({ ...event, type: "result" }, expected), false);
  assert.equal(isChatGptHelperDispatchEvidenceEvent({ ...event, helperVersion: "old" }, expected), false);
  assert.equal(isChatGptHelperDispatchEvidenceEvent({ ...event, nonce: "wrong" }, expected), false);
  assert.equal(isChatGptHelperDispatchEvidenceEvent({ ...event, profileName: "wrong" }, expected), false);
});

const ambiguousDispatch = (profile: string, profileId: string, index = 0): WorkerPoolItemResult<ProfileStartDispatch> => ({
  index, status: "rejected", reason: new ProfileStartClickError(profileId, profile, new Error("Run click timed out"))
});

test("batch reconciliation preserves siblings and rescues only exact helper-confirmed ambiguous clicks", async () => {
  const profiles = ["profile-8342", "profile-8343", "profile-8350"];
  const ids = profiles.map((_, index) => String(index + 1).repeat(24));
  const results: WorkerPoolItemResult<ProfileStartDispatch>[] = [
    { index: 0, status: "fulfilled", value: { profile: profiles[0]!, profileId: ids[0], status: "requested" } },
    ambiguousDispatch(profiles[1]!, ids[1]!, 1),
    ambiguousDispatch(profiles[2]!, ids[2]!, 2)
  ];
  const ready = new Set([profiles[1]!]);
  const reconciled = await Promise.all(results.map((result, index) => reconcileProfileStartDispatchWithHelper({
    result, profile: profiles[index]!, profileId: ids[index], isHelperReady: () => ready.has(profiles[index]!),
    waitForHelper: async () => false
  })));
  assert.deepEqual(reconciled.map(item => item.result.value?.status), ["requested", "already_running", undefined]);
  assert.deepEqual(reconciled.map(item => item.reason), [undefined, "helper_confirmed", undefined]);
});

test("late exact helper evidence rescues an ambiguous click, but Stop revokes it", async () => {
  const profile = "profile-8343";
  const profileId = "a".repeat(24);
  const result = ambiguousDispatch(profile, profileId);
  const late = await reconcileProfileStartDispatchWithHelper({
    result, profile, profileId, isHelperReady: () => false, waitForHelper: async () => true
  });
  assert.equal(late.reason, "helper_confirmed");

  const controller = new AbortController();
  controller.abort(new Error("Operator Stop"));
  let waited = false;
  const stopped = await reconcileProfileStartDispatchWithHelper({
    result, profile, profileId, signal: controller.signal, isHelperReady: () => true,
    waitForHelper: async () => { waited = true; return true; }
  });
  assert.equal(stopped.result, result);
  assert.equal(stopped.reason, undefined);
  assert.equal(waited, false);
});

test("wrong profile identity and hard pre-click failures are never helper-reconciled", async () => {
  const profile = "profile-8343";
  const profileId = "b".repeat(24);
  const wrongIdentity = await reconcileProfileStartDispatchWithHelper({
    result: ambiguousDispatch("other-profile", profileId), profile, profileId,
    isHelperReady: () => true, waitForHelper: async () => true
  });
  const preClick: WorkerPoolItemResult<ProfileStartDispatch> = { index: 0, status: "fulfilled",
    value: { profile, profileId, status: "unavailable", errorCode: "PROFILE_NOT_FOUND", retryable: false } };
  const hardFailure = await reconcileProfileStartDispatchWithHelper({
    result: preClick, profile, profileId, isHelperReady: () => true, waitForHelper: async () => true
  });
  assert.equal(wrongIdentity.reason, undefined);
  assert.equal(hardFailure.result, preClick);
});

test("an exact fresh running identity rescues only an ambiguous click after helper wait expires", async () => {
  const profile = "profile-8343";
  const profileId = "c".repeat(24);
  let verifications = 0;
  const reconciled = await reconcileProfileStartDispatchWithHelper({
    result: ambiguousDispatch(profile, profileId), profile, profileId,
    isHelperReady: () => false, waitForHelper: async () => false,
    verifyRunning: async () => {
      verifications += 1;
      return { profileName: profile, profileId, status: "running" };
    }
  });
  assert.equal(reconciled.reason, "runtime_confirmed");
  assert.equal(reconciled.result.value?.status, "already_running");
  assert.equal(verifications, 1);

  const notNeeded: WorkerPoolItemResult<ProfileStartDispatch> = { index: 0, status: "fulfilled",
    value: { profile, profileId, status: "unavailable", errorCode: "PROFILE_START_NOT_NEEDED" } };
  await reconcileProfileStartDispatchWithHelper({ result: notNeeded, profile, profileId,
    isHelperReady: () => false, waitForHelper: async () => false,
    verifyRunning: async () => { verifications += 1; return { profileName: profile, profileId, status: "running" }; }
  });
  assert.equal(verifications, 1, "non-click ambiguity must never use runtime fallback");
});

test("runtime fallback rejects stopped, unknown, mismatched identity, and Stop during verification", async () => {
  const profile = "profile-8343";
  const profileId = "d".repeat(24);
  const result = ambiguousDispatch(profile, profileId);
  for (const identity of [
    { profileName: profile, profileId, status: "stopped" },
    { profileName: profile, profileId, status: "unknown" },
    { profileName: "wrong-profile", profileId, status: "running" },
    { profileName: profile, profileId: "e".repeat(24), status: "running" }
  ]) {
    const reconciled = await reconcileProfileStartDispatchWithHelper({
      result, profile, profileId, isHelperReady: () => false, waitForHelper: async () => false,
      verifyRunning: async () => identity
    });
    assert.equal(reconciled.result, result);
    assert.equal(reconciled.reason, undefined);
  }

  const controller = new AbortController();
  const stopped = await reconcileProfileStartDispatchWithHelper({
    result, profile, profileId, signal: controller.signal,
    isHelperReady: () => false, waitForHelper: async () => false,
    verifyRunning: async () => {
      controller.abort(new Error("Operator Stop"));
      return { profileName: profile, profileId, status: "running" };
    }
  });
  assert.equal(stopped.result, result);
  assert.equal(stopped.reason, undefined);
});

test("helper evidence arriving during a failed runtime lookup wins reconciliation", async () => {
  const profile = "profile-8343";
  const profileId = "f".repeat(24);
  let ready = false;
  let runRequests = 0;
  const reconciled = await reconcileProfileStartDispatchWithHelper({
    result: ambiguousDispatch(profile, profileId), profile, profileId,
    isHelperReady: () => ready, waitForHelper: async () => false,
    verifyRunning: async () => {
      ready = true;
      throw new Error("fresh runtime row unavailable");
    }
  });
  assert.equal(reconciled.reason, "helper_confirmed");
  assert.equal(reconciled.result.value?.status, "already_running");
  assert.equal(runRequests, 0, "reconciliation must never request another Run click");
});

test("all startup monitors advance independently of authentication worker admission", async () => {
  const active = fixture({ readyAt: 30 });
  const failed = fixture();
  const results = await Promise.allSettled([
    monitorChatGptHelperStartup(active.args), monitorChatGptHelperStartup(failed.args)
  ]);
  assert.equal(results[0]?.status, "fulfilled");
  assert.equal(results[1]?.status, "rejected");
  assert.equal(failed.now(), 240);
});

for (const helperArrives of [false, true]) {
  test(`Run recovery checks helper readiness immediately before its trusted click (helper arrives: ${helperArrives})`, async () => {
    const id = "1234567890abcdef12345678";
    const name = "startup-recovery-fixture";
    let ready = false;
    let clicks = 0;
    let snapshots = 0;
    const button = {
      filter: () => button, count: async () => 1,
      evaluate: async () => { if (helperArrives) ready = true; return "ready"; },
      click: async () => { clicks++; }
    } as unknown as Locator;
    const row = {
      first: () => row, nth: () => row, filter: () => row,
      count: async () => 1, isVisible: async () => true,
      getByRole: () => button,
      evaluate: async () => {
        snapshots++;
        return { renderedText: `${name}\nRun`, cellTexts: [], rowText: `${name}\nRun`, connected: true,
          html: `<div data-status-cell-id="${id}"></div>` };
      }
    } as unknown as Locator;
    const empty = { count: async () => 0 } as unknown as Locator;
    const page = { url: () => "http://localhost/#/profileList",
      locator: (selector: string) => selector === "div.gologin-table-row" ? row : empty
    } as unknown as Page;
    const result = await requestProfileStart(page, name, 0, { expectedProfileId: id, shouldStart: () => !ready });
    assert.ok(snapshots >= 3, "Fresh identity snapshots must precede the final readiness check");
    assert.equal(clicks, helperArrives ? 0 : 1);
    assert.equal(result.status, helperArrives ? "unavailable" : "requested");
    if (helperArrives) {
      assert.equal(result.errorCode, "PROFILE_START_NOT_NEEDED");
      assert.equal(result.retryable, false);
    }
  });
}
