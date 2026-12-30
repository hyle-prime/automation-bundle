import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
const source=readFileSync('extensions/chatgpt-login-helper/service_worker.js','utf8');
const helpers=source.slice(source.indexOf('let offerRotationStorageTail'),source.indexOf('chrome.runtime.onMessage.addListener'));
const start=source.indexOf('      if (noiPresence && presenceRevision === noiPresenceRevision)');
const accept=source.slice(start,source.indexOf('      if (message.type === "gla_chatgpt_extension_event"',start));
const attempt='11111111-1111-4111-8111-111111111111';
function fixture(){
 let doc='doc',nonce='nonce',owner:number|null=1;
 const context:any={Promise,Number,verifiedNoiLoginAttempt:null,noiPresenceRevision:1,
   get automationOwnerTabId(){return owner;},get automationOwnerNonce(){return nonce;},SESSION_KEY:'nonce',storageGet:async()=>nonce,
   chrome:{runtime:{id:'self'},webNavigation:{getFrame:async()=>({documentId:doc})}}};
 const api=runInNewContext(`${helpers};async function accept(result,presenceRevision,sender,payload){const noiPresence=true,message={payload};${accept}};({accept,verifyNoiLoginAttempt})`,context);
 const sender={id:'self',tab:{id:1},frameId:0,documentId:'doc'},payload={nonce:'nonce',loginAttemptId:attempt};
 return {api,context,sender,payload,setDoc(v:string){doc=v;},clearOwner(){owner=null;}};
}
test('only current accepted bridge presence creates authoritative attempt binding',async()=>{
 const f=fixture();assert.equal(await f.api.verifyNoiLoginAttempt(f.sender,f.payload),false);
 await f.api.accept({ok:true,mode:'login',autoCreateOfferGate:true},1,f.sender,f.payload);
 assert.equal(await f.api.verifyNoiLoginAttempt(f.sender,f.payload),true);
 assert.equal(await f.api.verifyNoiLoginAttempt(f.sender,{...f.payload,loginAttemptId:'old'}),false);
 f.clearOwner();assert.equal(await f.api.verifyNoiLoginAttempt(f.sender,f.payload),false);
});
test('old bridge response cannot replace newer presence and stale document cannot bind',async()=>{
 const f=fixture();f.context.noiPresenceRevision=2;
 await f.api.accept({ok:true,mode:'login',autoCreateOfferGate:true},1,f.sender,f.payload);
 assert.equal(f.context.verifiedNoiLoginAttempt,null);
 f.setDoc('new-doc');await f.api.accept({ok:true,mode:'login',autoCreateOfferGate:true},2,f.sender,f.payload);
 assert.equal(f.context.verifiedNoiLoginAttempt,null);
});
