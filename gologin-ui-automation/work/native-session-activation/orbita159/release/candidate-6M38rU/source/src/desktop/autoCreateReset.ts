import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

// Explicit disposable fixtures only. Never default to the live Operator journal.
export function clearLegacyAutoCreateState(directory: string) {
  let names: string[];
  try { names = readdirSync(directory); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for (const name of names) {
    if (/^auto-create-(registry|control-v2)\.json(?:\.lock|\.\d+\.[a-f0-9]{12}\.tmp)?$/i.test(name)) {
      rmSync(join(directory, name), { force: true });
    }
  }
}
