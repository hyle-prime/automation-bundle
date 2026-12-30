import type { AutoCreateSnapshot, AutoCreateSupervisorMode } from "./autoCreateTypes.js";

export type AutoCreateControlTarget = Pick<AutoCreateSnapshot, "runId" | "generation">;

const blocked = {
  stop: ["STOP_UNCONFIRMED", "Stop is not yet confirmed."],
  pausing: ["BUSY", "Pause requested. Waiting for confirmation."],
  mode: ["RESUME", "Resume requires a paused run."],
  transport: ["NOI_TRANSPORT_UNAVAILABLE", "The Nối connection is unavailable."],
  owner: ["NOI_RECONCILE", "Reconcile the retained Nối profiles before resuming."],
  reconciliation: ["RESUME", "This run requires reconciliation."],
  tasks: ["BUSY", "Earlier work is still in progress."],
  queue: ["RESUME", "The original account queue is unavailable after restart."],
  unavailable: ["RESUME", "Resume eligibility is unavailable."]
} as const;

export interface AutoCreateCapabilities {
  canPause: boolean;
  canResume: boolean;
  resumeBlockedReason?: keyof typeof blocked;
  pendingTasks: boolean;
  reconciliationRequired: boolean;
  pauseRequested: boolean;
}

export function autoCreateCapabilities(input: {
  mode: AutoCreateSupervisorMode;
  stopRequested: boolean;
  retainedNoiOwners: boolean;
  needsNoiTransport: boolean;
  noiTransportAvailable: boolean;
  hasAccounts: boolean;
  pendingTasks: boolean;
  reconciliationRequired: boolean;
  pauseRequested: boolean;
}): AutoCreateCapabilities {
  const reason = input.stopRequested ? "stop"
    : input.pauseRequested ? "pausing"
    : (input.retainedNoiOwners || input.needsNoiTransport) && !input.noiTransportAvailable ? "transport"
    : input.retainedNoiOwners ? "owner"
    : input.mode !== "paused" ? "mode"
    : input.reconciliationRequired ? "reconciliation"
    : input.pendingTasks ? "tasks"
    : !input.hasAccounts ? "queue" : undefined;
  return {
    canPause: input.mode === "running" && !input.stopRequested && !input.pauseRequested,
    canResume: !reason,
    ...(reason ? { resumeBlockedReason: reason } : {}),
    pendingTasks: input.pendingTasks,
    reconciliationRequired: input.reconciliationRequired || input.retainedNoiOwners,
    pauseRequested: input.pauseRequested
  };
}

export function resumeMessage(decision?: AutoCreateCapabilities): string {
  if (decision?.canResume) return "Resume is available.";
  return blocked[decision?.resumeBlockedReason ?? "unavailable"]?.[1] ?? blocked.unavailable[1];
}

export function assertResumeAllowed(decision?: AutoCreateCapabilities): void {
  if (!decision?.canResume) {
    const code = blocked[decision?.resumeBlockedReason ?? "unavailable"]?.[0] ?? "RESUME";
    throw new Error(resumeMessage(decision) + " [AC_START_" + code + "]");
  }
}

export function assertControlTarget(current: AutoCreateControlTarget, expected: AutoCreateControlTarget): void {
  if (!expected || typeof expected.runId !== "string" || !Number.isSafeInteger(expected.generation)
    || current.runId !== expected.runId || current.generation !== expected.generation) {
    throw new Error("Auto Create run changed. [AC_START_STOPPED]");
  }
}

export function assertStartIntent(current: AutoCreateSnapshot, expected: AutoCreateControlTarget, intent: "start" | "resume"): void {
  assertControlTarget(current, expected);
  if (intent === "resume" && current.mode === "paused") assertResumeAllowed(current.capabilities);
  else if (intent !== "start" || current.mode !== "stopped" || current.stopIncomplete) {
    throw new Error("Auto Create state changed. [AC_START_STOPPED]");
  }
}

// Revisions span supervisors in one main process. Generation alone can reset on a new run.
export function latestSnapshot(current: AutoCreateSnapshot | null, next: AutoCreateSnapshot): AutoCreateSnapshot | null {
  if (!Number.isSafeInteger(next.revision) || (next.revision ?? 0) <= (current?.revision ?? 0)) return current;
  return next;
}

export async function safeControl<T>(action: "pause" | "stop" | "status", work: () => Promise<T>): Promise<T> {
  try { return await work(); }
  catch { throw new Error("Auto Create " + action + " could not be confirmed."); }
}
