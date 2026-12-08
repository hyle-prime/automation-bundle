import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const content = readFileSync(new URL("../extensions/chatgpt-login-helper/content.js", import.meta.url), "utf8");
const start = content.indexOf("async function captureClaimScreenshot(");
const end = content.indexOf("async function requestAccount(", start);
const source = content.slice(start, end);
test("DOM diagnostic capture never messages the worker, using config or restored session", async () => {
  for (const [configTransport, sessionTransport] of [["dom", "browser"], ["browser", "dom"], [undefined, "dom"]]) {
    let calls = 0;
    const capture = runInNewContext(`${source};captureClaimScreenshot`, {
      SESSION_TRANSPORT_KEY: "transport", sessionGet: async () => sessionTransport,
      sendRuntime: async () => { calls++; return { ok: true }; },
      basePayload: () => ({}), updateMarker: () => {}
    });
    const result = await capture({ transport: configTransport }, "unknown", "login_stall_public_shell");
    assert.equal(result.reason, "gpm4_dom_transport");
    assert.equal(result.skipped, true);
    assert.equal(calls, 0);
  }
});
test("browser diagnostic capture keeps its existing dispatch and result", async () => {
  let calls = 0;
  const capture = runInNewContext(`${source};captureClaimScreenshot`, {
    SESSION_TRANSPORT_KEY: "transport", sessionGet: async () => "browser",
    sendRuntime: async (type: string) => { assert.equal(type, "gla_chatgpt_capture_visible_tab"); calls++; return { ok: true }; },
    basePayload: () => ({}), updateMarker: () => {}
  });
  assert.equal((await capture({ transport: "browser" }, "unknown", "login_stall_public_shell")).ok, true);
  assert.equal(calls, 1);
});
