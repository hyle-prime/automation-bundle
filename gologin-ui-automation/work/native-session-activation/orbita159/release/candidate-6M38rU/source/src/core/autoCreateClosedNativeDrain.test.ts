import test from "node:test";
import assert from "node:assert/strict";
import {createClosedNativeDrain, finishClosedProfileResources} from "./autoCreateProduction.js";
import type {AutoCreatePersistedSlot} from "./autoCreateTypes.js";
const owner = () => ({networkMode:"noi", ownerGeneration:2, operationId:"old", profileId:"a".repeat(24),
  slot:1, noiProcessIdentity:"41:638000000000000000"} as AutoCreatePersistedSlot);

for (const mode of ["throw","lost","hang","pending"]) test("closed drain recovers from "+mode, async () => {
  const row = owner(), receiver = new Set(["old","new","sibling"]);
  let checks=0, effects=0, waits=0, late!:()=>void;
  const drain = createClosedNativeDrain({
    async discardClosedProfile(slot, signal) {
      checks++;
      if (checks===1) {
        if(mode==="hang") return new Promise<void>(resolve=>{late=resolve;});
        if(mode==="lost" && receiver.delete(slot.operationId)) effects++;
        throw Error(mode);
      }
      signal.throwIfAborted();
      if (receiver.delete(slot.operationId)) effects++;
    },
    async confirmSessionReleased(slot) {return !receiver.has(slot.operationId);}
  }, {wait:async()=>{waits++;},budgetMs:50});
  const pending=drain(row);
  assert.equal(drain(structuredClone(row)),pending);
  row.operationId="new";
  await pending;
  late?.();
  assert.equal(waits,1);
  assert.equal(checks,mode==="lost"?1:2);
  assert.equal(effects,1);
  assert.deepEqual([...receiver],["new","sibling"]);
});

test("persistent outage is bounded and observable without holding local cleanup", async () => {
  let attempts=0,local=false;
  const drain=createClosedNativeDrain({async discardClosedProfile(){attempts++;throw Error("offline");},
    async confirmSessionReleased(){return false;}},{wait:async()=>{}});
  let report!:()=>void;
  const warning=new Promise<void>(resolve=>report=resolve);
  await finishClosedProfileResources({cancel(){},async forgetLocal(){local=true;},releaseNative:()=>drain(owner()),reportNativeError:report});
  assert.equal(local,true);
  await warning;
  assert.equal(attempts,4);
  await assert.rejects(drain(owner()),/AC_NATIVE_RELEASE_PENDING/);
  assert.equal(attempts,8);
});
test("missing Native transport cannot appear drained",async()=>{
  const drain=createClosedNativeDrain(undefined,{wait:async()=>{}});
  await assert.rejects(drain(owner()),/AC_NATIVE_RELEASE_PENDING/);
  await drain({...owner(),networkMode:"gologin"});
});
