import { randomUUID } from "node:crypto";
import { GpmApiClient, GpmApiError, type GpmStartOptions } from "../gpm/apiClient.js";
import type { GpmProfile } from "../gpm/schemas.js";
import type { Logger } from "../utils/logger.js";
import { EXPECTED_CHATGPT_HELPER_VERSION } from "./chatgptExtensionBridge.js";
import {
  prepareGpmLegacyHelper,
  syncChatGptExtensionToGpmGlobal,
  type ChatGptExtensionSyncTarget
} from "./chatgptExtensionSyncService.js";
import { GpmProvider, gpmProviderInstanceId } from "./browserProviders/gpmProvider.js";
import type { ProfileRef } from "./browserProviders/types.js";
import type { ChatGptRegistrationProfileCreationInput } from "./chatgptRegistrationTypes.js";
import { buildGpmCreateBody, serializeGpmRawProxy } from "./gpmQuickCreateService.js";
import { prepareQuickCreateProfiles } from "./quickCreateService.js";
import { validateGpmLegacyExtensionPaths } from "./gpmExtensionPreflight.js";
import type { QuickCreateOptions, RuntimeSettings } from "./types.js";
import { resolveGpmCreationSettings } from "./gpmCreationPolicy.js";

export type GpmRegistrationProfileCreationStatus = "success" | "failed" | "unknown" | "stopped" | "skipped";

export interface GpmRegistrationProfileCreationItem {
  index: number;
  itemId: string;
  name: string;
  status: GpmRegistrationProfileCreationStatus;
  phase: "preflight" | "create" | "readback";
  profile?: ProfileRef;
  proxyPreview?: string;
  error?: string;
}

export interface GpmRegistrationProfilesResult {
  provider: GpmProvider;
  /** One entry per requested index, in the same order as startupUrls. */
  items: GpmRegistrationProfileCreationItem[];
  /** Exact read-back-confirmed identity at each requested index. */
  profiles: Array<ProfileRef | undefined>;
}

export interface GpmRegistrationProfileDependencies {
  client?: GpmApiClient;
  prepareProfiles?: typeof prepareQuickCreateProfiles;
  prepareLegacyHelper?: typeof prepareGpmLegacyHelper;
  syncGpmHelper?: typeof syncChatGptExtensionToGpmGlobal;
  batchId?: string;
}

export function gpmRegistrationInputTransport(apiVersion: "v1" | "v3"): "browser" | "dom" {
  return apiVersion === "v3" ? "dom" : "browser";
}

function registrationQuickCreateOptions(
  input: ChatGptRegistrationProfileCreationInput | QuickCreateOptions
): QuickCreateOptions {
  return {
    browserProvider: "gpm",
    ...(input.gpmProfile ? { gpmProfile: input.gpmProfile } : {}),
    proxyMode: input.proxyMode,
    country: input.country,
    pastedProxyText: input.pastedProxyText,
    chatGptAutoLogin: {
      enabled: false,
      accountsText: "",
      maxParallelLogin: 1,
      allowAccountReuse: false,
      autoArrangeProfileWindows: false
    }
  };
}

function ambiguousCreateError(error: unknown): error is GpmApiError {
  return error instanceof GpmApiError && ["timeout", "offline", "contract"].includes(error.code);
}

function matchesAmbiguousCreate(
  candidate: GpmProfile,
  name: string,
  correlation: string,
  apiVersion: "v1" | "v3",
  allowMissingCorrelation: boolean
): boolean {
  if (candidate.name !== name) return false;
  // Legacy v3 has no documented note field in its create payload. Names are
  // generated against the complete pre-create list and are unique in-batch.
  return apiVersion === "v3"
    || candidate.note === correlation
    || (allowMissingCorrelation && !candidate.note);
}

function hasDomTransport(rawUrl: string): boolean {
  try {
    const url = new URL(rawUrl);
    if (url.searchParams.get("gla_transport") === "dom") return true;
    return new URLSearchParams(url.hash.replace(/^#/, "")).get("gla_transport") === "dom";
  } catch {
    return false;
  }
}

function readbackMatches(
  profile: GpmProfile,
  expected: { id: string; name: string; rawProxy: string; groupId: string }
): boolean {
  return profile.id === expected.id
    && profile.name === expected.name
    && profile.raw_proxy === expected.rawProxy
    && (!expected.groupId || String(profile.group_id ?? "") === expected.groupId);
}

async function prepareProvider(
  settings: RuntimeSettings,
  logger: Logger,
  signal: AbortSignal | undefined,
  dependencies: GpmRegistrationProfileDependencies
): Promise<{ provider: GpmProvider; groupName?: string }> {
  const apiVersion = settings.gpm.apiVersion;
  if (apiVersion === "v3") await validateGpmLegacyExtensionPaths({ signal });
  const helper: ChatGptExtensionSyncTarget = apiVersion === "v3"
    ? await (dependencies.prepareLegacyHelper ?? prepareGpmLegacyHelper)({ expectedBuildId: EXPECTED_CHATGPT_HELPER_VERSION })
    : await (dependencies.syncGpmHelper ?? syncChatGptExtensionToGpmGlobal)({ expectedBuildId: EXPECTED_CHATGPT_HELPER_VERSION });
  if (helper.status === "failed") throw new Error(helper.error ?? "GPM ChatGPT helper preparation failed.");

  const client = dependencies.client ?? new GpmApiClient({
    host: settings.gpm.host,
    port: settings.gpm.port,
    apiVersion,
    timeoutMs: settings.timeoutMs
  });
  const defaultStartOptions: Pick<GpmStartOptions, "helperExtensionPath" | "languageCode"> = apiVersion === "v3"
    ? { helperExtensionPath: helper.path, languageCode: "th-TH" }
    : {};
  const provider = new GpmProvider(
    client,
    gpmProviderInstanceId(apiVersion, settings.gpm.instanceId),
    defaultStartOptions
  );
  const connection = await provider.inspectConnection(signal);
  if (apiVersion === "v1" && (!connection.helper.installed || !connection.helper.active)) {
    throw new Error("ChatGPT Login Helper is missing or inactive in GPM.");
  }
  const selectedGroup = connection.groupOptions.find((group) => group.id === settings.gpm.groupId);
  if (settings.gpm.groupId && !selectedGroup) {
    throw new Error(`Selected GPM group ${settings.gpm.groupId} is no longer available.`);
  }
  await logger.write({
    action: "registration:gpm-preflight",
    status: "success",
    message: `GPM API and ChatGPT helper are ready: ${connection.sender || "sender unknown"}`,
    details: {
      provider: "gpm",
      apiVersion,
      instanceId: provider.instanceId,
      helperVersion: helper.version,
      inputTransport: gpmRegistrationInputTransport(apiVersion)
    }
  });
  return { provider, groupName: selectedGroup?.name };
}

/**
 * Creates fresh GPM profiles for ChatGPT registration without stopping or
 * deleting any profile that was present before this call.
 */
export async function createGpmRegistrationProfiles(
  quantity: number,
  startupUrls: string[],
  profileCreation: ChatGptRegistrationProfileCreationInput | QuickCreateOptions,
  settings: RuntimeSettings,
  logger: Logger,
  signal?: AbortSignal,
  dependencies: GpmRegistrationProfileDependencies = {}
): Promise<GpmRegistrationProfilesResult> {
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 60) {
    throw new Error("GPM registration quantity must be an integer from 1 to 60.");
  }
  if (startupUrls.length !== quantity || startupUrls.some((url) => !url.trim())) {
    throw new Error(`GPM registration requires exactly ${quantity} non-empty startup URL(s).`);
  }
  if (settings.gpm.apiVersion === "v3" && startupUrls.some((url) => !hasDomTransport(url))) {
    throw new Error("GPMLogin 4 registration startup URLs must use gla_transport=dom.");
  }
  if (settings.gpm.apiVersion === "v3" && !settings.gpm.browserVersion.trim()) {
    throw new Error("GPMLogin 4 requires an explicit installed Chromium version before profile creation.");
  }
  const gpmProfile = resolveGpmCreationSettings(profileCreation.gpmProfile);

  const { provider, groupName } = await prepareProvider(settings, logger, signal, dependencies);
  const existing = await provider.listProfiles(signal);
  const prepareProfiles = dependencies.prepareProfiles ?? prepareQuickCreateProfiles;
  const prepared = await prepareProfiles(
    existing.map((profile) => profile.name),
    quantity,
    settings,
    registrationQuickCreateOptions(profileCreation),
    logger
  );
  if (prepared.profiles.length !== quantity) {
    throw new Error(`GPM registration plan count mismatch: expected ${quantity}, prepared ${prepared.profiles.length}.`);
  }
  const names = prepared.profiles.map((profile) => profile.name);
  if (new Set(names).size !== names.length || names.some((name) => existing.some((profile) => profile.name === name))) {
    throw new Error("GPM registration profile names are not unique against the current instance.");
  }
  const rawProxies = prepared.profiles.map((profile) => serializeGpmRawProxy(profile, settings.gpm.apiVersion));
  if (prepared.proxySource !== "direct" && rawProxies.some((proxy) => !proxy)) {
    throw new Error("GPM registration proxy plan contains a profile without a proxy.");
  }

  const batchId = dependencies.batchId ?? randomUUID();
  const bodies = prepared.profiles.map((planned, index) => ({
    ...buildGpmCreateBody({
      apiVersion: settings.gpm.apiVersion,
      name: planned.name,
      rawProxy: rawProxies[index]!,
      browserVersion: settings.gpm.browserVersion,
      groupId: settings.gpm.groupId,
      groupName,
      correlation: `gla-registration:${batchId}:${index + 1}`,
      gpmProfile
    }),
    startup_urls: startupUrls[index]!
  }));
  const items: GpmRegistrationProfileCreationItem[] = [];

  for (let index = 0; index < quantity; index += 1) {
    const planned = prepared.profiles[index]!;
    const itemId = `${batchId}:${index + 1}`;
    const correlation = `gla-registration:${batchId}:${index + 1}`;
    if (signal?.aborted) {
      items.push({ index, itemId, name: planned.name, status: "stopped", phase: "preflight", error: signal.reason instanceof Error ? signal.reason.message : "Registration profile creation was stopped." });
      continue;
    }
    if (settings.stopOnError && items.some((item) => item.status !== "success")) {
      items.push({ index, itemId, name: planned.name, status: "skipped", phase: "preflight", error: "Not dispatched because an earlier GPM registration profile failed." });
      continue;
    }

    let created: GpmProfile | undefined;
    try {
      await logger.write({
        action: "registration:gpm-create",
        profile: planned.name,
        status: "started",
        message: "Creating a fresh GPM registration profile",
        details: { provider: "gpm", instanceId: provider.instanceId, itemId, index }
      });
      try {
        created = await provider.createProfile(bodies[index]!, signal);
      } catch (error) {
        if (!ambiguousCreateError(error) || signal?.aborted) throw error;
        const matches = (await provider.listProfiles()).filter((candidate) => (
          matchesAmbiguousCreate(
            candidate,
            planned.name,
            correlation,
            settings.gpm.apiVersion,
            error.code === "contract"
          )
        ));
        if (matches.length !== 1) {
          items.push({
            index,
            itemId,
            name: planned.name,
            status: "unknown",
            phase: "create",
            proxyPreview: prepared.proxyPreviews[index],
            error: "Create response was ambiguous and reconciliation did not find one exact profile."
          });
          await logger.write({
            action: "registration:gpm-create",
            profile: planned.name,
            status: "unknown",
            message: "GPM create outcome is ambiguous; the create request was not repeated",
            details: { provider: "gpm", instanceId: provider.instanceId, itemId, index, errorCode: error.code }
          });
          continue;
        }
        created = matches[0]!;
      }

      const readback = await provider.getProfile(created.id, signal);
      const profile: ProfileRef = {
        provider: "gpm",
        instanceId: provider.instanceId,
        profileId: readback.id,
        name: readback.name
      };
      if (!readbackMatches(readback, {
        id: created.id,
        name: planned.name,
        rawProxy: rawProxies[index]!,
        groupId: settings.gpm.groupId
      })) {
        items.push({
          index,
          itemId,
          name: planned.name,
          status: "unknown",
          phase: "readback",
          profile,
          proxyPreview: prepared.proxyPreviews[index],
          error: "GPM profile identity or proxy read-back did not match the create plan."
        });
        await logger.write({
          action: "registration:gpm-create",
          profile: planned.name,
          status: "unknown",
          message: "GPM profile identity or proxy read-back did not match the create plan",
          details: { provider: "gpm", instanceId: provider.instanceId, profileId: profile.profileId, itemId, index }
        });
        continue;
      }
      items.push({ index, itemId, name: planned.name, status: "success", phase: "readback", profile, proxyPreview: prepared.proxyPreviews[index] });
      await logger.write({
        action: "registration:profile-created",
        profile: planned.name,
        status: "success",
        message: "Fresh GPM profile identity and proxy were confirmed by read-back",
        details: { provider: "gpm", instanceId: provider.instanceId, profileId: profile.profileId, itemId, index }
      });
    } catch (error) {
      const stopped = Boolean(signal?.aborted);
      const profile = created ? {
        provider: "gpm" as const,
        instanceId: provider.instanceId,
        profileId: created.id,
        name: created.name
      } : undefined;
      items.push({
        index,
        itemId,
        name: planned.name,
        status: stopped ? "stopped" : created ? "unknown" : "failed",
        phase: created ? "readback" : "create",
        profile,
        proxyPreview: prepared.proxyPreviews[index],
        error: error instanceof Error ? error.message : String(error)
      });
      await logger.write({
        action: "registration:gpm-create",
        profile: planned.name,
        status: stopped ? "warning" : created ? "unknown" : "failed",
        message: error instanceof Error ? error.message : String(error),
        details: { provider: "gpm", instanceId: provider.instanceId, profileId: created?.id, itemId, index }
      });
    }
  }

  return { provider, items, profiles: items.map((item) => item.status === "success" ? item.profile : undefined) };
}
