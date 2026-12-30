// Experimental composition only. `open` must validate binary hashes, fixed
// paths, receipt, origin, broker process and provide an authenticated proof
// client BEFORE returning private broker streams. No IPC installs this factory.
import type {Readable,Writable} from 'node:stream';
import {attachNoiPeerGatewaysTrial} from './noiPeerGatewaysTrial.js';
type Config=Parameters<typeof attachNoiPeerGatewaysTrial>[0];
type Endpoint<T>={input:Readable;output:Writable;admit:T;isPending:Config['helper']['isPending'];release:Config['helper']['release'];close():void};
type Helper=Endpoint<Config['helper']['admit']>;
type Noi=Endpoint<Config['noi']['admit']>;
export async function installNoiPeerTrial(options:Omit<Config,'helper'|'noi'> & {
 signal:AbortSignal;
 openHelper:(signal:AbortSignal)=>Promise<Helper>;
 openNoi:(signal:AbortSignal)=>Promise<Noi>;
}) {
 const controller=new AbortController();const signal=AbortSignal.any([controller.signal,options.signal]);
 let helper:Helper|undefined,noi:Noi|undefined,gateways:ReturnType<typeof attachNoiPeerGatewaysTrial>|undefined;
 let stopped=false;
 const stop=()=>{if(stopped)return;stopped=true;controller.abort();try{gateways?.stop();}finally{try{noi?.close();}finally{helper?.close();}}};
 const onAbort=()=>stop();
 if(signal.aborted)throw new Error('Nối installer aborted');
 signal.addEventListener('abort',onAbort,{once:true});
 try {
  const open=async<T extends {close():void}>(fn:(signal:AbortSignal)=>Promise<T>):Promise<T>=>{
   // If the opener resolves after cancellation, close that late endpoint.
   let abandoned=false;
   const pending=Promise.resolve().then(()=>fn(signal)).then(value=>{if(abandoned)value.close();return value;});
   let onCancelled:(()=>void)|undefined;
   const cancelled=new Promise<never>((_resolve,reject)=>{onCancelled=()=>{abandoned=true;reject(new Error('Nối installer aborted'));};
    if(signal.aborted)onCancelled();else signal.addEventListener('abort',onCancelled,{once:true});});
   let value:T;
   try{value=await Promise.race([pending,cancelled]);}finally{if(onCancelled)signal.removeEventListener('abort',onCancelled);}
   if(signal.aborted||stopped){value.close();throw new Error('Nối installer aborted');}
   return value;
  };
  helper=await open(options.openHelper);noi=await open(options.openNoi);
  if(signal.aborted||stopped)throw new Error('Nối installer aborted');
  gateways=attachNoiPeerGatewaysTrial({...options,helper,noi});
  if(signal.aborted||stopped)throw new Error('Nối installer aborted');
  return Object.freeze({stop});
 }catch(e){stop();throw e;}
}
