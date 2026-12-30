import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const content = readFileSync(new URL("../extensions/chatgpt-login-helper/content.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const worker = readFileSync(new URL("../extensions/chatgpt-login-helper/native_bridge_client.js", import.meta.url), "utf8") + "\n" + readFileSync(new URL("../extensions/chatgpt-login-helper/service_worker.js", import.meta.url), "utf8");
type Json = Record<string, any>;

test("until-Stop job keeps transition waits finite and Stop cancels an in-progress wait", async () => {
  const transition = sourceBetween("  function loginTransitionTimeout", "\n\n");
  const wait = sourceBetween("  async function waitForState", "\n\n  async function performTrustedInput");
  const context: Json = {
    Date, automationOwnershipLost: false, TIMEOUTS: { pollMs: 1 }, detectState: () => "unknown",
    remainingLoginMs: () => 253402214400000,
    sleep: async () => { context.automationOwnershipLost = true; }
  };
  const api = runInNewContext(`${transition}\n${wait}\n({ loginTransitionTimeout, waitForState })`, context);
  assert.equal(api.loginTransitionTimeout({ loginUntilStopped: true }, 120000), 120000);
  assert.equal(await api.waitForState(["password_step"], 120000), "unknown");
});

function sourceBetween(startText: string, endText: string): string {
  const start = content.indexOf(startText);
  const end = content.indexOf(endText, start);
  assert.ok(start >= 0 && end > start, `${startText} source exists`);
  return content.slice(start, end);
}

test("one random login attempt ID is reused by every payload in a document and new documents differ", () => {
  const helpers = sourceBetween("  let documentLoginAttemptId", "\n\n  function loginTransitionTimeout");
  const basePayload = sourceBetween("  function basePayload", "\n\n  async function sendPresence");
  const makeDocument = (uuid: string) => runInNewContext(
    `${helpers}\n${basePayload}\n({ currentLoginAttemptId, basePayload })`,
    {
      crypto: { randomUUID: () => uuid }, SOURCE: "source", HELPER_VERSION: "version",
      domain: () => "chatgpt.com", urlKind: () => "chatgpt"
    }
  ) as { currentLoginAttemptId(): string; basePayload(config: Json, state: string): Json };

  const first = makeDocument("11111111-1111-4111-8111-111111111111");
  const firstId = first.currentLoginAttemptId();
  assert.equal(first.basePayload({ nonce: "n", port: 1, loginAttemptId: firstId }, "boot").loginAttemptId, firstId);
  assert.equal(first.basePayload({ nonce: "n", port: 1, loginAttemptId: firstId }, "email_step").loginAttemptId, firstId);
  assert.notEqual(makeDocument("22222222-2222-4222-8222-222222222222").currentLoginAttemptId(), firstId);
  assert.match(content, /return \{ \.\.\.fromUrl, loginAttemptId: currentLoginAttemptId\(\) \}/);
});

test("unchanged terminal UI stays idle while a changed same-page form becomes resumable", () => {
  const observationSource = sourceBetween("  function loginObservationControl", "\n\n  async function pollActivePresence");
  let state = "manual_action_required";
  let emailControl: object | null = null;
  const location = { href: "https://auth.openai.com/log-in" };
  const api = runInNewContext(
    `${observationSource}\n({ captureLoginObservation, terminalLoginBecameActionable })`,
    {
      location,
      SELECTORS: { emailInput: "email", passwordInput: "password", totpInput: "totp" },
      detectState: () => state,
      singleWritableBySelector: (selector: string) => selector === "email" ? emailControl : null,
      loginButton: () => null,
      claimFreeOfferButton: () => null
    }
  ) as {
    captureLoginObservation(state: string): Json;
    terminalLoginBecameActionable(observation: Json): boolean;
  };

  const terminal = api.captureLoginObservation("manual_action_required");
  assert.equal(api.terminalLoginBecameActionable(terminal), false);
  state = "logged_in";
  assert.equal(api.terminalLoginBecameActionable(terminal), false);
  state = "email_step";
  emailControl = {};
  assert.equal(api.terminalLoginBecameActionable(terminal), true);

  const formTerminal = api.captureLoginObservation("invalid_credentials");
  assert.equal(api.terminalLoginBecameActionable(formTerminal), false);
  emailControl = {};
  assert.equal(api.terminalLoginBecameActionable(formTerminal), true);
  assert.match(content, /config\.loginAttemptId = newLoginAttemptId\(\);[\s\S]*?sendPresence\(config\)[\s\S]*?runLogin\(config\)/);
});

test("presence polling observes Stop, clears stored config, and disables further automation", async () => {
  const pollSource = sourceBetween("  async function pollActivePresence", "\n\n  function scheduleRun");
  let cleared = 0;
  const context: Json = {
    presencePollInProgress: false,
    activeConfig: { nonce: "stopped", loginUntilStopped: true, loginAttemptId: "attempt_1234" },
    terminalLoginObservation: { state: "logged_in" }, automationOwnershipLost: false, runCompleted: false,
    reportAutoCreatePaymentSuccess: async () => false,
    sendPresence: async () => ({ ok: false, reason: "unknown_or_expired_nonce" }),
    clearStoredConfig: async () => { cleared += 1; }, updateMarker: () => undefined
  };
  const api = runInNewContext(`${pollSource}\n({ pollActivePresence })`, context) as { pollActivePresence(): Promise<void> };
  await api.pollActivePresence();
  assert.equal(cleared, 1);
  assert.equal(context.automationOwnershipLost, true);
  assert.equal(context.runCompleted, true);
  assert.equal(context.activeConfig, null);
});

function workerHarness(local: Json, now: number) {
  const session: Json = {};
  let listener!: (message: Json, sender: Json, reply: (result: Json) => void) => void;
  const store = (values: Json) => ({
    async get(keys: string | string[]) {
      return Object.fromEntries((Array.isArray(keys) ? keys : [keys])
        .filter((key) => key in values).map((key) => [key, values[key]]));
    },
    async set(update: Json) { Object.assign(values, update); },
    async remove(keys: string | string[]) {
      for (const key of Array.isArray(keys) ? keys : [keys]) delete values[key];
    },
    async setAccessLevel() {}
  });
  let response: Json = { ok: true };
  runInNewContext(worker, {
    importScripts() {}, URL, Date: { now: () => now },
    chrome: {
      storage: { local: store(local), session: store(session) },
      tabs: { onRemoved: { addListener() {} } },
      runtime: {
        id: "fixture", onInstalled: { addListener() {} },
        onMessage: { addListener(value: typeof listener) { listener = value; } },
        sendNativeMessage(_host: string, _payload: Json, reply: (value: Json) => void) { reply(response); }
      }
    }
  });
  return {
    setResponse(value: Json) { response = value; },
    send(type: string, payload: Json = {}) {
      return new Promise<Json>((resolve) => listener(
        { source: "gla_chatgpt_helper", type, payload },
        { id: "fixture", frameId: 0, url: "https://chatgpt.com/", tab: { id: 1, windowId: 1 } }, resolve
      ));
    }
  };
}

test("acknowledged until-Stop presence preserves nonce and phase across long worker restarts", async () => {
  const local: Json = {};
  const startedAt = 1_800_000_000_000;
  const farFuture = 253_402_214_400_000;
  let runtime = workerHarness(local, startedAt);
  await runtime.send("gla_chatgpt_nonce_set", { nonce: "until-stop" });
  runtime.setResponse({ ok: true, mode: "login", loginUntilStopped: true, loginExpiresAt: farFuture });
  await runtime.send("gla_chatgpt_extension_event", {
    type: "presence", nonce: "until-stop", domain: "chatgpt.com", loginAttemptId: "attempt_1234"
  });
  await runtime.send("gla_chatgpt_phase_set", { phase: "password_step" });

  runtime = workerHarness(local, startedAt + 20 * 365 * 24 * 60 * 60_000);
  assert.equal((await runtime.send("gla_chatgpt_nonce_get")).nonce, "until-stop");
  assert.equal((await runtime.send("gla_chatgpt_phase_get")).phase, "password_step");
  assert.equal(local.gla_chatgpt_helper_storage_expires_at, farFuture);
  assert.equal(local.password, undefined);
  assert.equal(local.username, undefined);
});
