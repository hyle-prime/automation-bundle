import { test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough, Writable } from "node:stream";
import { acceptOwnedNativeBrokerAsync, nativeFrame, type NativeBrowserPeer } from "./noiNativeGateway.js";

const origin = "chrome-extension://oelcilnmihgpeihnmngcabdaolmcfdpj";
const msg = () => ({v:1,op:"verified-native",requestId:"a".repeat(32),origin,
  clientId:"b".repeat(32),hello:"04"+"c".repeat(128),browserPid:123,browserCreated:"133456789012345678"});
const ok = {ok:true as const,hello:"04"+"d".repeat(128),fingerprint:"e".repeat(12),installationProof:"f".repeat(128)};

test("lifetime tracking receives exact signed admission independently of provisional observation",async()=>{
  const input=new PassThrough(),output=new PassThrough();
  const tracked:unknown[]=[];let observation:AbortSignal|undefined;
  const stop=acceptOwnedNativeBrokerAsync(input,output,{admit:async()=>ok},
    {isPending:()=>true,releasePending:()=>{},observeNativePeer:(_c,_p,signal)=>{observation=signal;},
      trackNativeSession:(claim,admission,peer)=>{tracked.push({claim,admission,peer});}},()=>{});
  const response=new Promise<Buffer>(resolve=>output.once("data",resolve));
  input.write(nativeFrame(msg()));const frame=await response;
  assert.deepEqual(tracked,[{claim:{origin,clientId:msg().clientId,hello:msg().hello},admission:ok,
    peer:{pid:123,created:msg().browserCreated}}]);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(observation?.aborted,true);
  assert.equal(JSON.parse(frame.subarray(4).toString("utf8")).response.ok,true);
  stop();input.destroy();output.destroy();
});

test("failed or canceled admissions never authorize lifetime tracking",async()=>{
  for(const pending of [true,false]) {
    const input=new PassThrough(),output=new PassThrough();let tracked=0;
    const stop=acceptOwnedNativeBrokerAsync(input,output,{admit:async()=>pending?{ok:false,error:"UNAVAILABLE"}:ok},
      {isPending:()=>pending,releasePending:()=>{},trackNativeSession:()=>{tracked++;}},()=>{});
    const response=new Promise<Buffer>(resolve=>output.once("data",resolve));
    input.write(nativeFrame(msg()));await response;assert.equal(tracked,0);
    stop();input.destroy();output.destroy();
  }
});

test("a lifetime observer failure does not break a valid enrollment",async()=>{
  const input=new PassThrough(),output=new PassThrough();let released=0;
  const stop=acceptOwnedNativeBrokerAsync(input,output,{admit:async()=>ok},
    {isPending:()=>true,releasePending:()=>{released++;},trackNativeSession:()=>{throw Error("inspector unavailable");}},()=>{});
  const response=new Promise<Buffer>(resolve=>output.once("data",resolve));input.write(nativeFrame(msg()));
  assert.equal(JSON.parse((await response).subarray(4).toString("utf8")).response.ok,true);
  assert.equal(released,0);stop();input.destroy();output.destroy();
});

test("verified broker sends pinned browser observation without returning it to extension", async () => {
  const input = new PassThrough(), output = new PassThrough();
  const peers:NativeBrowserPeer[]=[]; let fail=false;
  const stop=acceptOwnedNativeBrokerAsync(input,output,{admit:async()=>ok},
    {isPending:()=>true,releasePending:()=>{},observeNativePeer:(_,p)=>{peers.push(p);}},()=>{fail=true;});
  const response=new Promise<Buffer>(resolve=>output.once("data",resolve));
  input.write(nativeFrame(msg()));
  const frame=await response, body=JSON.parse(frame.subarray(4).toString("utf8"));
  assert.deepEqual(peers,[{pid:123,created:"133456789012345678"}]);
  assert.equal(body.response.ok,true); assert.equal("browserPid" in body.response,false); assert.equal(fail,false);
  stop(); input.destroy(); output.destroy();
});

test("browser identity is rejected if missing from authenticated broker frame", async () => {
  const input=new PassThrough(),output=new PassThrough(); let observed=0;
  let failResolve!:()=>void; const failed=new Promise<void>(resolve=>{failResolve=resolve;});
  const stop=acceptOwnedNativeBrokerAsync(input,output,{admit:async()=>ok},
    {isPending:()=>true,releasePending:()=>{},observeNativePeer:()=>{observed++;}},failResolve);
  const {browserPid:_,...incomplete}=msg(); input.write(nativeFrame(incomplete));
  await failed; assert.equal(observed,0); stop(); input.destroy(); output.destroy();
});

test("invalid peer values never reach proof or observer", async () => {
  for (const changed of [{browserPid:0},{browserCreated:"01"},{browserCreated:"9223372036854775808"}]) {
    const input=new PassThrough(),output=new PassThrough(); let admitted=0, observed=0;
    const stop=acceptOwnedNativeBrokerAsync(input,output,{admit:async()=>{admitted++;return ok;}},
      {isPending:()=>true,releasePending:()=>{},observeNativePeer:()=>{observed++;}},()=>{});
    const response=new Promise<Buffer>(resolve=>output.once("data",resolve));
    input.write(nativeFrame({...msg(),...changed}));
    const frame=await response, body=JSON.parse(frame.subarray(4).toString("utf8"));
    assert.equal(body.response.ok,false); assert.equal(admitted,0); assert.equal(observed,0);
    stop(); input.destroy(); output.destroy();
  }
});

test("rejected proof or pending cancellation never emits observation", async () => {
  for (const pending of [true,false]) {
    const input=new PassThrough(),output=new PassThrough(); let observed=0;
    const client={admit:async()=>pending?{ok:false as const,error:"BRIDGE_OFF"}:ok};
    const stop=acceptOwnedNativeBrokerAsync(input,output,client,
      {isPending:()=>pending,releasePending:()=>{},observeNativePeer:()=>{observed++;}},()=>{});
    const response=new Promise<Buffer>(resolve=>output.once("data",resolve));
    input.write(nativeFrame(msg())); const frame=await response;
    assert.equal(JSON.parse(frame.subarray(4).toString("utf8")).response.ok,false);
    assert.equal(observed,0); stop(); input.destroy(); output.destroy();
  }
});

test("peer observation is invalidated when response is flushed", async () => {
  const input=new PassThrough(),output=new PassThrough(); let signal:AbortSignal|undefined;
  const stop=acceptOwnedNativeBrokerAsync(input,output,{admit:async()=>ok},
    {isPending:()=>true,releasePending:()=>{},observeNativePeer:(_c,_p,s)=>{signal=s;}},()=>{});
  const response=new Promise<Buffer>(resolve=>output.once("data",resolve));
  input.write(nativeFrame(msg())); await response; await new Promise(resolve=>setImmediate(resolve));
  assert.ok(signal); assert.equal(signal.aborted,true); stop(); input.destroy(); output.destroy();
});

test("disconnect during proof wait never produces observation and releases pending", async () => {
  const input=new PassThrough(),output=new PassThrough(); let resolveProof!:(value:typeof ok)=>void;
  const proof=new Promise<typeof ok>(resolve=>{resolveProof=resolve;});
  let release=0, observed=0, fail=0;
  acceptOwnedNativeBrokerAsync(input,output,{admit:()=>proof},
    {isPending:()=>true,releasePending:()=>{release++;},observeNativePeer:()=>{observed++;}},()=>{fail++;});
  input.write(nativeFrame(msg())); await new Promise(resolve=>setImmediate(resolve));
  input.destroy(); await new Promise(resolve=>setImmediate(resolve)); resolveProof(ok);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(fail,1); assert.equal(release,1); assert.equal(observed,0); output.destroy();
});

test("failed output invalidates provisional observation", async () => {
  const input=new PassThrough(); let signal:AbortSignal|undefined, failed=0;
  const output=new Writable({write(_chunk,_encoding,callback){callback(new Error("simulated output failure"));}});
  let done!:()=>void; const completed=new Promise<void>(resolve=>{done=resolve;});
  acceptOwnedNativeBrokerAsync(input,output,{admit:async()=>ok},
    {isPending:()=>true,releasePending:()=>{},observeNativePeer:(_c,_p,s)=>{signal=s;}},()=>{failed++;done();});
  input.write(nativeFrame(msg())); await completed;
  assert.ok(signal); assert.equal(signal.aborted,true); assert.equal(failed,1); input.destroy(); output.destroy();
});

test("throwing observer invalidates evidence without breaking enrollment", async () => {
  const input=new PassThrough(),output=new PassThrough(); let signal:AbortSignal|undefined, release=0;
  const response=new Promise<Buffer>(resolve=>output.once("data",resolve));
  acceptOwnedNativeBrokerAsync(input,output,{admit:async()=>ok},
    {isPending:()=>true,releasePending:()=>{release++;},observeNativePeer:(_c,_p,s)=>{signal=s;throw Error("observer");}},()=>{});
  input.write(nativeFrame(msg())); const frame=await response;
  assert.ok(signal); assert.equal(signal.aborted,true); assert.equal(release,0);
  assert.equal(JSON.parse(frame.subarray(4).toString("utf8")).response.ok,true); input.destroy(); output.destroy();
});

test("future broker schema is rejected rather than interpreted as current", async () => {
  const input=new PassThrough(),output=new PassThrough(); let observed=0;
  let done!:()=>void; const completed=new Promise<void>(resolve=>{done=resolve;});
  acceptOwnedNativeBrokerAsync(input,output,{admit:async()=>ok},
    {isPending:()=>true,releasePending:()=>{},observeNativePeer:()=>{observed++;}},done);
  input.write(nativeFrame({...msg(),v:2})); await completed;
  assert.equal(observed,0); input.destroy(); output.destroy();
});

test("async observer is awaited, then evidence invalidated after flush", async()=>{
 const input=new PassThrough(),output=new PassThrough();let signal:AbortSignal|undefined,completed=false;
 const response=new Promise<Buffer>(resolve=>output.once("data",resolve));
 acceptOwnedNativeBrokerAsync(input,output,{admit:async()=>ok},{isPending:()=>true,releasePending:()=>{},
  observeNativePeer:async(_c,_p,s)=>{signal=s;await new Promise(resolve=>setTimeout(resolve,10));completed=true;}},()=>{});
 input.write(nativeFrame(msg()));await response;await new Promise(resolve=>setImmediate(resolve));
 assert.equal(completed,true);assert.ok(signal);assert.equal(signal.aborted,true);input.destroy();output.destroy();
});

test("stalled observer expires but does not break enrollment", {timeout:5000},async()=>{
 const input=new PassThrough(),output=new PassThrough();let signal:AbortSignal|undefined;
 const response=new Promise<Buffer>(resolve=>output.once("data",resolve));
 acceptOwnedNativeBrokerAsync(input,output,{admit:async()=>ok},{isPending:()=>true,releasePending:()=>{},
  observeNativePeer:(_c,_p,s)=>{signal=s;return new Promise(()=>{});}},()=>{});
 input.write(nativeFrame(msg()));const frame=await response;
 assert.ok(signal);assert.equal(signal.aborted,true);assert.equal(JSON.parse(frame.subarray(4).toString("utf8")).response.ok,true);
 input.destroy();output.destroy();
});

test("disconnect while async observer waits invalidates and releases pending",async()=>{
 const input=new PassThrough(),output=new PassThrough();let signal:AbortSignal|undefined,release=0;
 let started!:()=>void;const ready=new Promise<void>(resolve=>{started=resolve;});
 let ended!:()=>void;const closed=new Promise<void>(resolve=>{ended=resolve;});
 acceptOwnedNativeBrokerAsync(input,output,{admit:async()=>ok},{isPending:()=>true,releasePending:()=>{release++;},
  observeNativePeer:(_c,_p,s)=>{signal=s;started();return new Promise(()=>{});}},ended);
 input.write(nativeFrame(msg()));await ready;input.destroy();await closed;
 await new Promise(resolve=>setImmediate(resolve));assert.ok(signal);assert.equal(signal.aborted,true);assert.equal(release,1);output.destroy();
});

test("revoking pending during observation rejects response and invalidates",async()=>{
 const input=new PassThrough(),output=new PassThrough();let signal:AbortSignal|undefined,pending=true,release=0;
 let started!:()=>void;const ready=new Promise<void>(resolve=>{started=resolve;});
 let finish!:()=>void;const wait=new Promise<void>(resolve=>{finish=resolve;});
 const response=new Promise<Buffer>(resolve=>output.once("data",resolve));
 acceptOwnedNativeBrokerAsync(input,output,{admit:async()=>ok},{isPending:()=>pending,releasePending:()=>{release++;},
  observeNativePeer:async(_c,_p,s)=>{signal=s;started();await wait;}},()=>{});
 input.write(nativeFrame(msg()));await ready;pending=false;finish();const frame=await response;
 assert.equal(JSON.parse(frame.subarray(4).toString("utf8")).response.ok,false);
 assert.ok(signal);assert.equal(signal.aborted,true);assert.equal(release,1);input.destroy();output.destroy();
});

test("timed-out proof does not stall broker and late success is released",{timeout:6000},async()=>{
 const input=new PassThrough(),output=new PassThrough();let resolveOld!:(value:typeof ok)=>void;
 const old=new Promise<typeof ok>(resolve=>{resolveOld=resolve;}); let calls=0,released=0,observed=0;
 const frames:Buffer[]=[]; output.on("data",(frame:Buffer)=>frames.push(frame));
 acceptOwnedNativeBrokerAsync(input,output,{admit:()=>++calls===1?old:Promise.resolve(ok)},
  {isPending:()=>true,releasePending:()=>{released++;},observeNativePeer:()=>{observed++;}},()=>{});
 input.write(nativeFrame(msg()));
 await new Promise(resolve=>setTimeout(resolve,3700));
 assert.equal(frames.length,1);assert.equal(JSON.parse(frames[0].subarray(4).toString("utf8")).response.ok,false);
 input.write(nativeFrame({...msg(),requestId:"1".repeat(32)}));
 await new Promise(resolve=>setTimeout(resolve,30)); assert.equal(calls,2);assert.equal(frames.length,2);
 resolveOld(ok); await new Promise(resolve=>setImmediate(resolve));
 assert.equal(released,1);assert.equal(observed,1);assert.equal(frames.length,2);
 input.destroy();output.destroy();
});

test("failed asynchronous write releases pending exactly once",async()=>{
 const input=new PassThrough();let releases=0,finish!:()=>void;
 const done=new Promise<void>(resolve=>{finish=resolve;});
 const output=new Writable({write(_chunk,_encoding,callback){setImmediate(()=>callback(new Error("write failed")));}});
 acceptOwnedNativeBrokerAsync(input,output,{admit:async()=>ok},
  {isPending:()=>true,releasePending:()=>{releases++;}},finish);
 input.write(nativeFrame(msg()));await done;await new Promise(resolve=>setImmediate(resolve));
 assert.equal(releases,1);input.destroy();output.destroy();
});

test("broker close before write flush releases pending exactly once",async()=>{
 const input=new PassThrough();let releases=0,writeStarted!:()=>void;
 const started=new Promise<void>(resolve=>{writeStarted=resolve;});
 const output=new Writable({write(_chunk,_encoding,_callback){writeStarted();}});
 acceptOwnedNativeBrokerAsync(input,output,{admit:async()=>ok},
  {isPending:()=>true,releasePending:()=>{releases++;}},()=>{});
 input.write(nativeFrame(msg()));await started;input.destroy();
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(releases,1);output.destroy();
});
