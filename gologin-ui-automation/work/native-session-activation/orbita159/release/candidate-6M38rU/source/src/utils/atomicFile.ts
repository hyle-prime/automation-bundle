import { randomBytes } from "node:crypto";
import { copyFile, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { AutomationCoordinator } from "../core/automationCoordinator.js";

const coordinators = new Map<string, AutomationCoordinator>();

function coordinatorFor(path: string): AutomationCoordinator {
  let coordinator = coordinators.get(path);
  if (!coordinator) {
    coordinator = new AutomationCoordinator(`${path}.lock`);
    coordinators.set(path, coordinator);
  }
  return coordinator;
}

export async function atomicWriteFile(path: string, content: string | Buffer): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporaryPath = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const handle = await open(temporaryPath, "wx", 0o600);
  try {
    try {
      await handle.writeFile(content);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporaryPath, path);
  } catch (error) {
    await unlink(temporaryPath).catch(() => undefined);
    throw error;
  }
}

export async function readJsonStrict<T>(
  path: string,
  validate: (value: unknown) => value is T,
  options: { backupMalformed?: boolean } = {}
): Promise<T | null> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!validate(parsed)) throw new Error("Persisted JSON does not match the expected schema.");
    return parsed;
  } catch (error) {
    if (options.backupMalformed === false) {
      throw new Error("Persisted state is malformed; original preserved without creating a copy.");
    }
    const backupPath = `${path}.corrupt-${new Date().toISOString().replace(/[:.]/g, "-")}.bak`;
    await copyFile(path, backupPath);
    throw new Error(`Persisted state is malformed; original preserved and backed up at ${backupPath}.`, { cause: error });
  }
}

export async function atomicUpdateJson<T>(
  path: string,
  operationId: string,
  validate: (value: unknown) => value is T,
  initial: () => T,
  update: (current: T) => T | Promise<T>,
  options: { backupMalformed?: boolean } = {}
): Promise<T> {
  return coordinatorFor(path).runExclusive(`state:${operationId}`, async () => {
    const current = await readJsonStrict(path, validate, options) ?? initial();
    const next = await update(current);
    if (!validate(next)) throw new Error("Refusing to persist state that does not match its schema.");
    await atomicWriteFile(path, JSON.stringify(next, null, 2));
    return next;
  });
}
