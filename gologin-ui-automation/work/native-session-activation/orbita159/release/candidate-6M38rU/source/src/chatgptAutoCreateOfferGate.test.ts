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
    document: { documentElement: root, querySelectorAll: (selector: string) =>
      styledHeader && selector === 'button[class*="text-text-header-upgrade"]'
        ? duplicateHeader ? [button, { kind: "duplicate" }] : [button] : [] }
  });
  return { api, button, config: activeConfig, setLabel(value: string) { label = value; } };
}

function memoryNuxFixture(options: {
  heading?: string;
  faq?: string;
  accept?: string;
  duplicateAccept?: boolean;
  layout?: "standalone" | "sibling" | "legacy";
  otherDialog?: boolean;
  unrelatedForm?: boolean;
  disabled?: boolean;
  loseOwnership?: boolean;
  overlayStays?: boolean;
  clickDismisses?: boolean;
  dismissAfterMs?: number;
  authorize?: boolean;
} = {}) {
  let now = 1_000;
  let clicks = 0;
  let offerVisible = false;
  const heading = { text: options.heading ?? "คำตอบที่ตรงใจและเฉพาะคุณมากขึ้น", rendered: true };
  const faq = { rendered: true, getAttribute: (name: string) => name === "href"
    ? options.faq ?? "https://help.openai.com/en/articles/8590148-memory-faq#h_f78fa25e47" : null };
  const form = { hasAttribute: () => false, contains: (node: unknown): boolean => accepts.some(button => button === node)
    || node === heading || node === settings || (!options.unrelatedForm && node === faq) };
  const makeButton = (text: string, type: string) => ({
    get form() { return form; }, hasAttribute: () => false,
    text, type, rendered: true, isConnected: true, disabled: options.disabled === true,
    getAttribute: (name: string) => name === "aria-disabled" ? null : name === "type" ? type : null,
    closest: (selector: string) => selector === "form" ? form : null,
    scrollIntoView() {}
  });
  const settings = makeButton("การตั้งค่า", "button");
  const accepts = [makeButton(options.accept ?? "เข้าใจแล้ว", "submit")];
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
  const activeConfig = { nonce: "memory-nux-nonce", mode: "login", loginUntilStopped: true, loginExpiresAt: 60_000 };
  const context: Record<string, any> = {
    AUTO_CREATE_OFFER_GATE_MS: 30_000,
    AUTO_CREATE_MEMORY_NUX_DISMISS_MS: 30_000,
    TIMEOUTS: { pollMs: 500 },
    Date: { now: () => now },
    activeConfig,
    automationOwnershipLost: false,
    document: {
      querySelectorAll: (selector: string) => selector === '[role="dialog"][aria-modal="true"]'
        && dialog.isConnected ? options.otherDialog ? [dialog, { ...dialog, querySelector: () => ({}) }] : [dialog] : []
    },
    rendered: (node: { rendered?: boolean }) => node?.rendered === true,
    elementText: (node: { text?: string }) => node?.text ?? "",
    renderedControlsByText: (pattern: RegExp, selector: string, root?: unknown) => {
      if (root === dialog && selector === "button") return pattern.test(settings.text) ? [settings] : [];
      if (root === dialog && selector === 'button[type="submit"]') return accepts.filter(button => pattern.test(button.text));
      return selector === "button" && offerVisible && pattern.test("ข้อเสนอฟรี") ? [{
        kind: "offer", text: "ข้อเสนอฟรี", disabled: false,
        getAttribute: () => null, closest: () => null, querySelectorAll: () => []
      }] : [];
    },
    interactable: (node: { isConnected?: boolean }) => node?.isConnected === true,
    authorizeUntilStoppedAction: async () => {
      if (options.loseOwnership) context.automationOwnershipLost = true;
      return options.authorize !== false;
    },
    activateLoginPointer: async (_button: unknown, capture: (result: unknown) => void) => {
      assert.equal(_button, accepts[0]);
      clicks += 1;
      capture({ ok: true, inputDispatched: true });
      if (options.clickDismisses !== false && options.dismissAfterMs === undefined) {
        dialog.isConnected = false;
        if (!options.overlayStays) overlay.isConnected = false;
        for (const button of accepts) button.isConnected = false;
        offerVisible = true;
      }
      return true;
    },
    updateMarker: () => undefined,
    sendState: async () => ({ ok: true }),
    waitForLoginUpdate: async (ms: number) => {
      now += Math.max(1, ms);
      if (options.dismissAfterMs !== undefined && clicks > 0 && now >= 1_000 + options.dismissAfterMs) {
        dialog.isConnected = false;
        overlay.isConnected = false;
        for (const button of accepts) button.isConnected = false;
        offerVisible = true;
      }
    },
    detectState: () => "logged_in",
    explicitLoginSuccessRoute: () => null,
    hasLoginFormRendered: () => false,
    hasContextualPaymentSurface: () => false,
    loginHasUnknownBlockingDialog: () => dialog.isConnected,
    loginEntryCandidates: () => [],
    ALTERNATE_AUTH_METHOD: /$a/,
    HARD_MANUAL_CHALLENGES: [],
    visibleText: () => ""
  };
  const api = runInNewContext(`${gateSource}\n({ exactThaiMemoryNuxDialog, waitForAutoCreateOfferGate });`, context);
  return { api, config: activeConfig, get clicks() { return clicks; } };
}

test("Auto Create dismisses only the exact Thai Memory NUX before accepting the offer", async () => {
  const exact = memoryNuxFixture();
  assert.ok(exact.api.exactThaiMemoryNuxDialog());
  assert.equal(await exact.api.waitForAutoCreateOfferGate(exact.config, 10_000), "offer_ready");
  assert.equal(exact.clicks, 1);

  for (const lookalike of [
    memoryNuxFixture({ heading: "คำตอบอื่น" }),
    memoryNuxFixture({ faq: "https://help.openai.com/en/articles/other" }),
    memoryNuxFixture({ duplicateAccept: true })
  ]) {
    assert.equal(lookalike.api.exactThaiMemoryNuxDialog(), null);
    assert.equal(await lookalike.api.waitForAutoCreateOfferGate(lookalike.config, 1_000), "manual_action_required");
    assert.equal(lookalike.clicks, 0);
  }
});

test("Thai Memory accepts the same form with a direct sibling backdrop or no backdrop", async () => {
  for (const layout of ["standalone", "sibling", "legacy"] as const) {
    const flow = memoryNuxFixture({ layout });
    assert.equal(await flow.api.waitForAutoCreateOfferGate(flow.config, 2_000), "offer_ready", layout);
    assert.equal(flow.clicks, 1);
  }
  const blocked = memoryNuxFixture({ layout: "sibling", overlayStays: true });
  assert.equal(await blocked.api.waitForAutoCreateOfferGate(blocked.config), "manual_action_required");
  assert.equal(blocked.clicks, 1);
});

test("Thai Memory refuses ambiguous, disabled, split-form and cancelled prompts", async () => {
  for (const options of [{ otherDialog: true }, { unrelatedForm: true }, { disabled: true }]) {
    const flow = memoryNuxFixture(options);
    assert.equal(await flow.api.waitForAutoCreateOfferGate(flow.config, 2_000), "manual_action_required");
    assert.equal(flow.clicks, 0);
  }
  const lost = memoryNuxFixture({ loseOwnership: true });
  assert.equal(await lost.api.waitForAutoCreateOfferGate(lost.config), "offer_gate_cancelled");
  assert.equal(lost.clicks, 0);
});

test("Auto Create never repeats an uncertain Memory NUX action", async () => {
  const stuck = memoryNuxFixture({ clickDismisses: false });
  assert.equal(await stuck.api.waitForAutoCreateOfferGate(stuck.config, 10_000), "manual_action_required");
  assert.equal(stuck.clicks, 1);

  const cancelled = memoryNuxFixture({ authorize: false });
  assert.equal(await cancelled.api.waitForAutoCreateOfferGate(cancelled.config, 10_000), "offer_gate_cancelled");
  assert.equal(cancelled.clicks, 0);
});

test("Auto Create waits for a slowly closing Memory NUX without clicking twice", async () => {
  const delayed = memoryNuxFixture({ dismissAfterMs: 15_000 });
  assert.equal(await delayed.api.waitForAutoCreateOfferGate(delayed.config, 30_000), "offer_ready");
  assert.equal(delayed.clicks, 1);
});

test("Auto Create offer gate accepts only one rendered Thai free-offer button", async () => {
  const thai = gateFixture();
  assert.equal(thai.api.exactThaiFreeOfferButton(), thai.button);
  assert.equal(await thai.api.waitForAutoCreateOfferGate(thai.config, 1_000), "offer_ready");

  const english = gateFixture("Claim free offer");
  assert.equal(english.api.exactThaiFreeOfferButton(), null);
  assert.equal(await english.api.waitForAutoCreateOfferGate(english.config, 1_000), "offer_ready");
});

test("Auto Create accepts a non-Upgrade header plan status and rejects Upgrade", async () => {
  const freeStatus = gateFixture("ฟรี · เหลืออีก 9 วัน ข้อเสนอฟรี");
  assert.equal(freeStatus.api.autoCreateEligiblePlanControl(), freeStatus.button);
  assert.equal(await freeStatus.api.waitForAutoCreateOfferGate(freeStatus.config, 1_000), "offer_ready");

  const upgrade = gateFixture("เปลี่ยนแพ็กเกจ");
  assert.equal(upgrade.api.autoCreateEligiblePlanControl(), null);
  assert.equal(await upgrade.api.waitForAutoCreateOfferGate(upgrade.config, 1_000), "offer_upgrade");

  const upgradeWithStaleLoginEntry = gateFixture("เปลี่ยนแพ็กเกจ", true, false, false, false, false, true);
  assert.equal(await upgradeWithStaleLoginEntry.api.waitForAutoCreateOfferGate(
    upgradeWithStaleLoginEntry.config, 1_000), "offer_upgrade");

  const freeWithStaleLoginEntry = gateFixture("ข้อเสนอฟรี", true, false, false, false, false, true);
  assert.equal(await freeWithStaleLoginEntry.api.waitForAutoCreateOfferGate(
    freeWithStaleLoginEntry.config, 1_000), "manual_action_required");

  const otherPlanState = gateFixture("เหลืออีก 9 วัน", true, false, false, true);
  assert.equal(otherPlanState.api.autoCreateEligiblePlanControl(), otherPlanState.button);
  assert.equal(await otherPlanState.api.waitForAutoCreateOfferGate(otherPlanState.config, 1_000), "offer_ready");
});

test("a missing or ambiguous header remains unconfirmed", async () => {
  const missing = gateFixture("");
  assert.equal(await missing.api.waitForAutoCreateOfferGate(missing.config, 1_000), "offer_unconfirmed");
  const duplicate = gateFixture("เหลืออีก 9 วัน", true, false, false, true, true);
  assert.equal(await duplicate.api.waitForAutoCreateOfferGate(duplicate.config, 1_000), "offer_unconfirmed");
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
  assert.equal(await fixture.api.waitForAutoCreateOfferGate(fixture.config, 1_000), "email_step");
});

test("eligible offer status proceeds to the Ctrl+Shift+9 handoff", async () => {
  for (const label of ["Claim free offer", "ฟรี · เหลืออีก 9 วัน ข้อเสนอฟรี"]) {
    const fixture = gateFixture(label);
    assert.equal(await fixture.api.waitForAutoCreateOfferGate(fixture.config, 1_000), "offer_ready");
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
