import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { chromium, errors, type Locator, type Page } from "playwright";
import { AutomationConfigSchema } from "./config/schema.js";
import { readProfileCreationLedgerForTest } from "./core/profileCreationLedger.js";
import { createProfiles, type ProfileCreationOptions } from "./gologin/profiles.js";
import { applyAdvancedFields } from "./gologin/advancedSettings.js";
import { Logger, type LogRecord } from "./utils/logger.js";
import { setScreenshotRoot } from "./utils/screenshots.js";
import { startCreationActionTrace } from "./gologin/creationActionTrace.js";

const executablePath = [
  process.env.GLA_CANARY_CHROMIUM,
  chromium.executablePath(),
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"
].find((path): path is string => Boolean(path && existsSync(path)));

interface FixtureState {
  addClicks: number;
  createClicks: number;
  menuClicks: number;
  saveClicks: number;
  submittedNames: string[];
  editIds: string[];
  advancedReads: number;
  createTabs: string[];
  submittedTimezoneBasedOnIp: boolean[];
}

// These are the observed GoLogin controls used by the production automation,
// including the dangerous sibling menu button and stable row status-cell IDs.
// The fixture is served entirely through route.fulfill; no live GoLogin exists.
function fixtureHtml(disabledCreate: boolean): string {
  return `<!doctype html><html><head><title>GoLogin creation fixture</title>
    <style>body { font-family: sans-serif; } button,input { margin: 6px; }
    .gologin-table-row { padding: 8px; border: 1px solid gray; }</style></head>
    <body><nav><button id="list">All profiles</button><div>
      <button id="add">Add profile</button><button id="menu">More creation options</button>
    </div></nav><main></main><script>
    globalThis.__name = target => target;
    const state = globalThis.fixtureState = {
      addClicks: 0, createClicks: 0, menuClicks: 0, saveClicks: 0,
      submittedNames: [], editIds: [], advancedReads: 0, createTabs: [], submittedTimezoneBasedOnIp: []
    };
    const profiles = [{ name: 'Existing fixture profile', id: 'aaaaaaaaaaaaaaaaaaaaaaaa' }];
    const main = document.querySelector('main');
    document.querySelector('#list').onclick = () => { location.hash = '#/profileList'; };
    document.querySelector('#add').onclick = () => { state.addClicks++; location.hash = '#/newProfile'; };
    document.querySelector('#menu').onclick = () => {
      state.menuClicks++;
      const menu = document.createElement('aside');
      menu.innerHTML = '<span>Add multiple profiles</span><input type="number" min="1" max="100">';
      main.append(menu);
    };
    function render() {
      if (location.hash === '#/profileList') {
        document.title = 'Profiles';
        main.innerHTML = '<input placeholder="Search" aria-label="Search">';
        for (const profile of profiles) {
          const row = document.createElement('div');
          row.className = 'gologin-table-row';
          const name = document.createElement('div'); name.textContent = profile.name; row.append(name);
          const status = document.createElement('span'); status.dataset.statusCellId = profile.id; row.append(status);
          const run = document.createElement('button'); run.textContent = 'Run'; row.append(run);
          const settings = document.createElement('a'); settings.textContent = 'Settings';
          settings.href = '#/update/' + profile.id; row.append(settings);
          main.append(row);
        }
        return;
      }
      const editId = location.hash.match(/^#\\/update\\/([a-f0-9]{24})$/)?.[1];
      const profile = editId && profiles.find(item => item.id === editId);
      if (editId) state.editIds.push(editId);
      document.title = editId ? 'Edit Browser Profile' : 'New Browser Profile';
      main.innerHTML = '<div role="tablist"><button role="tab" aria-selected="true">Overview</button>' +
        (editId ? '' : '<button role="tab" aria-selected="false">Timezone</button>') +
        '<button role="tab" aria-selected="false">Proxy</button><button role="tab" aria-selected="false">Advanced</button></div>' +
        (editId ? '<div><span>Browser Profile Name</span><input id="name"></div>' : '<input id="name" placeholder="Profile Name">') +
        '<div><label><input type="radio" name="proxy" value="direct" checked>Without proxy</label>' +
        '<label><input type="radio" name="proxy" value="custom">Your proxy</label></div>' +
        (editId ? '' : '<section id="timezone-pane" hidden><div><span>Fill timezone based on the external IP</span><button type="button" id="timezone-ip" role="switch" aria-checked="false"></button></div></section>') +
        (editId ? '<button id="save">Save</button>' : '<button id="create" ${disabledCreate ? "disabled" : ""}>Create Profile</button>');
      document.querySelector('#name').value = profile ? profile.name : '';
      const tz = document.querySelector('#timezone-ip');
      if (tz) tz.onclick = () => tz.setAttribute('aria-checked', String(tz.getAttribute('aria-checked') !== 'true'));
      for (const tab of document.querySelectorAll('[role="tab"]')) tab.onclick = () => {
        for (const other of document.querySelectorAll('[role="tab"]')) other.setAttribute('aria-selected', String(other === tab));
        if (editId && tab.textContent === 'Advanced') state.advancedReads++;
        if (!editId) {
          state.createTabs.push(tab.textContent);
          document.querySelector('#timezone-pane').hidden = tab.textContent !== 'Timezone';
        }
      };
      const create = document.querySelector('#create');
      if (create) create.onclick = () => {
        state.createClicks++;
        state.submittedTimezoneBasedOnIp.push(tz.getAttribute('aria-checked') === 'true');
        const name = document.querySelector('#name').value;
        state.submittedNames.push(name);
        profiles.push({ name, id: String(state.createClicks).padStart(24, '0') });
        location.hash = '#/profileList';
      };
      const save = document.querySelector('#save'); if (save) save.onclick = () => { state.saveClicks++; };
    }
    addEventListener('hashchange', render); render();
    </script></body></html>`;
}

async function withFixture(
  run: (page: Page, directory: string, events: LogRecord[], makeLogger: (sink?: (record: LogRecord) => void) => Logger) => Promise<void>,
  disabledCreate = false
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "gologin-create-submission-"));
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage();
    setScreenshotRoot(join(directory, "screenshots"));
    await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: fixtureHtml(disabledCreate) }));
    await page.goto("http://creation-fixture.test/#/profileList");
    const events: LogRecord[] = [];
    const makeLogger = (sink?: (record: LogRecord) => void) => new Logger("creation-fixture", join(directory, "logs"), record => {
      events.push(record);
      sink?.(record);
    });
    await run(page, directory, events, makeLogger);
  } finally {
    await browser.close();
    await rm(directory, { recursive: true, force: true });
  }
}

function options(directory: string): ProfileCreationOptions {
  return {
    applyAdvancedDuringCreate: false,
    verificationMode: "fast-create",
    skipRowConfirmation: true,
    freshNamesPrevalidatedAtBatchStart: true,
    reconciliationTimeoutMs: 0,
    creationLedgerPath: join(directory, "ledger.json"),
    creationLockPath: join(directory, "creation.lock")
  };
}

function state(page: Page): Promise<FixtureState> {
  return page.evaluate("globalThis.fixtureState");
}

function interceptCreateControl(page: Page, wrap: (control: Locator) => Locator): Page {
  return new Proxy(page, {
    get(target, property) {
      if (property === "getByRole") return (...args: Parameters<Page["getByRole"]>) => {
        const control = target.getByRole(...args);
        return args[0] === "button" && args[1]?.name === "Create Profile" ? wrap(control) : control;
      };
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    }
  });
}

test("Start URL on Create avoids re-resolving an active tab, retains fallback and rejects a missing mode", { skip: !executablePath }, async () => {
  await withFixture(async (page, _directory, events, makeLogger) => {
    await page.goto("http://creation-fixture.test/#/newProfile");
    for (const initial of ["active", "inactive", "missing-mode"] as const) {
      const active = initial !== "inactive";
      await page.setContent(`<button role="tab" aria-selected="${active}" id="tab">Advanced</button>
        <section id="panel" ${active ? "" : "hidden"}><div><span>Start URL</span>
          ${initial === "missing-mode" ? "" : '<div class="ant-select"><input role="combobox"><span class="ant-select-selection-item">Specified pages</span></div>'}
        </div><input placeholder="Add start URL"></section>
        <script>document.querySelector("#tab").onclick = function() {
          this.setAttribute("aria-selected", "true"); document.querySelector("#panel").hidden = false;
        };</script>`);
      const begin = events.length;
      const logger = makeLogger();
      const trace = startCreationActionTrace(page, logger, "start-url-tab-fixture");
      const desired = "https://example.invalid/start";
      try {
        const result = applyAdvancedFields(trace.page, "fixture", { startUrl: desired }, logger, true);
        if (initial === "missing-mode") {
          await assert.rejects(result);
          assert.equal(await page.getByPlaceholder("Add start URL").inputValue(), "");
        } else {
          await result;
          assert.equal(await page.getByPlaceholder("Add start URL").inputValue(), desired);
        }
      } finally { await trace.dispose(); }
      const checks = events.slice(begin)
        .filter(event => event.action === "gologin:create-action")
        .map(event => event.details as Record<string, unknown>)
        .filter(detail => detail.stage === "start" && String(detail.target).includes("getByRole[advanced]"));
      assert.equal(checks.filter(detail => detail.method === "evaluateAll").length, 1);
      assert.equal(checks.filter(detail => detail.method === "count").length, active ? 0 : 1);
      assert.equal(checks.filter(detail => detail.method === "click").length, active ? 0 : 1);
    }
  });
});

test("location-only Create commits the requested location state without opening Advanced", { skip: !executablePath }, async () => {
  await withFixture(async (page, directory, _events, makeLogger) => {
    const name = "Location-only fixture";
    const config = AutomationConfigSchema.parse({
      dryRun: false, timeoutMs: 3000, profiles: [{ name, advanced: { timezone: "based-on-ip" } }]
    });
    const result = await createProfiles(page, config, makeLogger(), true, undefined, {
      ...options(directory), applyAdvancedDuringCreate: true
    });
    assert.equal(result.success, 1);
    const actual = await state(page);
    assert.deepEqual(actual.createTabs, ["Proxy", "Timezone"]);
    assert.deepEqual(actual.submittedTimezoneBasedOnIp, [true]);
    assert.deepEqual(actual.submittedNames, [name]);
    assert.equal(actual.createClicks, 1);
  });
});

test("detailed tracing records six complete Create flows without extra Add or Create", { skip: !executablePath }, async () => {
  await withFixture(async (page, directory, events, makeLogger) => {
    const names = Array.from({ length: 6 }, (_, index) => `Trace fixture ${index + 1}`);
    const config = AutomationConfigSchema.parse({ dryRun: false, timeoutMs: 3000, profiles: names.map(name => ({ name })) });
    const logger = makeLogger();
    const trace = startCreationActionTrace(page, logger, "six-trace-fixture");
    try {
      const result = await createProfiles(trace.page, config, logger, true, undefined, options(directory));
      assert.equal(result.success, 6);
    } finally { await trace.dispose(); }
    const actual = await state(page);
    assert.equal(actual.addClicks, 6);
    assert.equal(actual.createClicks, 6);
    assert.equal(actual.menuClicks, 0);
    const details = events.filter(event => event.action === "gologin:create-action").map(event => event.details as Record<string, unknown>);
    const starts = details.filter(detail => detail.stage === "start");
    assert.equal(starts.filter(detail => detail.method === "click" && String(detail.target).includes("add_profile")).length, 6);
    assert.equal(starts.filter(detail => detail.method === "click" && String(detail.target).includes("create_profile")).length, 6);
    assert.ok(starts.some(detail => detail.method === "fill"));
    assert.ok(starts.some(detail => detail.method === "waitForURL"));
    for (const name of names) {
      assert.ok(starts.some(detail => detail.profile === name && typeof detail.attemptId === "string"));
    }
    const summary = details.find(detail => detail.stage === "summary")!;
    assert.equal(summary.incomplete, 0);
    assert.equal(summary.operations, starts.length);
    assert.equal(summary.completed, starts.length);
  });
});

test("deferred trace switches profile and attempt before each reconciliation", { skip: !executablePath }, async () => {
  await withFixture(async (page, directory, events, makeLogger) => {
    const names = ["Deferred trace A", "Deferred trace B"];
    const config = AutomationConfigSchema.parse({ dryRun: false, timeoutMs: 3000, profiles: names.map(name => ({ name })) });
    const logger = makeLogger();
    const trace = startCreationActionTrace(page, logger, "deferred-trace-fixture");
    try {
      const result = await createProfiles(trace.page, config, logger, true, undefined, {
        ...options(directory), skipRowConfirmation: false, deferConfirmationUntilBatchEnd: true, requireSettingsReadback: true
      });
      assert.equal(result.success, 2);
    } finally { await trace.dispose(); }
    const details = events.filter(event => event.action === "gologin:create-action").map(event => event.details as Record<string, unknown>);
    for (const name of names) {
      const reconcile = events.find(event => event.action === "profile:create-reconcile-start" && event.profile === name
        && (event.details as Record<string, unknown>)?.batchDeferred === true)!;
      const probes = details.filter(detail => detail.phase === "deferred_confirmation" && detail.profile === name);
      assert.ok(probes.length > 0, `missing reconcile trace for ${name}`);
      assert.ok(probes.every(probe => probe.attemptId === reconcile.attemptId));
      assert.ok(details.some(detail => detail.phase === "settings_readback" && detail.profile === name));
    }
    assert.equal((await state(page)).addClicks, 2);
    assert.equal((await state(page)).createClicks, 2);
  });
});

test("Stop during reconciliation never opens another Add profile form", { skip: !executablePath }, async () => {
  await withFixture(async (page, directory, events, makeLogger) => {
    const controller = new AbortController();
    const reason = new Error("Fixture stopped before opening form");
    const config = AutomationConfigSchema.parse({ dryRun: false, timeoutMs: 1500, profiles: [{ name: "Cancelled before Add" }] });
    const logger = makeLogger(event => {
      if (event.action === "profile:create-reconcile-start") controller.abort(reason);
    });
    await assert.rejects(createProfiles(page, config, logger, true, controller.signal, options(directory)), error => error === reason);
    const actual = await state(page);
    assert.equal(actual.addClicks, 0);
    assert.equal(actual.createClicks, 0);
    assert.equal(actual.menuClicks, 0);
    assert.equal(events.filter(event => event.action === "profile:create-form-open-attempt").length, 0);
  });
});

test("Add profile navigation with a lost response is not clicked again at batch end", { skip: !executablePath }, async () => {
  await withFixture(async (page, directory, events, makeLogger) => {
    const config = AutomationConfigSchema.parse({ dryRun: false, timeoutMs: 1500, profiles: [{ name: "Uncertain form opening" }] });
    const wrapped = new Proxy(page, {
      get(target, property) {
        if (property === "getByRole") return (...args: Parameters<Page["getByRole"]>) => {
          const control = target.getByRole(...args);
          if (args[0] !== "button" || args[1]?.name !== "Add profile") return control;
          return new Proxy(control, { get(locator, key) {
            if (key === "click") return async (...clickArgs: Parameters<Locator["click"]>) => {
              await locator.click(...clickArgs);
              await page.waitForURL(/#\/newProfile$/);
              throw new errors.TimeoutError("Fixture lost Add profile response");
            };
            const value = Reflect.get(locator, key);
            return typeof value === "function" ? value.bind(locator) : value;
          } });
        };
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      }
    });
    const result = await createProfiles(wrapped, config, makeLogger(), true, undefined, options(directory));
    assert.equal(result.requested, 1);
    assert.equal(result.failed, 1);
    const actual = await state(page);
    assert.equal(actual.addClicks, 1);
    assert.equal(actual.createClicks, 0);
    assert.equal(actual.menuClicks, 0);
    assert.equal(events.filter(event => event.action === "profile:create-form-open-attempt").length, 1);
    assert.equal(events.filter(event => event.action === "profile:create-submit-start").length, 0);
  });
});

for (const quantity of [1, 16]) {
  test(`real creation controls dispatch exactly ${quantity} planned profiles despite caller mutation`, { skip: !executablePath }, async () => {
    await withFixture(async (page, directory, events, makeLogger) => {
      const names = Array.from({ length: quantity }, (_, index) => `Planned profile ${index + 1}`);
      const config = AutomationConfigSchema.parse({ dryRun: false, timeoutMs: 3000, profiles: names.map(name => ({ name })) });
      let mutated = false;
      const logger = makeLogger(record => {
        if (!mutated && record.action === "profile:create-submit-confirmed") {
          mutated = true;
          config.profiles[0]!.name = "Changed caller profile";
          config.profiles.push(AutomationConfigSchema.parse({ profiles: [{ name: "Unexpected appended profile" }] }).profiles[0]!);
        }
      });
      const result = await createProfiles(page, config, logger, true, undefined, options(directory));
      assert.equal(mutated, true);
      assert.deepEqual({ requested: result.requested, success: result.success, failed: result.failed, unknown: result.unknown },
        { requested: quantity, success: quantity, failed: 0, unknown: 0 });
      assert.deepEqual(result.outcomes.map(outcome => outcome.name), names);
      const actual = await state(page);
      assert.equal(actual.addClicks, quantity);
      assert.equal(actual.createClicks, quantity);
      assert.equal(actual.menuClicks, 0);
      assert.deepEqual(actual.submittedNames, names);
      assert.match(page.url(), /#\/profileList$/);
      assert.equal(await page.getByRole("button", { name: "Create Profile", exact: true }).count(), 0);
      assert.equal(events.filter(event => event.action === "profile:create-submit-start").length, quantity);
      assert.equal(events.filter(event => event.action === "profile:create-terminal").length, quantity);
      const ledger = await readProfileCreationLedgerForTest(join(directory, "ledger.json"));
      assert.deepEqual(Object.values(ledger ?? {}).map(entry => entry.profileName), names);
    });
  });
}

test("deferred exact-row reconciliation and saved-settings readback never dispatch another Create", { skip: !executablePath }, async () => {
  await withFixture(async (page, directory, events, makeLogger) => {
    const name = "Deferred readback profile";
    const config = AutomationConfigSchema.parse({ dryRun: false, timeoutMs: 3000, profiles: [{ name }] });
    const result = await createProfiles(page, config, makeLogger(), true, undefined, {
      ...options(directory), skipRowConfirmation: false, deferConfirmationUntilBatchEnd: true, requireSettingsReadback: true
    });
    assert.equal(result.requested, 1);
    assert.equal(result.success, 1, JSON.stringify(result.outcomes));
    const outcome = result.outcomes[0]!;
    assert.equal(outcome.recovered, true);
    assert.equal(outcome.submissionPerformed, false);
    assert.equal(outcome.rowConfirmed, true);
    assert.equal(outcome.settingsVerified, "success");
    assert.equal(outcome.confirmedProfileId, "000000000000000000000001");
    const actual = await state(page);
    assert.equal(actual.addClicks, 1);
    assert.equal(actual.createClicks, 1);
    assert.equal(actual.menuClicks, 0);
    assert.equal(actual.saveClicks, 0);
    assert.deepEqual(actual.submittedNames, [name]);
    assert.deepEqual(actual.editIds, [outcome.confirmedProfileId]);
    assert.equal(actual.advancedReads, 1);
    assert.match(page.url(), /#\/profileList$/);
    assert.equal(events.filter(event => event.action === "profile:create-submit-start").length, 1);
    assert.equal(events.filter(event => event.action === "profile:create-reconcile-found").length, 1);
    assert.equal(events.find(event => event.action === "create:verify:settingsIdentity")?.status, "success");
    assert.equal(events.find(event => event.action === "create:verify:stable")?.status, "success");
    const ledger = await readProfileCreationLedgerForTest(join(directory, "ledger.json"));
    assert.equal(ledger?.[name.toLowerCase()]?.submissionPerformed, true);
    assert.equal(ledger?.[name.toLowerCase()]?.confirmationStatus, "confirmed");
  });
});

test("Stop while Create is disabled aborts the wait without dispatching a submission", { skip: !executablePath }, async () => {
  await withFixture(async (page, directory, events, makeLogger) => {
    const controller = new AbortController();
    const reason = new Error("Fixture operator stopped creation");
    const config = AutomationConfigSchema.parse({ dryRun: false, timeoutMs: 5000, profiles: [{ name: "Stopped profile" }] });
    let enabledChecks = 0;
    const wrapped = interceptCreateControl(page, control => new Proxy(control, {
      get(target, property) {
        if (property === "isEnabled") return async () => {
          const enabled = await target.isEnabled();
          assert.equal(enabled, false);
          enabledChecks++;
          controller.abort(reason);
          return enabled;
        };
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      }
    }));
    await assert.rejects(createProfiles(wrapped, config, makeLogger(), true, controller.signal, options(directory)), error => error === reason);
    assert.equal(enabledChecks, 1, "Stop interrupts the actual disabled-control wait");
    // Re-enable the same control after cancellation: no surviving wait may click it.
    await page.getByRole("button", { name: "Create Profile", exact: true }).evaluate(element => {
      (element as HTMLButtonElement).disabled = false;
    });
    const actual = await state(page);
    assert.equal(actual.addClicks, 1);
    assert.equal(actual.createClicks, 0);
    assert.equal(actual.menuClicks, 0);
    assert.equal(events.filter(event => event.action === "profile:create-submit-start").length, 0);
    assert.equal(await readProfileCreationLedgerForTest(join(directory, "ledger.json")), null);
  }, true);
});

test("a real Create click followed by a Playwright timeout remains ambiguous and cannot be resubmitted", { skip: !executablePath }, async () => {
  await withFixture(async (page, directory, events, makeLogger) => {
    const name = "Ambiguous submitted profile";
    const config = AutomationConfigSchema.parse({ dryRun: false, timeoutMs: 1500, profiles: [{ name }] });
    let wrappedClicks = 0;
    const wrapped = interceptCreateControl(page, control => new Proxy(control, {
      get(target, property) {
        if (property === "click") return async (...args: Parameters<Locator["click"]>) => {
          wrappedClicks++;
          await target.click(...args);
          await page.waitForURL(/#\/profileList$/);
          throw new errors.TimeoutError("Fixture: response lost after real Create dispatch");
        };
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      }
    }));
    const logger = makeLogger();
    const first = await createProfiles(wrapped, config, logger, true, undefined, options(directory));
    assert.equal(first.outcomes[0]?.status, "unknown");
    assert.equal(first.outcomes[0]?.submissionPerformed, true);
    assert.equal(first.outcomes[0]?.profileMayExist, true);
    assert.equal(wrappedClicks, 1);
    assert.deepEqual((await state(page)).submittedNames, [name]);
    // Simulate a virtualized list that has not rendered the new row. Absence
    // during bounded reconciliation is insufficient evidence to create again.
    await page.locator("div.gologin-table-row").filter({ hasText: name }).evaluate(element => element.remove());
    const second = await createProfiles(wrapped, config, logger, true, undefined, options(directory));
    assert.equal(second.outcomes[0]?.status, "unknown");
    assert.equal(second.outcomes[0]?.errorCode, "PROFILE_CREATION_RECONCILIATION_PENDING");
    assert.equal(second.outcomes[0]?.submissionPerformed, false);
    assert.equal(second.outcomes[0]?.profileMayExist, true);
    assert.equal(wrappedClicks, 1);
    const actual = await state(page);
    assert.equal(actual.addClicks, 1);
    assert.equal(actual.createClicks, 1);
    assert.equal(actual.menuClicks, 0);
    assert.equal(events.filter(event => event.action === "profile:create-submit-start").length, 1);
    const ledger = await readProfileCreationLedgerForTest(join(directory, "ledger.json"));
    assert.equal(ledger?.[name.toLowerCase()]?.submissionPerformed, true);
    assert.equal(ledger?.[name.toLowerCase()]?.confirmationStatus, "unknown");
  });
});
