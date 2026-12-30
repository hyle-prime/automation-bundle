import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import test from "node:test";

const source = readFileSync("extensions/chatgpt-login-helper/content.js", "utf8");
const challengeStart = source.indexOf("  const HARD_MANUAL_CHALLENGES = [");
const challengeEnd = source.indexOf("\n  ];", challengeStart) + "\n  ];".length;
const detectorStart = source.indexOf("  function detectState() {");
const detectorEnd = source.indexOf("\n  function renderedMatches", detectorStart);
const functions = `${source.slice(challengeStart, challengeEnd)}\n${source.slice(detectorStart, detectorEnd)}`;

type ElementFixture = {
  kind: "field" | "iframe" | "surface" | "control";
  text?: string;
  visible?: boolean;
  attrs?: Record<string, string>;
  children?: ElementFixture[];
};
function element(f: ElementFixture): any {
  return { ...f, innerText: f.text ?? "", getAttribute: (name: string) => f.attrs?.[name] ?? null,
    querySelectorAll: () => (f.children ?? []).map(element) };
}
function detect(options: { text?: string; elements?: ElementFixture[]; profile?: boolean; composer?: boolean; login?: boolean; auth?: "email" | "password" | "totp" } = {}) {
  const elements = (options.elements ?? []).map(element);
  const SELECTORS = { totpInput: ["totp"], passwordInput: ["password"], emailInput: ["email"],
    loggedInProfileControl: ["profile"], loggedInComposerControl: ["composer"], loggedInNegative: ["login"] };
  return runInNewContext(`${functions}\n({state: detectState(), reason: lastManualActionReason});`, {
    URL, SELECTORS, location: { hostname: "chatgpt.com", href: "https://chatgpt.com/" },
    document: { querySelectorAll: (selector: string) => elements.filter(e => selector === "iframe" ? e.kind === "iframe"
      : selector.startsWith("input[autocomplete") ? e.kind === "field" : e.kind === "surface") },
    rendered: (e: ElementFixture) => e.visible !== false,
    elementText: (e: ElementFixture) => e.attrs?.["aria-label"] ?? e.text ?? "",
    visibleText: () => options.text ?? "",
    hasRendered: (selectors: string[]) => selectors.some(selector => selector === options.auth
      || selector === "profile" && options.profile || selector === "composer" && options.composer || selector === "login" && options.login),
    urlKind: () => "chatgpt", loginEntryCandidates: () => options.login ? [{}] : [],
    buttonByTextRendered: () => null, singleRenderedControlByText: () => null,
    hasLoginFormRendered: () => Boolean(options.auth), claimFreeOfferButton: () => null,
    INVALID_TOTP: /invalid code/i, INVALID_CREDENTIALS: /incorrect password/i,
    ALTERNATE_AUTH_METHOD: /try another method/i, lastManualActionReason: ""
  });
}

test("plan and checkout marketing copy never becomes a payment stop without a payment surface", () => {
  for (const text of ["ChatGPT Plus subscription", "Subscribe to ChatGPT Pro", "Manage subscription payment method billing address checkout"]) {
    assert.equal(detect({ text, profile: true, composer: true }).state, "logged_in");
    assert.equal(detect({ text }).state, "unknown");
  }
});
test("offer dialog without a purchase control remains unknown, including anonymous composer", () => {
  const surface: ElementFixture = { kind: "surface", text: "ChatGPT Plus subscription checkout", children: [{ kind: "control", text: "Claim free offer" }, { kind: "control", text: "Continue" }] };
  assert.equal(detect({ text: surface.text, composer: true, elements: [surface] }).state, "unknown");
});
test("actual checkout forms and dialogs require manual action without clicking", () => {
  for (const text of ["Confirm purchase", "Complete purchase", "Pay now", "Subscribe", "Pay $20.00 USD"]) {
    const result = detect({ elements: [{ kind: "surface", text: "Checkout payment method", children: [{ kind: "control", text }] }], profile: true, composer: true });
    assert.equal(result.state, "manual_action_required");
    assert.equal(result.reason, "payment_confirmation");
  }
});

test("dialog accessible label cannot hide visible checkout context", () => {
  const result = detect({ elements: [{ kind: "surface", attrs: { "aria-label": "Upgrade plan" },
    text: "Payment method", children: [{ kind: "control", text: "Pay now" }] }], profile: true, composer: true });
  assert.equal(result.state, "manual_action_required");
  assert.equal(result.reason, "payment_confirmation");
});
test("rendered card fields and known payment iframe semantics stop even without body copy", () => {
  for (const f of [{ kind: "field", attrs: { autocomplete: "cc-number" } },
    { kind: "iframe", attrs: { title: "Secure payment input", src: "https://payments.example.test/embed" } },
    { kind: "iframe", attrs: { "aria-label": "Credit card number" } },
    { kind: "iframe", attrs: { src: "https://js.stripe.com/v3/elements" } }] as ElementFixture[]) {
    assert.equal(detect({ elements: [f] }).state, "manual_action_required");
  }
});
test("hidden payment remnants, hidden purchase controls and unrelated frames do not stop", () => {
  for (const f of [{ kind: "field", visible: false }, { kind: "iframe", visible: false, attrs: { title: "Payment" } },
    { kind: "iframe", attrs: { title: "Chat preview", src: "https://stripe.com.example.test/embed" } },
    { kind: "surface", text: "Checkout", children: [{ kind: "control", text: "Confirm purchase", visible: false }] },
    { kind: "surface", visible: false, text: "Checkout", children: [{ kind: "control", text: "Confirm purchase" }] }] as ElementFixture[]) {
    assert.equal(detect({ elements: [f], profile: true, composer: true }).state, "logged_in");
  }
});
test("auth form ordering and public shell requirements remain unchanged", () => {
  assert.equal(detect({ auth: "password", text: "ChatGPT Plus subscription", elements: [{ kind: "field" }] }).state, "password_step");
  assert.equal(detect({ auth: "totp", text: "ChatGPT Plus subscription" }).state, "totp_step");
  assert.equal(detect({ composer: true, text: "ChatGPT Plus subscription" }).state, "unknown");
  assert.equal(detect({ profile: true, composer: true, login: true }).state, "logged_out_home");
});
test("security, human and verification safeguards retain priority", () => {
  for (const [text, reason] of [["Verify you are human", "human_verification"], ["Suspicious activity", "security_review"], ["Check your email", "email_verification"], ["Phone verification", "phone_verification"]]) {
    const result = detect({ text, profile: true, composer: true });
    assert.equal(result.state, "manual_action_required"); assert.equal(result.reason, reason);
  }
});
