(() => {
  'use strict';
  if (location.origin !== 'https://chatgpt.com' || window !== window.top) return;
  const key = '__SAF_CHATGPT_REGION_V1__';
  if (Object.hasOwn(window, key)) return;
  const originalFetch = window.fetch;
  let latest = 0;
  let active = true;
  let snapshot = { state: 'waiting' };
  const text = (value, max) => typeof value === 'string' && value.length <= max
    && !/[\u0000-\u001f\u007f]/.test(value) ? value.trim() : '';
  function matches(input) {
    const url = new URL(input, document.baseURI);
    return url.origin === 'https://chatgpt.com' && url.pathname === '/backend-api/me';
  }
  // Only a reduced, document-local snapshot is exposed. Never retain auth/account fields.
  Object.defineProperty(window, key, { value: Object.freeze({ read: () => ({ ...snapshot }) }) });
  window.addEventListener('pagehide', () => {
    active = false;
    latest++;
    snapshot = { state: 'changed' };
  });
  window.addEventListener('pageshow', event => {
    if (!event.persisted) return;
    active = true;
    latest++;
    snapshot = { state: 'waiting' };
  });
  async function read(response, id) {
    if (!active || id !== latest) return;
    if (!matches(response.url) || response.redirected || response.status !== 200) {
      snapshot = { state: [401, 403].includes(response.status) ? 'signin' : 'failed' };
      return;
    }
    const data = await response.clone().json();
    if (!active || id !== latest) return;
    const country = text(data?.country, 4);
    const region = text(data?.region, 120);
    const rawCode = data?.region_code;
    const region_code = text(Number.isSafeInteger(rawCode) ? String(rawCode) : rawCode, 16);
    snapshot = /^[a-z]{2}$/i.test(country) && region
      ? { state: 'ready', country, region, region_code }
      : { state: 'missing' };
  }
  window.fetch = function fetch(input, init) {
    const pending = Reflect.apply(originalFetch, this, arguments);
    // Return the exact original promise and leave the request and response body intact.
    try {
      const request = input instanceof Request;
      const source = request ? input.url : input instanceof URL ? input.href : input;
      if (!active || typeof source !== 'string' || !matches(source)) return pending;
      const method = init?.method ?? (request ? input.method : 'GET');
      if (typeof method !== 'string' || method.toUpperCase() !== 'GET') return pending;
      const id = ++latest;
      snapshot = { state: 'loading' };
      pending.then(response => read(response, id)).catch(() => {
        if (active && id === latest) snapshot = { state: 'failed' };
      });
    } catch (_) { /* Observation cannot change page behavior. */ }
    return pending;
  };
})();
