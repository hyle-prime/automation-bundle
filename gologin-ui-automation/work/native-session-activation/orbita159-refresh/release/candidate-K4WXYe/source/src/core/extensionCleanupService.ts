import { removeExtension } from "../gologin/bulkActions.js";
import type { Logger } from "../utils/logger.js";
import { assertValueDryRun, recordValueDryRun } from "../utils/safety.js";
import { sessionManager } from "./session.js";
import type { RuntimeSettings } from "./types.js";

export async function runExtensionCleanup(
  extension: string,
  settings: RuntimeSettings,
  logger: Logger,
  execute: boolean,
  signal?: AbortSignal
) {
  const normalized = extension.trim();
  if (!normalized) throw new Error("Extension name is required.");
  const receiptKey = `remove-extension:${normalized.toLowerCase()}`;
  if (execute) await assertValueDryRun(receiptKey);
  else await recordValueDryRun(receiptKey);
  signal?.throwIfAborted();
  const { page } = await sessionManager.get(settings, signal);
  await removeExtension(page, normalized, logger, execute, signal);
  return { extension: normalized, executed: execute };
}
