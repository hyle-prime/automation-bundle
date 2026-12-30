import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { randomUUID } from "node:crypto";
import test from "node:test";

const content = readFileSync("extensions/chatgpt-login-helper/content.js", "utf8");
const worker = readFileSync("extensions/chatgpt-login-helper/service_worker.js", "utf8");
function section(source: string, start: string, end: string) {
  const a = source.indexOf(start), b = source.indexOf(end, a);
  assert.ok(a >= 0 && b > a);
  return source.slice(a, b);
}
const routes = section(content, "  function explicitLoginSuccessRoute(", "  function loginUrlStallDecision(");
const detector = section(content, "  function detectState()", "  function loginPasswordChoice(");
const progress = section(worker, "let loginTotpProgressTail =", "chrome.runtime.onMessage.addListener(");
const binding = section(worker, "async function offerRotationBindingCurrent(", "async function verifyNoiLoginAttempt(");
const nonce = "fixture_nonce_1234";
type Options = { after?: boolean; mode?: string; stopped?: boolean; expired?: boolean; profile?: boolean; composer?: boolean; email?: boolean; password?: boolean; totp?: boolean; payment?: boolean };
function classify(href: string, options: Options = {}) {
  const selectors = { totpInput: ["totp"], passwordInput: ["password"], emailInput: ["email"],
    loggedInNegative: ["negative"], loggedInProfileControl: ["profile"], loggedInComposerControl: ["composer"] };
  return runInNewContext(routes + detector + "\n({state: detectState(), reason: lastManualActionReason})", {
    URL, URLSearchParams, Set, Date,
    location: { href, hostname: new URL(href).hostname },
    activeConfig: { mode: options.mode ?? "login", nonce, loginUrlAfterTotp: options.after === true,
      loginExpiresAt: options.expired ? 1 : Date.now() + 60000 },
    automationOwnershipLost: options.stopped === true,
    urlKind: () => "chatgpt", visibleText: () => "", visibleErrorText: () => "",
    SELECTORS: selectors, hasRendered: (list: string[]) => Boolean(options[list[0] as keyof Options]),
    HARD_MANUAL_CHALLENGES: [], INVALID_TOTP: /invalid code/i, INVALID_CREDENTIALS: /incorrect password/i,
    loginPasswordChoice: () => ({}), window: { sessionStorage: { getItem: () => null } },
    hasContextualPaymentSurface: () => options.payment === true, ALTERNATE_AUTH_METHOD: /$a/,
    loginEntryCandidates: () => [], buttonByTextRendered: () => null,
    hasLoginFormRendered: () => options.email || options.password || options.totp,
    claimFreeOfferButton: () => null, lastManualActionReason: ""
  });
}
for (const href of ["https://chatgpt.com/", "https://chatgpt.com/?mweb_fallback=1"]) {
  test("after TOTP exact route succeeds without any account controls " + href, () => {
    assert.equal(classify(href, { after: true }).state, "logged_in");
    assert.equal(classify(href, { after: true, payment: true }).state, "logged_in");
    assert.equal(classify(href, { after: true, password: true }).state, "logged_in");
  });
  test("before TOTP profile and composer do not complete login " + href, () => {
    assert.equal(classify(href, { profile: true, composer: true }).state, "unknown");
    assert.equal(classify(href, { after: true, stopped: true }).state, "unknown");
    assert.equal(classify(href, { after: true, expired: true }).state, "unknown");
  });
}
test("email verification is a separate outcome both before and after TOTP", () => {
  for (const suffix of ["", "?step=2", "#ready"]) {
    const href = "https://auth.openai.com/email-verification" + suffix;
    const after = classify(href, { after: true, totp: true });
    assert.equal(after.state, "manual_action_required");
    assert.equal(after.reason, "email_verification_after_totp");
    assert.equal(classify(href, { totp: true }).state, "email_verification_step");
  }
});
test("other URLs and other job fragments cannot count as the two success routes", () => {
  for (const href of [
    "https://auth.openai.com/mfa", "https://chatgpt.com/c/example", "https://chatgpt.com/payments/success",
    "https://chatgpt.com/?mweb_fallback=0", "https://chatgpt.com/?mweb_fallback=1&x=1",
    "https://chatgpt.com/#foreign", "https://chatgpt.com/#gla_job=other_nonce_1234&gla_port=38476",
    "https://example.com/?mweb_fallback=1", "http://chatgpt.com/"
  ]) assert.notEqual(classify(href, { after: true, profile: true, composer: true }).state, "logged_in", href);
  assert.equal(classify("https://chatgpt.com/?mweb_fallback=1#gla_job=" + nonce + "&gla_port=38476", { after: true }).state, "logged_in");
});
test("registration retains its existing authenticated DOM classification", () => {
  assert.equal(classify("https://chatgpt.com/", { mode: "registration", profile: true, composer: true }).state, "logged_in");
  assert.equal(classify("https://chatgpt.com/", { mode: "registration", after: true }).state, "unknown");
});

function storageFixture(saved = new Map<string, any>()) {
  let currentDocument = "auth-document";
  let now = 1000;
  let native: () => Promise<any> = async () => ({ ok: true, inputDispatched: true });
  const sender = (documentId = currentDocument, tabId = 7) => ({
    id: "helper", frameId: 0, documentId, tab: { id: tabId }
  });
  const context: any = {
    Date: { now: () => now },
    automationOwnerTabId: 7, automationOwnerNonce: nonce, SESSION_KEY: "nonce",
    storageGet: async () => context.automationOwnerNonce,
    chrome: { runtime: { id: "helper" },
      webNavigation: { getFrame: async () => ({ documentId: currentDocument }) },
      storage: { local: {
        get: async (key: string) => ({ [key]: saved.has(key) ? structuredClone(saved.get(key)) : undefined }),
        set: async (data: Record<string, unknown>) => { for (const [key, value] of Object.entries(data)) saved.set(key, structuredClone(value)); },
        remove: async (key: string) => { saved.delete(key); }
      } }
    },
    GlaTrustedInput: { dispatch: async () => native() }, authorizeTrustedInput: async () => ({ ok: true })
  };
  const api = runInNewContext(binding + progress + "\n({queueLoginTotpProgress,queueLoginTotpDispatch})", context);
  const request = (action: string, token?: string, from = sender(), job = nonce) =>
    api.queueLoginTotpProgress({ payload: { action, token, nonce: job, expiresAt: 61000 } }, from);
  return { saved, context, sender, request, api,
    navigate: (doc: string) => { currentDocument = doc; },
    time: (value: number) => { now = value; },
    native: (callback: () => Promise<any>) => { native = callback; },
    dispatch: (token: string, from = sender()) => api.queueLoginTotpDispatch({
      action: "click", loginInteraction: true, nonce, loginTotpToken: token
    }, from, undefined)
  };
}
test("prepare alone never becomes post-TOTP evidence after navigation or worker restart", async () => {
  const f = storageFixture();
  assert.equal((await f.request("prepare", randomUUID())).ok, true);
  f.navigate("chatgpt-document");
  assert.equal((await f.request("read")).loginUrlAfterTotp, false);
  const restarted = storageFixture(f.saved);
  restarted.navigate("chatgpt-document");
  assert.equal((await restarted.request("read")).loginUrlAfterTotp, false);
});
test("native dispatch persists before new-document presence even if content callback is lost", async () => {
  const f = storageFixture(), token = randomUUID(), from = f.sender();
  await f.request("prepare", token);
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  f.native(async () => {
    entered();
    await new Promise<void>(resolve => { release = resolve; });
    return { ok: true, inputDispatched: true };
  });
  const dispatch = f.dispatch(token, from);
  await started;
  f.navigate("chatgpt-document");
  let replied = false;
  const presence = f.request("read").then((r: any) => { replied = true; return r; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(replied, false);
  release();
  assert.equal((await presence).loginUrlAfterTotp, true);
  await dispatch;
  const restarted = storageFixture(f.saved);
  restarted.navigate("chatgpt-document");
  assert.equal((await restarted.request("read")).loginUrlAfterTotp, true);
  assert.equal(classify("https://chatgpt.com/", { after: true }).state, "logged_in");
  assert.equal(classify("https://auth.openai.com/email-verification", { after: true }).state, "manual_action_required");
});
test("definite refusal, rollback and ambiguous native result never create success evidence", async () => {
  for (const result of [{ ok: false, inputDispatched: false }, { ok: false, inputDispatched: true }]) {
    const f = storageFixture(), token = randomUUID();
    await f.request("prepare", token);
    f.native(async () => result);
    await f.dispatch(token);
    f.navigate("next-document");
    assert.equal((await f.request("read")).loginUrlAfterTotp, false);
  }
  const f = storageFixture(), token = randomUUID();
  await f.request("prepare", token);
  assert.equal((await f.request("rollback", token)).ok, true);
  f.navigate("next-document");
  assert.equal((await f.request("read")).loginUrlAfterTotp, false);
});
test("stale documents, unrelated tabs, different jobs and expiry cannot reuse the checkpoint", async () => {
  const f = storageFixture(), token = randomUUID(), old = f.sender();
  await f.request("prepare", token);
  await f.dispatch(token);
  f.navigate("new-document");
  assert.equal((await f.request("prepare", randomUUID(), old)).ok, false);
  assert.equal((await f.request("rollback", token, old)).ok, false);
  assert.equal((await f.request("read", undefined, f.sender("new-document", 8))).ok, false);
  f.context.automationOwnerNonce = "different-job";
  assert.equal((await f.request("read", undefined, f.sender(), "different-job")).loginUrlAfterTotp, false);
  f.context.automationOwnerNonce = nonce;
  f.time(61000);
  assert.equal((await f.request("read")).loginUrlAfterTotp, false);
});
test("stop or replacement job during native dispatch prevents late checkpoint completion", async () => {
  const f = storageFixture(), token = randomUUID();
  await f.request("prepare", token);
  f.native(async () => {
    f.context.automationOwnerNonce = "replacement";
    return { ok: true, inputDispatched: true };
  });
  await f.dispatch(token);
  f.context.automationOwnerNonce = nonce;
  f.navigate("next-document");
  assert.equal((await f.request("read")).loginUrlAfterTotp, false);
});
test("a refused retry preserves an already committed TOTP checkpoint", async () => {
  const f = storageFixture(), token = randomUUID();
  await f.request("prepare", token);
  await f.dispatch(token);
  const retry = await f.request("prepare", randomUUID());
  assert.equal(retry.prior, true);
  f.native(async () => ({ ok: false, inputDispatched: false }));
  await f.dispatch(retry.token);
  assert.equal((await f.request("read")).loginUrlAfterTotp, true);
});
test("storage failure rejects preparation before native dispatch", async () => {
  const f = storageFixture();
  f.context.chrome.storage.local.set = async () => { throw new Error("disk unavailable"); };
  await assert.rejects(f.request("prepare", randomUUID()), /disk unavailable/);
  assert.equal((await f.request("read")).loginUrlAfterTotp, false);
});

const submitSource = section(content, "  async function submitClaimedLoginStep(", "  async function loginPreDispatchExhausted(");
function submitFixture(options: { dom?: boolean; result?: any; change?: "stop" | "nonce" | "expire" | "controls" | "authorization"; prepareError?: boolean } = {}) {
  const storage = storageFixture();
  const config: any = { mode: "login", nonce, loginExpiresAt: 61000, loginSubmittedControls: new WeakSet() };
  const form = {};
  const input = { value: "123456", isConnected: true, closest: () => form };
  const button = { isConnected: true, closest: () => form };
  let clicks = 0, multiple = false, authorized = true;
  const actions: string[] = [];
  const context: any = {
    crypto: { randomUUID }, Date: { now: () => 1000 }, activeConfig: config, automationOwnershipLost: false,
    SESSION_TRANSPORT_KEY: "transport", sessionGet: async () => options.dom ? "dom" : "browser",
    prepareLoginSubmitControl: async () => button, authorizeUntilStoppedAction: async () => authorized,
    loginSubmitCandidates: () => multiple ? [button, {}] : [button],
    submitForInput: () => button, interactable: () => true,
    claimLoginSubmit: () => { config.loginSubmittedControls.add(input); return true; },
    sendRuntimeBounded: async (_type: string, p: any) => {
      actions.push(p.action);
      if (options.prepareError && p.action === "prepare") return { ok: false };
      const response = await storage.api.queueLoginTotpProgress({ payload: p }, storage.sender());
      if (p.action === "prepare") {
        if (options.change === "stop") context.automationOwnershipLost = true;
        if (options.change === "authorization") authorized = false;
        if (options.change === "nonce") config.nonce = "replacement";
        if (options.change === "expire") config.loginExpiresAt = 1;
        if (options.change === "controls") multiple = true;
      }
      return response;
    },
    performTrustedInput: async (_element: unknown, _action: string, p: any) => {
      clicks++;
      return storage.dispatch(p.loginTotpToken);
    },
    activateElement: async () => { clicks++; return options.result?.ok ?? true; }
  };
  storage.native(async () => options.result ?? { ok: true, inputDispatched: true });
  const run = runInNewContext(submitSource + "\nsubmitClaimedLoginStep", context);
  return { storage, config, input, actions, clicks: () => clicks, run: () => run(config, input, "totp_step") };
}
for (const dom of [false, true]) test("real submit persists the boundary before one dispatch, transport DOM=" + dom, async () => {
  const f = submitFixture({ dom });
  assert.equal(await f.run(), true);
  assert.equal(f.clicks(), 1);
  assert.deepEqual(f.actions, ["prepare", "commit"]);
  assert.equal(f.config.loginUrlAfterTotp, true);
  f.storage.navigate("chatgpt-document");
  assert.equal((await f.storage.request("read")).loginUrlAfterTotp, true);
});
for (const change of ["stop", "nonce", "expire", "controls"] as const) test("change during checkpoint ACK prevents dispatch " + change, async () => {
  const f = submitFixture({ change });
  assert.equal(await f.run(), false);
  assert.equal(f.clicks(), 0);
  assert.deepEqual(f.actions, ["prepare", "rollback"]);
  assert.equal(f.config.loginSubmittedControls.has(f.input), false);
  f.storage.navigate("next-document");
  assert.equal((await f.storage.request("read")).loginUrlAfterTotp, false);
});
test("real submit fails closed on checkpoint storage failure", async () => {
  const f = submitFixture({ prepareError: true });
  assert.equal(await f.run(), false);
  assert.equal(f.clicks(), 0);
  assert.equal(f.config.loginSubmittedControls.has(f.input), false);
});
test("real submit retains an uncertain claim while withholding success evidence", async () => {
  const f = submitFixture({ result: { ok: false, inputDispatched: true } });
  await f.run();
  assert.equal(f.config.loginSubmittedControls.has(f.input), true);
  assert.equal(f.config.loginUrlAfterTotp, false);
  assert.deepEqual(f.actions, ["prepare"]);
  f.storage.navigate("next-document");
  assert.equal((await f.storage.request("read")).loginUrlAfterTotp, false);
});

for (const dom of [false, true]) test("bridge authorization lost during checkpoint ACK prevents dispatch DOM=" + dom, async () => {
  const f = submitFixture({ dom, change: "authorization" });
  assert.equal(await f.run(), false);
  assert.equal(f.clicks(), 0);
  assert.deepEqual(f.actions, ["prepare", "rollback"]);
  assert.equal(f.config.loginSubmittedControls.has(f.input), false);
  f.storage.navigate("next-document");
  assert.equal((await f.storage.request("read")).loginUrlAfterTotp, false);
});
