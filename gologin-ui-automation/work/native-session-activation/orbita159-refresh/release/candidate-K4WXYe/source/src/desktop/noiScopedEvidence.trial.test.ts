import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createOperatorPeerObservation} from './operatorPeerObservation.js';

const profileId='a'.repeat(24),nonce='b'.repeat(48),attemptId='c'.repeat(48);
const claim={nonce,attemptId,documentId:'doc-1',tabId:7};
const helper={origin:'chrome-extension://mkgohmbhiedjbkcaakpmfkpoffonapeb',clientId:'x',hello:'x'};
const noi={origin:'chrome-extension://oelcilnmihgpeihnmngcabdaolmcfdpj',clientId:'x',hello:'x'};
const peer={pid:123,created:'123456'},root={pid:123,created:'123456'};

test('scoped evidence checks both native peers and exact document; revoked scope never authorizes',async()=>{
 const h=new AbortController(),n=new AbortController();let doc=true,docCalls=0,checks=0;
 let registry=[{profileId,operationId:'operation',generation:1,ownerRevision:1,profileDirectory:`C:\\profiles\\${profileId}`}];
 const bridge=[{nonce,bootstrapAttemptId:attemptId,profileId,tabId:7,documentId:'doc-1',revision:1}];
 const adapter=createOperatorPeerObservation({bridgeSnapshot:()=>bridge,registrySnapshot:()=>registry,profilesRoot:'C:\\profiles',browserImage:'C:\\browser.exe',
  inspect:async()=>({state:'OBSERVED',peer,root}),verifyWorkerDocument:async()=>doc,
  onObservation:async({verifyPeerAndDocument,signal})=>{
   assert.equal(await verifyPeerAndDocument(signal),true);doc=false;
   assert.equal(await verifyPeerAndDocument(signal),false);doc=true;
   registry=[{...registry[0],ownerRevision:2}];assert.equal(await verifyPeerAndDocument(signal),false);
   n.abort();assert.equal(await verifyPeerAndDocument(signal),false);checks++;
  }});
 const kernel=async(signal:AbortSignal)=>!signal.aborted;
 const documentProbe=async(signal:AbortSignal)=>{docCalls++;return doc&&!signal.aborted;};
 await Promise.all([adapter.helper(helper,peer,claim,kernel,h.signal,documentProbe),adapter.noi(noi,peer,kernel,n.signal)]);
 assert.equal(checks,1);assert.ok(docCalls>=1);
});

test('missing document probe cannot create observation',async()=>{
 const h=new AbortController(),n=new AbortController();let observations=0;
 const adapter=createOperatorPeerObservation({bridgeSnapshot:()=>[{nonce,bootstrapAttemptId:attemptId,profileId,tabId:7,documentId:'doc-1',revision:1}],
  registrySnapshot:()=>[{profileId,operationId:'operation',generation:1,ownerRevision:1,profileDirectory:`C:\\profiles\\${profileId}`}],profilesRoot:'C:\\profiles',browserImage:'C:\\browser.exe',
  inspect:async()=>({state:'OBSERVED',peer,root}),verifyWorkerDocument:async()=>true,onObservation:async()=>{observations++;}});
 const kernel=async()=>true;await adapter.helper(helper,peer,claim,kernel,h.signal);const waiting=adapter.noi(noi,peer,kernel,n.signal);n.abort();await waiting;
 assert.equal(observations,0);
});
