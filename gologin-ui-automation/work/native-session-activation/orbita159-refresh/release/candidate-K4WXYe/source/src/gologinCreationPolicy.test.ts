import test from "node:test";
import assert from "node:assert/strict";
import { resolveGoLoginCreationProfile } from "./core/gologinCreationPolicy.js";
import { needsAdvancedCreationTab } from "./gologin/profileCreationFlow.js";

test("creation leaves Advanced unopened when only location tabs have work", () => {
  assert.equal(needsAdvancedCreationTab({}), false);
  assert.equal(needsAdvancedCreationTab({ timezone: "auto", geolocation: "prompt", geolocationBasedOnIp: false }), false);
  assert.equal(needsAdvancedCreationTab({ timezone: "auto", startUrl: undefined }), false);
  assert.equal(needsAdvancedCreationTab({ geolocationLatitude: 13.7563, geolocationLongitude: 100.5018, geolocationAccuracy: 10 }), false);
});

test("creation still visits Advanced for every explicit clear value and the resolved operator baseline", () => {
  assert.equal(needsAdvancedCreationTab({ timezone: "auto", localStorage: false }), true);
  assert.equal(needsAdvancedCreationTab({ videoInputs: 0 }), true);
  assert.equal(needsAdvancedCreationTab({ dns: "" }), true);
  assert.equal(needsAdvancedCreationTab({ launchArgs: [] }), true);
  assert.equal(needsAdvancedCreationTab(resolveGoLoginCreationProfile({ name: "default" }).advanced), true);
});

test("GoLogin reviewed baseline preserves generated hardware and renderer modes", () => {
  const p = resolveGoLoginCreationProfile({ name: "test" });
  assert.equal(p.os, "Windows 11"); assert.equal(p.advanced.webrtc, "based-on-ip");
  assert.equal(p.advanced.potentiallyVulnerablePlugins, false);
  for (const key of ["userAgent", "cpuThreads", "ramGb", "resolution", "canvas", "clientRects", "audioContext", "webglImage", "orbitaVersion", "indexedDb"] as const) assert.equal(p.advanced[key], undefined);
  assert.equal(p.advanced.dns, ""); assert.deepEqual(p.advanced.launchArgs, []);
});
test("Mac ARM uses the requested Bangkok location and disables WebRTC", () => {
  const mac = resolveGoLoginCreationProfile({ name: "mac" }, { os: "Mac ARM" });
  assert.equal(mac.advanced.webrtc, "off");
  assert.equal(mac.advanced.timezone, "Asia/Bangkok");
  assert.equal(mac.advanced.geolocation, "prompt");
  assert.equal(mac.advanced.geolocationBasedOnIp, false);
  assert.equal(mac.advanced.geolocationLatitude, 13.7563);
  assert.equal(mac.advanced.geolocationLongitude, 100.5018);
  assert.equal(mac.advanced.geolocationAccuracy, 10);
  const windows = resolveGoLoginCreationProfile({ name: "windows" }, { os: "Windows 11" });
  assert.equal(windows.advanced.webrtc, "based-on-ip");
  assert.equal(windows.advanced.timezone, "based-on-ip");
  assert.equal(windows.advanced.geolocationBasedOnIp, true);
});
test("explicit false, zero and clear values survive profile precedence", () => {
  const p = resolveGoLoginCreationProfile({ name: "test", language: "de-DE,de", startUrl: "https://example.com",
    advanced: { language: "fr-FR,fr", localStorage: false, videoInputs: 0, dns: "", launchArgs: [] }
  }, { locale: "thai", advanced: { localStorage: true, dns: "1.1.1.1" } });
  assert.equal(p.advanced.language, "fr-FR,fr"); assert.equal(p.advanced.localStorage, false);
  assert.equal(p.advanced.videoInputs, 0); assert.equal(p.advanced.dns, "");
  assert.deepEqual(p.advanced.launchArgs, []); assert.equal(p.advanced.startUrl, "https://example.com");
});
test("Voice uses real devices; native render choices are explicit and IP locale stays distinct", () => {
  const p = resolveGoLoginCreationProfile({ name: "test" }, { media: "voice", rendering: "native", locale: "ip", os: "Mac ARM" });
  assert.equal(p.os, "Mac ARM"); assert.equal(p.advanced.mediaDeviceMasking, false);
  assert.equal(p.advanced.videoInputs, undefined); assert.equal(p.advanced.audioContext, "off");
  assert.equal(p.advanced.webglMetadata, "real"); assert.equal(p.advanced.languageBasedOnIp, true);
});
test("unsupported WebRTC and unknown settings fail preflight", () => {
  assert.throws(() => resolveGoLoginCreationProfile({ name: "test" }, { advanced: { webrtc: "real" } }), /does not expose/);
  assert.throws(() => resolveGoLoginCreationProfile({ name: "test" }, { unexpected: true } as never));
});
test("manual language aliases override lower-priority IP and English defaults", () => {
  for (const advanced of [{ acceptLanguage: "fr-FR,fr" }, { language: "fr-FR,fr" }]) {
    const p = resolveGoLoginCreationProfile({ name: "test", advanced }, { locale: "ip" });
    assert.equal(p.advanced.language, "fr-FR,fr");
    assert.equal(p.advanced.languageBasedOnIp, false);
  }
  const explicitIp = resolveGoLoginCreationProfile({ name: "test", advanced: { language: "fr-FR,fr", languageBasedOnIp: true } });
  assert.equal(explicitIp.advanced.language, undefined);
  assert.equal(explicitIp.advanced.languageBasedOnIp, true);
  const uiAlias = resolveGoLoginCreationProfile({ name: "test" }, { advanced: { acceptLanguage: "th-TH,th" } });
  assert.equal(uiAlias.advanced.language, "th-TH,th");
});
