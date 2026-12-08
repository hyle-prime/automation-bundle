import assert from "node:assert/strict";
import test from "node:test";
import { ChatGptExtensionBridge, EXPECTED_CHATGPT_HELPER_VERSION, createNativeBridgeAuthHeaders } from "./core/chatgptExtensionBridge.js";

const secret = Buffer.alloc(32, 17).toString("base64");

async function fixture(run: (ctx: {
  bridge: ChatGptExtensionBridge;
  advance: (ms: number) => void;
  send: (nonce: string, action: string, extra?: Record<string, unknown>) => Promise<Record<string, unknown>>;
}) => Promise<void>): Promise<void> {
  let now = Date.now();
  const bridge = new ChatGptExtensionBridge({ portRange: [0], nativeAuthSecret: secret,
    persistNativeAuthState: false, now: () => now });
  const endpoint = await bridge.start();
  const send = async (nonce: string, action: string, extra: Record<string, unknown> = {}): Promise<Record<string, unknown>> => {
    const body = JSON.stringify({ type: "login_input_lease", nonce, action,
      helperVersion: EXPECTED_CHATGPT_HELPER_VERSION, requestId: `request_${nonce}`, ...extra });
    const response = await fetch(`http://${endpoint.host}:${endpoint.port}/extension-event`, {
      method: "POST", headers: { "content-type": "application/json",
        ...createNativeBridgeAuthHeaders(secret, "POST", "/extension-event", body, now) }, body
    });
    return await response.json() as Record<string, unknown>;
  };
  try { await run({ bridge, advance: (ms) => { now += ms; }, send }); }
  finally { await bridge.stop(); }
}

function register(bridge: ChatGptExtensionBridge, nonce: string, extra: Record<string, unknown> = {}): void {
  bridge.registerJob({ nonce, profileName: `profile-${nonce}`, ttlMs: 60_000, ...extra });
}

test("six login clients obtain one global lease in FIFO order", async () => fixture(async ({ bridge, send }) => {
  const clients = Array.from({ length: 6 }, (_, index) => `client_${index}`);
  clients.forEach((nonce) => register(bridge, nonce));
  const first = await send(clients[0], "acquire");
  assert.equal(first.ok, true);
  for (const nonce of clients.slice(1)) assert.equal((await send(nonce, "acquire")).reason, "login_input_busy");
  let lease = first;
  for (let index = 0; index < clients.length; index++) {
    assert.equal((await send(clients[index], "validate", { leaseId: lease.leaseId })).ok, true);
    assert.equal((await send(clients[index], "release", { leaseId: lease.leaseId })).ok, true);
    if (index + 1 < clients.length) {
      if (index + 2 < clients.length) assert.equal((await send(clients[index + 2], "acquire")).reason, "login_input_busy");
      lease = await send(clients[index + 1], "acquire");
      assert.equal(lease.ok, true);
    }
  }
}));

test("repeat acquisition is idempotent and does not renew expiry", async () => fixture(async ({ bridge, send, advance }) => {
  register(bridge, "repeat_client");
  const first = await send("repeat_client", "acquire");
  advance(5000);
  assert.deepEqual(await send("repeat_client", "acquire"), first);
}));

test("expiry fails validation closed and retains ownership until cleanup; stale release cannot affect a newer lease", async () => fixture(async ({ bridge, send, advance }) => {
  register(bridge, "old_client"); register(bridge, "new_client");
  const old = await send("old_client", "acquire");
  assert.equal((await send("new_client", "acquire")).reason, "login_input_busy");
  advance(14_500);
  assert.equal((await send("old_client", "validate", { leaseId: old.leaseId })).reason, "login_input_lease_lost");
  assert.equal((await send("old_client", "acquire")).reason, "login_input_lease_lost");
  assert.equal((await send("new_client", "acquire")).reason, "login_input_busy");
  advance(30_000);
  assert.equal((await send("new_client", "acquire")).reason, "login_input_busy");
  assert.equal((await send("old_client", "release", { leaseId: old.leaseId })).ok, true);
  const next = await send("new_client", "acquire");
  assert.equal(next.ok, true);
  assert.equal((await send("old_client", "release", { leaseId: old.leaseId })).reason, "login_input_lease_lost");
  assert.equal((await send("new_client", "validate", { leaseId: next.leaseId })).ok, true);
}));

test("expired FIFO waiters do not block active clients", async () => fixture(async ({ bridge, send, advance }) => {
  for (const nonce of ["owner_client", "stale_client", "ready_client"]) register(bridge, nonce);
  const owner = await send("owner_client", "acquire");
  await send("stale_client", "acquire");
  advance(20_001);
  assert.equal((await send("ready_client", "acquire")).reason, "login_input_busy");
  await send("owner_client", "release", { leaseId: owner.leaseId });
  assert.equal((await send("ready_client", "acquire")).ok, true);
}));

test("held, unknown, completed, registration and outdated helpers cannot acquire", async () => fixture(async ({ bridge, send }) => {
  register(bridge, "held_client", { launchHeld: true });
  register(bridge, "registration_client", { mode: "registration", registration: {
    password: "example", fullName: "Test Person", birthdate: "2000-01-01", maxRetries: 1 } });
  register(bridge, "completed_client");
  // The bridge retains completed registration/Operator jobs for result handling.
  const jobs = (bridge as unknown as { jobs: Map<string, { completed: boolean }> }).jobs;
  jobs.get("completed_client")!.completed = true;
  for (const nonce of ["held_client", "registration_client", "completed_client"]) {
    assert.equal((await send(nonce, "acquire")).reason, "login_input_lease_lost");
  }
  assert.equal((await send("unknown_client", "acquire")).reason, "unknown_or_expired_nonce");
  register(bridge, "valid_client");
  assert.equal((await send("valid_client", "acquire", { helperVersion: "old" })).reason, "extension_not_reloaded");
  assert.equal((await send("valid_client", "acquire")).ok, true);
}));

test("clear cancels queued requests but retains in-flight ownership until exact revoked-nonce cleanup", async () => fixture(async ({ bridge, send }) => {
  const notes: string[] = [];
  bridge.on("event", (event: { notes?: string }) => { if (event.notes) notes.push(event.notes); });
  for (const nonce of ["clear_owner", "clear_waiter", "next_waiter"]) register(bridge, nonce);
  const old = await send("clear_owner", "acquire");
  await send("clear_waiter", "acquire"); await send("next_waiter", "acquire");
  bridge.clearNonce("clear_waiter"); bridge.clearNonce("clear_owner");
  assert.equal((await send("next_waiter", "acquire")).reason, "login_input_busy");
  assert.equal((await send("clear_owner", "release", { leaseId: "incorrect_opaque_lease" })).reason, "login_input_lease_lost");
  assert.equal((await send("next_waiter", "acquire")).reason, "login_input_busy");
  assert.equal((await send("clear_owner", "release", { leaseId: old.leaseId })).ok, true);
  assert.equal((await send("next_waiter", "acquire")).ok, true);
  assert.equal((await send("clear_owner", "validate", { leaseId: old.leaseId })).ok, false);
  assert.ok(notes.includes("lease_acquired")); assert.ok(notes.includes("lease_released"));
  assert.equal(notes.some((note) => note.includes(String(old.leaseId)) || note.includes("request_")), false);
}));

test("terminal job before cleanup cannot validate but matching release unblocks FIFO", async () => fixture(async ({ bridge, send }) => {
  register(bridge, "terminal_owner"); register(bridge, "terminal_waiter");
  const lease = await send("terminal_owner", "acquire");
  await send("terminal_waiter", "acquire");
  const jobs = (bridge as unknown as { jobs: Map<string, { completed: boolean; loginAttemptFinished?: boolean }> }).jobs;
  jobs.get("terminal_owner")!.completed = true;
  jobs.get("terminal_owner")!.loginAttemptFinished = true;
  assert.equal((await send("terminal_owner", "validate", { leaseId: lease.leaseId })).reason, "login_input_lease_lost");
  assert.equal((await send("terminal_waiter", "acquire")).reason, "login_input_busy");
  assert.equal((await send("terminal_owner", "release", { leaseId: lease.leaseId })).ok, true);
  assert.equal((await send("terminal_waiter", "acquire")).ok, true);
}));
