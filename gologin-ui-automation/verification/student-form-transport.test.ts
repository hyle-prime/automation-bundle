import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';

test('verification defaults to compatibility and honors the GPM DOM guard before debugger dispatch', async () => {
  const source = await readFile('extensions/chatgpt-login-helper/student_workflow.js','utf8');
  const bridge = source.slice(source.indexOf('  const origins = '),source.indexOf('  const reasons = '));
  let listener: Function;
  let dispatches = 0;
  let transport = 'browser';
  let optedIn: string | undefined;
  const scope = { tabId: 7,frameId: 0,verificationId: 'a'.repeat(24),programId: 'b'.repeat(24),sessionId: webcrypto.randomUUID(),inputTransport: 'dom' };
  const sender = { id: 'helper',tab: { id: 7,windowId: 8 },frameId: 0,url: `https://services.sheerid.com/verify/${scope.programId}/?verificationId=${scope.verificationId}` };
  const realm = vm.createContext({ URL,Promise,Map,Set,
    SESSION_TRANSPORT_KEY: 'transport',storageGet: async () => transport,
    GlaTrustedInput: { dispatch: async () => { dispatches++; return { ok: true }; } },
    chrome: { runtime: { id: 'helper',onMessage: { addListener: (fn: Function) => { listener = fn; } } },
      storage: { local: { get: async () => ({ 'operator.student.inputTransport': optedIn }) } },
      tabs: { sendMessage: async () => ({ ok: true,result: { ok: true } }) } }
  });
  vm.runInContext(`let cancelled=false;let state=${JSON.stringify(scope)};${bridge};activeStudentFill=${JSON.stringify(scope)};globalThis.transport=studentFillTransport;globalThis.cancel=()=>{cancelled=true;};`,realm);
  assert.equal(await realm.transport(),'dom');
  optedIn = 'browser';
  assert.equal(await realm.transport(),'browser');
  transport = 'dom';
  assert.equal(await realm.transport(),'dom');
  const payload = { ...scope,token: webcrypto.randomUUID(),action: 'fill' };
  const request = (source = sender) => new Promise<any>(resolve => listener({ namespace: 'operator.student.trustedFill',checkTarget: true,payload },source,resolve));
  assert.equal((await request()).transport,'dom');
  assert.equal(dispatches,0);
  assert.equal((await request({ ...sender,frameId: 99 })).fallbackAllowed,false);
  vm.runInContext('cancel()',realm);
  assert.equal((await request()).fallbackAllowed,false);
  assert.equal(dispatches,0);
});

test('input diagnostics require the exact live sender and scope and never dispatch input', async () => {
  const source = await readFile('extensions/chatgpt-login-helper/student_workflow.js','utf8');
  const bridge = source.slice(source.indexOf('  const origins = '),source.indexOf('  const reasons = '));
  let listener: Function;
  const events: any[] = [];
  const scope = { tabId: 7,frameId: 3,verificationId: 'a'.repeat(24),programId: 'b'.repeat(24),sessionId: webcrypto.randomUUID(),inputTransport: 'dom' };
  const sender = { id: 'helper',tab: { id: 7,windowId: 8 },frameId: 3,url: `https://services.sheerid.com/verify/${scope.programId}/?verificationId=${scope.verificationId}` };
  const realm = vm.createContext({ URL,Promise,Map,Set,safeFields: ['school'],
    audit: async (event: string,details: any) => { events.push({ ...details,event }); },
    GlaTrustedInput: { dispatch: () => { assert.fail('Diagnostics must never dispatch input'); } },
    chrome: { runtime: { id: 'helper',onMessage: { addListener: (fn: Function) => { listener = fn; } } } }
  });
  vm.runInContext(`let cancelled=false;let state=${JSON.stringify(scope)};${bridge};activeStudentFill=${JSON.stringify(scope)};globalThis.cancel=()=>{cancelled=true;};`,realm);
  const payload = { ...scope,action: 'fill' };
  const details = { event: 'character',field: 'school',action: 'fill',characterIndex: 2 };
  const request = (body = details,who = sender,data = payload) => new Promise<any>(resolve => listener({ namespace: 'operator.student.inputDiagnostic',payload: data,details: body },who,resolve));
  assert.equal((await request()).ok,true);
  assert.equal(events[0].event,'input_character');
  assert.equal((await request(details,{ ...sender,frameId: 99 })).ok,false);
  assert.equal((await request(details,sender,{ ...payload,sessionId: webcrypto.randomUUID() })).ok,false);
  assert.equal((await request({ ...details,event: 'private-value' })).ok,false);
  assert.equal((await request({ ...details,field: 'private-value' })).ok,false);
  assert.equal((await request({ ...details,action: 'click' })).ok,false);
  assert.equal(events.length,1);
  vm.runInContext('cancel()',realm);
  assert.equal((await request()).ok,false);
});
