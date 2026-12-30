// Trial composition of authenticated native gateway observations with
// Operator internal snapshots. Observations are not authorization grants.
import {win32} from 'node:path';
import {createClaimOwnerObservation} from './claimOwnerObservation.js';
import type {NativePeer} from './noiWindowsPeerTrial.js';
import type {createOwnerObservation} from './ownerObservation.js';
type BridgeRow={nonce:string;bootstrapAttemptId:string;profileId:string;tabId:number;documentId:string;revision:number};
type RegistryRow={profileId:string;operationId:string;generation:number;ownerRevision:number;profileDirectory:string};
type Claim={nonce:string;attemptId:string;documentId:string;tabId:number};
type NativeClaim={origin:string;clientId:string;hello:string};
type Probe=(signal:AbortSignal)=>Promise<boolean>;
type Navigate=(value:Record<string,unknown>,signal:AbortSignal)=>Promise<string>;
type Command=(value:Record<string,unknown>,signal:AbortSignal)=>Promise<string>;
type Route=(value:Record<string,unknown>,signal:AbortSignal)=>Promise<{state:'CURRENT'|'UNKNOWN'|'REJECTED';revision?:string}>;
type RegisterScopeHandler=(handler:(probeId:string,signal:AbortSignal)=>Promise<Record<string,unknown>|null>)=>void;
const ORIGIN_HELPER='chrome-extension://mkgohmbhiedjbkcaakpmfkpoffonapeb';
const ORIGIN_NOI='chrome-extension://oelcilnmihgpeihnmngcabdaolmcfdpj';
export function createOperatorPeerObservation(deps:{
 bridgeSnapshot:()=>BridgeRow[];registrySnapshot:()=>RegistryRow[];browserImage:string;profilesRoot:string;
 inspect?:Parameters<typeof createOwnerObservation>[0]['inspect'];
 verifyWorkerDocument:(claim:Claim,revision:number,signal:AbortSignal)=>Promise<boolean>;
 onObservation:(x:{profileId:string;operationId:string;generation:number;claim:Claim;root:{pid:number;created:string};signal:AbortSignal;verifyPeerAndDocument:(signal:AbortSignal)=>Promise<boolean>;navigate?:Navigate;command?:Command;ownerBind?:Command;registerScopeHandler?:RegisterScopeHandler;status?:Command;route?:Route;helperSession?:{clientId:string;hello:string}})=>Promise<void>;
}){
 const normalize=(x:string)=>win32.normalize(win32.resolve(x)).replace(/[\\/]+$/,'').toLowerCase();
 const listJobs=async()=>{
  const bs=deps.bridgeSnapshot(),rs=deps.registrySnapshot();
  if(!Array.isArray(bs)||!Array.isArray(rs)||bs.length>9||rs.length>9||!win32.isAbsolute(deps.profilesRoot))return [];
  return bs.flatMap(b=>{
   const owners=rs.filter(r=>r.profileId===b.profileId&&/^[a-f0-9]{24}$/.test(r.profileId)&&!!r.operationId&&Number.isSafeInteger(r.generation)&&r.generation>=0&&Number.isSafeInteger(r.ownerRevision)&&r.ownerRevision>=1&&
     typeof r.profileDirectory==='string'&&win32.isAbsolute(r.profileDirectory)&&normalize(r.profileDirectory)===normalize(win32.join(deps.profilesRoot,r.profileId)));
   if(owners.length!==1)return [];
   const r=owners[0];return [{owner:{profileId:r.profileId,operationId:r.operationId,generation:r.generation,revision:r.ownerRevision,profileDirectory:r.profileDirectory},nonce:b.nonce,bootstrapAttemptId:b.bootstrapAttemptId}];
  });
 };
 const verifyDocument=async(c:Claim,signal:AbortSignal)=>{
  const rows=deps.bridgeSnapshot().filter(b=>b.nonce===c.nonce&&b.bootstrapAttemptId===c.attemptId&&b.documentId===c.documentId&&b.tabId===c.tabId);
  if(rows.length!==1||!Number.isSafeInteger(rows[0].revision)||rows[0].revision<1||signal.aborted)return false;
  const rev=rows[0].revision;
  if(!await deps.verifyWorkerDocument(c,rev,signal)||signal.aborted)return false;
  const after=deps.bridgeSnapshot().filter(b=>b.nonce===c.nonce&&b.bootstrapAttemptId===c.attemptId&&b.documentId===c.documentId&&b.tabId===c.tabId&&b.revision===rev);
  return after.length===1&&!signal.aborted;
 };
 const join=createClaimOwnerObservation({browserImage:deps.browserImage,inspect:deps.inspect,listJobs,verifyDocument,onVerifiedObservation:async({owner,root,claim,signal,verifyPeerAndDocument,navigate,command,ownerBind,registerScopeHandler,status,route,helperSession})=>{
  if(!signal.aborted)await deps.onObservation({profileId:owner.profileId,operationId:owner.operationId,generation:owner.generation,claim,root,signal,verifyPeerAndDocument,navigate,command,ownerBind,registerScopeHandler,status,route,helperSession});
 }});
 // Install ONLY as observe callback to the pinned Helper/Nối gateways, not an
 // HTTP listener. Worker-origin claims alone do not become browser identity.
 return Object.freeze({
  helper:async(c:NativeClaim,p:NativePeer,claim:Claim,probe:Probe,signal:AbortSignal,documentProbe?:Probe,navigate?:Navigate,command?:Command,ownerBind?:Command,registerScopeHandler?:RegisterScopeHandler,status?:Command,route?:Route)=>{if(c.origin===ORIGIN_HELPER&&!signal.aborted)await join.helper(p,claim,probe,signal,documentProbe,navigate,command,{clientId:c.clientId,hello:c.hello},ownerBind,registerScopeHandler,status,route);},
  noi:async(c:NativeClaim,p:NativePeer,probe:Probe,signal:AbortSignal)=>{if(c.origin===ORIGIN_NOI&&!signal.aborted)await join.noi(p,probe,signal);}
 });
}
