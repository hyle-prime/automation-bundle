// Trial-only lifetime composition. Installers MUST attach to authenticated,
// pinned native broker gateways; caller-provided identities are never proof.
// This module does not install a broker, verify a route, or grant navigation.
import { createOperatorPeerObservation } from "./operatorPeerObservation.js";

type Options = Parameters<typeof createOperatorPeerObservation>[0];
type Observation = ReturnType<typeof createOperatorPeerObservation>;
type Installer<T> = (observer: T, signal: AbortSignal) => (() => void);

export function startNoiPeerLifecycleTrial(options: Options & {
  installHelper: Installer<Observation["helper"]>;
  installNoi: Installer<Observation["noi"]>;
}): { stop(): void } {
  if (typeof options.installHelper !== "function" || typeof options.installNoi !== "function" ||
      typeof options.verifyWorkerDocument !== "function" || typeof options.onObservation !== "function") {
    throw new Error("Nối peer gateways and independent verifier are required");
  }
  const controller = new AbortController();
  const observation = createOperatorPeerObservation(options);
  const activeSignal = (signal: AbortSignal) => AbortSignal.any([signal, controller.signal]);
  let removeHelper: (() => void) | undefined, removeNoi: (() => void) | undefined;
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    controller.abort();
    try { removeNoi?.(); } finally { removeHelper?.(); }
  };
  try {
    removeHelper = options.installHelper(async (claim, peer, document, probe, signal, documentProbe, navigate, command, ownerBind, registerScopeHandler, status, route) => {
      if (!controller.signal.aborted) await observation.helper(claim, peer, document, probe, activeSignal(signal), documentProbe, navigate, command, ownerBind, registerScopeHandler, status, route);
    }, controller.signal);
    if (typeof removeHelper !== "function") throw new Error("Helper gateway did not provide cleanup");
    removeNoi = options.installNoi(async (claim, peer, probe, signal) => {
      if (!controller.signal.aborted) await observation.noi(claim, peer, probe, activeSignal(signal));
    }, controller.signal);
    if (typeof removeNoi !== "function") throw new Error("Nối gateway did not provide cleanup");
  } catch (error) { stop(); throw error; }
  return Object.freeze({ stop });
}
