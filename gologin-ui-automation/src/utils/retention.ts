import { readdir, lstat, realpath, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

const commands = new Set([
  "discover", "dry-run", "apply-defaults", "quick-create", "retry-gpm-login",
  "register-chatgpt", "create-profiles", "edit-profiles", "bulk-edit", "remove-extension",
  "auto-create", "rotate-proxy", "noi-windows", "fingerprint-verification"
]);

function ownedLog(name: string): boolean {
  const match = /^(\d{4}-\d\d-\d\dT\d\d)-(\d\d)-(\d\d)-(\d{3})Z-([a-z-]+)\.jsonl$/.exec(name);
  if (!match || !commands.has(match[5])) return false;
  const iso = `${match[1]}:${match[2]}:${match[3]}.${match[4]}Z`;
  const date = new Date(iso);
  return Number.isFinite(date.getTime()) && date.toISOString() === iso;
}

function pathKey(path: string): string {
  return process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path);
}

type RetentionOptions = {
  maxAgeMs: number;
  maxBytes: number;
  exclude?: Iterable<string>;
  kind?: "log" | "capture";
};

// Windows may report EPERM when two sweeps unlink the same file concurrently.
const sweeps = new Map<string, Promise<void>>();

export async function enforceRetention(root: string, options: RetentionOptions): Promise<void> {
  if (!(options.maxAgeMs >= 0) || !(options.maxBytes >= 0)) throw new RangeError("Invalid retention limits");
  // Windows 8.3 and long names can identify the same real directory.
  const requested = resolve(root);
  let directory: string;
  try {
    for (let current = requested; current !== dirname(current); current = dirname(current)) {
      if ((await lstat(current)).isSymbolicLink()) return;
    }
    directory = await realpath(requested);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const key = pathKey(directory);
  const previous = sweeps.get(key) ?? Promise.resolve();
  const run = () => sweep(directory, options);
  const current = previous.then(run, run);
  sweeps.set(key, current);
  try {
    await current;
  } finally {
    if (sweeps.get(key) === current) sweeps.delete(key);
  }
}

async function sweep(root: string, options: RetentionOptions): Promise<void> {
  const directory = resolve(root);
  const owned = options.kind === "capture"
    ? (name: string) => /^operator-capture-[a-f0-9]{32}-[a-zA-Z0-9_-]{1,80}\.(png|json)$/.test(name)
    : ownedLog;
  let entries;
  try {
    // Retention is optional. A redirected root must never authorize deletion.
    if (pathKey(await realpath(directory)) !== pathKey(directory)) return;
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const groupKey = (file: string) => options.kind === "capture"
    ? pathKey(file).replace(/\.(png|json)$/, "") : pathKey(file);
  const excluded = new Set<string>();
  const roots = new Map<string, string>();
  for (const path of options.exclude ?? []) {
    const parent = dirname(resolve(path));
    const key = pathKey(parent);
    let canonical = roots.get(key);
    if (!canonical) {
      try { canonical = await realpath(parent); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        // Avoid deleting a potential active file when an alias is inaccessible.
        excluded.add(groupKey(join(directory, basename(path))));
        continue;
      }
      roots.set(key, canonical);
    }
    excluded.add(groupKey(join(canonical, basename(path))));
  }
  const files = await Promise.all(entries.filter(entry => entry.isFile() && owned(entry.name)).map(async entry => {
    const path = join(directory, entry.name);
    if (excluded.has(groupKey(path))) return;
    try {
      const info = await lstat(path);
      if (info.isFile()) return { path, info };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }));
  const groups = new Map<string, { paths: string[]; size: number; modified: number }>();
  for (const file of files) {
    if (!file) continue;
    const key = groupKey(file.path);
    const group = groups.get(key) ?? { paths: [], size: 0, modified: -Infinity };
    group.paths.push(file.path);
    group.size += file.info.size;
    group.modified = Math.max(group.modified, file.info.mtimeMs);
    groups.set(key, group);
  }
  const ordered = [...groups.values()].sort((a, b) => a.modified - b.modified);
  let total = ordered.reduce((sum, group) => sum + group.size, 0);
  const now = Date.now();
  for (const group of ordered) {
    if (now - group.modified <= options.maxAgeMs && total <= options.maxBytes) break;
    for (const path of group.paths) {
      await unlink(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
    }
    total -= group.size;
  }
}
