'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const executable = process.env.SAF_NATIVE_HOST_EXE
  ? path.resolve(process.env.SAF_NATIVE_HOST_EXE)
  : path.resolve(__dirname, '..', 'stripe_autofill_native_host.exe');

function invoke(request, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const payload = Buffer.from(JSON.stringify(request));
    const header = Buffer.alloc(4);
    header.writeUInt32LE(payload.length);
    const chunks = [];
    child.stdout.on('data', chunk => chunks.push(chunk));
    child.on('error', reject);
    child.on('close', code => {
      try {
        assert.equal(code, 0);
        const framed = Buffer.concat(chunks);
        const length = framed.readUInt32LE(0);
        assert.equal(framed.length, length + 4);
        resolve(JSON.parse(framed.subarray(4).toString('utf8')));
      } catch (error) { reject(error); }
    });
    child.stdin.end(Buffer.concat([header, payload]));
  });
}

async function run() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'attempt-events-concurrency-'));
  const file = path.join(root, 'attempt_events.jsonl');
  const env = { ATTEMPT_EVENTS_FILE: file, ATTEMPT_EVENTS_HMAC_KEY: 'test-only-key-material-32-bytes-minimum' };
  try {
    const responses = await Promise.all(Array.from({ length: 16 }, (_, index) => invoke({
      schemaVersion: 1,
      action: 'appendAttemptEvent',
      requestId: `f9-attempt-concurrent-${String(index).padStart(2, '0')}`,
      outcome: 'failure',
      failureReasonRaw: 'บัตรของคุณถูกปฏิเสธ',
      failureClass: 'issuer_decline',
      countsAsFailure: true,
      cardNumber: `6262780323${String(index).padStart(6, '0')}`,
      expiry: '12/27',
      routeLength: 10,
      routePrefix: '6262780323',
      source: 'live_attempt'
    }, env)));
    assert.ok(responses.every(response => response.ok === true));
    const events = fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).map(JSON.parse);
    assert.equal(events.length, 16);
    assert.deepEqual(events.map(event => event.event_sequence), Array.from({ length: 16 }, (_, index) => index + 1));
    assert.equal(new Set(events.map(event => event.attempt_id)).size, 16);
    const pans = Array.from({ length: 16 }, (_, index) => `6262780323${String(index).padStart(6, '0')}`);
    assert.equal(events.some(event => pans.some(pan => JSON.stringify(event).includes(pan))), false);

    const duplicateFile = path.join(root, 'attempt_events_duplicate.jsonl');
    const duplicateEnv = { ...env, ATTEMPT_EVENTS_FILE: duplicateFile };
    const duplicateRequest = {
      schemaVersion: 1,
      action: 'appendAttemptEvent',
      requestId: 'f9-attempt-concurrent-same-request',
      outcome: 'failure',
      failureReasonRaw: 'บัตรของคุณถูกปฏิเสธ',
      failureClass: 'issuer_decline',
      countsAsFailure: true,
      cardNumber: '6262780323000099',
      expiry: '12/27',
      routeLength: 10,
      routePrefix: '6262780323',
      source: 'live_attempt'
    };
    const duplicates = await Promise.all(
      Array.from({ length: 8 }, () => invoke(duplicateRequest, duplicateEnv))
    );
    assert.ok(duplicates.every(response => response.ok === true));
    assert.equal(duplicates.filter(response => response.code === 'attempt_event_saved').length, 1);
    assert.equal(duplicates.filter(response => response.code === 'attempt_event_already_saved').length, 7);
    const duplicateEvents = fs.readFileSync(duplicateFile, 'utf8').trim().split(/\r?\n/).map(JSON.parse);
    assert.equal(duplicateEvents.length, 1);
    assert.equal(duplicateEvents[0].request_id, duplicateRequest.requestId);
    const lifecycleEnv = { ...env, ATTEMPT_EVENTS_FILE: path.join(root, 'lifecycle-concurrent.jsonl') };
    const startRequest = { ...duplicateRequest, action: 'appendAttemptStarted', requestId: 'f9-audit-concurrent-started' };
    const starts = await Promise.all(Array.from({ length: 8 }, () => invoke(startRequest, lifecycleEnv)));
    assert.ok(starts.every(response => response.ok));
    assert.equal(new Set(starts.map(response => response.attemptId)).size, 1);
    const resultRequest = { ...duplicateRequest, action: 'appendAttemptResult',
      attemptId: starts[0].attemptId, requestId: 'f9-audit-concurrent-result' };
    const results = await Promise.all(Array.from({ length: 8 }, () => invoke(resultRequest, lifecycleEnv)));
    assert.ok(results.every(response => response.ok));
    const lifecycleEvents = fs.readFileSync(lifecycleEnv.ATTEMPT_EVENTS_FILE, 'utf8').trim().split(/\r?\n/).map(JSON.parse);
    assert.deepEqual(lifecycleEvents.map(event => event.event_type), ['attempt_started', 'attempt_result']);
    assert.equal(lifecycleEvents[0].attempt_id, lifecycleEvents[1].attempt_id);
    console.log('PASS concurrent sequence, request idempotency, and lifecycle deduplication');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
