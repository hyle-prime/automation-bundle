import assert from "node:assert/strict";
import test from "node:test";
import type { Locator, Page } from "playwright";
import type { Logger, LogEvent } from "./utils/logger.js";
import { submittedCreationOwnership } from "./gologin/profiles.js";
import { finalizeCreatedProfileProxyProtocol } from "./gologin/proxySettings.js";

const profileId = "1234567890abcdef12345678";
const profile = { name: "proxy-finalization-fixture", tags: [], advanced: {}, proxy: {
  type: "socks5" as const, host: "127.0.0.1", port: 1080,
  username: "fixture-user", password: "fixture-password"
} };

function fixture(options: {
  running?: boolean; protocol?: string; actualId?: string; blockingDialog?: boolean;
  ambiguousSave?: boolean; persistSelection?: boolean; uncertainStop?: boolean; unknownRuntime?: boolean; duplicateStop?: boolean;
  onStopControl?: () => void; onStop?: () => void; onOptionSelected?: () => void;
} = {}) {
  let running = options.running ?? false;
  let stopCalls = 0;
  const operations: string[] = [];
  let route = "http://localhost/#/profileList";
  let savedProtocol = options.protocol ?? "http";
  let selectedProtocol = savedProtocol;
  let saveCalls = 0;
  let protocolSelections = 0;
  let editOpens = 0;
  let saveNavigationPending = false;
  let dropdownOpen = false;
  const actualId = options.actualId ?? profileId;
  const events: Omit<LogEvent, "command">[] = [];
  const values = new Map([
    ["Search...", profile.name], ["IP Address", profile.proxy.host],
    ["port", String(profile.proxy.port)], ["Proxy Username", profile.proxy.username],
    ["Proxy Password", profile.proxy.password]
  ]);

  function control(kind: string, value = ""): Locator {
    const loc = {
      first: () => loc, last: () => loc, nth: () => loc, or: () => loc,
      count: async () => kind === "absent" ? 0 : kind === "stop" && options.duplicateStop ? 2 : 1,
      isVisible: async () => kind !== "absent", isEnabled: async () => true,
      waitFor: async () => {
        if (kind === "combo" || kind === "dropdown") assert.equal(dropdownOpen, true, "Only the opened owned dropdown is ready");
      }, filter: () => loc,
      elementHandle: async () => ({ fixtureKind: kind, dispose: async () => undefined }),
      evaluate: async () => kind === "row" ? {
        connected: true, renderedText: profile.name + "\n" + (options.unknownRuntime || (stopCalls && options.uncertainStop) ? "Unknown" : running ? "Stop running" : "Run ready"),
        rowText: profile.name + "\n" + (options.unknownRuntime || (stopCalls && options.uncertainStop) ? "Unknown" : running ? "Stop running" : "Run ready"),
        html: `<div data-status-cell-id="${actualId}"></div>`, cellTexts: []
      } : kind === "option" ? (assert.equal(dropdownOpen, true), { x: 100, y: 100 }) : undefined,
      getByRole: (_role: string, opts: { name: string }) => {
        if (opts.name === "Stop") options.onStopControl?.();
        return control(opts.name === "Stop" ? "stop" : "absent");
      },
      getByText: (name: string) => control(name === "Stop" ? "stop" : "absent"),
      inputValue: async () => kind === "name" ? profile.name : value,
      fill: async () => { throw new Error("Finalizing the protocol must preserve all input fields"); },
      getAttribute: async (name: string) => kind === "selection" ? selectedProtocol
        : kind === "combo" && name === "aria-controls" ? "rc_select_fixture_list"
        : kind === "combo" && name === "aria-expanded" ? String(dropdownOpen) : null,
      innerText: async () => value,
      locator: (selector: string) => {
        if (kind === "name" || kind === "name-section") return control("name");
        if (kind === "host") return control("proxy-section");
        if (kind === "proxy-section") return control("select");
        if (kind === "select" && selector === ".ant-select-selection-item") return control("selection");
        if (kind === "select" && selector.startsWith('input[role="combobox"]')) return control("combo");
        if (kind === "select" && selector === ".ant-select-selector") return control("inner");
        if (kind === "owned-list" && selector.startsWith("xpath=ancestor::div")) return control("dropdown");
        if (kind === "dropdown") return control("option");
        return control("absent");
      },
      click: async () => {
        if (kind === "select") throw new Error("Outer select must not be clicked");
        if (kind === "inner") { assert.equal(dropdownOpen, false); dropdownOpen = true; }
        if (kind === "stop") { stopCalls++; operations.push("stop"); if (!options.uncertainStop) running = false; options.onStop?.(); }
        if (kind === "list") route = "http://localhost/#/profileList";
        if (kind === "option") throw new Error("Saved option must use the guarded native click");
        if (kind === "save") {
          assert.equal(running, false, "Running profiles must never be saved");
          saveCalls++; operations.push("save");
          if (options.persistSelection !== false) savedProtocol = selectedProtocol;
          route = "http://localhost/#/profileList";
          saveNavigationPending = true;
        }
      }
    } as unknown as Locator;
    return loc;
  }

  const page = {
    url: () => route,
    locator: (selector: string) => selector === '[role="dialog"][aria-modal="true"],[aria-modal="true"],.ant-modal-wrap,.ant-drawer-mask'
      ? control(options.blockingDialog ? "dialog" : "absent")
      : selector.startsWith(".ant-select-dropdown") ? control("dropdown")
      : selector === "#rc_select_fixture_list" ? control("owned-list")
      : selector === "div.gologin-table-row" ? control("row")
      : selector.includes("aria-busy") ? control("absent") : control("table"),
    getByPlaceholder: (name: string) => control(name === "IP Address" ? "host" : "input", values.get(name)),
    getByText: (text: string) => text === "Browser Profile Name" ? control("name")
      : text === "Proxy" ? control("tab") : control("absent"),
    getByRole: (_role: string, opts: { name: string }) => opts.name === "Save" ? control("save")
      : opts.name === "Proxy" ? control("tab") : control("list"),
    keyboard: { press: async () => undefined },
    mouse: { click: async (x: number, y: number) => {
      assert.equal(x, 100); assert.equal(y, 100); assert.equal(dropdownOpen, true);
      dropdownOpen = false; selectedProtocol = "socks5"; protocolSelections++; options.onOptionSelected?.();
    } },
    waitForFunction: async () => undefined,
    waitForURL: async () => {
      if (saveNavigationPending) {
        saveNavigationPending = false;
        if (options.ambiguousSave) throw new Error("Navigation acknowledgement unavailable after persisted Save");
      }
    },
    evaluate: async (script: string | Function) => {
      if (typeof script === "function") return { id: actualId, text: `${profile.name}${running ? " Stop running" : " Run"}` };
      if (script.includes("setTimeout")) {
        route = `http://localhost/#/update/${actualId}`;
        selectedProtocol = savedProtocol;
        dropdownOpen = false;
        editOpens++;
      }
      return true;
    }
  } as unknown as Page;
  return { page, events,
    logger: { write: async (event: Omit<LogEvent, "command">) => { events.push(event); } } as Logger,
    stopCalls: () => stopCalls, operations, saveCalls: () => saveCalls, protocolSelections: () => protocolSelections,
    editOpens: () => editOpens, route: () => route, savedProtocol: () => savedProtocol
  };
}

test("proxy finalization refuses navigation through a blocking dialog before opening settings", async () => {
  const f = fixture({ blockingDialog: true });
  await assert.rejects(finalizeCreatedProfileProxyProtocol(f.page, profile, f.logger, profileId), { code: "GOLOGIN_NAVIGATION_BLOCKED" });
  assert.equal(f.editOpens(), 0);
  assert.equal(f.stopCalls(), 0);
  assert.equal(f.saveCalls(), 0);
  assert.equal(f.protocolSelections(), 0);
});

test("proxy finalization refuses a different exact profile ID before any Save", async () => {
  const f = fixture({ actualId: "abcdef1234567890abcdef12" });
  await assert.rejects(finalizeCreatedProfileProxyProtocol(f.page, profile, f.logger, profileId), /identity unavailable/);
  assert.equal(f.saveCalls(), 0);
  assert.equal(f.protocolSelections(), 0);
  assert.match(f.route(), /#\/profileList$/);
});

test("already requested proxy protocol on running profile needs no mutation or Save", async () => {
  const f = fixture({ running: true, protocol: "socks5" });
  await finalizeCreatedProfileProxyProtocol(f.page, profile, f.logger, profileId);
  assert.equal(f.saveCalls(), 0);
  assert.equal(f.protocolSelections(), 0);
  assert.equal(f.editOpens(), 1);
  assert.match(f.route(), /#\/profileList$/);
});

test("running protocol mismatch keeps the write guard and leaves stored protocol intact", async () => {
  const f = fixture({ running: true });
  await assert.rejects(finalizeCreatedProfileProxyProtocol(f.page, profile, f.logger, profileId), /stop it before editing/);
  assert.equal(f.saveCalls(), 0);
  assert.equal(f.protocolSelections(), 0);
  assert.equal(f.savedProtocol(), "http");
  assert.match(f.route(), /#\/profileList$/);
});

for (const ambiguousSave of [false, true]) {
  test(`stopped proxy finalization saves once and verifies reopened settings (ambiguous Save: ${ambiguousSave})`, async () => {
    const f = fixture({ ambiguousSave });
    await finalizeCreatedProfileProxyProtocol(f.page, profile, f.logger, profileId);
    assert.equal(f.saveCalls(), 1);
    assert.equal(f.protocolSelections(), 1);
    assert.equal(f.savedProtocol(), "socks5");
    assert.equal(f.editOpens(), 3, "Inspect, write, and persisted readback must each reopen the profile");
    const terminal = f.events.find((event) => event.action === "create:proxy:finalize");
    assert.equal(terminal?.status, "success");
    assert.deepEqual(terminal?.details, { saveUncertain: ambiguousSave });
    assert.equal(JSON.stringify(f.events).includes(profile.proxy.password), false);
    assert.match(f.route(), /#\/profileList$/);
  });
}

test("a Save which did not persist the protocol fails strict readback without resubmission", async () => {
  const f = fixture({ persistSelection: false });
  await assert.rejects(finalizeCreatedProfileProxyProtocol(f.page, profile, f.logger, profileId), /could not be verified/);
  assert.equal(f.saveCalls(), 1);
  assert.equal(f.savedProtocol(), "http");
  assert.equal(f.events.find((event) => event.action === "create:proxy:finalize")?.status, "failed");
  assert.match(f.route(), /#\/profileList$/);
});

const ownership = { jobId: "current-job", attemptId: "actual-submit", profileName: profile.name,
  confirmedProfileId: profileId, submissionPerformed: true as const };

test("owned current creation mismatch stops before the one Save and readback", async () => {
  const f = fixture({ running: true });
  await finalizeCreatedProfileProxyProtocol(f.page, profile, f.logger, profileId, ownership);
  assert.deepEqual(f.operations, ["stop", "save"]);
  assert.equal(f.saveCalls(), 1);
  assert.equal(f.savedProtocol(), "socks5");
  assert.equal(f.events.find((event) => event.action === "create:proxy:finalize")?.status, "success");
});

test("owned running creation already correct never stops or saves", async () => {
  const f = fixture({ running: true, protocol: "socks5" });
  await finalizeCreatedProfileProxyProtocol(f.page, profile, f.logger, profileId, ownership);
  assert.equal(f.stopCalls(), 0);
  assert.equal(f.saveCalls(), 0);
});

test("creation ownership identity mismatch cannot stop or save", async () => {
  const f = fixture({ running: true });
  await assert.rejects(finalizeCreatedProfileProxyProtocol(f.page, profile, f.logger, profileId,
    { ...ownership, confirmedProfileId: "abcdef1234567890abcdef12" }), /ownership does not match/);
  assert.equal(f.stopCalls(), 0);
  assert.equal(f.saveCalls(), 0);
});

for (const options of [{ uncertainStop: true }, { unknownRuntime: true }, { duplicateStop: true }]) {
  test(`uncertain Stop never authorizes Save or Create: ${JSON.stringify(options)}`, async () => {
    const f = fixture({ running: true, ...options });
    await assert.rejects(finalizeCreatedProfileProxyProtocol(f.page, profile, f.logger, profileId, ownership), /unknown|Unique Stop/);
    assert.equal(f.saveCalls(), 0);
    assert.equal(f.protocolSelections(), 0);
    assert.match(f.route(), /#\/profileList$/);
  });
}

test("ledger recovered into current job grants no ownership without actual invocation submission", () => {
  const ledger = { jobId: ownership.jobId, profileName: profile.name, attemptId: ownership.attemptId,
    submissionPerformed: true, confirmationStatus: "confirmed" as const, confirmedProfileId: profileId,
    recoveredFromAttemptId: "older-job-submit", updatedAt: new Date().toISOString() };
  const actual = { jobId: ownership.jobId, profileName: profile.name, confirmedProfileId: profileId };
  assert.equal(submittedCreationOwnership(ledger, actual), undefined);
  assert.deepEqual(submittedCreationOwnership(ledger, { ...actual, actualSubmissionAttemptId: ownership.attemptId }), ownership);
  assert.equal(submittedCreationOwnership({ ...ledger, jobId: "older-job" }, { ...actual, actualSubmissionAttemptId: ownership.attemptId }), undefined);
  assert.equal(submittedCreationOwnership(ledger, { ...actual, actualSubmissionAttemptId: "other-attempt" }), undefined);
});

for (const boundary of ["before-start", "before-stop", "after-stop", "after-selection", "before-save"] as const) {
  test(`cancellation at ${boundary} prevents subsequent Stop/Save`, async () => {
    const controller = new AbortController();
    const cancel = () => controller.abort(new Error("Creation cancelled"));
    const f = fixture({ running: true,
      onStopControl: boundary === "before-stop" ? cancel : undefined,
      onStop: boundary === "after-stop" ? cancel : undefined,
      onOptionSelected: boundary === "after-selection" ? cancel : undefined
    });
    if (boundary === "before-start") cancel();
    if (boundary === "before-save") {
      const write = f.logger.write.bind(f.logger);
      f.logger.write = async (event) => {
        await write(event);
        if (event.action === "create:proxy:finalize:save") cancel();
      };
    }
    await assert.rejects(finalizeCreatedProfileProxyProtocol(f.page, profile, f.logger, profileId, ownership, controller.signal), /Creation cancelled/);
    assert.equal(f.saveCalls(), 0);
    if (boundary === "before-start" || boundary === "before-stop") assert.equal(f.stopCalls(), 0);
    else assert.equal(f.stopCalls(), 1);
    assert.match(f.route(), /#\/profileList$/);
  });
}
