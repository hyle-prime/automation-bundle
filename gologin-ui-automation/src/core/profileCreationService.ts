import { createProfiles } from "../gologin/profiles.js";
import { startCreationActionTrace } from "../gologin/creationActionTrace.js";
import type { Logger } from "../utils/logger.js";
import { loadValidatedAutomationConfig } from "./configService.js";
import { prepareConfigExecution } from "./execution.js";
import { aggregateOutcomeStatus } from "./operationOutcome.js";
import { sessionManager } from "./session.js";
import type { RuntimeSettings } from "./types.js";

export async function runProfileCreation(
  configPath: string,
  settings: RuntimeSettings,
  logger: Logger,
  execute: boolean,
  signal?: AbortSignal,
  allowDryRunFlag = false
) {
  const loaded = await loadValidatedAutomationConfig(configPath);
  await prepareConfigExecution(loaded.path, loaded.config.dryRun, execute, allowDryRunFlag);
  signal?.throwIfAborted();
  const { page } = await sessionManager.get(settings, signal);
  logger.registerSecrets(loaded.config.profiles.flatMap(profile => [profile.proxy?.password, profile.proxy?.username]));
  const trace = startCreationActionTrace(page, logger, logger.jobId ?? "create-profiles");
  trace.setContext({ phase: "creating" });
  try {
    const result = await createProfiles(trace.page, {
      ...loaded.config,
      stopOnError: loaded.config.stopOnError || settings.stopOnError,
      batchSize: settings.batchSize === "auto" ? loaded.config.batchSize : settings.batchSize
    }, logger, execute, signal);
    const status = execute
      ? aggregateOutcomeStatus(result.outcomes.map((outcome) => ({
          id: outcome.name,
          phase: "create",
          status: outcome.status
        })))
      : "success";
    return { status, profileCount: loaded.config.profiles.length, executed: execute, result };
  } finally {
    await trace.dispose();
  }
}
