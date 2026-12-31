'use strict';
// Node.js 24 x64 on Windows. Use the installed system tar and a fresh, local extraction directory.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const assert = require('node:assert/strict');

const pin = 'b1ebee7b030159a81ea858bad313aa8f162f13140a8ff16769c5f3569e8a5f37';
const archive = path.join(__dirname, 'Noi-Target.zip');
const digest = data => createHash('sha256').update(data).digest('hex');
function main() {
  assert(process.platform === 'win32' && process.arch === 'x64' && Number(process.versions.node.split('.')[0]) >= 22, 'Use Node.js 24 LTS x64 on Windows');
  const [mode = '--check', folder, ...more] = process.argv.slice(2);
  const install = mode === '--install';
  if (more.length || (install ? !folder || !/^(?:[a-z]:\\|\\\\[^\\]+\\[^\\]+)/i.test(folder) :
      folder !== undefined || !['--check', '--verify', '--check-package'].includes(mode))) {
    throw new Error('Usage: node cai-noi.cjs [--check | --verify | --check-package | --install "<private exchange folder>"]');
  }
  const bytes = fs.readFileSync(archive);
  assert.equal(digest(bytes), pin, 'Incorrect Noi-Target.zip SHA256');
  assert.equal(fs.readFileSync(path.join(__dirname, 'Noi-SHA256.txt'), 'utf8').trim(), pin + '  Noi-Target.zip');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'Noi-Target-'));
  const zip = path.join(work, 'Noi-Target.zip');
  fs.writeFileSync(zip, bytes, { flag: 'wx' });
  const result = spawnSync('C:\\Windows\\System32\\tar.exe', ['-xf', zip, '-C', work], { stdio: 'inherit', windowsHide: true });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, 'Extraction failed');
  const dir = path.join(work, 'Noi-Target');
  const list = fs.readFileSync(path.join(dir, 'SHA256SUMS.txt'), 'utf8').trim().split(/\r?\n/);
  const names = ['SHA256SUMS.txt'];
  for (const line of list) {
    const match = /^([0-9a-f]{64})  ([A-Za-z0-9_-]+\.[A-Za-z0-9]+)$/.exec(line);
    assert(match && !names.includes(match[2]), 'Invalid file manifest');
    const file = path.join(dir, match[2]);
    assert(fs.lstatSync(file).isFile() && digest(fs.readFileSync(file)) === match[1], 'File check failed: ' + match[2]);
    names.push(match[2]);
  }
  assert.equal(names.length, 12);
  assert.deepEqual(fs.readdirSync(dir).sort(), names.sort());
  console.log('PACKAGE_OK', pin);
  if (mode === '--check-package') return 0;
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  delete env.NODE_PATH;
  delete env.NOI_FOLDER;
  if (install) env.NOI_FOLDER = folder;
  const args = [path.join(dir, 'setup.mjs')];
  if (!install) args.push(mode);
  const child = spawnSync('C:\\Program Files\\nodejs\\node.exe', args, { cwd: dir, stdio: 'inherit', env });
  if (child.error) throw child.error;
  return child.status ?? 1;
}
try { process.exitCode = main(); }
catch (err) { console.error('STOP', err.message); process.exitCode = 1; }