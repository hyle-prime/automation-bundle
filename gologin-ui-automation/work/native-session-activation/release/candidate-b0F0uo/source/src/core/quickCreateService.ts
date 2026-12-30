import { readFile } from "node:fs/promises";
import { fetchReservedCliproxyCredentials } from "./cliproxyAllocationService.js";
import { collectCliproxyRecycleEvidence } from "./cliproxyRecycleService.js";
import { resolve } from "node:path";
import { AutomationConfigSchema, type AdvancedConfig, type ProfileConfig } from "../config/schema.js";
import {
  buildCountryProfileNames,
  buildQuickProfileNames,
  createProfiles,
  readAllProfileNames,
  type ProfileCreationOutcome,
  type ProfileCreationOptions
} from "../gologin/profiles.js";
import { readVerifiedProfileIdentity, type VerifiedProfileIdentity } from "../gologin/profileRuntime.js";
import { CREATION_ADVANCED_DEFAULTS } from "../gologin/advancedSettings.js";
import { GoLoginCreationSettingsSchema, resolveGoLoginCreationProfile, goLoginCreationSummary } from "./gologinCreationPolicy.js";
import { addProfileButton } from "../gologin/selectors.js";
import type { Logger } from "../utils/logger.js";
import {
  parseChatGptAccountLines,
  safeChatGptAccountPreview
} from "./chatgptAccountParser.js";
import {
  chatGptStartupUrl,
  DEFAULT_CHATGPT_EXTENSION_BRIDGE_PORT,
  EXPECTED_CHATGPT_HELPER_VERSION,
  generateChatGptLoginNonce,
  maskNonce
} from "./chatgptExtensionBridge.js";
import { syncChatGptExtensionToGoLoginUserExtensions } from "./chatgptExtensionSyncService.js";
import { loginChatGptForCreatedProfilesBatch } from "./chatgptLoginBatchService.js";
import type {
  ChatGptAccountInput,
  ChatGptAutoLoginOptions,
  ChatGptLoginBatchResult,
  CreatedProfileSummary
} from "./chatgptLoginTypes.js";
import { reserveAccountAssignments } from "./accountAssignmentLedger.js";
import type { AccountAssignmentEntry } from "./accountAssignmentLedger.js";
import { isKnownCountry, normalizeCountryCode } from "./countries.js";
import {
  fetchCliproxyCredentials,
  resolveCliproxyKey,
  resolveSafeCliproxyStartingPort
} from "./cliproxyService.js";
import {
  fetchNovProxyCredentials,
  maskProxy,
  resolveSafeNovProxyStartingPort,
  resolveNovProxyKey
} from "./novProxyService.js";
import { maskPastedProxy, parseCreatePastedProxyLines, parsePastedProxyLines, toProxyConfig } from "./pastedProxyParser.js";
import { recordProfileProxy } from "./profileProxyCacheService.js";
import {
  assertProxyPortsMatchReservation,
  releaseProxyPortRange,
  reserveProxyPortRange
} from "./proxyPortReservationService.js";
import type { ProfileProxyProvider, ProxyCredential } from "./proxyTypes.js";
import { measureObservedFingerprint, registerQuickCreateFingerprintProfiles } from "./fingerprintRuntimeService.js";
import { readProfileCreationNames } from "./profileCreationLedger.js";
import { sessionManager } from "./session.js";
import { startCreationUiDiagnostics } from "../gologin/creationUiDiagnostics.js";
import { startCreationActionTrace } from "../gologin/creationActionTrace.js";
import type { FingerprintVerificationStatus, QuickCreateOptions, RuntimeSettings } from "./types.js";

type ProxyFetcher = typeof fetchNovProxyCredentials;
type KeyResolver = typeof resolveNovProxyKey;
type CliproxyFetcher = typeof fetchCliproxyCredentials;
type CliproxyKeyResolver = typeof resolveCliproxyKey;
type ProxyPortRangeReserver = typeof reserveProxyPortRange;
type ProxyPortRangeReleaser = typeof releaseProxyPortRange;
type PreparedProfileProxy = NonNullable<ProfileConfig["proxy"]>;

export interface QuickCreateProxyDependencies {
  allowUnauthenticatedPastedProxies?: boolean;
  novProxyFetcher?: ProxyFetcher;
  novProxyKeyResolver?: KeyResolver;
  cliproxyFetcher?: CliproxyFetcher;
  cliproxyKeyResolver?: CliproxyKeyResolver;
  proxyPortRangeReserver?: ProxyPortRangeReserver;
  proxyPortRangeReleaser?: ProxyPortRangeReleaser;
}

/** Decorate the resolved creation URL without discarding the operator's choice. */
export function quickCreateChatGptStartupUrl(
  profile: Pick<ProfileConfig, "advanced" | "startUrl">,
  nonce: string,
  startupUrlBase?: string
): string {
  const baseUrl = startupUrlBase ?? profile.advanced.startUrl ?? profile.startUrl ?? "https://chatgpt.com";
  const invalidUrlMessage = "GoLogin auto-login Start URL must use HTTPS on chatgpt.com or auth.openai.com without URL credentials.";
  let url: URL;
  try { url = new URL(baseUrl); } catch { throw new Error(invalidUrlMessage); }
  if (!["https://chatgpt.com", "https://auth.openai.com"].includes(url.origin) || url.username || url.password) {
    throw new Error(invalidUrlMessage);
  }
  return chatGptStartupUrl(nonce, undefined, url.toString());
}

/** Start the scoped Nối bootstrap on the normal ChatGPT origin. Orbita blocks
 * direct navigation to unpacked chrome-extension:// pages in new profiles;
 * the content script forwards this tuple through the extension worker. */
export function quickCreateNoiBootstrapUrl(nonce: string, bootstrapAttemptId: string, port = DEFAULT_CHATGPT_EXTENSION_BRIDGE_PORT): string {
  if (!/^[a-f0-9]{48}$/.test(nonce) || !/^[a-f0-9]{48}$/.test(bootstrapAttemptId) || nonce === bootstrapAttemptId || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Invalid Nối bootstrap nonce or port.");
  }
  const url = new URL("https://chatgpt.com/auth/login");
  url.search = new URLSearchParams({ gla_job: nonce, gla_boot: bootstrapAttemptId, gla_port: String(port) }).toString();
  return url.toString();
}

export const QUICK_CREATE_ACCOUNT_POLICY = {
  allowAccountReuse: true,
  requireUniqueAccount: false
} as const;

export const QUICK_CREATE_PROFILE_CREATION_POLICY = {
  deferConfirmationUntilBatchEnd: false,
  skipRowConfirmation: true,
  reconciliationTimeoutMs: 0,
  // The initial list read and direct-row fallback are intentionally
  // viewport-only so GoLogin never auto-scrolls. Search is best-effort and is
  // never opened by automation.
  freshNamesPrevalidatedAtBatchStart: false
} as const;

export const QUICK_CREATE_AUTO_LOGIN_PROFILE_CREATION_POLICY = {
  // Go directly from accepted Create submissions to Run dispatch. The Run
  // path performs its own exact-name/ID row verification immediately before
  // the trusted click, so a separate reconciliation/readback pass only repeats
  // the same work and delays opening the newly created profiles.
  deferConfirmationUntilBatchEnd: false,
  skipRowConfirmation: true,
  reconciliationTimeoutMs: 0,
  freshNamesPrevalidatedAtBatchStart: true
} as const;

export type QuickCreateProfileCreationPolicy = Required<Pick<
    ProfileCreationOptions,
    | "deferConfirmationUntilBatchEnd"
    | "skipRowConfirmation"
    | "reconciliationTimeoutMs"
    | "freshNamesPrevalidatedAtBatchStart"
  >>;

export interface QuickCreateExecutionPolicy {
  allowUnauthenticatedPastedProxies?: boolean;
  profileCreation?: QuickCreateProfileCreationPolicy;
  registerFingerprintProfiles?: boolean;
  registrationStartupUrl?: string;
  registrationStartupUrls?: string[];
  additionalLoginPlacementProfileNames?: string[];
  loginPlacementRows?: number;
  /** Stable zero-based slot for a single Auto Create owner. */
  loginPlacementIndex?: number;
  /** Auto Create only: require the exact Thai free-offer control after login. */
  autoCreateOfferGate?: boolean;
  onAutoCreateWorkflowStarted?: (profile: CreatedProfileSummary, account: ChatGptAccountInput) => void | Promise<void>;
  onAutoCreatePaymentSuccess?: (profile: CreatedProfileSummary, account: ChatGptAccountInput) => void | Promise<void>;
  onAutoCreateLoginReceipt?: (profile: CreatedProfileSummary,
    observation: import("./chatgptExtensionBridge.js").AutoCreateLoginReceiptObservation) => Promise<boolean>;
  onTrialNoiTerminal?: (profile: CreatedProfileSummary, event: import("./autoCreateSupervisor.js").NoiOfferTerminalEvent) => Promise<boolean>;
  trialNoiNetworkVerifier?: (profile: CreatedProfileSummary, attemptId: string) => Promise<boolean>;
  /** Stable proxy intent reserved by the Nối owner before the profile opens. */
  trialNoiProxyRequestId?: string;
  noiAuthority?: (kind: "proxy" | "login", requestId: string, profileId: string) => boolean;
  /** Auto Create may skip the redundant post-create settings readback. */
  skipSettingsReadback?: boolean;
  trialNoiBootstrapVerifier?: (profile: CreatedProfileSummary, claim: { tabId: number; documentId: string; bootstrapAttemptId: string }) => Promise<boolean>;
  trialNoiBootstrapObserver?: (profile: CreatedProfileSummary, nonce: string, claim: { tabId: number; documentId: string; bootstrapAttemptId: string }) => Promise<void>;
  /** Single-profile Auto Create only. Ordinary Quick Create keeps its existing fast path. */
  autoCreateConfirmation?: {
    intent: (jobId: string, names: readonly string[]) => Promise<void>;
    outcome: (jobId: string, outcomes: readonly ProfileCreationOutcome[],
      readRow: (name: string, id: string) => Promise<VerifiedProfileIdentity>) => Promise<void>;
  };
  onRuntimeProfiles?: (profiles: CreatedProfileSummary[]) => void | Promise<void>;
  onAccountAssignments?: (assignments: AccountAssignmentEntry[]) => void | Promise<void>;
  onLoginStarted?: (completion: Promise<ChatGptLoginBatchResult>, profiles: CreatedProfileSummary[]) => void;
  onLoginUiReady?: () => void;
  onProfileLaunchUiReady?: (profiles: CreatedProfileSummary[]) => void | Promise<void>;
  postLaunchGoLoginUi?: <T>(task: () => Promise<T>) => Promise<T>;
}

export function resolveQuickCreateProfileCreationPolicy(
  autoLoginEnabled: boolean,
  requested?: QuickCreateProfileCreationPolicy,
  requireExactCreateIdentity = false
): QuickCreateProfileCreationPolicy {
  if (!autoLoginEnabled) return requested ?? QUICK_CREATE_PROFILE_CREATION_POLICY;
  return {
    ...(requested ?? QUICK_CREATE_AUTO_LOGIN_PROFILE_CREATION_POLICY),
    deferConfirmationUntilBatchEnd: false,
    // Normal Quick Create uses Run-time lookup; the Auto Create slot needs a bound ID earlier.
    skipRowConfirmation: !requireExactCreateIdentity,
    reconciliationTimeoutMs: requested?.reconciliationTimeoutMs
      ?? QUICK_CREATE_AUTO_LOGIN_PROFILE_CREATION_POLICY.reconciliationTimeoutMs,
    freshNamesPrevalidatedAtBatchStart: true
  };
}

export function isConfirmedQuickCreateProfileOutcome(outcome: {
  status: "success" | "unknown" | "failed";
  rowConfirmed?: boolean;
  confirmedProfileId?: string;
  confirmationSkipped?: boolean;
  settingsVerified?: "success" | "failed" | "unknown";
}): boolean {
  if (outcome.status !== "success") return false;
  if (outcome.confirmationSkipped === true) return true;
  return outcome.rowConfirmed === true
    && /^[a-f0-9]{24}$/.test(outcome.confirmedProfileId ?? "");
}

/** A trial bootstrap may start only with confirmed identity and row evidence. */
export function canStartTrialNoiProfile(
  outcome: Parameters<typeof isConfirmedQuickCreateProfileOutcome>[0],
  settingsReadbackRequired = true
): boolean {
  return isConfirmedQuickCreateProfileOutcome(outcome)
    && (!settingsReadbackRequired || outcome.settingsVerified === "success")
    && outcome.rowConfirmed === true
    && /^[a-f0-9]{24}$/.test(outcome.confirmedProfileId ?? "");
}

export function shouldRegisterQuickCreateFingerprintProfiles(
  policy: QuickCreateProfileCreationPolicy = QUICK_CREATE_PROFILE_CREATION_POLICY
): boolean {
  return !policy.skipRowConfirmation;
}

export function quickCreateCompletionStatus(
  creation: { success: number; failed: number; unknown: number },
  login?: Pick<ChatGptLoginBatchResult, "status">,
  aborted = false,
  fingerprintVerification?: FingerprintVerificationStatus,
  fingerprintVerificationRequired = true
): "success" | "partial" | "failed" | "stopped" {
  if (aborted || login?.status === "stopped") return "stopped";
  if (creation.failed || creation.unknown) return creation.success > 0 ? "partial" : "failed";
  if (login?.status === "partial" || login?.status === "failed") return "partial";
  if (fingerprintVerification === "failed") return "failed";
  if (fingerprintVerification === "partial"
    || (fingerprintVerification === "unknown" && fingerprintVerificationRequired)) return "partial";
  return "success";
}

type PreparedProxy = ProxyCredential | (Pick<ProxyCredential, "host" | "port"> & {
  username?: never;
  password?: never;
});

function hasProxyCredentials(proxy: PreparedProxy): proxy is ProxyCredential {
  return typeof proxy.username === "string" && typeof proxy.password === "string";
}

export interface PreparedQuickCreate {
  names: string[];
  profiles: Array<{
    name: string;
    os?: ProfileConfig["os"];
    advanced: AdvancedConfig;
    startUrl?: string;
    proxy?: PreparedProfileProxy;
  }>;
  proxies: PreparedProxy[];
  proxyPreviews: string[];
  proxySource: "direct" | "novproxy" | "cliproxy" | "mixed" | "pasted";
  proxySources: Array<ProfileProxyProvider | undefined>;
  country?: string;
}

function normalizeQuickCreateOptions(options?: QuickCreateOptions): QuickCreateOptions {
  const chatGptAutoLogin = normalizeChatGptAutoLoginOptions(options?.chatGptAutoLogin);
  const gologinProfile = options?.gologinProfile;
  if (options?.proxyMode === "novproxy") {
    return { proxyMode: "novproxy", country: options.country, chatGptAutoLogin, gologinProfile };
  }
  if (options?.proxyMode === "cliproxy") {
    return { proxyMode: "cliproxy", country: options.country, chatGptAutoLogin, gologinProfile };
  }
  if (options?.proxyMode === "mixed") {
    return {
      proxyMode: "mixed",
      country: options.country,
      proxyDistribution: {
        novproxy: options.proxyDistribution?.novproxy ?? 0,
        cliproxy: options.proxyDistribution?.cliproxy ?? 0
      },
      chatGptAutoLogin, gologinProfile
    };
  }
  if (options?.proxyMode === "pasted") {
    return { proxyMode: "pasted", pastedProxyText: options.pastedProxyText ?? "", chatGptAutoLogin, gologinProfile };
  }
  return { proxyMode: "direct", chatGptAutoLogin, gologinProfile };
}

function validateMixedProxyDistribution(
  quantity: number,
  distribution: QuickCreateOptions["proxyDistribution"]
): { novproxy: number; cliproxy: number } {
  const novproxy = Number(distribution?.novproxy);
  const cliproxy = Number(distribution?.cliproxy);
  if (!Number.isInteger(novproxy) || !Number.isInteger(cliproxy) || novproxy < 1 || cliproxy < 1) {
    throw new Error("Mixed proxy mode requires at least 1 NovProxy profile and 1 Cliproxy profile.");
  }
  if (novproxy + cliproxy !== quantity) {
    throw new Error(`Mixed proxy quantities must total ${quantity}. Received ${novproxy + cliproxy}.`);
  }
  return { novproxy, cliproxy };
}

async function allocateCliproxyBatch({
  quantity,
  country,
  settings,
  key,
  fetcher,
  reservePortRange,
  releasePortRange,
  logger
}: {
  quantity: number;
  country: string;
  settings: RuntimeSettings;
  key: string;
  fetcher: CliproxyFetcher;
  reservePortRange: ProxyPortRangeReserver;
  releasePortRange: ProxyPortRangeReleaser;
  logger?: Logger;
}): Promise<ProxyCredential[]> {
  const safeStartingPort = resolveSafeCliproxyStartingPort(settings.cliproxy.startingPort, quantity);
  const reservation = await reservePortRange({
    provider: "cliproxy",
    configuredStartingPort: settings.cliproxy.startingPort,
    quantity,
    purpose: "quick-create"
  });
  try {
    const effectiveStartingPort = reservation.startingPort;
    if (effectiveStartingPort !== settings.cliproxy.startingPort) {
      const avoidedCachedAssignment = effectiveStartingPort !== safeStartingPort;
      await logger?.write({
        action: "proxy:allocation:port-adjusted",
        status: "warning",
        message: avoidedCachedAssignment
          ? "Cliproxy allocation was shifted to avoid an existing provider port assignment"
          : "Cliproxy allocation was shifted to avoid blocked port 445",
        details: {
          provider: "cliproxy",
          reason: avoidedCachedAssignment ? "existing_port_assignment" : "blocked_port_445",
          configuredStartingPort: settings.cliproxy.startingPort,
          safeStartingPort,
          effectiveStartingPort,
          quantity,
          skippedPort: safeStartingPort === settings.cliproxy.startingPort ? undefined : 445
        }
      });
    }
    const proxies = await fetchReservedCliproxyCredentials(reservation, key, country, fetcher, logger);
    if (proxies.length < quantity) {
      throw new Error(`Cliproxy returned ${proxies.length} proxies, but ${quantity} were requested.`);
    }
    assertProxyPortsMatchReservation(proxies, reservation);
    return proxies;
  } catch (error) {
    await releasePortRange(reservation.id).catch(() => false);
    throw error;
  }
}

async function allocateNovProxyBatch({
  quantity,
  country,
  settings,
  key,
  fetcher,
  reservePortRange,
  logger
}: {
  quantity: number;
  country: string;
  settings: RuntimeSettings;
  key: string;
  fetcher: ProxyFetcher;
  reservePortRange: ProxyPortRangeReserver;
  logger?: Logger;
}): Promise<ProxyCredential[]> {
  const safeStartingPort = resolveSafeNovProxyStartingPort(settings.novProxy.startingPort, quantity);
  const reservation = await reservePortRange({
    provider: "novproxy",
    configuredStartingPort: settings.novProxy.startingPort,
    quantity,
    purpose: "quick-create"
  });
  const effectiveStartingPort = reservation.startingPort;
  if (effectiveStartingPort !== settings.novProxy.startingPort) {
    const avoidedCachedAssignment = effectiveStartingPort !== safeStartingPort;
    await logger?.write({
      action: "proxy:allocation:port-adjusted",
      status: "warning",
      message: avoidedCachedAssignment
        ? "NovProxy allocation was shifted to avoid an existing provider port assignment"
        : "NovProxy allocation was shifted to avoid blocked port 445",
      details: {
        provider: "novproxy",
        reason: avoidedCachedAssignment ? "existing_port_assignment" : "blocked_port_445",
        configuredStartingPort: settings.novProxy.startingPort,
        safeStartingPort,
        effectiveStartingPort,
        quantity,
        skippedPort: safeStartingPort === settings.novProxy.startingPort ? undefined : 445
      }
    });
  }
  const proxies = await fetcher({
    key,
    country,
    state: settings.novProxy.state,
    city: settings.novProxy.city,
    port: effectiveStartingPort,
    protocol: settings.novProxy.protocol,
    num: quantity
  }, logger);
  if (proxies.length < quantity) {
    throw new Error(`NovProxy returned ${proxies.length} proxies, but ${quantity} were requested.`);
  }
  assertProxyPortsMatchReservation(proxies, reservation);
  return proxies;
}

function normalizeChatGptAutoLoginOptions(options?: ChatGptAutoLoginOptions): ChatGptAutoLoginOptions {
  return {
    enabled: Boolean(options?.enabled),
    accountsText: options?.accountsText ?? "",
    maxParallelLogin: Math.max(1, Math.floor(Number(options?.maxParallelLogin ?? 3))),
    allowAccountReuse: QUICK_CREATE_ACCOUNT_POLICY.allowAccountReuse,
    autoArrangeProfileWindows: options?.autoArrangeProfileWindows ?? true,
    startupUrlBase: options?.startupUrlBase,
    validationScenario: options?.validationScenario,
    placementProfileNames: options?.placementProfileNames
  };
}

function scrubAccounts(accounts: ChatGptAccountInput[]): void {
  for (const account of accounts) {
    account.password = "";
    account.totpSecret = "";
  }
  accounts.length = 0;
}

export async function loadChatGptAccountsForQuickCreate(
  autoLogin: ChatGptAutoLoginOptions,
  quantity: number,
  cwd = process.cwd()
): Promise<{ accounts: ChatGptAccountInput[]; source: "ui" | "test.txt" }> {
  if ((autoLogin.accountsText ?? "").trim()) {
    const accounts = parseChatGptAccountLines(autoLogin.accountsText ?? "", {
      allowAccountReuse: autoLogin.allowAccountReuse
    });
    if (accounts.length !== quantity) {
      scrubAccounts(accounts);
      throw new Error("ChatGPT account count must match the Quick Create quantity before profiles are created.");
    }
    return { accounts, source: "ui" };
  }

  const testFile = resolve(cwd, "test.txt");
  let accounts: ChatGptAccountInput[] = [];
  try {
    accounts = parseChatGptAccountLines(await readFile(testFile, "utf8"), {
      allowAccountReuse: autoLogin.allowAccountReuse
    });
  } catch (error) {
    throw new Error(
      `ChatGPT Auto Login is enabled, but no accounts were pasted and ${testFile} could not be used: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }

  const selected = accounts.slice(0, quantity);
  const unused = accounts.slice(quantity);
  scrubAccounts(unused);
  if (selected.length !== quantity) {
    scrubAccounts(selected);
    throw new Error(`test.txt must contain at least ${quantity} valid ChatGPT account line(s).`);
  }
  return { accounts: selected, source: "test.txt" };
}

export async function prepareQuickCreateProfiles(
  existingNames: string[],
  quantity: number,
  settings: RuntimeSettings,
  options?: QuickCreateOptions,
  logger?: Logger,
  dependencies: QuickCreateProxyDependencies = {}
): Promise<PreparedQuickCreate> {
  const novProxyFetcher = dependencies.novProxyFetcher ?? fetchNovProxyCredentials;
  const novProxyKeyResolver = dependencies.novProxyKeyResolver ?? resolveNovProxyKey;
  const cliproxyFetcher = dependencies.cliproxyFetcher ?? fetchCliproxyCredentials;
  const cliproxyKeyResolver = dependencies.cliproxyKeyResolver ?? resolveCliproxyKey;
  const proxyPortRangeReserver = dependencies.proxyPortRangeReserver ?? reserveProxyPortRange;
  const proxyPortRangeReleaser = dependencies.proxyPortRangeReleaser ?? releaseProxyPortRange;
  const mode = normalizeQuickCreateOptions(options);
  if (mode.proxyMode === "direct") {
    const names = buildQuickProfileNames(existingNames, quantity);
    return {
      names,
      profiles: names.map((name) => ({ name, advanced: { ...CREATION_ADVANCED_DEFAULTS } })),
      proxies: [],
      proxyPreviews: [],
      proxySource: "direct",
      proxySources: names.map(() => undefined)
    };
  }

  if (mode.proxyMode === "pasted") {
    const parse = dependencies.allowUnauthenticatedPastedProxies
      ? parseCreatePastedProxyLines : parsePastedProxyLines;
    const parsedProxies = parse(mode.pastedProxyText ?? "");
    if (parsedProxies.length < quantity) {
      throw new Error(`Paste at least ${quantity} valid proxy line(s). Parsed ${parsedProxies.length}.`);
    }
    const selectedProxies = parsedProxies.slice(0, quantity);
    const names = buildQuickProfileNames(existingNames, quantity);
    return {
      names,
      proxies: selectedProxies.map(({ host, port, username, password }) => username === undefined
        ? { host, port } : { host, port, username, password }),
      proxyPreviews: selectedProxies.map((proxy) => maskPastedProxy(proxy) ?? ""),
      proxySource: "pasted",
      proxySources: names.map(() => "pasted"),
      profiles: names.map((name, index) => ({
        name,
        advanced: { ...CREATION_ADVANCED_DEFAULTS },
        proxy: toProxyConfig(selectedProxies[index]!)
      }))
    };
  }

  const country = normalizeCountryCode(mode.country ?? "");
  if (!country || !isKnownCountry(country)) {
    const providerLabel = mode.proxyMode === "mixed"
      ? "Mixed API"
      : mode.proxyMode === "cliproxy" ? "Cliproxy" : "NovProxy";
    throw new Error(`Choose a valid country before using ${providerLabel} Quick Create.`);
  }
  const names = buildCountryProfileNames(existingNames, country, quantity);

  if (mode.proxyMode === "mixed") {
    const distribution = validateMixedProxyDistribution(quantity, mode.proxyDistribution);
    const [novKeyStatus, cliproxyKeyStatus] = await Promise.all([
      novProxyKeyResolver(settings.novProxy),
      cliproxyKeyResolver(settings.cliproxy)
    ]);
    const missingProviders = [
      !novKeyStatus.key ? "NovProxy" : undefined,
      !cliproxyKeyStatus.key ? "Cliproxy" : undefined
    ].filter((provider): provider is string => Boolean(provider));
    if (missingProviders.length) {
      throw new Error(`${missingProviders.join(" and ")} API key${missingProviders.length > 1 ? "s are" : " is"} not configured. Open Settings or configure the matching environment key.`);
    }

    const [novProxies, cliproxyProxies] = await Promise.all([
      allocateNovProxyBatch({
        quantity: distribution.novproxy,
        country,
        settings,
        key: novKeyStatus.key!,
        fetcher: novProxyFetcher,
        reservePortRange: proxyPortRangeReserver,
        logger
      }),
      allocateCliproxyBatch({
        quantity: distribution.cliproxy,
        country,
        settings,
        key: cliproxyKeyStatus.key!,
        fetcher: cliproxyFetcher,
        reservePortRange: proxyPortRangeReserver,
        releasePortRange: proxyPortRangeReleaser,
        logger
      })
    ]);
    const proxies = [...novProxies, ...cliproxyProxies];
    const proxySources: ProfileProxyProvider[] = [
      ...novProxies.map(() => "novproxy" as const),
      ...cliproxyProxies.map(() => "cliproxy" as const)
    ];

    return {
      names,
      proxies,
      proxyPreviews: proxies.map((proxy) => maskProxy(proxy) ?? ""),
      proxySource: "mixed",
      proxySources,
      country,
      profiles: names.map((name, index) => {
        const proxy = proxies[index]!;
        const provider = proxySources[index]!;
        return {
          name,
          advanced: { ...CREATION_ADVANCED_DEFAULTS },
          proxy: {
            type: provider === "cliproxy" ? "socks5" : settings.novProxy.protocol,
            host: proxy.host,
            port: proxy.port,
            username: proxy.username,
            password: proxy.password
          }
        };
      })
    };
  }

  if (mode.proxyMode === "cliproxy") {
    const keyStatus = await cliproxyKeyResolver(settings.cliproxy);
    if (!keyStatus.key) {
      throw new Error("Cliproxy API key is not configured. Open Settings and add a key, or set CLIPROXY_KEY in .env.local.");
    }
    const proxies = await allocateCliproxyBatch({
      quantity,
      country,
      settings,
      key: keyStatus.key,
      fetcher: cliproxyFetcher,
      reservePortRange: proxyPortRangeReserver,
      releasePortRange: proxyPortRangeReleaser,
      logger
    });
    return {
      names,
      proxies,
      proxyPreviews: proxies.map((proxy) => maskProxy(proxy) ?? ""),
      proxySource: "cliproxy",
      proxySources: names.map(() => "cliproxy"),
      country,
      profiles: names.map((name, index) => ({
        name,
        advanced: { ...CREATION_ADVANCED_DEFAULTS },
        proxy: {
          type: "socks5",
          host: proxies[index]!.host,
          port: proxies[index]!.port,
          username: proxies[index]!.username,
          password: proxies[index]!.password
        }
      }))
    };
  }

  const keyStatus = await novProxyKeyResolver(settings.novProxy);
  if (!keyStatus.key) {
    throw new Error("NovProxy API key is not configured. Open Settings and add a key, or set NOVPROXY_KEY in .env.local.");
  }
  const proxies = await allocateNovProxyBatch({
    quantity,
    country,
    settings,
    key: keyStatus.key,
    fetcher: novProxyFetcher,
    reservePortRange: proxyPortRangeReserver,
    logger
  });

  return {
    names,
    proxies,
    proxyPreviews: proxies.map((proxy) => maskProxy(proxy) ?? ""),
    proxySource: "novproxy",
    proxySources: names.map(() => "novproxy"),
    country,
    profiles: names.map((name, index) => ({
      name,
      advanced: { ...CREATION_ADVANCED_DEFAULTS },
      proxy: {
        type: settings.novProxy.protocol,
        host: proxies[index]!.host,
        port: proxies[index]!.port,
        username: proxies[index]!.username,
        password: proxies[index]!.password
      }
    }))
  };
}

/** Reservation and its owner callback must complete before the caller may issue Create. */
export async function reserveQuickCreateAssignments(
  rows: Array<{ account: ChatGptAccountInput; profile: string }>,
  options: { supervised: boolean; createdJobId: string; allowAccountReuse?: boolean;
    onAssignments?: QuickCreateExecutionPolicy["onAccountAssignments"] },
  reserve: typeof reserveAccountAssignments = reserveAccountAssignments
): Promise<AccountAssignmentEntry[]> {
  if (options.supervised && (!options.createdJobId.trim()
    || options.createdJobId === "quick-create-untracked" || !options.onAssignments)) {
    throw new Error("Supervised Create requires an operation ID and assignment binding callback.");
  }
  const assignments = await reserve(rows, {
    // A supervised owner must reserve atomically; a prior read alone cannot
    // rule out another concurrent reservation.
    allowAccountReuse: options.supervised ? false : options.allowAccountReuse,
    ...(options.supervised ? { jobId: options.createdJobId } : {})
  });
  if (assignments.length !== rows.length || assignments.some((assignment, index) =>
    !assignment.correlationId || assignment.profile !== rows[index]!.profile
    || (options.supervised && assignment.jobId !== options.createdJobId))) {
    throw new Error("Create assignment binding does not match its reserved operation.");
  }
  await options.onAssignments?.(assignments.map(assignment => ({ ...assignment })));
  return assignments;
}

export async function runQuickCreate(
  quantity: number,
  settings: RuntimeSettings,
  logger: Logger,
  signal?: AbortSignal,
  options?: QuickCreateOptions,
  createdJobId = "quick-create-untracked",
  executionPolicy: QuickCreateExecutionPolicy = {}
) {
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 60) {
    throw new Error("Quick Create quantity must be an integer from 1 to 60.");
  }

  const mode = normalizeQuickCreateOptions(options);
  const creationSettings = GoLoginCreationSettingsSchema.parse(mode.gologinProfile ?? {});
  resolveGoLoginCreationProfile({ name: "preflight" }, creationSettings);
  const autoLogin = mode.chatGptAutoLogin ?? normalizeChatGptAutoLoginOptions();
  const profileCreationPolicy = resolveQuickCreateProfileCreationPolicy(
    autoLogin.enabled,
    executionPolicy.profileCreation,
    executionPolicy.autoCreateConfirmation !== undefined
  );
  const skipSettingsReadback = executionPolicy.skipSettingsReadback === true
    && executionPolicy.autoCreateConfirmation !== undefined;
  const registerFingerprintProfiles = executionPolicy.registerFingerprintProfiles
    ?? (autoLogin.enabled ? false : shouldRegisterQuickCreateFingerprintProfiles(profileCreationPolicy));
  let accounts: ChatGptAccountInput[] = [];
  let accountsSource: "ui" | "test.txt" | undefined;
  let creationUiTrace: Awaited<ReturnType<typeof startCreationUiDiagnostics>> | undefined;
  let actionTrace: ReturnType<typeof startCreationActionTrace> | undefined;
  if (autoLogin.enabled) {
    const resolvedAccounts = await loadChatGptAccountsForQuickCreate(autoLogin, quantity);
    accounts = resolvedAccounts.accounts;
    accountsSource = resolvedAccounts.source;
    logger.registerSecrets(accounts.flatMap(account => [account.password, account.totpSecret]));
  }
  logger.registerSecrets([mode.pastedProxyText]);

  try {
    await logger.write({ action: "gologin:create-log-start", status: "started", jobId: createdJobId,
      message: "Detailed Create action logging enabled; complete JSONL file includes debug operations",
      details: { logPath: logger.logPath, requested: quantity, autoLogin: autoLogin.enabled,
        schemaVersion: 1, inputValuesRecorded: false, debugEventsOnDisk: true } });
    if (autoLogin.enabled) {
      await logger.write({ action: "chatgpt:extension-sync-start", status: "started" });
      const syncResult = await syncChatGptExtensionToGoLoginUserExtensions({
        expectedBuildId: EXPECTED_CHATGPT_HELPER_VERSION
      });
      const failedTargets = syncResult.targets.filter((target) => target.status === "failed");
      const copiedTargets = syncResult.targets.filter((target) => target.status === "copied");
      await logger.write({
        action: "chatgpt:extension_sync",
        status: !syncResult.targets.length || failedTargets.length ? "failed" : "success",
        message: syncResult.targets.length
          ? `ChatGPT helper extension sync checked ${syncResult.targets.length} GoLogin user extension copy/copies`
          : "ChatGPT helper extension copy was not found under GoLogin user extensions",
        details: {
          chatgptStatus: "extension_runtime_ok",
          sourceVersion: syncResult.sourceVersion,
          sourceBuildId: syncResult.sourceBuildId,
          userExtensionsPath: syncResult.userExtensionsPath,
          copiedTargets: copiedTargets.length,
          currentTargets: syncResult.targets.filter((target) => target.status === "already_current").length,
          failedTargets: failedTargets.length,
          targets: syncResult.targets.map((target) => ({
            path: target.path,
            status: target.status,
            version: target.version,
            buildId: target.buildId,
            error: target.error
          }))
        }
      });
      if (!syncResult.targets.length) {
        throw new Error("ChatGPT Login Helper is not installed in GoLogin user extensions.");
      }
      if (failedTargets.length) {
        throw new Error("ChatGPT Login Helper could not be synced into every GoLogin user extension copy.");
      }
    }

    await logger.write({ action: "gologin:session-connect-start", status: "started" });
    const { page: rawPage } = await sessionManager.get(settings, signal);
    actionTrace = startCreationActionTrace(rawPage, logger, createdJobId);
    const page = actionTrace.page;
    actionTrace.setContext({ phase: "creating" });
    await logger.write({ action: "gologin:session-connect-complete", status: "success" });
    signal?.throwIfAborted();
    creationUiTrace = await startCreationUiDiagnostics(page, logger, quantity).catch(async () => {
      await logger.write({ action: "gologin:creation-ui-diagnostics-unavailable", status: "warning",
        message: "Passive creation UI diagnostics could not be installed" });
      return undefined;
    });
    if (!(await addProfileButton(page).isVisible().catch(() => false))) {
      throw new Error("GoLogin is not on a logged-in profile workspace or Add profile is unavailable.");
    }
    const visibleNames = await readAllProfileNames(page);
    await logger.write({ action: "gologin:inventory-read", status: "success", details: { visibleProfiles: visibleNames.length } });
    const ledgerNames = await readProfileCreationNames();
    const existingNames = [...new Set([...visibleNames, ...ledgerNames])];
    const recycleEnabled = settings.cliproxy.recycleStoppedProfiles === true;
    await logger.write({ action: "gologin:prepare-profiles-start", status: "started", details: { requested: quantity, proxyMode: mode.proxyMode } });
    const prepared = await prepareQuickCreateProfiles(existingNames, quantity, settings, mode, logger, {
      allowUnauthenticatedPastedProxies: executionPolicy.allowUnauthenticatedPastedProxies,
      proxyPortRangeReserver: async (options) => {
        const recycleEvidence = recycleEnabled && options.provider === "cliproxy"
          ? await collectCliproxyRecycleEvidence(page) : undefined;
        if (recycleEnabled && options.provider === "cliproxy") {
          await logger.write({ action: "proxy:recycle:inspection", status: recycleEvidence ? "success" : "warning",
            message: recycleEvidence
              ? `Verified ${recycleEvidence.stoppedProfiles.length} stopped profiles; running ports protected`
              : "Running inventory incomplete; allocating unused ports only" });
        }
        return reserveProxyPortRange({ ...options, recycleEvidence });
      }
    });
    logger.registerSecrets(prepared.profiles.flatMap(profile => [profile.proxy?.password, profile.proxy?.username]));
    await logger.write({ action: "gologin:prepare-profiles-complete", status: "success", details: { prepared: prepared.profiles.length } });
    // The shared preparer retains legacy GPM defaults. Resolve GoLogin independently.
    prepared.profiles = prepared.profiles.map((profile) => resolveGoLoginCreationProfile(
      { ...profile, advanced: {} }, creationSettings
    ));
    const registrationStartupUrls = executionPolicy.registrationStartupUrls
      ?? (executionPolicy.registrationStartupUrl ? [executionPolicy.registrationStartupUrl] : undefined);
    if (registrationStartupUrls) {
      if (autoLogin.enabled) {
        throw new Error("Registration Start URL cannot be combined with auto-login.");
      }
      if (registrationStartupUrls.length !== prepared.profiles.length) {
        throw new Error("Registration Start URL count must match the number of profiles.");
      }
      for (const [index, rawUrl] of registrationStartupUrls.entries()) {
        const registrationUrl = new URL(rawUrl);
        if (registrationUrl.protocol !== "https:" || registrationUrl.hostname !== "chatgpt.com") {
          throw new Error("Registration Start URL must use https://chatgpt.com.");
        }
        prepared.profiles[index]!.startUrl = registrationUrl.toString();
        prepared.profiles[index]!.advanced = {
          ...prepared.profiles[index]!.advanced,
          startUrl: registrationUrl.toString()
        };
      }
    }
    const chatGptNonceMappings = autoLogin.enabled
      ? prepared.names.map((name, index) => {
          const nonce = generateChatGptLoginNonce();
          const bootstrapAttemptId = executionPolicy.trialNoiNetworkVerifier ? generateChatGptLoginNonce() : undefined;
          logger.registerSecrets([nonce, bootstrapAttemptId]);
          const profile = prepared.profiles[index]!;
          const startupUrl = executionPolicy.trialNoiNetworkVerifier
            ? quickCreateNoiBootstrapUrl(nonce, bootstrapAttemptId!)
            : quickCreateChatGptStartupUrl(profile, nonce, autoLogin.startupUrlBase);
          profile.startUrl = startupUrl;
          profile.advanced = {
            ...profile.advanced,
            startUrl: startupUrl
          };
          return {
            profile: name,
            account: accounts[index]!.username,
            nonce,
            bootstrapAttemptId,
            startupUrl
          };
        })
      : [];
    const config = AutomationConfigSchema.parse({
      dryRun: false,
      stopOnError: settings.stopOnError,
      batchSize: settings.batchSize,
      timeoutMs: settings.timeoutMs,
      profiles: prepared.profiles
    });

    await logger.write({
      action: "quick-create:plan",
      status: "started",
      message: mode.proxyMode === "mixed"
        ? `${quantity} ${prepared.country} profiles will be created with ${mode.proxyDistribution?.novproxy} NovProxy and ${mode.proxyDistribution?.cliproxy} Cliproxy credentials`
        : mode.proxyMode === "novproxy" || mode.proxyMode === "cliproxy"
        ? `${quantity} ${prepared.country} profiles will be created with ${mode.proxyMode === "cliproxy" ? "Cliproxy" : "NovProxy"}`
        : mode.proxyMode === "pasted"
          ? `${quantity} profiles will be created with pasted proxies`
          : `${quantity} profiles will be created without proxy`,
      details: {
        names: prepared.names,
        proxyMode: mode.proxyMode,
        country: prepared.country,
        proxyDistribution: mode.proxyMode === "mixed" ? mode.proxyDistribution : undefined,
        providerAssignments: prepared.names.map((profile, index) => ({
          profile,
          provider: prepared.proxySources[index] ?? "direct"
        })),
        proxies: prepared.proxyPreviews,
        chatGptAutoLogin: autoLogin.enabled
          ? {
              enabled: true,
              maxParallelLogin: autoLogin.maxParallelLogin,
              allowAccountReuse: autoLogin.allowAccountReuse,
              autoArrangeProfileWindows: autoLogin.autoArrangeProfileWindows,
              accountsSource,
              extensionBridge: "enabled",
              profileStartupUrlNonceEnabled: true,
              mappings: prepared.names.map((name, index) => ({
                profile: name,
                account: safeChatGptAccountPreview(accounts[index]!),
                nonceMasked: chatGptNonceMappings[index]
                  ? maskNonce(chatGptNonceMappings[index].nonce)
                  : undefined
              }))
            }
          : { enabled: false },
        creationSettings: goLoginCreationSummary(creationSettings),
        requiredSettingsReadback: false
      }
    });
    for (const [index, name] of prepared.names.entries()) {
      await logger.write({
        action: "quick-create:pending",
        profile: name,
        status: "planned",
        message: "Waiting to create"
      });
      const proxy = prepared.proxies[index];
      if (proxy) {
        const provider = prepared.proxySources[index];
        const providerLabel = provider === "cliproxy"
          ? "Cliproxy"
          : provider === "novproxy" ? "NovProxy" : "Pasted proxy";
        await logger.write({
          action: "proxy:assign:start",
          profile: name,
          status: "planned",
          message: `${providerLabel} credential allocated for this profile`,
          details: {
            provider,
            proxy: prepared.proxyPreviews[index] ?? (hasProxyCredentials(proxy) ? maskProxy(proxy) : `${proxy.host}:${proxy.port}`)
          }
        });
      }
    }
    if (autoLogin.enabled) {
      const effectiveAccountReuse = executionPolicy.autoCreateConfirmation === undefined && Boolean(autoLogin.allowAccountReuse);
      const assignments = await reserveQuickCreateAssignments(
        prepared.names.map((profile, index) => ({ profile, account: accounts[index]! })),
        { supervised: executionPolicy.autoCreateConfirmation !== undefined,
          createdJobId, allowAccountReuse: autoLogin.allowAccountReuse,
          onAssignments: executionPolicy.onAccountAssignments }
      );
      await logger.write({
        action: "chatgpt:account-assignments",
        status: effectiveAccountReuse ? "warning" : "success",
        message: effectiveAccountReuse
          ? "Account reuse was explicitly enabled for this Quick Create run"
          : "Account assignments were reserved without storing credentials",
        details: {
          allowAccountReuse: effectiveAccountReuse,
          assignments: assignments.map((assignment) => ({
            profile: assignment.profile,
            correlationId: `${assignment.correlationId.slice(0, 10)}…`
          }))
        }
      });
    }
    await logger.write({ action: "gologin:create-batch-start", status: "started", details: { requested: quantity } });
    await executionPolicy.autoCreateConfirmation?.intent(createdJobId, prepared.names);
    const result = await createProfiles(page, config, logger, true, signal, {
      verificationMode: mode.proxyMode === "direct" ? "fast-create" : "proxy-pre-submit",
      applyAdvancedDuringCreate: true,
      ...profileCreationPolicy,
      // Auto Create already applies the complete creation policy before the
      // submit. Reopening every profile's settings adds a second UI pass and
      // can delay or lose the exact profile-to-login handoff. Immutable
      // identity/row evidence remains required; only redundant post-create
      // settings readback is skipped.
      requireSettingsReadback: !skipSettingsReadback && Boolean(executionPolicy.trialNoiNetworkVerifier),
      jobId: createdJobId
    });
    await executionPolicy.autoCreateConfirmation?.outcome(createdJobId, result.outcomes,
      (name, id) => readVerifiedProfileIdentity(page, name, id, 5_000, true));
    await logger.write({ action: "gologin:create-batch-complete", status: result.failed || result.unknown ? "warning" : "success",
      details: { requested: result.requested, success: result.success, failed: result.failed, unknown: result.unknown } });
    await creationUiTrace?.setPhase("post_creation");
    actionTrace.setContext({ phase: "post_creation", profile: undefined, attemptId: undefined });
    const fingerprintRegistration = !registerFingerprintProfiles
      ? { entries: [], failures: [] }
      : await registerQuickCreateFingerprintProfiles(page, result.outcomes, createdJobId);
    const fingerprintMeasurementFailures: Array<{ profileName: string; code: string; message: string }> = [];
    const fingerprintEntries = [];
    for (const registered of fingerprintRegistration.entries) {
      try {
        signal?.throwIfAborted();
        await measureObservedFingerprint({
          profileId: registered.profileId,
          profileName: registered.profileName,
          phase: "A"
        }, settings, logger, signal);
        const measured = await measureObservedFingerprint({
          profileId: registered.profileId,
          profileName: registered.profileName,
          phase: "B"
        }, settings, logger, signal);
        fingerprintEntries.push(measured);
      } catch (error) {
        fingerprintMeasurementFailures.push({
          profileName: registered.profileName,
          code: error && typeof error === "object" && "code" in error
            && typeof error.code === "string" && /^[A-Z][A-Z0-9_]+$/.test(error.code)
            ? error.code
            : "FINGERPRINT_MEASUREMENT_UNKNOWN",
          message: error instanceof Error ? error.message : String(error)
        });
      }
    }
    const fingerprintFailures = [...fingerprintRegistration.failures, ...fingerprintMeasurementFailures];
    const fingerprintVerification: FingerprintVerificationStatus = !registerFingerprintProfiles
      ? "unknown"
      : fingerprintRegistration.entries.length === 0
        ? "failed"
        : fingerprintFailures.length ? "partial" : "unknown";
    await logger.write({
      action: "fingerprint:registered",
      status: fingerprintFailures.length ? "warning" : "unknown",
      message: !registerFingerprintProfiles
        ? "Fingerprint registration was skipped for this creation flow"
        : fingerprintFailures.length
          ? `${fingerprintEntries.length} profile(s) measured through Run B; ${fingerprintFailures.length} verification operation(s) need attention`
          : `${fingerprintEntries.length} profile(s) measured through Run B; restart GoLogin manually before Run C`,
      details: {
        verification: fingerprintVerification,
        required: registerFingerprintProfiles,
        skipped: !registerFingerprintProfiles,
        rowConfirmation: "enabled",
        accountReuse: "allowed",
        requireUniqueAccount: QUICK_CREATE_ACCOUNT_POLICY.requireUniqueAccount,
        profiles: fingerprintEntries.map((entry) => ({
          profileId: entry.profileId,
          profileName: entry.profileName,
          status: entry.status
        })),
        failures: fingerprintFailures
      }
    });
    if (prepared.country) {
      for (const outcome of result.outcomes) {
        const index = prepared.names.indexOf(outcome.name);
        const proxy = index >= 0 ? prepared.proxies[index] : undefined;
        const provider = index >= 0 ? prepared.proxySources[index] : undefined;
        if (
          outcome.status !== "success"
          || !proxy
          || !hasProxyCredentials(proxy)
          || (provider !== "novproxy" && provider !== "cliproxy")
        ) continue;
        const protocol = provider === "cliproxy" ? settings.cliproxy.protocol : settings.novProxy.protocol;
        const providerLabel = provider === "cliproxy" ? "Cliproxy" : "NovProxy";
        await recordProfileProxy(outcome.name, prepared.country, protocol, proxy, false, provider);
        await logger.write({
          action: "proxy:assign:complete",
          profile: outcome.name,
          status: "success",
          message: `${providerLabel} credential was verified before submit and cached with password masked`,
          details: { provider, proxy: maskProxy(proxy) }
        });
      }
    }
    const successfulPairs = result.outcomes.flatMap((outcome) => {
      // A matching form input is not proof that GoLogin persisted the internal
      // URL. Auto Create keeps the exact row/ID binding as its start gate;
      // its policy intentionally skips the redundant settings reopen pass.
      if (executionPolicy.trialNoiNetworkVerifier
        && !canStartTrialNoiProfile(outcome, !skipSettingsReadback)) return [];
      if (autoLogin.enabled && !isConfirmedQuickCreateProfileOutcome(outcome)) return [];
      if (outcome.status !== "success") return [];
      const index = prepared.names.indexOf(outcome.name);
      if (index < 0 || !accounts[index]) return [];
      const mapping = chatGptNonceMappings.find((item) => item.profile === outcome.name);
      return [{
        profile: {
          name: outcome.name,
          profileId: outcome.confirmedProfileId,
          extensionNonce: mapping?.nonce,
          bootstrapAttemptId: mapping?.bootstrapAttemptId,
          startupUrl: mapping?.startupUrl
        },
        account: accounts[index]
      }];
    });
    if (autoLogin.enabled && successfulPairs.length) await creationUiTrace?.setPhase("login");
    actionTrace.setContext({ phase: autoLogin.enabled ? "login" : "post_creation", profile: undefined, attemptId: undefined });
    if (successfulPairs.length && executionPolicy.onRuntimeProfiles) {
      await executionPolicy.onRuntimeProfiles(successfulPairs.map((pair) => ({ ...pair.profile })));
    }
    await logger.write({ action: "gologin:auto-login-plan", status: "planned", details: {
      enabled: autoLogin.enabled, eligibleProfiles: successfulPairs.length, requested: quantity,
      maxParallel: autoLogin.maxParallelLogin
    } });
    const chatGptLoginPromise = autoLogin.enabled && successfulPairs.length
      ? loginChatGptForCreatedProfilesBatch({
          createdProfiles: successfulPairs.map((pair) => pair.profile),
          accounts: successfulPairs.map((pair) => pair.account),
          maxParallel: autoLogin.maxParallelLogin,
          autoArrangeProfileWindows: autoLogin.autoArrangeProfileWindows,
          validationScenario: autoLogin.validationScenario,
          autoCreateOfferGate: executionPolicy.autoCreateOfferGate === true,
          onAutoCreateWorkflowStarted: executionPolicy.onAutoCreateWorkflowStarted,
          onAutoCreatePaymentSuccess: executionPolicy.onAutoCreatePaymentSuccess,
          onAutoCreateLoginReceipt: executionPolicy.onAutoCreateLoginReceipt,
          onTrialNoiTerminal: executionPolicy.onTrialNoiTerminal,
          trialNoiNetworkVerifier: executionPolicy.trialNoiNetworkVerifier,
          noiProxyRequestId: executionPolicy.trialNoiProxyRequestId,
          noiAuthority: executionPolicy.noiAuthority,
          trialNoiBootstrapVerifier: executionPolicy.trialNoiBootstrapVerifier,
          trialNoiBootstrapObserver: executionPolicy.trialNoiBootstrapObserver,
          onLoginUiReady: executionPolicy.onLoginUiReady,
          onProfileLaunchUiReady: executionPolicy.onProfileLaunchUiReady,
          postLaunchGoLoginUi: executionPolicy.postLaunchGoLoginUi,
          settings,
          goLoginPage: page,
          logger,
          signal,
          placementProfileNames: executionPolicy.loginPlacementIndex === undefined ? [
            ...(executionPolicy.additionalLoginPlacementProfileNames ?? []),
            ...successfulPairs.map((pair) => pair.profile.name)
          ] : successfulPairs.map((pair) => pair.profile.name),
          fixedPlacementRows: executionPolicy.loginPlacementRows,
          ...(executionPolicy.loginPlacementIndex === undefined ? {} : {
            fixedPlacementIndices: Object.fromEntries(successfulPairs.map((pair) =>
              [pair.profile.name, executionPolicy.loginPlacementIndex!]))
          })
        }) : undefined;
    if (chatGptLoginPromise) executionPolicy.onLoginStarted?.(chatGptLoginPromise,
      successfulPairs.map((pair) => ({ ...pair.profile })));
    const chatGptLogin = await chatGptLoginPromise;
    return {
      status: quickCreateCompletionStatus(result, chatGptLogin, signal?.aborted, fingerprintVerification, registerFingerprintProfiles),
      quantity,
      names: prepared.names,
      result,
      proxyMode: mode.proxyMode,
      country: prepared.country,
      chatGptLogin,
      fingerprintVerification: {
        status: fingerprintVerification,
        required: registerFingerprintProfiles,
        skipped: !registerFingerprintProfiles,
        accountReuseAllowed: QUICK_CREATE_ACCOUNT_POLICY.allowAccountReuse,
        requireUniqueAccount: QUICK_CREATE_ACCOUNT_POLICY.requireUniqueAccount,
        entries: fingerprintEntries,
        failures: fingerprintFailures
      }
    };
  } finally {
    scrubAccounts(accounts);
    await creationUiTrace?.dispose();
    await actionTrace?.dispose();
  }
}
