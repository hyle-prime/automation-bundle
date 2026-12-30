import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const workerSource = readFileSync(new URL("../extensions/chatgpt-login-helper/native_bridge_client.js", import.meta.url), "utf8") + "\n" + readFileSync(new URL("../extensions/chatgpt-login-helper/service_worker.js", import.meta.url), "utf8");
const sender = { id: "fixture", frameId: 0, url: "https://chatgpt.com/", tab: { id: 7, windowId: 3 } };

function harness(transport: "dom" | "browser") {
  let listener: (message: unknown, sender: unknown, respond: (value: unknown) => void) => boolean;
  let trustedDispatches = 0;
  let publicShellCaptures = 0;
  let visibleTabCaptures = 0;
  const expiresAt = Date.now() + 60_000;
  const local: Record<string, unknown> = {
    gla_chatgpt_helper_nonce: "fixture-nonce",
    gla_chatgpt_helper_input_transport: transport,
    gla_chatgpt_helper_storage_expires_at: expiresAt
  };
  let context: Record<string, any>;
  const storageArea = (values: Record<string, unknown>) => ({
    async get(keys: string | string[]) {
      const list = Array.isArray(keys) ? keys : [keys];
      return Object.fromEntries(list.filter((key) => values[key] !== undefined).map((key) => [key, values[key]]));
    },
    async set(update: Record<string, unknown>) { Object.assign(values, update); },
    async remove(keys: string | string[]) { for (const key of Array.isArray(keys) ? keys : [keys]) delete values[key]; },
    setAccessLevel() { return Promise.resolve(); }
  });
  context = {
    URL, Date, Promise, setTimeout, clearTimeout,
    importScripts() {
      context.GlaTrustedInput = {
        build: "fixture",
        async dispatch() { trustedDispatches += 1; return { ok: true, inputDispatched: true }; },
        async capturePublicLoginShell() { publicShellCaptures += 1; return { ok: false, reason: "public_shell_private_state" }; }
      };
    },
    chrome: {
      runtime: {
        id: "fixture", lastError: undefined,
        onInstalled: { addListener() {} },
        onMessage: { addListener(value: typeof listener) { listener = value; } },
        sendNativeMessage(_host: string, _message: unknown, callback: (value: unknown) => void) { callback({ ok: false, reason: "unused" }); }
      },
      storage: { session: storageArea({}), local: storageArea(local) },
      tabs: {
        onRemoved: { addListener() {} },
        get(_id: number, callback?: (tab: unknown) => void) {
          const tab = { id: 7, windowId: 3, active: true, url: sender.url };
          if (callback) callback(tab);
          else return Promise.resolve(tab);
        },
        captureVisibleTab(_windowId: number, _options: unknown, callback: (data: string) => void) {
          visibleTabCaptures += 1;
          callback("data:image/png;base64,fixture");
        }
      },
      windows: {}
    }
  };
  runInNewContext(workerSource, context);

  const send = (type: string, payload: Record<string, unknown>) => new Promise<Record<string, unknown>>((resolve, reject) => {
    const asynchronous = listener(
      { source: "gla_chatgpt_helper", type, payload },
      sender,
      (value) => resolve(value as Record<string, unknown>)
    );
    if (!asynchronous) reject(new Error(`Worker did not keep ${type} response asynchronous.`));
  });
  return {
    send,
    authorize: context.authorizeTrustedInput as (payload: Record<string, unknown>, sender: unknown) => Promise<Record<string, unknown>>,
    counts: () => ({ trustedDispatches, publicShellCaptures, visibleTabCaptures })
  };
}

test("persisted DOM transport blocks trusted input and every screenshot path after worker restart", async () => {
  const worker = harness("dom");
  const trusted = await worker.send("gla_chatgpt_trusted_input", {
    nonce: "fixture-nonce", domain: "chatgpt.com", action: "fill"
  });
  assert.deepEqual(
    { ok: trusted.ok, reason: trusted.reason, fallbackAllowed: trusted.fallbackAllowed, inputDispatched: trusted.inputDispatched },
    { ok: false, reason: "gpm4_dom_transport", fallbackAllowed: true, inputDispatched: false }
  );
  const directAuthorization = await worker.authorize(
    { nonce: "fixture-nonce", domain: "chatgpt.com" },
    sender
  );
  assert.equal(directAuthorization.reason, "gpm4_dom_transport");

  for (const notes of ["login_stall_public_shell", "registration_unknown_dom"]) {
    const capture = await worker.send("gla_chatgpt_capture_visible_tab", {
      nonce: "fixture-nonce", domain: "chatgpt.com", notes
    });
    assert.equal(capture.ok, false);
    assert.equal(capture.reason, "gpm4_dom_transport");
  }
  assert.deepEqual(worker.counts(), { trustedDispatches: 0, publicShellCaptures: 0, visibleTabCaptures: 0 });
});

test("browser transport preserves trusted input and guarded public-shell capture dispatch", async () => {
  const worker = harness("browser");
  const trusted = await worker.send("gla_chatgpt_trusted_input", {
    nonce: "fixture-nonce", domain: "chatgpt.com", action: "fill"
  });
  assert.equal(trusted.ok, true);

  const capture = await worker.send("gla_chatgpt_capture_visible_tab", {
    nonce: "fixture-nonce", domain: "chatgpt.com", notes: "login_stall_public_shell"
  });
  assert.equal(capture.reason, "public_shell_private_state");
  assert.deepEqual(worker.counts(), { trustedDispatches: 1, publicShellCaptures: 1, visibleTabCaptures: 0 });
});
