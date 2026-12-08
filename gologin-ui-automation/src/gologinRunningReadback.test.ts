import assert from "node:assert/strict";
import test from "node:test";
import type { Locator, Page } from "playwright";
import type { ProfileConfig } from "./config/schema.js";
import type { Logger, LogEvent } from "./utils/logger.js";
import { openExistingProfileSettings } from "./gologin/advancedSettings.js";
import { safeReadbackErrorReason, verifyCreatedProfile } from "./gologin/profiles.js";

const profile = { name: "running-fixture" } as ProfileConfig;
const blockingOverlaySelector = '[role="dialog"][aria-modal="true"],[aria-modal="true"],.ant-modal-wrap,.ant-drawer-mask';
const absentOverlay = { count: async () => 0 };

function runningSettingsFixture(hydrating = false, blockingDialog = false) {
  let route = "http://localhost/#/profileList";
  let editNavigations = 0;
  let writes = 0;
  let loadedName = hydrating ? "" : profile.name;
  let identityWaits = 0;
  const search = {
    count: async () => 1, nth: () => search, isVisible: async () => true,
    inputValue: async () => profile.name,
    fill: async () => { writes++; }
  } as unknown as Locator;
  const table = { first: () => table, waitFor: async () => undefined } as unknown as Locator;
  const overlay = { count: async () => blockingDialog ? 1 : 0, nth: () => overlay, isVisible: async () => blockingDialog };
  const nameControl = {
    count: async () => 1, nth: () => nameControl, isVisible: async () => true,
    locator: () => nameControl, evaluate: async () => { identityWaits++; loadedName = profile.name; },
    inputValue: async () => loadedName
  } as unknown as Locator;
  const page = {
    url: () => route, waitForFunction: async () => undefined,
    locator: (selector: string) => selector === blockingOverlaySelector ? overlay : table,
    getByPlaceholder: () => search,
    getByText: (text: string) => text === "Browser Profile Name" ? nameControl : ({ count: async () => 0, isVisible: async () => false }),
    evaluate: async (script: string | Function) => {
      if (typeof script === "function") return { id: "1234567890abcdef12345678", text: `${profile.name} Stop running` };
      if (script.includes("performance.timeOrigin")) return 1;
      if (script.includes("setTimeout")) { route = "http://localhost/#/update/1234567890abcdef12345678"; editNavigations++; return true; }
      return true;
    }
  } as unknown as Page;
  return { page, editNavigations: () => editNavigations, writes: () => writes, identityWaits: () => identityWaits };
}

test("running profile saved settings can be opened explicitly read-only without editing", async () => {
  const fixture = runningSettingsFixture();
  assert.equal(await openExistingProfileSettings(fixture.page, profile, { readOnly: true }), true);
  assert.equal(fixture.editNavigations(), 1);
  assert.equal(fixture.writes(), 0);
});

test("running read-only settings cannot navigate through a blocking dialog", async () => {
  const fixture = runningSettingsFixture(false, true);
  await assert.rejects(openExistingProfileSettings(fixture.page, profile, { readOnly: true }), { code: "GOLOGIN_NAVIGATION_BLOCKED" });
  assert.equal(fixture.editNavigations(), 0);
  assert.equal(fixture.writes(), 0);
});

test("running saved-settings navigation waits for the requested name model after edit shell appears", async () => {
  const fixture = runningSettingsFixture(true);
  assert.equal(await openExistingProfileSettings(fixture.page, profile, { readOnly: true }), true);
  assert.equal(fixture.identityWaits(), 1);
  assert.equal(fixture.writes(), 0);
});

for (const options of [undefined, { readOnly: false }]) {
  test(`running profile write guard remains active for ${options ? "explicit write" : "default"} access`, async () => {
    const fixture = runningSettingsFixture();
    await assert.rejects(openExistingProfileSettings(fixture.page, profile, options), /stop it before editing/);
    assert.equal(fixture.editNavigations(), 0);
    assert.equal(fixture.writes(), 0);
  });
}

for (const cleanupFails of [false, true]) {
  test(`verification exception restores profile list and preserves original error (cleanup fails: ${cleanupFails})`, async () => {
    const original = new Error("private browser/proxy details must not enter logs");
    const events: Omit<LogEvent, "command">[] = [];
    let firstUrl = true;
    let route = "http://localhost/#/update/1234567890abcdef12345678";
    let cleanupAttempts = 0;
    const table = { first: () => table, waitFor: async () => undefined };
    const page = {
      url: () => { if (firstUrl) { firstUrl = false; throw original; } return route; },
      getByRole: () => ({ isVisible: async () => true, click: async () => {
        cleanupAttempts++;
        if (cleanupFails) throw new Error("other private details");
        route = "http://localhost/#/profileList";
      } }),
      waitForURL: async () => undefined, waitForFunction: async () => undefined,
      locator: (selector: string) => selector === blockingOverlaySelector ? absentOverlay : table
    } as unknown as Page;
    const logger = { write: async (event: Omit<LogEvent, "command">) => { events.push(event); } } as Logger;
    await assert.rejects(verifyCreatedProfile(page, profile, logger), (error) => error === original);
    assert.equal(cleanupAttempts, 1);
    assert.equal(events[0]?.action, "create:verify:exception");
    assert.deepEqual(events[0]?.details, { stage: "visible_row", reason: "unexpected_error" });
    assert.equal(events.some((event) => event.action === "create:verify:restoreList"), cleanupFails);
    assert.equal(JSON.stringify(events).includes("private"), false);
    if (!cleanupFails) assert.match(route, /#\/profileList$/);
  });
}

test("readback diagnostics expose closed categories rather than arbitrary exception text", () => {
  const error = new Error("password=private-value");
  error.name = "TimeoutError";
  assert.equal(safeReadbackErrorReason(error), "ui_timeout");
  error.name = "password=private-value";
  assert.equal(safeReadbackErrorReason(error), "unexpected_error");
  assert.equal(safeReadbackErrorReason("private-value"), "unexpected_error");
});
