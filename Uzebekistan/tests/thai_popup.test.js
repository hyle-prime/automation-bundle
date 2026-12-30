
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require.resolve('../popup.js'), 'utf8');
const functions = source.slice(source.indexOf('async function refreshThaiProvinces'), source.indexOf('async function importResultsCards'));
function fixture(options = {}) {
  const elements = new Map(), calls = [], saved = { _safThaiProvinceV1: 'Bangkok' };
  const select = { value: '', options: [], replaceChildren(...items) { this.options = items; },
    add(item) { this.options.push(item); } };
  elements.set('thaiProvince', select);
  const $ = key => {
    if (!elements.has(key)) elements.set(key, { value: '', textContent: '', disabled: false });
    return elements.get(key);
  };
  const context = { $, Option: function(text, value) { this.text = text; this.value = value; },
    chrome: { storage: { local: { get: async () => saved, set: async data => Object.assign(saved, data) } },
      runtime: { sendMessage: async request => {
        calls.push(request);
        if (request.action === 'SAF_LIST_THAI_PROVINCES') return options.error
          ? { ok: false, error: 'database missing' }
          : { ok: true, provinces: [{ nameEn: 'Bangkok', nameTh: 'กรุงเทพมหานคร', available: 0 },
              { nameEn: 'Chiang Mai', nameTh: 'เชียงใหม่', available: 8 }] };
        return { ok: true, country: 'Thailand', billingText: 'allocated', text: 'Imported' };
      } } },
    saveState: async () => { if (options.changeDuringSave) select.value = 'Chiang Mai'; },
    getConfigFromForm: () => ({}), setStatus: () => {}, addLog: () => {}, appendStatusHistory: async () => {}
  };
  vm.createContext(context); vm.runInContext(functions, context);
  return { context, select, calls, $, saved };
}
test('popup displays exhausted provinces and restores the saved selection without allocating', async () => {
  const f = fixture(); await f.context.refreshThaiProvinces();
  assert.equal(f.select.options.length, 3);
  assert.equal(f.select.value, 'Bangkok');
  assert.match(f.select.options[1].text, /còn 0/);
  assert.match(f.$('thaiProvinceStatus').textContent, /2 tỉnh.*8 bộ/);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].action, 'SAF_LIST_THAI_PROVINCES');
});
test('popup reports missing SQLite catalog without trying legacy consumption', async () => {
  const f = fixture({ error: true }); await f.context.refreshThaiProvinces();
  assert.equal(f.$('thaiProvinceStatus').textContent, 'database missing');
  assert.equal(f.calls.length, 1);
});
test('popup binds the selected province before asynchronous saves', async () => {
  const f = fixture({ changeDuringSave: true }); f.select.value = 'Bangkok';
  await f.context.importUzbekistanData();
  assert.equal(f.calls.find(item => item.action === 'SAF_IMPORT_DATA').province, 'Bangkok');
  assert.equal(f.$('billingText').value, 'allocated');
  assert.equal(f.$('btnImport').disabled, false);
});
