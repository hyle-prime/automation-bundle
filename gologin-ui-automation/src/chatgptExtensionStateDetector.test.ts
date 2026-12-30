import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import {
  CHATGPT_EXTENSION_SELECTORS,
  classifyChatGptExtensionSnapshot
} from "./core/chatgptExtensionStateDetector.js";

test("extension detector recognizes the current Thai ChatGPT login button", () => {
  assert.equal(CHATGPT_EXTENSION_SELECTORS.loggedOutHome[0], "button.wm-app-loginButton");
  assert.equal(classifyChatGptExtensionSnapshot({
    url: "https://chatgpt.com/",
    bodyText: "ลงชื่อเข้าใช้",
    visibleSelectors: [CHATGPT_EXTENSION_SELECTORS.loggedOutHome[0]]
  }), "logged_out_home");
});

test("shipped helper prioritizes the uncovered app login button and rejects ambiguous text matches", async () => {
  const source = await readFile(resolve("extensions", "chatgpt-login-helper", "content.js"), "utf8");
  const appSelectorIndex = source.indexOf('"button.wm-app-loginButton"');
  const sidebarSelectorIndex = source.indexOf('"button.wm-sidebar-loginButton"');
  assert.ok(appSelectorIndex >= 0);
  assert.ok(sidebarSelectorIndex > appSelectorIndex);
  assert.match(source, /function loginEntryCandidates\(\)[\s\S]*?renderedMatches\(SELECTORS\.loggedOutHome\)/);
  assert.match(source, /matches\.length === 1 \? matches\[0\] : null/);
});

test("narrow viewport login falls back to the unique rendered app control when hit testing is covered", async () => {
  const source = await readFile(resolve("extensions", "chatgpt-login-helper", "content.js"), "utf8");
  const start = source.indexOf("function loginButton()");
  const end = source.indexOf("async function dismissLoginCookieConsent", start);
  const loginBlock = source.slice(start, end);
  const interactableIndex = loginBlock.indexOf("candidates.filter(interactable)");
  const renderedAppIndex = loginBlock.indexOf('button.wm-app-loginButton');
  assert.ok(interactableIndex >= 0);
  assert.ok(renderedAppIndex > interactableIndex);
  assert.match(loginBlock, /visible\(button\)/);
  assert.doesNotMatch(loginBlock, /wm-sidebar-loginButton/);
  assert.match(loginBlock, /\[data-testid=\\"login-button\\"\]/);
  assert.doesNotMatch(loginBlock, /window\.resizeTo|screenX|screenY/);

  const activationBlock = source.slice(
    source.indexOf("async function activateLoginHome"),
    source.indexOf("async function fillEmailStep")
  );
  assert.match(activationBlock, /await activateLoginPointer\(login, result =>/);
  assert.match(activationBlock, /await waitForState\(/);
});

test("login helper reveals one exact responsive sidebar before classifying the authenticated shell", async () => {
  const source = await readFile(resolve("extensions", "chatgpt-login-helper", "content.js"), "utf8");
  const start = source.indexOf("  async function revealResponsiveAuthenticatedSidebar");
  const end = source.indexOf("\n  async function observeLoginBootstrapState", start);
  assert.ok(start >= 0 && end > start);
  const block = source.slice(start, end);
  const toggle = {};
  const recovery: { responsiveSidebarAttempted?: boolean } = {};
  const sent: unknown[] = [];
  const opened = await runInNewContext(`${block}\nrevealResponsiveAuthenticatedSidebar({ nonce: "bound", mode: "login" }, recovery);`, {
    location: { hostname: "chatgpt.com" },
    recovery,
    detectState: () => "unknown",
    hasLoginFormRendered: () => false,
    loginHasUnknownBlockingDialog: () => false,
    hasRendered: (selectors: unknown) => selectors === "composer",
    SELECTORS: { loggedInNegative: "logged-out", loggedInComposerControl: "composer" },
    singleRenderedBySelector: (selectors: string[]) => selectors.includes('button[data-testid="open-sidebar-button"]') ? toggle : null,
    updateMarker: () => undefined,
    activateLoginPointer: async (candidate: unknown) => candidate === toggle,
    sendState: async (...args: unknown[]) => { sent.push(args); }
  });
  assert.equal(opened, true);
  assert.equal(recovery.responsiveSidebarAttempted, true);
  assert.equal(sent.length, 1);
  assert.equal((sent[0] as unknown[])[1], "unknown");
  assert.equal((sent[0] as unknown[])[2], "responsive_sidebar_revealed");
  assert.match(block, /singleRenderedBySelector\(\['button\[data-testid="open-sidebar-button"\]', 'button\[aria-label="Show sidebar"\]'\]\)/);
  assert.doesNotMatch(block, /textContent|:has-text|querySelector/);
});

test("login helper does not open the responsive sidebar without a composer signal", async () => {
  const source = await readFile(resolve("extensions", "chatgpt-login-helper", "content.js"), "utf8");
  const start = source.indexOf("  async function revealResponsiveAuthenticatedSidebar");
  const end = source.indexOf("\n  async function observeLoginBootstrapState", start);
  let activated = 0;
  const opened = await runInNewContext(`${source.slice(start, end)}\nrevealResponsiveAuthenticatedSidebar({ nonce: "bound", mode: "login" }, {});`, {
    location: { hostname: "chatgpt.com" },
    detectState: () => "unknown",
    hasLoginFormRendered: () => false,
    loginHasUnknownBlockingDialog: () => false,
    hasRendered: () => false,
    SELECTORS: { loggedInNegative: "logged-out", loggedInComposerControl: "composer" },
    activateLoginPointer: async () => { activated += 1; return true; }
  });
  assert.equal(opened, false);
  assert.equal(activated, 0);
});

test("extension detector finds email step from auth DOM snapshot", () => {
  assert.equal(classifyChatGptExtensionSnapshot({
    url: "https://auth.openai.com/log-in",
    bodyText: "Log in or sign up Email address Continue",
    visibleSelectors: [CHATGPT_EXTENSION_SELECTORS.emailInput[0]]
  }), "email_step");
});

test("extension detector recognizes the current Thai email input", () => {
  assert.equal(classifyChatGptExtensionSnapshot({
    url: "https://chatgpt.com/auth/login?next=%2F",
    bodyText: "ลงชื่อเข้าใช้หรือสร้างบัญชี อีเมล ดำเนินการต่อ",
    visibleSelectors: ['input[placeholder="อีเมล"]']
  }), "email_step");
});

test("extension detector finds password step from auth DOM snapshot", () => {
  assert.equal(classifyChatGptExtensionSnapshot({
    url: "https://auth.openai.com/log-in/password",
    bodyText: "Enter your password Password Continue",
    visibleSelectors: [CHATGPT_EXTENSION_SELECTORS.passwordInput[0]]
  }), "password_step");
});

test("extension detector finds TOTP step even when Try another method text is present", () => {
  assert.equal(classifyChatGptExtensionSnapshot({
    url: "https://auth.openai.com/mfa-challenge/example",
    bodyText: "Verify your identity One-time code Continue Try another method",
    visibleSelectors: [CHATGPT_EXTENSION_SELECTORS.totpInput[0]]
  }), "totp_step");
});

test("extension detector stops at manual action when no TOTP field is available", () => {
  assert.equal(classifyChatGptExtensionSnapshot({
    url: "https://auth.openai.com/mfa-challenge/example",
    bodyText: "Try another method Passkey Security key",
    visibleSelectors: []
  }), "manual_action_required");
});

test("extension detector finds logged-in state from positive and negative signals", () => {
  assert.equal(classifyChatGptExtensionSnapshot({
    url: "https://chatgpt.com/",
    bodyText: "Where should we begin?",
    visibleSelectors: [
      CHATGPT_EXTENSION_SELECTORS.loggedInProfileControl[0],
      CHATGPT_EXTENSION_SELECTORS.loggedInComposerControl[0]
    ]
  }), "logged_in");
});

test("extension detector treats pricing offer as manual offer prompt", () => {
  assert.equal(classifyChatGptExtensionSnapshot({
    url: "https://chatgpt.com/?promo_campaign=plus-1-month-free#pricing",
    bodyText: "ChatGPT Plans Plus free for 1 month Claim free offer",
    visibleSelectors: [
      CHATGPT_EXTENSION_SELECTORS.loggedInProfileControl[0],
      CHATGPT_EXTENSION_SELECTORS.loggedInComposerControl[0],
      CHATGPT_EXTENSION_SELECTORS.offerControl[0]
    ]
  }), "offer_prompt");
});

test("authenticated promo URL without an offer control is not trapped in offer flow", () => {
  assert.equal(classifyChatGptExtensionSnapshot({
    url: "https://chatgpt.com/?promo_campaign=plus-1-month-free#pricing",
    bodyText: "Where should we begin?",
    visibleSelectors: [
      CHATGPT_EXTENSION_SELECTORS.loggedInProfileControl[0],
      CHATGPT_EXTENSION_SELECTORS.loggedInComposerControl[0]
    ]
  }), "logged_in");
});

test("extension detector keeps unauthenticated promo shells and anonymous composers pending", () => {
  assert.equal(classifyChatGptExtensionSnapshot({
    url: "https://chatgpt.com/?promo_campaign=plus-1-month-free#pricing",
    bodyText: "ChatGPT Plans Plus free for 1 month Claim free offer",
    visibleSelectors: []
  }), "unknown");
  assert.equal(classifyChatGptExtensionSnapshot({
    url: "https://chatgpt.com/",
    bodyText: "What are you working on?",
    visibleSelectors: [CHATGPT_EXTENSION_SELECTORS.loggedInComposerControl[0]]
  }), "unknown");
});

test("extension detector requires the exact ChatGPT hostname for authenticated state", () => {
  assert.equal(classifyChatGptExtensionSnapshot({
    url: "https://chatgpt.com.example.test/",
    bodyText: "Where should we begin?",
    visibleSelectors: [
      CHATGPT_EXTENSION_SELECTORS.loggedInProfileControl[0],
      CHATGPT_EXTENSION_SELECTORS.loggedInComposerControl[0]
    ]
  }), "unknown");
});

test("extension detector keeps login form ahead of pricing offer", () => {
  assert.equal(classifyChatGptExtensionSnapshot({
    url: "https://chatgpt.com/auth/login#pricing",
    bodyText: "Log in or sign up Email address Continue ChatGPT Plans Plus free for 1 month Claim free offer",
    visibleSelectors: [CHATGPT_EXTENSION_SELECTORS.emailInput[0]]
  }), "email_step");
});
