import type { AutoCreateSettings, AutoCreateSnapshot } from "./autoCreateTypes.js";

/** The native runtime may be in the packaged app or its verified companion. */
export function noiTransportSupportedInBuild(nativeRuntimeAvailable: boolean, extensionAvailable: boolean | undefined): boolean {
  return nativeRuntimeAvailable && extensionAvailable === true;
}

export function assertAutoCreateTransport(source: unknown, available: boolean | undefined): void {
  if (source === "noi" && available !== true) {
    throw new Error("Nối connection method is unavailable in this build. No profile was created. [AC_START_NOI_TRANSPORT_UNAVAILABLE]");
  }
}

export function assertAutoCreateAdmission(current: AutoCreateSnapshot, settings?: Partial<AutoCreateSettings>): void {
  const source = current.mode === "paused"
    ? current.retainedNoiOwners ? "noi" : current.settings.proxySource
    : settings?.proxySource;
  assertAutoCreateTransport(source, current.noiTransportAvailable);
}

/** Status is fetched without account data; a paused run owns its original settings. */
export async function preflightAutoCreateStart(readStatus: () => Promise<AutoCreateSnapshot>, settings: AutoCreateSettings): Promise<AutoCreateSnapshot> {
  const current = await readStatus();
  if (current.mode === "stopped" && (current.pendingNoiWorkflowCount ?? 0) > 0) {
    throw new Error("Pending workflow results. [AC_START_OWNER_RECONCILE]");
  }
  assertAutoCreateAdmission(current, settings);
  return current;
}
