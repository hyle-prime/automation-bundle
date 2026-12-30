import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {webcrypto} from 'node:crypto';
import {runInNewContext} from 'node:vm';
import test from 'node:test';
import {ChatGptExtensionBridge,EXPECTED_CHATGPT_HELPER_VERSION,createNativeBridgeAuthHeaders} from './core/chatgptExtensionBridge.js';
const source=readFileSync('extensions/chatgpt-login-helper/service_worker.js','utf8');
const factory=source.slice(source.indexOf('function createLoginInputInteraction'),source.indexOf('function captureVisibleTabPng'));

test('two independent worker contexts share the native bridge click lease and release to FIFO',async()=>{
 const secret=Buffer.alloc(32,19).toString('base64');
 const bridge=new ChatGptExtensionBridge({portRange:[0],nativeAuthSecret:secret,persistNativeAuthState:false});
 const endpoint=await bridge.start();
 const send=async(_path:string,payload:unknown)=>{
  const body=JSON.stringify(payload);const response=await fetch(`http://${endpoint.host}:${endpoint.port}/extension-event`,{method:'POST',headers:{'content-type':'application/json',...createNativeBridgeAuthHeaders(secret,'POST','/extension-event',body)},body});return response.json();
 };
 const create=(nonce:string)=>{
  bridge.registerJob({nonce,profileName:'fixture-'+nonce,ttlMs:60000});
  const module=runInNewContext(`${factory};({createLoginInputInteraction})`,{crypto:webcrypto,Date,setTimeout,postBridgeWithFallback:send,authorizeHelperPage:async()=>({ok:true}),authorizeAutomationTab:()=>({ok:true})});
  return module.createLoginInputInteraction({nonce,domain:'chatgpt.com',helperVersion:EXPECTED_CHATGPT_HELPER_VERSION},{tab:{id:1,windowId:1}});
 };
 try{
  const first=create('first-context'),second=create('second-context');
  assert.equal((await first.acquire()).ok,true);assert.equal((await first.validate()).ok,true);
  let admitted=false;const waiting=second.acquire().then((r:{ok:boolean})=>{admitted=true;return r;});
  await new Promise(resolve=>setTimeout(resolve,150));assert.equal(admitted,false);
  await first.release();assert.equal((await waiting).ok,true);assert.equal((await second.validate()).ok,true);
  assert.equal((await first.validate()).ok,false);await second.release();
 }finally{await bridge.stop();}
});

test('native focus validates lease again after the native response before activating Chrome tab',()=>{
 const start=source.indexOf('const interaction = message.type === "gla_chatgpt_registration_window_activation"');
 const flow=source.slice(start);
 const native=flow.indexOf('const result = await postBridgeWithFallback(route,');
 const revalidate=flow.indexOf('const valid = await interaction.validate();',native);
 const activate=flow.indexOf('const tabActivation = await activateSenderTab(sender)');
 assert.ok(native>=0&&revalidate>native&&activate>revalidate);
 assert.match(flow.slice(revalidate,activate),/if \(!valid\.ok\) \{ sendResponse\(valid\); return; \}/);
});
