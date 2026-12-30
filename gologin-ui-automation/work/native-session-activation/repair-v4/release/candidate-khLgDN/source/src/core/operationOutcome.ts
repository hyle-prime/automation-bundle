import type { ItemOutcome, OperationOutcome, OutcomeStatus } from "./types.js";

export function aggregateOutcomeStatus(items: ItemOutcome[], stopped = false): OutcomeStatus {
  if (stopped || items.some((item) => item.status === "stopped")) return "stopped";
  if (!items.length) return "unknown";
  const success = items.filter((item) => item.status === "success").length;
  if (success === items.length) return "success";
  if (success > 0) return "partial";
  if (items.some((item) => item.status === "failed")) return "failed";
  return "unknown";
}

export function operationOutcome<T>(
  items: ItemOutcome[],
  data?: T,
  stopped = false
): OperationOutcome<T> {
  return {
    status: aggregateOutcomeStatus(items, stopped),
    data,
    items,
    summary: {
      requested: items.length,
      success: items.filter((item) => item.status === "success").length,
      failed: items.filter((item) => item.status === "failed").length,
      stopped: items.filter((item) => item.status === "stopped").length,
      unknown: items.filter((item) => item.status === "unknown").length,
      skipped: items.filter((item) => item.status === "skipped").length
    }
  };
}
