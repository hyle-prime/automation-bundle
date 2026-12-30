
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn, execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const api = require('../thai-address-client.js');
function area() {
  const data = {};
  return { async get(keys) {
    return Object.fromEntries((keys == null ? Object.keys(data) : Array.isArray(keys) ? keys : [keys])
      .map(key => [key, structuredClone(data[key])]));
  }, async set(values) { Object.assign(data, structuredClone(values)); },
  async remove(keys) { for (const key of Array.isArray(keys) ? keys : [keys]) delete data[key]; } };
}
test('real Windows host interoperates with normalized geo, manual imports and lost ACK recovery',
  { skip: process.platform !== 'win32', timeout: 90000 }, async t => {
  const root = path.resolve(__dirname, '..');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'saf-thai-client-'));
  t.after(() => {
    assert.ok(path.resolve(directory).startsWith(path.resolve(os.tmpdir()) + path.sep));
    assert.ok(path.basename(directory).startsWith('saf-thai-client-'));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const database = path.join(directory, 'addresses.sqlite3');
  execFileSync('python', ['-X', 'utf8', 'gen_thai.py', '--database', database, '--count', '770', '--seed', '101'],
    { cwd: root, timeout: 60000, windowsHide: true });
  const executable = process.env.SAF_NATIVE_HOST_EXE || path.join(root, 'stripe_autofill_native_host.exe');
  const calls = [];
  function send(request) {
    calls.push(request);
    return new Promise((resolve, reject) => {
      const child = spawn(executable, [], { windowsHide: true,
        env: { ...process.env, SAF_THAI_ADDRESS_DB: database }, stdio: ['pipe', 'pipe', 'pipe'] });
      const chunks = [], errors = [];
      child.stdout.on('data', chunk => chunks.push(chunk));
      child.stderr.on('data', chunk => errors.push(chunk));
      child.on('error', reject);
      child.on('close', code => {
        try {
          assert.equal(code, 0, Buffer.concat(errors).toString());
          const data = Buffer.concat(chunks);
          assert.ok(data.length >= 4);
          assert.equal(data.readUInt32LE(0), data.length - 4);
          resolve(JSON.parse(data.subarray(4).toString('utf8')));
        } catch (error) { reject(error); }
      });
      const body = Buffer.from(JSON.stringify(request)), header = Buffer.alloc(4);
      header.writeUInt32LE(body.length); child.stdin.end(Buffer.concat([header, body]));
    });
  }
  const before = await send({ action: 'listThaiProvinces' });
  assert.equal(before.ok, true);
  const province = before.provinces.find(item => item.available >= 5);
  assert.ok(province);
  let lose = false;
  const dependencies = { storage: area(), tabStorage: area(), uuid: randomUUID,
    fetchGeo: async tabId => {
      if (tabId === 2) throw new Error('offline');
      return { success: true, country: tabId === 3 ? 'New Zealand' : 'Thailand',
        country_code: tabId === 3 ? 'NZ' : 'TH', region: province.nameEn };
    },
    send: async request => {
      const response = await send(request);
      if (lose && request.action === 'consumeThaiAddress') { lose = false; throw new Error('ACK lost'); }
      return response;
    }
  };
  const client = api.create(dependencies);
  const tabs = await Promise.all([1, 2, 3].map(id => client.prepareTab(id, 'run-' + id)));
  assert.equal(tabs[0].provinceCode, province.code);
  assert.equal(tabs[0].resolvedMode, 'matched');
  assert.equal(tabs[1].resolvedMode, 'any');
  assert.equal(tabs[2].resolvedMode, 'any');
  lose = true;
  await assert.rejects(client.importProvince(province.nameEn), /ACK lost/);
  const restarted = api.create(dependencies);
  const manual = await restarted.importProvince(province.nameEn);
  assert.equal(manual.provinceCode, province.code);
  const requests = calls.filter(item => item.action === 'consumeThaiAddress');
  assert.equal(requests.at(-1).requestId, requests.at(-2).requestId);
  await restarted.finishManualImport(manual);
  const fresh = await restarted.importProvince(province.nameEn);
  assert.equal(new Set([...tabs, manual, fresh].map(item => item.recordId)).size, 5);
  const after = await send({ action: 'listThaiProvinces' });
  const total = result => result.provinces.reduce((sum, item) => sum + item.available, 0);
  assert.equal(total(before) - total(after), 5);
});
