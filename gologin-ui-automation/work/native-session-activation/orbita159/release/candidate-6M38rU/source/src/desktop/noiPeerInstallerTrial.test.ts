import {test} from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {installNoiPeerTrial} from './noiPeerInstallerTrial.js';

function fixture(){
 const controller=new AbortController();const closed:string[]=[];
 const make=(id:string)=>({input:new PassThrough(),output:new PassThrough(),
  admit:async()=>({ok:false as const,error:'UNAVAILABLE'}),isPending:()=>false,release:()=>{},close(){closed.push(id);}});
 const helper=make('helper'),noi=make('noi');
 const options={signal:controller.signal,openHelper:async()=>helper,openNoi:async()=>noi,
  bridgeSnapshot:()=>[],registrySnapshot:()=>[],browserImage:'C:\\browser.exe',profilesRoot:'C:\\profiles',
  verifyWorkerDocument:async()=>false,onObservation:async()=>{throw Error('must not observe');}};
 return {controller,closed,helper,noi,options};
}
test('installer attaches both authenticated endpoints and stops once',async()=>{
 const f=fixture(),result=await installNoiPeerTrial(f.options);result.stop();result.stop();
 assert.deepEqual(f.closed,['noi','helper']);
});
test('failed second opener closes first endpoint',async()=>{
 const f=fixture();await assert.rejects(installNoiPeerTrial({...f.options,openNoi:async()=>{throw Error('no endpoint');}}));
 assert.deepEqual(f.closed,['helper']);
});
test('abort bounds uncooperative open; a late endpoint is closed',async()=>{
 const f=fixture();let resolve!:(value:typeof f.noi)=>void;
 const pending=new Promise<typeof f.noi>(r=>{resolve=r;});
 const installing=installNoiPeerTrial({...f.options,openNoi:()=>pending});
 await new Promise(r=>setImmediate(r));f.controller.abort();await assert.rejects(installing,/aborted/);
 assert.deepEqual(f.closed,['helper']);resolve(f.noi);await new Promise(r=>setImmediate(r));
 assert.deepEqual(f.closed,['helper','noi']);
});
