#!/usr/bin/env node
import { syncChatGptExtensionToGoLoginUserExtensions } from "../src/core/chatgptExtensionSyncService.js";

async function main(): Promise<void> {
  const result = await syncChatGptExtensionToGoLoginUserExtensions();
  if (!result.targets.length) {
    throw new Error(`No copied GoLogin ChatGPT Login Helper was found under ${result.userExtensionsPath}`);
  }

  for (const target of result.targets) {
    console.log(`sync target=${target.path} status=${target.status} version=${target.version ?? "unknown"}`);
  }
  const failed = result.targets.filter((target) => target.status === "failed");
  if (failed.length) {
    throw new Error(`Atomic extension sync failed for ${failed.length} target(s): ${failed.map((target) => target.error || target.path).join("; ")}`);
  }
  console.log(`syncComplete targets=${result.targets.length} version=${result.sourceVersion ?? "unknown"} method=atomic`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
