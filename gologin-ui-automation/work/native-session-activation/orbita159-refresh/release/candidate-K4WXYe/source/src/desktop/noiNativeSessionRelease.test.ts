import test from "node:test";
import assert from "node:assert/strict";
import {createECDH,createHash,createHmac,randomBytes} from "node:crypto";
import {createNoiLatencyBridge} from "./noiLatencyBridge.js";
import {createNoiNativeSessionLifetime,type NativeProcessObservation} from "./noiNativeSessionLifetime.js";

const id=()=>randomBytes(16).toString("hex");
const origin="chrome-extension://"+"a".repeat(32);
async function fixture(rank:Parameters<typeof createNoiLatencyBridge>[0]=async()=>{throw Error("unexpected paid work");}) {
  const bridge=createNoiLatencyBridge(rank,{port:0,presetPairId:"a".repeat(32)});
  await bridge.restore();
  async function pair(clientId=id()) {
    const client=createECDH("prime256v1");
    const claim={origin,clientId,hello:client.generateKeys().toString("hex")};
    const admission=bridge.admitNative(claim);
    assert.equal(admission.ok,true);
    if(!admission.ok)throw Error("Native admission failed");
    const key=createHash("sha256").update(client.computeSecret(Buffer.from(admission.hello,"hex")))
      .update(["noi-rank-v1",origin,clientId,claim.hello,admission.hello].join("\n")).digest();
    async function request(path:string,data:object) {
      const nonce=id(),stamp=String(Date.now()),body=JSON.stringify(data);
      const mac=createHmac("sha256",key).update(["request",path,nonce,stamp,body].join("\n")).digest("hex");
      const response=await fetch("http://127.0.0.1:"+bridge.boundPort()+path,{method:"POST",body,
        headers:{Origin:origin,"Content-Type":"application/json","X-Noi-Client":clientId,
          "X-Noi-Nonce":nonce,"X-Noi-Time":stamp,"X-Noi-Mac":mac}});
      return response.json();
    }
    const ready=await request("/v1/ready",{});
    assert.equal(ready.paired,true);
    return {claim,admission,request,epoch:ready.epoch};
  }
  return {bridge,pair};
}

test("80 sequential confirmed Native sessions reclaim actual capacity while another session survives",async t=>{
  const {bridge,pair}=await fixture();t.after(()=>bridge.close());
  const survivor=await pair();
  const observations=new Map<number,NativeProcessObservation>();
  const browserImage="C:\\Browsers\\chrome.exe";
  const watcher=createNoiNativeSessionLifetime({browserImage,
    inspect:async()=>new Map(observations),isCurrent:bridge.isCurrentNativeSession,
    release:bridge.releaseNativeSession,schedule:()=>0,clearSchedule:()=>{}});
  t.after(()=>watcher.close());
  for(let index=0;index<80;index++) {
    const session=await pair();
    assert.equal(bridge.status().nativeCapacity?.used,2);
    assert.equal(bridge.isCurrentNativeSession(session.claim,session.admission),true);
    const browser={pid:1000+index,created:String(123456000000000000n+BigInt(index))};
    observations.set(browser.pid,{state:"present",created:browser.created,image:browserImage});
    assert.equal(watcher.track(session.claim,session.admission,browser),true);
    await watcher.sweep();
    assert.equal(bridge.status().nativeCapacity?.used,2);
    observations.set(browser.pid,{state:"absent"});
    await watcher.sweep();
    assert.equal(watcher.trackedCount(),0);
    assert.equal(bridge.releaseNativeSession(session.claim,session.admission),false);
    assert.equal(bridge.isCurrentNativeSession(session.claim,session.admission),false);
    assert.equal(bridge.status().nativeCapacity?.used,1);
    assert.equal(bridge.isCurrentNativeSession(survivor.claim,survivor.admission),true);
  }
  assert.equal((await survivor.request("/v1/ready",{})).paired,true);
  assert.equal(bridge.status().nativeCapacity?.refusals,0);
});

test("old admission or mismatched claim cannot release a replacement Native session",async t=>{
  const {bridge,pair}=await fixture();t.after(()=>bridge.close());
  const first=await pair();
  assert.equal(bridge.releaseNativeSession(first.claim,first.admission),true);
  const replacement=await pair(first.claim.clientId);
  assert.equal(bridge.releaseNativeSession(first.claim,first.admission),false);
  assert.equal(bridge.releaseNativeSession(replacement.claim,first.admission),false);
  assert.equal(bridge.releaseNativeSession({...replacement.claim,origin:"chrome-extension://"+"b".repeat(32)},replacement.admission),false);
  assert.equal(bridge.releaseNativeSession(replacement.claim,{ok:false,error:"UNAVAILABLE"}),false);
  assert.equal(bridge.status().nativeCapacity?.used,1);
  assert.equal((await replacement.request("/v1/ready",{})).paired,true);
});

test("Native session release cancels only its own active work",async t=>{
  let canceled=0;
  const {bridge,pair}=await fixture(async(_input,options)=>{
    await new Promise<void>(resolve=>options!.signal!.addEventListener("abort",()=>{canceled++;resolve();},{once:true}));
    throw Error("canceled");
  });t.after(()=>bridge.close());
  const active=await pair(),survivor=await pair();
  assert.equal((await active.request("/v1/start",{id:id(),region:"VN",protocol:"http",epoch:active.epoch})).ok,true);
  assert.equal(bridge.releaseNativeSession(active.claim,active.admission),true);
  assert.equal(canceled,1);
  assert.equal(bridge.isCurrentNativeSession(survivor.claim,survivor.admission),true);
  assert.equal(bridge.status().nativeCapacity?.used,1);
});
