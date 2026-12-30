import assert from "node:assert/strict";
import test from "node:test";
import { isTrustedRendererUrl, normalizeTrustedRendererUrl } from "./desktop/electronSecurity.js";

test("Electron renderer trust uses exact production and development URLs", () => {
  const dev = normalizeTrustedRendererUrl("http://localhost:5173/");
  assert.equal(isTrustedRendererUrl("http://localhost:5173/", dev), true);
  assert.equal(isTrustedRendererUrl("http://localhost:9999/", dev), false);
  assert.equal(isTrustedRendererUrl("http://127.0.0.1:5173/", dev), false);
  assert.equal(isTrustedRendererUrl("file:///tmp/renderer.html", dev), false);
  assert.throws(() => normalizeTrustedRendererUrl("https://attacker.example/"), /loopback/);
});

test("production renderer is pinned to the bundled URL", () => {
  const bundled = "file:///app/renderer/index.html";
  assert.equal(isTrustedRendererUrl(bundled, bundled), true);
  assert.equal(isTrustedRendererUrl("file:///app/renderer/other.html", bundled), false);
  assert.equal(isTrustedRendererUrl("http://localhost:5173/", bundled), false);
});
