import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync("extensions/chatgpt-login-helper/content.js", "utf8");
const start = source.indexOf("  function exactThaiFreeOfferButton() {");
const end = source.indexOf("\n  async function finishLoggedIn(config)", start);
assert.ok(start >= 0 && end > start);
const gateSource = source.slice(start, end);
const finishStart = source.indexOf("  async function finishLoggedIn(config)");
const finishEnd = source.indexOf("\n  async function focusZeroEventLoginStartup", finishStart);
assert.ok(finishStart >= 0 && finishEnd > finishStart);
const finishSource = source.slice(finishStart, finishEnd);

function gateFixture(initialLabel = "ข้อเสนอฟรี", acknowledge = true, removeButtonOnCommit = false,
  redirectToLogin = false, styledHeader = false, duplicateHeader = false, staleLoginEntry = false) {
  let label = initialLabel;
  let now = 1_000;
  let redirected = false;
  const button = { kind: "button" };
  const attributes = new Map<string, string>();
  const listeners = new Map<string, Set<() => void>>();
  const root = {
    getAttribute: (name: string) => attributes.get(name) ?? null,
    setAttribute: (name: string, value: string) => { attributes.set(name, value); },
    removeAttribute: (name: string) => { attributes.delete(name); },
    addEventListener: (name: string, listener: () => void) => {
      const group = listeners.get(name) ?? new Set<() => void>(); group.add(listener); listeners.set(name, group);
    },
    removeEventListener: (name: string, listener: () => void) => { listeners.get(name)?.delete(listener); },
    dispatchEvent: (event: { type: string }) => {
      if (acknowledge && event.type === "gla:auto-create-graded-request") {
        const requestId = attributes.get("data-gla-auto-create-graded-request")!;
        attributes.set("data-gla-auto-create-graded-result", requestId);
        attributes.set("data-gla-auto-create-graded-status", "ready");
        for (const listener of listeners.get("gla:auto-create-graded-result") ?? []) listener();
      } else if (acknowledge && event.type === "gla:auto-create-graded-commit") {
        if (removeButtonOnCommit) label = "";
        const requestId = attributes.get("data-gla-auto-create-graded-commit")!;
        attributes.set("data-gla-auto-create-graded-result", requestId);
        attributes.set("data-gla-auto-create-graded-status", "accepted");
        for (const listener of listeners.get("gla:auto-create-graded-result") ?? []) listener();
      }
      for (const listener of listeners.get(event.type) ?? []) listener();
      return true;
    }
  };
  const activeConfig = { nonce: "offer-gate-nonce", mode: "login" };
  const api = runInNewContext(`${gateSource}\n({ exactThaiFreeOfferButton, autoCreateEligiblePlanControl, waitForAutoCreateOfferGate, requestAutoCreateCtrlShift9 });`, {
    AUTO_CREATE_OFFER_GATE_MS: 30_000,
    SOURCE: "fixture", authorizeUntilStoppedAction: async () => true,
    chrome: { runtime: { sendMessage: async ({payload}: any) => {
      if (removeButtonOnCommit) label = "";
      return acknowledge ? {ok:true, requestId:payload.requestId, code:"created", runId:"one"} : {ok:true,code:"already_running"};
    } } },
    AUTO_CREATE_GRADED_REQUEST_EVENT: "gla:auto-create-graded-request",
    AUTO_CREATE_GRADED_COMMIT_EVENT: "gla:auto-create-graded-commit",
    AUTO_CREATE_GRADED_CANCEL_EVENT: "gla:auto-create-graded-cancel",
    AUTO_CREATE_GRADED_RESULT_EVENT: "gla:auto-create-graded-result",
    AUTO_CREATE_GRADED_REQUEST_ATTR: "data-gla-auto-create-graded-request",
    AUTO_CREATE_GRADED_COMMIT_ATTR: "data-gla-auto-create-graded-commit",
    AUTO_CREATE_GRADED_CANCEL_ATTR: "data-gla-auto-create-graded-cancel",
    AUTO_CREATE_GRADED_RESULT_ATTR: "data-gla-auto-create-graded-result",
    AUTO_CREATE_GRADED_STATUS_ATTR: "data-gla-auto-create-graded-status",
    TIMEOUTS: { pollMs: 500 },
    Date: { now: () => now },
    crypto: { randomUUID: () => "12345678-1234-1234-1234-123456789012" },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Event: class Event { constructor(readonly type: string) {} },
    rendered: () => true,
    elementText: () => label,
    renderedControlsByText: (pattern: RegExp, selector: string) =>
      selector === "button" && pattern.test(label) ? [button] : [],
    detectState: () => redirected ? "email_step" : "logged_in",
    explicitLoginSuccessRoute: () => redirectToLogin && !redirected ? "mweb_fallback" : null,
    waitForLoginUpdate: async (ms: number) => { now += ms; if (redirectToLogin) redirected = true; },
    activeConfig,
    automationOwnershipLost: false,
    hasLoginFormRendered: () => redirectToLogin,
    hasContextualPaymentSurface: () => false,
    loginHasUnknownBlockingDialog: () => false,
    loginEntryCandidates: () => staleLoginEntry ? [{}] : [],
    ALTERNATE_AUTH_METHOD: /$a/,
    HARD_MANUAL_CHALLENGES: [],
    visibleText: () => "",
    document: { readyState: "complete", documentElement: root, querySelectorAll: (selector: string) =>
      styledHeader && selector === 'button[class*="text-text-header-upgrade"]'
        ? duplicateHeader ? [button, { kind: "duplicate" }] : [button] : [] }
  });
  return { api, button, config: activeConfig, setLabel(value: string) { label = value; } };
}

function memoryNuxFixture(options: {
  heading?: string; faq?: string; duplicateAccept?: boolean; unrelatedForm?: boolean;
  layout?: "standalone" | "sibling" | "legacy"; otherDialog?: boolean; disabled?: boolean;
  slowAuthorization?: boolean; loseOwnership?: boolean; authorize?: boolean; expire?: boolean; changeRoute?: boolean;
  replace?: "lookalike" | "close" | "overlay"; storage?: "deny" | "drop" | "invalid";
  reloadThrows?: boolean; payment?: boolean; challenge?: boolean; loading?: boolean;
  appearAt?: number; storageMap?: Map<string, string>; job?: string; lateAtHandoff?: boolean;
} = {}) {
  let now = 1000;
  let reloads = 0, offerReads = 0, handoffs = 0;
  let route = "root";
  const storage = options.storageMap ?? new Map<string, string>();
  const activeConfig = { nonce: options.job ?? "offline-job", mode: "login", autoCreateOfferGate: true,
    loginExpiresAt: 60000, loginTotpMarker: options.job === "next-job" ? "other-marker" : "test-marker" };
  const open = (): boolean => now >= 1000 + (options.appearAt ?? 0) && dialog.isConnected;
  const heading = { text: options.heading ?? "คำตอบที่ตรงใจและเฉพาะคุณมากขึ้น", rendered: true };
  const faq = { rendered: true, getAttribute: (name: string) => name === "href"
    ? options.faq ?? "https://help.openai.com/en/articles/8590148-memory-faq#h_f78fa25e47" : null };
  const form = { hasAttribute: () => false, contains: (node: unknown): boolean => accepts.some(button => button === node)
    || node === heading || node === settings || (!options.unrelatedForm && node === faq) };
  const makeButton = (text: string, type: string) => ({
    get form() { return form; }, hasAttribute: () => false,
    text, type, rendered: true, isConnected: true, disabled: type === "submit" && options.disabled === true,
    getAttribute: (name: string) => name === "aria-disabled" ? null : name === "type" ? type : null,
    closest: (selector: string) => selector === "form" ? form : null,
    scrollIntoView() {},
    getBoundingClientRect: () => ({ left: 20, top: 20, width: 120, height: 40 })
  });
  const settings = makeButton("การตั้งค่า", "button");
  const accepts = [makeButton("เข้าใจแล้ว", "submit")];
  if (options.duplicateAccept) accepts.push(makeButton("เข้าใจแล้ว", "submit"));
  const overlay = {
    rendered: true, isConnected: true,
    getAttribute: (name: string) => name === "aria-hidden" ? "true" : name === "data-state" ? "open" : null
  };
  const dialogContainer: Record<string, unknown> = { getAttribute: () => null };
  const layer = { children: options.layout && options.layout !== "legacy" ? [dialogContainer] : [overlay, dialogContainer] };
  dialogContainer.parentElement = layer;
  const dialog = {
    rendered: true, isConnected: true, parentElement: dialogContainer,
    getAttribute: (name: string) => name === "role" ? "dialog" : name === "aria-modal" ? "true" : name === "data-state" ? "open" : null,
    closest: () => null,
    contains: (node: unknown) => node === form || node === heading || node === faq || node === settings
      || accepts.some(button => button === node),
    querySelector: () => null,
    querySelectorAll: (selector: string) => selector === "h1,h2,h3,[role=\"heading\"]" ? [heading]
      : selector === "a[href]" ? [faq] : []
  };
  dialogContainer.children = options.layout === "sibling" ? [overlay, dialog] : [dialog];
  const offer = { text: "ข้อเสนอฟรี" };
  const context: Record<string, any> = {
    AUTO_CREATE_OFFER_GATE_MS: 30000, lastManualActionReason: "",
    TIMEOUTS: { pollMs: 500 }, Date: { now: () => now }, activeConfig, automationOwnershipLost: false,
    window: { sessionStorage: {
      getItem(key: string) {
        if (options.storage === "deny") throw Error("unavailable");
        return options.storage === "invalid" ? "broken" : storage.get(key) ?? null;
      },
      setItem(key: string, value: string) { if (options.storage !== "drop") storage.set(key, value); }
    } },
    location: { reload() { if (options.reloadThrows) throw Error("blocked"); reloads++; } },
    document: { readyState: options.loading ? "loading" : "complete", querySelectorAll(selector: string) {
      if (selector === 'button[class*="text-text-header-upgrade"]') { offerReads++; return [offer]; }
      if (selector === '[role="dialog"][aria-modal="true"]' && open()) return options.otherDialog ? [dialog, dialog] : [dialog];
      if (selector.includes("alertdialog") && options.otherDialog) return [{ ...dialog }];
      return [];
    } },
    rendered: (node: any) => node?.rendered !== false,
    getComputedStyle: () => ({ pointerEvents: "auto" }),
    elementText: (node: any) => node?.text ?? "",
    renderedControlsByText: (pattern: RegExp, selector: string, root?: unknown) => {
      if (root === dialog && selector === "button") return pattern.test(settings.text) ? [settings] : [];
      if (root === dialog && selector === 'button[type="submit"]') return accepts.filter(button => pattern.test(button.text));
      return [];
    },
    authorizeUntilStoppedAction: async () => {
      if (options.loseOwnership) context.automationOwnershipLost = true;
      if (options.changeRoute) route = "other";
      if (options.slowAuthorization) now += 12000;
      if (options.expire) now = activeConfig.loginExpiresAt;
      if (options.replace === "lookalike") heading.text = "Other";
      if (options.replace === "close" || options.replace === "overlay") {
        dialog.isConnected = false;
        overlay.isConnected = options.replace === "overlay";
      }
      if (options.lateAtHandoff && !open()) now += 12000;
      return options.authorize !== false;
    },
    detectState: () => route === "root" ? "logged_in" : "unknown",
    explicitLoginSuccessRoute: () => route, hasLoginFormRendered: () => false,
    hasContextualPaymentSurface: () => Boolean(options.payment),
    loginHasUnknownBlockingDialog: open, loginEntryCandidates: () => [],
    ALTERNATE_AUTH_METHOD: /$a/, HARD_MANUAL_CHALLENGES: [["challenge", /verify/i]],
    visibleText: () => options.challenge ? "verify" : "",
    waitForLoginUpdate: async (ms: number) => { now += Math.max(1, ms); },
    sendState: async () => ({ ok: true }), updateMarker: () => {}, SOURCE: "offline",
    crypto: { randomUUID: () => "test" }, setTimeout, clearTimeout,
    chrome: { runtime: { sendMessage: async () => { handoffs++; return {}; } } }
  };
  const api = runInNewContext(gateSource + "\n({ waitForAutoCreateOfferGate, requestAutoCreateCtrlShift9 })", context);
  return { gate: (timeout = 5000) => api.waitForAutoCreateOfferGate(activeConfig, timeout),
    handoff: () => api.requestAutoCreateCtrlShift9(activeConfig),
    stats: () => ({ reloads, offerReads, handoffs }), storage };
}

for (const layout of ["standalone", "sibling", "legacy"] as const) {
  test("Memory reloads once without using the submit button or reading a covered offer - " + layout, async () => {
    const f = memoryNuxFixture({ layout, disabled: true });
    assert.equal(await f.gate(), "memory_nux_reloading");
    assert.equal(await f.gate(), "memory_nux_reloading");
    assert.deepEqual(f.stats(), { reloads: 1, offerReads: 0, handoffs: 0 });
  });
}

test("reload budget survives document changes and isolates login jobs", async () => {
  const storageMap = new Map<string, string>();
  for (let index = 0; index < 4; index++) {
    const f = memoryNuxFixture({ storageMap });
    assert.equal(await f.gate(), index < 3 ? "memory_nux_reloading" : "manual_action_required");
    assert.equal(f.stats().reloads, index < 3 ? 1 : 0);
    assert.equal(f.stats().offerReads, 0);
  }
  const next = memoryNuxFixture({ storageMap, job: "next-job" });
  assert.equal(await next.gate(), "memory_nux_reloading");
  assert.ok(!JSON.stringify([...storageMap]).includes("offline-job"));
});

for (const options of [{ heading: "Other" }, { faq: "https://example.org" }, { duplicateAccept: true },
  { unrelatedForm: true }, { otherDialog: true }, { payment: true }, { challenge: true },
  { replace: "lookalike" }, { replace: "overlay" }, { storage: "deny" }, { storage: "invalid" },
  { storage: "drop" }, { reloadThrows: true }, { slowAuthorization: true }] as const) {
  test("Memory fails closed without reading the header " + JSON.stringify(options), async () => {
    const f = memoryNuxFixture(options);
    assert.equal(await f.gate(), "manual_action_required");
    assert.deepEqual(f.stats(), { reloads: 0, offerReads: 0, handoffs: 0 });
  });
}
for (const options of [{ authorize: false }, { loseOwnership: true }, { expire: true }] as const) {
  test("cancel reload during authorization " + JSON.stringify(options), async () => {
    const f = memoryNuxFixture(options);
    assert.equal(await f.gate(), "offer_gate_cancelled");
    assert.equal(f.storage.size, 0);
    assert.deepEqual(f.stats(), { reloads: 0, offerReads: 0, handoffs: 0 });
  });
}
test("a redirect during authorization leaves the stale document alone", async () => {
  const f = memoryNuxFixture({ changeRoute: true });
  assert.equal(await f.gate(), "unknown");
  assert.deepEqual(f.stats(), { reloads: 0, offerReads: 0, handoffs: 0 });
});
test("a vanished popup and backdrop must settle before checking the offer", async () => {
  const f = memoryNuxFixture({ replace: "close" });
  assert.equal(await f.gate(), "offer_ready");
  assert.equal(f.stats().reloads, 0);
});
test("a popup arriving after the header is detected before classification", async () => {
  const f = memoryNuxFixture({ appearAt: 1000 });
  assert.equal(await f.gate(), "memory_nux_reloading");
  assert.equal(f.stats().offerReads, 0);
});
test("no fallback classification at deadline with Memory or a loading document", async () => {
  for (const f of [memoryNuxFixture(), memoryNuxFixture({ loading: true, appearAt: 20000 })]) {
    assert.equal(await f.gate(0), "manual_action_required");
    assert.equal(f.stats().offerReads, 0);
  }
});
test("a popup appearing during final authorization is sent back to the gate", async () => {
  const f = memoryNuxFixture({ appearAt: 10000, lateAtHandoff: true });
  assert.equal(await f.gate(), "offer_ready");
  assert.equal((await f.handoff()).reason, "memory_nux_recheck");
  assert.equal(f.stats().handoffs, 0);
  assert.equal(await f.gate(), "memory_nux_reloading");
});

test("Auto Create offer gate accepts only one rendered Thai free-offer button", async () => {
  const thai = gateFixture();
  assert.equal(thai.api.exactThaiFreeOfferButton(), thai.button);
  assert.equal(await thai.api.waitForAutoCreateOfferGate(thai.config, 5_000), "offer_ready");

  const english = gateFixture("Claim free offer");
  assert.equal(english.api.exactThaiFreeOfferButton(), null);
  assert.equal(await english.api.waitForAutoCreateOfferGate(english.config, 5_000), "offer_ready");
});

test("Auto Create accepts a non-Upgrade header plan status and rejects Upgrade", async () => {
  const freeStatus = gateFixture("ฟรี · เหลืออีก 9 วัน ข้อเสนอฟรี");
  assert.equal(freeStatus.api.autoCreateEligiblePlanControl(), freeStatus.button);
  assert.equal(await freeStatus.api.waitForAutoCreateOfferGate(freeStatus.config, 5_000), "offer_ready");

  const upgrade = gateFixture("เปลี่ยนแพ็กเกจ");
  assert.equal(upgrade.api.autoCreateEligiblePlanControl(), null);
  assert.equal(await upgrade.api.waitForAutoCreateOfferGate(upgrade.config, 5_000), "offer_upgrade");

  const upgradeWithStaleLoginEntry = gateFixture("เปลี่ยนแพ็กเกจ", true, false, false, false, false, true);
  assert.equal(await upgradeWithStaleLoginEntry.api.waitForAutoCreateOfferGate(
    upgradeWithStaleLoginEntry.config, 5_000), "offer_upgrade");

  const freeWithStaleLoginEntry = gateFixture("ข้อเสนอฟรี", true, false, false, false, false, true);
  assert.equal(await freeWithStaleLoginEntry.api.waitForAutoCreateOfferGate(
    freeWithStaleLoginEntry.config, 5_000), "manual_action_required");

  const otherPlanState = gateFixture("เหลืออีก 9 วัน", true, false, false, true);
  assert.equal(otherPlanState.api.autoCreateEligiblePlanControl(), otherPlanState.button);
  assert.equal(await otherPlanState.api.waitForAutoCreateOfferGate(otherPlanState.config, 5_000), "offer_ready");
});

test("Try dots for free is eligible only with an unambiguous enabled header", async () => {
  const dots = gateFixture("Try dots for free", true, false, false, true);
  assert.equal(dots.api.autoCreateEligiblePlanControl(), dots.button);
  assert.equal(await dots.api.waitForAutoCreateOfferGate(dots.config, 5_000), "offer_ready");
  const duplicate = gateFixture("Try dots for free", true, false, false, true, true);
  assert.equal(await duplicate.api.waitForAutoCreateOfferGate(duplicate.config, 5_000), "offer_unconfirmed");
});

test("a missing or ambiguous header remains unconfirmed", async () => {
  const missing = gateFixture("");
  assert.equal(await missing.api.waitForAutoCreateOfferGate(missing.config, 5_000), "offer_unconfirmed");
  const duplicate = gateFixture("เหลืออีก 9 วัน", true, false, false, true, true);
  assert.equal(await duplicate.api.waitForAutoCreateOfferGate(duplicate.config, 5_000), "offer_unconfirmed");
});

for (const gate of ["offer_upgrade", "offer_unconfirmed"]) {
  test(`a ${gate} result bounds receipt recovery without dispatching another workflow`, async () => {
    const results: unknown[][] = [];
    let requests = 0, now = 0;
    const finish = runInNewContext(`${finishSource}\nfinishLoggedIn`, {
      authorizeUntilStoppedAction: async () => true, reconcileNoiRotationReceipt: async () => true,
      autoCreateOfferGateOwned: () => true, detectState: () => "logged_in", SESSION_PHASE_KEY: "phase", sessionGet: async () => "",
      Date: { now: () => now }, sleep: async () => { now += 2_500; }, updateMarker: () => undefined,
      requestNoiOfferRotation: async () => false,
      waitForAutoCreateOfferGate: async () => gate,
      requestAutoCreateCtrlShift9: async () => { requests++; return { ok: true }; },
      sendResult: async (...args: unknown[]) => { results.push(args); return { ok: true }; }
    });
    assert.equal(await finish({ autoCreateOfferGate: true }), "done");
    assert.equal(requests, 0);
    assert.deepEqual(results[0]?.slice(1), ["manual_action_required", "noi_rotation_receipt_unconfirmed"]);
  });
}

test("a login form during fallback redirect resumes email instead of requiring manual action", async () => {
  const fixture = gateFixture("", true, false, true);
  assert.equal(await fixture.api.waitForAutoCreateOfferGate(fixture.config, 5_000), "email_step");
});

test("eligible offer status proceeds to the Ctrl+Shift+9 handoff", async () => {
  for (const label of ["Claim free offer", "ฟรี · เหลืออีก 9 วัน ข้อเสนอฟรี"]) {
    const fixture = gateFixture(label);
    assert.equal(await fixture.api.waitForAutoCreateOfferGate(fixture.config, 5_000), "offer_ready");
    assert.equal((await fixture.api.requestAutoCreateCtrlShift9(fixture.config, 50)).ok, true);
  }
});

test("Auto Create offer gate requires an acknowledgement from the Ctrl+Shift+9 receiver", async () => {
  const fixture = gateFixture();
  assert.deepEqual(JSON.parse(JSON.stringify(await fixture.api.requestAutoCreateCtrlShift9(fixture.config, 50))), {
    ok: true, reason: "accepted"
  });
  const missing = gateFixture("ข้อเสนอฟรี", false);
  assert.deepEqual(JSON.parse(JSON.stringify(await missing.api.requestAutoCreateCtrlShift9(missing.config, 1))), {
    ok: false, reason: "handoff_unconfirmed"
  });
  const navigating = gateFixture("ข้อเสนอฟรี", true, true);
  assert.deepEqual(JSON.parse(JSON.stringify(await navigating.api.requestAutoCreateCtrlShift9(navigating.config, 50))), {
    ok: true, reason: "accepted"
  });
});

for (const phase of ["", "totp_step"]) {
  test(`Auto Create offer success preserves ${phase ? "automated" : "preexisting"} login evidence`, async () => {
    const results: unknown[][] = [];
    const finish = runInNewContext(`${finishSource}\nfinishLoggedIn`, {
      authorizeUntilStoppedAction: async () => true, reconcileNoiRotationReceipt: async () => true,
      detectState: () => "logged_in",
      SESSION_PHASE_KEY: "phase",
      sessionGet: async () => phase,
      waitForAutoCreateOfferGate: async () => "offer_ready",
      requestAutoCreateCtrlShift9: async () => ({ ok: true, reason: "accepted" }),
      autoCreateOfferGateOwned: () => true,
      autoCreateOfferGateBlocked: () => false,
      exactThaiFreeOfferButton: () => ({}),
      sendState: async () => ({ ok: true }),
      sendResult: async (...args: unknown[]) => {
        results.push(args);
        return { ok: true, terminal: true };
      },
      updateMarker: () => undefined
    });
    assert.equal(await finish({ autoCreateOfferGate: true }), "done");
    assert.deepEqual(results[0]?.slice(1), [
      "logged_in",
      phase ? "login_success" : "already_logged_in_preexisting"
    ]);
  });
}

test("Auto Create restores the proven order: Ctrl+Shift+9 acknowledgement precedes the terminal login receipt", async () => {
  let requests = 0;
  const results: unknown[][] = [];
  const finish = runInNewContext(`${finishSource}\nfinishLoggedIn`, {
      authorizeUntilStoppedAction: async () => true, reconcileNoiRotationReceipt: async () => true,
    detectState: () => "logged_in", SESSION_PHASE_KEY: "phase", sessionGet: async () => "totp_step",
    waitForAutoCreateOfferGate: async () => "offer_ready",
    requestAutoCreateCtrlShift9: async () => { requests += 1; return { ok: true, reason: "accepted" }; },
    autoCreateOfferGateOwned: () => true,
    sendResult: async (...args: unknown[]) => { results.push(args); return { ok: true, terminal: true }; },
    updateMarker: () => undefined
  });
  assert.equal(await finish({ autoCreateOfferGate: true }), "done");
  assert.equal(requests, 1);
  assert.deepEqual(results[0]?.slice(1), ["logged_in", "login_success"]);
});

test("overlapping observers request only one reload on the same document", async () => {
  const f = memoryNuxFixture();
  assert.deepEqual(await Promise.all([f.gate(), f.gate()]), ["memory_nux_reloading", "memory_nux_reloading"]);
  assert.deepEqual(f.stats(), { reloads: 1, offerReads: 0, handoffs: 0 });
});

test("the old document exits without a terminal receipt after a reload or late popup", async () => {
  for (const initial of ["memory_nux_reloading", "offer_ready", "offer_upgrade"]) {
    const calls: string[] = [];
    let count = 0;
    const finish = runInNewContext(finishSource + "\nfinishLoggedIn", {
      authorizeUntilStoppedAction: async () => true, reconcileNoiRotationReceipt: async () => true,
      autoCreateOfferGateOwned: () => true, detectState: () => "logged_in", SESSION_PHASE_KEY: "phase",
      sessionGet: async () => "", memoryNuxReloadPending: false, thaiMemoryModals: () => [{}],
      waitForAutoCreateOfferGate: async () => ++count === 1 ? initial : "memory_nux_reloading",
      requestNoiOfferRotation: async (_: unknown, recheck: () => boolean) => {
        assert.ok(recheck());
        calls.push("recheck rotation");
        return "recheck";
      },
      requestAutoCreateCtrlShift9: async () => { calls.push("recheck handoff"); return {ok:false,reason:"memory_nux_recheck"}; },
      sendResult: async () => { calls.push("terminal"); }
    });
    assert.equal(await finish({ autoCreateOfferGate: true }), "done");
    assert.deepEqual(calls, initial === "offer_ready" ? ["recheck handoff"] : initial === "offer_upgrade" ? ["recheck rotation"] : []);
    assert.equal(count, initial === "memory_nux_reloading" ? 1 : 2);
  }
});

test("a modal appearing during authorization prevents the pending rotation request", async () => {
  const start = source.indexOf("  async function requestNoiOfferRotation(");
  assert.ok(start >= 0);
  const end = source.indexOf("\n  }", start);
  assert.ok(end > start);
  let modal = false;
  const calls: string[] = [];
  const rotate = runInNewContext(source.slice(start, end + 4) + "\nrequestNoiOfferRotation", {
    crypto: { randomUUID: () => "request" }, autoCreateOfferGateOwned: () => true,
    authorizeUntilStoppedAction: async () => { modal = true; return true; },
    sendState: async () => { calls.push("state"); }, sendRuntimeBounded: async () => { calls.push("request"); }
  });
  assert.equal(await rotate({}, () => modal), "recheck");
  assert.deepEqual(calls, []);
});

test("a late modal cannot abandon an unresolved rotation receipt", async () => {
  const start = source.indexOf("  async function requestNoiOfferRotation(");
  const end = source.indexOf("\n  }", start);
  assert.ok(start >= 0 && end > start);
  const requests: string[] = [];
  let ids = 0;
  const rotate = runInNewContext(source.slice(start, end + 4) + "\nrequestNoiOfferRotation", {
    crypto: { randomUUID: () => String(++ids) }, autoCreateOfferGateOwned: () => true,
    authorizeUntilStoppedAction: async () => true, sleep: async () => {},
    sendState: async () => {}, sendRuntimeBounded: async (_: string, payload: { requestId: string }) => {
      requests.push(payload.requestId);
      if (requests.length === 1) return { code: "PENDING" };
      return { ok: true, code: "APPLIED", acceptance: "ACCEPTED", counterCommitted: true, receiptRequestId: payload.requestId };
    }
  });
  assert.equal(await rotate({}, () => requests.length > 0), "applied");
  assert.deepEqual(requests, ["1", "1"]);
  assert.equal(ids, 1);
});
