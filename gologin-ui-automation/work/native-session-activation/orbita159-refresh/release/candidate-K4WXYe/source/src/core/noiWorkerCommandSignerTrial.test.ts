import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, webcrypto } from "node:crypto";
import { createRequire } from "node:module";
import { createNoiWorkerCommandSignerTrial } from "./noiWorkerCommandSignerTrial.js";
const require = createRequire(import.meta.url);
const ownerVerifier = require("../../../noi-helper-integration-trial/extension/noi-native-owner-bind.js");
const commandVerifier = require("../../../noi-helper-integration-trial/extension/noi-native-command.js");
const scopeVerifier = require("../../../noi-helper-integration-trial/extension/noi-native-scope.js");
const owner = { profileId:"a".repeat(24), operationId:"op-1", generation:1, ownerRevision:1 };
const claim = { nonce:"b".repeat(48), attemptId:"c".repeat(48), tabId:1, documentId:"doc" };
const helperClaim = { ...claim, bootstrapAttemptId:claim.attemptId };
const session = { clientId:"d".repeat(32), hello:"04" + "e".repeat(128) };
const requestId = "01234567-89ab-4cde-8fab-0123456789ab";
function fixture() {
 const { privateKey } = generateKeyPairSync("ec", { namedCurve:"prime256v1" });
 const controller = new AbortController(), used = new Set<string>(); let count=0;
 const signer = createNoiWorkerCommandSignerTrial({ key:privateKey, context:{owner,claim,session}, signal:controller.signal,
   randomId:()=>(++count).toString(16).padStart(32,"0"),
   async reserve(_context,id) { if (used.has(id)) return false; used.add(id); return true; }, async revalidate() { return true; } });
 return { signer, controller };
}
test("trial signatures interoperate with actual Helper owner and command verifiers",async()=>{
 const {signer,controller}=fixture(); let bound=0,dispatched=0;
 const bind=ownerVerifier.create({cryptoApi:webcrypto,spki:signer.spki,async bind(){bound++;return true;}});
 const commands=commandVerifier.create({cryptoApi:webcrypto,spki:signer.spki,async authorize(){return true;},async dispatch(){dispatched++;return {state:"ACCEPTED"};}});
 const first=await signer.issue({op:"owner-bind"}); assert.ok(first);
 assert.equal((await bind.receive(first,helperClaim,session,controller.signal)).state,"ACCEPTED");
 assert.equal((await bind.receive(first,helperClaim,session,controller.signal)).state,"REJECTED");
 const initial=await signer.issue({op:"initial-proxy",requestId}); assert.ok(initial);
 assert.equal((await commands.receive(initial,helperClaim,session,controller.signal)).state,"ACCEPTED");
 const status=await signer.issue({op:"proxy-status",requestId}); assert.ok(status);
 assert.equal((await commands.receive({...status,requestId:"11234567-89ab-4cde-8fab-0123456789ab"},helperClaim,session,controller.signal)).state,"REJECTED");
 assert.equal((await commands.receive(status,helperClaim,session,controller.signal)).state,"ACCEPTED");
 const route=await signer.issue({op:"proxy-route",requestId}); assert.ok(route);
 assert.equal((await commands.receive(route,helperClaim,session,controller.signal)).state,"ACCEPTED");
 const nav=await signer.issue({op:"navigation-fenced",requestId,revision:"f".repeat(64)}); assert.ok(nav);
 assert.equal((await commands.receive({...nav,revision:"1".repeat(64)},helperClaim,session,controller.signal)).state,"REJECTED");
 assert.equal((await commands.receive(nav,helperClaim,session,controller.signal)).state,"ACCEPTED");
 assert.equal(bound,1); assert.equal(dispatched,4);
});
test("revoked scope or failed durable reservation never yields a command",async()=>{
 const {privateKey}=generateKeyPairSync("ec",{namedCurve:"prime256v1"}); const controller=new AbortController(); let checks=0;
 const signer=createNoiWorkerCommandSignerTrial({key:privateKey,context:{owner,claim,session},signal:controller.signal,
   async reserve(){return false;},async revalidate(){checks++;return true;}});
 assert.equal(await signer.issue({op:"initial-proxy",requestId}),null); assert.equal(checks,0);
 const revoked=createNoiWorkerCommandSignerTrial({key:privateKey,context:{owner,claim,session},signal:controller.signal,
   async reserve(){return true;},async revalidate(){controller.abort();return true;}});
 assert.equal(await revoked.issue({op:"owner-bind"}),null);
});
test("signed scope challenges interoperate with the Helper verifier and cannot be replayed",async()=>{
 const {signer,controller}=fixture(); let lastProof: Record<string, unknown> | null = null;
 let verifier: any;
 const port={postMessage(message: {probeId:string}) { void signer.issueScopeProof(message.probeId).then(async proof=>{
   lastProof=proof; await verifier.receive(proof);
 }); }};
 verifier=scopeVerifier.create({port,cryptoApi:webcrypto,spki:signer.spki,claim:helperClaim,session,signal:controller.signal});
 assert.equal(await verifier.probe(owner),true); assert.ok(lastProof);
 assert.equal(await signer.issueScopeProof((lastProof as Record<string,unknown>).probeId as string),null);
 assert.equal(await verifier.receive(lastProof),false);
 controller.abort(); assert.equal(await signer.issueScopeProof("f".repeat(32)),null);
});
test("scope proof is not accepted for a different owner or after expiry",async()=>{
 const {signer,controller}=fixture(); let verifier: any;
 const port={postMessage(message: {probeId:string}) { void signer.issueScopeProof(message.probeId).then(async proof=>{
   await verifier.receive(proof);
 }); }};
 verifier=scopeVerifier.create({port,cryptoApi:webcrypto,spki:signer.spki,claim:helperClaim,session,signal:controller.signal});
 assert.equal(await verifier.probe({...owner,profileId:"1".repeat(24)}),false);
 const expired=scopeVerifier.create({port,cryptoApi:webcrypto,spki:signer.spki,claim:helperClaim,session,signal:controller.signal,now:()=>Date.now()+2000});
 verifier=expired;
 assert.equal(await expired.probe(owner),false);
});
