import { noiTransportSupportedInBuild } from "../core/autoCreateTransport.js";

type Runtime = { isReady(): boolean };

export function isNoiTransportReady(
  packaged: boolean,
  native: Runtime | undefined,
  companion: Runtime | undefined,
  extensionAvailable: boolean | undefined,
): boolean {
  const runtime = packaged ? native : companion;
  return noiTransportSupportedInBuild(runtime?.isReady() === true, extensionAvailable);
}
