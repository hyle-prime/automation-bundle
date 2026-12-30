import { readBulkJson } from "../config/json.js";
import { bulkEdit } from "../gologin/bulkActions.js";
import type { Logger } from "../utils/logger.js";
import { prepareConfigExecution } from "./execution.js";
import { sessionManager } from "./session.js";
import type { RuntimeSettings } from "./types.js";

export async function runBulkAction(
  configPath: string,
  settings: RuntimeSettings,
  logger: Logger,
  execute: boolean,
  signal?: AbortSignal,
  allowDryRunFlag = false
) {
  const config = await readBulkJson(configPath);
  await prepareConfigExecution(configPath, config.dryRun, execute, allowDryRunFlag);
  signal?.throwIfAborted();
  const { page } = await sessionManager.get(settings, signal);
  const outcome = await bulkEdit(page, config, logger, execute, signal);
  return {
    ...outcome,
    data: { profiles: config.profiles, actions: Object.keys(config.actions), executed: execute }
  };
}
