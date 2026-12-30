import type { AdmissionPort, ProofClient } from "./noiNativeGateway.js";
export function openVerifiedProofClient(args:{
  release:Readonly<{helperPath:string; installationSpki:string; systemRoot:string}>;
  onClose:()=>void;
  admitNative:AdmissionPort["admitNative"];
  releasePending:AdmissionPort["releasePending"];
}):ProofClient;


export function isPrivateNoiInvocation(): boolean;
export function startPrivateNoiService(): Promise<void>;
