import { AutomationConfigSchema } from "../config/schema.js";
import {
  applyAdvancedFields,
  openExistingProfileSettings,
  saveExistingProfileSettings
} from "../gologin/advancedSettings.js";
import { startProfile, stopProfile, stopOwnedVerifiedProfile, readProfileRuntime, readVerifiedProfileIdentity } from "../gologin/profileRuntime.js";
import { configureProfileProxy, verifyProxyBeforeSave, verifyProxyOnOpenPage } from "../gologin/proxySettings.js";
import { Logger } from "../utils/logger.js";
import { atomicWriteFile, readJsonStrict } from "../utils/atomicFile.js";
import { unlink } from "node:fs/promises";
import { join } from "node:path";
import { parseCountryFromProfileName } from "./countries.js";
import {
  fetchNovProxyCredentials,
  maskProxy,
  resolveNovProxyKey
} from "./novProxyService.js";
import { getCachedProfileProxy, recordProfileProxy } from "./profileProxyCacheService.js";
import {
  assertProxyPortsMatchReservation,
  reserveProxyPortRange
} from "./proxyPortReservationService.js";
import type { ProfileProxyProvider, ProxyCredential } from "./proxyTypes.js";
import { sessionManager } from "./session.js";
import type { RotateProxyRequest, RotateProxyResult, RuntimeSettings } from "./types.js";

type RuntimeState = "running" | "stopped" | "unknown";

export function assertNovProxyRotationProvider(
  profile: string,
  provider: ProfileProxyProvider | undefined
): void {
  if (provider && provider !== "novproxy") {
    throw new Error(`Rotate Proxy currently supports NovProxy profiles only; ${profile} uses ${provider}.`);
  }
}

interface RotateRecoveryJournal {
  version: 1;
  profile: string;
  phase: "stop-requested" | "stopped";
  updatedAt: string;
}

function recoveryJournalPath(): string {
  const base = process.env.LOCALAPPDATA || process.env.XDG_STATE_HOME || process.env.TMP || ".";
  return join(base, "GoLogin UI Automation", "rotate-recovery.json");
}

function isRecoveryJournal(value: unknown): value is RotateRecoveryJournal {
  if (!value || typeof value !== "object") return false;
  const journal = value as Partial<RotateRecoveryJournal>;
  return journal.version === 1
    && typeof journal.profile === "string"
    && (journal.phase === "stop-requested" || journal.phase === "stopped")
    && typeof journal.updatedAt === "string";
}

async function writeRecoveryJournal(profile: string, phase: RotateRecoveryJournal["phase"]): Promise<void> {
  await atomicWriteFile(recoveryJournalPath(), JSON.stringify({
    version: 1,
    profile,
    phase,
    updatedAt: new Date().toISOString()
  } satisfies RotateRecoveryJournal));
}

async function clearRecoveryJournal(): Promise<void> {
  await unlink(recoveryJournalPath()).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
}

export interface RestartCompensationResult<T> {
  mutation?: T;
  mutationError?: unknown;
  stopStatus?: RuntimeState;
  stoppedByOperation: boolean;
  restartStatus?: RuntimeState;
  recoveryError?: unknown;
}

export async function withProfileRestartCompensation<T>({
  wasRunning,
  stop,
  mutate,
  restart
}: {
  wasRunning: boolean;
  stop: () => Promise<RuntimeState>;
  mutate: () => Promise<T>;
  restart: () => Promise<RuntimeState>;
}): Promise<RestartCompensationResult<T>> {
  const result: RestartCompensationResult<T> = { stoppedByOperation: false };
  if (wasRunning) {
    result.stoppedByOperation = true;
    try {
      result.stopStatus = await stop();
      if (result.stopStatus === "running") result.stoppedByOperation = false;
      if (result.stopStatus !== "stopped") {
        result.mutationError = new Error(`Profile stop could not be verified: ${result.stopStatus}`);
      }
    } catch (error) {
      result.mutationError = error;
    }
  }

  try {
    if (!result.mutationError) result.mutation = await mutate();
  } catch (error) {
    result.mutationError = error;
  } finally {
    if (result.stoppedByOperation) {
      try {
        result.restartStatus = await restart();
      } catch (error) {
        result.recoveryError = error;
      }
    }
  }
  return result;
}

export async function rotateProfileProxy(
  settings: RuntimeSettings,
  request: RotateProxyRequest,
  signal?: AbortSignal
): Promise<RotateProxyResult> {
  const logger = new Logger("rotate-proxy", settings.logFolder);
  const profile = request.profile.trim();
  const country = (request.country ?? parseCountryFromProfileName(profile) ?? "").toUpperCase();
  const verificationMode = request.verificationMode ?? "fast-pre-submit";
  if (!profile) throw new Error("Profile name is required.");
  if (!country) throw new Error("Could not parse a country from this profile name. Choose a country before rotating.");

  await logger.write({
    action: "proxy:rotate:start",
    profile,
    status: "started",
    message: `Rotating proxy for ${country}`
  });
  await logger.write({
    action: "proxy:rotate:confirm",
    profile,
    status: request.confirmRestart ? "success" : "failed",
    message: request.confirmRestart
      ? "Restart interruption was confirmed"
      : "Restart interruption was not confirmed"
  });
  if (!request.confirmRestart) {
    throw new Error("Proxy rotation requires confirmation because the profile may be stopped and restarted.");
  }

  const cachedBefore = await getCachedProfileProxy(profile);
  assertNovProxyRotationProvider(profile, cachedBefore?.provider);
  const keyStatus = await resolveNovProxyKey(settings.novProxy);
  if (!keyStatus.key) throw new Error("NovProxy API key is not configured.");
  const reservation = await reserveProxyPortRange({
    provider: "novproxy",
    configuredStartingPort: settings.novProxy.startingPort,
    quantity: 1,
    purpose: "rotate-proxy"
  });
  const startingPort = reservation.startingPort;
  const proxies = await fetchNovProxyCredentials({
    key: keyStatus.key,
    country,
    state: settings.novProxy.state,
    city: settings.novProxy.city,
    port: startingPort,
    protocol: settings.novProxy.protocol,
    num: 1
  }, logger);
  assertProxyPortsMatchReservation(proxies, reservation);
  const proxy = proxies[0];
  if (!proxy) throw new Error("NovProxy did not return a proxy.");

  const { page } = await sessionManager.get(settings, signal);
  const pendingRecovery = await readJsonStrict(recoveryJournalPath(), isRecoveryJournal);
  if (pendingRecovery) {
    await logger.write({
      action: "proxy:rotate:pending-recovery",
      profile: pendingRecovery.profile,
      status: "warning",
      message: `Detected interrupted rotate recovery from ${pendingRecovery.updatedAt}; checking profile runtime before new mutation`
    });
    const pendingRuntime = await readProfileRuntime(page, pendingRecovery.profile);
    if (pendingRuntime?.status !== "running") {
      const recovered = await startProfile(page, pendingRecovery.profile, settings.timeoutMs);
      if (recovered !== "running") {
        throw new Error(`Pending rotate recovery could not restart ${pendingRecovery.profile}; new rotation was refused.`);
      }
    }
    await clearRecoveryJournal();
  }
  const beforeRuntime = await readProfileRuntime(page, profile);
  const wasRunning = beforeRuntime?.status === "running";
  const proxyProfile = AutomationConfigSchema.parse({
    profiles: [{
      name: profile,
      proxy: {
        type: settings.novProxy.protocol,
        host: proxy.host,
        port: proxy.port,
        username: proxy.username,
        password: proxy.password
      }
    }]
  }).profiles[0]!;
  const compensated = await withProfileRestartCompensation({
    wasRunning,
    stop: async () => {
      await writeRecoveryJournal(profile, "stop-requested");
      await logger.write({
        action: "proxy:rotate:stop-profile",
        profile,
        status: "started",
        message: "Stopping selected profile before proxy update"
      });
      const stopped = await stopProfile(page, profile, settings.timeoutMs);
      if (stopped === "stopped") await writeRecoveryJournal(profile, "stopped");
      if (stopped === "running") await clearRecoveryJournal();
      await logger.write({
        action: "proxy:rotate:stop-profile",
        profile,
        status: stopped === "stopped" ? "success" : "unknown",
        message: stopped === "stopped" ? "Selected profile stopped" : "Stopped state could not be verified"
      });
      return stopped;
    },
    mutate: async () => {
      signal?.throwIfAborted();
      await logger.write({
        action: "proxy:rotate:update-profile",
        profile,
        status: "started",
        message: "Opening profile settings and updating proxy"
      });
      if (!(await openExistingProfileSettings(page, proxyProfile))) {
        throw new Error(`Could not open settings for ${profile}.`);
      }
      await configureProfileProxy(page, profile, proxyProfile.proxy, logger, "proxy:rotate:update-profile");
      const preSubmitVerified = await verifyProxyBeforeSave(page, proxyProfile, logger, "proxy:rotate:pre-submit");
      await logger.write({
        action: "proxy:rotate:pre-submit",
        profile,
        status: preSubmitVerified,
        message: preSubmitVerified === "success"
          ? "New proxy was verified before save"
          : "New proxy could not be fully verified before save",
        details: { verificationMode, proxy: maskProxy(proxy) }
      });
      if (preSubmitVerified !== "success") {
        throw new Error("Proxy fields did not verify before Save; rotate was not saved.");
      }
      signal?.throwIfAborted();
      await saveExistingProfileSettings(page, settings.timeoutMs);
      const savedRuntime = await readProfileRuntime(page, profile);
      const saveAccepted = Boolean(savedRuntime);
      await logger.write({
        action: "proxy:rotate:save",
        profile,
        status: saveAccepted ? "success" : "unknown",
        message: saveAccepted
          ? "Save was accepted and the profile row is visible"
          : "Save returned to the list, but the profile row could not be confirmed"
      });
      if (!saveAccepted) {
        return { status: "unknown" as const, maskedProxy: maskProxy(proxy) };
      }

      if (verificationMode === "post-save-readback") {
        if (!(await openExistingProfileSettings(page, proxyProfile))) {
          throw new Error(`Could not reopen settings for ${profile} after proxy update.`);
        }
        const verified = await verifyProxyOnOpenPage(page, proxyProfile, logger, "proxy:rotate:verify");
        await logger.write({
          action: "proxy:rotate:verify",
          profile,
          status: verified,
          message: verified === "success"
            ? "New proxy was verified after save"
            : "New proxy could not be fully verified after save",
          details: { verificationMode, proxy: maskProxy(proxy) }
        });
        if (verified !== "success") return { status: verified, maskedProxy: maskProxy(proxy) };
      }

      signal?.throwIfAborted();
      const cached = await recordProfileProxy(profile, country, settings.novProxy.protocol, proxy, true, "novproxy");
      return { status: "success" as const, maskedProxy: cached.maskedProxy };
    },
    restart: async () => {
      await logger.write({
        action: "proxy:rotate:start-profile",
        profile,
        status: "started",
        message: "Restarting selected profile during recovery"
      });
      const started = await startProfile(page, profile, settings.timeoutMs);
      if (started === "running") await clearRecoveryJournal();
      await logger.write({
        action: "proxy:rotate:start-profile",
        profile,
        status: started === "running" ? "success" : "unknown",
        message: started === "running" ? "Selected profile restarted" : "Restarted state could not be verified"
      });
      return started;
    }
  });

  const proxyUpdate = signal?.aborted
    ? "stopped"
    : compensated.mutation?.status ?? "failed";
  const restartRecovery = !compensated.stoppedByOperation
    ? "not-needed"
    : compensated.recoveryError
      ? "failed"
      : compensated.restartStatus === "running"
        ? "success"
        : "unknown";
  const restarted = restartRecovery === "success";
  const status: RotateProxyResult["status"] = proxyUpdate === "stopped"
    ? "stopped"
    : proxyUpdate === "success" && (restartRecovery === "success" || restartRecovery === "not-needed")
      ? "success"
      : proxyUpdate === "unknown" && restartRecovery === "not-needed"
        ? "unknown"
        : proxyUpdate === "success" || restartRecovery === "success"
          ? "partial"
          : "failed";
  const mutationError = compensated.mutationError instanceof Error
    ? compensated.mutationError.message
    : compensated.mutationError ? String(compensated.mutationError) : undefined;
  const recoveryError = compensated.recoveryError instanceof Error
    ? compensated.recoveryError.message
    : compensated.recoveryError ? String(compensated.recoveryError) : undefined;
  await logger.write({
    action: "proxy:rotate:complete",
    profile,
    status: status === "success" ? "success" : status === "failed" ? "failed" : "unknown",
    message: `Proxy update ${proxyUpdate}; restart recovery ${restartRecovery}`,
    details: { verificationMode, proxy: compensated.mutation?.maskedProxy ?? maskProxy(proxy), stoppedByOperation: compensated.stoppedByOperation }
  });

  return {
    profile,
    country,
    status,
    previousProxy: cachedBefore?.maskedProxy ?? null,
    currentProxy: compensated.mutation?.maskedProxy ?? null,
    wasRunning,
    restarted,
    stoppedByOperation: compensated.stoppedByOperation,
    proxyUpdate,
    restartRecovery,
    mutationError,
    recoveryError,
    verificationMode,
    logPath: logger.logPath,
    message: `Proxy update ${proxyUpdate}; restart recovery ${restartRecovery}.`
  };
}

/** Update an exact Auto Create profile while leaving it verified stopped. The caller
 * owns any subsequent Run/login admission and can therefore register bridge state first. */
export async function replaceAutoCreateProfileProxy(
  settings: RuntimeSettings,
  input: {
    profileName: string;
    profileId: string;
    operationId: string;
    country: string;
    protocol: "socks5" | "http";
    proxy: Pick<ProxyCredential, "host" | "port"> & Partial<Pick<ProxyCredential, "username" | "password">>;
    startupUrl?: string;
    shouldMutate?: () => boolean;
    verifyProcess?: () => Promise<boolean>;
    verifyAbsent?: () => Promise<boolean>;
  },
  logger: Logger,
  signal?: AbortSignal
): Promise<{ status: "stopped"; maskedProxy: string }> {
  if (!/^[a-f0-9]{24}$/.test(input.profileId)) throw new Error("Auto Create proxy replacement requires a confirmed profile ID.");
  if (!input.operationId) throw new Error("Auto Create proxy replacement requires operation ownership.");
  const { shouldMutate, verifyProcess, verifyAbsent } = input;
  if (!shouldMutate || !verifyAbsent) throw new Error("Auto Create proxy replacement requires process and ownership evidence.");
  const current = () => !signal?.aborted && shouldMutate() === true;
  const assertCurrent = () => {
    signal?.throwIfAborted();
    if (!current()) throw new Error("Auto Create proxy replacement lost its workflow fence.");
  };
  const assertAbsent = async () => {
    assertCurrent();
    if (await verifyAbsent() !== true) throw new Error("Auto Create proxy replacement requires confirmed process absence.");
    assertCurrent();
  };
  assertCurrent();
  const { page } = await sessionManager.get(settings, signal);
  assertCurrent();
  const before = await readVerifiedProfileIdentity(page, input.profileName, input.profileId, settings.timeoutMs);
  assertCurrent();
  if (before.status === "running") {
    if (!verifyProcess) throw new Error("Auto Create proxy replacement requires verified process ownership.");
    const stopped = await stopOwnedVerifiedProfile(page, {
      identity: before, operationToken: input.operationId, startedByOperation: true
    }, input.operationId, settings.timeoutMs, current, async () => await verifyProcess() === true);
    if (stopped !== "stopped") throw new Error("Auto Create could not verify stopped state.");
  } else if (before.status !== "stopped") {
    throw new Error("Auto Create proxy replacement refused an unknown runtime state.");
  }
  await assertAbsent();
  const assertTarget = () => {
    assertCurrent();
    if (new URL(page.url()).hash !== "#/update/" + input.profileId) {
      throw new Error("Auto Create proxy replacement settings identity mismatch.");
    }
  };
  const profile = AutomationConfigSchema.parse({ profiles: [{
    name: input.profileName,
    proxy: { type: input.protocol, host: input.proxy.host, port: input.proxy.port,
      ...(input.proxy.username ? { username: input.proxy.username } : {}),
      ...(input.proxy.password ? { password: input.proxy.password } : {}) }
  }] }).profiles[0]!;
  if (!(await openExistingProfileSettings(page, profile))) throw new Error(`Could not open settings for ${input.profileName}.`);
  await assertAbsent();
  assertTarget();
  await configureProfileProxy(page, input.profileName, profile.proxy, logger, "auto-create:proxy:update");
  if (input.startupUrl) {
    assertTarget();
    await applyAdvancedFields(page, input.profileName, { startUrl: input.startupUrl }, logger, true);
  }
  assertTarget();
  await saveExistingProfileSettings(page, settings.timeoutMs, { verify: assertAbsent, assertTarget });
  assertCurrent();
  const after = await readVerifiedProfileIdentity(page, input.profileName, input.profileId, settings.timeoutMs);
  if (after.status !== "stopped") throw new Error("Auto Create proxy replacement did not remain stopped after Save.");
  await assertAbsent();
  assertCurrent();
  return { status: "stopped", maskedProxy: `${input.proxy.host}:${input.proxy.port}` };
}
