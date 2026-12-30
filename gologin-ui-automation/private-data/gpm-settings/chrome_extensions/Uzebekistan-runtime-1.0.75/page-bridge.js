(() => {
  if (window.__stripeAutoFillPageBridgeLoaded) return;
  window.__stripeAutoFillPageBridgeLoaded = true;

  const origConsoleError = console.error.bind(console);
  const origFetch = window.fetch ? window.fetch.bind(window) : null;
  const origXhrOpen = XMLHttpRequest.prototype.open;
  const origXhrSend = XMLHttpRequest.prototype.send;

  let activeSubmitToken = 0;

  function sanitizeText(value) {
    return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, 400);
  }

  function trimUrl(url) {
    try {
      const parsed = new URL(String(url || ''), window.location.href);
      return `${parsed.origin}${parsed.pathname}`;
    } catch (e) {
      return sanitizeText(String(url || '').split('?')[0]);
    }
  }

  function post(event, payload = {}, submitToken = activeSubmitToken) {
    window.postMessage({
      source: 'SAF_PAGE_BRIDGE',
      event,
      token: submitToken,
      payload
    }, '*');
  }

  function normalizeErrorObject(value) {
    if (!value || typeof value !== 'object') return null;

    const err = value.error && typeof value.error === 'object' ? value.error : value;
    const declineCode =
      err.decline_code ||
      err.declineCode ||
      err.paymentFailed?.decline_code ||
      err.paymentFailed?.declineCode ||
      '';

    const normalized = {
      message: sanitizeText(err.message || ''),
      code: sanitizeText(err.code || ''),
      declineCode: sanitizeText(declineCode || ''),
      type: sanitizeText(err.type || '')
    };

    return Object.values(normalized).some(Boolean) ? normalized : null;
  }

  function tryParseJson(text) {
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch (e) {
      return null;
    }
  }

  function extractErrorFromArgs(args) {
    for (const arg of args) {
      if (typeof arg === 'object' && arg !== null) {
        const normalized = normalizeErrorObject(arg);
        if (normalized) return normalized;
      }

      if (typeof arg === 'string') {
        const parsed = tryParseJson(arg);
        const normalized = normalizeErrorObject(parsed);
        if (normalized) return normalized;
      }
    }

    return null;
  }

  function summarizeRequestError(url, status, bodyText) {
    const parsed = tryParseJson(bodyText);
    const normalized = normalizeErrorObject(parsed);

    return {
      url: trimUrl(url),
      status: Number(status) || 0,
      error: normalized,
      paymentStatus: extractConfirmedPaymentStatus(parsed),
      body: normalized ? '' : sanitizeText(bodyText || '')
    };
  }

  function extractConfirmedPaymentStatus(value, depth = 0) {
    if (!value || typeof value !== 'object' || depth > 6) return '';
    const accepted = new Set(['succeeded', 'paid', 'complete', 'completed', 'active']);
    const directKeys = ['payment_status', 'paymentStatus', 'status'];
    for (const key of directKeys) {
      const normalized = String(value[key] || '').trim().toLowerCase();
      if (accepted.has(normalized)) return normalized;
    }
    for (const child of Object.values(value)) {
      const found = extractConfirmedPaymentStatus(child, depth + 1);
      if (found) return found;
    }
    return '';
  }

  function shouldTrackRequest(url, status) {
    const normalizedUrl = String(url || '').toLowerCase();
    if (normalizedUrl.includes('/v1/payment_pages/') && normalizedUrl.includes('/confirm')) return true;
    if (normalizedUrl.includes('hcaptcha.com') && Number(status) >= 400) return true;
    return false;
  }

  console.error = function(...args) {
    try {
      const joined = args.map((arg) => sanitizeText(
        typeof arg === 'string' ? arg : (() => {
          try { return JSON.stringify(arg); } catch (e) { return String(arg); }
        })()
      )).join(' | ');

      if (joined.toLowerCase().includes('failed to process stripe checkout')) {
        post('console_error', {
          text: joined,
          error: extractErrorFromArgs(args)
        });
      }
    } catch (e) {}

    return origConsoleError(...args);
  };

  if (origFetch) {
    window.fetch = async (...args) => {
      const input = args[0];
      const init = args[1] || {};
      const url = typeof input === 'string' ? input : input?.url || '';
      const method = String(init.method || input?.method || 'GET').toUpperCase();
      const requestSubmitToken = activeSubmitToken;

      const response = await origFetch(...args);

      try {
        if (shouldTrackRequest(url, response.status)) {
          let bodyText = '';
          try {
            bodyText = await response.clone().text();
          } catch (e) {}

          post('request_result', {
            url: trimUrl(url),
            method,
            status: response.status,
            ...summarizeRequestError(url, response.status, bodyText)
          }, requestSubmitToken);
        }
      } catch (e) {}

      return response;
    };
  }

  XMLHttpRequest.prototype.open = function(method, url) {
    this.__safMeta = {
      method: String(method || 'GET').toUpperCase(),
      url: String(url || '')
    };
    return origXhrOpen.apply(this, arguments);
  };

  XMLHttpRequest.prototype.send = function() {
    const meta = { ...(this.__safMeta || {}), submitToken: activeSubmitToken };
    const onLoadEnd = () => {
      this.removeEventListener('loadend', onLoadEnd);
      try {
        if (!shouldTrackRequest(meta.url, this.status)) return;

        post('request_result', {
          url: trimUrl(meta.url),
          method: meta.method || 'GET',
          status: this.status,
          ...summarizeRequestError(meta.url, this.status, this.responseText || '')
        }, meta.submitToken);
      } catch (e) {}
    };
    this.addEventListener('loadend', onLoadEnd);
    try {
      return origXhrSend.apply(this, arguments);
    } catch (error) {
      this.removeEventListener('loadend', onLoadEnd);
      throw error;
    }
  };

  window.addEventListener('message', (event) => {
    if (event.source !== window || !event.data) return;
    if (event.data.source !== 'SAF_CONTENT_SCRIPT') return;

    if (event.data.event === 'SUBMIT_START') {
      activeSubmitToken = Number(event.data.token) || 0;
      post('submit_started', { href: trimUrl(window.location.href) });
    }
  });

  post('bridge_ready', { href: trimUrl(window.location.href) });
})();
