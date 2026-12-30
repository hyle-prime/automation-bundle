import test from "node:test";
import assert from "node:assert/strict";
import {awaitClosedProfileNativeRelease,NoiClosedProfileReleasePendingError} from "./noiClosedProfileRelease.js";
import {confirmNativeRelease} from "../core/autoCreateNoiProductionBridge.js";
import type {AutoCreatePersistedSlot} from "../core/autoCreateTypes.js";
const slot={networkMode:"noi",profileId:"a".repeat(24),noiProcessIdentity:"41:638000000000000000"} as AutoCreatePersistedSlot;
const signal=()=>new AbortController().signal;
function clock(){let time=0;return {now:()=>time,wait:async(ms:number)=>{time+=ms;}};}

test("old companion periodic sweep must actually drain receiver before closure resolves",async()=>{
 const fake=clock();const receiver=new Set([41,99]);let replies=0;
 await awaitClosedProfileNativeRelease(slot,signal(),async(row,cancel)=>{
  replies++;if(fake.now()>=5000)receiver.delete(41);
  return confirmNativeRelease(row,cancel,{isIdle:()=>true,isNativePidDrained:pid=>!receiver.has(pid!)});
 },fake);
 assert.equal(fake.now(),5000);assert.equal(replies,21);assert.deepEqual([...receiver],[99]);
});

test("false drain never frees a profile and expires with retryable pending error",async()=>{
 const fake=clock();const receiver=new Set([41]);
 await assert.rejects(awaitClosedProfileNativeRelease(slot,signal(),async()=>false,{...fake,budgetMs:1000}),
  error=>error instanceof NoiClosedProfileReleasePendingError && error.retryable);
 assert.equal(fake.now(),1000);assert.equal(receiver.has(41),true);
});

test("lost drain ACK is unconfirmed until a fresh trusted reply",async()=>{
 const fake=clock();let calls=0;const receiver=new Set([41]);
 await awaitClosedProfileNativeRelease(slot,signal(),async()=>{
  receiver.delete(41);if(++calls===1)throw new Error("lost acknowledgement");return !receiver.has(41);
 },fake);
 assert.equal(calls,2);assert.equal(fake.now(),250);
});

test("legacy missing PID requires whole native queue drained",async()=>{
 const fake=clock();const legacy={...slot,noiProcessIdentity:undefined};const receiver=new Set([99]);
 await assert.rejects(awaitClosedProfileNativeRelease(legacy,signal(),async(row,cancel)=>
  confirmNativeRelease(row,cancel,{isIdle:()=>true,isNativePidDrained:pid=>pid===null && receiver.size===0}),
 {...fake,budgetMs:500}),NoiClosedProfileReleasePendingError);
 assert.deepEqual([...receiver],[99]);receiver.clear();
 await awaitClosedProfileNativeRelease(legacy,signal(),async(row,cancel)=>
  confirmNativeRelease(row,cancel,{isIdle:()=>true,isNativePidDrained:()=>receiver.size===0}),fake);
});

test("abort during an unresponsive drain stops waiting and rejects its late positive reply",async()=>{
 const controller=new AbortController();let resolve!:(value:boolean)=>void,entered!:()=>void;
 const started=new Promise<void>(r=>entered=r);const pending=new Promise<boolean>(r=>resolve=r);
 const task=awaitClosedProfileNativeRelease(slot,controller.signal,async()=>{entered();return pending;});
 await started;controller.abort(new Error("stopped"));await assert.rejects(task,/stopped/);resolve(true);
});

test("non-native profile disposal needs no native confirmation",async()=>{
 let queried=false;await awaitClosedProfileNativeRelease({...slot,networkMode:"gologin"},signal(),async()=>{queried=true;return false;});
 assert.equal(queried,false);
});

test("positive evidence after the budget and busy admission both remain unconfirmed",async()=>{
 const fake=clock();await assert.rejects(awaitClosedProfileNativeRelease(slot,signal(),async()=>{
  await fake.wait(8000);return true;
 },fake),NoiClosedProfileReleasePendingError);
 const busy=clock();await assert.rejects(awaitClosedProfileNativeRelease(slot,signal(),async(row,cancel)=>
  confirmNativeRelease(row,cancel,{isIdle:()=>false,isNativePidDrained:()=>true}),{...busy,budgetMs:500}),NoiClosedProfileReleasePendingError);
});
