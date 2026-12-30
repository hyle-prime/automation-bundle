import assert from "node:assert/strict";
import test from "node:test";
import type { Locator, Page } from "playwright";
import type { Logger, LogEvent } from "./utils/logger.js";
import { verifyCreatedProfile, verifyCreationSettingsOutcome } from "./gologin/profiles.js";
import { finalizeCreatedProfileProxyProtocol, consumeVerifiedProxySettingsHandoff, type VerifiedProxySettingsHandoff } from "./gologin/proxySettings.js";

const profileId = "1234567890abcdef12345678";
const profile = { name: "proxy-finalization-fixture", tags: [], advanced: {}, proxy: {
  type: "socks5" as const, host: "127.0.0.1", port: 1080,
  username: "fixture-user", password: "fixture-password"
} };

function fixture(options: {
  running?: boolean; protocol?: string; actualId?: string; osChecked?: boolean; host?: string; userAgent?: string;
  ambiguousSave?: boolean; persistSelection?: boolean; uncertainStop?: boolean; unknownRuntime?: boolean; duplicateStop?: boolean;
  onStopControl?: () => void; onStop?: () => void; onOptionSelected?: () => void;
} = {}) {
  let running = options.running ?? false;
  let stopCalls = 0;
  const operations: string[] = [];
  let loadedName = profile.name;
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
    ["Search...", profile.name], ["IP Address", options.host ?? profile.proxy.host],
    ["port", String(profile.proxy.port)], ["Proxy Username", profile.proxy.username],
    ["Proxy Password", profile.proxy.password], ["Enter user agent", options.userAgent ?? "fixture-agent"]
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
      inputValue: async () => kind === "name" ? loadedName : value,
      fill: async () => { throw new Error("Finalizing the protocol must preserve all input fields"); },
      getAttribute: async (name: string) => kind === "selection" ? selectedProtocol
        : kind === "combo" && name === "aria-controls" ? "rc_select_fixture_list"
        : kind === "combo" && name === "aria-expanded" ? String(dropdownOpen) : null,
      innerText: async () => value,
      isChecked: async () => kind !== "os-radio" || options.osChecked !== false,
      locator: (selector: string) => {
        if (kind === "os-wrapper") return control("os-radio");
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
    locator: (selector: string) => selector === "label" ? control("os-wrapper") : selector.startsWith(".ant-select-dropdown") ? control("dropdown")
      : selector === '[role="dialog"][aria-modal="true"],[aria-modal="true"],.ant-modal-wrap,.ant-drawer-mask' ? control("absent")
      : selector === "#rc_select_fixture_list" ? control("owned-list")
      : selector === "div.gologin-table-row" ? control("row")
      : selector.includes("aria-busy") ? control("absent") : control("table"),
    getByPlaceholder: (name: string) => control(name === "IP Address" ? "host" : "input", values.get(name)),
    getByText: (text: string) => text === "Browser Profile Name" ? control("name")
      : (text === "Proxy" || text === "Advanced") ? control("tab") : control("absent"),
    getByRole: (_role: string, opts: { name: string }) => opts.name === "Save" ? control("save")
      : (opts.name === "Proxy" || opts.name === "Advanced" || opts.name === "Overview") ? control("tab") : control("list"),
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
    setRoute: (value: string) => { route = value; }, setLoadedName: (value: string) => { loadedName = value; },
    editOpens: () => editOpens, route: () => route, savedProtocol: () => savedProtocol
  };
}


const outcome = { name: profile.name, status: "success" as const, confirmedProfileId: profileId, submissionPerformed: true };

test("matched post-create handoff keeps all readback and stable-row proof with one settings open", async () => {
  const f = fixture({ protocol: "socks5" });
  const result = await verifyCreationSettingsOutcome(f.page, profile, f.logger, outcome);
  assert.equal(result.settingsVerified, "success");
  assert.equal(f.editOpens(), 1);
  assert.equal(f.saveCalls(), 0);
  assert.equal(f.events.some(e => e.action === "create:verify:visible"), false);
  for (const action of ["create:verify:settingsIdentity", "create:verify:proxy:type", "create:verify:proxy:host", "create:verify:proxy:port", "create:verify:proxy:username", "create:verify:proxy:password", "create:verify:stable"]) {
    assert.equal(f.events.some(e => e.action === action && e.status === "success"), true, action);
  }
  assert.match(f.route(), /#\/profileList$/);
});

test("mismatched handoff is issued only after Save and fresh read-only reopen", async () => {
  const f = fixture();
  const result = await verifyCreationSettingsOutcome(f.page, profile, f.logger, outcome);
  assert.equal(result.settingsVerified, "success");
  assert.equal(f.editOpens(), 3);
  assert.equal(f.saveCalls(), 1);
  assert.equal(f.events.some(e => e.action === "create:proxy:finalize:verify:type" && e.status === "success"), true);
  assert.match(f.route(), /#\/profileList$/);
});

test("failed saved proxy readback never issues a handoff", async () => {
  const f = fixture({ persistSelection: false });
  await assert.rejects(finalizeCreatedProfileProxyProtocol(f.page, profile, f.logger, profileId, undefined, undefined, { handoff: true }), /could not be verified/);
  assert.match(f.route(), /#\/profileList$/);
});

for (const mismatch of ["page", "name", "id", "forged"] as const) {
  test(`opaque handoff rejects ${mismatch} and cannot be replayed`, async () => {
    const f = fixture({ protocol: "socks5" });
    const token = await finalizeCreatedProfileProxyProtocol(f.page, profile, f.logger, profileId, undefined, undefined, { handoff: true });
    assert.ok(token);
    assert.equal(consumeVerifiedProxySettingsHandoff(mismatch === "forged" ? {} as VerifiedProxySettingsHandoff : token,
      mismatch === "page" ? fixture().page : f.page, mismatch === "name" ? "other" : profile.name, mismatch === "id" ? "other-id" : profileId), false);
    if (mismatch !== "forged") assert.equal(consumeVerifiedProxySettingsHandoff(token, f.page, profile.name, profileId), false);
  });
}

test("standalone finalizer token cannot skip the caller's exact row proof", async () => {
  const f = fixture({ protocol: "socks5" });
  const token = await finalizeCreatedProfileProxyProtocol(f.page, profile, f.logger, profileId, undefined, undefined, { handoff: true });
  assert.ok(token);
  assert.equal(await verifyCreatedProfile(f.page, profile, f.logger, profileId, token), "unknown");
  assert.equal(f.events.some(e => e.action === "create:verify:proxy:type"), false);
  assert.match(f.route(), /#\/profileList$/);
});

for (const drift of ["route", "name", "cancel"] as const) {
  test(`post-finalization ${drift} gap refuses reuse and restores list`, async () => {
    const f = fixture({ protocol: "socks5" });
    let checks = 0;
    // The matched finalizer checks before open, after open, and before token
    // issuance; the fourth check is the caller gap before verifier transfer.
    const signal = { throwIfAborted: () => {
      checks++;
      if (checks !== 4) return;
      if (drift === "cancel") throw new DOMException("Creation cancelled", "AbortError");
      if (drift === "route") f.setRoute("http://localhost/#/update/abcdef1234567890abcdef12");
      else f.setLoadedName("another profile");
    } } as AbortSignal;
    const result = await verifyCreationSettingsOutcome(f.page, profile, f.logger, outcome, { jobId: "fixture", signal });
    assert.equal(result.settingsVerified, "unknown");
    assert.equal(checks, 4);
    assert.equal(f.saveCalls(), 0);
    assert.equal(f.events.some(e => e.action === "create:verify:proxy:type"), false);
    assert.match(f.route(), /#\/profileList$/);
  });
}

test("no proxy uses normal row and settings verifier without handoff", async () => {
  const f = fixture();
  const direct = { ...profile, proxy: undefined };
  assert.equal(await finalizeCreatedProfileProxyProtocol(f.page, direct, f.logger, profileId, undefined, undefined, { handoff: true }), undefined);
  const result = await verifyCreationSettingsOutcome(f.page, direct, f.logger, outcome);
  assert.equal(result.settingsVerified, "success");
  assert.equal(f.editOpens(), 1);
  assert.equal(f.events.some(e => e.action === "create:verify:visible"), true);
  assert.match(f.route(), /#\/profileList$/);
});

test("standalone matched finalizer still restores list and returns void", async () => {
  const f = fixture({ protocol: "socks5" });
  assert.equal(await finalizeCreatedProfileProxyProtocol(f.page, profile, f.logger, profileId), undefined);
  assert.match(f.route(), /#\/profileList$/);
  assert.equal(await verifyCreatedProfile(f.page, profile, f.logger, profileId), "success");
  assert.equal(f.editOpens(), 2);
  assert.equal(f.events.some(e => e.action === "create:verify:visible"), true);
});

for (const field of ["os", "proxy", "advanced"] as const) {
  test(`handoff still fails strict ${field} mismatch after exact settings identity`, async () => {
    const f = fixture({ protocol: "socks5", osChecked: field !== "os", host: field === "proxy" ? "other-host" : undefined, userAgent: field === "advanced" ? "other-agent" : undefined });
    const configured = { ...profile, os: "Windows" as const, advanced: { userAgent: "fixture-agent" } };
    const result = await verifyCreationSettingsOutcome(f.page, configured, f.logger, outcome);
    assert.equal(result.settingsVerified, "failed");
    assert.equal(f.editOpens(), 1);
    assert.equal(f.saveCalls(), 0);
    for (const action of ["create:verify:operatingSystem", "create:verify:proxy:host", "advanced:verify:userAgent", "create:verify:stable"]) {
      assert.equal(f.events.some(e => e.action === action), true, action);
    }
    assert.match(f.route(), /#\/profileList$/);
  });
}
