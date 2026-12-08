import assert from "node:assert/strict";
import test from "node:test";
import { GpmApiError, type GpmConnectionInfo, type GpmStartOptions } from "./gpm/apiClient.js";
import type { GpmProfile, GpmRuntime } from "./gpm/schemas.js";
import {
  createGpmRegistrationProfiles,
  gpmRegistrationInputTransport
} from "./core/gpmRegistrationProfiles.js";
import { DEFAULT_RUNTIME_SETTINGS, type RuntimeSettings } from "./core/types.js";

class MemoryLogger {
  readonly records: unknown[] = [];
  async write(record: unknown): Promise<void> { this.records.push(record); }
}

class FakeGpmClient {
  readonly createBodies: Array<Record<string, unknown>> = [];
  readonly startOptions: GpmStartOptions[] = [];
  stopCalls = 0;
  deleteCalls = 0;
  private nextId = 1;

  constructor(
    readonly apiVersion: "v1" | "v3",
    readonly profiles: GpmProfile[],
    private readonly ambiguousCreateIndexes = new Set<number>()
  ) {}

  async inspectConnection(): Promise<GpmConnectionInfo> {
    return {
      apiVersion: this.apiVersion,
      port: this.apiVersion === "v3" ? 19995 : 9495,
      sender: "fake-gpm",
      profiles: this.profiles.length,
      groups: 0,
      groupOptions: [],
      chromiumVersions: this.apiVersion === "v3" ? [] : ["142.0.0.0"],
      helper: { installed: this.apiVersion === "v1", active: this.apiVersion === "v1", version: "test" },
      checkedAt: new Date(0).toISOString()
    };
  }

  async listProfiles(): Promise<GpmProfile[]> { return this.profiles.map((profile) => ({ ...profile })); }

  async createProfile(body: Record<string, unknown>): Promise<GpmProfile> {
    const index = this.createBodies.length;
    this.createBodies.push({ ...body });
    const profile: GpmProfile = {
      id: `new-${this.nextId++}`,
      name: String(body.name ?? body.profile_name),
      group_id: body.group_id === undefined ? undefined : String(body.group_id),
      raw_proxy: String(body.raw_proxy ?? ""),
      note: typeof body.note === "string" ? body.note : undefined
    };
    this.profiles.push(profile);
    if (this.ambiguousCreateIndexes.has(index)) {
      throw new GpmApiError("fake response timeout after commit", "timeout");
    }
    return { ...profile };
  }

  async getProfile(id: string): Promise<GpmProfile> {
    const profile = this.profiles.find((candidate) => candidate.id === id);
    if (!profile) throw new Error(`missing profile ${id}`);
    return { ...profile };
  }

  async startProfile(id: string, _signal?: AbortSignal, options: GpmStartOptions = {}): Promise<GpmRuntime> {
    this.startOptions.push({ ...options });
    return { profile_id: id, remote_debugging_port: 9222 };
  }

  async stopProfile(): Promise<void> { this.stopCalls += 1; }
  async deleteProfile(): Promise<void> { this.deleteCalls += 1; }
}

function settings(apiVersion: "v1" | "v3"): RuntimeSettings {
  return {
    ...DEFAULT_RUNTIME_SETTINGS,
    browserProvider: "gpm",
    gpm: {
      ...DEFAULT_RUNTIME_SETTINGS.gpm,
      apiVersion,
      port: apiVersion === "v3" ? 19995 : 9495,
      instanceId: "registration-test",
      browserVersion: "142.0.7444.163",
      groupId: ""
    }
  };
}

const helper = async () => ({
  path: "C:\\fake\\chatgpt-helper",
  status: "already_current" as const,
  version: "test",
  buildId: "test"
});

test("GPM registration creation preserves existing profiles and binds each exact nonce URL by index", async () => {
  const oldProfiles: GpmProfile[] = [
    { id: "old-a", name: "profile-001", raw_proxy: "", note: undefined },
    { id: "old-b", name: "customer-profile", raw_proxy: "socks5://old.example:1000", note: undefined }
  ];
  const client = new FakeGpmClient("v3", oldProfiles.map((profile) => ({ ...profile })));
  const urls = [
    "https://chatgpt.com/?gla_job=nonce-one&gla_transport=dom#promo_campaign=plus-1-month-free&gla_job=nonce-one&gla_transport=dom",
    "https://chatgpt.com/?gla_job=nonce-two&gla_transport=dom#promo_campaign=plus-1-month-free&gla_job=nonce-two&gla_transport=dom"
  ];

  const result = await createGpmRegistrationProfiles(
    2,
    urls,
    { proxyMode: "direct" },
    settings("v3"),
    new MemoryLogger() as never,
    undefined,
    { client: client as never, prepareLegacyHelper: helper, batchId: "batch" }
  );

  assert.equal(client.stopCalls, 0);
  assert.equal(client.deleteCalls, 0);
  assert.deepEqual(client.profiles.slice(0, 2), oldProfiles);
  assert.deepEqual(client.createBodies.map((body) => body.startup_urls), urls);
  assert(client.createBodies.every((body) => body.raw_proxy === ""));
  assert(client.createBodies.every((body) => body.os === "Windows 10" || body.os === "Windows 11"));
  assert.deepEqual(result.items.map((item) => item.index), [0, 1]);
  assert.deepEqual(result.items.map((item) => item.status), ["success", "success"]);
  assert.deepEqual(result.profiles.map((profile) => profile?.profileId), ["new-1", "new-2"]);
  assert.equal(new Set(result.items.map((item) => item.name)).size, 2);
  assert(!result.items.some((item) => oldProfiles.some((old) => old.name === item.name)));

  await result.provider.startProfile(result.profiles[0]!);
  assert.deepEqual(client.startOptions, [{ helperExtensionPath: "C:\\fake\\chatgpt-helper", languageCode: "th-TH" }]);
  assert.equal(gpmRegistrationInputTransport("v3"), "dom");
  assert(urls.every((url) => url.includes("gla_transport=dom")));
});

test("GPM registration propagates the selected macOS creation policy", async () => {
  const client = new FakeGpmClient("v1", []);
  const result = await createGpmRegistrationProfiles(
    1,
    ["https://chatgpt.com/?gla_job=macos-registration"],
    { proxyMode: "direct", gpmProfile: { os: "macos" } },
    settings("v1"),
    new MemoryLogger() as never,
    undefined,
    { client: client as never, syncGpmHelper: helper, batchId: "macos" }
  );

  assert.equal(result.items[0]?.status, "success");
  assert.equal(client.createBodies.length, 1);
  assert.equal(client.createBodies[0]?.os_type, 3);
});

test("GPM registration rejects an invalid OS before helper or API work", async () => {
  const client = new FakeGpmClient("v1", []);
  let helperCalls = 0;
  await assert.rejects(createGpmRegistrationProfiles(
    1,
    ["https://chatgpt.com/?gla_job=invalid-os"],
    { proxyMode: "direct", gpmProfile: { os: "linux" } as never },
    settings("v1"),
    new MemoryLogger() as never,
    undefined,
    {
      client: client as never,
      syncGpmHelper: async () => { helperCalls += 1; return helper(); },
      batchId: "invalid-os"
    }
  ), /Invalid option|expected one of/i);

  assert.equal(helperCalls, 0);
  assert.equal(client.createBodies.length, 0);
  assert.equal(client.stopCalls, 0);
  assert.equal(client.deleteCalls, 0);
});

test("GPM registration reconciles a committed ambiguous create without retrying or touching old profiles", async () => {
  const oldProfile: GpmProfile = { id: "old", name: "profile-001", raw_proxy: "", note: undefined };
  const client = new FakeGpmClient("v1", [{ ...oldProfile }], new Set([0]));
  const url = "https://chatgpt.com/?gla_job=exact-nonce#promo_campaign=plus-1-month-free&gla_job=exact-nonce";

  const result = await createGpmRegistrationProfiles(
    1,
    [url],
    { proxyMode: "direct" },
    settings("v1"),
    new MemoryLogger() as never,
    undefined,
    { client: client as never, syncGpmHelper: helper, batchId: "ambiguous" }
  );

  assert.equal(client.createBodies.length, 1, "an ambiguous mutation must never be repeated");
  assert.equal(client.stopCalls, 0);
  assert.equal(client.deleteCalls, 0);
  assert.deepEqual(client.profiles[0], oldProfile);
  assert.equal(client.createBodies[0]!.startup_urls, url);
  assert.equal(client.createBodies[0]!.note, "gla-registration:ambiguous:1");
  assert.equal(result.items[0]!.status, "success");
  assert.deepEqual(result.items[0]!.profile, {
    provider: "gpm",
    instanceId: "registration-test",
    profileId: "new-1",
    name: "profile-002"
  });
  assert.equal(gpmRegistrationInputTransport("v1"), "browser");
});

test("GPM registration marks proxy read-back mismatch unknown with the exact created identity", async () => {
  const client = new FakeGpmClient("v1", []);
  const originalGet = client.getProfile.bind(client);
  client.getProfile = async (id: string) => ({ ...(await originalGet(id)), raw_proxy: "unexpected" });

  const result = await createGpmRegistrationProfiles(
    1,
    ["https://chatgpt.com/?gla_job=proxy-readback"],
    { proxyMode: "direct" },
    settings("v1"),
    new MemoryLogger() as never,
    undefined,
    { client: client as never, syncGpmHelper: helper, batchId: "readback" }
  );

  assert.equal(result.items[0]!.status, "unknown");
  assert.equal(result.items[0]!.phase, "readback");
  assert.equal(result.items[0]!.profile?.profileId, "new-1");
  assert.equal(result.profiles[0], undefined);
  assert.equal(client.createBodies.length, 1);
  assert.equal(client.stopCalls, 0);
  assert.equal(client.deleteCalls, 0);
});
