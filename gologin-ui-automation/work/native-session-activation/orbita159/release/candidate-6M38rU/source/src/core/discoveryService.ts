import { discover } from "../gologin/discovery.js";
import type { Logger } from "../utils/logger.js";
import { sessionManager } from "./session.js";
import type { RuntimeSettings } from "./types.js";

export async function runDiscovery(
  settings: RuntimeSettings,
  logger: Logger,
  signal?: AbortSignal
) {
  signal?.throwIfAborted();
  const { launch, page } = await sessionManager.get(settings, signal);
  const result = await discover(page);
  await logger.write({
    action: "discover",
    status: result.loggedIn ? "success" : "warning",
    message: result.loggedIn ? "GoLogin is logged in" : "Login could not be confirmed",
    screenshotPath: result.screenshotPath,
    details: { ...result, appPath: launch.appPath, endpoint: launch.endpoint }
  });
  return { ...result, appPath: launch.appPath, endpoint: launch.endpoint };
}
