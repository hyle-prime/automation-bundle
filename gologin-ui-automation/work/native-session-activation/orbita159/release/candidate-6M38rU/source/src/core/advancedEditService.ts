import { capturePage } from "../utils/screenshots.js";
import type { Logger } from "../utils/logger.js";
import {
  applyAdvancedFields,
  mergedAdvanced,
  openAdvancedTab,
  openExistingProfileSettings,
  saveExistingProfileSettings,
  verifyAdvancedFieldsPersisted
} from "../gologin/advancedSettings.js";
import { buildPlan } from "../planner.js";
import { loadValidatedAutomationConfig } from "./configService.js";
import { prepareConfigExecution } from "./execution.js";
import { sessionManager } from "./session.js";
import { operationOutcome } from "./operationOutcome.js";
import type { ItemOutcome, RuntimeSettings } from "./types.js";
import {
  ProfileNotFoundError,
  SelectorNotSupportedError,
  VerificationUnknownError
} from "./automationErrors.js";

export async function runAdvancedEdit(
  configPath: string,
  settings: RuntimeSettings,
  logger: Logger,
  execute: boolean,
  signal?: AbortSignal,
  allowDryRunFlag = false
) {
  const loaded = await loadValidatedAutomationConfig(configPath);
  await prepareConfigExecution(loaded.path, loaded.config.dryRun, execute, allowDryRunFlag);
  const plan = buildPlan(loaded.config);
  if (!execute) {
    await logger.write({
      action: "edit",
      status: "planned",
      message: `${plan.perProfileAdvanced.length} profiles require Advanced edits`,
      details: { profiles: plan.perProfileAdvanced }
    });
    return { status: "success" as const, profiles: plan.perProfileAdvanced, executed: false };
  }

  const { page } = await sessionManager.get(settings, signal);
  const items: ItemOutcome[] = [];
  for (const [index, profile] of loaded.config.profiles.entries()) {
    if (signal?.aborted) {
      for (const remaining of loaded.config.profiles.slice(index)) {
        items.push({ id: remaining.name, phase: "advanced-edit", status: "stopped" });
      }
      break;
    }
    try {
      if (!(await openExistingProfileSettings(page, profile))) {
        const notFound = new ProfileNotFoundError(profile.name);
        await logger.write({
          action: "edit:open",
          profile: profile.name,
          status: "warning",
          message: "Profile was not found in the visible table"
        });
        items.push({
          id: profile.name,
          phase: "select-profile",
          status: "failed",
          error: { code: notFound.code, message: notFound.message, retryable: false }
        });
        continue;
      }
      if (!(await openAdvancedTab(page))) {
        throw new SelectorNotSupportedError(`Advanced tab could not be opened for ${profile.name}`);
      }
      await applyAdvancedFields(page, profile.name, mergedAdvanced(profile), logger);
      await saveExistingProfileSettings(page, settings.timeoutMs);
      signal?.throwIfAborted();
      const verified = await verifyAdvancedFieldsPersisted(page, profile, logger);
      await logger.write({
        action: "edit:complete",
        profile: profile.name,
        status: verified,
        message: verified === "success"
          ? "Advanced settings were saved and verified"
          : "Advanced settings could not be fully verified after saving"
      });
      items.push({
        id: profile.name,
        phase: "verify-advanced",
        status: verified === "success" ? "success" : verified === "failed" ? "failed" : "unknown",
        error: verified === "success" ? undefined : {
          code: verified === "failed" ? "VERIFICATION_FAILED" : "VERIFICATION_UNKNOWN",
          message: verified === "unknown"
            ? new VerificationUnknownError("Advanced settings could not be fully verified after saving.").message
            : "Advanced settings verification failed after saving.",
          retryable: true
        }
      });
    } catch (error) {
      if (signal?.aborted) {
        items.push({ id: profile.name, phase: "advanced-edit", status: "stopped" });
        for (const remaining of loaded.config.profiles.slice(index + 1)) {
          items.push({ id: remaining.name, phase: "advanced-edit", status: "stopped" });
        }
        break;
      }
      const capture = await capturePage(page, `edit-${profile.name}`, settings.screenshotFolder);
      await logger.write({
        action: "edit",
        profile: profile.name,
        status: "error",
        message: error instanceof Error ? error.message : String(error),
        screenshotPath: capture.screenshotPath
      });
      items.push({
        id: profile.name,
        phase: "advanced-edit",
        status: "failed",
        error: {
          code: "ADVANCED_EDIT_FAILED",
          message: error instanceof Error ? error.message : String(error),
          retryable: false
        }
      });
      if (loaded.config.stopOnError || settings.stopOnError) {
        for (const remaining of loaded.config.profiles.slice(index + 1)) {
          items.push({ id: remaining.name, phase: "advanced-edit", status: "skipped" });
        }
        break;
      }
    }
  }
  return operationOutcome(items, { profiles: plan.perProfileAdvanced, executed: true }, signal?.aborted);
}
