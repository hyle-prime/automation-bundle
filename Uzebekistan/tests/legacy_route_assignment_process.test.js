'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const projectRoot = path.resolve(__dirname, '..');
const executable = process.env.SAF_NATIVE_HOST_EXE
  ? path.resolve(process.env.SAF_NATIVE_HOST_EXE)
  : path.join(projectRoot, 'stripe_autofill_native_host.exe');

function invoke(request, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    });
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
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-route-process-'));
  const resultsFile = path.join(tempRoot, 'results.txt');
  try {
    fs.writeFileSync(resultsFile, '4242424242424242|12|2030|123\n', 'utf8');
    const response = await invoke(
      { action: 'consumeNextCard' },
      { SAF_RESULTS_CARD_FILE: resultsFile }
    );
    assert.equal(response.ok, true);
    assert.equal(response.source, 'results.txt');
    assert.equal(response.routeLength, null);
    assert.equal(response.routePrefix, null);
    assert.equal(response.cardText, '4242424242424242|12/30|123');
    assert.equal(fs.readFileSync(resultsFile, 'utf8').trim(), '');
    console.log('PASS plain results import without a model-plan route through native process');
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
