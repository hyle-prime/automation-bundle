import { lstat, readFile, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

/** GPM 4 copies entire default-extension directories using MAX_PATH APIs. */
export async function validateGpmLegacyExtensionPaths(options: {
  settingsPath?: string;
  signal?: AbortSignal;
} = {}): Promise<void> {
  const settingsPath = options.settingsPath ?? resolve(homedir(), "Documents", "GPMLogin", "setting.dat");
  let settings: { ProfileSavePath?: unknown; DefaultExtensions?: unknown };
  try {
    settings = JSON.parse((await readFile(settingsPath, "utf8")).replace(/^\uFEFF/, ""));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new Error("Cannot validate GPM default extension settings before Create.", { cause: error });
  }
  if (!Array.isArray(settings.DefaultExtensions) || settings.DefaultExtensions.length === 0) return;
  if (typeof settings.ProfileSavePath !== "string" || !isAbsolute(settings.ProfileSavePath)) {
    throw new Error("GPM ProfileSavePath must be absolute before creating profiles.");
  }
  for (const extension of settings.DefaultExtensions) {
    options.signal?.throwIfAborted();
    if (typeof extension !== "string" || !isAbsolute(extension)) throw new Error("GPM default extension path must be absolute.");
    let manifest: { name?: string; version?: string };
    try { manifest = JSON.parse(await readFile(join(extension, "manifest.json"), "utf8")); }
    catch (error) { throw new Error("A configured GPM default extension has no readable manifest; Create was not started.", { cause: error }); }
    // Observed GPM v4 profile folder: ten random characters + '-' + DDMMYYYY.
    const target = join(settings.ProfileSavePath, "0000000000-00000000", "Default", "GPMSoft", "Extensions", extension.split(/[\\/]/).filter(Boolean).at(-1)!);
    const stack: Array<{ source: string; target: string }> = [{ source: extension, target }];
    while (stack.length) {
      options.signal?.throwIfAborted();
      const directory = stack.pop()!;
      for (const entry of await readdir(directory.source, { withFileTypes: true })) {
        const sourcePath = join(directory.source, entry.name);
        const destination = join(directory.target, entry.name);
        if (destination.length >= (entry.isDirectory() ? 248 : 260)) {
          throw new Error(`GPM default extension "${manifest.name ?? "unnamed"}" contains files whose profile destination exceeds Windows path limits. Configure its packaged browser extension directory before Create; existing profiles were not deleted.`);
        }
        if (entry.isSymbolicLink() || (await lstat(sourcePath)).isSymbolicLink()) {
          throw new Error(`GPM default extension "${manifest.name ?? "unnamed"}" contains a linked path; package its browser assets before Create.`);
        }
        if (entry.isDirectory()) stack.push({ source: sourcePath, target: destination });
      }
    }
  }
}
