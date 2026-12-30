import { explainProxyUnknown, ProxyWaitError } from "../utils/proxyWaitReason.js";
import type { Logger } from "../utils/logger.js";
import type { AutoCreateNoiProductionBridge } from "./autoCreateNoiProductionBridge.js";
import type { NoiOwner } from "./autoCreateNoiPipeline.js";

type Session = ReturnType<AutoCreateNoiProductionBridge["forOwner"]>;

let nextOperation = 0;

/** One logger per owner. Never persist the proxy request ID or transport errors. */
export function loggedProxyOperations(session: Session, owner: NoiOwner, logger: Pick<Logger, "write">) {
  const ops = session.operations;
  const operationNumber = ++nextOperation;
  let lastReason: string | undefined;
  let started: number | undefined;
  let polls = 0;
  let streak = 0;
  let since: number | undefined;
  function record(profileName: string, status: "started" | "success" | "warning", details: Record<string, unknown>) {
    void logger.write({ action: "auto-create:noi-proxy", status, profileName, jobId: owner.operationId,
      details: { ...details, operationNumber, slot: owner.slot, generation: owner.generation } }).catch(() => undefined);
  }

  async function read(stage: "request" | "status", args: Parameters<typeof ops.requestProxy>) {
    const now = Date.now();
    if (stage === "request") {
      started = now;
      polls = streak = 0;
      lastReason = undefined;
      since = undefined;
      record(args[1].name, "started", { stage: "request_started" });
    }
    const pollNumber = stage === "status" ? ++polls : 0;
    function finish(outcome: string, diagnostic: Record<string, unknown> = {}) {
      const end = Date.now();
      const reason = outcome === "APPLIED" ? undefined : explainProxyUnknown({ ...diagnostic, outcome }).code;
      const previousReason = lastReason;
      const changed = reason !== previousReason;
      if (changed) {
        since = end;
        streak = 0;
      }
      lastReason = reason;
      if (reason) streak++;
      record(args[1].name, outcome === "APPLIED" ? "success" : outcome === "PENDING" && !diagnostic.statusIssue && !diagnostic.documentRevoked ? "started" : "warning", {
        ...diagnostic, stage, outcome, pollNumber, elapsedMs: Math.max(0, end - now),
        ...(started !== undefined ? { sinceRequestMs: Math.max(0, end - started) } : {}),
        ...(previousReason && changed ? { previousReason } : {}),
        ...(reason && since !== undefined ? { reasonChanged: changed, reasonStreak: streak, reasonDurationMs: Math.max(0, end - since) } : {})
      });
    }
    let outcome: Awaited<ReturnType<typeof ops.requestProxy>>;
    let diagnostic: Record<string, unknown> | undefined;
    try {
      outcome = stage === "request" ? await ops.requestProxy(...args) : await ops.readProxyStatus!(...args);
    } catch (error) {
      finish("UNKNOWN", { wait: args[3].aborted ? "aborted" : error instanceof ProxyWaitError ? error.reason : "operation_error" });
      throw error;
    }
    try { diagnostic = session.getProxyDiagnostic?.(); } catch { /* Diagnostics do not gate the result. */ }
    finish(outcome, diagnostic);
    return outcome;
  }
  return {
    ...ops,
    requestProxy: (...args: Parameters<typeof ops.requestProxy>) => read("request", args),
    ...(ops.readProxyStatus ? { readProxyStatus: (...args: Parameters<NonNullable<typeof ops.readProxyStatus>>) => read("status", args) } : {}),
    async verifyConnectivity(...args: Parameters<typeof ops.verifyConnectivity>) {
      const ok = await ops.verifyConnectivity(...args);
      record(args[1].name, ok ? "success" : "warning", { stage: "route_readback", ok });
      return ok;
    }
  };
}
