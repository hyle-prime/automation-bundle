import { extname } from "node:path";
import { assertConfigDryRun, recordConfigDryRun } from "../utils/safety.js";

export async function prepareConfigExecution(
  path: string,
  dryRun: boolean,
  execute: boolean,
  allowDryRunFlag = false
): Promise<void> {
  if (!execute) {
    await recordConfigDryRun(path);
    return;
  }
  if (extname(path).toLowerCase() === ".json" && dryRun && !allowDryRunFlag) {
    throw new Error("Execution refused: JSON config still has dryRun: true.");
  }
  await assertConfigDryRun(path);
}
