import { randomUUID } from "node:crypto";
import type { AutoCreateDiagnostic } from "../utils/autoCreateDiagnostics.js";

export interface TimingOptions {
  timing?: (event: AutoCreateDiagnostic) => void | Promise<void>;
  timingNow?: () => number;
}

type Stage = "queue" | "lock" | "execution" | "admission" | "callback";
type Result = "settled" | "interrupted" | "deadline_exceeded" | "cancellation_requested" | "callback_received";

// Monotonic durations are local to one process and one observer. A settled
// observation says nothing about remote completion or cancellation.
export function startTiming(component: "login" | "coordinator", options: TimingOptions) {
  const sink = options.timing;
  if (!sink) return;
  const now = options.timingNow ?? (() => performance.now());
  const started = now();
  const requestId = randomUUID();
  let stage: Stage = component === "login" ? "admission" : "queue";
  let since = started;
  const durations: Partial<AutoCreateDiagnostic> = {};
  const measure = (at: number) => {
    const elapsed = Math.max(0, Math.floor(at - since));
    if (stage === "queue") durations.queueElapsedMs = (durations.queueElapsedMs ?? 0) + elapsed;
    if (stage === "lock") durations.lockElapsedMs = (durations.lockElapsedMs ?? 0) + elapsed;
    if (stage === "execution") durations.operationElapsedMs = (durations.operationElapsedMs ?? 0) + elapsed;
    if (stage === "callback") durations.callbackElapsedMs = (durations.callbackElapsedMs ?? 0) + elapsed;
    since = at;
  };
  return {
    enter(next: Stage) { measure(now()); stage = next; },
    finish(result: Result) {
      const at = now();
      measure(at);
      const warn = () => console.warn("Timing diagnostic unavailable.");
      try {
        void Promise.resolve(sink({ eventCode: "timing", component, stage, result,
          requestId, ...durations, totalElapsedMs: Math.max(0, Math.floor(at - started)) })).catch(warn);
      } catch { warn(); }
    }
  };
}
