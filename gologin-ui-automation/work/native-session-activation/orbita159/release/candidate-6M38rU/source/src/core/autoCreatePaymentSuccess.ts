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

interface ReceiptPoll {
  shouldContinue: () => boolean;
  readSaved: () => Promise<boolean>;
  wait?: (delayMs: number) => Promise<void>;
  onStorageWarning?: (stage: "success_receipt_read_unavailable" | "success_receipt_pending") => void;
}

// Only read the external writer's receipt. A storage outage is not an absent
// baseline and cannot authorize Stop. Keep observing while the owner is valid.
function receiptReader(options: ReceiptPoll) {
  let errors = 0;
  const wait = options.wait ?? ((ms: number) => new Promise<void>(resolve => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  }));
  return {
    async read() {
      try {
        const saved = await options.readSaved();
        errors = 0;
        return saved;
      } catch {
        if (++errors === 1 && options.shouldContinue()) options.onStorageWarning?.("success_receipt_read_unavailable");
        return undefined;
      }
    },
    pause: () => wait(Math.min(30_000, 2_000 * 2 ** Math.min(4, Math.max(0, errors - 1))))
  };
}

export async function waitForAutoCreateSuccessReceipt(options: ReceiptPoll): Promise<boolean> {
  const reader = receiptReader(options);
  let absent = 0;
  while (options.shouldContinue()) {
    const saved = await reader.read();
    if (!options.shouldContinue()) return false;
    if (saved === true) return true;
    if (saved === false && ++absent === 15) options.onStorageWarning?.("success_receipt_pending");
    await reader.pause();
  }
  return false;
}

/** Observe only a new durable companion receipt. Historical entries do
 * not authorize closing a newly-created browser. */
export async function watchAutoCreateSuccessAccount(options: Omit<ReceiptPoll, "readSaved"> & {
  email: string;
  onSuccess: () => void | Promise<void>;
  readSaved?: () => Promise<boolean>;
}): Promise<{ completion: Promise<void> }> {
  const reader = receiptReader({ ...options, readSaved: options.readSaved ?? (() => hasAutoCreateSuccessAccount(options.email)) });
  let previous = await reader.read();
  const completion = (async () => {
    while (options.shouldContinue()) {
      await reader.pause();
      if (!options.shouldContinue()) return;
      const saved = await reader.read();
      if (!options.shouldContinue()) return;
      if (previous === false && saved === true) {
        await options.onSuccess();
        return;
      }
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
    | "success_stop_started" | "success_stop_completed" | "success_cleanup_queued") => void | Promise<void>;
  shouldContinue?: () => boolean;
  stopProfile: () => Promise<void | "cleanup_queued">;
}): Promise<"appended" | "already_present" | "write_failed"> {
  const wait = options.wait ?? ((delayMs: number) => new Promise<void>((resolve) => setTimeout(resolve, delayMs)));
  const notify = async (stage: "success_wait_started" | "success_account_saved" | "success_account_save_failed"
    | "success_stop_started" | "success_stop_completed" | "success_cleanup_queued") => {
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
  const disposition = await options.stopProfile();
  await notify(disposition === "cleanup_queued" ? "success_cleanup_queued" : "success_stop_completed");
  return result;
}
