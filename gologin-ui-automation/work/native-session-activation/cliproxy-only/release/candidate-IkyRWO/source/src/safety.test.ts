import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assertConfigDryRun, recordConfigDryRun } from "./utils/safety.js";

test("dry-run receipt is invalidated when config content changes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gologin-safety-"));
  const configPath = join(directory, "config.json");
  let receiptPath: string | undefined;
  try {
    await writeFile(configPath, '{"dryRun":false,"profiles":[]}', "utf8");
    receiptPath = await recordConfigDryRun(configPath);
    await assertConfigDryRun(configPath);

    await writeFile(configPath, '{"dryRun":false,"profiles":[{"name":"changed"}]}', "utf8");
    await assert.rejects(() => assertConfigDryRun(configPath), /has not completed a dry-run/);
  } finally {
    await rm(directory, { recursive: true, force: true });
    if (receiptPath) await rm(receiptPath, { force: true });
  }
});
