import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { AutomationCoordinator } from "./automationCoordinator.js";

export const AUTO_CREATE_SUCCESS_ACCOUNTS_PATH = "C:\\New_folder\\Code\\python\\Uzebekistan\\success_accounts.txt";

const coordinators = new Map<string, AutomationCoordinator>();

function coordinatorFor(path: string): AutomationCoordinator {
  let coordinator = coordinators.get(path);
  if (!coordinator) {
    coordinator = new AutomationCoordinator(`${path}.lock`);
    coordinators.set(path, coordinator);
  }
  return coordinator;
}

export async function appendAutoCreateSuccessAccount(
  email: string,
  path = AUTO_CREATE_SUCCESS_ACCOUNTS_PATH
): Promise<"appended" | "already_present"> {
  const normalized = email.trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) {
    throw new Error("Auto Create success account email is invalid.");
  }
  return coordinatorFor(path).runExclusive("auto-create-success-account", async () => {
    const existing = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    const known = new Set(existing.split(/\r?\n/).map((line) => line.trim().toLocaleLowerCase("en-US")).filter(Boolean));
    if (known.has(normalized.toLocaleLowerCase("en-US"))) return "already_present";
    await mkdir(dirname(path), { recursive: true });
    const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
    await appendFile(path, `${prefix}${normalized}\n`, "utf8");
    return "appended";
  });
}

export async function hasAutoCreateSuccessAccount(
  email: string,
  path = AUTO_CREATE_SUCCESS_ACCOUNTS_PATH
): Promise<boolean> {
  const normalized = email.trim().toLocaleLowerCase("en-US");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) return false;
  const existing = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  return existing.split(/\r?\n/).some((line) => line.trim().toLocaleLowerCase("en-US") === normalized);
}

/** Observe a new durable companion receipt even when the page callback is lost.
 * Capture the baseline before handing off the workflow. Historical entries do
 * not authorize closing a newly-created browser. */
export async function watchAutoCreateSuccessAccount(options: {
  email: string;
  shouldContinue: () => boolean;
  onSuccess: () => void | Promise<void>;
  readSaved?: () => Promise<boolean>;
  wait?: () => Promise<void>;
}): Promise<{ completion: Promise<void> }> {
  const readSaved = options.readSaved ?? (() => hasAutoCreateSuccessAccount(options.email));
  const wait = options.wait ?? (() => new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 2_000);
    timer.unref?.();
  }));
  let previous = await readSaved().catch(() => undefined);
  const completion = (async () => {
    while (options.shouldContinue()) {
      await wait();
      if (!options.shouldContinue()) return;
      const saved = await readSaved().catch(() => undefined);
      if (!options.shouldContinue()) return;
      if (previous === false && saved === true) {
        await options.onSuccess();
        return;
      }
      // A temporary read error must not discard a known absent baseline.
      if (saved !== undefined) previous = saved;
    }
  })();
  return { completion };
}

export async function finalizeAutoCreatePaymentSuccess(options: {
  email: string;
  delayMs?: number;
  path?: string;
  wait?: (delayMs: number) => Promise<void>;
  confirmAccountSaved?: () => Promise<boolean>;
  onStage?: (stage: "success_wait_started" | "success_account_saved" | "success_account_save_failed"
    | "success_stop_started" | "success_stop_completed") => void | Promise<void>;
  shouldContinue?: () => boolean;
  stopProfile: () => Promise<void>;
}): Promise<"appended" | "already_present" | "write_failed"> {
  const wait = options.wait ?? ((delayMs: number) => new Promise<void>((resolve) => setTimeout(resolve, delayMs)));
  const notify = async (stage: "success_wait_started" | "success_account_saved" | "success_account_save_failed"
    | "success_stop_started" | "success_stop_completed") => {
    try { await options.onStage?.(stage); } catch { /* Diagnostic logging cannot authorize or block cleanup. */ }
  };
  await notify("success_wait_started");
  await wait(Math.max(0, options.delayMs ?? 30_000));
  if (options.shouldContinue && !options.shouldContinue()) throw new Error("Success cleanup belongs to a retired run.");
  let result: "appended" | "already_present" | "write_failed" = "write_failed";
  try {
    if (options.confirmAccountSaved) {
      if (!await options.confirmAccountSaved()) throw new Error("Success account is not confirmed.");
      result = "already_present";
    } else {
      result = await appendAutoCreateSuccessAccount(options.email, options.path);
    }
    await notify("success_account_saved");
  } catch {
    await notify("success_account_save_failed");
    return "write_failed";
  }
  if (options.shouldContinue && !options.shouldContinue()) throw new Error("Success cleanup owner changed before Stop.");
  await notify("success_stop_started");
  await options.stopProfile();
  await notify("success_stop_completed");
  return result;
}
