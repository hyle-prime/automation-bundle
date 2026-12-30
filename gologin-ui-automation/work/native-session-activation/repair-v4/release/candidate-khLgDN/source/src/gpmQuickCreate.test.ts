import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import test from "node:test";
import { once } from "node:events";
import { DEFAULT_RUNTIME_SETTINGS, type RuntimeSettings } from "./core/types.js";
import { bindGpmAccountsToCreatedItems, buildGpmCreateBody, loginCreatedGpmProfiles, runGpmQuickCreate, serializeGpmRawProxy, startGpmProfileAfterExplicitStop, type GpmCreatedItem } from "./core/gpmQuickCreateService.js";
import { ChatGptExtensionBridge, CHATGPT_LOGIN_JOB_TIMEOUT_MS, CHATGPT_MANUAL_RECOVERY_TTL_MS } from "./core/chatgptExtensionBridge.js";
import { GpmApiError } from "./gpm/apiClient.js";

class MemoryLogger {
  readonly records: unknown[] = [];
  async write(record: unknown): Promise<void> { this.records.push(record); }
}

test("same-document recovery reacquires a login slot after a slow page", async () => {
  const bridge = new ChatGptExtensionBridge({ portRange: [0], persistNativeAuthState: false });
  const { items, accounts } = loginFixture(2);
  const controller = new AbortController();
  let starts = 0;
  const provider = {
    updateProfile: async () => ({ id: "unused", name: "unused" }),
    startProfile: async () => { starts++; }
  };
  try {
    const running = loginCreatedGpmProfiles(provider as never, items, accounts, 1, false, new MemoryLogger() as never, controller.signal, { bridge, persistentBridge: true });
    for (let turn = 0; turn < 1000 && starts < 2; turn++) await new Promise<void>(resolve => setImmediate(resolve));
    const jobs = [...(bridge as any).jobs.values()];
    const emit = (index: number, state: string, notes?: string) => bridge.emit("event", { type: "state", nonce: jobs[index].nonce, loginAttemptId: "legacy", state, notes });
    emit(0, "launch_ready", "validation_hold_launch_ready");
    emit(1, "launch_ready", "validation_hold_launch_ready");
    assert.equal(jobs[0].holdReleased, true);
    assert.equal(jobs[1].holdReleased, false);
    emit(0, "proxy_or_page_slow");
    assert.equal(jobs[0].holdReleased, false);
    assert.equal(jobs[1].holdReleased, true);
    emit(0, "launch_ready", "validation_hold_launch_ready");
    assert.equal(jobs[0].holdReleased, false, "recovering A waits while B owns the slot");
    emit(1, "logged_in");
    assert.equal(jobs[0].holdReleased, true);
    controller.abort();
    await running;
  } finally { controller.abort(); await bridge.stop(); }
});

test("GPM retains login when startup URL was saved but update response times out", async () => {
  const bridge = new ChatGptExtensionBridge({ portRange: [0], persistNativeAuthState: false });
  const { items, accounts } = loginFixture();
  const controller = new AbortController();
  const logger = new MemoryLogger();
  let savedUrl = "";
  let starts = 0;
  const provider = {
    updateProfile: async (_id: string, body: Record<string, unknown>) => {
      savedUrl = String(body.startup_urls);
      throw new GpmApiError("response lost after save", "timeout");
    },
    startProfile: async () => { starts += 1; }
  };
  try {
    const running = loginCreatedGpmProfiles(provider as never, items, accounts, 1, false, logger as never, controller.signal, { bridge, persistentBridge: true });
    for (let turn = 0; turn < 1000 && !logger.records.some((r: any) => r.action === "chatgpt:failed"); turn++) await new Promise<void>(resolve => setImmediate(resolve));
    assert.ok(savedUrl);
    const nonce = new URL(savedUrl).searchParams.get("gla_job")!;
    assert.equal(bridge.hasNonce(nonce), true);
    assert.equal(starts, 0, "uncertain binding must not dispatch a profile start");
    bridge.emit("event", { type: "result", nonce, loginAttemptId: "manual-reopen", state: "logged_in", status: "login_success" });
    controller.abort();
    const result = await running;
    assert.equal(result.success, 1);
    assert.equal(bridge.hasNonce(nonce), false);
  } finally { controller.abort(); await bridge.stop(); }
});

function send(res: ServerResponse, data: unknown): void {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ success: true, sender: "GPMLoginGlobal test", message: "OK", data }));
}

function settings(port: number): RuntimeSettings {
  return { ...DEFAULT_RUNTIME_SETTINGS, timeoutMs: 3_000, gpm: { ...DEFAULT_RUNTIME_SETTINGS.gpm, port } };
}

function legacySettings(port: number): RuntimeSettings {
  const value = settings(port);
  value.gpm.apiVersion = "v3";
  value.gpm.browserVersion = "142.0.7444.163";
  return value;
}

function legacyProfileList(res: ServerResponse, profiles: Array<Record<string, unknown>>): void {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ success: true, message: "OK", data: profiles, pagination: { total: profiles.length, page: 1, page_size: 100, total_page: profiles.length ? 1 : 0 } }));
}

test("GPM Create closes and deletes profiles from every group before creating a new batch", async () => {
  const events: string[] = [];
  const profiles: Array<Record<string, unknown>> = [
    { id: "old-a", name: "profile-001", raw_proxy: "", group_id: "other-group" },
    { id: "old-b", name: "profile-002", raw_proxy: "", group_id: "selected-group" }
  ];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/api/v3/profiles") {
      events.push("list");
      return legacyProfileList(res, profiles);
    }
    if (url.pathname === "/api/v3/groups") return send(res, []);
    const stop = url.pathname.match(/^\/api\/v3\/profiles\/close\/(.+)$/);
    if (stop) { events.push(`stop:${stop[1]}`); return send(res, null); }
    const deletion = url.pathname.match(/^\/api\/v3\/profiles\/delete\/(.+)$/);
    if (deletion) {
      assert.equal(url.searchParams.get("mode"), "2");
      events.push(`delete:${deletion[1]}`);
      const index = profiles.findIndex((profile) => profile.id === deletion[1]);
      assert(index >= 0);
      profiles.splice(index, 1);
      return send(res, null);
    }
    if (url.pathname === "/api/v3/profiles/create") {
      events.push("create");
      assert.equal(profiles.length, 0, "all old profiles must be gone before the first create");
      const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      const profile = { id: "new-one", name: body.profile_name, raw_proxy: body.raw_proxy, group_id: null };
      profiles.push(profile);
      return send(res, profile);
    }
    if (url.pathname === "/api/v3/profiles/new-one") return send(res, profiles.find((profile) => profile.id === "new-one"));
    send(res, null);
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert(address && typeof address === "object");
  try {
    const logger = new MemoryLogger();
    const result = await runGpmQuickCreate(1, legacySettings(address.port), logger as never, undefined, {
      browserProvider: "gpm", proxyMode: "direct", chatGptAutoLogin: { enabled: false, maxParallelLogin: 1 }
    }, "cleanup-all-groups", { recordProfile: async () => undefined });
    assert.equal(result.created, 1);
    assert.deepEqual(events.filter((event) => event !== "list"), ["stop:old-a", "delete:old-a", "stop:old-b", "delete:old-b", "create"]);
    assert.equal(events[events.indexOf("create") - 1], "list", "a final empty-list read must gate the first create");
    assert(logger.records.some((record) => (record as { action?: string }).action === "gpm:cleanup:complete"));
  } finally { server.close(); }
});

test("GPM cleanup failure prevents every new create even after one profile was deleted", async () => {
  let creates = 0;
  const profiles: Array<Record<string, unknown>> = [
    { id: "old-a", name: "profile-001", raw_proxy: "", group_id: null },
    { id: "old-b", name: "profile-002", raw_proxy: "", group_id: null }
  ];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/api/v3/profiles") return legacyProfileList(res, profiles);
    if (url.pathname === "/api/v3/groups") return send(res, []);
    if (url.pathname === "/api/v3/profiles/close/old-a" || url.pathname === "/api/v3/profiles/close/old-b") return send(res, null);
    if (url.pathname === "/api/v3/profiles/delete/old-a") { profiles.shift(); return send(res, null); }
    if (url.pathname === "/api/v3/profiles/delete/old-b") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ success: false, message: "Delete refused", data: null }));
    }
    if (url.pathname === "/api/v3/profiles/create") { creates += 1; return send(res, null); }
    send(res, null);
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert(address && typeof address === "object");
  try {
    await assert.rejects(runGpmQuickCreate(1, legacySettings(address.port), new MemoryLogger() as never, undefined, {
      browserProvider: "gpm", proxyMode: "direct", chatGptAutoLogin: { enabled: false, maxParallelLogin: 1 }
    }, "cleanup-failure", { recordProfile: async () => undefined }), /cleanup stopped after 1\/2 deletion/);
    assert.equal(creates, 0);
    assert.deepEqual(profiles.map((profile) => profile.id), ["old-b"]);
  } finally { server.close(); }
});

test("GPM Stop during cleanup leaves remaining profiles untouched and dispatches no create", async () => {
  const controller = new AbortController();
  const events: string[] = [];
  const profiles: Array<Record<string, unknown>> = [
    { id: "old-a", name: "profile-001", raw_proxy: "", group_id: null },
    { id: "old-b", name: "profile-002", raw_proxy: "", group_id: null }
  ];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/api/v3/profiles") return legacyProfileList(res, profiles);
    if (url.pathname === "/api/v3/groups") return send(res, []);
    if (url.pathname.startsWith("/api/v3/profiles/close/")) { events.push(url.pathname); return send(res, null); }
    if (url.pathname === "/api/v3/profiles/delete/old-a") { events.push(url.pathname); profiles.shift(); return send(res, null); }
    if (url.pathname.startsWith("/api/v3/profiles/delete/") || url.pathname === "/api/v3/profiles/create") events.push(url.pathname);
    send(res, null);
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert(address && typeof address === "object");
  try {
    const logger = new MemoryLogger();
    const write = logger.write.bind(logger);
    logger.write = async (record) => {
      await write(record);
      if ((record as { action?: string }).action === "gpm:cleanup:deleted") controller.abort(new Error("test stop"));
    };
    await assert.rejects(runGpmQuickCreate(1, legacySettings(address.port), logger as never, controller.signal, {
      browserProvider: "gpm", proxyMode: "direct", chatGptAutoLogin: { enabled: false, maxParallelLogin: 1 }
    }, "cleanup-stop", { recordProfile: async () => undefined }), /test stop/);
    assert.deepEqual(events, ["/api/v3/profiles/close/old-a", "/api/v3/profiles/delete/old-a"]);
    assert.deepEqual(profiles.map((profile) => profile.id), ["old-b"]);
  } finally { server.close(); }
});

test("GPM invalid proxy plan fails before deleting existing profiles", async () => {
  const mutations: string[] = [];
  const profiles = [{ id: "old-a", name: "profile-001", raw_proxy: "", group_id: null }];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/api/v3/profiles") return legacyProfileList(res, profiles);
    if (url.pathname === "/api/v3/groups") return send(res, []);
    if (url.pathname.includes("/close/") || url.pathname.includes("/delete/") || url.pathname.endsWith("/create")) mutations.push(url.pathname);
    send(res, null);
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert(address && typeof address === "object");
  try {
    await assert.rejects(runGpmQuickCreate(1, legacySettings(address.port), new MemoryLogger() as never, undefined, {
      browserProvider: "gpm", proxyMode: "pasted", pastedProxyText: "https://proxy.example:5001:user:pass", chatGptAutoLogin: { enabled: false, maxParallelLogin: 1 }
    }, "invalid-before-cleanup", { recordProfile: async () => undefined }), /does not document https/);
    assert.deepEqual(mutations, []);
  } finally { server.close(); }
});

test("GPM refuses to create when delete acknowledges but a profile still appears in the final list", async () => {
  let creates = 0;
  const profiles = [{ id: "old-a", name: "profile-001", raw_proxy: "", group_id: null }];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/api/v3/profiles") return legacyProfileList(res, profiles);
    if (url.pathname === "/api/v3/groups") return send(res, []);
    if (url.pathname === "/api/v3/profiles/close/old-a" || url.pathname === "/api/v3/profiles/delete/old-a") return send(res, null);
    if (url.pathname === "/api/v3/profiles/create") creates += 1;
    send(res, null);
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert(address && typeof address === "object");
  try {
    await assert.rejects(runGpmQuickCreate(1, legacySettings(address.port), new MemoryLogger() as never, undefined, {
      browserProvider: "gpm", proxyMode: "direct", chatGptAutoLogin: { enabled: false, maxParallelLogin: 1 }
    }, "cleanup-readback", { recordProfile: async () => undefined }), /cleanup is incomplete/);
    assert.equal(creates, 0);
  } finally { server.close(); }
});

for (const deleteCommitted of [true, false]) {
  test(`GPM reconciles an ambiguous delete without retry when profile ${deleteCommitted ? "vanished" : "remains"}`, async () => {
    let deleteCalls = 0;
    let createCalls = 0;
    const profiles: Array<Record<string, unknown>> = [{ id: "old-a", name: "profile-001", raw_proxy: "", group_id: null }];
    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/api/v3/profiles") return legacyProfileList(res, profiles);
      if (url.pathname === "/api/v3/groups") return send(res, []);
      if (url.pathname === "/api/v3/profiles/close/old-a") return send(res, null);
      if (url.pathname === "/api/v3/profiles/delete/old-a") {
        deleteCalls += 1;
        if (deleteCommitted) profiles.shift();
        req.socket.destroy();
        return;
      }
      if (url.pathname === "/api/v3/profiles/create") {
        createCalls += 1;
        const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        const profile = { id: "new-one", name: body.profile_name, raw_proxy: body.raw_proxy, group_id: null };
        profiles.push(profile);
        return send(res, profile);
      }
      if (url.pathname === "/api/v3/profiles/new-one") return send(res, profiles.find((profile) => profile.id === "new-one"));
      send(res, null);
    });
    server.listen(0, "127.0.0.1"); await once(server, "listening");
    const address = server.address(); assert(address && typeof address === "object");
    try {
      const job = runGpmQuickCreate(1, legacySettings(address.port), new MemoryLogger() as never, undefined, {
        browserProvider: "gpm", proxyMode: "direct", chatGptAutoLogin: { enabled: false, maxParallelLogin: 1 }
      }, `ambiguous-delete-${deleteCommitted}`, { recordProfile: async () => undefined });
      if (deleteCommitted) assert.equal((await job).created, 1);
      else await assert.rejects(job, /cleanup stopped after 0\/1 deletion/);
      assert.equal(deleteCalls, 1);
      assert.equal(createCalls, deleteCommitted ? 1 : 0);
    } finally { server.close(); }
  });
}

test("GPM Stop after closing a profile prevents its delete and every create", async () => {
  const controller = new AbortController();
  const events: string[] = [];
  const profiles = [{ id: "old-a", name: "profile-001", raw_proxy: "", group_id: null }];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/api/v3/profiles") return legacyProfileList(res, profiles);
    if (url.pathname === "/api/v3/groups") return send(res, []);
    if (url.pathname === "/api/v3/profiles/close/old-a") { events.push("stop"); return send(res, null); }
    if (url.pathname.includes("/delete/") || url.pathname.endsWith("/create")) events.push(url.pathname);
    send(res, null);
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert(address && typeof address === "object");
  try {
    const logger = new MemoryLogger();
    const write = logger.write.bind(logger);
    logger.write = async (record) => {
      await write(record);
      if ((record as { action?: string }).action === "gpm:cleanup:delete") controller.abort(new Error("test stop before delete"));
    };
    await assert.rejects(runGpmQuickCreate(1, legacySettings(address.port), logger as never, controller.signal, {
      browserProvider: "gpm", proxyMode: "direct", chatGptAutoLogin: { enabled: false, maxParallelLogin: 1 }
    }, "stop-before-delete", { recordProfile: async () => undefined }), /test stop before delete/);
    assert.deepEqual(events, ["stop"]);
    assert.equal(profiles.length, 1);
  } finally { server.close(); }
});

test("GPM uses its verified host-first credential form for every supported authenticated protocol", () => {
  for (const type of ["http", "https", "socks4", "socks5"] as const) {
    assert.equal(serializeGpmRawProxy({
      name: "fixture",
      advanced: {} as never,
      proxy: { type, host: "proxy.example", port: 5001, username: "proxy-user", password: "proxy-pass" }
    }), `${type}://proxy.example:5001:proxy-user:proxy-pass`);
  }
});

test("GPMLogin 4 proxy serializer follows the documented HTTP and SOCKS5 forms", () => {
  const profile = (type: "http" | "socks5" | "https") => ({
    name: "fixture",
    advanced: {} as never,
    proxy: { type, host: "proxy.example", port: 5001, username: "proxy-user", password: "proxy-pass" }
  });
  assert.equal(serializeGpmRawProxy(profile("http"), "v3"), "proxy.example:5001:proxy-user:proxy-pass");
  assert.equal(serializeGpmRawProxy(profile("socks5"), "v3"), "socks5://proxy.example:5001:proxy-user:proxy-pass");
  assert.throws(() => serializeGpmRawProxy(profile("https"), "v3"), /does not document https/);
});

test("GPMLogin 4 create payload uses profile and group names without Global-only fields", () => {
  const body = buildGpmCreateBody({
    apiVersion: "v3",
    name: "profile-001",
    rawProxy: "socks5://proxy.example:5001:user:pass",
    browserVersion: "142.0.7444.163",
    groupId: "1",
    groupName: "All",
    correlation: "must-not-be-sent"
  }, () => 0);
  assert.equal(body.profile_name, "profile-001");
  assert.equal(body.group_name, "All");
  assert.equal(body.is_random_browser_version, false);
  assert.equal(body.raw_proxy, "socks5://proxy.example:5001:user:pass");
  assert.equal(body.os, "Windows 10");
  assert.equal(body.is_random_os, false);
  assert.equal(body.startup_urls, "https://chatgpt.com/");
  assert.equal(body.is_masked_font, true);
  assert.equal(body.is_random_screen, true);
  for (const key of ["is_noise_canvas", "is_noise_webgl", "is_noise_client_rect", "is_noise_audio_context", "is_masked_webgl_data", "is_masked_media_device"]) {
    assert.equal(body[key], true, `${key} should use GPM's profile-specific masking/noise`);
  }
  assert.equal(body.webrtc_mode, 2);
  assert.equal("name" in body, false);
  assert.equal("group_id" in body, false);
  assert.equal("note" in body, false);
  assert.equal("fixed_language" in body, false);
  assert.equal(buildGpmCreateBody({
    apiVersion: "v3", name: "profile-002", rawProxy: "", browserVersion: "142.0.7444.163",
    groupId: "", correlation: "x"
  }, () => 1).os, "Windows 11");
  assert.throws(() => buildGpmCreateBody({
    apiVersion: "v3", name: "unsafe", rawProxy: "", browserVersion: "", groupId: "", correlation: "x"
  }), /explicit installed Chromium version/);
});

test("GPM create payload preserves Windows defaults and maps macOS to each API contract", () => {
  const common = {
    name: "profile-001", rawProxy: "", browserVersion: "142.0.7444.163",
    groupId: "", correlation: "test"
  };
  assert.equal(buildGpmCreateBody({ apiVersion: "v1", ...common }).os_type, 1);
  assert.equal(buildGpmCreateBody({ apiVersion: "v1", ...common, gpmProfile: { os: "macos" } }).os_type, 3);
  assert.equal(
    buildGpmCreateBody({ apiVersion: "v3", ...common, gpmProfile: { os: "macos" } }).os,
    "MacOS M1 10.15.7"
  );
});

test("GPM Quick Create rejects an invalid OS before contacting or mutating GPM", async () => {
  let requests = 0;
  const server = createServer((_req, res) => { requests += 1; send(res, null); });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert(address && typeof address === "object");
  try {
    await assert.rejects(runGpmQuickCreate(1, legacySettings(address.port), new MemoryLogger() as never, undefined, {
      browserProvider: "gpm", proxyMode: "direct", gpmProfile: { os: "linux" } as never,
      chatGptAutoLogin: { enabled: false, maxParallelLogin: 1 }
    }), /Invalid option|expected one of/i);
    assert.equal(requests, 0);
  } finally { server.close(); }
});

test("legacy GPM all-group sentinel is omitted while an explicit UUID is preserved", async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const profiles: Array<Record<string, unknown>> = [];
  const explicitGroup = "89fdc1ee-26b3-49d0-9bc4-ae10db1f72ef";
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/api/v1/profiles/create") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      bodies.push(body);
      const profile = { id: `id-${bodies.length}`, ...body, group_id: body.group_id ?? explicitGroup };
      profiles.push(profile);
      return send(res, profile);
    }
    if (/\/api\/v1\/profiles\/id-\d+$/.test(url.pathname)) return send(res, profiles.find((profile) => url.pathname.endsWith(String(profile.id))));
    if (/\/api\/v1\/profiles\/stop\/id-\d+$/.test(url.pathname)) return send(res, null);
    if (/\/api\/v1\/profiles\/delete\/id-\d+$/.test(url.pathname)) {
      const id = url.pathname.split("/").at(-1);
      assert.equal(url.searchParams.get("mode"), "hard");
      profiles.splice(profiles.findIndex((profile) => profile.id === id), 1);
      return send(res, null);
    }
    if (url.pathname === "/api/v1/profiles") return send(res, { current_page: 1, per_page: 100, total: profiles.length, last_page: 1, data: profiles });
    if (url.pathname === "/api/v1/groups") return send(res, { current_page: 1, per_page: 100, total: 1, last_page: 1, data: [{ id: explicitGroup, name: "Default group" }] });
    if (url.pathname === "/api/v1/browsers/versions") return send(res, { chromium: ["151.0.7922.76"] });
    if (url.pathname === "/api/v1/extensions") return send(res, [{ name: "ChatGPT Login Helper", version: "0.1.114", is_active: true }]);
    send(res, null);
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert(address && typeof address === "object");
  try {
    const legacy = settings(address.port); legacy.gpm.groupId = "";
    const first = await runGpmQuickCreate(1, legacy, new MemoryLogger() as never, undefined, { browserProvider: "gpm", proxyMode: "direct", chatGptAutoLogin: { enabled: false, maxParallelLogin: 1 } }, "omit", { recordProfile: async () => undefined });
    assert.equal(first.created, 1);
    assert.equal(Object.hasOwn(bodies[0]!, "group_id"), false);
    const explicit = settings(address.port); explicit.gpm.groupId = explicitGroup;
    const second = await runGpmQuickCreate(1, explicit, new MemoryLogger() as never, undefined, { browserProvider: "gpm", proxyMode: "direct", chatGptAutoLogin: { enabled: false, maxParallelLogin: 1 } }, "explicit", { recordProfile: async () => undefined });
    assert.equal(second.created, 1);
    assert.equal(bodies[1]!.group_id, explicitGroup);
  } finally { server.close(); }
});

test("GPM create-only sends authenticated SOCKS5 proxy URI and never starts a browser", async () => {
  let createBody: Record<string, unknown> | undefined;
  let startCalls = 0;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/api/v1/profiles/create") {
      const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
      createBody = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      return send(res, { id: "proxy-profile", ...createBody, group_id: null });
    }
    if (url.pathname === "/api/v1/profiles/proxy-profile") return send(res, { id: "proxy-profile", ...createBody, group_id: null });
    if (url.pathname.startsWith("/api/v1/profiles/start/")) { startCalls += 1; return send(res, null); }
    if (url.pathname === "/api/v1/profiles") return send(res, { current_page: 1, per_page: 100, total: 0, last_page: 1, data: [] });
    if (url.pathname === "/api/v1/groups") return send(res, { current_page: 1, per_page: 100, total: 1, last_page: 1, data: [{ id: "g", name: "Default" }] });
    if (url.pathname === "/api/v1/browsers/versions") return send(res, { chromium: ["151.0.7922.76"] });
    if (url.pathname === "/api/v1/extensions") return send(res, [{ name: "ChatGPT Login Helper", version: "0.1.114", is_active: true }]);
    send(res, null);
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert(address && typeof address === "object");
  try {
    const result = await runGpmQuickCreate(1, settings(address.port), new MemoryLogger() as never, undefined, {
      browserProvider: "gpm", proxyMode: "pasted", pastedProxyText: "socks5://proxy-user:proxy-pass@127.0.0.1:5001", chatGptAutoLogin: { enabled: false, maxParallelLogin: 1 }
    }, "proxy-create", { recordProfile: async () => undefined });
    assert.equal(result.created, 1);
    assert.equal(createBody?.raw_proxy, "socks5://127.0.0.1:5001:proxy-user:proxy-pass");
    assert.equal(startCalls, 0);
  } finally { server.close(); }
});

test("GPM rejects colon-ambiguous authenticated proxy credentials before create", async () => {
  let createCalls = 0;
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/api/v1/profiles/create") { createCalls += 1; return send(res, null); }
    if (url.pathname === "/api/v1/profiles") return send(res, { current_page: 1, per_page: 100, total: 0, last_page: 1, data: [] });
    if (url.pathname === "/api/v1/groups") return send(res, { current_page: 1, per_page: 100, total: 1, last_page: 1, data: [{ id: "g", name: "Default" }] });
    if (url.pathname === "/api/v1/browsers/versions") return send(res, { chromium: ["151.0.7922.76"] });
    if (url.pathname === "/api/v1/extensions") return send(res, [{ name: "ChatGPT Login Helper", version: "0.1.115", is_active: true }]);
    send(res, null);
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert(address && typeof address === "object");
  try {
    await assert.rejects(runGpmQuickCreate(1, settings(address.port), new MemoryLogger() as never, undefined, {
      browserProvider: "gpm", proxyMode: "pasted", pastedProxyText: "socks5://proxy-user:part:two@127.0.0.1:5001", chatGptAutoLogin: { enabled: false, maxParallelLogin: 1 }
    }, "proxy-colon", { recordProfile: async () => undefined }), /cannot contain ':'/);
    assert.equal(createCalls, 0);
  } finally { server.close(); }
});

test("GPM maps all sixteen pasted proxies to sixteen create payloads in order", async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const profiles: Array<Record<string, unknown>> = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/api/v1/profiles/create") {
      const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      bodies.push(body);
      const profile = { id: `batch-${bodies.length}`, ...body, group_id: null };
      profiles.push(profile);
      return send(res, profile);
    }
    const match = url.pathname.match(/^\/api\/v1\/profiles\/(batch-\d+)$/);
    if (match) return send(res, profiles.find((profile) => profile.id === match[1]));
    if (url.pathname === "/api/v1/profiles") return send(res, { current_page: 1, per_page: 100, total: 0, last_page: 1, data: [] });
    if (url.pathname === "/api/v1/groups") return send(res, { current_page: 1, per_page: 100, total: 1, last_page: 1, data: [{ id: "g", name: "Default" }] });
    if (url.pathname === "/api/v1/browsers/versions") return send(res, { chromium: ["151.0.7922.76"] });
    if (url.pathname === "/api/v1/extensions") return send(res, [{ name: "ChatGPT Login Helper", version: "0.1.115", is_active: true }]);
    send(res, null);
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert(address && typeof address === "object");
  try {
    const pastedProxyText = Array.from({ length: 16 }, (_, index) => `socks5://127.0.0.${index + 1}:50${String(index).padStart(2, "0")}:user-${index + 1}:pass-${index + 1}`).join("\n");
    const logger = new MemoryLogger();
    const result = await runGpmQuickCreate(16, settings(address.port), logger as never, undefined, {
      browserProvider: "gpm", proxyMode: "pasted", pastedProxyText, chatGptAutoLogin: { enabled: false, maxParallelLogin: 1 }
    }, "batch-16", { recordProfile: async () => undefined });
    assert.equal(result.created, 16);
    assert.equal(bodies.length, 16);
    assert.deepEqual(bodies.map((body) => body.raw_proxy), Array.from({ length: 16 }, (_, index) => `socks5://127.0.0.${index + 1}:50${String(index).padStart(2, "0")}:user-${index + 1}:pass-${index + 1}`));
    const plan = logger.records.find((record) => (record as { action?: string }).action === "gpm:create-plan") as { details?: Record<string, unknown> };
    assert.deepEqual({ source: plan.details?.proxySource, proxied: plan.details?.proxyConfiguredCount, direct: plan.details?.directCount }, { source: "pasted", proxied: 16, direct: 0 });
  } finally { server.close(); }
});

test("GPM trial profile limit stops doomed create calls and emits outcomes for every remaining item", async () => {
  let createCalls = 0;
  const profiles: Array<Record<string, unknown>> = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/api/v1/profiles/create") {
      createCalls += 1;
      if (createCalls === 3) {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ success: false, sender: "GPMLoginGlobal test", message: "TrialProfileLimitReached", data: null }));
      }
      const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      const profile = { id: `trial-${createCalls}`, ...body, group_id: null };
      profiles.push(profile);
      return send(res, profile);
    }
    const match = url.pathname.match(/^\/api\/v1\/profiles\/(trial-\d+)$/);
    if (match) return send(res, profiles.find((profile) => profile.id === match[1]));
    if (url.pathname === "/api/v1/profiles") return send(res, { current_page: 1, per_page: 100, total: 0, last_page: 1, data: [] });
    if (url.pathname === "/api/v1/groups") return send(res, { current_page: 1, per_page: 100, total: 1, last_page: 1, data: [{ id: "g", name: "Default" }] });
    if (url.pathname === "/api/v1/browsers/versions") return send(res, { chromium: ["151.0.7922.76"] });
    if (url.pathname === "/api/v1/extensions") return send(res, []);
    send(res, null);
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert(address && typeof address === "object");
  try {
    const logger = new MemoryLogger();
    const result = await runGpmQuickCreate(5, settings(address.port), logger as never, undefined, {
      browserProvider: "gpm", proxyMode: "direct", chatGptAutoLogin: { enabled: false, maxParallelLogin: 1 }
    }, "trial-limit", { recordProfile: async () => undefined });
    assert.equal(createCalls, 3);
    assert.equal(result.created, 2);
    assert.equal(result.outcomes.length, 5);
    assert.deepEqual(result.outcomes.map((outcome) => outcome.status), ["success", "success", "failed", "failed", "failed"]);
    assert.deepEqual(result.outcomes.slice(3).map((outcome) => outcome.phase), ["preflight", "preflight"]);
    assert.equal(result.summary.failed, 3);
    assert.equal(result.summary.skipped, 0);
    const undispatched = logger.records.filter((record) => (record as { details?: { createDispatched?: boolean } }).details?.createDispatched === false);
    assert.equal(undispatched.length, 2);
  } finally { server.close(); }
});

test("GPMLogin 4 Vietnamese trial limit stops the remaining batch after one rejection", async () => {
  let createCalls = 0;
  const profiles: Array<Record<string, unknown>> = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/api/v3/profiles/create") {
      createCalls += 1;
      if (createCalls === 4) {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ success: false, message: "Quá giới hạn profile của License dùng thử", data: null }));
      }
      const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      const profile = { id: `v3-trial-${createCalls}`, name: body.profile_name, raw_proxy: body.raw_proxy, group_id: null };
      profiles.push(profile);
      return send(res, profile);
    }
    const match = url.pathname.match(/^\/api\/v3\/profiles\/(v3-trial-\d+)$/);
    if (match) return send(res, profiles.find((profile) => profile.id === match[1]));
    if (url.pathname === "/api/v3/profiles") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({
        success: true,
        message: "OK",
        data: profiles,
        pagination: { total: profiles.length, page: 1, page_size: 100, total_page: profiles.length ? 1 : 0 }
      }));
    }
    if (url.pathname === "/api/v3/groups") return send(res, []);
    send(res, null);
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert(address && typeof address === "object");
  try {
    const v3Settings = settings(address.port);
    v3Settings.gpm.apiVersion = "v3";
    v3Settings.gpm.browserVersion = "142.0.7444.163";
    const logger = new MemoryLogger();
    const result = await runGpmQuickCreate(16, v3Settings, logger as never, undefined, {
      browserProvider: "gpm", proxyMode: "direct", chatGptAutoLogin: { enabled: false, maxParallelLogin: 1 }
    }, "v3-vietnamese-trial-limit", { recordProfile: async () => undefined });

    assert.equal(createCalls, 4);
    assert.equal(result.created, 3);
    assert.equal(result.outcomes.length, 16);
    assert.deepEqual(result.outcomes.map((outcome) => outcome.status), [
      "success", "success", "success", ...Array.from({ length: 13 }, () => "failed")
    ]);
    assert.equal(result.outcomes[3]?.phase, "create");
    assert.match(String(result.outcomes[3]?.error), /Quá giới hạn profile của License dùng thử/);
    assert.deepEqual(result.outcomes.slice(4).map((outcome) => outcome.phase), Array.from({ length: 12 }, () => "preflight"));
    assert(result.outcomes.slice(4).every((outcome) => String(outcome.error).includes("Not dispatched")));
    assert.equal(result.summary.failed, 13);
    assert.equal(result.summary.skipped, 0);
    const undispatched = logger.records.filter((record) => (record as { details?: { createDispatched?: boolean } }).details?.createDispatched === false);
    assert.equal(undispatched.length, 12);
  } finally { server.close(); }
});

test("GPM Quick Create reconciles an accepted create timeout without a duplicate POST and preserves item mapping", async () => {
  let createCalls = 0;
  const profiles: Array<Record<string, unknown>> = [];
  const server = createServer(async (req: IncomingMessage, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/api/v1/profiles/create") {
      createCalls += 1;
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      const profile = { id: `id-${createCalls}`, ...body };
      profiles.push(profile);
      setTimeout(() => { if (!res.destroyed) send(res, profile); }, 3_500);
      return;
    }
    if (/\/api\/v1\/profiles\/id-\d+$/.test(url.pathname)) return send(res, profiles.find((profile) => url.pathname.endsWith(String(profile.id))));
    if (url.pathname === "/api/v1/profiles") {
      const pageSize = Number(url.searchParams.get("page_size"));
      return send(res, { current_page: 1, per_page: pageSize, total: profiles.length, last_page: 1, data: profiles });
    }
    if (url.pathname === "/api/v1/groups") return send(res, { current_page: 1, per_page: 1, total: 1, last_page: 1, data: [{ id: "all", name: "All" }] });
    if (url.pathname === "/api/v1/browsers/versions") return send(res, { chromium: ["151.0.7922.76"] });
    if (url.pathname === "/api/v1/extensions") return send(res, [{ name: "ChatGPT Login Helper", version: "0.1.114", is_active: true }]);
    send(res, null);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  try {
    const logger = new MemoryLogger();
    const result = await runGpmQuickCreate(2, settings(address.port), logger as never, undefined, { browserProvider: "gpm", proxyMode: "direct", chatGptAutoLogin: { enabled: false, maxParallelLogin: 1 } }, "job-map", { recordProfile: async () => undefined });
    assert.equal(createCalls, 2);
    assert.equal(result.created, 2);
    assert.deepEqual(result.outcomes.map((outcome) => outcome.id), ["job-map:1", "job-map:2"]);
    assert.deepEqual(result.outcomes.map((outcome) => outcome.profileId), ["id-1", "id-2"]);
    assert(result.outcomes.every((outcome) => outcome.fingerprintVerified === "unverified"));
  } finally {
    server.close();
  }
});

test("GPM v3 promotes one exact persisted profile after an accepted create timeout without another mutation", async () => {
  let createCalls = 0;
  const profiles: Array<Record<string, unknown>> = [];
  const ledger: Array<{ status: string; profile?: { profileId: string } }> = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/api/v3/profiles/create") {
      createCalls += 1;
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      const profile = { id: "persisted-v3", name: body.profile_name, raw_proxy: body.raw_proxy, group_id: null };
      profiles.push(profile);
      setTimeout(() => { if (!res.destroyed) send(res, profile); }, 1_200);
      return;
    }
    if (url.pathname === "/api/v3/profiles") return legacyProfileList(res, profiles);
    if (url.pathname === "/api/v3/profiles/persisted-v3") return send(res, profiles[0]);
    if (url.pathname === "/api/v3/groups") return send(res, []);
    send(res, null);
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert(address && typeof address === "object");
  try {
    const runtime = legacySettings(address.port);
    runtime.timeoutMs = 1_000;
    const logger = new MemoryLogger();
    const result = await runGpmQuickCreate(1, runtime, logger as never, undefined, {
      browserProvider: "gpm", proxyMode: "direct", chatGptAutoLogin: { enabled: false, maxParallelLogin: 1 }
    }, "v3-timeout-reconcile", { recordProfile: async (entry) => { ledger.push(entry as never); } });
    assert.equal(createCalls, 1);
    assert.equal(result.created, 1);
    assert.equal(result.outcomes[0]?.profileId, "persisted-v3");
    assert.equal(ledger.at(-1)?.status, "confirmed");
    assert.equal(ledger.at(-1)?.profile?.profileId, "persisted-v3");
    const reconciled = logger.records.find((record) => (record as { action?: string }).action === "gpm:create:reconciled") as { details?: { errorCode?: string; errorMessage?: string } };
    assert.equal(reconciled.details?.errorCode, "timeout");
    assert.match(reconciled.details?.errorMessage ?? "", /timed out/);
  } finally { server.close(); }
});

for (const scenario of [
  {
    name: "wrong persisted proxy",
    candidates: (body: Record<string, unknown>) => [{ id: "wrong-proxy", name: body.profile_name, raw_proxy: "socks5://wrong.invalid:5001", group_id: null }],
    expectedCandidates: 0
  },
  {
    name: "multiple exact persisted profiles with the same name",
    candidates: (body: Record<string, unknown>) => [
      { id: "duplicate-a", name: body.profile_name, raw_proxy: body.raw_proxy, group_id: null },
      { id: "duplicate-b", name: body.profile_name, raw_proxy: body.raw_proxy, group_id: null }
    ],
    expectedCandidates: 2
  }
] as const) {
  test(`GPM v3 does not adopt ${scenario.name} after an ambiguous create response`, async () => {
    let createCalls = 0;
    const profiles: Array<Record<string, unknown>> = [];
    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/api/v3/profiles/create") {
        createCalls += 1;
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        profiles.push(...scenario.candidates(body));
        req.socket.destroy();
        return;
      }
      if (url.pathname === "/api/v3/profiles") return legacyProfileList(res, profiles);
      if (url.pathname === "/api/v3/groups") return send(res, []);
      send(res, null);
    });
    server.listen(0, "127.0.0.1"); await once(server, "listening");
    const address = server.address(); assert(address && typeof address === "object");
    try {
      const logger = new MemoryLogger();
      const result = await runGpmQuickCreate(1, legacySettings(address.port), logger as never, undefined, {
        browserProvider: "gpm", proxyMode: "direct", chatGptAutoLogin: { enabled: false, maxParallelLogin: 1 }
      }, `v3-no-adopt-${scenario.expectedCandidates}`, { recordProfile: async () => undefined });
      assert.equal(createCalls, 1, "an ambiguous create must never be retried");
      assert.equal(result.created, 0);
      assert.equal(result.outcomes[0]?.status, "unknown");
      const completion = logger.records.find((record) => (record as { action?: string; status?: string }).action === "create:complete" && (record as { status?: string }).status === "unknown") as { details?: { errorCode?: string; errorMessage?: string; reconciliationCandidateCount?: number } };
      assert.equal(completion.details?.errorCode, "offline");
      assert.match(completion.details?.errorMessage ?? "", /Cannot reach GPM/);
      assert.equal(completion.details?.reconciliationCandidateCount, scenario.expectedCandidates);
    } finally { server.close(); }
  });
}

test("GPM Quick Create Stop prevents dispatching the next profile", async () => {
  let createCalls = 0;
  const controller = new AbortController();
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/api/v1/profiles/create") {
      createCalls += 1;
      controller.abort(new Error("test stop"));
      return send(res, { id: "first", name: "Quick Profile 1", group_id: "all", raw_proxy: "" });
    }
    if (url.pathname === "/api/v1/profiles") return send(res, { current_page: 1, per_page: 100, total: 0, last_page: 1, data: [] });
    if (url.pathname === "/api/v1/groups") return send(res, { current_page: 1, per_page: 1, total: 1, last_page: 1, data: [{ id: "all" }] });
    if (url.pathname === "/api/v1/browsers/versions") return send(res, { chromium: ["151.0.7922.76"] });
    if (url.pathname === "/api/v1/extensions") return send(res, [{ name: "ChatGPT Login Helper", version: "0.1.114", is_active: true }]);
    send(res, null);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  try {
    const result = await runGpmQuickCreate(3, settings(address.port), new MemoryLogger() as never, controller.signal, { browserProvider: "gpm", proxyMode: "direct", chatGptAutoLogin: { enabled: false, maxParallelLogin: 1 } }, "job-stop", { recordProfile: async () => undefined });
    assert.equal(createCalls, 1);
    assert.equal(result.status, "stopped");
  } finally { server.close(); }
});

test("GPM login keeps the original account mapping after an earlier create failure", () => {
  const accounts = [
    { username: "first@example.com", password: "a", totpSecret: "AAAA" },
    { username: "second@example.com", password: "b", totpSecret: "BBBB" },
    { username: "third@example.com", password: "c", totpSecret: "CCCC" }
  ];
  assert.deepEqual(
    bindGpmAccountsToCreatedItems([{ originalIndex: 1 }, { originalIndex: 2 }], accounts).map((account) => account.username),
    ["second@example.com", "third@example.com"]
  );
});

test("GPM login installs its waiter before start and preserves manual recovery for at most 12 minutes", async () => {
  const bridge = new ChatGptExtensionBridge({ portRange: [38671], persistNativeAuthState: false });
  const starts: unknown[] = [];
  let startupUrl = "";
  const provider = {
    updateProfile: async (_id: string, body: Record<string, unknown>) => {
      startupUrl = String(body.startup_urls ?? "");
      return { id: "p-1", name: "Profile" };
    },
    startProfile: async (...args: unknown[]) => {
      starts.push(args);
      const nonce = (bridge as any).jobs.keys().next().value;
      bridge.emit("event", { type: "presence", nonce, state: "email_step", timestamp: new Date().toISOString() });
      bridge.emit("event", { type: "result", nonce, state: "manual_action_required", status: "manual_action_required", timestamp: new Date().toISOString() });
      return { profile: args[0], openedByJob: true };
    }
  };
  try {
    const logger = new MemoryLogger();
    const result = await loginCreatedGpmProfiles(provider as never, [{ itemId: "i", originalIndex: 0, profile: { provider: "gpm", instanceId: "a", profileId: "p-1", name: "Profile" }, createConfirmed: true, configurationAccepted: true, fingerprintVerified: "unverified" }], [{ username: "user@example.com", password: "pw", totpSecret: "AAAA" }], 1, false, logger as never, undefined, { bridge, persistentBridge: true, inputTransport: "dom" });
    assert.equal(result.manualActionRequired, 1);
    const retained = [...(bridge as any).jobs.values()][0] as { expiresAt: number };
    assert(retained.expiresAt - Date.now() <= CHATGPT_MANUAL_RECOVERY_TTL_MS + 1000);
    assert.equal(starts.length, 1);
    assert.match(startupUrl, /gla_transport=dom/);
    const progress = logger.records.find((record) => (record as { action?: string }).action === "chatgpt:chatgpt_tab_ready") as { status?: string; details?: Record<string, unknown> };
    assert.equal(progress.status, "started");
    assert.deepEqual({ instanceId: progress.details?.instanceId, profileId: progress.details?.profileId, itemId: progress.details?.itemId, account: progress.details?.account }, { instanceId: "a", profileId: "p-1", itemId: "i", account: "us***@example.com" });
  } finally { await bridge.stop(); }
});

test("GPM login clears its waiter and nonce when start fails", async () => {
  const bridge = new ChatGptExtensionBridge({ portRange: [38672], persistNativeAuthState: false });
  let startupUrl = "";
  const provider = { updateProfile: async (_id: string, body: Record<string, unknown>) => {
    startupUrl = String(body.startup_urls ?? "");
    return { id: "p-1", name: "Profile" };
  }, startProfile: async () => { throw new Error("start failed"); } };
  try {
    const result = await loginCreatedGpmProfiles(provider as never, [{ itemId: "i", originalIndex: 0, profile: { provider: "gpm", instanceId: "a", profileId: "p-1", name: "Profile" }, createConfirmed: true, configurationAccepted: true, fingerprintVerified: "unverified" }], [{ username: "user@example.com", password: "pw", totpSecret: "AAAA" }], 1, false, new MemoryLogger() as never, undefined, { bridge, persistentBridge: true });
    assert.equal(result.failed, 1);
    assert.match(startupUrl, /promo_campaign=plus-1-month-free/);
    assert.equal((bridge as any).jobs.size, 0);
  } finally { await bridge.stop(); }
});

function loginFixture(count = 1) {
  const items: GpmCreatedItem[] = Array.from({ length: count }, (_, index) => ({
    itemId: `item-${index}`, originalIndex: index,
    profile: { provider: "gpm", instanceId: "a", profileId: `profile-${index}`, name: `Profile ${index}` },
    createConfirmed: true, configurationAccepted: true, fingerprintVerified: "unverified"
  }));
  const accounts = items.map(() => ({ username: "user@example.com", password: "pw", totpSecret: "AAAA" }));
  return { items, accounts };
}

test("GPM opens sixteen profiles before terminal results and limits released login holds independently", async () => {
  const bridge = new ChatGptExtensionBridge({ portRange: [38683], persistNativeAuthState: false });
  const { items, accounts } = loginFixture(16);
  const nonces = new Map<string, string>();
  const activeLogins = new Set<string>();
  const releaseHold = bridge.releaseHold.bind(bridge);
  let peakLogins = 0;
  bridge.releaseHold = (nonce) => {
    const released = releaseHold(nonce);
    if (released) activeLogins.add(nonce);
    peakLogins = Math.max(peakLogins, activeLogins.size);
    return released;
  };
  let starts = 0;
  let activeStarts = 0;
  let peakStarts = 0;
  const provider = {
    updateProfile: async () => ({ id: "unused", name: "unused" }),
    startProfile: async (profile: GpmCreatedItem["profile"]) => {
      starts += 1;
      activeStarts += 1;
      peakStarts = Math.max(peakStarts, activeStarts);
      const job = [...(bridge as any).jobs.values()].find((candidate: any) => candidate.profileName === profile.name) as { nonce: string; holdState: string };
      assert.equal(job.holdState, "launch_ready");
      nonces.set(profile.profileId, job.nonce);
      await new Promise<void>((resolve) => setImmediate(resolve));
      bridge.emit("event", { type: "state", nonce: job.nonce, state: "unknown", notes: "validation_hold_launch_ready" });
      // Repeated held polls must not reserve a second login slot.
      bridge.emit("event", { type: "state", nonce: job.nonce, state: "unknown", notes: "validation_hold_launch_ready" });
      activeStarts -= 1;
      return { profile, openedByJob: true };
    }
  };
  const controller = new AbortController();
  try {
    const running = loginCreatedGpmProfiles(provider as never, items, accounts, 3, false, new MemoryLogger() as never, controller.signal, { bridge, persistentBridge: true, loginUntilStopped: false });
    for (let turn = 0; turn < 1_000 && (starts < 16 || activeStarts); turn += 1) await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(starts, 16, "opening profiles must not wait for terminal login results");
    assert.equal(peakStarts, 2);
    assert.equal(activeLogins.size, 3);
    assert.equal((bridge as any).jobs.size, 16);
    // Complete in release order while the batch result keeps original order.
    const completed = new Set<string>();
    for (let turn = 0; turn < 1_000 && completed.size < 16; turn += 1) {
      for (const nonce of [...activeLogins].reverse()) {
        activeLogins.delete(nonce);
        completed.add(nonce);
        bridge.emit("event", { type: "result", nonce, state: "logged_in", status: "login_success" });
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert(activeLogins.size <= 3);
    }
    assert.equal(completed.size, 16);
    const result = await running;
    assert.equal(result.success, 16);
    assert.equal(peakLogins, 3);
    assert.deepEqual(result.results.map((result) => result.profile), items.map((item) => item.profile.name));
    assert.equal((bridge as any).jobs.size, 0);
    assert.equal(bridge.listenerCount("event"), 0);
  } finally { controller.abort(); await bridge.stop(); }
});

test("GPM Stop cancels opened monitors and held logins after all launches without releasing queued holds", async () => {
  const bridge = new ChatGptExtensionBridge({ portRange: [38679], persistNativeAuthState: false });
  const { items, accounts } = loginFixture(5);
  const controller = new AbortController();
  let starts = 0;
  let releases = 0;
  const releaseHold = bridge.releaseHold.bind(bridge);
  bridge.releaseHold = (nonce) => { releases += 1; return releaseHold(nonce); };
  const provider = {
    updateProfile: async () => ({ id: "unused", name: "unused" }),
    startProfile: async (profile: GpmCreatedItem["profile"]) => {
      starts += 1;
      const job = [...(bridge as any).jobs.values()].find((candidate: any) => candidate.profileName === profile.name) as { nonce: string };
      bridge.emit("event", { type: "state", nonce: job.nonce, notes: "validation_hold_launch_ready" });
      return { profile, openedByJob: true };
    }
  };
  try {
    const running = loginCreatedGpmProfiles(provider as never, items, accounts, 1, false, new MemoryLogger() as never, controller.signal, { bridge, persistentBridge: true, loginUntilStopped: false });
    for (let turn = 0; turn < 1_000 && starts < 5; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(starts, 5);
    assert.equal(releases, 1);
    controller.abort(new Error("test stop"));
    const result = await running;
    assert.equal(result.stopped, 5);
    assert.equal(releases, 1);
    assert.equal((bridge as any).jobs.size, 0);
    assert.equal(bridge.listenerCount("event"), 0);
  } finally { controller.abort(); await bridge.stop(); }
});

test("GPM Operator login keeps a bound job through start failure and repeated reopen success until Stop", async () => {
  let now = Date.now();
  const bridge = new ChatGptExtensionBridge({ portRange: [38681], persistNativeAuthState: false, now: () => now });
  const { items, accounts } = loginFixture();
  const controller = new AbortController();
  const logger = new MemoryLogger();
  let starts = 0;
  let settled = false;
  const provider = {
    updateProfile: async () => ({ id: "profile-0", name: "Profile 0" }),
    startProfile: async () => {
      starts += 1;
      throw new Error("proxy prevented profile start");
    }
  };
  try {
    const running = loginCreatedGpmProfiles(provider as never, items, accounts, 1, false, logger as never, controller.signal, { bridge, persistentBridge: true });
    void running.then(() => { settled = true; });
    for (let turn = 0; turn < 1_000 && starts < 1; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve));
    const job = [...(bridge as any).jobs.values()][0] as { nonce: string; loginUntilStopped: boolean };
    assert.equal(job.loginUntilStopped, true);
    now += CHATGPT_LOGIN_JOB_TIMEOUT_MS * 2;
    assert.equal(bridge.hasNonce(job.nonce), true, "the old one-hour deadline must not revoke an Operator job");

    bridge.emit("event", { type: "presence", nonce: job.nonce, loginAttemptId: "attempt-1", timestamp: new Date().toISOString() });
    bridge.emit("event", { type: "state", nonce: job.nonce, loginAttemptId: "attempt-1", notes: "validation_hold_launch_ready", timestamp: new Date().toISOString() });
    bridge.emit("event", { type: "result", nonce: job.nonce, loginAttemptId: "attempt-1", state: "logged_in", status: "login_success", timestamp: new Date().toISOString() });
    bridge.emit("event", { type: "presence", nonce: job.nonce, loginAttemptId: "attempt-2", timestamp: new Date().toISOString() });
    bridge.emit("event", { type: "state", nonce: job.nonce, loginAttemptId: "attempt-2", notes: "validation_hold_launch_ready", timestamp: new Date().toISOString() });
    bridge.emit("event", { type: "result", nonce: job.nonce, loginAttemptId: "attempt-2", state: "logged_in", status: "login_success", timestamp: new Date().toISOString() });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(settled, false, "success must not end Stop-bound monitoring");
    assert.equal((bridge as any).jobs.size, 1);
    assert.equal(bridge.listenerCount("event"), 1);
    assert.equal(logger.records.filter((record) => (record as { action?: string }).action === "chatgpt:login_success").length, 2);

    controller.abort(new Error("Operator Stop"));
    assert.equal((bridge as any).jobs.size, 0, "Stop must revoke credentials before pending GPM calls settle");
    assert.equal(bridge.listenerCount("event"), 0);
    const result = await running;
    assert.equal(result.status, "stopped");
    assert.equal(result.success, 1);
    assert.equal(result.results[0]!.status, "login_success");
    assert.equal(result.results[0]!.attempts, 2);
    assert.equal((bridge as any).jobs.size, 0);
    assert.equal(bridge.listenerCount("event"), 0);
  } finally { controller.abort(); await bridge.stop(); }
});

test("GPM Operator login isolates bind and start failures without blocking a healthy profile", async () => {
  const bridge = new ChatGptExtensionBridge({ portRange: [38682], persistNativeAuthState: false });
  const { items, accounts } = loginFixture(3);
  const controller = new AbortController();
  const startedProfiles: string[] = [];
  const provider = {
    updateProfile: async (profileId: string) => {
      if (profileId === "profile-0") throw new Error("startup URL write failed");
      return { id: profileId, name: "Profile 1" };
    },
    startProfile: async (profile: GpmCreatedItem["profile"]) => {
      startedProfiles.push(profile.profileId);
      if (profile.profileId === "profile-1") throw new Error("proxy prevented profile start");
      const job = [...(bridge as any).jobs.values()].find((candidate: any) => candidate.profileName === profile.name) as { nonce: string };
      bridge.emit("event", { type: "result", nonce: job.nonce, loginAttemptId: "healthy-1", state: "logged_in", status: "login_success", timestamp: new Date().toISOString() });
      return { profile, openedByJob: true };
    }
  };
  try {
    const running = loginCreatedGpmProfiles(provider as never, items, accounts, 1, false, new MemoryLogger() as never, controller.signal, { bridge, persistentBridge: true });
    for (let turn = 0; turn < 1_000 && startedProfiles.length < 2; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(startedProfiles, ["profile-1", "profile-2"], "bad profiles must release the launch queue immediately");
    assert.equal((bridge as any).jobs.size, 2, "only the pre-bind failure is fatal; a bound start failure stays recoverable");
    controller.abort(new Error("Operator Stop"));
    const result = await running;
    assert.equal(result.success, 1);
    assert.equal(result.stopped, 2);
    assert.equal(result.results[0]!.status, "stopped");
    assert.equal(result.results[1]!.status, "stopped");
    assert.equal(result.results[2]!.status, "login_success");
    assert.equal((bridge as any).jobs.size, 0);
    assert.equal(bridge.listenerCount("event"), 0);
  } finally { controller.abort(); await bridge.stop(); }
});

test("GPM already logged-in profiles finish without a launch hold event", async () => {
  const bridge = new ChatGptExtensionBridge({ portRange: [38680], persistNativeAuthState: false });
  const { items, accounts } = loginFixture(4);
  let releases = 0;
  bridge.releaseHold = () => { releases += 1; return true; };
  const startupUrls: string[] = [];
  const provider = {
    updateProfile: async (_id: string, body: Record<string, unknown>) => {
      startupUrls.push(String(body.startup_urls ?? ""));
      return { id: "unused", name: "unused" };
    },
    startProfile: async (profile: GpmCreatedItem["profile"]) => {
      const job = [...(bridge as any).jobs.values()].find((candidate: any) => candidate.profileName === profile.name) as { nonce: string };
      bridge.emit("event", { type: "result", nonce: job.nonce, state: "logged_in", status: "already_logged_in" });
      return { profile, openedByJob: true };
    }
  };
  try {
    const result = await loginCreatedGpmProfiles(provider as never, items, accounts, 1, false, new MemoryLogger() as never, undefined, {
      bridge, persistentBridge: true, inputTransport: "dom", startupBaseUrl: "https://chatgpt.com/"
    });
    assert.equal(result.success, 4);
    assert.equal(startupUrls.filter((url) => url === "https://chatgpt.com/").length, 4);
    assert.equal(startupUrls.filter((url) => url.includes("gla_job=")).length, 4);
    assert(startupUrls.filter((url) => url.includes("gla_job=")).every((url) => url.startsWith("https://chatgpt.com/?")));
    assert.equal(releases, 0);
    assert.equal((bridge as any).jobs.size, 0);
    assert.equal(bridge.listenerCount("event"), 0);
  } finally { await bridge.stop(); }
});

test("GPM timed-out start retains its exact nonce until helper terminal success without retry", async () => {
  const bridge = new ChatGptExtensionBridge({ portRange: [38673], persistNativeAuthState: false });
  const { items, accounts } = loginFixture();
  let calls = 0;
  let nonce = "";
  let complete = false;
  const provider = {
    updateProfile: async () => ({ id: "profile-0", name: "Profile 0" }),
    startProfile: async () => {
      calls += 1;
      nonce = [...(bridge as any).jobs.keys()][0];
      // A terminal event from another job cannot reconcile this launch.
      bridge.emit("event", { type: "result", nonce: "other-job", status: "login_success" });
      throw new GpmApiError("Start timed out", "timeout");
    }
  };
  try {
    const reconciled = once(bridge, "event");
    const running = loginCreatedGpmProfiles(provider as never, items, accounts, 16, false, new MemoryLogger() as never, undefined, { bridge, persistentBridge: true, startReconciliationTimeoutMs: 500 });
    void running.then(() => { complete = true; });
    await reconciled;
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(complete, false);
    assert.equal((bridge as any).jobs.has(nonce), true);
    bridge.emit("event", { type: "presence", nonce, state: "email_step" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(complete, false, "presence alone must not produce login success");
    bridge.emit("event", { type: "result", nonce, state: "logged_in", status: "login_success" });
    const result = await running;
    assert.equal(result.success, 1);
    assert.equal(calls, 1);
    assert.equal((bridge as any).jobs.size, 0);
    assert.equal(bridge.listenerCount("event"), 0);
  } finally { await bridge.stop(); }
});

test("GPM start timeout with only unrelated helper evidence fails at the bounded deadline and cleans up", async () => {
  const bridge = new ChatGptExtensionBridge({ portRange: [38674], persistNativeAuthState: false });
  const { items, accounts } = loginFixture();
  let calls = 0;
  const provider = {
    updateProfile: async () => ({ id: "profile-0", name: "Profile 0" }),
    startProfile: async () => {
      calls += 1;
      bridge.emit("event", { type: "presence", nonce: "other-job" });
      throw new GpmApiError("Start timed out", "timeout");
    }
  };
  try {
    const result = await loginCreatedGpmProfiles(provider as never, items, accounts, 1, false, new MemoryLogger() as never, undefined, { bridge, persistentBridge: true, startReconciliationTimeoutMs: 20 });
    assert.equal(result.failed, 1);
    assert.match(result.results[0]!.message!, /reconciliation deadline/);
    assert.equal(calls, 1);
    assert.equal((bridge as any).jobs.size, 0);
    assert.equal(bridge.listenerCount("event"), 0);
  } finally { await bridge.stop(); }
});

test("GPM start timeout accepts helper results already received before the API rejects", async () => {
  const bridge = new ChatGptExtensionBridge({ portRange: [38675], persistNativeAuthState: false });
  const { items, accounts } = loginFixture();
  const provider = {
    updateProfile: async () => ({ id: "profile-0", name: "Profile 0" }),
    startProfile: async () => {
      const nonce = [...(bridge as any).jobs.keys()][0];
      bridge.emit("event", { type: "result", nonce, state: "logged_in", status: "login_success" });
      throw new GpmApiError("Start timed out", "timeout");
    }
  };
  try {
    const result = await loginCreatedGpmProfiles(provider as never, items, accounts, 1, false, new MemoryLogger() as never, undefined, { bridge, persistentBridge: true });
    assert.equal(result.success, 1);
    assert.equal(bridge.listenerCount("event"), 0);
  } finally { await bridge.stop(); }
});

test("GPM caps a sixteen-profile batch at two launches and holds slots while reconciling", async () => {
  const bridge = new ChatGptExtensionBridge({ portRange: [38676], persistNativeAuthState: false });
  const { items, accounts } = loginFixture(16);
  const pending = new Map<string, string>();
  const launchedNonces: string[] = [];
  let calls = 0;
  let peak = 0;
  const provider = {
    updateProfile: async () => ({ id: "unused", name: "unused" }),
    startProfile: async (profile: GpmCreatedItem["profile"]) => {
      const job = [...(bridge as any).jobs.values()].find((candidate: any) => candidate.profileName === profile.name) as { nonce: string };
      pending.set(profile.profileId, job.nonce);
      calls += 1;
      peak = Math.max(peak, pending.size);
      throw new GpmApiError("Start timed out", "timeout");
    }
  };
  try {
    const running = loginCreatedGpmProfiles(provider as never, items, accounts, 16, false, new MemoryLogger() as never, undefined, { bridge, persistentBridge: true });
    for (let turn = 0; turn < 1_000 && (calls < 16 || pending.size); turn += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert(pending.size <= 2);
      if (calls === 2) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(calls, 2, "pending reconciliation must keep its launch slot");
      }
      for (const [id, nonce] of pending) {
        pending.delete(id);
        launchedNonces.push(nonce);
        bridge.emit("event", { type: "presence", nonce, state: "email_step" });
      }
    }
    assert.equal(calls, 16, "all profiles must launch while every terminal result is pending");
    assert.equal((bridge as any).jobs.size, 16);
    for (const nonce of launchedNonces) bridge.emit("event", { type: "result", nonce, state: "logged_in", status: "login_success" });
    const result = await running;
    assert.equal(result.success, 16);
    assert.equal(calls, 16);
    assert.equal(peak, 2);
    assert.equal((bridge as any).jobs.size, 0);
    assert.equal(bridge.listenerCount("event"), 0);
  } finally { await bridge.stop(); }
});

test("GPM Stop aborts timeout reconciliation and cleans all jobs and waiters without another launch", async () => {
  const bridge = new ChatGptExtensionBridge({ portRange: [38677], persistNativeAuthState: false });
  const { items, accounts } = loginFixture(3);
  const controller = new AbortController();
  let calls = 0;
  const logger = new MemoryLogger();
  const provider = {
    updateProfile: async () => ({ id: "unused", name: "unused" }),
    startProfile: async () => { calls += 1; throw new GpmApiError("Start timed out", "timeout"); }
  };
  try {
    const running = loginCreatedGpmProfiles(provider as never, items, accounts, 16, false, logger as never, controller.signal, { bridge, persistentBridge: true, loginUntilStopped: false });
    for (let turn = 0; turn < 1_000 && !logger.records.some((record) => (record as { action?: string }).action === "chatgpt:start_reconciling"); turn += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    assert(logger.records.some((record) => (record as { action?: string }).action === "chatgpt:start_reconciling"));
    controller.abort(new Error("test stop"));
    const result = await running;
    assert.equal(result.stopped, 3);
    assert.equal(calls, 2);
    assert.equal(result.results[2]!.attempts, 0, "queued profile must be stopped without dispatch or job registration");
    assert.equal((bridge as any).jobs.size, 0);
    assert.equal(bridge.listenerCount("event"), 0);
  } finally { await bridge.stop(); }
});

test("GPM retry after explicit stop waits only for observed ProfileInUse and preserves exact identity", async () => {
  const profile = { provider: "gpm" as const, instanceId: "a", profileId: "p-1", name: "Profile" };
  let calls = 0;
  let clock = 0;
  const provider = {
    async startProfile(candidate: typeof profile) {
      calls += 1;
      assert.equal(candidate, profile);
      if (calls < 3) throw new GpmApiError("GPM rejected /profiles/start/p-1: ProfileInUse", "business");
      return { profile: candidate, openedByJob: false };
    }
  };
  const result = await startGpmProfileAfterExplicitStop(provider, profile, undefined, undefined, {
    now: () => clock,
    sleep: async (ms) => { clock += ms; }
  });
  assert.equal(result.profile, profile);
  assert.equal(calls, 3);
  assert.equal(clock, 1_000);
});

test("GPM retry after explicit stop never retries other start failures and respects cancellation", async () => {
  const profile = { provider: "gpm" as const, instanceId: "a", profileId: "p-1", name: "Profile" };
  let calls = 0;
  const provider = { startProfile: async () => { calls += 1; throw new GpmApiError("GPM rejected /profiles/start/p-1: OtherFailure", "business"); } };
  await assert.rejects(startGpmProfileAfterExplicitStop(provider as never, profile), /OtherFailure/);
  assert.equal(calls, 1);

  const controller = new AbortController();
  controller.abort(new Error("test stop"));
  await assert.rejects(startGpmProfileAfterExplicitStop(provider as never, profile, controller.signal), /test stop/);
  assert.equal(calls, 1);
});
