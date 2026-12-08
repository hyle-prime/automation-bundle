'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

process.env.SAF_NATIVE_HOST_EXE ||= path.resolve(__dirname, '..', 'stripe_autofill_native_host.exe');

function fixture(run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'saf-no-generator-'));
  const exe = path.join(root, 'host.exe');
  const queue = path.join(root, 'results.txt');
  const audit = path.join(root, 'attempt_events.jsonl');
  const marker = path.join(root, 'python-was-run');
  fs.copyFileSync(process.env.SAF_NATIVE_HOST_EXE, exe);
  // If an old fallback were invoked it would fail or create this marker.
  fs.writeFileSync(path.join(root, 'UZBEKISTAN.py'),
    'from pathlib import Path\nPath(__file__).with_name("python-was-run").write_text("unexpected")\nraise RuntimeError("generator must not run")\n');
  const invalidAudit = 'invalid-log-used-as-a-sentinel\n';
  fs.writeFileSync(audit, invalidAudit);
  const invoke = action => {
    const body = Buffer.from(JSON.stringify({ action }));
    const header = Buffer.alloc(4); header.writeUInt32LE(body.length);
    const child = spawnSync(exe, [], { input: Buffer.concat([header, body]), windowsHide: true,
      env: { ...process.env, SAF_RESULTS_CARD_FILE: queue, ATTEMPT_EVENTS_FILE: audit } });
    if (child.error) throw child.error;
    assert.equal(child.status, 0);
    assert.equal(child.stdout.length, child.stdout.readUInt32LE(0) + 4);
    const response = JSON.parse(child.stdout.subarray(4).toString('utf8'));
    assert.equal(fs.existsSync(marker), false, 'no Python process may execute');
    assert.equal(fs.readFileSync(audit, 'utf8'), invalidAudit, 'import never modifies or parses the audit log');
    return response;
  };
  try { run({ root, queue, invoke }); }
  finally { fs.rmSync(root, { recursive: true, force: true }); }
}

for (const action of ['consumeNextCard', 'consumeResultsCards']) {
  for (const state of ['missing', 'empty', 'invalid', 'invalid-route']) {
    test(action + ' stops on ' + state + ' queue without Python', () => fixture(({ root, queue, invoke }) => {
      const text = state === 'invalid' ? 'not a card\n'
        : state === 'invalid-route' ? '4242424242424242|12|2030|123|8|55555555\n' : '';
      if (state !== 'missing') fs.writeFileSync(queue, text);
      // An existing model-plan file must not become a replacement card source.
      fs.writeFileSync(path.join(root, 'UZBEKISTAN_card.txt'), '5555555555554444|12|2030|123|8|55555555\n');
      const response = invoke(action);
      assert.equal(response.ok, false);
      assert.match(response.error, /results\.txt.*Import stopped/);
      assert.doesNotMatch(response.error, /UZBEKISTAN\.py|Traceback|python|\bpy\b/);
      if (state === 'invalid' || state === 'invalid-route') assert.equal(fs.readFileSync(queue, 'utf8'), text);
    }));
  }
}

test('queued routed cards are consumed once then import stops', () => fixture(({ queue, invoke }) => {
  fs.writeFileSync(queue, '4242424242424242|12|2030|123|8|42424242\n');
  const first = invoke('consumeNextCard');
  assert.equal(first.ok, true);
  assert.equal(first.source, 'results.txt');
  assert.equal(first.routeLength, 8);
  assert.equal(fs.readFileSync(queue, 'utf8').trim(), '');
  assert.equal(invoke('consumeNextCard').ok, false);
}));

test('plain card remains unassigned even when a model plan exists', () => fixture(({ root, queue, invoke }) => {
  fs.writeFileSync(queue, '4242424242424242|12/30|123\n');
  fs.writeFileSync(path.join(root, 'UZBEKISTAN_card.txt'), '4242424242424242|12|2030|123|8|42424242\n');
  const response = invoke('consumeNextCard');
  assert.equal(response.ok, true);
  assert.equal(response.source, 'results.txt');
  assert.equal(response.routeLength, null);
  assert.equal(response.routePrefix, null);
}));

for (const action of ['consumeNextCard', 'consumeResultsCards']) {
  test(action + ' imports four-field cards without a model plan', () => fixture(({ queue, invoke }) => {
    fs.writeFileSync(queue, '4242424242424242|12|2030|123\n');
    const response = invoke(action);
    assert.equal(response.ok, true);
    assert.equal(response.routeLength, null);
    assert.equal(response.routePrefix, null);
    assert.equal(fs.readFileSync(queue, 'utf8').trim(), '');
  }));
}
