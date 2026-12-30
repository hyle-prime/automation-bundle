(() => {
  const name = '__SAF_PLUS_CHECKOUT_MAIN__';
  if (window[name]?.loaded) return;

  const endpointPath = '/backend-api/payments/checkout';
  const payload = {
    plan_name: 'chatgptplusplan',
    billing_details: { country: 'TH', currency: 'THB' },
    checkout_ui_mode: 'hosted',
    cancel_url: 'https://chatgpt.com/#pricing',
    promo_campaign: {
      promo_campaign_id: 'plus-1-month-free',
      is_coupon_from_query_param: false
    }
  };
  let activeControl = null;

  function post(event, runId, data = {}) {
    window.postMessage({
      source: 'SAF_PLUS_CHECKOUT_MAIN',
      event,
      runId: String(runId || ''),
      payload: data
    }, '*');
  }

  function parseUrl(value) {
    try {
      return new URL(String(value || ''), window.location.href);
    } catch (error) {
      return null;
    }
  }

  function extractSessionId(value) {
    const match = String(value || '').match(/\bcs_live_[A-Za-z0-9_-]+\b/);
    return match ? match[0] : '';
  }

  function checkoutCandidate(value) {
    const url = parseUrl(value);
    if (!url || url.protocol !== 'https:') return null;
    const host = String(url.hostname || '').toLowerCase().replace(/^www\./, '');
    const path = String(url.pathname || '').toLowerCase();
    const sessionId = extractSessionId(`${url.pathname}${url.search}${url.hash}`);
    if (!sessionId) return null;

    const hostAllowed = host === 'chatgpt.com'
      || host === 'checkout.stripe.com'
      || host === 'pay.openai.com';
    if (!hostAllowed) return null;

    const pathAllowed = host === 'chatgpt.com'
      ? /\/checkout\//i.test(path)
      : host === 'checkout.stripe.com'
        ? (/^\/c\/pay\//i.test(path) || /^\/checkout\//i.test(path))
        : (/^\/checkout(?:\/|$)/i.test(path) || /\/checkout\//i.test(path));
    if (!pathAllowed) return null;
    return { url: url.href, sessionId, host };
  }

  function restore(control) {
    if (!control || control.restored) return;
    control.restored = true;
    control.active = false;
    if (window.fetch === control.wrappedFetch) window.fetch = control.originalFetch;
    if (activeControl === control) activeControl = null;
  }

  function install(runId) {
    const id = String(runId || '').trim();
    if (!id) return { ok: false, code: 'missing_run_id' };
    const currentFetch = typeof window.fetch === 'function' ? window.fetch : null;
    if (!currentFetch) {
      post('HOOK_ERROR', id, { code: 'fetch_unavailable' });
      return { ok: false, code: 'fetch_unavailable' };
    }
    if (activeControl?.active && activeControl.runId !== id) {
      post('HOOK_ERROR', id, { code: 'hook_busy' });
      return { ok: false, code: 'hook_busy' };
    }
    if (activeControl?.runId === id && activeControl.active) {
      post('HOOK_READY', id, {});
      return { ok: true, code: 'already-installed' };
    }

    const control = {
      runId: id,
      originalFetch: currentFetch,
      active: true,
      restored: false,
      sent: false,
      wrappedFetch: null
    };

    control.wrappedFetch = async function plusCheckoutFetch(input, init) {
      const requestArgs = arguments;
      let requestUrl;
      try {
        requestUrl = new URL(
          input instanceof Request ? input.url : input,
          window.location.href
        );
      } catch (error) {
        return Reflect.apply(control.originalFetch, this, requestArgs);
      }

      const method = String(
        init?.method || (input instanceof Request ? input.method : 'GET')
      ).toUpperCase();
      if (
        !control.active
        || control.sent
        || requestUrl.origin !== 'https://chatgpt.com'
        || requestUrl.pathname !== endpointPath
        || method !== 'POST'
      ) {
        return Reflect.apply(control.originalFetch, this, requestArgs);
      }

      // Stop UI retries as soon as checkout begins, before body parsing or I/O.
      post('CHECKOUT_REQUEST_STARTED', control.runId);
      let request;
      let body;
      try {
        request = new Request(input instanceof Request ? input.clone() : requestUrl.href, init);
        body = await request.clone().json();
      } catch (error) {
        return Reflect.apply(control.originalFetch, this, requestArgs);
      }

      if (body?.plan_name !== 'chatgptplusplan') {
        return Reflect.apply(control.originalFetch, this, requestArgs);
      }

      // Another fetch can resume while the body clone is being read. Recheck
      // the one-shot guard immediately before constructing the replacement.
      if (!control.active || control.sent) {
        return Reflect.apply(control.originalFetch, this, requestArgs);
      }

      const headers = new Headers(request.headers);
      headers.set('Content-Type', 'application/json');
      const updated = new Request(request, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload)
      });

      control.sent = true;
      restore(control);
      let response;
      try {
        response = await Reflect.apply(control.originalFetch, this, [updated]);
      } catch (error) {
        post('SEND_FAILED', control.runId, {
          code: 'checkout_send_failed'
        });
        throw error;
      }

      try {
        const data = await response.clone().json();
        const provider = String(
          data?.checkout_provider ?? data?.checkoutProvider ?? data?.provider ?? ''
        ).trim().toLowerCase();
        const candidateValue = (
          data?.url
          ?? data?.checkout_url
          ?? data?.checkoutUrl
          ?? data?.stripe_hosted_url
          ?? data?.hosted_url
          ?? ''
        );
        const candidate = candidateValue ? checkoutCandidate(candidateValue) : null;
        const billing = data?.billing_details || data?.billingDetails || {};
        const amountValue = data?.amount_due_today
          ?? data?.amountDueToday
          ?? data?.amount_due
          ?? data?.total_due
          ?? data?.total_amount;
        const parsedAmount = amountValue === undefined || amountValue === null || amountValue === ''
          ? null
          : Number(String(amountValue).replace(/[^0-9.-]/g, ''));
        const offer = {
          country: String(data?.country ?? billing.country ?? '').trim().toUpperCase(),
          currency: String(data?.currency ?? billing.currency ?? '').trim().toUpperCase(),
          checkoutUiMode: String(
            data?.checkout_ui_mode ?? data?.checkoutUiMode ?? data?.ui_mode ?? ''
          ).trim().toLowerCase(),
          promoCampaignId: String(
            data?.promo_campaign?.promo_campaign_id
              ?? data?.promo_campaign_id
              ?? data?.promoCampaignId
              ?? ''
          ).trim(),
          amountDueToday: Number.isFinite(parsedAmount) ? parsedAmount : null
        };
        const rawSession = (
          data?.checkout_session_id
          ?? data?.checkoutSessionId
          ?? data?.session_id
          ?? data?.sessionId
          ?? candidate?.sessionId
          ?? ''
        );
        const sessionId = rawSession ? extractSessionId(rawSession) : '';
        if (rawSession && !sessionId) {
          post('CHECKOUT_RESPONSE', control.runId, {
            ok: false,
            code: 'checkout_session_invalid',
            status: response.status,
            provider,
            offer,
            requestPayloadVerified: true
          });
          return response;
        }
        if (candidate && sessionId && candidate.sessionId !== sessionId) {
          post('CHECKOUT_RESPONSE', control.runId, {
            ok: false,
            code: 'checkout_session_mismatch',
            status: response.status,
            provider,
            offer,
            requestPayloadVerified: true
          });
          return response;
        }
        if (provider && provider !== 'stripe') {
          post('CHECKOUT_RESPONSE', control.runId, {
            ok: false,
            code: 'checkout_provider_unexpected',
            status: response.status,
            provider,
            offer,
            requestPayloadVerified: true
          });
          return response;
        }

        post('CHECKOUT_RESPONSE', control.runId, {
          ok: response.ok,
          code: response.ok ? 'checkout_response_observed' : 'checkout_http_error',
          status: response.status,
          provider,
          sessionId: sessionId || candidate?.sessionId || '',
          checkoutUrl: candidate?.url || '',
          offer,
          requestPayloadVerified: true
        });
      } catch (error) {
        post('CHECKOUT_RESPONSE', control.runId, {
          ok: false,
          code: 'checkout_response_ambiguous',
          status: response.status
        });
      }
      return response;
    };

    activeControl = control;
    window.fetch = control.wrappedFetch;
    post('HOOK_READY', id, {});
    return { ok: true, code: 'installed' };
  }

  function cleanup(runId) {
    const id = String(runId || '').trim();
    if (!activeControl || (id && activeControl.runId !== id)) return { ok: true, code: 'already-clean' };
    restore(activeControl);
    post('HOOK_CLEANED', id, {});
    return { ok: true, code: 'cleaned' };
  }

  window[name] = { loaded: true, install, cleanup };
  window.addEventListener('message', (event) => {
    if (event.source !== window || !event.data || event.data.source !== 'SAF_PLUS_CHECKOUT_CONTENT') return;
    if (event.data.event === 'INSTALL_HOOK') install(event.data.runId);
    if (event.data.event === 'CLEANUP_HOOK') cleanup(event.data.runId);
  });
})();
