// Trial-only read-only rendezvous. This does not authorize browser actions.
// Both inputs MUST come from separate authenticated native gateway callbacks.
// A root-process match is NOT proof that a page nonce or document is trusted.
import { inspectWindowsNativePeer, inspectWindowsNativePeerCandidates, type NativePeer, type Observation } from './noiWindowsPeerTrial.js';

export type Owner = { profileId:string; operationId:string; generation:number; profileDirectory:string; revision?:number };
type Source = 'helper'|'noi';
type Scope = { source:Source; peer:NativePeer; signal:AbortSignal; probe:(signal:AbortSignal)=>Promise<boolean> };
type Candidate = { owner:Owner; observation:Extract<Observation,{state:'OBSERVED'}> };
const valid = (o:Owner) => /^[a-f0-9]{24}$/.test(o.profileId) && !!o.operationId &&
  Number.isSafeInteger(o.generation) && o.generation>=0 && !!o.profileDirectory;
const same = (a:Owner,b:Owner) => a.profileId===b.profileId && a.operationId===b.operationId &&
  a.generation===b.generation && a.revision===b.revision && a.profileDirectory.toLowerCase()===b.profileDirectory.toLowerCase();
const unique = (owners:Owner[]) => new Set(owners.map(o=>o.profileId)).size===owners.length;

export function createOwnerObservation(deps:{
  listOwners:()=>Promise<Owner[]>;
  browserImage:string;
  inspect?:typeof inspectWindowsNativePeer;
  onPair:(pair:{owner:Owner; root:{pid:number;created:string}; signal:AbortSignal; verifyPeers:(signal:AbortSignal)=>Promise<boolean>})=>Promise<void>;
}) {
  const inspect=deps.inspect || inspectWindowsNativePeer;
  const waiting = new Map<string,{owner:Owner; root:{pid:number;created:string}; scopes:Partial<Record<Source,Scope>>; done:Promise<void>; finish:()=>void}>();
  async function offer(scope:Scope):Promise<void> {
    if(!scope || !['helper','noi'].includes(scope.source) || scope.signal.aborted) return;
    let owners:Owner[];
    try {owners=await deps.listOwners();} catch {return;}
    if(scope.signal.aborted || !Array.isArray(owners) || owners.length>9 || owners.some(o=>!valid(o)) || !unique(owners)) return;
    const candidates:Candidate[]=[];
    if(!deps.inspect) {
      const results=await inspectWindowsNativePeerCandidates(scope.peer,owners.map(o=>o.profileDirectory),deps.browserImage,scope.signal);
      for(const row of results) for(const owner of owners) if(owner.profileDirectory===row.profileDir) candidates.push({owner,observation:row.observation});
    } else {
      for(const owner of owners) {
        if(scope.signal.aborted) return;
        try { const observation=await inspect(scope.peer,owner.profileDirectory,deps.browserImage,scope.signal);
          if(observation.state==='OBSERVED') candidates.push({owner,observation});
        } catch {return;}
      }
    }
    if(scope.signal.aborted || candidates.length!==1 || !await scope.probe(scope.signal) || scope.signal.aborted) return;
    const {owner,observation}=candidates[0]; const root=observation.root;
    const key=`${owner.profileId}:${owner.operationId}:${owner.generation}:${owner.revision}:${root.pid}:${root.created}`;
    let row=waiting.get(key);
    if(!row) {
      let finish!:()=>void;const done=new Promise<void>(resolve=>{finish=resolve;});
      row={owner:{...owner},root:{...root},scopes:{},done,finish}; waiting.set(key,row);
    }
    if(row.scopes[scope.source] || !same(row.owner,owner)) return;
    row.scopes[scope.source]=scope;
    const ownRow=row;
    const abort=()=>{if(waiting.get(key)===ownRow){waiting.delete(key);ownRow.finish();}};
    scope.signal.addEventListener('abort',abort,{once:true});
    try {
      const h=row.scopes.helper,n=row.scopes.noi;
      if(h && n) {
        const signal=AbortSignal.any([h.signal,n.signal]);
        // This closure expires with either gateway. Consumers must call it at
        // the effect boundary; matching PID alone is never lasting authority.
        const verifyPeers=async(requestSignal:AbortSignal)=>{
          const active=AbortSignal.any([signal,requestSignal]);
          if(active.aborted)return false;
          try {
            const fresh=await deps.listOwners();
            if(active.aborted||!Array.isArray(fresh)||fresh.length>9||!fresh.every(valid)||!unique(fresh)||fresh.filter(x=>same(x,owner)).length!==1)return false;
            if(!await h.probe(active)||active.aborted||!await n.probe(active)||active.aborted)return false;
            const after=await deps.listOwners();
            return !active.aborted&&Array.isArray(after)&&after.length<=9&&after.every(valid)&&unique(after)&&after.filter(x=>same(x,owner)).length===1;
          }catch{return false;}
        };
        if(await verifyPeers(signal)) {
          await deps.onPair({owner:{...owner},root:{...root},signal,verifyPeers});
        }
        abort();
      }
      await ownRow.done;
    } catch { abort(); } finally {scope.signal.removeEventListener('abort',abort);}
  }
  return Object.freeze({offer});
}
