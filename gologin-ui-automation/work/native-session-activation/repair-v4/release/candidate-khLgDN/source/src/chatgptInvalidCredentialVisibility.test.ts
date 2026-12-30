import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync("extensions/chatgpt-login-helper/content.js", "utf8");
const detectorStart = source.indexOf("  function detectState() {");
const detectorEnd = source.indexOf("\n  function loginPasswordChoice()", detectorStart);
assert.ok(detectorStart >= 0 && detectorEnd > detectorStart);
const detector = source.slice(detectorStart, detectorEnd);

function classify(bodyText: string, errorText: string): string {
  return runInNewContext(`${detector}\ndetectState();`, {
    urlKind: () => "chatgpt",
    visibleText: () => bodyText,
    visibleErrorText: () => errorText,
    SELECTORS: {
      totpInput: ["totp"], passwordInput: ["password"], emailInput: ["email"],
      loggedInNegative: [], loggedInProfileControl: [], loggedInComposerControl: []
    },
    hasRendered: (selectors: string[]) => selectors.includes("password"),
    location: { href: "https://auth.openai.com/log-in/password", hostname: "auth.openai.com" },
    HARD_MANUAL_CHALLENGES: [],
    loginPasswordChoice: () => null,
    INVALID_TOTP: /invalid code/i,
    INVALID_CREDENTIALS: /incorrect password|invalid email/i,
    hasContextualPaymentSurface: () => false,
    ALTERNATE_AUTH_METHOD: /$a/,
    loginEntryCandidates: () => [],
    buttonByTextRendered: () => null,
    hasLoginFormRendered: () => true,
    claimFreeOfferButton: () => null,
    lastManualActionReason: ""
  });
}

test("login helper ignores credential-like prose outside a rendered error surface", () => {
  assert.equal(classify("Help: Incorrect password guidance", ""), "password_step");
});

test("login helper accepts a rendered credential error on the active form", () => {
  assert.equal(classify("Incorrect password", "Incorrect password"), "invalid_credentials");
});
