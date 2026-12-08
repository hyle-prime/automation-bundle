#!/usr/bin/env node
import "dotenv/config";
import { runQuickCreate } from "../src/core/quickCreateService.js";
import { sessionManager } from "../src/core/session.js";
import { DEFAULT_RUNTIME_SETTINGS, type RuntimeSettings } from "../src/core/types.js";
import { Logger } from "../src/utils/logger.js";

function settings(): RuntimeSettings {
  return {
    ...DEFAULT_RUNTIME_SETTINGS,
    debugPort: Number(process.env.GOLOGIN_DEBUG_PORT || DEFAULT_RUNTIME_SETTINGS.debugPort),
    timeoutMs: Number(process.env.GOLOGIN_TIMEOUT_MS || DEFAULT_RUNTIME_SETTINGS.timeoutMs),
    restartIfNeeded: true
  };
}

const proxy = process.env.GLA_PASTED_PROXY_SMOKE?.trim();
if (!proxy) {
  throw new Error("Set GLA_PASTED_PROXY_SMOKE before running this smoke test.");
}

try {
  const logger = new Logger("quick-create-pasted-proxy-smoke");
  const result = await runQuickCreate(1, settings(), logger, undefined, {
    proxyMode: "pasted",
    pastedProxyText: proxy,
    chatGptAutoLogin: {
      enabled: false,
      accountsText: "",
      maxParallelLogin: 1,
      rotateProxyOnSlow: false,
      autoArrangeProfileWindows: false
    }
  });
  console.log(`profilesCreated=${result.result.success}`);
  console.log(`profile=${result.names[0] ?? ""}`);
  console.log(`logPath=${logger.logPath}`);
  if (result.result.success !== 1) process.exitCode = 1;
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  await sessionManager.close();
}
