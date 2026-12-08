import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GpmApiClient, GpmApiError } from "./gpm/apiClient.js";
import { GpmProvider, gpmProviderInstanceId } from "./core/browserProviders/gpmProvider.js";

function response(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

test("legacy provider synchronizes the persisted helper before launch and reuses update readback", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gpm-provider-sync-"));
  const originalUserProfile = process.env.USERPROFILE;
  const source = join(directory, "helper");
  const target = join(directory, "profiles", "folder-a", "Default", "GPMSoft", "Extensions", "chatgpt-login-helper");
  let profileReads = 0;
  const bundle = async (path: string, worker: string) => {
    await mkdir(path, { recursive: true });
    await writeFile(join(path, "manifest.json"), JSON.stringify({ name: "ChatGPT Login Helper", version: "1.0.0", key: "same-identity" }));
    for (const name of [
      "input_diagnostic.js", "service_worker.js", "service_worker_20261008.js",
      "service_worker_20261008_dom_guard.js", "service_worker_20261012_formless_school_rebind.js",
      "service_worker_20261017_public_pointer_focus.js", "service_worker_20261017_click_pointer_focus.js",
      "service_worker_20261017_bootstrap_tab_ready.js", "service_worker_20261017_shared_click_lease.js",
      "service_worker_20261130_native_pipeline.js", "native_bridge_client.js", "trusted_input.js",
      "extension_adapter.js", "student_pdf_native_adapter.js", "student_workflow.js",
      "student_content.js", "student_observer.js", "student_popup.html", "student_popup.js", "README.md"
    ]) await writeFile(join(path, name), worker);
    await writeFile(join(path, "content.js"), 'const HELPER_VERSION = "test-build";');
  };
  try {
    process.env.USERPROFILE = directory;
    await mkdir(join(directory, "Documents", "GPMLogin"), { recursive: true });
    await writeFile(join(directory, "Documents", "GPMLogin", "setting.dat"), JSON.stringify({ ProfileSavePath: join(directory, "profiles") }));
    await bundle(source, "new-worker");
    await bundle(target, "old-worker");
    const client = new GpmApiClient({ apiVersion: "v3", fetcher: async input => {
      const path = new URL(String(input)).pathname;
      if (path.includes("/update/")) {
        assert.equal(await readFile(join(target, "service_worker.js"), "utf8"), "new-worker", "helper is ready even if binding response becomes ambiguous");
        return response({ success: true, data: null });
      }
      if (path.includes("/start/")) {
        assert.equal(await readFile(join(target, "service_worker.js"), "utf8"), "new-worker");
        return response({ success: true, data: { profile_id: "profile-a", remote_debugging_address: "127.0.0.1:53001" } });
      }
      profileReads++;
      return response({ success: true, data: { id: "profile-a", name: "Profile A", profile_path: "folder-a" } });
    } });
    const provider = new GpmProvider(client, "legacy", { helperExtensionPath: source });
    await provider.updateProfile("profile-a", { startup_urls: "https://chatgpt.com/" });
    await provider.startProfile({ provider: "gpm", instanceId: "legacy", profileId: "profile-a", name: "Profile A" });
    assert.equal(profileReads, 2, "start reuses the update readback instead of reading again");
  } finally {
    if (originalUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = originalUserProfile;
    await rm(directory, { recursive: true, force: true });
  }
});

test("GPM client paginates profiles and keeps provider instance identity", async () => {
  const calls: string[] = [];
  const fetcher: typeof fetch = async (input) => {
    const url = String(input);
    calls.push(url);
    const page = new URL(url).searchParams.get("page");
    return response({ success: true, sender: "GPM test", message: "OK", data: {
      current_page: Number(page), last_page: 2, total: 2,
      data: [{ id: page === "1" ? "gpm-a" : "gpm-b", name: page === "1" ? "Same" : "Other" }]
    } });
  };
  const client = new GpmApiClient({ fetcher });
  const provider = new GpmProvider(client, "store-a");
  const profiles = await provider.listProfiles();
  assert.deepEqual(profiles.map((profile) => profile.id), ["gpm-a", "gpm-b"]);
  assert.equal(calls.length, 2);
  await assert.rejects(
    provider.startProfile({ provider: "gpm", instanceId: "store-b", profileId: "gpm-a", name: "Same" }),
    /does not belong/
  );
});

test("GPM client rejects business errors, malformed data and non-loopback runtime endpoints", async () => {
  const business = new GpmApiClient({ fetcher: async () => response({ success: false, message: "license limit", data: null }) });
  await assert.rejects(business.getProfile("x"), (error: unknown) => error instanceof GpmApiError && error.code === "business");
  const malformed = new GpmApiClient({ fetcher: async () => response({ success: true, data: { name: "missing id" } }) });
  await assert.rejects(malformed.getProfile("x"), (error: unknown) => error instanceof GpmApiError && error.code === "contract");
  const remote = new GpmApiClient({ fetcher: async () => response({ success: true, data: { profile_id: "x", websocket_debugging_url: "ws://example.com/devtools" } }) });
  await assert.rejects(remote.startProfile("x"), /non-loopback/);
});

test("GPM profile schema accepts the observed null group and empty note", async () => {
  const client = new GpmApiClient({ fetcher: async () => response({ success: true, data: {
    id: "df6aa926-988f-47c9-aa68-6a7caf7f9dac", name: "profile-001", group_id: null,
    raw_proxy: "", note: "", browser: { name: "chrome", version: "151.0.7922.76" }
  } }) });
  const profile = await client.getProfile("df6aa926-988f-47c9-aa68-6a7caf7f9dac");
  assert.equal(profile.group_id, null);
});

test("GPM business diagnostics keep useful safe text and redact proxy/password material", async () => {
  const client = new GpmApiClient({ fetcher: async () => response({
    success: false,
    message: 'SQLite FOREIGN KEY constraint failed {"raw_proxy":"http://user:secret@127.0.0.1:8080","password":"top-secret"}',
    data: null
  }) });
  await assert.rejects(client.createProfile({ name: "x" }), (error: unknown) => {
    assert(error instanceof GpmApiError);
    assert.match(error.message, /FOREIGN KEY constraint failed/);
    assert.doesNotMatch(error.message, /user:secret|top-secret/);
    assert.match(error.message, /<redacted>/);
    return true;
  });
});

test("GPM create mutation is dispatched once and never retried by the client", async () => {
  let calls = 0;
  const client = new GpmApiClient({ fetcher: async () => {
    calls += 1;
    throw new Error("connection reset after submit");
  } });
  await assert.rejects(client.createProfile({ name: "One" }), /Cannot reach GPM/);
  assert.equal(calls, 1);
});

test("GPM start serializes exact window geometry and validates runtime identity", async () => {
  let requested = "";
  const client = new GpmApiClient({ fetcher: async (input) => {
    requested = String(input);
    return response({ success: true, data: { profile_id: "p-1", remote_debugging_port: 40444, websocket_debugging_url: "ws://127.0.0.1:40444/devtools/browser/a" } });
  } });
  await client.startProfile("p-1", undefined, { windowPosition: { x: -100, y: 20 }, windowSize: { width: 800, height: 600 }, windowScale: 1 });
  const url = new URL(requested);
  assert.equal(url.searchParams.get("window_pos"), "-100,20");
  assert.equal(url.searchParams.get("window_size"), "800,600");
  assert.equal(url.searchParams.get("window_scale"), "1");
});

test("GPM browser start has a longer deadline than ordinary API reads", async () => {
  const fetcher: typeof fetch = async (_input, init) => new Promise<Response>((resolve, reject) => {
    const timer = setTimeout(() => resolve(response({ success: true, data: {
      profile_id: "p-slow", remote_debugging_port: 40445
    } })), 1_100);
    init?.signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(init.signal?.reason ?? new Error("aborted"));
    }, { once: true });
  });
  const client = new GpmApiClient({ timeoutMs: 1_000, fetcher });
  const runtime = await client.startProfile("p-slow");
  assert.equal(runtime.profile_id, "p-slow");
});

test("GPM stop treats observed success false with message OK as already stopped only", async () => {
  const client = new GpmApiClient({ fetcher: async () => response({ success: false, message: "OK", data: null }) });
  await client.stopProfile("never-opened");
  await assert.rejects(client.createProfile({ name: "x" }), (error: unknown) => error instanceof GpmApiError && error.code === "business");
});

test("GPMLogin 4 client uses documented v3 pagination, detail, close and start contracts", async () => {
  const calls: string[] = [];
  const client = new GpmApiClient({ apiVersion: "v3", port: 19995, fetcher: async (input) => {
    const url = String(input);
    calls.push(url);
    const path = new URL(url).pathname;
    if (path.endsWith("/profiles")) return response({ success: true, data: [{ id: "legacy-1", name: "Legacy", raw_proxy: "", group_id: 1, note: null }], pagination: { total: 1, page: 1, page_size: 100, total_page: 1 }, message: "OK" });
    if (path.endsWith("/profiles/legacy-1")) return response({ success: true, data: { id: "legacy-1", name: "Legacy", raw_proxy: "", group_id: 1, note: null }, message: "OK" });
    if (path.endsWith("/profiles/start/legacy-1")) return response({ success: true, data: { success: false, profile_id: "legacy-1", remote_debugging_address: "127.0.0.1:53378", browser_location: "C:/gpm/chrome.exe", driver_path: "C:/gpm/gpmdriver.exe" }, message: "OK" });
    if (path.endsWith("/profiles/close/legacy-1")) return response({ success: true, message: "Closed" });
    throw new Error(`Unexpected ${url}`);
  } });
  assert.deepEqual((await client.listProfiles()).map((profile) => profile.id), ["legacy-1"]);
  assert.equal((await client.getProfile("legacy-1")).note, undefined);
  const runtime = await client.startProfile("legacy-1", undefined, { helperExtensionPath: "C:/operator helper", languageCode: "th-TH", windowScale: 0.8 });
  assert.equal(runtime.remote_debugging_port, 53378);
  await client.stopProfile("legacy-1");
  assert.match(calls[0]!, /per_page=100/);
  assert(calls.some((url) => new URL(url).pathname.endsWith("/profiles/legacy-1")));
  const start = new URL(calls.find((url) => url.includes("/profiles/start/"))!);
  assert.equal(start.searchParams.get("addination_args"), "--load-extension=\"C:/operator helper\" --lang=th-TH --accept-lang=th-TH,th");
  assert.equal(start.searchParams.get("win_scale"), "0.8");
  assert(calls.some((url) => new URL(url).pathname.endsWith("/profiles/close/legacy-1")));
});

test("GPMLogin 4 launch keeps Thai locale without a helper and preserves window geometry", async () => {
  let requested = "";
  const client = new GpmApiClient({ apiVersion: "v3", fetcher: async (input) => {
    requested = String(input);
    return response({ success: true, data: { profile_id: "thai-1", remote_debugging_address: "127.0.0.1:53379" }, message: "OK" });
  } });
  await client.startProfile("thai-1", undefined, {
    languageCode: "th-TH", windowPosition: { x: 10, y: 20 }, windowSize: { width: 900, height: 700 }
  });
  const url = new URL(requested);
  assert.equal(url.searchParams.get("addination_args"), "--lang=th-TH --accept-lang=th-TH,th");
  assert.equal(url.searchParams.get("win_pos"), "10,20");
  assert.equal(url.searchParams.get("win_size"), "900,700");
  const global = new GpmApiClient({ apiVersion: "v1", fetcher: async () => { throw new Error("must not call API"); } });
  await assert.rejects(global.startProfile("global-1", undefined, { languageCode: "th-TH" }), /legacy API v3/);
});

test("GPMLogin 4 inspection only calls documented profiles and groups endpoints", async () => {
  const paths: string[] = [];
  const client = new GpmApiClient({ apiVersion: "v3", port: 19995, fetcher: async (input) => {
    const url = new URL(String(input));
    paths.push(url.pathname);
    if (url.pathname.endsWith("/profiles")) return response({ success: true, data: [], pagination: { total: 0, page: 1, page_size: 50, total_page: 0 }, message: "OK" });
    if (url.pathname.endsWith("/groups")) return response({ success: true, data: [{ id: 1, name: "All" }], message: "OK" });
    throw new Error(`Unexpected ${url}`);
  } });
  const info = await client.inspectConnection();
  assert.equal(info.apiVersion, "v3");
  assert.equal(info.port, 19995);
  assert.equal(info.profiles, 0);
  assert.deepEqual(info.groupOptions, [{ id: "1", name: "All" }]);
  assert.deepEqual(paths.sort(), ["/api/v3/groups", "/api/v3/profiles"]);
  assert.deepEqual(info.helper, { installed: false, active: false });
});

test("GPM connection preflight retries temporary offline failures and reports the checked port", async () => {
  let calls = 0;
  const client = new GpmApiClient({ apiVersion: "v3", fetcher: async (input) => {
    calls += 1;
    if (calls <= 2) throw new Error("connection refused");
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/profiles")) return response({ success: true, data: [], pagination: { total: 0, page: 1, page_size: 1, total_page: 0 }, message: "OK" });
    return response({ success: true, data: [], message: "OK" });
  } });
  const info = await client.inspectConnectionWhenReady([0, 0]);
  assert.equal(info.port, 19995);
  assert.equal(calls, 4);
});

test("GPM connection preflight stops after bounded offline retries with actionable detail", async () => {
  let calls = 0;
  const client = new GpmApiClient({ apiVersion: "v3", fetcher: async () => {
    calls += 1;
    throw new Error("connection refused");
  } });
  await assert.rejects(client.inspectConnectionWhenReady([0, 0]), (error: unknown) => {
    assert(error instanceof GpmApiError);
    assert.equal(error.code, "offline");
    assert.match(error.message, /19995.*Local API|Local API.*19995/);
    return true;
  });
  assert.equal(calls, 6);
});

test("GPM connection preflight does not retry business or contract failures", async () => {
  for (const body of [{ success: false, message: "license limit", data: null }, { unexpected: true }]) {
    let calls = 0;
    const client = new GpmApiClient({ apiVersion: "v3", fetcher: async () => {
      calls += 1;
      return response(body);
    } });
    await assert.rejects(client.inspectConnectionWhenReady([0, 0]), GpmApiError);
    assert.equal(calls, 2);
  }
});

test("GPM provider identities isolate legacy v3 from existing Global v1 results", () => {
  assert.equal(gpmProviderInstanceId("v1", "gpm-local-default"), "gpm-local-default");
  assert.equal(gpmProviderInstanceId("v3", "gpm-local-default"), "legacy-v3:gpm-local-default");
});

test("GPMLogin 4 create and update dispatch once to documented mutation endpoints", async () => {
  const calls: Array<{ path: string; method: string; body?: Record<string, unknown> }> = [];
  const profile = { id: "legacy-1", name: "Legacy", raw_proxy: "", group_id: 1, note: null };
  const client = new GpmApiClient({ apiVersion: "v3", port: 19995, fetcher: async (input, init) => {
    const path = new URL(String(input)).pathname;
    calls.push({
      path,
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : undefined
    });
    if (path.endsWith("/profiles/create")) return response({ success: true, data: profile, message: "OK" });
    if (path.endsWith("/profiles/update/legacy-1")) return response({ success: true, data: {}, message: "OK" });
    if (path.endsWith("/profiles/legacy-1")) return response({ success: true, data: profile, message: "OK" });
    throw new Error(`Unexpected ${path}`);
  } });
  await client.createProfile({ profile_name: "Legacy", browser_version: "142.0.7444.163" });
  await client.updateProfile("legacy-1", { startup_urls: "https://chatgpt.com/" });
  assert.deepEqual(calls.map(({ path, method }) => ({ path, method })), [
    { path: "/api/v3/profiles/create", method: "POST" },
    { path: "/api/v3/profiles/update/legacy-1", method: "POST" },
    { path: "/api/v3/profiles/legacy-1", method: "GET" }
  ]);
  assert.equal(calls[0]?.body?.browser_version, "142.0.7444.163");
  assert.equal(calls[1]?.body?.startup_urls, "https://chatgpt.com/");
});

for (const apiVersion of ["v1", "v3"] as const) {
  test(`GPM ${apiVersion} deletion uses its GET contract and encodes the profile ID`, async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const controller = new AbortController();
    const client = new GpmApiClient({ apiVersion, fetcher: async (input, init) => {
      calls.push({ url: String(input), init });
      return response({ success: true, data: null, message: "OK" });
    } });
    const provider = new GpmProvider(client, "store-a");
    await provider.deleteProfile("profile /?#", controller.signal);
    assert.equal(calls.length, 1);
    // v1 hard deletion removes stored data rather than retaining a trash entry.
    // v3 query semantics have not been verified, so use the known legacy route.
    assert.equal(calls[0]?.url, `http://127.0.0.1:${apiVersion === "v1" ? 9495 : 19995}/api/${apiVersion}/profiles/delete/profile%20%2F%3F%23${apiVersion === "v1" ? "?mode=hard" : "?mode=2"}`);
    assert.equal(calls[0]?.init?.method, "GET");
    assert.equal(calls[0]?.init?.body, undefined);
    assert.equal(calls[0]?.init?.redirect, "error");
    controller.abort();
    assert.equal(calls[0]?.init?.signal?.aborted, true);
    await assert.rejects(provider.deleteProfile(" "), /profile ID is required/);
    assert.equal(calls.length, 1);
  });

  test(`GPM ${apiVersion} deletion propagates failures without retrying`, async () => {
    const failures: Array<{ fetcher: typeof fetch; code: GpmApiError["code"] }> = [
      { fetcher: async () => response({ success: false, message: "profile is running", data: null }), code: "business" },
      // The special already-stopped OK response must never hide deletion failure.
      { fetcher: async () => response({ success: false, message: "OK", data: null }), code: "business" },
      { fetcher: async () => response({}, 500), code: "business" },
      { fetcher: async () => response({ message: "missing success" }), code: "contract" },
      { fetcher: async () => new Response("invalid JSON"), code: "contract" },
      { fetcher: async () => { throw new Error("connection reset after deletion"); }, code: "offline" }
    ];
    for (const failure of failures) {
      let calls = 0;
      const client = new GpmApiClient({ apiVersion, fetcher: async (input, init) => {
        calls += 1;
        return failure.fetcher(input, init);
      } });
      await assert.rejects(client.deleteProfile("p-1"), (error: unknown) => error instanceof GpmApiError && error.code === failure.code);
      assert.equal(calls, 1);
    }
  });

  test(`GPM ${apiVersion} deletion honors the ordinary request deadline without retrying`, async () => {
    let calls = 0;
    const client = new GpmApiClient({ apiVersion, timeoutMs: 1_000, fetcher: async (_input, init) => {
      calls += 1;
      return new Promise<Response>((_resolve, reject) => {
        // Keep the test alive: AbortSignal.timeout's internal timer is unref'ed.
        const keepAlive = setTimeout(() => reject(new Error("deadline was not applied")), 2_000);
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(keepAlive);
          reject(init.signal?.reason);
        }, { once: true });
      });
    } });
    await assert.rejects(client.deleteProfile("p-1"), (error: unknown) => error instanceof GpmApiError && error.code === "timeout");
    assert.equal(calls, 1);
  });
}
