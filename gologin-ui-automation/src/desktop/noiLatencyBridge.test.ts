import assert from "node:assert/strict";
import { createECDH, createHash, createHmac, randomBytes } from "node:crypto";
import test from "node:test";
import { createNoiLatencyBridge } from "./noiLatencyBridge.js";
import type { NoiLatencyResume } from "./noiLatencyStore.js";
import type { rankCliproxy } from "../core/manualCliproxyLatency.js";

const ext = "a".repeat(32);
const origin = "chrome-extension://" + ext;
const ident = () => randomBytes(16).toString("hex");
const hexsha = (value:Buffer) => createHash("sha256").update(value).digest();
type Request = Parameters<typeof rankCliproxy>[0];
type Result = Awaited<ReturnType<typeof rankCliproxy>>;
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

test("signed loopback pairing, private FIFO, replay, abort gate and idempotency; no real network or rank traffic", async t => {
  const calls: { input: Request; signal?:AbortSignal; finish: (r:Result)=>void }[] = [];
  const bridge = createNoiLatencyBridge((input, deps) => new Promise<Result>(resolve => {
    calls.push({input, signal:deps?.signal,finish:resolve});
  }), { port:0, cooldownMs:0 });
  t.after(() => bridge.stop());
  assert.equal(bridge.status().running,false);
  await bridge.start(ext);
  const base = "http://127.0.0.1:" + bridge.boundPort();
  const raw = (path:string, body:object, from = origin) => fetch(base + path,{
    method:"POST", headers:{Origin:from,"Content-Type":"application/json"},body:JSON.stringify(body),
  });
  const preflight = await fetch(base + "/v1/start",{ method:"OPTIONS",
    headers:{Origin:origin,"Access-Control-Request-Method":"POST","Access-Control-Request-Headers":"x-noi-mac,content-type"} });
  assert.equal(preflight.status,204);
  assert.equal(preflight.headers.get("access-control-allow-origin"),origin);
  const web = await raw("/v1/start", {}, "https://example.com");
  assert.equal(web.status,403);
  assert.equal(web.headers.get("access-control-allow-origin"),null);
  assert.equal((await raw("/v1/start",{})).status,403);
  assert.equal(calls.length,0);

  async function pair() {
    const clientId=ident(), ecdh=createECDH("prime256v1"), hello=ecdh.generateKeys().toString("hex");
    const result = await (await raw("/v1/pair",{ clientId,hello })).json();
    assert.equal(result.ok,true);
    const secret=ecdh.computeSecret(Buffer.from(result.hello,"hex"));
    const key=hexsha(Buffer.concat([secret,Buffer.from(["noi-rank-v1",origin,clientId,hello,result.hello].join("\n"))]));
    const fingerprint=hexsha(key).toString("hex").slice(0,12);
    assert.equal(fingerprint,result.fingerprint);
    let epoch: string;
    async function signed(path:string,body:object,nonce=ident(),stamp=String(Date.now())) {
      const content=JSON.stringify(path === "/v1/ready" ? body : {...body,epoch});
      const signature=(prefix:string,input:string)=>createHmac("sha256",key)
        .update([prefix,path,nonce,stamp,input].join("\n")).digest("hex");
      const response=await fetch(base+path,{method:"POST",body:content,headers:{
        Origin:origin,"Content-Type":"application/json","X-Noi-Client":clientId,
        "X-Noi-Nonce":nonce,"X-Noi-Time":stamp,"X-Noi-Mac":signature("request",content)
      }});
      const output=await response.text();
      assert.equal(response.headers.get("x-noi-mac"),signature("response",output));
      return JSON.parse(output);
    }
    const initial=await signed("/v1/ready",{});
    assert.equal(initial.paired,false);
    epoch=initial.epoch;
    assert.match(epoch,/^[a-f0-9]{32}$/);
    assert.equal((await signed("/v1/start",{id:ident(), region:"VN", protocol:"http"})).error,"NOT_PAIRED");
    assert.throws(()=>bridge.approve(clientId,fingerprint==="0".repeat(12)?"1".repeat(12):"0".repeat(12)));
    bridge.approve(clientId,fingerprint);
    assert.deepEqual(await signed("/v1/ready",{}),{ok:true,paired:true,epoch});
    return signed;
  }

  const a=await pair(), b=await pair(), c=await pair();
  const first={id:ident(),region:"VN",protocol:"http"};
  const second={id:ident(),region:"US",protocol:"socks5"};
  const third={id:ident(),region:"JP",protocol:"http"};
  assert.equal((await a("/v1/start",{...first, quantity:999})).error,"INVALID_INPUT");
  assert.equal((await a("/v1/start",first)).state,"running");
  assert.equal((await a("/v1/start",first)).state,"running");
  assert.equal((await a("/v1/start",{...first,region:"CA"})).error,"CONFLICT");
  assert.equal((await a("/v1/start",{...first,id:ident()})).error,"BUSY");
  assert.equal((await b("/v1/status",{id:first.id})).error,"UNKNOWN_JOB");
  assert.equal((await b("/v1/cancel",{id:first.id})).error,"UNKNOWN_JOB");
  assert.equal((await b("/v1/start",second)).position,1);
  assert.equal((await c("/v1/start",third)).position,2);
  assert.equal((await b("/v1/cancel",{id:second.id})).state,"canceled");
  assert.equal((await c("/v1/status",{id:third.id})).position,1);
  await assert.rejects(bridge.runManual(async()=>true));
  assert.equal((await a("/v1/cancel",{id:first.id})).state,"canceled");
  assert.equal(calls[0].signal?.aborted,true);
  assert.equal(calls.length,1);
  calls[0].finish({requested:20,tested:1,failed:1,ranked:[]});
  await tick();
  assert.equal(calls.length,2);
  assert.deepEqual(calls[1].input, {region:"JP",protocol:"http",runId:third.id,quantity:20,duration:10});
  calls[1].finish({requested:20,tested:5,failed:2,ranked:[{proxy:"8.8.4.4:8080",ms:32},{proxy:"1.1.1.1:80",ms:99}]});
  const nonce=ident(), stamp=String(Date.now());
  assert.deepEqual(await c("/v1/status",{id:third.id},nonce,stamp),{
    ok:true,state:"done",winner:{proxy:"8.8.4.4:8080",protocol:"http",ms:32,tested:5,failed:2}});
  assert.equal((await c("/v1/status",{id:third.id},nonce,stamp)).error,"REPLAY");
  assert.equal((await c("/v1/revoke",{})).ok,true);
  assert.equal(await bridge.runManual(async()=>true),true);
  assert.equal(calls.length,2);
});

test("durable restart restores only paired identity; old job epoch cannot run or apply; pause persists", async t=>{
  let disk:NoiLatencyResume|null=null;
  let now=Date.now();
  const store={
    load:()=>disk ? structuredClone(disk) : null,
    write:(value:NoiLatencyResume)=>{disk=structuredClone(value);}
  };
  let spend=0;
  const make=()=>createNoiLatencyBridge(async () => {
    spend++; return {requested:20,tested:1,failed:1,ranked:[]};
  },{port:0,now:()=>now,store});
  let current=make();
  t.after(()=>current.close());
  const url=()=> "http://127.0.0.1:" + current.boundPort();
  const request=(path:string,data:object,headers:Record<string,string>={})=>fetch(url()+path,{
    method:"POST", headers:{Origin:origin,"Content-Type":"application/json",...headers},body:JSON.stringify(data)
  });
  function client(){
    const keypair=createECDH("prime256v1"), hello=keypair.generateKeys("hex"), clientId=ident();
    return { keypair, hello, clientId };
  }
  const browser=client();
  await current.restore();
  assert.equal(current.status().running,true);
  assert.equal(current.status().needsSetup,true);
  assert.equal(current.status().paused,false);
  assert.equal((await request("/v1/probe",{})).status,403);
  assert.equal(disk,null);
  await current.start(ext);
  assert.equal((await request("/v1/probe",{})).status,200);
  assert.equal((await request("/v1/probe",{}, {Origin:"null"})).status,403);
  const first=await (await request("/v1/pair",{clientId:browser.clientId,hello:browser.hello})).json();
  assert.equal(first.ok,true);
  assert.equal(disk,null); // discovery and unapproved pair cannot establish trust
  const key=hexsha(Buffer.concat([browser.keypair.computeSecret(Buffer.from(first.hello,"hex")),
    Buffer.from(["noi-rank-v1",origin,browser.clientId,browser.hello,first.hello].join("\n"))]));
  const fp=hexsha(key).toString("hex").slice(0,12);
  current.approve(browser.clientId,fp);
  assert.equal(store.load()?.enabled,true);
  assert.equal(store.load()?.peers.length,1);
  function envelope(path:string,data:object,nonce=ident(),stamp=String(now)) {
    const sign=(way:string,value:string)=>createHmac("sha256",key).update([way,path,nonce,stamp,value].join("\n")).digest("hex");
    return { sign, headers:{"X-Noi-Client":browser.clientId,"X-Noi-Nonce":nonce,"X-Noi-Time":stamp,
      "X-Noi-Mac":sign("request",JSON.stringify(data))} };
  }
  async function signed(path:string,data:object,captured?:ReturnType<typeof envelope>) {
    const payload=captured ?? envelope(path,data), response=await request(path,data,payload.headers);
    const raw=await response.text();
    assert.equal(response.headers.get("x-noi-mac"),payload.sign("response",raw));
    return JSON.parse(raw);
  }
  const ready=await signed("/v1/ready",{});
  assert.match(ready.epoch,/^[a-f0-9]{32}$/);
  const entry={id:ident(),region:"VN",protocol:"http",epoch:ready.epoch};
  const captured=envelope("/v1/start",entry);
  assert.equal((await signed("/v1/start",entry,captured)).ok,true);
  assert.equal(spend,1);
  assert.deepEqual(Object.keys(store.load()!.peers[0]).sort(),["clientId","expires","key","origin"]);
  now+=1000; // replay timestamp is still fresh
  await current.close();
  assert.equal(store.load()?.enabled,true);
  current=make();
  const resumed=await current.restore();
  assert.equal(resumed.running,true);
  assert.equal(resumed.pairingUntil,undefined);
  assert.equal(resumed.paired,1);
  assert.equal(spend,1);
  const rekey=await signed("/v1/ready",{});
  assert.notEqual(rekey.epoch,ready.epoch);
  assert.equal((await signed("/v1/start",entry,captured)).error,"SESSION_RESTARTED");
  assert.equal((await signed("/v1/status",{id:entry.id,epoch:ready.epoch})).error,"SESSION_RESTARTED");
  assert.equal((await signed("/v1/status",{id:entry.id,epoch:rekey.epoch})).error,"UNKNOWN_JOB");
  assert.equal(spend,1);
  const another=client();
  const newPending = await (await request("/v1/pair",{clientId:another.clientId,hello:another.hello})).json();
  assert.equal(newPending.ok,true); // known extension ID only
  assert.equal(current.status().paired,1);
  assert.equal(current.status().pending.length,1);
  assert.equal(store.load()?.peers.length,1);
  const pendingKey=hexsha(Buffer.concat([another.keypair.computeSecret(Buffer.from(newPending.hello,"hex")),
    Buffer.from(["noi-rank-v1",origin,another.clientId,another.hello,newPending.hello].join("\n"))]));
  async function revokePending(epoch:string) {
    const path="/v1/revoke", payload={epoch}, raw=JSON.stringify(payload), nonce=ident(), stamp=String(now);
    const sign=(way:string,body:string)=>createHmac("sha256",pendingKey).update([way,path,nonce,stamp,body].join("\n")).digest("hex");
    const response=await request(path,payload,{"X-Noi-Client":another.clientId,"X-Noi-Nonce":nonce,
      "X-Noi-Time":stamp,"X-Noi-Mac":sign("request",raw)});
    const data=await response.text();
    assert.equal(response.headers.get("x-noi-mac"),sign("response",data));
    return JSON.parse(data);
  }
  const priorVault=store.load();
  assert.equal((await revokePending(ready.epoch)).error,"SESSION_RESTARTED");
  assert.equal(current.status().pending.length,1);
  assert.equal((await revokePending(rekey.epoch)).ok,true);
  assert.equal(current.status().pending.length,0);
  assert.equal(current.status().paired,1);
  assert.deepEqual(store.load(),priorVault);
  assert.equal((await request("/v1/pair",{clientId:ident(),hello:another.hello},
    {Origin:"chrome-extension://"+"b".repeat(32)})).status,403);
  assert.equal((await request("/v1/start",entry)).status,403); // Origin alone cannot spend
  assert.equal((await signed("/v1/start",{...entry,id:ident(),epoch:rekey.epoch})).ok,true);
  assert.equal(spend,2);
  await current.stop();
  assert.equal(store.load()?.enabled,false);
  current=make();
  const paused=await current.restore();
  assert.equal(paused.running,false);
  assert.equal(paused.saved,1);
  assert.equal((await current.enable()).running,true);
  assert.equal((await signed("/v1/start",{...entry,epoch:rekey.epoch})).error,"SESSION_RESTARTED");
  assert.equal(spend,2);
  assert.equal((await signed("/v1/revoke",{epoch:(await signed("/v1/ready",{})).epoch})).ok,true);
  assert.equal(store.load()?.peers.length,0);
  await current.close();
  current=make();
  assert.equal((await current.restore()).running,true);
  assert.equal(current.status().needsSetup,true);
  assert.equal((await request("/v1/probe",{})).status,403);
  assert.equal(spend,2);
});

test("secure storage failure never auto-binds or approves a new identity", async t=>{
  const broken=createNoiLatencyBridge(async()=>{throw Error("provider not allowed");},
    {port:0,store:{load:()=>{throw Error("no decryption");},write:()=>{throw Error("no encryption");}}});
  t.after(()=>broken.close());
  assert.equal((await broken.restore()).error,"STORAGE");
  assert.equal((await broken.start(ext)).running,false);
  assert.equal(broken.boundPort(),undefined);
});

test("fresh setup, explicit empty opt-out, and enabled empty restore stay fail-closed", async t => {
  let stored: NoiLatencyResume | null = null;
  let spent = 0;
  const store = { load: () => stored, write(value: NoiLatencyResume) { stored = value; } };
  const make = () => createNoiLatencyBridge(async () => {
    ++spent; throw Error("rank must not start");
  }, {port:0,store});
  let bridge = make();
  t.after(() => bridge.close());
  const probe = (path:string, data:unknown, from:string) => fetch("http://127.0.0.1:" + bridge.boundPort() + path, {
    method:"POST", headers:{Origin:from,"Content-Type":"application/json"}, body:JSON.stringify(data)
  });
  assert.equal((await bridge.restore()).needsSetup,true);
  for (const path of ["/v1/probe","/v1/pair","/v1/start"]) {
    const response = await probe(path,{},origin);
    assert.equal(response.status,403);
    assert.equal(response.headers.get("access-control-allow-origin"),null);
  }
  assert.equal(bridge.status().paired,0);
  assert.equal(stored,null);
  assert.equal((await bridge.stop()).paused,true);
  assert.deepEqual(stored,{enabled:false,peers:[]});
  bridge = make();
  const paused = await bridge.restore();
  assert.equal(paused.running,false);
  assert.equal(paused.paused,true);
  assert.equal(bridge.boundPort(),undefined);
  const enabled = await bridge.enable();
  assert.equal(enabled.running,true);
  assert.equal(enabled.needsSetup,true);
  assert.deepEqual(stored,{enabled:true,peers:[]});
  assert.equal((await probe("/v1/probe",{},origin)).status,403);
  await bridge.close();
  bridge = make();
  assert.equal((await bridge.restore()).needsSetup,true);
  assert.equal((await bridge.start(ext)).needsSetup,false);
  assert.equal((await probe("/v1/probe",{},origin)).status,200);
  assert.equal((await probe("/v1/probe",{},"chrome-extension://" + "p".repeat(32))).status,403);
  assert.equal((await probe("/v1/start",{},origin)).status,403);
  assert.equal(spent,0);
});

test("one preset public ID may create a pending request, never inherits approval or edits existing peers", async t => {
  const preset="elnmieemjggoaagamjielppdhnobgcob", presetOrigin="chrome-extension://"+preset;
  const existing={origin,clientId:ident(),key:"8".repeat(64),expires:Date.now()+60_000};
  let disk:NoiLatencyResume={enabled:true,peers:[existing]};
  let writes=0, ranks=0;
  const store={load:()=>structuredClone(disk),write:(value:NoiLatencyResume)=>{disk=structuredClone(value);writes++;}};
  const make=()=>createNoiLatencyBridge(async()=>{
    ranks++; return {requested:20,tested:1,failed:1,ranked:[]};
  },{port:0,store,presetPairId:preset});
  let bridge=make();
  t.after(()=>bridge.close());
  function call(path:string, body:object, from:string, auth:Record<string,string>={}) {
    return fetch("http://127.0.0.1:"+bridge.boundPort()+path,{
      method:"POST",body:JSON.stringify(body),headers:{"Content-Type":"application/json",Origin:from,...auth}
    });
  }
  assert.equal((await bridge.restore()).presetPairId,preset);
  assert.equal(bridge.status().saved,1);
  assert.equal(bridge.status().paired,1);
  assert.equal((await call("/v1/probe",{},origin)).status,200);
  const lookalike="chrome-extension://a"+preset.slice(1);
  let denied=await call("/v1/probe",{},lookalike);
  assert.equal(denied.status,403);
  assert.equal(denied.headers.get("access-control-allow-origin"),null);
  const start=await call("/v1/probe",{},presetOrigin);
  assert.equal(start.status,200);
  assert.equal(start.headers.get("access-control-allow-origin"),presetOrigin);
  const keypair=createECDH("prime256v1"), hello=keypair.generateKeys("hex"), clientId=ident();
  const pendingResponse=await (await call("/v1/pair",{clientId,hello},presetOrigin)).json();
  assert.equal(pendingResponse.ok,true);
  assert.equal(bridge.status().paired,1);
  assert.equal(bridge.status().pending.length,1);
  assert.equal(writes,0);
  const key=hexsha(Buffer.concat([keypair.computeSecret(Buffer.from(pendingResponse.hello,"hex")),
    Buffer.from(["noi-rank-v1",presetOrigin,clientId,hello,pendingResponse.hello].join("\n"))]));
  async function signed(path:string, data:object){
    const nonce=ident(), stamp=String(Date.now());
    const sign=(verb:string,value:string)=>createHmac("sha256",key).update([verb,path,nonce,stamp,value].join("\n")).digest("hex");
    const response=await call(path,data,presetOrigin,{
      "X-Noi-Client":clientId,"X-Noi-Nonce":nonce,"X-Noi-Time":stamp,
      "X-Noi-Mac":sign("request",JSON.stringify(data))
    });
    const responseBody=await response.text();
    if(response.status===200) assert.equal(response.headers.get("X-Noi-Mac"),sign("response",responseBody));
    return {status:response.status,data:JSON.parse(responseBody),cors:response.headers.get("access-control-allow-origin")};
  }
  const ready=await signed("/v1/ready",{});
  assert.equal(ready.data.paired,false);
  denied=await call("/v1/start",{},presetOrigin);
  assert.equal(denied.status,403);
  assert.equal(denied.headers.get("access-control-allow-origin"),null);
  const before=await signed("/v1/start",{id:ident(),region:"VN",protocol:"http",epoch:ready.data.epoch});
  assert.equal(before.status,403);
  assert.equal(ranks,0);
  assert.throws(()=>bridge.approve(clientId,pendingResponse.fingerprint==="0".repeat(12)?"1".repeat(12):"0".repeat(12)));
  assert.equal(writes,0);
  bridge.approve(clientId,pendingResponse.fingerprint);
  assert.equal((await signed("/v1/ready",{})).data.paired,true);
  assert.equal((await signed("/v1/status",{id:ident(),epoch:ready.data.epoch})).data.error,"UNKNOWN_JOB");
  assert.equal(writes,1);
  assert.deepEqual(disk.peers[0],existing);
  assert.equal(ranks,0);
  await bridge.stop();
  assert.equal(disk.enabled,false);
  bridge=make();
  assert.equal((await bridge.restore()).running,false);
  const another="b".repeat(32);
  await bridge.start(another); // only this explicit temporary origin may now reach pairing
  assert.equal(bridge.status().paused,true);
  assert.equal((await call("/v1/probe",{},presetOrigin)).status,403);
  assert.equal((await call("/v1/probe",{},"chrome-extension://"+another)).status,200);
  assert.equal((await call("/v1/probe",{},origin)).status,403);
  assert.equal(ranks,0);
  assert.equal(disk.enabled,false);
  assert.deepEqual(disk.peers[0],existing);
});
