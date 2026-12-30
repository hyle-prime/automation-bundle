// Experimental composition around already-opened private, pinned broker pipes.
// The launcher owns verifying executable, signature, native origin and pipe
// provenance BEFORE calling this function. It must never pass network streams.
// No production installer, trust provisioning or authority is supplied here.
import type { Readable, Writable } from "node:stream";
import { acceptHelperClaimGateway } from "./helperClaimGatewayTrial.js";
import { acceptNoiProbeGateway } from "./noiProbeGatewayTrial.js";
import { startNoiPeerLifecycleTrial } from "./noiPeerLifecycleTrial.js";

type Options = Parameters<typeof startNoiPeerLifecycleTrial>[0];
type HelperDeps = Parameters<typeof acceptHelperClaimGateway>[2];
type NoiDeps = Parameters<typeof acceptNoiProbeGateway>[2];
type Common<T> = Omit<T, "observe" | "onClose"> & { input: Readable; output: Writable };

export function attachNoiPeerGatewaysTrial(options: Omit<Options, "installHelper" | "installNoi"> & {
  helper: Common<HelperDeps>; noi: Common<NoiDeps>;
}): { stop(): void } {
  let closed = false;
  let lifecycle: ReturnType<typeof startNoiPeerLifecycleTrial> | undefined;
  const stop = () => { if (closed) return; closed = true; lifecycle?.stop(); };
  try {
    lifecycle = startNoiPeerLifecycleTrial({ ...options,
      installHelper(observer, signal) {
        if (closed || signal.aborted) throw new Error("Gateway scope closed");
        return acceptHelperClaimGateway(options.helper.input, options.helper.output,
          { ...options.helper, observe: observer, onClose: stop });
      },
      installNoi(observer, signal) {
        if (closed || signal.aborted) throw new Error("Gateway scope closed");
        return acceptNoiProbeGateway(options.noi.input, options.noi.output,
          { ...options.noi, observe: observer, onClose: stop });
      }
    });
    if (closed) lifecycle.stop();
  } catch (error) { stop(); throw error; }
  return Object.freeze({ stop });
}
