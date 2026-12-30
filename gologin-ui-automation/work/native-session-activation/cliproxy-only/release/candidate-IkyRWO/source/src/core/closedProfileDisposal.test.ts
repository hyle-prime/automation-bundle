import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,rm,readFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {ChatGptExtensionBridge} from "./chatgptExtensionBridge.js";
import {discardClosedProfileAssignment,reserveAccountAssignments,finalizeAssignmentOnce,
 readAssignmentLedgerForTest} from "./accountAssignmentLedger.js";

const account=(username:string)=>({username,password:"synthetic",totpSecret:""});

test("closed profile disposal removes its helper jobs and input lease, preserving another profile",()=>{
 const bridge=new ChatGptExtensionBridge();
 const first=bridge.registerJob({profileName:"closed",profileId:"a".repeat(24),account:account("a@example.invalid")});
 const second=bridge.registerJob({profileName:"live",profileId:"b".repeat(24),account:account("b@example.invalid")});
 const state=bridge as any;
 state.loginInputLease={nonce:first,requestId:"request",leaseId:"lease"};
 state.loginInputQueue=[{nonce:first},{nonce:second}];
 assert.equal(bridge.discardClosedProfile("a".repeat(24)),1);
 assert.equal(state.jobs.has(first),false);
 assert.equal(state.jobs.has(second),true);
 assert.equal(state.loginInputLease,undefined);
 assert.deepEqual(state.loginInputQueue,[{nonce:second}]);
 assert.equal(bridge.discardClosedProfile("a".repeat(24)),0);
 assert.throws(()=>bridge.registerJob({profileName:"closed",profileId:"a".repeat(24),nonce:first,account:account("a@example.invalid")}),/discarded/);
 bridge.clearNonce(second);
});

test("closed disposal never releases another profile input lease",()=>{
 const bridge=new ChatGptExtensionBridge();
 const first=bridge.registerJob({profileName:"closed",profileId:"a".repeat(24),account:account("a@example.invalid")});
 const second=bridge.registerJob({profileName:"live",profileId:"b".repeat(24),account:account("b@example.invalid")});
 const state=bridge as any,lease={nonce:second,requestId:"request",leaseId:"lease"};
 state.loginInputLease=lease;
 bridge.discardClosedProfile("a".repeat(24));
 assert.equal(state.loginInputLease,lease);
 assert.equal(state.jobs.has(first),false);
 bridge.clearNonce(second);
});

test("closed assignment disposal survives reload, removes receipts, rejects late finalization, preserves replacement",async()=>{
 const directory=await mkdtemp(join(tmpdir(),"closed-disposal-"));
 const paths={secretPath:join(directory,"secret.json"),ledgerPath:join(directory,"ledger.json")};
 try {
  const [old]=await reserveAccountAssignments([{account:account("a@example.invalid"),profile:"closed"}],{paths,jobId:"old-operation"});
  const receipt={correlationId:old!.correlationId,profile:"closed",jobId:"old-operation",effectId:"synthetic_effect_12345678",result:"success" as const,paths};
  await finalizeAssignmentOnce(receipt);
  await discardClosedProfileAssignment({profile:"closed",jobId:"wrong-operation"},paths);
  assert.equal(Object.keys((await readAssignmentLedgerForTest(paths.ledgerPath))!.assignments).length,1);
  await discardClosedProfileAssignment({profile:"closed",jobId:"old-operation"},paths);
  let serialized=JSON.parse(await readFile(paths.ledgerPath,"utf8"));
  assert.deepEqual(serialized.assignments,{});assert.deepEqual(serialized.receipts,{});
  await assert.rejects(finalizeAssignmentOnce(receipt),/not reserved/);
  await reserveAccountAssignments([{account:account("a@example.invalid"),profile:"replacement"}],{paths,jobId:"new-operation"});
  await discardClosedProfileAssignment({profile:"closed",jobId:"old-operation"},paths);
  serialized=JSON.parse(await readFile(paths.ledgerPath,"utf8"));
  assert.equal(serialized.assignments[old!.correlationId].profile,"replacement");
 } finally {await rm(directory,{recursive:true,force:true});}
});
