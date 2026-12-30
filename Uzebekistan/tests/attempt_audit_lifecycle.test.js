'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const executable = process.env.SAF_NATIVE_HOST_EXE;
assert.ok(executable, 'SAF_NATIVE_HOST_EXE must point to the compiled test host');
const SECRET = 'audit-test-only-key-material-32-bytes-minimum';
const CARD = { cardNumber: '4242 4242-4242 4242', expiry: '12/30', routeLength: 8, routePrefix: '42424242', source: 'live_attempt' };
function fixture(run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-lifecycle-'));
  const host = path.join(root, 'host.exe');
  const file = path.join(root, 'attempt_events.jsonl');
  fs.copyFileSync(executable, host);
  const invoke = request => {
    const body = Buffer.from(JSON.stringify({ schemaVersion: 1, ...CARD, ...request }));
    const header = Buffer.alloc(4); header.writeUInt32LE(body.length);
    const child = spawnSync(host, [], { windowsHide: true, input: Buffer.concat([header, body]),
      env: { ...process.env, ATTEMPT_EVENTS_FILE: file, ATTEMPT_EVENTS_HMAC_KEY: SECRET } });
    if (child.error) throw child.error;
    assert.equal(child.status, 0);
    assert.equal(child.stdout.length, child.stdout.readUInt32LE(0) + 4);
    return JSON.parse(child.stdout.subarray(4).toString('utf8'));
  };
  const read = () => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).map(JSON.parse) : [];
  try { run({ root, file, invoke, read }); }
  finally { fs.rmSync(root, { recursive: true, force: true }); }
}
function start(invoke, suffix = 'one') {
  const response = invoke({ action: 'appendAttemptStarted', requestId: 'f9-audit-' + suffix + '-started' });
  assert.equal(response.ok, true);
  assert.match(response.attemptId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  return response.attemptId;
}
function result(attemptId, suffix = 'one', extra = {}) {
  return { action: 'appendAttemptResult', requestId: 'f9-audit-' + suffix + '-result', attemptId,
    outcome: 'failure', countsAsFailure: true, failureClass: 'issuer_decline', failureReasonRaw: 'Card declined', ...extra };
}

test('started is durable without a result; route stays 8 while audit prefix is 12', () => fixture(({ invoke, read }) => {
  const id = start(invoke);
  const duplicate = start(invoke);
  assert.equal(duplicate, id);
  const rows = read();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].event_type, 'attempt_started');
  assert.equal(rows[0].route_length, 8);
  assert.equal(rows[0].route_prefix, '42424242');
  assert.equal(rows[0].audit_prefix_12, '424242424242');
  assert.ok(rows[0].timestamp);
  assert.equal(JSON.stringify(rows).includes('4242424242424242'), false);
}));
test('result deduplicates by UUID, rejects conflicts and keeps exact offer error', () => fixture(({ invoke, read }) => {
  const id = start(invoke);
  const message = 'ไม่สามารถใช้ข้อเสนอนี้ได้ — คุณยังสมัครใช้งานได้โดยไม่ใช้ข้อเสนอนี้ ตรวจสอบราคาปกติก่อนสมัครใช้งาน';
  const request = result(id, 'one', {
    failureClass: 'offer_unavailable', failureReasonRaw: message, countsAsFailure: false
  });
  assert.equal(invoke(request).ok, true);
  assert.equal(invoke(request).deduplicated, true);
  assert.equal(invoke({ ...request, requestId: 'f9-audit-different-retry' }).deduplicated, true);
  assert.equal(read().length, 2);
  assert.equal(read()[1].attempt_id, id);
  assert.equal(read()[1].status, 'fail');
  assert.equal(read()[1].failure_class, 'offer_unavailable');
  assert.equal(read()[1].counts_as_failure, false);
  assert.equal(read()[1].failure_reason_raw, message);
  assert.equal(invoke({ ...request, failureReasonRaw: 'Changed payload' }).code, 'request_id_conflict');
  assert.equal(invoke(result(crypto.randomUUID())).ok, false);
  assert.equal(invoke({ ...request, attemptId: '' }).code, 'attempt_id_invalid');
  assert.equal(read().length, 2);
}));
test('success logs immediately and F9 still saves a card without another event', () => fixture(({ root, invoke, read }) => {
  const id = start(invoke);
  assert.equal(invoke(result(id, 'one', { outcome: 'success', failureReasonRaw: null, failureClass: null, countsAsFailure: false })).ok, true);
  assert.equal(read()[1].status, 'success');
  const f9 = { action: 'appendSuccessCard', requestId: 'f9-audit-success-save', attemptId: id, cardNumber: '4242424242424242' };
  assert.equal(invoke(f9).ok, true);
  assert.equal(invoke(f9).ok, true);
  assert.equal(read().length, 2);
  assert.equal(fs.readFileSync(path.join(root, 'success_card.txt'), 'utf8').trim().split(/\r?\n/).length, 1);
}));
test('payment success writes the exact successful card to the_thanh_cong only after its result receipt', () => fixture(({ root, invoke }) => {
  const id = start(invoke, 'payment-success');
  const save = { action: 'appendSuccessfulPaymentCard', requestId: 'f9-successful-card-' + id, attemptId: id,
    cardNumber: '4242424242424242' };
  assert.equal(invoke(save).code, 'successful_attempt_not_found');
  assert.equal(fs.existsSync(path.join(root, 'the_thanh_cong.txt')), false);
  assert.equal(invoke(result(id, 'payment-success', { outcome: 'success', failureReasonRaw: null,
    failureClass: null, countsAsFailure: false })).ok, true);
  assert.equal(invoke(save).code, 'successful_card_saved');
  assert.equal(invoke(save).code, 'successful_card_already_saved');
  assert.equal(fs.readFileSync(path.join(root, 'the_thanh_cong.txt'), 'utf8').trim(), '4242 4242 4242 4242 12/30');
}));
test('old schema records and legacy request retries remain readable', () => fixture(({ file, invoke, read }) => {
  const token = 'hmac-sha256:v1:' + crypto.createHmac('sha256', SECRET).update('pan-token:v1|4242424242424242').digest('hex');
  fs.writeFileSync(file, JSON.stringify({ schema_version: 1, event_sequence: 41, attempt_id: 'att-000041', request_id: 'f9-audit-legacy-request',
    outcome: 'failure', failure_reason_raw: 'Card declined', failure_class: 'issuer_decline', counts_as_failure: true,
    route_length: 8, route_prefix: '42424242', expiry: '12/30', credential_token: token, token_key_version: 'v1', source: 'live_attempt' }) + '\n');
  const legacy = invoke({ ...result(''), action: 'appendAttemptEvent', requestId: 'f9-audit-legacy-request' });
  assert.equal(legacy.ok, true);
  assert.equal(legacy.deduplicated, true);
  start(invoke);
  assert.equal(read()[1].event_sequence, 42);
  assert.equal(Object.hasOwn(read()[0], 'audit_prefix_12'), false);
}));
test('twelve-digit audit text survives but longer card-like strings are masked', () => fixture(({ invoke, read }) => {
  const id = start(invoke);
  assert.equal(invoke(result(id, 'one', { failureReasonRaw: 'prefix 424242424242; PAN 4242 4242 4242 4242' })).ok, true);
  assert.equal(read()[1].failure_reason_raw, 'prefix 424242424242; PAN [redacted-pan]');
}));

for (const route of [
  { routeLength: undefined, routePrefix: undefined },
  { routeLength: null, routePrefix: null },
  { routeLength: null, routePrefix: '' }
]) {
  test('missing route is null through started/result/F9: ' + JSON.stringify(route), () => fixture(({ root, invoke, read }) => {
    const response = invoke({ action: 'appendAttemptStarted', requestId: 'f9-optional-route-started', ...route });
    assert.equal(response.ok, true);
    const success = result(response.attemptId, 'optional-route', { ...route, outcome: 'success',
      countsAsFailure: false, failureClass: null, failureReasonRaw: null });
    assert.equal(invoke(success).ok, true);
    assert.equal(invoke(success).deduplicated, true);
    const f9 = { action: 'appendSuccessCard', requestId: 'f9-optional-route-save',
      attemptId: response.attemptId, cardNumber: '4242424242424242', ...route };
    assert.equal(invoke(f9).ok, true);
    assert.equal(read().length, 2);
    for (const row of read()) {
      assert.equal(row.route_length, null);
      assert.equal(row.route_prefix, null);
      assert.equal(row.audit_prefix_12, '424242424242');
    }
    assert.ok(fs.existsSync(path.join(root, 'success_card.txt')));
  }));
}
test('partial, invalid and mismatched route inputs still fail before writing', () => fixture(({ invoke, read }) => {
  for (const route of [
    { routeLength: 8, routePrefix: null },
    { routeLength: null, routePrefix: '42424242' },
    { routeLength: 12, routePrefix: '424242424242' },
    { routeLength: 8, routePrefix: '55555555' },
    { routeLength: 0, routePrefix: '' }
  ]) {
    const response = invoke({ action: 'appendAttemptStarted', requestId: 'f9-invalid-route-started', ...route });
    assert.equal(response.ok, false);
    assert.match(response.code, /^attempt_route_/);
  }
  assert.equal(read().length, 0);
}));
