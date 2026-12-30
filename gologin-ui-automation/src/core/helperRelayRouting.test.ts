import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import test from 'node:test';

const source = readFileSync('extensions/chatgpt-login-helper/service_worker.js', 'utf8');
const start = source.indexOf('const nativeBridgeTransports =');
const end = source.indexOf('// A presence response belongs', start);
assert.ok(start >= 0 && end > start);

test('each session uses only the relay associated with its saved port', async () => {
  let port = 38476;
  const calls: string[] = [];
  const result = runInNewContext(`${source.slice(start, end)}; ({postBridgeWithFallback})`, {
    LEGACY_NATIVE_HOST: 'legacy', COMPANION_NATIVE_HOST: 'companion', SESSION_PORT_KEY: 'port',
    chrome: { runtime: {} }, storageGet: async () => port,
    GlaNativeBridgeClient: { createNativeBridgeTransport: ({hostName}: {hostName: string}) => ({
      request: async () => { calls.push(hostName); return {ok: false, reason: 'offline'}; }
    }) }
  });
  assert.equal((await result.postBridgeWithFallback('/extension-event', {})).reason, 'offline');
  port = 38477;
  assert.equal((await result.postBridgeWithFallback('/extension-event', {})).reason, 'offline');
  assert.deepEqual(calls, ['legacy', 'companion']);
});
