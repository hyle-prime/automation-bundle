// Trial-only adapter between native Helper claim and process-pair observation.
// The page cannot prove its own document identity; the caller MUST supply a
// worker-backed verifier and a source of current Operator-owned bootstrap jobs.
import {createOwnerObservation, type Owner} from './ownerObservation.js';
import type {NativePeer} from './noiWindowsPeerTrial.js';
type Claim={nonce:string;attemptId:string;documentId:string;tabId:number};
type Job={owner:Owner;nonce:string;bootstrapAttemptId:string};
type Scope={peer:NativePeer;signal:AbortSignal;probe:(signal:AbortSignal)=>Promise<boolean>};
type Navigate=(value:Record<string,unknown>,signal:AbortSignal)=>Promise<string>;
type Command=(value:Record<string,unknown>,signal:AbortSignal)=>Promise<string>;
type Route=(value:Record<string,unknown>,signal:AbortSignal)=>Promise<{state:'CURRENT'|'UNKNOWN'|'REJECTED';revision?:string}>;
type RegisterScopeHandler=(handler:(probeId:string,signal:AbortSignal)=>Promise<Record<string,unknown>|null>)=>void;
type HelperSession={clientId:string;hello:string};
const validClaim=(c:Claim)=>!!c&&/^[a-f0-9]{48}$/.test(c.nonce)&&/^[a-f0-9]{48}$/.test(c.attemptId)&&
 typeof c.documentId==='string'&&/^[a-zA-Z0-9_-]{1,128}$/.test(c.documentId)&&Number.isSafeInteger(c.tabId)&&c.tabId>=0;
const ownerKey=(o:Owner)=>`${o.profileId}:${o.operationId}:${o.generation}:${o.revision}:${o.profileDirectory.toLowerCase()}`;
export function createClaimOwnerObservation(deps:{
 listJobs:()=>Promise<Job[]>; browserImage:string;
 verifyDocument:(claim:Claim,signal:AbortSignal)=>Promise<boolean>;
 onVerifiedObservation:(value:{owner:Owner;root:{pid:number;created:string};claim:Claim;signal:AbortSignal;verifyPeerAndDocument:(signal:AbortSignal)=>Promise<boolean>;navigate?:Navigate;command?:Command;ownerBind?:Command;registerScopeHandler?:RegisterScopeHandler;status?:Command;route?:Route;helperSession?:HelperSession})=>Promise<void>;
 inspect?:Parameters<typeof createOwnerObservation>[0]['inspect'];
}){
 const claims=new Map<string,{claim:Claim;signal:AbortSignal;documentProbe:(signal:AbortSignal)=>Promise<boolean>;navigate?:Navigate;command?:Command;ownerBind?:Command;registerScopeHandler?:RegisterScopeHandler;status?:Command;route?:Route;helperSession?:HelperSession}>();
 const current=async(claim:Claim,signal:AbortSignal)=>{
  if(signal.aborted||!validClaim(claim))return null;
  const jobs=await deps.listJobs();
  if(signal.aborted||!Array.isArray(jobs)||jobs.length>9)return null;
  const hits=jobs.filter(j=>j.nonce===claim.nonce&&j.bootstrapAttemptId===claim.attemptId);
  if(hits.length!==1||!await deps.verifyDocument(claim,signal)||signal.aborted)return null;
  // Verification is asynchronous. Do not let a completed worker check for an
  // old generation or replaced owner survive a concurrent registry change.
  const after=await deps.listJobs();
  if(signal.aborted||!Array.isArray(after)||after.length>9)return null;
  const fresh=after.filter(j=>j.nonce===claim.nonce&&j.bootstrapAttemptId===claim.attemptId);
  if(fresh.length!==1||ownerKey(fresh[0].owner)!==ownerKey(hits[0].owner))return null;
  return fresh[0];
 };
 const observation=createOwnerObservation({browserImage:deps.browserImage,inspect:deps.inspect,
  listOwners:async()=>{const jobs=await deps.listJobs();return jobs.map(j=>j.owner);},
  onPair:async({owner,root,signal,verifyPeers})=>{
   const row=claims.get(ownerKey(owner));if(!row||row.signal.aborted||signal.aborted)return;
   const both=AbortSignal.any([signal,row.signal]);const job=await current(row.claim,both);
   if(!job||ownerKey(job.owner)!==ownerKey(owner)||both.aborted)return;
   const verifyPeerAndDocument=async(requestSignal:AbortSignal)=>{
    const active=AbortSignal.any([both,requestSignal]);if(active.aborted)return false;
    try{const before=await current(row.claim,active);if(!before||ownerKey(before.owner)!==ownerKey(owner)||active.aborted)return false;
     if(!await verifyPeers(active)||active.aborted||!await row.documentProbe(active)||active.aborted)return false;
     const after=await current(row.claim,active);return !!after&&ownerKey(after.owner)===ownerKey(owner)&&!active.aborted;
    }catch{return false;}
   };
   await deps.onVerifiedObservation({owner,root,claim:{...row.claim},signal:both,verifyPeerAndDocument,navigate:row.navigate,command:row.command,ownerBind:row.ownerBind,registerScopeHandler:row.registerScopeHandler,status:row.status,route:row.route,helperSession:row.helperSession});
  }});
 return Object.freeze({
  async helper(peer:NativePeer,claim:Claim,probe:Scope['probe'],signal:AbortSignal,documentProbe?:(signal:AbortSignal)=>Promise<boolean>,navigate?:Navigate,command?:Command,helperSession?:HelperSession,ownerBind?:Command,registerScopeHandler?:RegisterScopeHandler,status?:Command,route?:Route){
   try {if(typeof documentProbe!=='function')return;const job=await current(claim,signal);if(!job||signal.aborted)return;
    const key=ownerKey(job.owner);if(claims.has(key))return;
    const record={claim:{...claim},signal,documentProbe,navigate,command,helperSession,ownerBind,registerScopeHandler,status,route};claims.set(key,record);
    try{await observation.offer({source:'helper',peer,probe,signal});}finally{if(claims.get(key)===record)claims.delete(key);}
   }catch{return;}
  },
  async noi(peer:NativePeer,probe:Scope['probe'],signal:AbortSignal){
   try{await observation.offer({source:'noi',peer,probe,signal});}catch{return;}
  }
 });
}
