'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const api = require('../thai-address-client.js');
function area(initial = {}) {
  const data = structuredClone(initial);
  return { data, async get(keys) {
    return Object.fromEntries((keys == null ? Object.keys(data) : Array.isArray(keys) ? keys : [keys]).map(key => [key, structuredClone(data[key])]));
  }, async set(value) { Object.assign(data, structuredClone(value)); },
  async remove(key) { for (const item of Array.isArray(key) ? key : [key]) delete data[item]; } };
}
function fixture(options = {}) {
  const storage = options.storage || area();
  const tabStorage = options.tabStorage || area();
  const requests = [], geos = [], records = new Map();
  let lost = options.loseAck === true, count = 0;
  const geo = { success: true, country: 'Thailand', country_code: 'TH', region: 'Bangkok' };
  const dependencies = { storage, tabStorage, uuid: randomUUID,
    fetchGeo: async tabId => { geos.push(tabId); if (options.geoError) throw new Error('network'); return options.geo || geo; },
    send: async request => {
      if (request.action === 'listThaiProvinces')
        return { ok: true, provinces: [{ code: '10', nameEn: 'Bangkok', nameTh: 'กรุงเทพมหานคร', available: 10 }] };
      requests.push(structuredClone(request));
      let result = records.get(request.requestId);
      if (!result) {
        count++;
        const fallback = request.selectionMode === 'any' || request.region === 'unknown';
        result = { ok: true, requestId: request.requestId, profileKey: request.profileKey,
          requestedCountry: request.country, requestedCountryCode: request.countryCode,
          requestedRegion: request.region, selectionMode: request.selectionMode,
          country: 'Thailand', countryCode: 'TH', region: 'Bangkok', provinceCode: '10',
          provinceTh: 'กรุงเทพมหานคร', addressId: count, recordId: 'record-' + count,
          billingText: 'Name ' + count + '\nกรุงเทพมหานคร\nDistrict\nRoad ' + count + '\nSubdistrict\n10100',
          resolvedMode: fallback ? 'any' : 'matched' };
        records.set(request.requestId, result);
      }
      if (lost) { lost = false; throw new Error('ack lost'); }
      return options.tamper ? { ...result, requestedRegion: 'wrong' } : structuredClone(result);
    }
  };
  return { storage, tabStorage, requests, geos, records, dependencies,
    client: api.create(dependencies), count: () => count };
}
test('each tab gets its own allocation and its own location lookup', async () => {
  const f = fixture();
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) => f.client.prepareTab(i + 1, 'run-' + i)));
  assert.equal(new Set(results.map(r => r.recordId)).size, 20);
  assert.equal(f.geos.length, 20);
  assert.equal(new Set(f.requests.map(r => r.profileKey)).size, 1);
  assert.equal(f.count(), 20);
});
test('duplicate activation for one tab/run is idempotent', async () => {
  const f = fixture();
  const results = await Promise.all(Array.from({ length: 10 }, () => f.client.prepareTab(1, 'same-run')));
  assert.equal(new Set(results.map(r => r.recordId)).size, 1);
  assert.equal(f.geos.length, 1);
});
test('same tab with a new completed activation gets a fresh record', async () => {
  const f = fixture();
  const one = await f.client.prepareTab(1, 'one');
  const two = await f.client.prepareTab(1, 'two');
  assert.notEqual(one.recordId, two.recordId);
  assert.equal(f.geos.length, 2);
});
test('native commit followed by lost ACK recovers same request after worker restart', async () => {
  const f = fixture({ loseAck: true });
  await assert.rejects(f.client.prepareTab(1, 'one'), /ack lost/);
  const restarted = api.create(f.dependencies);
  const result = await restarted.prepareTab(1, 'retry');
  assert.equal(result.recordId, 'record-1');
  assert.equal(f.count(), 1);
  assert.equal(f.requests[0].requestId, f.requests[1].requestId);
  assert.equal(f.geos.length, 1);
});
test('storage failure before sending cannot allocate', async () => {
  const f = fixture();
  f.storage.set = async () => { throw new Error('disk'); };
  await assert.rejects(f.client.prepareTab(1, 'one'), /disk/);
  assert.equal(f.requests.length, 0);
});
test('storage failure after native commit preserves UUID for replay', async () => {
  const f = fixture();
  const set = f.storage.set.bind(f.storage);
  let fail = true;
  f.storage.set = async value => {
    if (fail && Object.values(value).some(item => item?.result)) { fail = false; throw new Error('receipt write'); }
    await set(value);
  };
  await assert.rejects(f.client.prepareTab(1, 'one'), /receipt write/);
  assert.equal((await api.create(f.dependencies).prepareTab(1, 'one')).recordId, 'record-1');
  assert.equal(f.count(), 1);
});
test('network error selects any remaining record', async () => {
  const f = fixture({ geoError: true });
  assert.equal((await f.client.prepareTab(1, 'one')).resolvedMode, 'any');
  assert.equal(f.requests[0].selectionMode, 'any');
});
test('API unsuccessful or missing region selects any record', async () => {
  for (const geo of [{ success: false }, { success: true, country: 'Thailand', country_code: 'TH' }]) {
    const f = fixture({ geo });
    assert.equal((await f.client.prepareTab(1, 'one')).resolvedMode, 'any');
  }
});
test('unmapped region is sent to native resolver for fallback', async () => {
  const f = fixture({ geo: { success: true, country: 'Thailand', country_code: 'TH', region: 'unknown' } });
  assert.equal((await f.client.prepareTab(1, 'one')).resolvedMode, 'any');
  assert.equal(f.requests[0].region, 'unknown');
});
test('next billing is distinct across tabs, stable on same step replay, and pinned to initial region', async () => {
  const f = fixture();
  await Promise.all([f.client.prepareTab(1, 'one'), f.client.prepareTab(2, 'two')]);
  const a = await f.client.nextForTab(1, 'shared-session', 1);
  const b = await f.client.nextForTab(2, 'shared-session', 1);
  assert.notEqual(a.recordId, b.recordId);
  assert.equal((await f.client.nextForTab(1, 'shared-session', 1)).recordId, a.recordId);
  assert.equal(f.geos.length, 2);
  assert.equal(f.requests.at(-1).region, 'Bangkok');
});
test('response from another request/location is rejected and pending request survives', async () => {
  const f = fixture({ tamper: true });
  await assert.rejects(f.client.prepareTab(1, 'one'), /does not match/);
  assert.equal(f.tabStorage.data[api.TAB_PREFIX + 1].phase, 'pending');
});
test('tab removal and browser-session reset never reuse a former tab assignment', async () => {
  const f = fixture();
  const first = await f.client.prepareTab(1, 'one');
  await f.client.forgetTab(1);
  assert.equal(await f.client.initialForTab(1), null);
  const next = await f.client.prepareTab(1, 'new-tab');
  assert.notEqual(first.recordId, next.recordId);
});
test('ChatGPT location reads only the requested top frame in MAIN world', async () => {
  let seen;
  const result = await api.fetchChatgptLocation(27, { scripting: { async executeScript(details) {
    seen = details;
    return [{ frameId: 1, result: { state: 'ready', country: 'US', region: 'Wrong frame' } },
      { frameId: 0, result: { state: 'ready', country: 'th', region: ' Bangkok ', region_code: '10' } }];
  } } });
  assert.deepEqual(result, { success: true, country: 'Thailand', country_code: 'TH', region: 'Bangkok' });
  assert.deepEqual(seen.target, { tabId: 27, frameIds: [0] });
  assert.equal(seen.world, 'MAIN');
  assert.equal(seen.func.name, 'readChatgptRegionFromDocument');
  assert.equal(api.fetchIpLocation, undefined);
});

test('strict location failure never sends a new native allocation or exposes the previous address', async () => {
  const f = fixture();
  await f.client.prepareTab(1, 'previous');
  const strict = api.create({ ...f.dependencies, requireGeo: true, fetchGeo: async () => { throw new Error('missing ChatGPT'); } });
  await assert.rejects(strict.prepareTab(1, 'new'), /missing ChatGPT/);
  assert.equal(f.count(), 1);
  await assert.rejects(strict.initialForTab(1), /chưa có/);
  for (const geo of [null, {}, { success: true, country: 'Thailand', country_code: 'TH' }]) {
    const client = api.create({ ...f.dependencies, requireGeo: true, fetchGeo: async () => geo });
    await assert.rejects(client.prepareTab(2, 'missing'), /country\/region/);
    assert.equal(f.count(), 1);
  }
});

test('strict client still recovers a pending receipt without needing a new location', async () => {
  const f = fixture({ loseAck: true });
  await assert.rejects(f.client.prepareTab(1, 'old-source'), /ack lost/);
  const strict = api.create({ ...f.dependencies, requireGeo: true, fetchGeo: async () => { throw new Error('must not read again'); } });
  assert.equal((await strict.prepareTab(1, 'retry')).recordId, 'record-1');
  assert.equal(f.count(), 1);
  assert.equal(f.requests[0].requestId, f.requests[1].requestId);
});

test('manual import is durable until settings persistence is acknowledged', async () => {
  const f = fixture();
  const first = await f.client.importProvince('Bangkok');
  const restarted = api.create(f.dependencies);
  assert.equal((await restarted.importProvince('Bangkok')).recordId, first.recordId);
  assert.equal(f.count(), 1);
  await restarted.finishManualImport(first);
  assert.notEqual((await restarted.importProvince('Bangkok')).recordId, first.recordId);
  assert.equal(f.count(), 2);
});
test('manual import recovers lost native ACK without consuming another row', async () => {
  const f = fixture({ loseAck: true });
  await assert.rejects(f.client.importProvince('Bangkok'), /ack lost/);
  const result = await api.create(f.dependencies).importProvince('Bangkok');
  assert.equal(result.recordId, 'record-1');
  assert.equal(f.count(), 1);
});
test('manual province validation rejects unknown selection before allocating', async () => {
  const f = fixture();
  await assert.rejects(f.client.importProvince('unknown'), /không có/);
  assert.equal(f.count(), 0);
  assert.equal((await f.client.importProvince('')).resolvedMode, 'any');
});
test('manual acknowledgement does not clear another allocation or a tab binding', async () => {
  const f = fixture();
  const tab = await f.client.prepareTab(1, 'tab-run');
  const manual = await f.client.importProvince('Bangkok');
  await f.client.finishManualImport({ ...manual, requestId: randomUUID() });
  assert.equal((await f.client.importProvince('Bangkok')).recordId, manual.recordId);
  await f.client.finishManualImport(manual);
  assert.equal((await f.client.initialForTab(1)).recordId, tab.recordId);
});

test('a fresh activation fences the previous address while geolocation is pending', async () => {
  const f = fixture();
  const previous = await f.client.prepareTab(1, 'previous-run');
  let release, entered;
  const gate = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  const client = api.create({ ...f.dependencies, fetchGeo: async () => { entered(); return gate; } });
  const pending = client.prepareTab(1, 'new-run');
  await started;
  await assert.rejects(client.initialForTab(1), /chưa có/);
  release({ success: true, country: 'Thailand', country_code: 'TH', region: 'Bangkok' });
  const current = await pending;
  assert.notEqual(current.recordId, previous.recordId);
  assert.equal((await client.initialForTab(1)).recordId, current.recordId);
});
