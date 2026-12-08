import assert from "node:assert/strict";
import test from "node:test";
import { GpmApiError } from "./gpm/apiClient.js";
import type { GpmProvider } from "./core/browserProviders/gpmProvider.js";
import type { ProfileRef } from "./core/browserProviders/types.js";
import type { ChatGptExtensionBridge } from "./core/chatgptExtensionBridge.js";
import { startGpmRegistrationProfile } from "./core/chatgptRegistrationService.js";
import type { Logger } from "./utils/logger.js";

const profile: ProfileRef = { provider: "gpm", instanceId: "legacy-v3:local", profileId: "profile-1", name: "register-1" };
const startupUrl = "https://chatgpt.com/?gla_job=nonce-1&gla_transport=dom";
const logger = { write: async () => undefined } as unknown as Logger;

test("GPM registration binds the exact nonce URL before starting one exact profile", async () => {
  const actions: string[] = [];
  let reportHelperReady!: () => void;
  const helperReady = new Promise<void>((resolve) => { reportHelperReady = resolve; });
  const provider = {
    updateProfile: async (id: string, body: Record<string, unknown>) => {
      actions.push(`update:${id}:${body.startup_urls}`);
      return {};
    },
    startProfile: async (target: ProfileRef) => {
      actions.push(`start:${target.profileId}`);
      return {};
    }
  } as unknown as Pick<GpmProvider, "updateProfile" | "startProfile">;
  const bridge = { waitForEvent: async () => { await helperReady; return { nonce: "nonce-1", type: "state" }; } } as unknown as Pick<ChatGptExtensionBridge, "waitForEvent">;
  const pendingDispatch = startGpmRegistrationProfile(provider, profile, startupUrl, bridge, "nonce-1", logger);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(actions, [`update:profile-1:${startupUrl}`, "start:profile-1"]);
  reportHelperReady();
  const dispatch = await pendingDispatch;
  assert.equal(dispatch.profileId, profile.profileId);
  assert.equal(dispatch.status, "requested");
});

test("GPM start timeout waits for helper evidence without a duplicate Start", async () => {
  let starts = 0;
  let evidenceWaits = 0;
  const provider = {
    updateProfile: async () => ({}),
    startProfile: async () => {
      starts += 1;
      throw new GpmApiError("Start response timed out after launch", "timeout");
    }
  } as unknown as Pick<GpmProvider, "updateProfile" | "startProfile">;
  const bridge = {
    waitForEvent: async () => {
      evidenceWaits += 1;
      return { nonce: "nonce-1", type: "state" };
    }
  } as unknown as Pick<ChatGptExtensionBridge, "waitForEvent">;
  const dispatch = await startGpmRegistrationProfile(provider, profile, startupUrl, bridge, "nonce-1", logger);
  assert.equal(starts, 1);
  assert.equal(evidenceWaits, 1);
  assert.equal(dispatch.status, "requested");
});

for (const message of ["ALREADY_OPEN", "Không thể kết nối tới proxy"]) {
  test(`GPM ${message} retains the start until exact helper reconnects and releases the launch slot`, async () => {
    let starts = 0;
    let released = 0;
    let settled = false;
    let acceptEvidence!: (event: { nonce: string; type: string }) => boolean;
    const updates: unknown[] = [];
    const reports: string[] = [];
    const provider = {
      updateProfile: async (_id: string, body: unknown) => { updates.push(body); return {}; },
      startProfile: async () => { starts++; throw new GpmApiError(message, "business"); }
    } as unknown as Pick<GpmProvider, "updateProfile" | "startProfile">;
    const bridge = {
      waitForEvent: (predicate: (event: { nonce: string; type: string }) => boolean, timeoutMs: number) => {
        assert.ok(timeoutMs > 90_000 && timeoutMs <= 30 * 60_000);
        return new Promise((resolve) => {
          acceptEvidence = (event) => {
            if (!predicate(event)) return false;
            resolve(event);
            return true;
          };
        });
      }
    } as unknown as Pick<ChatGptExtensionBridge, "waitForEvent">;
    const pending = startGpmRegistrationProfile(provider, profile, startupUrl, bridge, "nonce-1",
      { write: async (entry: { action: string }) => { reports.push(entry.action); } } as unknown as Logger,
      undefined, { recoveryTimeoutMs: 30 * 60_000, onStartAttempted: () => { released++; } });
    void pending.then(() => { settled = true; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(released, 1, "other batch profiles can launch during manual recovery");
    assert.equal(settled, false);
    assert.equal(acceptEvidence({ nonce: "other-profile", type: "state" }), false);
    assert.equal(acceptEvidence({ nonce: "nonce-1", type: "denied" }), false);
    assert.equal(settled, false);
    assert.equal(acceptEvidence({ nonce: "nonce-1", type: "state" }), true);
    assert.equal((await pending).status, "requested");
    assert.equal(starts, 1);
    assert.deepEqual(updates, [{ startup_urls: startupUrl }]);
    assert.deepEqual(reports, ["registration:gpm-start-reconciling"]);
  });
}

test("GPM unrelated business failures still stop and release the launch slot", async () => {
  const error = new GpmApiError("PROFILE_NOT_FOUND", "business");
  let released = 0;
  let waiterAborted = false;
  const provider = {
    updateProfile: async () => ({}),
    startProfile: async () => { throw error; }
  } as unknown as Pick<GpmProvider, "updateProfile" | "startProfile">;
  const bridge = {
    waitForEvent: (_predicate: unknown, _timeoutMs: number, signal: AbortSignal) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => { waiterAborted = true; reject(signal.reason); }, { once: true });
    })
  } as unknown as Pick<ChatGptExtensionBridge, "waitForEvent">;
  await assert.rejects(startGpmRegistrationProfile(provider, profile, startupUrl, bridge, "nonce-1", logger,
    undefined, { onStartAttempted: () => { released++; } }), error);
  assert.equal(released, 1);
  assert.equal(waiterAborted, true);
});

test("GPM recovery responds to Stop without launching again", async () => {
  const controller = new AbortController();
  let starts = 0;
  const provider = {
    updateProfile: async () => ({}),
    startProfile: async () => { starts++; throw new GpmApiError("ALREADY_OPEN", "business"); }
  } as unknown as Pick<GpmProvider, "updateProfile" | "startProfile">;
  const bridge = {
    waitForEvent: (_predicate: unknown, _timeoutMs: number, signal: AbortSignal) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    })
  } as unknown as Pick<ChatGptExtensionBridge, "waitForEvent">;
  const pending = startGpmRegistrationProfile(provider, profile, startupUrl, bridge, "nonce-1", logger, controller.signal);
  await new Promise((resolve) => setImmediate(resolve));
  const stopped = new Error("user_stop");
  controller.abort(stopped);
  await assert.rejects(pending, stopped);
  assert.equal(starts, 1);
});
