import { readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { defaultAutoCreateRegistryPath } from "../core/autoCreateRegistry.js";

// Only the primary Operator may remove state left by older file-backed versions.
export function clearLegacyAutoCreateState(directory = dirname(defaultAutoCreateRegistryPath())) {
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
