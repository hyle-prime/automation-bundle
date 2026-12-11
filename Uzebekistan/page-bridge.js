(() => {
  if (window.__stripeAutoFillPageBridgeLoaded) return;
  window.__stripeAutoFillPageBridgeLoaded = true;

  const origConsoleError = console.error.bind(console);
  const origFetch = window.fetch ? window.fetch.bind(window) : null;
  const origXhrOpen = XMLHttpRequest.prototype.open;
  const origXhrSend = XMLHttpRequest.prototype.send;

  let activeSubmitToken = 0;
  let taxRequestSequence = 0;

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
    const checkoutResult = summarizeCheckoutResult(url, parsed);

    return {
      url: trimUrl(url),
      status: Number(status) || 0,
      error: normalized,
      paymentStatus: extractConfirmedPaymentStatus(parsed),
      checkoutResult,
      body: normalized || checkoutResult ? '' : sanitizeText(bodyText || '')
    };
  }

  function summarizeCheckoutResult(url, parsed) {
    let pathname = '';
    try { pathname = new URL(String(url || ''), window.location.href).pathname; } catch (e) {}
    if (pathname !== '/backend-api/payments/checkout/confirm' || !parsed || typeof parsed !== 'object') return null;
    const replacement = parsed.replaced_checkout_session;
    return {
      status: sanitizeText(parsed.status || ''),
      type: sanitizeText(parsed.type || ''),
      setupIntentStatus: sanitizeText(parsed.setup_intent_status || ''),
      promoRemoved: parsed.promo_removed === true,
      hasReplacement: Boolean(replacement && typeof replacement === 'object'),
      replacementStatus: sanitizeText(replacement?.status || ''),
      replacementPaymentStatus: sanitizeText(replacement?.payment_status || '')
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
    try {
      const parsed = new URL(String(url || ''), window.location.href);
      if (parsed.origin === window.location.origin
        && parsed.pathname === '/backend-api/payments/checkout/confirm') return true;
    } catch (e) {}
    if (normalizedUrl.includes('hcaptcha.com') && Number(status) >= 400) return true;
    return false;
  }

  function taxEndpointKind(url) {
    try {
      const parsed = new URL(String(url || ''), window.location.href);
      if (parsed.origin !== window.location.origin) return '';
      if (parsed.pathname === '/backend-api/payments/checkout/taxes') return 'taxes';
      if (parsed.pathname === '/backend-api/payments/checkout/update_tax_id') return 'update_tax_id';
    } catch (e) {}
    return '';
  }

  function startTaxRequest(url, method) {
    const kind = taxEndpointKind(url);
    if (!kind || String(method || 'GET').toUpperCase() !== 'POST') return null;
    const requestId = `tax-${++taxRequestSequence}`;
    post('billing_tax_activity', { phase: 'start', kind, requestId, at: Date.now() }, 0);
    return { kind, requestId };
  }

  function endTaxRequest(meta, status) {
    if (!meta) return;
    post('billing_tax_activity', {
      phase: 'end', kind: meta.kind, requestId: meta.requestId,
      status: Number(status) || 0, ok: Number(status) >= 200 && Number(status) < 300, at: Date.now()
    }, 0);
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
      const taxMeta = startTaxRequest(url, method);

      let response;
      try {
        response = await origFetch(...args);
      } catch (error) {
        endTaxRequest(taxMeta, 0);
        throw error;
      }
      endTaxRequest(taxMeta, response.status);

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
    const taxMeta = startTaxRequest(meta.url, meta.method);
    const onLoadEnd = () => {
      this.removeEventListener('loadend', onLoadEnd);
      try {
        endTaxRequest(taxMeta, this.status);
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
      endTaxRequest(taxMeta, 0);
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
