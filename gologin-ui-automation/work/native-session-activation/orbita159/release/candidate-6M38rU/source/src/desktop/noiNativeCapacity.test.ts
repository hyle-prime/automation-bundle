import test from "node:test";
import assert from "node:assert/strict";
import { createECDH, randomBytes } from "node:crypto";
import { createNoiLatencyBridge } from "./noiLatencyBridge.js";

test("Native capacity counts pending peers and exposes only aggregate refusals", async t => {
  let now = Date.now();
  const ext = "a".repeat(32);
  const bridge = createNoiLatencyBridge(async () => { throw Error("unexpected rank"); },
    { port: 0, presetPairId: ext, now: () => now });
  t.after(() => bridge.close());
  await bridge.restore();
  const admit = () => bridge.admitNative({ origin: "chrome-extension://" + ext,
    clientId: randomBytes(16).toString("hex"), hello: createECDH("prime256v1").generateKeys().toString("hex") });
  for (let i=0; i<28; i++) assert.equal(admit().ok,true);
  assert.equal(admit().ok,true);
  const results = Array.from({length:9},admit);
  assert.deepEqual(results.map(x=>x.ok ? "accepted" : x.error),
    [...Array(3).fill("accepted"), ...Array(6).fill("PAIR_FULL")]);
  assert.equal(bridge.status().running,true);
  assert.deepEqual(bridge.status().nativeCapacity, { used:32, limit:32, pending:32, refusals:6, lastRefusalAt:now });
  const at=now;
  now+=45000;
  assert.deepEqual(bridge.status().nativeCapacity, { used:0, limit:32, pending:0, refusals:6, lastRefusalAt:at });
  assert.equal(admit().ok,true);
});

for (const initial of [28, 29]) test("confirmed Native sessions across batches with " + initial + " peers", async t => {
  let now = Date.now();
  const ext = "b".repeat(32), origin = "chrome-extension://" + ext;
  const bridge = createNoiLatencyBridge(async () => { throw Error("unexpected rank"); },
    { port: 0, presetPairId: ext, now: () => now });
  t.after(() => bridge.close());
  await bridge.restore();
  const { createHash, createHmac } = await import("node:crypto");
  async function pair() {
    const clientId=randomBytes(16).toString("hex"), client=createECDH("prime256v1");
    const hello=client.generateKeys().toString("hex");
    const reply=bridge.admitNative({origin, clientId, hello});
    if (!reply.ok) return reply.error;
    const key=createHash("sha256").update(client.computeSecret(Buffer.from(reply.hello,"hex")))
      .update(["noi-rank-v1",origin,clientId,hello,reply.hello].join("\n")).digest();
    const nonce=randomBytes(16).toString("hex"), stamp=String(now);
    const signature=createHmac("sha256",key).update(["request","/v1/ready",nonce,stamp,"{}"].join("\n")).digest("hex");
    const response=await fetch("http://127.0.0.1:"+bridge.boundPort()+"/v1/ready",{method:"POST",body:"{}",
      headers:{Origin:origin,"Content-Type":"application/json","X-Noi-Client":clientId,
        "X-Noi-Nonce":nonce,"X-Noi-Time":stamp,"X-Noi-Mac":signature}});
    assert.equal((await response.json()).paired,true);
    return "paired";
  }
  for(let i=0;i<initial;i++) assert.equal(await pair(),"paired");
  now+=100*60000;
  assert.equal(bridge.status().nativeCapacity?.used,initial);
  const results=await Promise.all(Array.from({length:9},pair));
  assert.deepEqual(results,[...Array(32-initial).fill("paired"),...Array(initial-23).fill("PAIR_FULL")]);
  now+=228000;
  assert.equal(await pair(),"PAIR_FULL");
  assert.equal(bridge.status().nativeCapacity?.pending,0);
  now+=20*60000;
  assert.equal(bridge.status().nativeCapacity?.used,32-initial);
});
