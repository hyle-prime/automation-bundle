import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, webcrypto } from "node:crypto";
import { createRequire } from "node:module";
import { createNoiBootstrapWiringTrial } from "./noiBootstrapWiringTrial.js";
import { createNoiBoundOwnerSchedulerTrial } from "./noiBoundOwnerSchedulerTrial.js";
import { createNoiWorkerCommandSignerTrial } from "./noiWorkerCommandSignerTrial.js";
const require = createRequire(import.meta.url);
const verifier = require("../../../noi-helper-integration-trial/extension/noi-native-owner-bind.js");
const scopeVerifier = require("../../../noi-helper-integration-trial/extension/noi-native-scope.js");
test("scoped Operator signer reaches real Helper owner-bind verifier without reusing an expired channel", async () => {
  const profileId="a".repeat(24), nonce="b".repeat(48), attemptId="c".repeat(48),
    helperSession={clientId:"d".repeat(32),hello:"04"+"e".repeat(128)},
    claim={nonce,attemptId,tabId:1,documentId:"doc"}, owner={profileId,operationId:"op",generation:1,ownerRevision:1};
  const bridge={profileId,nonce,bootstrapAttemptId:attemptId,tabId:1,documentId:"doc",revision:1};
  const registry={...owner,ownerRevision:owner.ownerRevision};
  const wiring=createNoiBootstrapWiringTrial({bridgeSnapshot:()=>[bridge],registrySnapshot:()=>[registry],async verifyRoute(){return false;}});
  const scheduler=createNoiBoundOwnerSchedulerTrial(wiring), controller=new AbortController();
  const {privateKey}=generateKeyPairSync("ec",{namedCurve:"prime256v1"}); let accepted=0,scopeProofs=0;
  let scopeHandler: ((id:string,signal:AbortSignal)=>Promise<Record<string,unknown>|null>) | undefined;
  const reserved=new Set<string>();
  const task=scheduler.withBoundOwner({operationId:"op",generation:1,slot:1},{profileId,name:"trial"},controller.signal,async(signal,channel)=>{
    assert.equal(channel.ownerRevision,1);assert.ok(channel.registerScopeHandler);
    const signer=createNoiWorkerCommandSignerTrial({key:privateKey,context:{owner,claim,session:channel.helperSession},signal,
      async reserve(_context,id){if(reserved.has(id))return false;reserved.add(id);return true;},
      async revalidate(){return !signal.aborted;}});
    channel.registerScopeHandler(async(id)=>{scopeProofs++;return signer.issueScopeProof(id);});
    const message=await signer.issue({op:"owner-bind"}); assert.ok(message); assert.ok(channel.ownerBind);
    return channel.ownerBind(message,signal);
  });
  const spki=(await import("node:crypto")).createPublicKey(privateKey).export({type:"spki",format:"der"}).toString("base64url");
  let challenge:any;
  const port={postMessage(message:{probeId:string}){void scopeHandler!(message.probeId,controller.signal).then(proof=>challenge.receive(proof));}};
  challenge=scopeVerifier.create({port,cryptoApi:webcrypto,spki,claim:{...claim,bootstrapAttemptId:attemptId},session:helperSession,signal:controller.signal});
  const worker=verifier.create({cryptoApi:webcrypto,spki,
    async bind(receivedOwner:unknown){if(!await challenge.probe(receivedOwner))return false;accepted++;return true;}});
  await scheduler.onObservation({profileId,operationId:"op",generation:1,claim,helperSession,signal:controller.signal,
    async verifyPeerAndDocument(){return true;}, async command(){return "UNKNOWN";},
    registerScopeHandler(handler){scopeHandler=handler;},
    async ownerBind(message,signal){return (await worker.receive(message,{...claim,bootstrapAttemptId:attemptId},helperSession,signal)).state;}});
  assert.equal(await task,"ACCEPTED"); assert.equal(accepted,1); assert.equal(reserved.size,2);
  assert.equal(scopeProofs,1);
});
