import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../extensions/chatgpt-login-helper/content.js", import.meta.url), "utf8");
function section(start: string, end: string) {
  const from = source.indexOf(start), to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from);
  return source.slice(from, to);
}
const waitSource = section("  async function waitForRegistrationMfaReveal", "  function registrationMfaSetupAction");
type Json = Record<string, any>;

function fixture(options: { readyAt?: number; disabled?: boolean; manualRevealAt?: number; expiresIn?: number; stopAt?: number; onboardingAt?: number } = {}) {
  let now = 1000, polls = 0;
  const input = {}, root = {}, oldRoot = {};
  const control = { isConnected: true, disabled: options.disabled === true, getAttribute: () => null };
  const diagnostics: Json[] = [];
  const context: Json = {
    Date: { now: () => now }, automationOwnershipLost: false,
    REGISTRATION_MFA_NETWORK_READY_TIMEOUT_MS: 45_000,
    registrationTransitionTimeout: () => options.expiresIn ?? 5000,
    registrationOnboardingContinue: () => now >= (options.onboardingAt ?? Infinity),
    registrationMfaSetupInput: () => input,
    registrationMfaSetupRoot: () => root,
    registrationMfaSecret: () => now >= (options.manualRevealAt ?? Infinity) ? "fixture-secret" : "",
    registrationMfaSecretRevealControl: (currentRoot: object, diagnostic: Json) => {
      assert.equal(currentRoot, root, "use the newly resolved root, not a stale caller root");
      polls++;
      diagnostic.scanMatches = now >= (options.readyAt ?? Infinity) ? 1 : 0;
      diagnostic.reason = diagnostic.scanMatches ? "scoped_match" : "control_missing";
      return diagnostic.scanMatches ? control : null;
    },
    rendered: () => true,
    logRegistrationMfaRevealDiagnostic: (_config: Json, stage: string, diagnostic: Json) => diagnostics.push({ stage, ...diagnostic }),
    sleep: async (ms: number) => {
      now += ms;
      if (now >= (options.stopAt ?? Infinity)) context.automationOwnershipLost = true;
    }
  };
  const wait = runInNewContext(`${waitSource}\nwaitForRegistrationMfaReveal;`, context);
  return { run: () => wait({}, oldRoot), now: () => now, polls: () => polls, diagnostics, root, control };
}

test("MFA reveal waits for a late control and re-resolves the current dialog", async () => {
  const f = fixture({ readyAt: 1800 });
  const result = await f.run();
  assert.equal(result.stage, "ready");
  assert.equal(result.control, f.control);
  assert.equal(result.root, f.root);
  assert.equal(result.diagnostic.elapsedMs, 800);
  assert.equal(f.polls(), 9);
  assert.equal(f.diagnostics.length, 1, "report once while waiting, not on every poll");
});

test("MFA reveal never returns a disabled control and stops at the remaining job deadline", async () => {
  const f = fixture({ readyAt: 1000, disabled: true, expiresIn: 350 });
  const result = await f.run();
  assert.equal(result.stage, "timeout");
  assert.equal(result.diagnostic.reason, "control_disabled");
  assert.equal(f.now(), 1350);
  assert.equal(f.polls(), 4);
});

test("missing MFA reveal controls time out without any input dispatch", async () => {
  const f = fixture();
  const result = await f.run();
  assert.equal(result.stage, "timeout");
  assert.equal(result.diagnostic.reason, "control_missing");
  assert.equal(f.now(), 6000);
  assert.equal(f.polls(), 50);
  assert.doesNotMatch(waitSource, /activateRegistrationElement|performTrustedInput|\.click\(/);
});

test("already expired MFA jobs do not accept even an immediately ready control", async () => {
  const f = fixture({ readyAt: 1000, expiresIn: 0 });
  const result = await f.run();
  assert.equal(result.stage, "timeout");
  assert.equal(result.diagnostic.reason, "deadline_expired");
  assert.equal(f.polls(), 0);
});

test("manual reveal, ownership loss and onboarding interrupt readiness without activating again", async () => {
  const manual = await fixture({ manualRevealAt: 1300 }).run();
  assert.equal(manual.stage, "key_visible");
  assert.equal(manual.secret, "fixture-secret");
  assert.equal((await fixture({ stopAt: 1200 }).run()).stage, "ownership_lost");
  assert.equal((await fixture({ onboardingAt: 1200 }).run()).stage, "onboarding");
});

test("MFA reveal diagnostic exports only allowlisted enums, numeric counts and booleans", () => {
  const logs: string[] = [], states: string[] = [];
  const logger = section("  function logRegistrationMfaRevealDiagnostic", "  async function waitForRegistrationMfaReveal");
  const log = runInNewContext(`${logger}\nlogRegistrationMfaRevealDiagnostic;`, {
    HELPER_VERSION: "fixture-build",
    console: { info: (text: string) => logs.push(text) },
    sendState: async (_config: Json, _state: string, notes: string) => { states.push(notes); }
  });
  log({}, "ready", { reason: "scoped_match", scanMatches: 1, rootMatches: true,
    elapsedMs: 800, inputValue: "private-otp", secret: "private-key", label: "private-label",
    headingCount: -10, polls: Infinity, connected: "private-string" });
  assert.equal(logs.length, 1);
  const json = JSON.parse(logs[0]!.slice("GLA_MFA_REVEAL_V1:".length));
  assert.deepEqual(json, { helperVersion: "fixture-build", stage: "ready", reason: "scoped_match",
    scanMatches: 1, headingCount: 0, elapsedMs: 800, rootMatches: true });
  assert.equal((logs.join() + states.join()).includes("private-"), false);
  log({}, "private-stage", { reason: "private-reason" });
  assert.equal(logs[1]!.includes("private-"), false);
});
