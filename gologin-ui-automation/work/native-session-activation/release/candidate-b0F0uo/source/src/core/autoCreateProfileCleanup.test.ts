import test from "node:test";
import assert from "node:assert/strict";
import { cleanupAutoCreateProfileCache } from "./autoCreateProfileCleanup.js";

test("automatic cleanup rejects even a stopped owned profile before using any dependency", async () => {
  const unexpected = async (): Promise<never> => assert.fail("Cleanup must not use filesystem or process callbacks");
  await assert.rejects(cleanupAutoCreateProfileCache({
    profileId: "0123456789abcdef01234567",
    profilesRoot: "unused-test-root",
    observedProfileDirectory: "unused-test-root/0123456789abcdef01234567",
    operationId: "test-cleanup-guard",
    owned: true,
    runtimeState: "stopped"
  }, {
    processUsesDirectory: unexpected,
    removeDirectory: unexpected,
    renameDirectory: unexpected,
    journalPath: "unused-test-journal"
  }), /Automatic local cleanup is disabled/);
});
