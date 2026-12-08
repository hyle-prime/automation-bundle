import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { createRegistrationSavePasswordPromptWatchGate } from "./core/chatgptRegistrationService.js";

type Json = Record<string, any>;

const content = readFileSync(new URL("../extensions/chatgpt-login-helper/content.js", import.meta.url), "utf8");

function section(start: string, end: string): string {
  const from = content.indexOf(start);
  const to = content.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `missing source section: ${start}`);
  return content.slice(from, to);
}

const overlaySource = section(
  "  function registrationMfaSecurityControl()",
  "  function registrationMfaAuthenticatorToggle()"
);
const registrationActivationSource = section(
  "  async function activateRegistrationElement(",
  "  function registrationCookieConsentDialogs()"
);
const mfaActivationSource = section(
  "  async function waitForRegistrationMfaControlCommit(",
  "  function registrationMfaAuthenticatorToggle()"
);

class FakeControl {
  removed = false;

  constructor(
    readonly text = "",
    readonly attributes: Record<string, string> = {}
  ) {}

  getAttribute(name: string) {
    return this.attributes[name] ?? null;
  }
}

class FakeDialog {
  constructor(
    readonly children: FakeControl[],
    readonly descendants: Array<FakeControl | FakeDialog> = [],
    readonly text = ""
  ) {}

  matches(selector: string) {
    return selector === ":modal";
  }

  contains(target: unknown): boolean {
    return this.children.includes(target as FakeControl)
      || this.descendants.some((descendant) => (
        descendant === target
        || (descendant instanceof FakeDialog && descendant.contains(target))
      ));
  }

  private descendantControls(): FakeControl[] {
    return this.descendants.flatMap((descendant) => (
      descendant instanceof FakeDialog
        ? [...descendant.children, ...descendant.descendantControls()]
        : [descendant]
    ));
  }

  querySelectorAll(selector: string) {
    if (selector === "[data-testid]") {
      return this.descendantControls().filter((element) => element.getAttribute("data-testid"));
    }
    if (selector === "button,[role=\"button\"]") return this.children;
    return [];
  }
}

function overlayContext(dialogs: () => FakeDialog[], toggle: FakeControl, activate: (control: FakeControl) => Promise<boolean>): Json {
  return {
    document: {
      querySelectorAll(selector: string) {
        if (selector === "dialog:modal") return dialogs();
        if (selector === "[role=\"dialog\"]") return dialogs();
        if (selector === "[aria-modal=\"true\"]") return [];
        return [];
      }
    },
    rendered: (element: { removed?: boolean }) => !element.removed,
    elementText: (element: { text?: string }) => element.text ?? "",
    registrationMfaAuthenticatorToggle: () => toggle,
    registrationMfaSecurityControl: () => null,
    activateRegistrationElement: async (control: FakeControl, _delay: unknown, resolve: () => FakeControl | null) => {
      const current = resolve();
      assert.equal(current, control);
      return activate(control);
    },
    REGISTRATION_PRE_EMAIL_BUTTON_DELAY_MS: 0,
    MFA_PROMOTION_TEXT: /(?:claim(?:\s+free)?\s+offer|try plus free|plus free for 1 month|upgrade to (?:chatgpt )?(?:plus|pro)|choose (?:a )?plan|view plans|chatgpt plans|pricing (?:plans?|options?)|image creation got a major upgrade|higher-quality results,\s*faster generation,\s*and smarter creative tools)/iu,
    MFA_PROMOTION_DISMISS_LABEL: /^(?:Close|Dismiss|Not now|Maybe later|No thanks|Đóng|Không, cảm ơn)$/iu,
    MFA_PROMOTION_DISMISS_TEST_IDS: new Set(["close-button", "close-modal-button", "modal-close-button", "dismiss-button"]),
    Date,
    sleep: async () => undefined,
    sendState: async () => undefined
  };
}

test("MFA guard dismisses one exact control in a known promotion before touching the Authenticator toggle", async () => {
  const toggle = new FakeControl("Authenticator app", { "aria-checked": "false" });
  const dismiss = new FakeControl("Not now");
  const promotionEvidence = new FakeControl("", { "data-testid": "pricing-modal-plan-grid" });
  const innerSecurity = new FakeDialog([], [toggle]);
  const security = new FakeDialog([], [innerSecurity, toggle]);
  const promotion = new FakeDialog([dismiss], [promotionEvidence]);
  let activeDialogs = [security, innerSecurity, promotion];
  const activated: FakeControl[] = [];
  const dismissPromotion = runInNewContext(
    `${overlaySource}\ndismissRegistrationMfaPromotionOverlay;`,
    overlayContext(() => activeDialogs, toggle, async (control) => {
      activated.push(control);
      activeDialogs = [security, innerSecurity];
      return true;
    })
  ) as (options?: Json) => Promise<string>;

  assert.equal(await dismissPromotion(), "mfa_promotion_dismissed");
  assert.deepEqual(activated, [dismiss]);
  assert.equal(activated.includes(toggle), false);
});

test("MFA guard dismisses only Close in the exact Image Creation promotion before touching the Authenticator toggle", async () => {
  const toggle = new FakeControl("Authenticator app", { "aria-checked": "false" });
  const close = new FakeControl("Close", { "data-testid": "close-button", "aria-label": "Close" });
  const tryIt = new FakeControl("Try it");
  const innerSecurity = new FakeDialog([], [toggle]);
  const security = new FakeDialog([], [innerSecurity, toggle]);
  const promotion = new FakeDialog(
    [close, tryIt],
    [],
    "Image creation got a major upgrade Higher-quality results, faster generation, and smarter creative tools Try it"
  );
  let activeDialogs = [security, innerSecurity, promotion];
  const activated: FakeControl[] = [];
  const dismissPromotion = runInNewContext(
    `${overlaySource}\ndismissRegistrationMfaPromotionOverlay;`,
    overlayContext(() => activeDialogs, toggle, async (control) => {
      activated.push(control);
      assert.equal(control, close);
      activeDialogs = [security, innerSecurity];
      return true;
    })
  ) as () => Promise<string>;

  assert.equal(await dismissPromotion(), "mfa_promotion_dismissed");
  assert.deepEqual(activated, [close]);
  assert.equal(activated.includes(tryIt), false);
  assert.equal(activated.includes(toggle), false);
});

test("MFA guard leaves an unknown image or Security dialog with a close-button open", async () => {
  const toggle = new FakeControl("Authenticator app", { "aria-checked": "false" });
  const close = new FakeControl("Close", { "data-testid": "close-button", "aria-label": "Close" });
  const innerSecurity = new FakeDialog([], [toggle]);
  const security = new FakeDialog([], [innerSecurity, toggle]);
  const unknown = new FakeDialog([close], [], "Image settings for Security");
  let activations = 0;
  const dismissPromotion = runInNewContext(
    `${overlaySource}\ndismissRegistrationMfaPromotionOverlay;`,
    overlayContext(() => [security, innerSecurity, unknown], toggle, async () => {
      activations += 1;
      return true;
    })
  ) as () => Promise<string>;

  assert.equal(await dismissPromotion(), "mfa_overlay_unknown_blocking_dialog");
  assert.equal(activations, 0);
});

test("MFA guard leaves a known promotion with two eligible dismiss controls open", async () => {
  const toggle = new FakeControl("Authenticator app", { "aria-checked": "false" });
  const closeOne = new FakeControl("Close", { "data-testid": "close-button", "aria-label": "Close" });
  const closeTwo = new FakeControl("Dismiss", { "data-testid": "dismiss-button", "aria-label": "Dismiss" });
  const innerSecurity = new FakeDialog([], [toggle]);
  const security = new FakeDialog([], [innerSecurity, toggle]);
  const promotion = new FakeDialog(
    [closeOne, closeTwo],
    [],
    "Image creation got a major upgrade Higher-quality results, faster generation, and smarter creative tools"
  );
  let activations = 0;
  const dismissPromotion = runInNewContext(
    `${overlaySource}\ndismissRegistrationMfaPromotionOverlay;`,
    overlayContext(() => [security, innerSecurity, promotion], toggle, async () => {
      activations += 1;
      return true;
    })
  ) as () => Promise<string>;

  assert.equal(await dismissPromotion(), "mfa_promotion_dismiss_control_unavailable");
  assert.equal(activations, 0);
});

test("MFA guard leaves an unknown secondary Security dialog open and reports a fixed manual-action reason", async () => {
  const toggle = new FakeControl("Authenticator app", { "aria-checked": "false" });
  const innerSecurity = new FakeDialog([], [toggle]);
  const security = new FakeDialog([], [innerSecurity, toggle]);
  const unknown = new FakeDialog([new FakeControl("Continue")]);
  let activations = 0;
  const dismissPromotion = runInNewContext(
    `${overlaySource}\ndismissRegistrationMfaPromotionOverlay;`,
    overlayContext(() => [security, innerSecurity, unknown], toggle, async () => {
      activations += 1;
      return true;
    })
  ) as () => Promise<string>;

  assert.equal(await dismissPromotion(), "mfa_overlay_unknown_blocking_dialog");
  assert.equal(activations, 0);
});

test("MFA guard performs no activation when only the allowed Security dialog is present", async () => {
  const toggle = new FakeControl("Authenticator app", { "aria-checked": "false" });
  const security = new FakeDialog([], [toggle]);
  let activations = 0;
  const dismissPromotion = runInNewContext(
    `${overlaySource}\ndismissRegistrationMfaPromotionOverlay;`,
    overlayContext(() => [security], toggle, async () => {
      activations += 1;
      return true;
    })
  ) as () => Promise<string>;

  assert.equal(await dismissPromotion(), "mfa_overlay_clear");
  assert.equal(activations, 0);
});

test("activation does not re-resolve or click a target after its delayed overlay guard rejects it", async () => {
  let resolved = 0;
  let clicks = 0;
  const target = {
    isConnected: true,
    disabled: false,
    getAttribute: () => null,
    scrollIntoView() {},
    focus() {},
    click() { clicks += 1; }
  };
  const activate = runInNewContext(
    `${registrationActivationSource}\nactivateRegistrationElement;`,
    {
      rendered: () => true,
      sleepRandomDelay: async () => undefined,
      activateTrustedElement: async () => null
    }
  ) as (...args: unknown[]) => Promise<boolean>;

  assert.equal(
    await activate(target, [0, 0], () => {
      resolved += 1;
      return target;
    }, async () => false),
    false
  );
  assert.equal(resolved, 0);
  assert.equal(clicks, 0);
});

test("a promotion appearing during target resolution blocks the stale click and recovers once", async () => {
  let now = 0;
  let promotionMounted = false;
  let activationCalls = 0;
  let clicks = 0;
  const toggle = {};
  const activateMfa = runInNewContext(
    `${mfaActivationSource}\nactivateRegistrationMfaControl;`,
    {
      REGISTRATION_MFA_OVERLAY_RECOVERY_ATTEMPTS: 1,
      REGISTRATION_MFA_BUTTON_DELAY_RANGE_MS: [0, 0],
      Date: { now: () => now },
      sleep: async (delay: number) => { now += Math.max(1, delay); },
      ensureRegistrationMfaOverlayClear: async () => {
        if (promotionMounted) {
          promotionMounted = false;
          return { clear: true, recovered: true, reason: "mfa_promotion_dismissed" };
        }
        return { clear: true, recovered: false, reason: "mfa_overlay_clear" };
      },
      registrationMfaOverlaySnapshot: () => ({
        reason: promotionMounted ? "mfa_promotion_detected" : "mfa_overlay_clear"
      }),
      activateRegistrationElement: async (_target: unknown, _delay: unknown, resolve: () => unknown, before: () => Promise<boolean>) => {
        activationCalls += 1;
        assert.equal(await before(), true);
        if (activationCalls === 1) promotionMounted = true;
        const current = resolve();
        if (!current) return false;
        clicks += 1;
        return true;
      }
    }
  ) as (config: Json, options: Json) => Promise<Json>;

  const result = await activateMfa({}, {
    resolveCurrent: () => toggle,
    isCommitted: () => false
  });
  assert.equal(result.ok, true);
  assert.equal(result.reason, "mfa_control_activated");
  assert.equal(result.recoveredPromotion, true);
  assert.equal(activationCalls, 2);
  assert.equal(clicks, 1);
});

test("MFA control activation performs exactly one normal activation when no overlay is present", async () => {
  let now = 0;
  let activationCalls = 0;
  const toggle = {};
  const activateMfa = runInNewContext(
    `${mfaActivationSource}\nactivateRegistrationMfaControl;`,
    {
      REGISTRATION_MFA_OVERLAY_RECOVERY_ATTEMPTS: 1,
      REGISTRATION_MFA_BUTTON_DELAY_RANGE_MS: [0, 0],
      Date: { now: () => now },
      sleep: async (delay: number) => { now += Math.max(1, delay); },
      ensureRegistrationMfaOverlayClear: async () => ({
        clear: true,
        recovered: false,
        reason: "mfa_overlay_clear"
      }),
      registrationMfaOverlaySnapshot: () => ({ reason: "mfa_overlay_clear" }),
      activateRegistrationElement: async (_target: unknown, _delay: unknown, resolve: () => unknown, before: () => Promise<boolean>) => {
        activationCalls += 1;
        assert.equal(await before(), true);
        assert.equal(resolve(), toggle);
        return true;
      }
    }
  ) as (config: Json, options: Json) => Promise<Json>;

  const result = await activateMfa({}, {
    resolveCurrent: () => toggle,
    isCommitted: () => false
  });
  assert.equal(result.ok, true);
  assert.equal(result.recoveredPromotion, false);
  assert.equal(activationCalls, 1);
});

test("MFA recovery does not retry or double-toggle after the first activation committed", async () => {
  let now = 0;
  let activated = false;
  let activationCalls = 0;
  const toggle = {};
  const activateMfa = runInNewContext(
    `${mfaActivationSource}\nactivateRegistrationMfaControl;`,
    {
      REGISTRATION_MFA_OVERLAY_RECOVERY_ATTEMPTS: 1,
      REGISTRATION_MFA_BUTTON_DELAY_RANGE_MS: [0, 0],
      Date: { now: () => now },
      sleep: async (delay: number) => { now += Math.max(1, delay); },
      ensureRegistrationMfaOverlayClear: async () => ({
        clear: true,
        recovered: false,
        reason: "mfa_overlay_clear"
      }),
      registrationMfaOverlaySnapshot: () => ({ reason: "mfa_overlay_clear" }),
      activateRegistrationElement: async () => {
        activationCalls += 1;
        activated = true;
        return false;
      }
    }
  ) as (config: Json, options: Json) => Promise<Json>;

  const result = await activateMfa({}, {
    resolveCurrent: () => toggle,
    isCommitted: () => activated
  });
  assert.equal(result.ok, true);
  assert.equal(result.reason, "mfa_control_committed");
  assert.equal(result.recoveredPromotion, false);
  assert.equal(activationCalls, 1);
});

test("registration starts at most one additional exact native save-password watcher at MFA Security entry", () => {
  const gate = createRegistrationSavePasswordPromptWatchGate();
  assert.deepEqual(gate.next({ state: "logged_in" } as any), ["initial"]);
  assert.deepEqual(gate.next({
    state: "registration_waiting_auth",
    notes: "mfa_security_route_requested_post_auth_ms_42"
  } as any), ["mfa-entry"]);
  assert.deepEqual(gate.next({ state: "registration_mfa_settings" } as any), []);
  assert.deepEqual(gate.next({ state: "registration_mfa_settings" } as any), []);

  const firstMfaEventGate = createRegistrationSavePasswordPromptWatchGate();
  assert.deepEqual(firstMfaEventGate.next({
    state: "registration_waiting_auth",
    notes: "mfa_security_route_requested_post_auth_ms_0"
  } as any), ["mfa-entry"]);
  assert.deepEqual(firstMfaEventGate.next({
    state: "registration_waiting_auth",
    notes: "mfa_security_route_requested_post_auth_ms_0"
  } as any), []);
  assert.deepEqual(firstMfaEventGate.next({ state: "logged_in" } as any), []);

  const firstMfaStateGate = createRegistrationSavePasswordPromptWatchGate();
  assert.deepEqual(firstMfaStateGate.next({ state: "registration_mfa_settings" } as any), ["mfa-entry"]);
  assert.deepEqual(firstMfaStateGate.next({ state: "logged_in" } as any), []);
});
