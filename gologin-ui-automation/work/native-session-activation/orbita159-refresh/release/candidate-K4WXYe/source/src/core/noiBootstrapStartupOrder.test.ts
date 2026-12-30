import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

test('login triggers wait while the same proxy request is pending', async () => {
  const source=readFileSync('extensions/chatgpt-login-helper/content.js','utf8').replace(/\r\n/g, '\n');
  const match=source.match(/  async function main\(\) \{[\s\S]*?\n  \}\n\n  main\(\)/);
  assert.ok(match);
  let resolve!: (value: {present: boolean; applied: boolean; reloaded: boolean}) => void; const pending=new Promise<{present: boolean; applied: boolean; reloaded: boolean}>(r=>resolve=r), events: string[]=[];
  const context={addMarker:()=>events.push('marker'), updateMarker:()=>{}, restoreRegistrationSuccessBanner:()=>{}, notifyNoiBootstrapPresenceFromUrl:()=>pending,
    installTriggers:()=>events.push('triggers'),scheduleRun:()=>events.push('run'),noiBootstrapState:null};
  vm.createContext(context);
  const main=vm.runInContext('('+match[0].replace(/\n\n  main\(\)$/,'')+')',context);
  const running=main();
  assert.deepEqual(events,['marker']);
  resolve({present:true,applied:true,reloaded:false});await running;
  assert.deepEqual(events,['marker','triggers','run']);
});

test('proxy applied reload does not start login on the old document', async () => {
  const source=readFileSync('extensions/chatgpt-login-helper/content.js','utf8').replace(/\r\n/g, '\n');
  const match=source.match(/  async function main\(\) \{[\s\S]*?\n  \}\n\n  main\(\)/);
  assert.ok(match);let called=false;
  const context={addMarker:()=>{}, updateMarker:()=>{}, restoreRegistrationSuccessBanner:()=>{},notifyNoiBootstrapPresenceFromUrl:async()=>({reloaded:true}),installTriggers:()=>{called=true},scheduleRun:()=>{called=true},noiBootstrapState:null};
  vm.createContext(context);
  await vm.runInContext('('+match[0].replace(/\n\n  main\(\)$/,'')+')',context)();
  assert.equal(called,false);
});


function bootstrapContentFixture(acknowledgeSecond: boolean) {
  const source = readFileSync('extensions/chatgpt-login-helper/content.js', 'utf8').replace(/\r\n/g, '\n');
  const match = source.match(/  async function notifyNoiBootstrapPresenceFromUrl\(\) \{[\s\S]*?\n  \}\n/);
  assert.ok(match);
  let now = 0, reloaded = 0;
  const timers = new Map<number, { callback: () => void; delay: number }>();
  const calls: Array<{ message: unknown; callback: (reply: unknown) => void }> = [];
  let nextTimer = 0;
  const context = {
    location: { protocol: 'https:', hostname: 'chatgpt.com',
      href: 'https://chatgpt.com/?gla_job=' + 'a'.repeat(48) + '&gla_boot=' + 'b'.repeat(48) + '&gla_port=38476',
      reload: () => { reloaded++; } },
    URL, URLSearchParams, crypto: { randomUUID: () => 'document-one' },
    Date: { now: () => now },
    setTimeout: (callback: () => void, delay: number) => { const id = ++nextTimer; timers.set(id, { callback, delay }); return id; },
    clearTimeout: (id: number) => timers.delete(id),
    sleep: async (delay: number) => { now += delay; },
    noiProxyWasReloaded: () => false, markNoiProxyReloaded: () => true,
    showNoiProxyBanner: () => {}, updateMarker: () => {},
    chrome: { runtime: { lastError: undefined, sendMessage(message: unknown, callback: (reply: unknown) => void) {
      calls.push({ message, callback });
      if (acknowledgeSecond && calls.length === 2) callback({ ok: true, proxyApplied: true });
    } } }
  };
  vm.createContext(context);
  const run = vm.runInContext('(' + match[0] + ')', context) as () => Promise<unknown>;
  return { run, calls, reloaded: () => reloaded, async timeout() {
    await Promise.resolve();
    const [id, timer] = timers.entries().next().value!;
    assert.ok(timer);
    timers.delete(id); now += timer.delay; timer.callback();
    for (let i = 0; i < 8; i++) await Promise.resolve();
  } };
}

test('lost bootstrap callback permits status recovery with the same document identity', async () => {
  const f = bootstrapContentFixture(true);
  const pending = f.run();
  assert.equal(f.calls.length, 1);
  await f.timeout();
  const result = await pending as { applied: boolean; reloaded: boolean };
  assert.equal(result.applied, true);
  assert.equal(result.reloaded, true);
  assert.equal(f.reloaded(), 1);
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.calls[0].message, f.calls[1].message);
  f.calls[0].callback({ ok: true, proxyApplied: true });
  assert.equal(f.reloaded(), 1);
});

test('missing bootstrap callbacks terminate at the confirmation deadline', async () => {
  const f = bootstrapContentFixture(false);
  const pending = f.run();
  // The current bootstrap budget is eight minutes with bounded callback
  // waits. Advance its simulated clock through the entire existing budget.
  for (let i = 0; i < 6; i++) await f.timeout();
  const result = await pending as { applied: boolean; reloaded: boolean };
  assert.equal(result.applied, false);
  assert.notEqual(result.reloaded, true);
  assert.equal(f.calls.length, 6);
  assert.equal(f.reloaded(), 0);
});

test('extension bootstrap page recovers after a sendMessage promise never settles', async () => {
  const source = readFileSync('extensions/chatgpt-login-helper/noi-bootstrap.js', 'utf8');
  let now = 0, interval: (() => void) | undefined, cleared = 0, nextTimer = 0;
  const timers = new Map<number, { callback: () => void; delay: number }>();
  const messages: unknown[] = [];
  const status = { textContent: '' };
  const context = {
    document: { getElementById: () => status },
    location: { hash: '#gla_job=' + 'a'.repeat(48) + '&gla_boot=' + 'b'.repeat(48) + '&gla_port=38476' },
    URLSearchParams, crypto: { randomUUID: () => 'same-document' }, Date: { now: () => now },
    setTimeout: (callback: () => void, delay: number) => { const id = ++nextTimer; timers.set(id, { callback, delay }); return id; },
    clearTimeout: (id: number) => timers.delete(id),
    setInterval: (callback: () => void) => { interval = callback; return 1; },
    clearInterval: () => { cleared++; },
    chrome: { runtime: { sendMessage(message: unknown) {
      messages.push(message);
      return messages.length === 1 ? new Promise(() => {}) : Promise.resolve({ ok: true, proxyReady: true });
    } } }
  };
  vm.runInNewContext(source, context);
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assert.equal(messages.length, 1);
  interval!();
  assert.equal(messages.length, 1);
  const [id, timer] = timers.entries().next().value!;
  timers.delete(id); now += timer.delay; timer.callback();
  for (let i = 0; i < 10; i++) await Promise.resolve();
  interval!();
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assert.equal(messages.length, 2);
  assert.deepEqual(messages[0], messages[1]);
  assert.equal(status.textContent, 'Connected to Operator.');
  assert.equal(cleared, 1);
  assert.equal(timers.size, 0);
});

test('content, bootstrap worker and Operator require the same helper build', () => {
  const content = readFileSync('extensions/chatgpt-login-helper/content.js', 'utf8');
  const worker = readFileSync('extensions/chatgpt-login-helper/noi-bootstrap-worker.js', 'utf8');
  const bridge = readFileSync('src/core/chatgptExtensionBridge.ts', 'utf8');
  const contentVersion = content.match(/const HELPER_VERSION = "([^"\n]+)"/)?.[1];
  const workerVersion = worker.match(/const HELPER_VERSION = "([^"\n]+)"/)?.[1];
  assert.ok(contentVersion);
  assert.equal(workerVersion, contentVersion);
  assert.ok(bridge.includes('EXPECTED_CHATGPT_HELPER_VERSION = "' + contentVersion + '"'));
});
