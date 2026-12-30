import assert from "node:assert/strict";
import test from "node:test";
import type { JobEvent, RunningProfile, RunningProfilesSnapshot } from "../../../core/types.js";
import type { GpmConnectionInfo } from "../../../gpm/apiClient.js";

test("complete log path survives live-log eviction and resets for the next job", async () => {
  let listener!: (event: JobEvent) => void;
  Object.defineProperty(globalThis, "window", { configurable: true, value: { gologin: {
    onJobEvent: (next: (event: JobEvent) => void) => { listener = next; return () => undefined; }
  } } });
  const { useAppStore } = await import("./appStore.js");
  useAppStore.setState({ logs: [], profiles: {}, currentLogPath: undefined });
  const unbind = useAppStore.getState().bindJobEvents();
  try {
    listener({ type: "job", jobId: "log-job", command: "quick-create", status: "running" });
    listener({ type: "log", jobId: "log-job", record: {
      timestamp: new Date().toISOString(), command: "quick-create", action: "job:log-start", status: "started",
      details: { logPath: "C:/fixture/complete.jsonl" }
    } });
    for (let index = 0; index < 1201; index++) listener({ type: "log", jobId: "log-job", record: {
      timestamp: new Date().toISOString(), command: "quick-create", action: "fixture:progress", status: "success"
    } });
    assert.equal(useAppStore.getState().logs.length, 1200);
    assert.ok(!useAppStore.getState().logs.some(log => log.action === "job:log-start"));
    assert.equal(useAppStore.getState().currentLogPath, "C:/fixture/complete.jsonl");
    listener({ type: "job", jobId: "next-job", command: "quick-create", status: "running" });
    assert.equal(useAppStore.getState().currentLogPath, undefined);
  } finally { unbind(); useAppStore.setState({ logs: [], profiles: {}, jobStatus: "idle" }); }
});

test("running profile refresh skips overlapping calls and allows another refresh after success", async () => {
  const pending: Array<(snapshot: RunningProfilesSnapshot) => void> = [];
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { gologin: { getRunningProfiles: () => new Promise<RunningProfilesSnapshot>((resolve) => {
      pending.push(resolve);
    }) } }
  });
  const { useAppStore } = await import("./appStore.js");
  const profiles: RunningProfile[] = [{
    profile: "profile-1", country: null, status: "running", currentProxy: null,
    lastRotated: null, source: "row", proxyProvider: null
  }];
  useAppStore.setState({
    jobStatus: "idle", runningProfilesLoading: false, runningProfiles: [],
    runningProfilesUpdatedAt: undefined, error: undefined
  });

  const first = useAppStore.getState().refreshRunningProfiles();
  assert.equal(useAppStore.getState().runningProfilesLoading, true);
  await useAppStore.getState().refreshRunningProfiles();
  await useAppStore.getState().refreshRunningProfiles();
  assert.equal(pending.length, 1);
  assert.equal(useAppStore.getState().runningProfilesLoading, true);
  assert.equal(useAppStore.getState().runningProfilesUpdatedAt, undefined);

  pending[0]!({ profiles, blocked: false });
  await first;
  assert.deepEqual(useAppStore.getState().runningProfiles, profiles);
  assert.equal(useAppStore.getState().runningProfilesLoading, false);
  assert.equal(typeof useAppStore.getState().runningProfilesUpdatedAt, "number");

  const next = useAppStore.getState().refreshRunningProfiles();
  assert.equal(pending.length, 2);
  pending[1]!({ profiles: [], blocked: false });
  await next;
  assert.deepEqual(useAppStore.getState().runningProfiles, []);
  assert.equal(useAppStore.getState().runningProfilesLoading, false);
});

test("running profile refresh releases its guard after failure so a retry can succeed", async () => {
  const pending: Array<{ resolve: (snapshot: RunningProfilesSnapshot) => void; reject: (error: Error) => void }> = [];
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { gologin: { getRunningProfiles: () => new Promise<RunningProfilesSnapshot>((resolve, reject) => {
      pending.push({ resolve, reject });
    }) } }
  });
  const { useAppStore } = await import("./appStore.js");
  useAppStore.setState({
    jobStatus: "idle", runningProfilesLoading: false, runningProfiles: [],
    runningProfilesUpdatedAt: 123, error: undefined
  });

  const first = useAppStore.getState().refreshRunningProfiles();
  await useAppStore.getState().refreshRunningProfiles();
  assert.equal(pending.length, 1);
  pending[0]!.reject(new Error("refresh failed"));
  await first;
  assert.equal(useAppStore.getState().runningProfilesLoading, false);
  assert.equal(useAppStore.getState().error, "refresh failed");
  assert.equal(useAppStore.getState().runningProfilesUpdatedAt, 123);

  const retry = useAppStore.getState().refreshRunningProfiles();
  assert.equal(pending.length, 2);
  assert.equal(useAppStore.getState().runningProfilesLoading, true);
  assert.equal(useAppStore.getState().error, undefined);
  pending[1]!.resolve({ profiles: [], blocked: false });
  await retry;
  assert.equal(useAppStore.getState().runningProfilesLoading, false);
  assert.equal(useAppStore.getState().error, undefined);
});

test("running profile refresh preserves state when profiles are already loading", async () => {
  let calls = 0;
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { gologin: { getRunningProfiles: async () => { calls += 1; return { profiles: [], blocked: false }; } } }
  });
  const { useAppStore } = await import("./appStore.js");
  useAppStore.setState({
    jobStatus: "idle", runningProfilesLoading: true, runningProfilesUpdatedAt: 123, error: "existing error"
  });
  const before = useAppStore.getState();
  try {
    await useAppStore.getState().refreshRunningProfiles();
    assert.equal(calls, 0);
    assert.equal(useAppStore.getState(), before);
  } finally {
    useAppStore.setState({ runningProfilesLoading: false, error: undefined });
  }
});

test("proxy rotation cannot release a pending running-profile refresh guard", async () => {
  let refreshCalls = 0;
  let resolveRefresh!: (snapshot: RunningProfilesSnapshot) => void;
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { gologin: {
      getRunningProfiles: () => {
        refreshCalls += 1;
        return new Promise<RunningProfilesSnapshot>((resolve) => { resolveRefresh = resolve; });
      },
      rotateProxy: async () => { throw new Error("rotation failed"); }
    } }
  });
  const { useAppStore } = await import("./appStore.js");
  useAppStore.setState({ jobStatus: "idle", runningProfilesLoading: false, error: undefined });

  const pendingRefresh = useAppStore.getState().refreshRunningProfiles();
  assert.equal(refreshCalls, 1);
  await useAppStore.getState().rotateProxy({ profile: "profile-1", confirmRestart: true });
  assert.equal(useAppStore.getState().runningProfilesLoading, false);

  await useAppStore.getState().refreshRunningProfiles();
  assert.equal(refreshCalls, 1);

  resolveRefresh({ profiles: [], blocked: false });
  await pendingRefresh;
  assert.equal(useAppStore.getState().runningProfilesLoading, false);
});

test("running profile refresh preserves the last snapshot when GoLogin navigation is blocked", async () => {
  const existing: RunningProfile[] = [{
    profile: "profile-1", country: "US", status: "running", currentProxy: "127.0.0.1:***",
    lastRotated: null, source: "cache", proxyProvider: "novproxy"
  }];
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { gologin: { getRunningProfiles: async () => ({
      profiles: null,
      blocked: true,
      message: "GoLogin navigation is blocked by an open dialog."
    }) } }
  });
  const { useAppStore } = await import("./appStore.js");
  useAppStore.setState({
    jobStatus: "idle", runningProfilesLoading: false, runningProfiles: existing,
    runningProfilesUpdatedAt: 123, error: undefined
  });

  await useAppStore.getState().refreshRunningProfiles();

  assert.deepEqual(useAppStore.getState().runningProfiles, existing);
  assert.equal(useAppStore.getState().runningProfilesUpdatedAt, 123);
  assert.equal(useAppStore.getState().runningProfilesLoading, false);
  assert.equal(useAppStore.getState().error, "GoLogin navigation is blocked by an open dialog.");
});

test("GPM connection test clears stale readiness and ignores an older response", async () => {
  const pending: Array<{ port: number; resolve: (value: GpmConnectionInfo) => void }> = [];
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { gologin: { testGpm: (settings: { port: number }) => new Promise<GpmConnectionInfo>((resolve) => {
      pending.push({ port: settings.port, resolve });
    }) } }
  });
  const { useAppStore } = await import("./appStore.js");
  const info = (port: number): GpmConnectionInfo => ({
    apiVersion: "v3", port, sender: "GPMLogin", profiles: 1, groups: 0, groupOptions: [],
    chromiumVersions: [], helper: { installed: false, active: false }, checkedAt: new Date().toISOString()
  });
  useAppStore.setState({ gpmConnection: info(19995), gpmTesting: false, gpmTestError: undefined });
  const first = useAppStore.getState().testGpm({ apiVersion: "v3", port: 19995 });
  assert.equal(useAppStore.getState().gpmConnection, undefined);
  assert.equal(useAppStore.getState().gpmTesting, true);
  const second = useAppStore.getState().testGpm({ apiVersion: "v3", port: 19996 });
  pending[1]!.resolve(info(19996));
  assert.equal((await second)?.port, 19996);
  pending[0]!.resolve(info(19995));
  assert.equal(await first, undefined);
  assert.equal(useAppStore.getState().gpmConnection?.port, 19996);
  assert.equal(useAppStore.getState().gpmTestEndpoint?.port, 19996);
  assert.equal(useAppStore.getState().gpmTesting, false);
});

test("GPM pending profile is upgraded to its confirmed instance identity without a duplicate row", async () => {
  let listener: ((event: JobEvent) => void) | undefined;
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      gologin: {
        onJobEvent: (next: (event: JobEvent) => void) => {
          listener = next;
          return () => undefined;
        }
      }
    }
  });

  const { useAppStore } = await import("./appStore.js");
  useAppStore.setState((state) => ({
    profiles: {},
    logs: [],
    activeBrowserProvider: "gpm",
    settings: { ...state.settings, gpm: { ...state.settings.gpm, instanceId: "local-a" } }
  }));
  useAppStore.getState().bindJobEvents();
  assert.ok(listener);

  listener({
    type: "log",
    jobId: "job-1",
    record: {
      timestamp: new Date().toISOString(),
      command: "quick-create",
      action: "gpm:create:intent",
      status: "started",
      profile: "profile-001",
      details: { provider: "gpm", itemId: "job-1:1" }
    }
  });
  listener({ type: "profile", jobId: "job-1", profile: "profile-001", status: "creating", action: "gpm:create:intent" });
  listener({
    type: "log",
    jobId: "job-1",
    record: {
      timestamp: new Date().toISOString(),
      command: "quick-create",
      action: "create:complete",
      status: "success",
      profile: "profile-001",
      details: { provider: "gpm", instanceId: "local-a", profileId: "profile-id-1" }
    }
  });
  listener({ type: "profile", jobId: "job-1", profile: "profile-001", status: "success", action: "create:complete" });
  listener({
    type: "log",
    jobId: "job-1",
    record: {
      timestamp: new Date().toISOString(),
      command: "quick-create",
      action: "chatgpt:manual_action_required",
      status: "warning",
      profile: "profile-001",
      details: { provider: "gpm", profileId: "profile-id-1" }
    }
  });

  const rows = Object.values(useAppStore.getState().profiles);
  assert.equal(rows.length, 1);
  assert.deepEqual(
    { provider: rows[0]?.provider, instanceId: rows[0]?.instanceId, profileId: rows[0]?.profileId },
    { provider: "gpm", instanceId: "local-a", profileId: "profile-id-1" }
  );
});

test("same GPM profile ID from another instance remains a separate result row", async () => {
  let listener: ((event: JobEvent) => void) | undefined;
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { gologin: { onJobEvent: (next: (event: JobEvent) => void) => { listener = next; return () => undefined; } } }
  });
  const { useAppStore } = await import("./appStore.js");
  useAppStore.setState({
    logs: [],
    activeBrowserProvider: "gpm",
    profiles: {
      "gpm:local-a:shared-id": {
        name: "same-name",
        provider: "gpm",
        instanceId: "local-a",
        profileId: "shared-id",
        status: "success",
        action: "create:complete"
      }
    }
  });
  useAppStore.getState().bindJobEvents();
  assert.ok(listener);
  listener({
    type: "log",
    jobId: "job-2",
    record: {
      timestamp: new Date().toISOString(),
      command: "quick-create",
      action: "create:complete",
      status: "success",
      profile: "same-name",
      details: { provider: "gpm", instanceId: "local-b", profileId: "shared-id" }
    }
  });
  listener({ type: "profile", jobId: "job-2", profile: "same-name", status: "success", action: "create:complete" });
  const rows = Object.values(useAppStore.getState().profiles);
  assert.equal(rows.length, 2);
  assert.deepEqual(new Set(rows.map((row) => row.instanceId)), new Set(["local-a", "local-b"]));
});

test("GPM trial limit summary survives more than 1200 login progress logs", async () => {
  let listener: ((event: JobEvent) => void) | undefined;
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { gologin: { onJobEvent: (next: (event: JobEvent) => void) => { listener = next; return () => undefined; } } }
  });
  const { useAppStore } = await import("./appStore.js");
  useAppStore.setState({
    logs: [],
    activeBrowserProvider: "gpm",
    gpmCreateProgress: { created: 0, failed: 0, trialLimitReached: false }
  });
  useAppStore.getState().bindJobEvents();
  assert.ok(listener);
  for (let index = 0; index < 16; index += 1) {
    listener({
      type: "log", jobId: "trial-job",
      record: {
        timestamp: new Date().toISOString(), command: "quick-create", action: "create:complete",
        status: index < 3 ? "success" : "failed", profile: `profile-${index}`,
        message: index === 3 ? "GPM rejected create: Quá giới hạn profile của License dùng thử" : undefined,
        details: { provider: "gpm", ...(index > 3 ? { errorCode: "TrialProfileLimitReached", createDispatched: false } : {}) }
      }
    });
  }
  for (let index = 0; index < 1300; index += 1) {
    listener({
      type: "log", jobId: "trial-job",
      record: {
        timestamp: new Date().toISOString(), command: "quick-create", action: "chatgpt:chatgpt_tab_ready",
        status: "started", profile: "profile-0", details: { provider: "gpm" }
      }
    });
  }
  assert.equal(useAppStore.getState().logs.length, 1200);
  assert.equal(useAppStore.getState().logs.some((record) => record.action === "create:complete"), false);
  assert.deepEqual(useAppStore.getState().gpmCreateProgress, { created: 3, failed: 13, trialLimitReached: true });
});

test("registration uses its explicit browser provider as the active provider", async () => {
  let dispatchedProvider: string | undefined;
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      gologin: {
        runJob: async (request: { registration?: { profileCreation?: { browserProvider?: string } } }) => {
          dispatchedProvider = request.registration?.profileCreation?.browserProvider;
          return { command: "register-chatgpt", status: "success" };
        }
      }
    }
  });
  const { useAppStore } = await import("./appStore.js");
  useAppStore.setState({ jobStatus: "idle", activeBrowserProvider: undefined, profiles: {} });

  await useAppStore.getState().runJob("register-chatgpt", {
    registration: {
      profileCreation: { browserProvider: "gpm", proxyMode: "direct" },
      serviceCode: "chatgpt",
      password: "temporary-password",
      fullName: "Test User",
      birthdate: "2002-01-01",
      headless: false,
      domTimeoutMs: 1_000,
      otpTimeoutMs: 1_000,
      authTimeoutMs: 1_000,
      maxRetries: 0
    }
  });

  assert.equal(dispatchedProvider, "gpm");
  assert.equal(useAppStore.getState().activeBrowserProvider, "gpm");
});

test("committed settings survive failure of the follow-up status read", async t => {
  const { useAppStore } = await import("./appStore.js");
  const initial = useAppStore.getState();
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  t.after(() => {
    useAppStore.setState(initial, true);
    if (descriptor) Object.defineProperty(globalThis, "window", descriptor);
    else Reflect.deleteProperty(globalThis, "window");
  });
  const saved = { ...initial.settings, logFolder: "saved-folder" };
  Object.defineProperty(globalThis, "window", { configurable: true, value: { gologin: {
    saveSettings: async () => saved,
    getAutoArrangeStatus: async () => { throw Error("offline"); }
  } } });
  await initial.saveSettings(saved);
  assert.equal(useAppStore.getState().settings, saved);
  assert.match(useAppStore.getState().error ?? "", /Settings saved/);
});

for (const concurrent of [false, true]) {
  test("failed toggle reads back committed preference without replacing a newer save, concurrent=" + concurrent, async t => {
    const { useAppStore } = await import("./appStore.js");
    const initial = useAppStore.getState();
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
    t.after(() => {
      useAppStore.setState(initial, true);
      if (descriptor) Object.defineProperty(globalThis, "window", descriptor);
      else Reflect.deleteProperty(globalThis, "window");
    });
    const before = { ...initial.settings, autoArrangeEnabled: false };
    const committed = { ...before, autoArrangeEnabled: true };
    const newer = { ...before, logFolder: "newer" };
    useAppStore.setState({ settings: before, autoArrangeUpdating: false });
    let release!: () => void, entered!: () => void;
    const waiting = new Promise<void>(r => { entered = r; });
    const barrier = new Promise<void>(r => { release = r; });
    let reads = 0;
    Object.defineProperty(globalThis, "window", { configurable: true, value: { gologin: {
      setAutoArrangeEnabled: async () => { throw Error("publish"); },
      getSettings: async () => committed,
      saveSettings: async () => newer,
      getAutoArrangeStatus: async () => {
        const first = ++reads === 1;
        if (first) { entered(); await barrier; }
        return { ...initial.autoArrangeStatus, enabled: first };
      }
    } } });
    const pending = initial.setAutoArrangeEnabled(true);
    await waiting;
    if (concurrent) await initial.saveSettings(newer);
    release();
    await pending;
    const state = useAppStore.getState();
    assert.equal(state.autoArrangeUpdating, false);
    assert.equal(state.autoArrangeStatus.enabled, !concurrent);
    assert.deepEqual(state.settings, concurrent ? newer : committed);
    if (concurrent) assert.equal(state.error, undefined);
  });
}

test("failed settings publication refreshes persisted values without claiming success", async t => {
  const { useAppStore } = await import("./appStore.js");
  const initial = useAppStore.getState();
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  t.after(() => {
    useAppStore.setState(initial, true);
    if (descriptor) Object.defineProperty(globalThis, "window", descriptor);
    else Reflect.deleteProperty(globalThis, "window");
  });
  const saved = { ...initial.settings, logFolder: "persisted-after-failure", autoArrangeEnabled: true };
  const status = { ...initial.autoArrangeStatus, enabled: false };
  Object.defineProperty(globalThis, "window", { configurable: true, value: { gologin: {
    saveSettings: async () => { throw Error("publish failed"); },
    getSettings: async () => saved,
    getAutoArrangeStatus: async () => status
  } } });
  await assert.rejects(initial.saveSettings(saved), /publish failed/);
  assert.deepEqual(useAppStore.getState().settings, saved);
  assert.deepEqual(useAppStore.getState().autoArrangeStatus, status);
  assert.match(useAppStore.getState().error ?? "", /publish failed/);
});
