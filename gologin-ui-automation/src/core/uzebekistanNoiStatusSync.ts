import { randomUUID } from "node:crypto";
import { link, lstat, mkdir, readFile, readdir, realpath, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { UZEBEKISTAN_NOI_KEY, UZEBEKISTAN_NOI_STATUS } from "./uzebekistanNoiStatusAssets.js";

async function plain(path: string, directory: boolean): Promise<boolean> {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink() || (directory ? !info.isDirectory() : !info.isFile())) {
      throw new Error("Unsafe options asset path: " + path);
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** Restore only absent assets in keyed Uzbekistan copies that declare this page.
 * Existing unknown bytes are retained. Atomic no-clobber publication permits
 * concurrent callers and a fresh invocation after interrupted publication.
 */
export async function syncUzebekistanNoiStatus(root: string): Promise<{ checked: number; repaired: number }> {
  root = resolve(root);
  if (!await plain(root, true)) return { checked: 0, repaired: 0 };
  // Windows temp/profile paths may contain legitimate 8.3 aliases.
  root = await realpath(root);
  let checked = 0, repaired = 0;
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const target = join(root, entry.name);
    if (!await plain(target, true)) continue;
    if ((await realpath(target)).toLowerCase() !== target.toLowerCase()) throw new Error("Unsafe extension target.");
    const manifestPath = join(target, "manifest.json");
    if (!await plain(manifestPath, false)) continue;
    const manifestBytes = await readFile(manifestPath);
    let manifest: { name?: string; key?: string; options_ui?: { page?: string } };
    try { manifest = JSON.parse(manifestBytes.toString("utf8").replace(/^\uFEFF/, "")); }
    catch { continue; }
    if (!manifest || typeof manifest.name !== "string" || !/^Uzebekistan(?:\s|$)/.test(manifest.name)
      || manifest.key !== UZEBEKISTAN_NOI_KEY || manifest.options_ui?.page !== "noi-status/index.html") continue;
    checked++;
    const status = join(target, "noi-status");
    await plain(status, true);
    const missing: string[] = [];
    for (const [name, content] of Object.entries(UZEBEKISTAN_NOI_STATUS)) {
      const file = join(status, name);
      if (!await plain(file, false)) missing.push(name);
      else if (!(await readFile(file)).equals(Buffer.from(content))) {
        throw new Error("Uzbekistan options asset differs from approved release; retained unchanged: " + file);
      }
    }
    if (!missing.length) continue;
    if (!(await readFile(manifestPath)).equals(manifestBytes)) throw new Error("Extension identity changed during options check.");
    await mkdir(status, { recursive: true });
    await plain(status, true);
    if ((await realpath(status)).toLowerCase() !== status.toLowerCase()) throw new Error("Unsafe options directory.");
    for (const name of missing) {
      const file = join(status, name);
      const content = UZEBEKISTAN_NOI_STATUS[name as keyof typeof UZEBEKISTAN_NOI_STATUS];
      const temp = join(status, ".noi-status-" + randomUUID() + ".tmp");
      try {
        await writeFile(temp, content, { flag: "wx" });
        await link(temp, file).catch(error => {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        });
        await plain(file, false);
        if (!(await readFile(file)).equals(Buffer.from(content))) throw new Error("Concurrent options asset conflict.");
      } finally {
        await unlink(temp).catch(error => {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        });
      }
    }
    if (!(await readFile(manifestPath)).equals(manifestBytes)) throw new Error("Extension identity changed during options repair.");
    for (const [name, content] of Object.entries(UZEBEKISTAN_NOI_STATUS)) {
      await plain(join(status, name), false);
      if (!(await readFile(join(status, name))).equals(Buffer.from(content))) throw new Error("Options verification failed.");
    }
    repaired++;
  }
  return { checked, repaired };
}
