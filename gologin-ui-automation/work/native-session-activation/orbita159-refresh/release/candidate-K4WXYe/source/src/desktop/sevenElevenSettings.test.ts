import assert from "node:assert/strict";
import test from "node:test";
import {
  normalizeNoiProxySettings, mergeNoiProxySettings, publicNoiProxySettings,
  DEFAULT_NOI_PROXY_SETTINGS, SEVEN_ELEVEN_CANDIDATE_COUNT,
  SEVEN_ELEVEN_SESSION_MINUTES, SEVEN_ELEVEN_MAX_ROUNDS, SEVEN_ELEVEN_COUNTRY
} from "./sevenElevenSettings.js";

const stored = { ...DEFAULT_NOI_PROXY_SETTINGS, username: "SyntheticUser", password: "canary-not-a-real-secret" };

test("legacy settings without provider select 711 and fixed agreed policy", () => {
  const settings = normalizeNoiProxySettings();
  assert.equal(settings.provider, "711proxy");
  assert.equal(settings.host, "global.rotgb.trustsource.live");
  assert.equal(settings.port, 10000);
  assert.equal(settings.username, "");
  assert.equal(settings.hasPassword, false);
  assert.deepEqual([SEVEN_ELEVEN_COUNTRY, SEVEN_ELEVEN_CANDIDATE_COUNT, SEVEN_ELEVEN_SESSION_MINUTES, SEVEN_ELEVEN_MAX_ROUNDS], ["TH", 20, 20, 3]);
});

test("manual Cliproxy selection preserves configured 711 credentials without mutation", () => {
  const result = mergeNoiProxySettings(stored, { provider: "cliproxy" });
  assert.equal(result.provider, "cliproxy");
  assert.equal(result.password, stored.password);
  assert.equal(stored.provider, "711proxy");
  assert.equal(mergeNoiProxySettings(result, { provider: "711proxy" }).username, "SyntheticUser");
});

test("public IPC projection omits password after serialization", () => {
  const result = publicNoiProxySettings(stored);
  assert.equal(result.hasPassword, true);
  assert.equal(Object.hasOwn(result, "password"), false);
  assert.equal(JSON.stringify(result).includes(stored.password), false);
  assert.equal(publicNoiProxySettings({ ...stored, password: "" }).hasPassword, false);
  result.username = "other";
  assert.equal(stored.username, "SyntheticUser");
});

test("roundtrip of public settings and masked password cannot erase saved secret", () => {
  for (const patch of [undefined, {}, publicNoiProxySettings(stored), { password: "********" }, { password: "••••" }]) {
    const result = mergeNoiProxySettings(stored, patch);
    assert.equal(result.password, stored.password);
    assert.equal(result.hasPassword, true);
  }
});

test("explicit password replacement and removal are intentional and preserve whitespace", () => {
  assert.equal(mergeNoiProxySettings(stored, { password: " synthetic replacement " }).password, " synthetic replacement ");
  const cleared = mergeNoiProxySettings(stored, { password: "" });
  assert.equal(cleared.password, "");
  assert.equal(cleared.hasPassword, false);
  assert.equal(mergeNoiProxySettings(undefined, { hasPassword: true }).hasPassword, false);
});

test("reject malformed gateway, ports and composed account rather than silently sending wrong credentials", () => {
  for (const host of ["", "https://gateway.example", "gateway.example:10000", "user@gateway.example", "bad..example", "bad-.example", "a".repeat(64) + ".example"]) {
    assert.throws(() => normalizeNoiProxySettings({ host }), /host/);
  }
  for (const port of [0, -1, 65536, 1.5, NaN, Infinity]) {
    assert.throws(() => normalizeNoiProxySettings({ port }), /port/);
  }
  for (const username of ["user-zone-custom", "user:secret", "bad name", "bad\nname"]) {
    assert.throws(() => normalizeNoiProxySettings({ username }), /base username/);
  }
  assert.throws(() => normalizeNoiProxySettings({ password: "bad\nsecret" }), /control/);
  assert.equal(normalizeNoiProxySettings({ host: " gateway.example ", username: " USER_123 ", port: 10000 }).username, "USER_123");
});
