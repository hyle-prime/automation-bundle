import { buildPlan } from "../planner.js";
import { recordConfigDryRun } from "../utils/safety.js";
import type { Logger } from "../utils/logger.js";
import { loadValidatedAutomationConfig } from "./configService.js";
import { runDiscovery } from "./discoveryService.js";
import type { DryRunResult, ExecutionPlan, RuntimeSettings } from "./types.js";

export async function runDryRun(
  configPath: string,
  settings: RuntimeSettings,
  logger: Logger,
  signal?: AbortSignal
): Promise<DryRunResult> {
  const loaded = await loadValidatedAutomationConfig(configPath);
  signal?.throwIfAborted();
  const environment = await runDiscovery(settings, logger, signal);
  const base = buildPlan(loaded.config);
  const batchLimit = settings.batchSize === "auto"
    ? environment.batchLimit
    : settings.batchSize;
  const effectiveBatch = Math.max(1, batchLimit ?? loaded.config.profiles.length ?? 1);
  const advancedCount = base.perProfileAdvanced.length;
  const nativeBatch = environment.nativeMassCreation === "available";
  const createMin = nativeBatch ? Math.ceil(loaded.config.profiles.length / effectiveBatch) * 5 : loaded.config.profiles.length * 10;
  const createMax = nativeBatch ? Math.ceil(loaded.config.profiles.length / effectiveBatch) * 15 : loaded.config.profiles.length * 30;
  const plan: ExecutionPlan = {
    ...base,
    profilesToCreate: loaded.config.profiles.length,
    advancedProfileCount: advancedCount,
    invalidProfileCount: 0,
    batchLimit,
    batchCount: Math.ceil(loaded.config.profiles.length / effectiveBatch),
    estimatedSeconds: {
      min: createMin + advancedCount * 10,
      max: createMax + advancedCount * 30
    }
  };
  const receiptPath = await recordConfigDryRun(loaded.path);
  await logger.write({
    action: "plan",
    status: "planned",
    message: `${plan.profileCount} profiles planned`,
    details: { configPath: loaded.path, receiptPath, environment, plan }
  });
  return { configPath: loaded.path, receiptPath, environment, plan };
}
