import { readDefaultsJson } from "../config/json.js";
import { applyDefaultSettings } from "../gologin/defaultSettings.js";
import type { Logger } from "../utils/logger.js";
import { recordConfigDryRun } from "../utils/safety.js";
import { prepareConfigExecution } from "./execution.js";
import { sessionManager } from "./session.js";
import type { RuntimeSettings } from "./types.js";

export async function runDefaultSettings(
  configPath: string,
  settings: RuntimeSettings,
  logger: Logger,
  execute: boolean,
  signal?: AbortSignal,
  allowDryRunFlag = false
) {
  const loaded = await readDefaultsJson(configPath);
  if (!execute) {
    const receiptPath = await recordConfigDryRun(configPath);
    await logger.write({
      action: "defaults",
      status: "planned",
      message: "Default settings validated; no UI values changed.",
      details: { receiptPath, defaults: loaded.defaults }
    });
    return { status: "success" as const, receiptPath, defaults: loaded.defaults };
  }
  await prepareConfigExecution(configPath, loaded.dryRun, true, allowDryRunFlag);
  signal?.throwIfAborted();
  const { page } = await sessionManager.get(settings, signal);
  const outcome = await applyDefaultSettings(page, loaded.defaults, logger);
  return { ...outcome, data: { defaults: loaded.defaults } };
}
