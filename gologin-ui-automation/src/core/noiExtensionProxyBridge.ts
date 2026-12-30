import { ProxyWaitError } from "../utils/proxyWaitReason.js";
import type { ChatGptExtensionBridge, TrialNoiProxyResult } from "./chatgptExtensionBridge.js";
import type { AutoCreateNoiProductionBridge, NoiCreatedProfile } from "./autoCreateNoiProductionBridge.js";
import type { NoiBoundChannel, NoiOwner, NoiPipelineAdapter, NoiProfile } from "./autoCreateNoiPipeline.js";
import type { CreatedProfileSummary } from "./chatgptLoginTypes.js";

const PROFILE_RE = /^[a-f0-9]{24}$/;
const TOKEN_RE = /^[a-f0-9]{48}$/;
const REQUEST_RE = /^[a-f0-9-]{36}$/;

export type ChatGptBridgeProvider = () => ChatGptExtensionBridge | undefined;

function sameOwner(left: NoiOwner, right: NoiOwner): boolean {
  return left.operationId === right.operationId
    && left.generation === right.generation
    && left.slot === right.slot;
}

function validProfile(profile: CreatedProfileSummary): profile is NoiCreatedProfile {
  return PROFILE_RE.test(profile.profileId ?? "")
    && typeof profile.name === "string" && profile.name.length > 0
    && TOKEN_RE.test(profile.extensionNonce ?? "")
    && TOKEN_RE.test(profile.bootstrapAttemptId ?? "")
    && profile.extensionNonce !== profile.bootstrapAttemptId;
}

function sameProfile(left: CreatedProfileSummary | undefined, right: CreatedProfileSummary): boolean {
  return !!left && left.profileId === right.profileId && left.name === right.name
    && left.extensionNonce === right.extensionNonce
    && left.bootstrapAttemptId === right.bootstrapAttemptId;
}

function resultOutcome(result: { code: string; acceptance: string; ok: boolean }):
  "APPLIED" | "PENDING" | "UNKNOWN" | "REJECTED" {
  if (result.code === "APPLIED" && result.acceptance === "ACCEPTED" && result.ok === true) return "APPLIED";
  if (result.code === "PENDING") return "PENDING";
  if (result.code === "UNKNOWN") return "UNKNOWN";
  return "REJECTED";
}

function extensionChannel(profile: NoiCreatedProfile): NoiBoundChannel {
  return {
    ownerRevision: 1,
    claim: {
      nonce: profile.extensionNonce,
      attemptId: profile.bootstrapAttemptId,
      tabId: 0,
      documentId: "helper-extension-bound"
    },
    helperSession: { clientId: "chatgpt-login-helper", hello: "noi-extension-bound" },
    command: async () => "UNUSED"
  };
}

/**
 * Production Auto Create adapter for the installed Helper + Nối extensions.
 * It deliberately does not require a profile CDP endpoint: GoLogin Desktop
 * rejects the remote-debugging launch flags, while the authenticated Helper
 * native bridge already owns the profile-local Nối worker. The bridge returns
 * only a bounded APPLIED/PENDING/failed result; proxy endpoints and credentials
 * stay inside the extension/native path.
 */
export function createNoiExtensionProxyBridge(getBridge: ChatGptBridgeProvider): AutoCreateNoiProductionBridge & {
  requiresProfileCdp: false;
} {
  return {
    available: true,
    requiresProfileCdp: false,
    // Terminal success is still reported by the Login Helper's existing
    // event path. This adapter does not accept page-supplied terminal claims.
    verifyOfferTerminal: async () => false,
    forOwner(owner) {
      const boundOwner = structuredClone(owner);
      let registered: NoiCreatedProfile | undefined;
      let preparedRequestId: string | undefined;
      let lastResult: TrialNoiProxyResult | undefined;
      let waitDiagnostic: Record<string, unknown> | undefined;

      const matches = (candidate: CreatedProfileSummary): candidate is NoiCreatedProfile =>
        validProfile(candidate) && sameProfile(registered, candidate);

      // Terminal receipts are monotonic. A late pending read may overlap the
      // login document verifier or a newer read of the same operation.
      function observe(result: TrialNoiProxyResult, requestId: string): ReturnType<typeof resultOutcome> {
        if (result.requestId !== requestId || (result.historical !== undefined && result.historical !== false)) return "UNKNOWN";
        if (!lastResult || ["PENDING", "UNKNOWN"].includes(lastResult.code)) lastResult = result;
        return resultOutcome(lastResult);
      }

      async function waitForResult(
        owner: NoiOwner, profile: CreatedProfileSummary, requestId: string, signal: AbortSignal, prepare: boolean
      ): Promise<ReturnType<typeof resultOutcome>> {
        signal.throwIfAborted();
        // Record the failing read, never an earlier PENDING receipt.
        function unknown(wait: string, evidence: Record<string, unknown> = {}) {
          waitDiagnostic = { ...evidence, wait };
          return "UNKNOWN" as const;
        }
        if (!REQUEST_RE.test(requestId)) return unknown("invalid_identity");
        if (!sameOwner(boundOwner, owner)) return unknown("owner_mismatch");
        if (!registered) return unknown("profile_missing");
        if (!matches(profile)) return unknown("profile_mismatch");
        const bridge = getBridge();
        if (!bridge) { waitDiagnostic = { wait: "bridge_missing" }; return "UNKNOWN"; }
        if (!preparedRequestId) {
          // A resumed adapter cannot reconstruct dispatch authority from a UUID.
          if (!prepare) return unknown("request_unprepared");
          if (!bridge.prepareTrialNoiProxyRequest(registered.extensionNonce, requestId)) {
            // A missing job cannot be recovered by polling its UUID. Never
            // re-create a job or treat lost ownership as a negative receipt.
            let missing = false;
            try { missing = bridge.trialNoiProxyDiagnostic?.(registered.extensionNonce, requestId)?.jobPresent === false; }
            catch { /* A failed diagnostic does not establish absence. */ }
            if (missing) throw new ProxyWaitError("job_missing", "Nối login job no longer exists.");
            waitDiagnostic = { wait: "prepare_refused" };
            return "UNKNOWN";
          }
          preparedRequestId = requestId;
        }
        if (preparedRequestId !== requestId) return unknown("request_mismatch");
        if (lastResult && !["PENDING", "UNKNOWN"].includes(lastResult.code)) {
          waitDiagnostic = {};
          return resultOutcome(lastResult);
        }
        const nonce = registered.extensionNonce;
        const evidence = () => {
          try { return { ...bridge.trialNoiProxyDiagnostic?.(nonce, requestId) }; }
          catch { return {}; }
        };
        try {
          const result = await bridge.waitForTrialNoiProxyResult(
            registered.extensionNonce, requestId, signal, 15_000);
          if (signal.aborted) return unknown("aborted");
          if (!sameOwner(boundOwner, owner) || !matches(profile)) return unknown("identity_mismatch");
          if (result.requestId !== requestId) return unknown("receipt_mismatch", evidence());
          if (result.historical !== undefined && result.historical !== false) return unknown("historical_receipt", evidence());
          waitDiagnostic = undefined;
          return observe(result, requestId);
        } catch (error) {
          if (!signal.aborted && error instanceof ProxyWaitError && error.reason === "job_missing") {
            // Leave the journal for reconciliation. UNKNOWN is retryable and
            // would otherwise query a dead owner until the 480s deadline.
            waitDiagnostic = { ...evidence(), wait: error.reason };
            throw error;
          }
          return unknown(signal.aborted ? "aborted" : error instanceof ProxyWaitError ? error.reason : "wait_failed", evidence());
        }
      }

      const operations: Omit<NoiPipelineAdapter, "persist" | "canDispatch" | "createDirect"> = {
        async withBoundOwner(candidateOwner, profile, signal, callback) {
          signal.throwIfAborted();
          if (!sameOwner(boundOwner, candidateOwner) || !matches(profile)) return undefined;
          return callback(signal, extensionChannel(registered!));
        },
        async bindProfile(candidateOwner, profile, signal) {
          signal.throwIfAborted();
          return sameOwner(boundOwner, candidateOwner) && matches(profile) && !!getBridge();
        },
        async requestProxy(candidateOwner, profile, requestId, signal) {
          return waitForResult(candidateOwner, profile, requestId, signal, true);
        },
        async readProxyStatus(candidateOwner, profile, requestId, signal) {
          return waitForResult(candidateOwner, profile, requestId, signal, false);
        },
        async verifyConnectivity(candidateOwner, profile, requestId, signal) {
          signal.throwIfAborted();
          // Nói's worker validates the APPLIED receipt and route readback
          // before returning it to the Helper. The endpoint itself never leaves
          // the extension; this is an extension-bound proof, not OS process
          // identity proof.
          return sameOwner(boundOwner, candidateOwner) && matches(profile)
            && preparedRequestId === requestId
            && lastResult?.requestId === requestId
            && resultOutcome(lastResult) === "APPLIED";
        },
        async beginLogin(candidateOwner, profile, signal) {
          signal.throwIfAborted();
          return sameOwner(boundOwner, candidateOwner) && matches(profile)
            && !!preparedRequestId && lastResult?.requestId === preparedRequestId
            && resultOutcome(lastResult) === "APPLIED";
        }
      };

      return {
        operations,
        getProxyDiagnostic() {
          // The supervisor checks the Windows deadline *before* the next status
          // poll. A receipt or a previous wait is not proof of a current hold.
          if (waitDiagnostic?.wait || !lastResult) {
            const failure = { ...waitDiagnostic };
            if (failure.readinessState === "WAIT_WINDOWS") delete failure.readinessState;
            return failure;
          }
          const receipt: Record<string, unknown> = {
            code: lastResult.code, acceptance: lastResult.acceptance, ...lastResult.readiness
          };
          if (receipt.readinessState === "WAIT_WINDOWS") delete receipt.readinessState;
          if (!registered || !preparedRequestId || lastResult.requestId !== preparedRequestId) return receipt;

          let live: Record<string, unknown>;
          try {
            live = { ...getBridge()?.trialNoiProxyDiagnostic?.(registered.extensionNonce, preparedRequestId) };
          } catch {
            // No fresh evidence. Leave the overall deadline in control.
            return receipt;
          }
          // commandPrepared proves that the job under this nonce still owns
          // this request. Missing, contradictory or terminal evidence fails closed.
          if (live.readinessState === "WAIT_WINDOWS" && (
            !["PENDING", "UNKNOWN"].includes(lastResult.code) ||
            live.jobPresent !== true || live.jobCompleted !== false || live.networkHeld !== true ||
            live.bootstrapSeen !== true || live.commandPrepared !== true || live.documentRevoked !== false ||
            live.commandIssued !== false || live.resultSeen !== false
          )) delete live.readinessState;
          return { ...receipt, ...live };
        },
        async persistCreateIntent(name, signal) {
          signal.throwIfAborted();
          return typeof name === "string" && name.length > 0;
        },
        async registerProfile(profile, signal) {
          signal.throwIfAborted();
          if (!validProfile(profile)) return false;
          if (registered && !sameProfile(registered, profile)) return false;
          registered = structuredClone(profile);
          return true;
        },
        async verifyStarted(profile, signal) {
          signal.throwIfAborted();
          return validProfile(profile) && matches(profile) && !!getBridge();
        },
        async verifyNetwork(profile, attemptOrRequestId) {
          if (!validProfile(profile) || !matches(profile)) return false;
          if (preparedRequestId === attemptOrRequestId && lastResult?.requestId === attemptOrRequestId) {
            return resultOutcome(lastResult) === "APPLIED";
          }
          const bridge = getBridge();
          if (!bridge || !profile.extensionNonce) return false;
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(new Error("Nối proxy verification timed out.")), 120_000);
          try {
            const result = await bridge.waitForTrialNoiProxyResultForAttempt(
              profile.extensionNonce, attemptOrRequestId, controller.signal, 120_000);
            if (controller.signal.aborted || !matches(profile)) return false;
            // The bridge maps a current login attempt to its existing proxy UUID.
            // This may recover verified evidence, but never prepares a change.
            if (!preparedRequestId) {
              if (!REQUEST_RE.test(result.requestId) || result.historical || resultOutcome(result) !== "APPLIED") return false;
              preparedRequestId = result.requestId;
            }
            return observe(result, preparedRequestId) === "APPLIED";
          } catch {
            return false;
          } finally { clearTimeout(timer); }
        },
        async verifyBootstrap(profile, claim) {
          return validProfile(profile) && matches(profile)
            && Number.isSafeInteger(claim.tabId) && claim.tabId >= 0
            && typeof claim.documentId === "string" && claim.documentId.length > 0
            && claim.bootstrapAttemptId === profile.bootstrapAttemptId;
        },
        async observeBootstrap() { /* Presence is consumed by the bridge command lane. */ }
      };
    }
  };
}
