import test from "node:test";
import assert from "node:assert/strict";
import { parseGoogleDesktopOAuthJson } from "./desktop/studentOAuthImport.js";

const fixture = () => ({ installed: {
  client_id: "123456789-example.apps.googleusercontent.com", client_secret: "fake-test-only-secret",
  project_id: "student-test", auth_uri: "https://accounts.google.com/o/oauth2/auth",
  token_uri: "https://oauth2.googleapis.com/token", auth_provider_x509_cert_url: "https://www.googleapis.com/oauth2/v1/certs",
  redirect_uris: ["http://localhost"]
} });

test("Desktop OAuth JSON extracts only client credentials, accepts BOM and loopback callbacks", () => {
  const value = fixture();
  value.installed.redirect_uris = ["http://localhost", "http://127.0.0.1:1234/oauth2callback", "http://[::1]"];
  assert.deepEqual(parseGoogleDesktopOAuthJson(`\uFEFF${JSON.stringify(value)}`), {
    clientId: value.installed.client_id, clientSecret: value.installed.client_secret
  });
});

test("Desktop OAuth JSON rejects Web clients and mismatched official endpoints", () => {
  assert.throws(() => parseGoogleDesktopOAuthJson(JSON.stringify({ web: fixture().installed })));
  assert.throws(() => parseGoogleDesktopOAuthJson(JSON.stringify({ ...fixture(), web: {} })));
  for (const update of [
    { token_uri: "https://oauth2.googleapis.com.attacker.test/token" },
    { auth_uri: "https://attacker.test/oauth2/auth" },
    { auth_provider_x509_cert_url: "https://attacker.test/certs" },
    { client_id: "example.invalid" }, { client_secret: "" }, { project_id: "" },
    { redirect_uris: [] }, { redirect_uris: ["https://localhost"] },
    { redirect_uris: ["http://localhost.attacker.test"] },
    { redirect_uris: ["http://user:pass@localhost"] },
    { redirect_uris: ["http://localhost", "http://attacker.test/callback"] }
  ]) {
    assert.throws(() => parseGoogleDesktopOAuthJson(JSON.stringify({ installed: { ...fixture().installed, ...update } })));
  }
});

test("Malformed, oversized or missing Desktop schema cannot expose rejected credential contents", () => {
  const sensitive = "fake-credential-do-not-echo";
  for (const value of [sensitive, `["${sensitive}"]`, "null", "{}", JSON.stringify({ installed: { client_secret: sensitive } }), JSON.stringify({ installed: { ...fixture().installed, client_secret: sensitive.repeat(5000) } })]) {
    assert.throws(() => parseGoogleDesktopOAuthJson(value), (error: unknown) => error instanceof Error && !error.message.includes(sensitive));
  }
});
