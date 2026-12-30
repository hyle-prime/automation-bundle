'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const executable = process.env.SAF_NATIVE_HOST_EXE;
assert.ok(executable, 'SAF_NATIVE_HOST_EXE must name the compiled test host');

async function fixture(run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'saf-success-account-'));
  const host = path.join(root, 'host.exe');
  fs.copyFileSync(executable, host);
  const invoke = (message) => {
    const body = Buffer.from(JSON.stringify({ schemaVersion: 1, ...message }));
    const header = Buffer.alloc(4);
    header.writeUInt32LE(body.length);
    const child = spawnSync(host, [], { windowsHide: true, input: Buffer.concat([header, body]) });
    if (child.error) throw child.error;
    assert.equal(child.status, 0, child.stderr.toString());
    assert.equal(child.stdout.length, child.stdout.readUInt32LE(0) + 4);
    return JSON.parse(child.stdout.subarray(4).toString('utf8'));
  };
  const invokeAsync = (message) => new Promise((resolve, reject) => {
    const body = Buffer.from(JSON.stringify({ schemaVersion: 1, ...message }));
    const header = Buffer.alloc(4);
    header.writeUInt32LE(body.length);
    const child = spawn(host, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const output = [], errors = [];
    child.stdout.on('data', chunk => output.push(chunk));
    child.stderr.on('data', chunk => errors.push(chunk));
    child.once('error', reject);
    child.once('close', code => {
      try {
        assert.equal(code, 0, Buffer.concat(errors).toString());
        const data = Buffer.concat(output);
        assert.equal(data.length, data.readUInt32LE(0) + 4);
        resolve(JSON.parse(data.subarray(4).toString('utf8')));
      } catch (error) { reject(error); }
    });
    child.stdin.end(Buffer.concat([header, body]));
  });
  try { await run({ root, invoke, invokeAsync }); }
  finally { fs.rmSync(root, { recursive: true, force: true }); }
}

const profileA = 'a'.repeat(24), profileB = 'b'.repeat(24);
const bind = (jobId, profileId, email) => ({ action: 'persistAutoCreateAccountBinding',
  requestId: `f9-bind-${jobId}`, jobId, profileId, email });
const save = (jobId, profileId) => ({ action: 'appendAutoCreateSuccessAccount',
  requestId: `f9-success-account-${jobId}`, jobId, profileId });

test('success uses the durable exact job/profile binding and is idempotent across host restarts', () => fixture(({ root, invoke }) => {
  const first = bind('fixture-job-0001', profileA, 'Winner@example.test');
  assert.equal(invoke(first).code, 'account_binding_saved');
  assert.equal(invoke(first).code, 'account_binding_already_saved');
  assert.equal(invoke(save(first.jobId, profileB)).code, 'account_binding_mismatch');
  assert.equal(invoke(save('fixture-missing-job', profileA)).code, 'account_binding_not_found');
  assert.equal(fs.existsSync(path.join(root, 'success_accounts.txt')), false);
  assert.equal(invoke(save(first.jobId, profileA)).code, 'success_account_saved');
  assert.equal(invoke(save(first.jobId, profileA)).code, 'success_account_already_saved');
  assert.equal(fs.readFileSync(path.join(root, 'success_accounts.txt'), 'utf8').trim(), 'Winner@example.test');
}));

test('a job or persistent profile cannot be rebound to a different account', () => fixture(({ root, invoke }) => {
  assert.equal(invoke(bind('fixture-job-0001', profileA, 'first@example.test')).ok, true);
  assert.equal(invoke(bind('fixture-job-0001', profileA, 'other@example.test')).code, 'account_binding_conflict');
  assert.equal(invoke(bind('fixture-job-0002', profileA, 'other@example.test')).code, 'account_profile_conflict');
  assert.equal(invoke(bind('fixture-job-0003', profileA, 'FIRST@example.test')).ok, true);
  assert.equal(invoke(bind('fixture-job-0004', profileB, 'second@example.test')).ok, true);
  assert.equal(invoke(save('fixture-job-0004', profileB)).ok, true);
  assert.equal(invoke(save('fixture-job-0003', profileA)).ok, true);
  assert.deepEqual(fs.readFileSync(path.join(root, 'success_accounts.txt'), 'utf8').trim().split(/\r?\n/).sort(),
    ['FIRST@example.test', 'second@example.test']);
}));

test('invalid or damaged binding records fail closed without inventing an email', () => fixture(({ root, invoke }) => {
  assert.equal(invoke(bind('fixture-job-0001', profileA, 'not-an-email')).ok, false);
  fs.writeFileSync(path.join(root, 'auto_create_account_bindings.jsonl'), '{incomplete');
  assert.equal(invoke(save('fixture-job-0001', profileA)).code, 'account_binding_log_invalid');
  assert.equal(fs.existsSync(path.join(root, 'success_accounts.txt')), false);
}));

test('a failed target write leaves a native pending receipt that a later process can recover', () => fixture(({ root, invoke }) => {
  const jobId = 'fixture-job-0001';
  assert.equal(invoke(bind(jobId, profileA, 'winner@example.test')).ok, true);
  const target = path.join(root, 'success_accounts.txt');
  fs.mkdirSync(target);
  assert.equal(invoke(save(jobId, profileA)).ok, false);
  const pending = fs.readFileSync(path.join(root, 'auto_create_success_pending.jsonl'), 'utf8');
  assert.equal(JSON.parse(pending.trim()).jobId, jobId);
  assert.equal(pending.includes('@'), false);
  fs.rmdirSync(target);
  const result = invoke({ action: 'reconcileAutoCreateSuccessAccounts', requestId: 'f9-success-reconcile-pending' });
  assert.equal(result.ok, true);
  assert.equal(result.reconciledCount, 1);
  assert.equal(fs.readFileSync(target, 'utf8').trim(), 'winner@example.test');
  assert.equal(fs.readFileSync(path.join(root, 'auto_create_success_pending.jsonl'), 'utf8').trim(), '');
}));

test('concurrent profiles append their own emails once without losing or interleaving lines', () => fixture(async ({ root, invoke, invokeAsync }) => {
  const entries = Array.from({ length: 5 }, (_, i) => ({
    jobId: `fixture-job-000${i}`, profileId: String(i + 1).repeat(24), email: `profile${i}@example.test`
  }));
  for (const entry of entries) assert.equal(invoke(bind(entry.jobId, entry.profileId, entry.email)).ok, true);
  const results = await Promise.all(entries.map(entry => invokeAsync(save(entry.jobId, entry.profileId))));
  assert.equal(results.every(result => result.ok), true);
  const lines = fs.readFileSync(path.join(root, 'success_accounts.txt'), 'utf8').trim().split(/\r?\n/).sort();
  assert.deepEqual(lines, entries.map(entry => entry.email).sort());
  assert.equal(fs.readFileSync(path.join(root, 'auto_create_success_pending.jsonl'), 'utf8').trim(), '');
}));
