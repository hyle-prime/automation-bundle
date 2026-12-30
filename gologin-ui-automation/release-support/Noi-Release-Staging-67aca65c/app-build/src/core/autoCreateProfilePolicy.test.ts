import assert from "node:assert/strict";
import test from "node:test";
import { AUTO_CREATE_GOLOGIN_PROFILE_SETTINGS, AUTO_CREATE_LOGIN_START_URL,
  refreshAutoCreateProfileLogin } from "./autoCreateProduction.js";
import { resolveGoLoginCreationProfile } from "./gologinCreationPolicy.js";
import { quickCreateChatGptStartupUrl } from "./quickCreateService.js";

test("Auto Create requests Mac ARM with the Thai language policy", () => {
  const profile = resolveGoLoginCreationProfile({ name: "auto-create-policy-check" }, AUTO_CREATE_GOLOGIN_PROFILE_SETTINGS);
  assert.equal(profile.os, "Mac ARM");
  assert.equal(profile.advanced.languageBasedOnIp, false);
  assert.equal(profile.advanced.language, "th-TH,th,en-US,en");
});

test("Auto Create opens the direct ChatGPT login route with its bridge nonce", () => {
  const url = new URL(quickCreateChatGptStartupUrl({ advanced: {} }, "fixture_nonce_1234", AUTO_CREATE_LOGIN_START_URL));
  assert.equal(url.origin, "https://chatgpt.com");
  assert.equal(url.pathname, "/auth/login");
  assert.equal(url.searchParams.get("gla_job"), "fixture_nonce_1234");
  assert.equal(url.searchParams.get("gla_port"), "38476");
  assert.match(url.hash, /^#gla_job=fixture_nonce_1234&gla_port=38476$/);
});

test("every Auto Create proxy retry replaces the terminal bridge nonce", async () => {
  const profile = { name: "profile", profileId: "1".padStart(24, "0"), proxyEndpoint: "127.0.0.1:1000",
    extensionNonce: "old-terminal-nonce", startupUrl: "https://chatgpt.com/" };
  const urls: string[] = [];
  await refreshAutoCreateProfileLogin(profile, async (url) => { urls.push(url); });
  const firstNonce = profile.extensionNonce;
  await refreshAutoCreateProfileLogin(profile, async (url) => { urls.push(url); });
  assert.notEqual(firstNonce, "old-terminal-nonce");
  assert.notEqual(profile.extensionNonce, firstNonce);
  assert.equal(urls.length, 2);
  assert.equal(urls.every((value) => new URL(value).pathname === "/auth/login"), true);
  assert.equal(new URL(urls[1]!).searchParams.get("gla_job"), profile.extensionNonce);
});
