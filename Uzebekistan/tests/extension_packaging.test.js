'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const script = fs.readFileSync(path.join(root, 'build-extension.ps1'), 'utf8');
const assets = JSON.parse(fs.readFileSync(path.join(root, 'extension-assets.json'), 'utf8'));
const windows = { skip: process.platform !== 'win32' };
const digest = data => crypto.createHash('sha256').update(data).digest('hex');

function fixture(t) {
  const temporaryRoot = path.resolve(os.tmpdir());
  const directory = fs.mkdtempSync(path.join(temporaryRoot, 'uz-package-test-'));
  assert.equal(path.dirname(directory), temporaryRoot);
  t.after(() => {
    assert.equal(path.dirname(directory), temporaryRoot);
    assert.ok(path.basename(directory).startsWith('uz-package-test-'));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const source = path.join(directory, 'source');
  fs.mkdirSync(source);
  for (const file of ['build-extension.ps1', 'sync-gologin-extension.ps1', 'extension-assets.json', ...assets]) {
    const target = path.join(source, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(root, file), target);
  }
  return { directory, source, output: path.join(directory, 'browser output'), archive: path.join(directory, 'release.zip') };
}

function build(f) {
  return spawnSync('powershell.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(f.source, 'build-extension.ps1'),
    '-OutputDirectory', f.output, '-ArchivePath', f.archive
  ], { encoding: 'utf8', windowsHide: true, timeout: 45000 });
}

function successful(result) {
  assert.equal(result.status, 0, String(result.error || '') + result.stdout + result.stderr);
}

function inspect(f) {
  const inspector = path.join(f.directory, 'inspect.ps1');
  fs.writeFileSync(inspector, [
    'param([string]$ArchivePath)',
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.IO.Compression',
    'Add-Type -AssemblyName System.IO.Compression.FileSystem',
    '$archive = [IO.Compression.ZipFile]::OpenRead($ArchivePath)',
    'try {',
    '  $hashes = @{}',
    '  foreach ($entry in $archive.Entries) {',
    '    $stream = $entry.Open()',
    '    $hash = [Security.Cryptography.SHA256]::Create()',
    "    try { $hashes[$entry.FullName] = [BitConverter]::ToString($hash.ComputeHash($stream)).Replace('-', '').ToLowerInvariant() }",
    '    finally { $stream.Dispose(); $hash.Dispose() }',
    '  }',
    '  $hashes | ConvertTo-Json',
    '} finally { $archive.Dispose() }'
  ].join('\n'));
  const result = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', inspector, f.archive],
    { encoding: 'utf8', windowsHide: true, timeout: 45000 });
  successful(result);
  return JSON.parse(result.stdout);
}

test('extension ZIP preserves options page and all approved relative paths', windows, t => {
  const f = fixture(t);
  successful(build(f));
  const hashes = inspect(f);
  assert.deepEqual(Object.keys(hashes).sort(), [...assets].sort());
  for (const file of assets) {
    assert.equal(hashes[file], digest(fs.readFileSync(path.join(f.source, file))), file);
    assert.equal(digest(fs.readFileSync(path.join(f.output, file))), hashes[file], file);
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(f.output, 'manifest.json'), 'utf8'));
  assert.equal(manifest.options_ui.page, 'noi-status/index.html');
  assert.ok(hashes[manifest.options_ui.page]);
  for (const child of ['ready.js', 'view.js', 'view.css']) {
    assert.ok(hashes['noi-status/' + child]);
  }
});

test('extension ZIP excludes unrelated stale files and native data from output', windows, t => {
  const f = fixture(t);
  fs.mkdirSync(f.output);
  for (const file of ['private-fixture.txt', 'scratch.sqlite3', 'native-fixture.exe']) {
    fs.writeFileSync(path.join(f.output, file), 'fixture only');
  }
  successful(build(f));
  const hashes = inspect(f);
  assert.deepEqual(Object.keys(hashes).sort(), [...assets].sort());
  assert.equal(fs.readFileSync(path.join(f.output, 'private-fixture.txt'), 'utf8'), 'fixture only');
});

test('missing nested source fails before replacing an existing archive or output', windows, t => {
  const f = fixture(t);
  fs.unlinkSync(path.join(f.source, 'noi-status', 'index.html'));
  fs.writeFileSync(f.archive, 'existing archive fixture');
  fs.mkdirSync(f.output);
  fs.writeFileSync(path.join(f.output, 'manifest.json'), 'existing output fixture');
  const result = build(f);
  assert.notEqual(result.status, 0);
  assert.match(result.stdout + result.stderr, /Missing browser asset: noi-status\/index\.html/);
  assert.equal(fs.readFileSync(f.archive, 'utf8'), 'existing archive fixture');
  assert.equal(fs.readFileSync(path.join(f.output, 'manifest.json'), 'utf8'), 'existing output fixture');
  assert.deepEqual(fs.readdirSync(f.output), ['manifest.json']);
});

test('build rejects a manifest options page omitted from its asset list', windows, t => {
  const f = fixture(t);
  const scriptPath = path.join(f.source, 'build-extension.ps1');
  fs.writeFileSync(path.join(f.source, 'extension-assets.json'), JSON.stringify(assets.filter(file => file !== 'noi-status/index.html')));
  const result = build(f);
  assert.notEqual(result.status, 0);
  assert.match(result.stdout + result.stderr, /Manifest references unpackaged asset: noi-status\/index\.html/);
  assert.equal(fs.existsSync(f.archive), false);
  assert.equal(fs.existsSync(f.output), false);
});

test('rebuilding safely replaces an existing ZIP with current browser files', windows, t => {
  const f = fixture(t);
  successful(build(f));
  fs.appendFileSync(path.join(f.source, 'popup.html'), '\n<!-- package regression fixture -->\n');
  successful(build(f));
  const hashes = inspect(f);
  assert.equal(hashes['popup.html'], digest(fs.readFileSync(path.join(f.source, 'popup.html'))));
  assert.deepEqual(fs.readdirSync(f.directory).filter(name => name.startsWith('.uz-package-')), []);
});

function sync(f, apply) {
  return spawnSync('powershell.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(f.source, 'sync-gologin-extension.ps1'),
    '-UserExtensionsPath', f.targets, ...(apply ? ['-Apply'] : [])
  ], { encoding: 'utf8', windowsHide: true, timeout: 45000 });
}
function syncFixture(t) {
  const f = fixture(t);
  f.output = path.join(f.source, 'build', 'extension');
  f.targets = path.join(f.directory, 'targets');
  fs.mkdirSync(f.targets);
  successful(build(f));
  f.target = path.join(f.targets, 'installed');
  fs.mkdirSync(f.target);
  fs.copyFileSync(path.join(f.output, 'manifest.json'), path.join(f.target, 'manifest.json'));
  return f;
}
test('sync accepts current release, repairs nested assets, preserves unrelated files and verifies repeat', windows, t => {
  const f = syncFixture(t);
  fs.writeFileSync(path.join(f.target, 'profile.local'), 'preserve');
  const first = sync(f, true); successful(first);
  assert.equal(JSON.parse(first.stdout).verified, 1);
  for (const asset of assets) assert.deepEqual(fs.readFileSync(path.join(f.target, asset)), fs.readFileSync(path.join(f.output, asset)));
  assert.equal(fs.readFileSync(path.join(f.target, 'profile.local'), 'utf8'), 'preserve');
  successful(sync(f, true));
  const verify = sync(f, false); successful(verify);
  assert.equal(JSON.parse(verify.stdout).verified, 1);
});
test('sync dry-run reports missing assets without mutation', windows, t => {
  const f = syncFixture(t);
  const result = sync(f, false); successful(result);
  assert.equal(JSON.parse(result.stdout).verified, 0);
  assert.deepEqual(fs.readdirSync(f.target), ['manifest.json']);
});
test('sync rejects incomplete package before changing any target', windows, t => {
  const f = syncFixture(t);
  fs.unlinkSync(path.join(f.output, 'noi-status', 'ready.js'));
  const before = fs.readFileSync(path.join(f.target, 'manifest.json'));
  assert.notEqual(sync(f, true).status, 0);
  assert.deepEqual(fs.readdirSync(f.target), ['manifest.json']);
  assert.deepEqual(fs.readFileSync(path.join(f.target, 'manifest.json')), before);
});
test('sync ignores extension with a different key', windows, t => {
  const f = syncFixture(t);
  const manifest = JSON.parse(fs.readFileSync(path.join(f.target, 'manifest.json')));
  manifest.key = 'different';
  fs.writeFileSync(path.join(f.target, 'manifest.json'), JSON.stringify(manifest));
  const before = fs.readFileSync(path.join(f.target, 'manifest.json'));
  assert.notEqual(sync(f, true).status, 0);
  assert.deepEqual(fs.readdirSync(f.target), ['manifest.json']);
  assert.deepEqual(fs.readFileSync(path.join(f.target, 'manifest.json')), before);
});
