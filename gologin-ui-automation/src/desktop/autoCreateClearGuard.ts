import type { AutoCreateSnapshot } from "../core/autoCreateTypes.js";

export function canClearSuccessAccounts(state: Pick<AutoCreateSnapshot,
  "mode" | "stopIncomplete" | "pendingNoiWorkflowCount" | "activeOwnedProfiles" | "reservedSlots" | "busy"> | null) {
  return state?.mode === "stopped" && state.busy === false && !state.stopIncomplete &&
    !state.pendingNoiWorkflowCount && state.activeOwnedProfiles === 0 && state.reservedSlots === 0;
}
