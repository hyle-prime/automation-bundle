import { readdir, stat, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";

export async function enforceRetention(
  root: string,
  options: { maxAgeMs: number; maxBytes: number; exclude?: string[] }
): Promise<void> {
  const directory = resolve(root);
  const excluded = new Set((options.exclude ?? []).map((path) => resolve(path)));
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const files = (await Promise.all(entries.filter((entry) => entry.isFile()).map(async (entry) => {
    const path = join(directory, entry.name);
    return { path, info: await stat(path) };
  }))).filter((file) => !excluded.has(resolve(file.path))).sort((a, b) => a.info.mtimeMs - b.info.mtimeMs);

  const now = Date.now();
  for (const file of files) {
    if (now - file.info.mtimeMs <= options.maxAgeMs) continue;
    await unlink(file.path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    file.info.size = 0;
  }
  let total = files.reduce((sum, file) => sum + file.info.size, 0);
  for (const file of files) {
    if (total <= options.maxBytes || file.info.size === 0) continue;
    await unlink(file.path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    total -= file.info.size;
  }
}
