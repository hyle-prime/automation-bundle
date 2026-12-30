import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AutomationConfigSchema, BulkConfigSchema } from "./config/schema.js";
import { orderCountries, rememberCountry } from "./core/countries.js";
import { maskPastedProxy, parsePastedProxyLines } from "./core/pastedProxyParser.js";
import {
  QUICK_CREATE_AUTO_LOGIN_PROFILE_CREATION_POLICY,
  QUICK_CREATE_PROFILE_CREATION_POLICY,
  canStartTrialNoiProfile,
  isConfirmedQuickCreateProfileOutcome,
  loadChatGptAccountsForQuickCreate,
  prepareQuickCreateProfiles,
  quickCreateCompletionStatus,
  quickCreateChatGptStartupUrl,
  resolveQuickCreateProfileCreationPolicy,
  shouldRegisterQuickCreateFingerprintProfiles,
  type QuickCreateProxyDependencies
} from "./core/quickCreateService.js";
import {
  isConfirmedRegistrationProfileOutcome,
  REGISTRATION_PROFILE_CREATION_EXECUTION_POLICY,
  registrationBatchWindowColumns,
  registrationWindowKeyword,
  registrationQuickCreateOptions
} from "./core/chatgptRegistrationService.js";
import { resolveAvailableProxyStartingPort } from "./core/proxyPortReservationService.js";
import { DEFAULT_RUNTIME_SETTINGS } from "./core/types.js";
import { CREATION_ADVANCED_DEFAULTS, mergedAdvanced } from "./gologin/advancedSettings.js";
import { buildCountryProfileNames, buildQuickProfileNames } from "./gologin/profiles.js";

const reserveTestProxyPortRange: NonNullable<QuickCreateProxyDependencies["proxyPortRangeReserver"]> = async (options) => ({
  id: "test-port-reservation",
  provider: options.provider,
  purpose: options.purpose,
  startingPort: resolveAvailableProxyStartingPort(
    options.provider,
    options.configuredStartingPort,
    options.quantity
  ),
  quantity: options.quantity,
  createdAt: "2026-08-09T00:00:00.000Z"
});

const TEST_PROXY_PORT_DEPENDENCY = {
  proxyPortRangeReserver: reserveTestProxyPortRange,
  proxyPortRangeReleaser: async () => true
} as const;

test("quick profile names advance beyond the high watermark instead of reusing gaps", () => {
  assert.deepEqual(
    buildQuickProfileNames(
      ["profile-001", "profile-003", "PROFILE-004", "profile 5", "other"],
      4
    ),
    ["profile-005", "profile-006", "profile-007", "profile-008"]
  );
});

test("country profile names advance beyond the prefix high watermark instead of reusing gaps", () => {
  assert.deepEqual(
    buildCountryProfileNames(["US-001", "US-003", "FR-001", "us-004"], "US", 3),
    ["US-005", "US-006", "US-007"]
  );
  assert.deepEqual(buildCountryProfileNames(["FR-001"], "FR", 2), ["FR-002", "FR-003"]);
});

test("Quick Create includes persistent creation-ledger names before allocating a batch", async () => {
  const source = await readFile(join(process.cwd(), "src", "core", "quickCreateService.ts"), "utf8");
  assert.match(source, /const ledgerNames = await readProfileCreationNames\(\)/);
  assert.match(source, /new Set\(\[\.\.\.visibleNames, \.\.\.ledgerNames\]\)/);
});

test("config schemas reject duplicate profile and bulk names case-insensitively", () => {
  assert.throws(() => AutomationConfigSchema.parse({
    profiles: [{ name: "Profile A" }, { name: "profile a" }]
  }), /Duplicate profile name/);
  assert.throws(() => BulkConfigSchema.parse({
    profiles: ["Profile A", "profile a"],
    actions: { updateFingerprint: true }
  }), /Duplicate bulk target/);
});

test("recently used countries appear before popular and alphabetical countries", () => {
  const remembered = rememberCountry(["VN"], "US");
  assert.deepEqual(remembered.slice(0, 2), ["US", "VN"]);
  const ordered = orderCountries(remembered);
  assert.deepEqual(ordered.slice(0, 2).map((country) => country.code), ["US", "VN"]);
  assert.ok(ordered.findIndex((country) => country.code === "GB") > 1);
});

test("legacy profile creation preserves configured advanced values", () => {
  const profile = AutomationConfigSchema.parse({
    profiles: [{
      name: "profile-001",
      advanced: {
        canvas: "off",
        clientRects: "off",
        webglImage: "off",
        webrtc: "real"
      }
    }]
  }).profiles[0]!;

  const advanced = mergedAdvanced(profile);
  assert.equal(advanced.canvas, "off");
  assert.equal(advanced.clientRects, "off");
  assert.equal(advanced.webglImage, "off");
  assert.equal(advanced.webrtc, "real");
});

test("quick creation baseline remains fixed", () => {
  assert.deepEqual(CREATION_ADVANCED_DEFAULTS, {
    canvas: "noise",
    clientRects: "noise",
    webglImage: "noise",
    webrtc: "off"
  });
});

test("Quick Create disables exact-row confirmation and fingerprint identity lookup", () => {
  assert.deepEqual(QUICK_CREATE_PROFILE_CREATION_POLICY, {
    deferConfirmationUntilBatchEnd: false,
    skipRowConfirmation: true,
    reconciliationTimeoutMs: 0,
    freshNamesPrevalidatedAtBatchStart: false
  });
  assert.equal(shouldRegisterQuickCreateFingerprintProfiles(), false);
});

test("Quick Create auto-login goes directly from accepted Create to Run dispatch", () => {
  assert.deepEqual(QUICK_CREATE_AUTO_LOGIN_PROFILE_CREATION_POLICY, {
    deferConfirmationUntilBatchEnd: false,
    skipRowConfirmation: true,
    reconciliationTimeoutMs: 0,
    freshNamesPrevalidatedAtBatchStart: true
  });
  assert.deepEqual(resolveQuickCreateProfileCreationPolicy(true), QUICK_CREATE_AUTO_LOGIN_PROFILE_CREATION_POLICY);
  assert.deepEqual(resolveQuickCreateProfileCreationPolicy(false), QUICK_CREATE_PROFILE_CREATION_POLICY);
});

test("Quick Create auto-login cannot opt back into a separate confirmation pass", () => {
  assert.deepEqual(resolveQuickCreateProfileCreationPolicy(true, {
    deferConfirmationUntilBatchEnd: false,
    skipRowConfirmation: true,
    reconciliationTimeoutMs: 9_000,
    freshNamesPrevalidatedAtBatchStart: false
  }), {
    deferConfirmationUntilBatchEnd: false,
    skipRowConfirmation: true,
    reconciliationTimeoutMs: 9_000,
    freshNamesPrevalidatedAtBatchStart: true
  });
});

test("Quick Create auto-login accepts skipped confirmation for exact Run-time lookup", () => {
  assert.equal(isConfirmedQuickCreateProfileOutcome({
    status: "success",
    rowConfirmed: false
  }), false);
  assert.equal(isConfirmedQuickCreateProfileOutcome({
    status: "success",
    rowConfirmed: false,
    confirmationSkipped: true
  }), true);
  assert.equal(isConfirmedQuickCreateProfileOutcome({
    status: "success",
    rowConfirmed: true,
    confirmedProfileId: "not-an-id"
  }), false);
  assert.equal(isConfirmedQuickCreateProfileOutcome({
    status: "success",
    rowConfirmed: true,
    confirmedProfileId: "0123456789abcdef01234567",
    settingsVerified: "success"
  }), true);
  assert.equal(isConfirmedQuickCreateProfileOutcome({ status: "success", rowConfirmed: true,
    confirmedProfileId: "0123456789abcdef01234567", settingsVerified: "failed" }), true);
  assert.equal(isConfirmedQuickCreateProfileOutcome({ status: "unknown", confirmationSkipped: true }), false);
});

test("Auto Create Nối can start from exact row evidence without settings readback", () => {
  const outcome = {
    status: "success" as const,
    rowConfirmed: true,
    confirmedProfileId: "0123456789abcdef01234567"
  };
  assert.equal(canStartTrialNoiProfile(outcome), false);
  assert.equal(canStartTrialNoiProfile(outcome, false), true);
});

test("Quick Create passes a known ID and lets exact Run dispatch resolve a skipped one", async () => {
  const quickCreateSource = await readFile(join(process.cwd(), "src", "core", "quickCreateService.ts"), "utf8");
  const loginBatchSource = await readFile(join(process.cwd(), "src", "core", "chatgptLoginBatchService.ts"), "utf8");
  assert.match(quickCreateSource, /profileId: outcome\.confirmedProfileId/);
  assert.match(loginBatchSource, /expectedProfileId: pair\.profile\.profileId/);
  assert.match(quickCreateSource, /skipSettingsReadback/);
  assert.match(quickCreateSource, /requireSettingsReadback: !skipSettingsReadback/);
  assert.match(quickCreateSource, /requiredSettingsReadback: false/);
  assert.doesNotMatch(quickCreateSource, /requireSettingsReadback: true/);
});

test("six created profiles with mixed ChatGPT login results stay partial", () => {
  const creation = { success: 6, failed: 0, unknown: 0 };
  const login = {
    status: "partial" as const,
    success: 1,
    failed: 4,
    manualActionRequired: 1
  };
  assert.equal(quickCreateCompletionStatus(creation, login), "partial");
  assert.equal(creation.success, 6);
});

test("optional skipped fingerprint verification does not downgrade a successful login batch", () => {
  const creation = { success: 6, failed: 0, unknown: 0 };
  const login = { status: "success" as const };
  assert.equal(quickCreateCompletionStatus(creation, login, false, "unknown"), "partial");
  assert.equal(quickCreateCompletionStatus(creation, login, false, "unknown", false), "success");
  assert.equal(quickCreateCompletionStatus(creation, login, false, "failed", false), "failed");
  assert.equal(quickCreateCompletionStatus(creation, login, false, "partial", false), "partial");
  assert.equal(quickCreateCompletionStatus(creation, { status: "partial" }, false, "unknown", false), "partial");
  assert.equal(quickCreateCompletionStatus({ ...creation, unknown: 1 }, login, false, "unknown", false), "partial");
  assert.equal(quickCreateCompletionStatus(creation, login, true, "unknown", false), "stopped");
});

test("quick create without proxy still builds direct profiles", async () => {
  const prepared = await prepareQuickCreateProfiles(
    ["profile-001"],
    1,
    DEFAULT_RUNTIME_SETTINGS,
    { proxyMode: "direct" }
  );
  assert.deepEqual(prepared.names, ["profile-002"]);
  assert.equal(prepared.profiles[0]?.proxy, undefined);
});

test("registration profile creation defaults to one Quick Create profile without auto-login", () => {
  assert.deepEqual(registrationQuickCreateOptions({ browserProvider: "gologin", proxyMode: "direct" }), {
    proxyMode: "direct",
    country: undefined,
    pastedProxyText: undefined,
    chatGptAutoLogin: {
      enabled: false,
      accountsText: "",
      maxParallelLogin: 1,
      allowAccountReuse: false,
      autoArrangeProfileWindows: false
    }
  });
  assert.deepEqual(
    registrationQuickCreateOptions({ browserProvider: "gologin", proxyMode: "cliproxy", country: " US " }),
    {
      proxyMode: "cliproxy",
      country: "US",
      pastedProxyText: undefined,
      chatGptAutoLogin: {
        enabled: false,
        accountsText: "",
        maxParallelLogin: 1,
        allowAccountReuse: false,
        autoArrangeProfileWindows: false
      }
    }
  );
  assert.deepEqual(
    registrationQuickCreateOptions({ browserProvider: "gpm", proxyMode: "direct", gpmProfile: { os: "macos" } }),
    {
      gpmProfile: { os: "macos" },
      proxyMode: "direct",
      country: undefined,
      pastedProxyText: undefined,
      chatGptAutoLogin: {
        enabled: false,
        accountsText: "",
        maxParallelLogin: 1,
        allowAccountReuse: false,
        autoArrangeProfileWindows: false
      }
    }
  );
});

test("registration profile creation requires an exact confirmed GoLogin identity", () => {
  assert.deepEqual(REGISTRATION_PROFILE_CREATION_EXECUTION_POLICY, {
    profileCreation: {
      deferConfirmationUntilBatchEnd: true,
      skipRowConfirmation: false,
      reconciliationTimeoutMs: 3_000,
      freshNamesPrevalidatedAtBatchStart: true
    },
    registerFingerprintProfiles: false
  });
  assert.equal(isConfirmedRegistrationProfileOutcome({
    status: "success",
    rowConfirmed: false,
    confirmationSkipped: true
  }), false);
  assert.equal(isConfirmedRegistrationProfileOutcome({
    status: "success",
    rowConfirmed: true,
    confirmedProfileId: "0123456789abcdef01234567"
  }), true);
});

test("registration batch window policy uses fixed 3 or 4 column layouts", () => {
  assert.equal(registrationBatchWindowColumns(1), 3);
  assert.equal(registrationBatchWindowColumns(9), 3);
  assert.equal(registrationBatchWindowColumns(10), 4);
  assert.equal(registrationWindowKeyword(["US-001", "US-002", "US-003"]), "US-");
  assert.equal(registrationWindowKeyword(["profile-001", "profile-002"]), "profile-");
  assert.equal(registrationWindowKeyword(["US-001", "TH-001"]), "profile");
});

test("registration batch can assign one Start URL per created profile", async () => {
  const source = await readFile(join(process.cwd(), "src", "core", "quickCreateService.ts"), "utf8");
  assert.match(source, /registrationStartupUrls\?: string\[\]/);
  assert.match(source, /Registration Start URL count must match the number of profiles/);
  assert.match(source, /for \(const \[index, rawUrl\] of registrationStartupUrls\.entries\(\)\)/);
  assert.match(source, /prepared\.profiles\[index\]!\.advanced = \{/);
});

test("registration batch prepares every bridge runtime and starts every profile before worker processing", async () => {
  const source = await readFile(join(
    process.cwd(),
    "src",
    "core",
    "chatgptRegistrationService.ts"
  ), "utf8");
  const profilesReadyIndex = source.indexOf('action: "registration:batch-profiles-ready"');
  const runtimePreparationIndex = source.indexOf("const preparedWithRuntime:");
  const startBarrierIndex = source.indexOf("const startResults = await Promise.allSettled");
  const startBarrierCompleteIndex = source.indexOf('action: "registration:batch-start-barrier-complete"');
  const workerPoolIndex = source.indexOf("const workerResults = await runWorkerPool", startBarrierIndex);
  assert.ok(profilesReadyIndex >= 0);
  assert.ok(runtimePreparationIndex > profilesReadyIndex);
  assert.ok(startBarrierIndex > runtimePreparationIndex);
  assert.ok(startBarrierCompleteIndex > startBarrierIndex);
  assert.ok(workerPoolIndex > startBarrierCompleteIndex);
  const workerPoolBlock = source.slice(workerPoolIndex, source.indexOf("for (const result of workerResults)", workerPoolIndex));
  assert.doesNotMatch(workerPoolBlock, /startProfileRun:/);
  assert.match(workerPoolBlock, /runtime: item\.runtime/);
  assert.doesNotMatch(source, /stopOwnedVerifiedProfile/);
  assert.match(source, /action: "registration:profile-left-open"/);
});

test("pasted proxy parser supports protocol host port auth and label", () => {
  const proxies = parsePastedProxyLines("socks5://103.49.62.194:556:proxy-user:proxy-pass:TH62");
  assert.equal(proxies.length, 1);
  assert.equal(proxies[0]?.type, "socks5");
  assert.equal(proxies[0]?.host, "103.49.62.194");
  assert.equal(proxies[0]?.port, 556);
  assert.equal(proxies[0]?.username, "proxy-user");
  assert.equal(proxies[0]?.password, "proxy-pass");
  assert.equal(proxies[0]?.label, "TH62");
  assert.equal(maskPastedProxy(proxies[0]), "socks5://103.49.62.194:556:***:***:TH62");
});

test("quick create with pasted proxies builds proxied profiles without NovProxy", async () => {
  const prepared = await prepareQuickCreateProfiles(
    ["profile-001"],
    1,
    DEFAULT_RUNTIME_SETTINGS,
    { proxyMode: "pasted", pastedProxyText: "socks5://103.49.62.194:556:proxy-user:proxy-pass:TH62" }
  );
  assert.deepEqual(prepared.names, ["profile-002"]);
  assert.equal(prepared.proxySource, "pasted");
  assert.equal(prepared.profiles[0]?.proxy?.type, "socks5");
  assert.equal(prepared.profiles[0]?.proxy?.host, "103.49.62.194");
  assert.equal(prepared.profiles[0]?.proxy?.port, 556);
  assert.equal(prepared.profiles[0]?.proxy?.username, "proxy-user");
  assert.equal(prepared.profiles[0]?.proxy?.password, "proxy-pass");
  assert.deepEqual(prepared.proxyPreviews, ["socks5://103.49.62.194:556:***:***:TH62"]);
});

test("quick create maps three pasted proxies to three profiles in input order", async () => {
  const prepared = await prepareQuickCreateProfiles(
    [],
    3,
    DEFAULT_RUNTIME_SETTINGS,
    {
      proxyMode: "pasted",
      pastedProxyText: [
        "socks5://proxy-1.test:4401:user-1:password-1:canary-1",
        "socks5://proxy-2.test:4402:user-2:password-2:canary-2",
        "socks5://proxy-3.test:4403:user-3:password-3:canary-3"
      ].join("\n")
    }
  );

  assert.deepEqual(prepared.names, ["profile-001", "profile-002", "profile-003"]);
  assert.deepEqual(
    prepared.profiles.map((profile) => ({
      host: profile.proxy?.host,
      port: profile.proxy?.port
    })),
    [
      { host: "proxy-1.test", port: 4401 },
      { host: "proxy-2.test", port: 4402 },
      { host: "proxy-3.test", port: 4403 }
    ]
  );
  assert.deepEqual(prepared.proxyPreviews, [
    "socks5://proxy-1.test:4401:***:***:canary-1",
    "socks5://proxy-2.test:4402:***:***:canary-2",
    "socks5://proxy-3.test:4403:***:***:canary-3"
  ]);
});

test("quick create with pasted proxies rejects insufficient lines before create config exists", async () => {
  await assert.rejects(
    () => prepareQuickCreateProfiles(
      [],
      2,
      DEFAULT_RUNTIME_SETTINGS,
      { proxyMode: "pasted", pastedProxyText: "socks5://103.49.62.194:556:proxy-user:proxy-pass:TH62" }
    ),
    /Paste at least 2 valid proxy line/
  );
});

test("quick create NovProxy fails when API key is missing", async () => {
  await assert.rejects(
    () => prepareQuickCreateProfiles(
      [],
      1,
      { ...DEFAULT_RUNTIME_SETTINGS, novProxy: { ...DEFAULT_RUNTIME_SETTINGS.novProxy, apiKey: undefined } },
      { proxyMode: "novproxy", country: "US" },
      undefined,
      {
        ...TEST_PROXY_PORT_DEPENDENCY,
        novProxyFetcher: async () => [],
        novProxyKeyResolver: async () => ({ source: "none" })
      }
    ),
    /API key/
  );
});

test("quick create NovProxy aborts during preparation if proxy fetch fails", async () => {
  await assert.rejects(
    () => prepareQuickCreateProfiles(
      [],
      1,
      { ...DEFAULT_RUNTIME_SETTINGS, novProxy: { ...DEFAULT_RUNTIME_SETTINGS.novProxy, apiKey: "test-key" } },
      { proxyMode: "novproxy", country: "US" },
      undefined,
      {
        ...TEST_PROXY_PORT_DEPENDENCY,
        novProxyFetcher: async () => {
          throw new Error("fetch failed");
        }
      }
    ),
    /fetch failed/
  );
});

test("quick create NovProxy rejects insufficient proxy allocation before create config exists", async () => {
  await assert.rejects(
    () => prepareQuickCreateProfiles(
      [],
      2,
      { ...DEFAULT_RUNTIME_SETTINGS, novProxy: { ...DEFAULT_RUNTIME_SETTINGS.novProxy, apiKey: "test-key" } },
      { proxyMode: "novproxy", country: "US" },
      undefined,
      {
        ...TEST_PROXY_PORT_DEPENDENCY,
        novProxyFetcher: async () => [{ host: "1.2.3.4", port: 443, username: "user", password: "secret" }]
      }
    ),
    /returned 1 proxies/
  );
});

test("quick create shifts a NovProxy batch away from blocked port 445 in one fetch", async () => {
  const requestedPorts: number[] = [];
  const prepared = await prepareQuickCreateProfiles(
    [],
    3,
    { ...DEFAULT_RUNTIME_SETTINGS, novProxy: { ...DEFAULT_RUNTIME_SETTINGS.novProxy, apiKey: "test-key" } },
    { proxyMode: "novproxy", country: "US" },
    undefined,
    {
      ...TEST_PROXY_PORT_DEPENDENCY,
      novProxyFetcher: async (options) => {
        requestedPorts.push(options.port);
        return [446, 447, 448].map((port) => ({
          host: "host.test",
          port,
          username: `user-${port}`,
          password: "secret"
        }));
      },
      novProxyKeyResolver: async () => ({ source: "settings", key: "test-key" })
    }
  );

  assert.deepEqual(requestedPorts, [446]);
  assert.deepEqual(prepared.profiles.map((profile) => profile.proxy?.port), [446, 447, 448]);
});

test("quick create uses a reserved NovProxy range instead of rebinding cached gateway ports", async () => {
  const requestedPorts: number[] = [];
  const prepared = await prepareQuickCreateProfiles(
    [],
    12,
    { ...DEFAULT_RUNTIME_SETTINGS, novProxy: { ...DEFAULT_RUNTIME_SETTINGS.novProxy, apiKey: "test-key" } },
    { proxyMode: "novproxy", country: "TH" },
    undefined,
    {
      ...TEST_PROXY_PORT_DEPENDENCY,
      proxyPortRangeReserver: async (options) => ({
        id: "reserved-after-cache",
        provider: options.provider,
        purpose: options.purpose,
        startingPort: 458,
        quantity: options.quantity,
        createdAt: "2026-08-09T00:00:00.000Z"
      }),
      novProxyFetcher: async (options) => {
        requestedPorts.push(options.port);
        return Array.from({ length: 12 }, (_, index) => ({
          host: "host.test",
          port: 458 + index,
          username: `user-${index + 1}`,
          password: "secret"
        }));
      },
      novProxyKeyResolver: async () => ({ source: "settings", key: "test-key" })
    }
  );

  assert.deepEqual(requestedPorts, [458]);
  assert.deepEqual(
    prepared.profiles.map((profile) => profile.proxy?.port),
    Array.from({ length: 12 }, (_, index) => 458 + index)
  );
});

test("quick create Cliproxy fails when its dedicated API key is missing", async () => {
  await assert.rejects(
    () => prepareQuickCreateProfiles(
      [],
      1,
      DEFAULT_RUNTIME_SETTINGS,
      { proxyMode: "cliproxy", country: "US" },
      undefined,
      {
        ...TEST_PROXY_PORT_DEPENDENCY,
        cliproxyFetcher: async () => [],
        cliproxyKeyResolver: async () => ({ source: "none" })
      }
    ),
    /Cliproxy API key/
  );
});

test("quick create Cliproxy allocates one batch and maps SOCKS5 proxies in order", async () => {
  const requests: Array<{ country: string; port: number; num: number }> = [];
  const prepared = await prepareQuickCreateProfiles(
    ["US-001"],
    2,
    DEFAULT_RUNTIME_SETTINGS,
    { proxyMode: "cliproxy", country: "US" },
    undefined,
    {
      ...TEST_PROXY_PORT_DEPENDENCY,
      cliproxyFetcher: async (options) => {
        requests.push({ country: options.country, port: options.port, num: options.num });
        return [443, 444].map((port, index) => ({
          host: `clip-${index + 1}.test`,
          port,
          username: `user-${index + 1}`,
          password: `secret-${index + 1}`
        }));
      },
      cliproxyKeyResolver: async () => ({ source: "settings", key: "clip-key" })
    }
  );

  assert.deepEqual(requests, [{ country: "US", port: 443, num: 2 }]);
  assert.deepEqual(prepared.names, ["US-002", "US-003"]);
  assert.equal(prepared.proxySource, "cliproxy");
  assert.deepEqual(prepared.profiles.map((profile) => profile.proxy), [
    { type: "socks5", host: "clip-1.test", port: 443, username: "user-1", password: "secret-1" },
    { type: "socks5", host: "clip-2.test", port: 444, username: "user-2", password: "secret-2" }
  ]);
  assert.deepEqual(prepared.proxyPreviews, [
    "clip-1.test:443:user-1:***",
    "clip-2.test:444:user-2:***"
  ]);
});

test("quick create Cliproxy rejects an insufficient batch before profile config creation", async () => {
  const releasedReservations: string[] = [];
  await assert.rejects(
    () => prepareQuickCreateProfiles(
      [],
      2,
      DEFAULT_RUNTIME_SETTINGS,
      { proxyMode: "cliproxy", country: "US" },
      undefined,
      {
        ...TEST_PROXY_PORT_DEPENDENCY,
        proxyPortRangeReleaser: async (reservationId) => {
          releasedReservations.push(reservationId);
          return true;
        },
        cliproxyFetcher: async () => [{ host: "clip.test", port: 443, username: "user", password: "secret" }],
        cliproxyKeyResolver: async () => ({ source: "settings", key: "clip-key" })
      }
    ),
    /Cliproxy returned 1 proxies/
  );
  assert.deepEqual(releasedReservations, ["test-port-reservation"]);
});

test("quick create mixed mode fetches one batch per provider and maps providers in order", async () => {
  const novRequests: Array<{ country: string; port: number; num: number }> = [];
  const cliproxyRequests: Array<{ country: string; port: number; num: number }> = [];
  const settings = {
    ...DEFAULT_RUNTIME_SETTINGS,
    novProxy: { ...DEFAULT_RUNTIME_SETTINGS.novProxy, protocol: "http" as const }
  };
  const prepared = await prepareQuickCreateProfiles(
    ["US-001"],
    5,
    settings,
    {
      proxyMode: "mixed",
      country: "US",
      proxyDistribution: { novproxy: 2, cliproxy: 3 }
    },
    undefined,
    {
      ...TEST_PROXY_PORT_DEPENDENCY,
      novProxyKeyResolver: async () => ({ source: "settings", key: "nov-key" }),
      cliproxyKeyResolver: async () => ({ source: "settings", key: "clip-key" }),
      novProxyFetcher: async (options) => {
        novRequests.push({ country: options.country, port: options.port, num: options.num });
        return [443, 444].map((port, index) => ({
          host: `nov-${index + 1}.test`,
          port,
          username: `nov-user-${index + 1}`,
          password: `nov-secret-${index + 1}`
        }));
      },
      cliproxyFetcher: async (options) => {
        cliproxyRequests.push({ country: options.country, port: options.port, num: options.num });
        return [446, 447, 448].map((port, index) => ({
          host: `clip-${index + 1}.test`,
          port,
          username: `clip-user-${index + 1}`,
          password: `clip-secret-${index + 1}`
        }));
      }
    }
  );

  assert.deepEqual(novRequests, [{ country: "US", port: 443, num: 2 }]);
  assert.deepEqual(cliproxyRequests, [{ country: "US", port: 446, num: 3 }]);
  assert.deepEqual(prepared.names, ["US-002", "US-003", "US-004", "US-005", "US-006"]);
  assert.equal(prepared.proxySource, "mixed");
  assert.deepEqual(prepared.proxySources, ["novproxy", "novproxy", "cliproxy", "cliproxy", "cliproxy"]);
  assert.deepEqual(prepared.profiles.map((profile) => profile.proxy?.type), [
    "http",
    "http",
    "socks5",
    "socks5",
    "socks5"
  ]);
  assert.deepEqual(prepared.profiles.map((profile) => profile.proxy?.host), [
    "nov-1.test",
    "nov-2.test",
    "clip-1.test",
    "clip-2.test",
    "clip-3.test"
  ]);
});

test("quick create mixed mode rejects an invalid distribution before resolving keys", async () => {
  let keyResolutionCount = 0;
  await assert.rejects(
    () => prepareQuickCreateProfiles(
      [],
      5,
      DEFAULT_RUNTIME_SETTINGS,
      {
        proxyMode: "mixed",
        country: "US",
        proxyDistribution: { novproxy: 2, cliproxy: 2 }
      },
      undefined,
      {
        ...TEST_PROXY_PORT_DEPENDENCY,
        novProxyKeyResolver: async () => {
          keyResolutionCount += 1;
          return { source: "settings", key: "nov-key" };
        },
        cliproxyKeyResolver: async () => {
          keyResolutionCount += 1;
          return { source: "settings", key: "clip-key" };
        }
      }
    ),
    /must total 5/
  );
  assert.equal(keyResolutionCount, 0);
});

test("quick create mixed mode validates both keys before fetching either provider", async () => {
  let fetchCount = 0;
  await assert.rejects(
    () => prepareQuickCreateProfiles(
      [],
      2,
      DEFAULT_RUNTIME_SETTINGS,
      {
        proxyMode: "mixed",
        country: "US",
        proxyDistribution: { novproxy: 1, cliproxy: 1 }
      },
      undefined,
      {
        ...TEST_PROXY_PORT_DEPENDENCY,
        novProxyKeyResolver: async () => ({ source: "settings", key: "nov-key" }),
        cliproxyKeyResolver: async () => ({ source: "none" }),
        novProxyFetcher: async () => {
          fetchCount += 1;
          return [];
        },
        cliproxyFetcher: async () => {
          fetchCount += 1;
          return [];
        }
      }
    ),
    /Cliproxy API key/
  );
  assert.equal(fetchCount, 0);
});

test("quick create mixed mode aborts preparation when either provider returns too few proxies", async () => {
  await assert.rejects(
    () => prepareQuickCreateProfiles(
      [],
      3,
      DEFAULT_RUNTIME_SETTINGS,
      {
        proxyMode: "mixed",
        country: "US",
        proxyDistribution: { novproxy: 1, cliproxy: 2 }
      },
      undefined,
      {
        ...TEST_PROXY_PORT_DEPENDENCY,
        novProxyKeyResolver: async () => ({ source: "settings", key: "nov-key" }),
        cliproxyKeyResolver: async () => ({ source: "settings", key: "clip-key" }),
        novProxyFetcher: async () => [{ host: "nov.test", port: 443, username: "user", password: "secret" }],
        cliproxyFetcher: async () => [{ host: "clip.test", port: 443, username: "user", password: "secret" }]
      }
    ),
    /Cliproxy returned 1 proxies, but 2 were requested/
  );
});

test("configured Start URL is required and verified before profile submit", async () => {
  const source = await readFile(join(process.cwd(), "src", "gologin", "advancedSettings.ts"), "utf8");
  assert.match(source, /"startUrl",[\s\S]*advanced\.startUrl,[\s\S]*true/);
  assert.match(source, /Required \$\{field\} field is unavailable before profile creation/);
  assert.match(source, /Required \$\{field\} value did not match before profile creation/);
});

test("quick create ChatGPT auto-login can use first test.txt account when UI accounts are blank", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gla-quick-create-"));
  try {
    await writeFile(
      join(dir, "test.txt"),
      [
        "first@example.com\tpassword-1\tJBSWY3DPEHPK3PXP",
        "second@example.com\tpassword-2\tJBSWY3DPEHPK3PXP"
      ].join("\n"),
      "utf8"
    );
    const result = await loadChatGptAccountsForQuickCreate({
      enabled: true,
      accountsText: "",
      maxParallelLogin: 1,
    }, 1, dir);
    assert.equal(result.source, "test.txt");
    assert.deepEqual(result.accounts.map((account) => account.username), ["first@example.com"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("auto-login decorates the resolved GoLogin home URL without injecting a campaign or pricing target", () => {
  const url = new URL(quickCreateChatGptStartupUrl({ advanced: {
    startUrl: "https://chatgpt.com"
  } }, "fixture-nonce"));
  assert.equal(url.origin, "https://chatgpt.com");
  assert.equal(url.pathname, "/");
  assert.equal(url.searchParams.has("promo_campaign"), false);
  assert.equal(url.searchParams.get("gla_job"), "fixture-nonce");
  assert.ok(url.searchParams.get("gla_port"));
  assert.match(url.hash, /^#gla_job=fixture-nonce&gla_port=\d+$/);
});

test("auto-login honors the resolved advanced Start URL ahead of profile fallback", () => {
  const url = new URL(quickCreateChatGptStartupUrl({ startUrl: "https://chatgpt.com/?fallback=1",
    advanced: { startUrl: "https://chatgpt.com/?chosen=advanced#custom-view" }
  }, "fixture-nonce"));
  assert.equal(url.searchParams.get("chosen"), "advanced");
  assert.equal(url.searchParams.has("fallback"), false);
  assert.match(url.hash, /^#custom-view&gla_job=fixture-nonce&gla_port=\d+$/);
});

test("explicit auto-login startup override preserves a requested pricing validation URL", () => {
  const url = new URL(quickCreateChatGptStartupUrl({ startUrl: "https://chatgpt.com/?fallback=1", advanced: { startUrl: "https://chatgpt.com" }
  }, "fixture-nonce", "https://chatgpt.com/?promo_campaign=explicit-validation#pricing"));
  assert.equal(url.searchParams.get("promo_campaign"), "explicit-validation");
  assert.equal(url.searchParams.has("fallback"), false);
  assert.equal(url.searchParams.get("gla_job"), "fixture-nonce");
  assert.match(url.hash, /^#pricing&gla_job=fixture-nonce&gla_port=\d+$/);
});

test("auto-login uses profile Start URL when advanced has no URL", () => {
  const url = new URL(quickCreateChatGptStartupUrl({ startUrl: "https://chatgpt.com/?chosen=profile#view", advanced: {}
  }, "fixture-nonce"));
  assert.equal(url.searchParams.get("chosen"), "profile");
  assert.match(url.hash, /^#view&gla_job=fixture-nonce&gla_port=\d+$/);
});

test("GoLogin auto-login without either profile URL falls back to plain ChatGPT home", () => {
  const url = new URL(quickCreateChatGptStartupUrl({ advanced: {} }, "fixture-nonce"));
  assert.equal(url.origin, "https://chatgpt.com");
  assert.equal(url.pathname, "/");
  assert.equal(url.searchParams.has("promo_campaign"), false);
  assert.equal(url.searchParams.get("gla_job"), "fixture-nonce");
  assert.match(url.hash, /^#gla_job=fixture-nonce&gla_port=\d+$/);
});

test("explicit empty GoLogin auto-login URL fails validation instead of choosing a campaign", () => {
  assert.throws(() => quickCreateChatGptStartupUrl({ advanced: { startUrl: "" } }, "fixture-nonce"), /Start URL must use HTTPS/);
  assert.throws(() => quickCreateChatGptStartupUrl({ advanced: { startUrl: "https://chatgpt.com" } }, "fixture-nonce", ""), /Start URL must use HTTPS/);
});

test("auto-login rejects unsupported origins and credentials before decorating the URL", () => {
  for (const baseUrl of ["https://example.test/custom", "http://chatgpt.com/", "https://chatgpt.com.example.test/",
    "https://chatgpt.com@evil.test/", "https://secret-user:secret-password@chatgpt.com/", "https://chatgpt.com:444/", "not-a-url"]) {
    assert.throws(() => quickCreateChatGptStartupUrl({ advanced: { startUrl: baseUrl } }, "fixture-nonce"), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, "GoLogin auto-login Start URL must use HTTPS on chatgpt.com or auth.openai.com without URL credentials.");
      assert.equal(error.message.includes("secret"), false);
      assert.equal(error.message.includes("fixture-nonce"), false);
      return true;
    });
  }
  assert.throws(() => quickCreateChatGptStartupUrl({ advanced: { startUrl: "https://chatgpt.com" } }, "fixture-nonce", "https://example.test/"), /Start URL must use HTTPS/);
});

test("auto-login preserves supported auth origin and custom path query and hash", () => {
  const url = new URL(quickCreateChatGptStartupUrl({ advanced: { startUrl: "https://auth.openai.com/custom/path?view=login#step" } }, "fixture-nonce"));
  assert.equal(url.origin, "https://auth.openai.com");
  assert.equal(url.pathname, "/custom/path");
  assert.equal(url.searchParams.get("view"), "login");
  assert.equal(url.searchParams.get("gla_job"), "fixture-nonce");
  assert.match(url.hash, /^#step&gla_job=fixture-nonce&gla_port=\d+$/);
});
