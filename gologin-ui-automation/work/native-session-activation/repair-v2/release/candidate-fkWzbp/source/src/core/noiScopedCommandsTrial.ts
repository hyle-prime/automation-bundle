import type { NoiBoundChannel, NoiOwner, NoiPipelineAdapter, NoiProfile } from './autoCreateNoiPipeline.js';
import type { NoiCommandContext } from './noiWorkerCommandSignerTrial.js';

type Action = {op:'owner-bind'} | {op:'initial-proxy'|'proxy-status';requestId:string};
type Signer = {issue(action:Action):Promise<Record<string,unknown>|null>;
  issueScopeProof(probeId:string):Promise<Record<string,unknown>|null>};
type Row = {context:NoiCommandContext;slot:number;signal:AbortSignal;signer:Signer;bound:boolean;initialUsed:boolean};
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const equal=(a:NoiCommandContext,b:NoiCommandContext)=>JSON.stringify(a)===JSON.stringify(b);

/** Trial composition only. signerFactory must remain desktop-private and use
 * a verified isolated signer with durable reservations and revalidation.
 * A scheduler waiter or a signed message alone never establishes ownership. */
export function createNoiScopedCommandsTrial(options:{
  scheduler:Pick<NoiPipelineAdapter,'withBoundOwner'>;
  signerFactory(context:NoiCommandContext,signal:AbortSignal):Signer;
  revalidate(context:NoiCommandContext,signal:AbortSignal):Promise<boolean>;
}):Pick<NoiPipelineAdapter,'withBoundOwner'|'bindProfile'|'requestProxy'|'readProxyStatus'> {
  const rows=new WeakMap<NoiBoundChannel,Row>();
  function context(owner:NoiOwner,profile:NoiProfile,channel:NoiBoundChannel):NoiCommandContext|null {
    if(!/^[a-f0-9]{24}$/.test(profile.profileId)||!Number.isInteger(owner.slot)||owner.slot<1||owner.slot>9||
      !Number.isSafeInteger(channel.ownerRevision)||channel.ownerRevision! < 1)return null;
    return {owner:{profileId:profile.profileId,operationId:owner.operationId,generation:owner.generation,ownerRevision:channel.ownerRevision!},
      claim:{...channel.claim},session:{...channel.helperSession}};
  }
  async function current(row:Row,channel:NoiBoundChannel,owner:NoiOwner,profile:NoiProfile,signal:AbortSignal){
    const now=context(owner,profile,channel);
    try{return !signal.aborted&&!row.signal.aborted&&rows.get(channel)===row&&owner.slot===row.slot&&!!now&&equal(now,row.context)&&
      await options.revalidate(structuredClone(row.context),AbortSignal.any([signal,row.signal]))===true&&
      !signal.aborted&&!row.signal.aborted&&rows.get(channel)===row&&equal(context(owner,profile,channel)!,row.context);}
    catch{return false;}
  }
  const bindProfile:NoiPipelineAdapter['bindProfile']=async(owner,profile,signal,channel)=>{
    if(signal.aborted||rows.has(channel)||!channel.ownerBind||!channel.registerScopeHandler)return false;
    const captured=context(owner,profile,channel);if(!captured)return false;
    let row:Row;
    try{
      row={context:captured,slot:owner.slot,signal,signer:options.signerFactory(structuredClone(captured),signal),bound:false,initialUsed:false};
      rows.set(channel,row);signal.addEventListener('abort',()=>rows.delete(channel),{once:true});
      channel.registerScopeHandler(async(probeId,probeSignal)=>{
        if(!/^[a-f0-9]{32}$/.test(probeId)||!await current(row,channel,owner,profile,probeSignal))return null;
        const proof=await row.signer.issueScopeProof(probeId);
        return await current(row,channel,owner,profile,probeSignal)?proof:null;
      });
      if(!await current(row,channel,owner,profile,signal))return false;
      const message=await row.signer.issue({op:'owner-bind'});
      if(!message||!await current(row,channel,owner,profile,signal))return false;
      const result=await channel.ownerBind(message,signal);
      row.bound=result==='ACCEPTED'&&await current(row,channel,owner,profile,signal);
      return row.bound;
    }catch{return false;}
  };
  async function send(kind:'initial-proxy'|'proxy-status',owner:NoiOwner,profile:NoiProfile,id:string,signal:AbortSignal,channel:NoiBoundChannel){
    const row=rows.get(channel),transport=kind==='initial-proxy'?channel.command:channel.status;
    if(!row?.bound||!uuid.test(id)||!transport||!await current(row,channel,owner,profile,signal))return 'UNKNOWN' as const;
    if(kind==='initial-proxy') {if(row.initialUsed)return 'UNKNOWN' as const;row.initialUsed=true;}
    try{
      const message=await row.signer.issue({op:kind,requestId:id});
      if(!message||!await current(row,channel,owner,profile,signal))return 'UNKNOWN' as const;
      const result=await transport.call(channel,message,signal);
      if(!await current(row,channel,owner,profile,signal))return 'UNKNOWN' as const;
      return ['APPLIED','PENDING','UNKNOWN','REJECTED'].includes(result)?result as 'APPLIED'|'PENDING'|'UNKNOWN'|'REJECTED':'UNKNOWN' as const;
    }catch{return 'UNKNOWN' as const;}
  }
  return {withBoundOwner:options.scheduler.withBoundOwner.bind(options.scheduler),bindProfile,
    requestProxy:(...args)=>send('initial-proxy',...args),readProxyStatus:(...args)=>send('proxy-status',...args)};
}
