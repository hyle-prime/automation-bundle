(() => {
  'use strict';
  const PREFIX = '_safThaiAllocationV1:';
  const TAB_PREFIX = '_safThaiTabV1:';
  const PROFILE = '_safThaiProfileV1';
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  function create({ storage, tabStorage, send, fetchGeo, requireGeo = false, onProgress = () => {}, uuid = () => crypto.randomUUID() }) {
    const queues = new Map();
    let profilePromise;
    function reportProgress(event) {
      // Presentation must never block allocation, including a lost UI acknowledgement.
      try { Promise.resolve(onProgress(event)).catch(() => {}); } catch (_) {}
    }
    function serialize(tabId, task) {
      if (!Number.isInteger(tabId) || tabId <= 0) return Promise.reject(new Error('Billing tab is required.'));
      return enqueue(tabId, task);
    }
    function enqueue(key, task) {
      const previous = queues.get(key) || Promise.resolve();
      const next = previous.catch(() => {}).then(task);
      queues.set(key, next);
      next.finally(() => { if (queues.get(key) === next) queues.delete(key); }).catch(() => {});
      return next;
    }
    async function profile() {
      if (!profilePromise) profilePromise = (async () => {
        const data = await storage.get(PROFILE);
        const id = data[PROFILE] || uuid();
        if (!UUID.test(id)) throw new Error('Invalid billing profile identity.');
        if (!data[PROFILE]) await storage.set({ [PROFILE]: id });
        return id;
      })().catch(error => { profilePromise = null; throw error; });
      return profilePromise;
    }
    function checkGeo(data) {
      if (data?.success !== true || typeof data.country !== 'string' || !data.country.trim()
          || typeof data.country_code !== 'string' || !/^[A-Z]{2}$/.test(data.country_code)
          || typeof data.region !== 'string' || !data.region.trim() || data.region.length > 160)
        return { selectionMode: 'any', country: '', countryCode: '', region: '' };
      return { selectionMode: 'geo', country: data.country.trim(),
        countryCode: data.country_code, region: data.region.trim() };
    }
    async function allocate(key, geo, tabId) {
      const stored = await storage.get(key);
      let operation = stored[key];
      if (!operation) {
        operation = { tabId, request: {
          action: 'consumeThaiAddress', requestId: uuid(), profileKey: await profile(), ...geo
        } };
        // Save the exact request before sending any native message.
        await storage.set({ [key]: operation });
      }
      const request = operation.request;
      if (operation.tabId !== tabId || !UUID.test(request?.requestId) || !UUID.test(request?.profileKey)
          || !['geo', 'any'].includes(request.selectionMode) || typeof request.region !== 'string')
        throw new Error('Saved allocation identity is invalid. Preserve storage for recovery.');
      if (operation.result) return operation.result;
      let timer;
      let response;
      try {
        response = await Promise.race([send(request), new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Native host timeout. Thử lại để nhận đúng bộ đã cấp.')), 35000);
        })]);
      } finally { clearTimeout(timer); }
      if (!response?.ok) throw new Error(response?.error || 'Native host chưa xác nhận cấp dữ liệu.');
      const lines = String(response.billingText || '').split('\n');
      if (response.requestId !== request.requestId || response.profileKey !== request.profileKey
          || response.requestedCountry !== request.country || response.requestedCountryCode !== request.countryCode
          || response.requestedRegion !== request.region || response.selectionMode !== request.selectionMode
          || response.country !== 'Thailand' || response.countryCode !== 'TH'
          || !/^[0-9]{2}$/.test(response.provinceCode || '')
          || !response.recordId || lines.length !== 6 || lines[1] !== response.provinceTh)
        throw new Error('Native response does not match the saved country/region request.');
      await storage.set({ [key]: { ...operation, result: response } });
      return response;
    }
    async function binding(tabId) {
      return (await tabStorage.get(TAB_PREFIX + tabId))[TAB_PREFIX + tabId] || null;
    }
    async function prepare(tabId, runId) {
      if (!/^[a-zA-Z0-9_.:-]{1,140}$/.test(String(runId || ''))) throw new Error('Invalid checkout run.');
      const previous = await binding(tabId);
      if (previous?.runId === runId && previous.phase === 'ready') return previous.result;
      // Recover an ambiguous native allocation on this tab before requesting a new one.
      let current = previous?.phase === 'pending' ? { ...previous, runId } : null;
      if (!current) {
        // Block readers of the previous allocation while this activation resolves its location.
        await tabStorage.set({ [TAB_PREFIX + tabId]: { runId, phase: 'locating' } });
        let geo;
        try { geo = checkGeo(await fetchGeo(tabId)); }
        catch (error) { if (requireGeo) throw error; geo = checkGeo(null); }
        if (requireGeo && geo.selectionMode !== 'geo')
          throw new Error('ChatGPT chưa cung cấp đủ country/region. Tải lại tab rồi thử Ctrl+Shift+F8. Chưa cấp địa chỉ.');
        // Keep the historical key namespace so saved allocation receipts remain recoverable.
        current = { runId, geo, phase: 'pending', key: PREFIX + 'ctrl8:' + runId + ':' + tabId };
        await tabStorage.set({ [TAB_PREFIX + tabId]: current });
        reportProgress({ tabId, runId, stage: 'geo', geo: { ...geo } });
      }
      const result = await allocate(current.key, current.geo, tabId);
      await tabStorage.set({ [TAB_PREFIX + tabId]: { ...current, phase: 'ready', result } });
      reportProgress({ tabId, runId, stage: 'address', geo: { ...current.geo }, result: {
        country: result.country, region: result.region,
        recordId: result.recordId, resolvedMode: result.resolvedMode
      } });
      return result;
    }
    async function next(tabId, sessionId, index) {
      const current = await binding(tabId);
      if (!current) return null;
      if (current.phase !== 'ready') throw new Error('Ctrl+Shift+F8 chưa hoàn tất cấp dữ liệu cho tab.');
      if (!/^[a-zA-Z0-9_.:-]{1,140}$/.test(String(sessionId || ''))
          || !Number.isInteger(index) || index < 0 || index > 100000)
        throw new Error('Billing session and step are required for idempotent allocation.');
      return allocate(PREFIX + 'next:' + sessionId + ':' + tabId + ':' + index, current.geo, tabId);
    }
    return {
      importProvince: region => enqueue('manual', async () => {
        region = String(region || '').trim();
        if (region.length > 160 || /[\u0000-\u001f]/.test(region))
          throw new Error('Invalid province.');
        const key = PREFIX + 'manual:' + region;
        if (region && !(await storage.get(key))[key]) {
          const catalog = await send({ action: 'listThaiProvinces' });
          if (!catalog?.ok) throw new Error(catalog?.error || 'Không đọc được danh sách tỉnh.');
          if (!catalog.provinces?.some(province => province.nameEn === region))
            throw new Error('Tỉnh đã chọn không có trong kho.');
        }
        const geo = checkGeo(region
          ? { success: true, country: 'Thailand', country_code: 'TH', region }
          : null);
        return { ...await allocate(key, geo, null), manualRequestKey: key };
      }),
      finishManualImport: result => enqueue('manual', async () => {
        const key = result?.manualRequestKey;
        if (!key?.startsWith(PREFIX + 'manual:')) return;
        const operation = (await storage.get(key))[key];
        if (operation?.result?.requestId === result.requestId) await storage.remove(key);
      }),
      prepareTab: (tabId, runId) => serialize(tabId, () => prepare(tabId, runId)),
      initialForTab: async tabId => {
        const current = await binding(tabId);
        if (!current) return null;
        if (current.phase !== 'ready') throw new Error('Tab chưa có bộ địa chỉ được xác nhận.');
        return current.result;
      },
      nextForTab: (tabId, sessionId, index) => serialize(tabId, () => next(tabId, sessionId, index)),
      forgetTab: tabId => serialize(tabId, async () => {
        await tabStorage.remove(TAB_PREFIX + tabId);
        const saved = await storage.get(null);
        const keys = Object.keys(saved).filter(key => key.startsWith(PREFIX) && saved[key]?.tabId === tabId);
        if (keys.length) await storage.remove(keys);
      })
    };
  }
  // Serialized by chrome.scripting into this tab's MAIN world. No network request.
  async function readChatgptRegionFromDocument(waitMs) {
    if (location.origin !== 'https://chatgpt.com' || window !== window.top)
      return { state: 'outside' };
    const observer = window.__SAF_CHATGPT_REGION_V1__;
    if (typeof observer?.read !== 'function') return { state: 'unavailable' };
    const deadline = Date.now() + waitMs;
    for (;;) {
      const value = observer.read();
      if (!['waiting', 'loading'].includes(value?.state) || Date.now() >= deadline) return value;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
  async function fetchChatgptLocation(tabId, browser = chrome) {
    if (!Number.isInteger(tabId) || tabId <= 0) throw new Error('Billing tab is required.');
    let timer;
    try {
      const results = await Promise.race([browser.scripting.executeScript({
        target: { tabId, frameIds: [0] }, world: 'MAIN',
        func: readChatgptRegionFromDocument, args: [8000]
      }), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Hết thời gian đọc vùng ChatGPT. Chưa cấp địa chỉ.')), 10000);
      })]);
      const data = results?.find(item => item.frameId === 0)?.result;
      if (data?.state !== 'ready')
        throw new Error('Chưa đọc được vùng ChatGPT (' + String(data?.state || 'unavailable').slice(0, 24)
          + '). Đăng nhập và tải lại chính tab ChatGPT/checkout rồi thử Ctrl+Shift+F8. Chưa cấp địa chỉ.');
      const code = typeof data.country === 'string' ? data.country.trim().toUpperCase() : '';
      const region = typeof data.region === 'string' ? data.region.trim() : '';
      const country = /^[A-Z]{2}$/.test(code)
        ? new Intl.DisplayNames(['en'], { type: 'region', fallback: 'none' }).of(code) : '';
      if (!country || !region || region.length > 120 || /[\u0000-\u001f\u007f]/.test(region))
        throw new Error('Country/region ChatGPT không hợp lệ. Chưa cấp địa chỉ.');
      return { success: true, country, country_code: code, region };
    } finally { clearTimeout(timer); }
  }
  const api = { create, fetchChatgptLocation, readChatgptRegionFromDocument, PREFIX, TAB_PREFIX, PROFILE };
  globalThis.__SAF_THAI_ADDRESS_CLIENT__ = api;
  if (typeof module !== 'undefined') module.exports = api;
})();
