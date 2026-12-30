import assert from "node:assert/strict";
import test from "node:test";
import { CHATGPT_SELECTORS, classifyChatGptStateSnapshot } from "./core/chatgptStateDetector.js";

test("detects current Thai ChatGPT logged-out home from the stable app login class", () => {
  assert.equal(CHATGPT_SELECTORS.loggedOutHome[0], "button.wm-app-loginButton");
  assert.equal(classifyChatGptStateSnapshot({
    url: "https://chatgpt.com/",
    bodyText: "ลงชื่อเข้าใช้",
    visibleSelectors: [CHATGPT_SELECTORS.loggedOutHome[0]]
  }).state, "chatgpt_logged_out_home");
});

test("detects ChatGPT email step", () => {
  assert.equal(classifyChatGptStateSnapshot({
    url: "https://auth.openai.com/log-in",
    bodyText: "Log in or sign up Email address Continue",
    visibleSelectors: [CHATGPT_SELECTORS.emailInput[0]]
  }).state, "email_step");
});

test("detects ChatGPT password step", () => {
  assert.equal(classifyChatGptStateSnapshot({
    url: "https://auth.openai.com/log-in/password",
    bodyText: "Enter your password Password Continue",
    visibleSelectors: [CHATGPT_SELECTORS.passwordInput[0]]
  }).state, "password_step");
});

test("treats passkey text beside a visible password field as an optional method, not a challenge", () => {
  assert.equal(classifyChatGptStateSnapshot({
    url: "https://auth.openai.com/log-in/password",
    bodyText: "Enter your password Continue Use a passkey instead",
    visibleSelectors: [CHATGPT_SELECTORS.passwordInput[0]]
  }).state, "password_step");
});

test("detects ChatGPT TOTP step", () => {
  assert.equal(classifyChatGptStateSnapshot({
    url: "https://auth.openai.com/mfa-challenge/example",
    bodyText: "Verify your identity One-time code Continue Try another method",
    visibleSelectors: [CHATGPT_SELECTORS.totpInput[0]]
  }).state, "totp_step");
});

test("detects ChatGPT logged-in success with positive and negative signals", () => {
  assert.equal(classifyChatGptStateSnapshot({
    url: "https://chatgpt.com/",
    bodyText: "Where should we begin?",
    visibleSelectors: [CHATGPT_SELECTORS.loggedInProfile[0], CHATGPT_SELECTORS.loggedInPrompt[0]]
  }).state, "logged_in");
});

test("detects manual action challenge without bypassing", () => {
  assert.equal(classifyChatGptStateSnapshot({
    url: "https://auth.openai.com/",
    bodyText: "Verify you are human before continuing",
    visibleSelectors: []
  }).state, "manual_action_required");
});

test("hard challenge remains manual even when a credential field is visible underneath it", () => {
  assert.equal(classifyChatGptStateSnapshot({
    url: "https://auth.openai.com/log-in/password",
    bodyText: "Verify you are human Password Continue",
    visibleSelectors: [CHATGPT_SELECTORS.passwordInput[0]]
  }).state, "manual_action_required");
});

test("alternate authentication without a login field requires manual action", () => {
  const result = classifyChatGptStateSnapshot({
    url: "https://auth.openai.com/mfa-challenge/example",
    bodyText: "Use a passkey or security key Try another method",
    visibleSelectors: []
  });
  assert.equal(result.state, "manual_action_required");
  assert.equal(result.reason, "alternate_auth_method_without_login_field");
});

test("known logged-out home wins over passive alternate-method copy", () => {
  assert.equal(classifyChatGptStateSnapshot({
    url: "https://chatgpt.com/",
    bodyText: "Log in Try another method",
    visibleSelectors: [CHATGPT_SELECTORS.loggedOutHome[0]]
  }).state, "chatgpt_logged_out_home");
});

test("detects unknown ChatGPT state", () => {
  assert.equal(classifyChatGptStateSnapshot({
    url: "https://chatgpt.com/",
    bodyText: "Loading",
    visibleSelectors: []
  }).state, "unknown");
});
