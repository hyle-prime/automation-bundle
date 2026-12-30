import assert from "node:assert/strict";
import test from "node:test";
import { createNoiCdpProxyBridge, routeMatchesNoiReceipt, type NoiAppliedReceipt } from "./noiCdpProxyBridgeTrial.js";

const owner = { operationId: "op-cdp", generation: 1, slot: 1 };
const profile = { name: "profile-cdp", profileId: "0123456789abcdef01234567", cdpPort: 38477 };

test("CDP bridge binds the exact created profile without a renderer approval step", async () => {
  const session = createNoiCdpProxyBridge().forOwner(owner);
  assert.equal(await session.persistCreateIntent(profile.name, new AbortController().signal), true);
  assert.equal(await session.registerProfile(profile, new AbortController().signal), true);
  assert.equal(await session.verifyStarted(profile, new AbortController().signal), true);
  assert.equal(await session.verifyNetwork(profile, "bootstrap-attempt"), false,
    "profile registration alone is not proof that a current proxy route is applied");
  const result = await session.operations.withBoundOwner!(owner, profile, new AbortController().signal,
    async (_signal, channel) => session.operations.bindProfile!(owner, profile, new AbortController().signal, channel));
  assert.equal(result, true);
});

test("route readback must match the fresh receipt and be controlled by Nối", () => {
  const receipt: NoiAppliedReceipt = {
    requestId: "01234567-89ab-4cde-8123-0123456789ab", proxy: "203.0.113.10:1080",
    scheme: "socks5", ms: 20, tested: 1, failed: 0
  };
  const route = {
    incognitoSpecific: false,
    levelOfControl: "controlled_by_this_extension",
    value: { mode: "fixed_servers", rules: { singleProxy: { scheme: "socks5", host: "203.0.113.10", port: 1080 } } }
  };
  assert.equal(routeMatchesNoiReceipt(route, receipt), true);
  assert.equal(routeMatchesNoiReceipt({ ...route, levelOfControl: "controlled_by_other_extensions" }, receipt), false);
  assert.equal(routeMatchesNoiReceipt({ ...route, value: { ...route.value, rules: { ...route.value.rules, bypassList: ["<local>"] } } }, receipt), false);
});

test("CDP bridge fails closed when the profile has no exact CDP port", async () => {
  const session = createNoiCdpProxyBridge().forOwner(owner);
  const invalid = { name: profile.name, profileId: profile.profileId };
  assert.equal(await session.registerProfile(invalid, new AbortController().signal), false);
  assert.equal(await session.verifyStarted(invalid, new AbortController().signal), false);
});
