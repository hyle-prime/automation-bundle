'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');
const { createHarness } = require('./background_f9.test.js');

const executable = process.env.SAF_NATIVE_HOST_EXE;
assert.ok(executable, 'SAF_NATIVE_HOST_EXE must name the compiled test host');
const operatorRoot = process.env.SAF_OPERATOR_ROOT || path.join(os.homedir(), 'Downloads', 'gologin-ui-automation');
const helperSource = fs.readFileSync(path.join(operatorRoot, 'extensions', 'chatgpt-login-helper', 'service_worker.js'), 'utf8');
const start = helperSource.indexOf('async function ensureAutoCreateAccountBinding(');
const end = helperSource.indexOf('\nfunction createLoginInputInteraction(', start);
assert.ok(start >= 0 && end > start);
const helperBlock = helperSource.slice(start, end);

function helperFor(background) {
  const local = {};
  const chrome = {
    runtime: { async sendMessage(extensionId, message) {
      assert.equal(extensionId, 'oeiofggfobphplhofdknonobekddbpgm');
      return background.api.bindAutoCreateAccount(message, { id: 'mkgohmbhiedjbkcaakpmfkpoffonapeb' });
    } },
    storage: { local: { async set(values) { Object.assign(local, values); } } }
  };
  const api = vm.runInNewContext(`const SAF_EXTENSION_ID = 'oeiofggfobphplhofdknonobekddbpgm';
    const AUTO_CREATE_BINDING_KEY = 'gla_auto_create_account_binding_v1';
    let verifiedAutoCreateBinding = '';
    ${helperBlock}\n({ ensureAutoCreateAccountBinding });`, { chrome });
  return { api, local };
}

test('two profile bindings flow from the production helper through the native host into separate success records', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'saf-binding-pipeline-'));
  const host = path.join(root, 'host.exe');
  fs.copyFileSync(executable, host);
  const nativeHandler = (message) => {
    const body = Buffer.from(JSON.stringify(message)), header = Buffer.alloc(4);
    header.writeUInt32LE(body.length);
    const child = spawnSync(host, [], { windowsHide: true, input: Buffer.concat([header, body]) });
    if (child.error) throw child.error;
    assert.equal(child.status, 0, child.stderr.toString());
    return JSON.parse(child.stdout.subarray(4).toString('utf8'));
  };
  const a = createHarness({ nativeHandler }), b = createHarness({ nativeHandler });
  const helperA = helperFor(a), helperB = helperFor(b);
  const bindingA = { profileId: 'a'.repeat(24), jobId: 'fixture-job-0001', email: 'first@example.test' };
  const bindingB = { profileId: 'b'.repeat(24), jobId: 'fixture-job-0002', email: 'second@example.test' };
  const output = path.join(root, 'success_accounts.txt');
  const waitFor = async (expected) => {
    for (let i = 0; i < 100; i++) {
      const text = fs.existsSync(output) ? fs.readFileSync(output, 'utf8') : '';
      if (expected.every(email => text.includes(email))) return text;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error('timed out waiting for fixture success records');
  };
  try {
    assert.equal((await helperA.api.ensureAutoCreateAccountBinding(bindingA, bindingA.jobId)).ok, true);
    assert.equal((await helperB.api.ensureAutoCreateAccountBinding(bindingB, bindingB.jobId)).ok, true);
    a.chrome.tabs.onUpdated.emit(1, { url: 'https://chatgpt.com/payments/success?fixture=1' }, {});
    const first = await waitFor([bindingA.email]);
    assert.equal(first.includes(bindingB.email), false);
    b.chrome.tabs.onUpdated.emit(2, { url: 'https://chatgpt.com/payments/success?fixture=2' }, {});
    const both = await waitFor([bindingA.email, bindingB.email]);
    assert.deepEqual(both.trim().split(/\r?\n/).sort(), [bindingA.email, bindingB.email]);
    assert.equal(JSON.stringify(a.chrome.storage.local.data._safAutoCreateBindingV1).includes('@'), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
