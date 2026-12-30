import test from 'node:test';
import assert from 'node:assert/strict';
import {ChatGptExtensionBridge,EXPECTED_CHATGPT_HELPER_VERSION,createNativeBridgeAuthHeaders} from './chatgptExtensionBridge.js';

test('login document hints preserve UUID and scope token and never release the network hold',async()=>{
 const secret=Buffer.alloc(32,7).toString('base64');
 const bridge=new ChatGptExtensionBridge({portRange:[0],nativeAuthSecret:secret,persistNativeAuthState:false});
 const endpoint=await bridge.start();
 const nonce=bridge.registerJob({profileName:'fixture',profileId:'a'.repeat(24),account:{username:'qa@example.invalid',password:'synthetic',totpSecret:'JBSWY3DPEHPK3PXP'},
  loginUntilStopped:true,autoCreateOfferGate:true,trialNoiNetworkHeld:true,bootstrapAttemptId:'b'.repeat(48)});
 const first='01234567-89ab-4cde-8fab-0123456789ab',second='11234567-89ab-4cde-8fab-0123456789ab';
 async function post(value:Record<string,unknown>){const body=JSON.stringify({helperVersion:EXPECTED_CHATGPT_HELPER_VERSION,nonce,domain:'chatgpt.com',...value});
  return fetch(`http://${endpoint.host}:${endpoint.port}/extension-event`,{method:'POST',headers:{'content-type':'application/json',...createNativeBridgeAuthHeaders(secret,'POST','/extension-event',body)},body});}
 const claim={type:'noi_login_document_presence',loginAttemptId:first,scopeAttemptId:'c'.repeat(48),tabId:1,documentId:'doc-1'};
 try{
  assert.equal((await post(claim)).status,409);
  assert.equal((await post({type:'presence',loginAttemptId:first})).status,200);
  assert.equal((await post({...claim,scopeAttemptId:first})).status,409);
  assert.equal((await post({...claim,profileId:'d'.repeat(24)})).status,409);
  assert.equal((await post(claim)).status,200);
  const before=bridge.trialNoiLoginDocumentSnapshot();assert.equal(before.length,1);
  assert.equal(before[0]!.loginAttemptId,first);assert.equal(before[0]!.scopeAttemptId,'c'.repeat(48));
  assert.equal(Object.hasOwn(before[0]!,'account'),false);
  assert.equal((await post({...claim,tabId:2})).status,409);
  assert.equal(await bridge.releaseTrialNoiNetworkHold(nonce,first),false);
  assert.equal((await post({type:'presence',loginAttemptId:second})).status,200);
  assert.deepEqual(bridge.trialNoiLoginDocumentSnapshot(),[]);
  assert.equal((await post(claim)).status,409);
  assert.equal((await post({...claim,loginAttemptId:second,documentId:'doc-2',scopeAttemptId:'e'.repeat(48)})).status,200);
  assert.ok(bridge.trialNoiLoginDocumentSnapshot()[0]!.revision>before[0]!.revision);
  bridge.clearNonce(nonce);assert.deepEqual(bridge.trialNoiLoginDocumentSnapshot(),[]);
 }finally{await bridge.stop();}
});
