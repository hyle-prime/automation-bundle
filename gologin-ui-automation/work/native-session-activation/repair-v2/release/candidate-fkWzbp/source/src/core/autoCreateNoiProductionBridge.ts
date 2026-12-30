import type { NoiOwner, NoiPipelineAdapter } from './autoCreateNoiPipeline.js';
import type { CreatedProfileSummary } from './chatgptLoginTypes.js';
import type { AutoCreateSupervisorDependencies } from './autoCreateSupervisor.js';

export type NoiCreatedProfile = CreatedProfileSummary & { profileId: string; extensionNonce: string; bootstrapAttemptId: string };

/** Startup is independent of terminal login. A hung observer cannot retain
 * the shared UI lease indefinitely. Timeout leaves the Create ambiguous. */
export async function waitForNoiStartup(uiReady: Promise<void>, completion: Promise<unknown>,
  signal: AbortSignal, timeoutMs = 90_000): Promise<void> {
  signal.throwIfAborted();
  let timer: ReturnType<typeof setTimeout> | undefined, abort: (() => void) | undefined;
  const cancelled = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason ?? new Error('Nối startup aborted.'));
    signal.addEventListener('abort', abort, {once:true});
    timer = setTimeout(() => reject(new Error('Nối startup is unconfirmed.')), timeoutMs);
    if(signal.aborted)abort();
  });
  try { await Promise.race([uiReady, completion.then(() => {throw new Error('Nối startup ended before UI readiness.');}), cancelled]); }
  finally {if(timer)clearTimeout(timer);if(abort)signal.removeEventListener('abort',abort);}
}
/** Trusted desktop/native adapter only. These capabilities must never come
 * from renderer IPC or from the page. No credentials are passed here. */
export interface AutoCreateNoiProductionBridge {
  /** True only when a complete, installed transport is available. */
  available?: boolean;
  /** True when the adapter needs a per-profile loopback CDP endpoint. */
  requiresProfileCdp?: boolean;
  verifyOfferTerminal: NonNullable<AutoCreateSupervisorDependencies['experimentalVerifyNoiOfferTerminal']>;
  reconcile?: AutoCreateSupervisorDependencies['experimentalNoiReconcile'];
  forOwner(owner: NoiOwner): {
    operations: Omit<NoiPipelineAdapter, 'persist' | 'canDispatch' | 'createDirect'>;
    getProxyDiagnostic?(): Record<string, unknown> | undefined;
    persistCreateIntent(name: string, signal: AbortSignal): Promise<boolean>;
    registerProfile(profile: NoiCreatedProfile, signal: AbortSignal): Promise<boolean>;
    verifyStarted(profile: NoiCreatedProfile, signal: AbortSignal): Promise<boolean>;
    verifyNetwork(profile: CreatedProfileSummary, attemptId: string): Promise<boolean>;
    verifyBootstrap(profile: CreatedProfileSummary, claim: {tabId:number;documentId:string;bootstrapAttemptId:string}): Promise<boolean>;
    observeBootstrap(profile: CreatedProfileSummary, nonce: string, claim: {tabId:number;documentId:string;bootstrapAttemptId:string}): Promise<void>;
  };
}
