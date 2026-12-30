import test from 'node:test';
import assert from 'node:assert/strict';
import {createECDH,generateKeyPairSync,webcrypto} from 'node:crypto';
import {createRequire} from 'node:module';
import {createNoiScopedCommandsTrial} from './noiScopedCommandsTrial.js';
import {createNoiWorkerCommandSignerTrial} from './noiWorkerCommandSignerTrial.js';
import type {NoiBoundChannel} from './autoCreateNoiPipeline.js';
const require=createRequire(import.meta.url);
const ownerVerifier=require('../../../noi-helper-integration-trial/extension/noi-native-owner-bind.js');
const commandVerifier=require('../../../noi-helper-integration-trial/extension/noi-native-command.js');
const owner={operationId:'job-1',generation:1,slot:1},profile={profileId:'a'.repeat(24),name:'p'};
const id='01234567-89ab-4cde-8fab-0123456789ab';
function fixture(){
 const {privateKey}=generateKeyPairSync('ec',{namedCurve:'prime256v1'}),ecdh=createECDH('prime256v1');ecdh.generateKeys();
 const controller=new AbortController();let valid=true,bound:any,dispatches=0,handler:any,spki='';const actions:string[]=[];
 const channel:NoiBoundChannel={ownerRevision:2,claim:{nonce:'b'.repeat(48),attemptId:'c'.repeat(48),tabId:3,documentId:'doc'},
  helperSession:{clientId:'d'.repeat(32),hello:ecdh.getPublicKey('hex')},
  registerScopeHandler(fn){handler=fn;},async command(value,signal){return receive(value,signal);},async status(value,signal){return receive(value,signal);}};
 const claim={...channel.claim,bootstrapAttemptId:channel.claim.attemptId};
 let receiver:any,binder:any;
 async function receive(value:Record<string,unknown>,signal:AbortSignal){const result=await receiver.receive(value,claim,channel.helperSession,signal);return result.state;}
 channel.ownerBind=async(value,signal)=>{
  assert.equal(typeof handler,'function');const proof=await handler('f'.repeat(32),signal);assert.ok(proof);
  return (await binder.receive(value,claim,channel.helperSession,signal)).state;
 };
 const adapter=createNoiScopedCommandsTrial({scheduler:{async withBoundOwner(_o,_p,signal,callback){return callback(signal,channel);}},
  async revalidate(context){return valid&&context.owner.ownerRevision===channel.ownerRevision;},
  signerFactory(context,signal){const signer=createNoiWorkerCommandSignerTrial({key:privateKey,context,signal,
    async reserve(){return true;},async revalidate(){return valid;}});spki=signer.spki;
    binder=ownerVerifier.create({cryptoApi:webcrypto,spki,async bind(o:any){bound=o;return true;}});
    receiver=commandVerifier.create({cryptoApi:webcrypto,spki,async authorize(_c:any,_s:any,_signal:any,o:any){return valid&&JSON.stringify(o)===JSON.stringify(bound);},
      async dispatch(_c:any,_id:any,_signal:any,action:any){dispatches++;actions.push(action.op);assert.equal(_id,id);return {state:action.op==='proxy-status'?'APPLIED':'PENDING'};}});
    return signer;
  }});
 return {adapter,channel,controller,actions,dispatches:()=>dispatches,revoke(){valid=false;}};
}
test('scoped adapter signs bind before initial request and polls original UUID with real Helper receivers',async()=>{
 const f=fixture(),s=f.controller.signal;
 assert.equal(await f.adapter.bindProfile(owner,profile,s,f.channel),true);
 assert.equal(await f.adapter.requestProxy(owner,profile,id,s,f.channel),'PENDING');
 assert.equal(await f.adapter.readProxyStatus!(owner,profile,id,s,f.channel),'APPLIED');
 assert.deepEqual(f.actions,['initial-proxy','proxy-status']);
 assert.equal(await f.adapter.requestProxy(owner,profile,id,s,f.channel),'UNKNOWN');assert.equal(f.dispatches(),2);
 f.controller.abort();
});
test('missing scope authority, changed revision or cancellation cannot dispatch',async()=>{
 for(const mode of ['missing','revision','abort','revoke']){
  const f=fixture(),s=f.controller.signal;
  if(mode==='missing'){delete f.channel.registerScopeHandler;assert.equal(await f.adapter.bindProfile(owner,profile,s,f.channel),false);}
  else {assert.equal(await f.adapter.bindProfile(owner,profile,s,f.channel),true);
   if(mode==='revision')f.channel.ownerRevision=3;else if(mode==='abort')f.controller.abort();else f.revoke();}
  assert.equal(await f.adapter.requestProxy(owner,profile,id,s,f.channel),'UNKNOWN');assert.equal(f.dispatches(),0);f.controller.abort();
 }
});
