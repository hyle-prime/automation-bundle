export interface AutoCreateCleanupRequest {
  profileId: string;
  profilesRoot: string;
  observedProfileDirectory: string;
  operationId: string;
  owned: boolean;
  runtimeState: "running" | "stopped" | "unknown";
}

export interface AutoCreateCleanupDependencies {
  processUsesDirectory(path: string): Promise<boolean>;
  removeDirectory?: (path: string) => Promise<void>;
  renameDirectory?: (from: string, to: string) => Promise<void>;
  signal?: AbortSignal;
  journalPath?: string;
}

// Safety interlock: do not inspect, move, remove, or reconcile local profile data.
export function cleanupAutoCreateProfileCache(
  _request: AutoCreateCleanupRequest,
  _dependencies: AutoCreateCleanupDependencies
): Promise<{ status: "deleted" | "already_missing"; path: string }> {
  return Promise.reject(new Error(
    "Automatic local cleanup is disabled. No local data or cleanup journal was changed by this step."
  ));
}
