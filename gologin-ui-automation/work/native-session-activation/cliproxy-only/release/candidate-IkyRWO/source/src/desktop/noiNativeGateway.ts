import { spawn } from "node:child_process";
import {createNoiNativeSessionLifetime} from "./noiNativeSessionLifetime.js";
import { dirname } from "node:path";
import type { Readable, Writable } from "node:stream";
import { prepareNoiDesktopRelease } from "./noiReleaseGate.mjs";
import { PACKAGED_RELEASE_TRUST as compiledNoiNativeTrust } from "./noiCompiledReleaseTrust.js";

const fixedOrigin = "chrome-extension://oelcilnmihgpeihnmngcabdaolmcfdpj";
const maxFrame = 1300;
const isHex = (value: unknown, count: number): value is string =>
  typeof value === "string" && value.length === count && /^[a-f0-9]+$/.test(value);
const plain = (data: unknown): data is Record<string, unknown> =>
  !!data && typeof data === "object" && Object.getPrototypeOf(data) === Object.prototype;
const exact = (data: Record<string, unknown>, keys: string[]) =>
  Object.keys(data).length === keys.length && keys.every(k => Object.hasOwn(data,k));

export type NativeClaim = {origin:string;clientId:string;hello:string};
export type Admission = {ok:true;hello:string;fingerprint:string} | {ok:false;error:string};
export type SignedAdmission = {ok:true;hello:string;fingerprint:string;installationProof:string} | {ok:false;error:string};
export type AdmissionPort = {
  admitNative(claim:NativeClaim): Admission;
  isPending(claim:NativeClaim, admission:Admission):boolean;
  releasePending(claim:NativeClaim, admission:Admission): void;
  /** Internal cleanup after independently confirmed browser termination. */
  releaseNativeSession?(claim:NativeClaim, admission:Admission): boolean;
  isCurrentNativeSession?(claim:NativeClaim, admission:Admission): boolean;
  /** Trusted broker evidence for session lifetime only, never profile authority. */
  trackNativeSession?(claim:NativeClaim, admission:SignedAdmission, peer:NativeBrowserPeer): boolean | void;
  // A strictly provisional observation, invalidated by signal even if the
  // callback throws, the broker disconnects or the reply is flushed. Never use
  // this as profile binding or authorization to perform effects.
  observeNativePeer?(claim:NativeClaim, peer:NativeBrowserPeer, signal:AbortSignal):void|Promise<void>;
};
export type NativeBrowserPeer = {pid:number;created:string};
export type ProofClient = {
  readonly ready:Promise<boolean>;
  admit(claim:NativeClaim): Promise<SignedAdmission>;
  close():void;
};
const rejection: SignedAdmission = {ok:false,error:"UNAVAILABLE"};

export function nativeFrame(data:unknown) {
  const payload=Buffer.from(JSON.stringify(data),"utf8");
  if(!payload.length || payload.length>maxFrame) throw new Error("invalid native frame");
  const header=Buffer.alloc(4);
  header.writeUInt32LE(payload.length);
  return Buffer.concat([header,payload]);
}

// Private stdio of the direct, pinned broker only. Each broker request waits for
// the previous signed response. No HTTP, extension or renderer-facing adapter.
export function acceptOwnedNativeBrokerAsync(
  from:Readonly<Pick<Readable,"on">>, to:Readonly<Pick<Writable,"on"|"write">>,
  client:Pick<ProofClient,"admit">, port:Pick<AdmissionPort,"releasePending"|"isPending"|"observeNativePeer"|"trackNativeSession">,
  onProtocolError:()=>void,
  lifetime?: Pick<ReturnType<typeof createNoiNativeSessionLifetime>, "inspectAdmission">
) {
  let box=Buffer.alloc(0), alive=true, draining=false,queuedBytes=0, proofsInFlight=0;
  // A frame queued behind another proof must not receive a fresh budget.
  const arrivals: { bytes:number; remaining:()=>number }[]=[];
  function consume(bytes:number) {
    const remaining=arrivals[0].remaining;
    while(bytes>0) {
      const head=arrivals[0], used=Math.min(head.bytes,bytes);
      bytes-=used;head.bytes-=used;
      if(!head.bytes)arrivals.shift();
    }
    return remaining;
  }
  const seen=new Set<string>();
  const provisional=new Set<AbortController>();
  const pendingWrites=new Set<()=>void>();
  const closed=new AbortController();
  const invalidate=(controller:AbortController)=>{provisional.delete(controller);controller.abort();};
  const stop=()=>{alive=false;closed.abort();box=Buffer.alloc(0);arrivals.length=0;seen.clear();for(const item of provisional)invalidate(item);for(const release of pendingWrites)release();};
  const fail=()=>{if(!alive)return;stop();onProtocolError();};
  to.on("error",fail); from.on("error",fail);
  to.on("close",fail); from.on("close",fail); from.on("end",fail);
  const write=(requestId:string,response:SignedAdmission, peer?:AbortController, onUnflushed?:()=>void)=>{
    if(!alive)throw Error();
    let settled=false;
    const release=()=>{if(settled)return;settled=true;pendingWrites.delete(release);onUnflushed?.();};
    if(onUnflushed)pendingWrites.add(release);
    const frame=nativeFrame({requestId,response});
    if(queuedBytes+frame.length>64*(maxFrame+4)){release();throw Error();}
    queuedBytes+=frame.length;let counted=true;
    const uncount=()=>{if(counted){counted=false;queuedBytes-=frame.length;}};
    try{to.write(frame,(error?:Error|null)=>{
      uncount();if(peer)invalidate(peer);
      if(error){release();fail();}else{settled=true;pendingWrites.delete(release);}
    });}catch(error){uncount();release();throw error;}
  };
  const drain=async()=>{
    if(draining || !alive)return;
    draining=true;
    try {
      while(alive && box.length>=4){
        const count=box.readUInt32LE(0);
        if(!count || count>maxFrame)throw Error();
        if(box.length<count+4)return;
        const payload=box.subarray(4,count+4);
        const message:unknown=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(payload));
        box=box.subarray(count+4);
        if(!plain(message) || !Buffer.from(JSON.stringify(message),"utf8").equals(payload) ||
           !exact(message,["v","op","requestId","origin","clientId","hello","browserPid","browserCreated"]) ||
           message.v!==1 || message.op!=="verified-native" || !isHex(message.requestId,32))throw Error();
        const requestId=message.requestId;
        const remainingBudget=consume(count+4);
        if(seen.has(requestId)){write(requestId,{ok:false,error:"REPLAY"});continue;}
        if(seen.size>=4096){write(requestId,{ok:false,error:"LIMIT"});continue;}
        seen.add(requestId);
        if(message.origin!==fixedOrigin || !isHex(message.clientId,32) ||
           !isHex(message.hello,130) || !message.hello.startsWith("04") ||
           !Number.isSafeInteger(message.browserPid) || (message.browserPid as number)<1 ||
           (message.browserPid as number)>2147483647 || typeof message.browserCreated!=="string" ||
           !/^[1-9][0-9]{0,18}$/.test(message.browserCreated) || BigInt(message.browserCreated)>9223372036854775807n){
          write(requestId,rejection);continue;
        }
        if(remainingBudget()<=0){write(requestId,rejection);continue;}
        const claim={origin:fixedOrigin,clientId:message.clientId,hello:message.hello};
        // Timeout/cancellation never replay admission. If the proof service
        // eventually admits the old request, explicitly revoke its pending
        // reservation without emitting a late response.
        const expired=Symbol("expired");let abandoned=false;
        let proofTimer:ReturnType<typeof setTimeout>|undefined;
        let onClosed:(()=>void)|undefined;
        let released=false, proofResult:SignedAdmission|undefined;
        const releaseAdmission=()=>{
          if(released || !proofResult?.ok)return;
          released=true;
          // A release may throw after mutation. Never replay it or strand other pending writes.
          try{port.releasePending(claim,proofResult);}catch{if(alive)fail();}
        };
        proofsInFlight++;
        const proof=Promise.resolve().then(()=>alive && !abandoned && remainingBudget()>0
          ? client.admit(claim) : rejection).then(result=>{
          proofResult=result;
          if(abandoned)releaseAdmission();
          return result;
        }).finally(()=>{proofsInFlight--;});
        const timeout=new Promise<typeof expired>(resolve=>{
          proofTimer=setTimeout(()=>{abandoned=true;resolve(expired);},Math.max(0,remainingBudget()));
          onClosed=()=>{abandoned=true;resolve(expired);};
          if(closed.signal.aborted)onClosed();else closed.signal.addEventListener("abort",onClosed,{once:true});
        });
        let signed:SignedAdmission|typeof expired;
        try {signed=await Promise.race([proof,timeout]);}
        finally {if(proofTimer)clearTimeout(proofTimer);if(onClosed)closed.signal.removeEventListener("abort",onClosed);}
        if(signed===expired){releaseAdmission();if(alive)write(requestId,rejection);continue;}
        if(!signed.ok){
          if(alive)write(requestId,signed.error==="BRIDGE_OFF"?{ok:false,error:"BRIDGE_OFF"}:rejection);
          continue;
        }
        try{
          if(alive && (abandoned || remainingBudget()<=0 || !port.isPending(claim,signed))){
            releaseAdmission();write(requestId,rejection);continue;
          }
          if(!alive || !isHex(signed.hello,130) || !signed.hello.startsWith("04") ||
            !isHex(signed.fingerprint,12) || !isHex(signed.installationProof,128))throw Error();
          let peer:AbortController|undefined;
          if(port.observeNativePeer){
            peer=new AbortController();provisional.add(peer);
            // Optional observation is bounded and never required for an
            // otherwise valid enrollment. Timeout/throw only revoke evidence.
            // The browser native side has a 5.5s overall timer and the broker
            // has 5s; the 3.5s budget starts before proof admission.
            const remaining=Math.min(2500,remainingBudget());
            if(remaining<=0){invalidate(peer);peer=undefined;}
            else {
              let timer:ReturnType<typeof setTimeout>|undefined;
              const current=peer;
              try {
                const cancelled=new Promise<void>(resolve=>current.signal.addEventListener("abort",()=>resolve(),{once:true}));
                const timed=new Promise<void>(resolve=>{timer=setTimeout(()=>{invalidate(current);resolve();},remaining);});
                const observed=Promise.resolve().then(()=>port.observeNativePeer!(claim,
                  {pid:message.browserPid as number,created:message.browserCreated as string},current.signal));
                await Promise.race([observed,cancelled,timed]);
              } catch {invalidate(current);}
              finally {if(timer)clearTimeout(timer);}
              if(!alive)throw Error();
              if(current.signal.aborted)peer=undefined;
            }
          }
          const browser={pid:message.browserPid as number,created:message.browserCreated as string};
          const valid=()=>alive && remainingBudget()>0 && port.isPending(claim,signed);
          let accepted=valid();
          if(accepted && lifetime){
            // Packaged gate. The optional trial observer never supplies this
            // evidence. A late process query cannot publish a new watch.
            const guard=new AbortController();
            const abort=()=>guard.abort();
            const timer=setTimeout(abort,Math.max(0,remainingBudget()));
            closed.signal.addEventListener("abort",abort,{once:true});
            try {
              const cancelled=new Promise<undefined>(resolve=>guard.signal.addEventListener("abort",()=>resolve(undefined),{once:true}));
              const commit=await Promise.race([lifetime.inspectAdmission(claim,signed,browser,guard.signal),cancelled]);
              accepted=!!commit && !guard.signal.aborted && valid() && commit() &&
                port.trackNativeSession?.({...claim},{...signed},{...browser})===true && valid();
            } catch {accepted=false;}
            finally {
              clearTimeout(timer);closed.signal.removeEventListener("abort",abort);guard.abort();
            }
          } else if(accepted) {
            // Preserve the optional, non-authoritative trial-only observer.
            try { port.trackNativeSession?.({...claim},{...signed},{...browser}); }
            catch { /* A trial observation cannot authorize or block enrollment. */ }
          }
          if(!accepted){
            if(peer)invalidate(peer);
            releaseAdmission();if(alive)write(requestId,rejection);continue;
          }
          write(requestId,{ok:true,hello:signed.hello,fingerprint:signed.fingerprint,
            installationProof:signed.installationProof},peer,releaseAdmission);
        } catch {
          releaseAdmission();
          throw Error();
        }
      }
    } catch {fail();}
    finally {draining=false;}
  };
  from.on("data",(chunk:Buffer)=>{
    if(!alive)return;
    if(!Buffer.isBuffer(chunk) || chunk.length+box.length>3*(maxFrame+4)){fail();return;}
    if(!chunk.length)return;
    // Wall time catches sleep and elapsed time prevents a clock rollback
    // from extending the combined proof/inspection budget.
    const wall=Date.now(), start=performance.now();
    arrivals.push({bytes:chunk.length,remaining:()=>3500-Math.max(Date.now()-wall,performance.now()-start)});
    box=Buffer.concat([box,chunk]);void drain();
  });
  return Object.assign(stop,{isIdle:()=>alive && !draining && !box.length && !proofsInFlight &&
    !queuedBytes && !pendingWrites.size && !provisional.size});
}

export function startNoiNativeCandidate(resourcesPath:string,port:AdmissionPort,packaged:boolean){
  let child:ReturnType<typeof spawn>|undefined, client:ProofClient|undefined;
  let lifetime:ReturnType<typeof createNoiNativeSessionLifetime>|undefined;
  let stopReader:ReturnType<typeof acceptOwnedNativeBrokerAsync>|undefined, stopped=false, spawned=false;
  const stop=()=>{
    if(stopped)return;
    stopped=true;
    lifetime?.close();
    stopReader?.();
    client?.close();
    child?.stdin?.destroy();
    if(child && child.exitCode===null && child.signalCode===null)child.kill();
  };
  void (async()=>{
    if(stopped || !compiledNoiNativeTrust)return;
    // Receipt, OS inspector and all four binary pins; never read the vault
    // or call safeStorage in this desktop process for the native identity.
    const release=await prepareNoiDesktopRelease({
      trust:compiledNoiNativeTrust, resourcesPath, packaged,
      expectedExtensionId:fixedOrigin.slice("chrome-extension://".length)
    });
    if(!release || stopped)return;
    const {openVerifiedProofClient}=await import("./noiProofAdapter.mjs");
    if(stopped)return;
    client=openVerifiedProofClient({release,admitNative:port.admitNative,
      releasePending:port.releasePending,onClose:stop});
    if(stopped){client.close();return;}
    if(!await client.ready || stopped){stop();return;}
    if(!port.isCurrentNativeSession || !port.releaseNativeSession || !port.trackNativeSession){stop();return;}
    lifetime=createNoiNativeSessionLifetime({
      browserImage:release.browserImages,
      isCurrent:port.isCurrentNativeSession,
      release:port.releaseNativeSession
    });
    const file=release.helperPath;
    const systemRoot=release.systemRoot;
    child=spawn(file,["--broker"],{
      shell:false,windowsHide:true,cwd:dirname(file),
      env:{SystemRoot:systemRoot,windir:systemRoot},
      stdio:["pipe","pipe","ignore"]
    });
    child.once("spawn",()=>{spawned=true;});
    child.once("error",stop);
    child.once("exit",stop);
    if(!child.stdout || !child.stdin){stop();return;}
    stopReader=acceptOwnedNativeBrokerAsync(child.stdout,child.stdin,client,port,stop,lifetime);
  })().catch(stop);
  const isReady=()=>!stopped && spawned && !!stopReader && !!child && !child.killed &&
    child.exitCode===null && child.signalCode===null && child.stdin?.writable===true && child.stdout?.readable===true;
  const isIdle=()=>isReady() && stopReader?.isIdle()===true &&
    child?.stdout?.readableLength===0 && child?.stdin?.writableLength===0;
  return {stop,isReady,isIdle,sweepSessions:async()=>{await lifetime?.sweep();}};
}

