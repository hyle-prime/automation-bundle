import type { NativeReleaseTrust } from "./noiReleaseGate.mjs";

// Disabled in staged sources. Populate only in the exact approved release build,
// never from registry, environment, runtime config, renderer IPC or HTTP.
export const PACKAGED_RELEASE_TRUST: NativeReleaseTrust|null = null;
