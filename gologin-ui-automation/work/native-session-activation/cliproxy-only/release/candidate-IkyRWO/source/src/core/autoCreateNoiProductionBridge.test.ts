import test from 'node:test';
import assert from 'node:assert/strict';
import {waitForNoiStartup} from './autoCreateNoiProductionBridge.js';
const forever = new Promise<never>(()=>{});

test('Nối startup releases UI before terminal login finishes',async()=>{
  await waitForNoiStartup(Promise.resolve(),forever,new AbortController().signal,100);
});
test('terminal completion without startup evidence remains unconfirmed',async()=>{
  await assert.rejects(waitForNoiStartup(forever,Promise.resolve(),new AbortController().signal,100),/before UI readiness/);
});
test('abort bounds startup even when the browser observer never settles',async()=>{
  const controller=new AbortController();
  const result=waitForNoiStartup(forever,forever,controller.signal,1000);
  controller.abort(new Error('scope revoked'));
  await assert.rejects(result,/scope revoked/);
});
test('startup deadline does not wait for a hung login promise',async()=>{
  await assert.rejects(waitForNoiStartup(forever,forever,new AbortController().signal,5),/unconfirmed/);
});
