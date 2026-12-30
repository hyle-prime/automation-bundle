(() => {
  if (globalThis.__SAF_PLUS_CHECKOUT_SHARED__) return;

  const PLUS_CHECKOUT_ENDPOINT_PATH = '/backend-api/payments/checkout';
  const PLUS_PROMO_URL = 'https://chatgpt.com/?promo_campaign=plus-1-month-free#pricing';
  const PLUS_CHECKOUT_PAYLOAD = Object.freeze({
    plan_name: 'chatgptplusplan',
    billing_details: Object.freeze({ country: 'TH', currency: 'THB' }),
    checkout_ui_mode: 'hosted',
    cancel_url: 'https://chatgpt.com/#pricing',
    promo_campaign: Object.freeze({
      promo_campaign_id: 'plus-1-month-free',
      is_coupon_from_query_param: false
    })
  });
  const CHECKOUT_HOSTS = Object.freeze(new Set([
    'chatgpt.com',
    'checkout.stripe.com',
    'pay.openai.com'
  ]));

  function normalizeHost(value) {
    return String(value || '').trim().toLowerCase().replace(/^www\./, '');
  }

  function parseUrl(value, base = 'https://chatgpt.com/') {
    try {
      return new URL(String(value || ''), base);
    } catch (error) {
      return null;
    }
  }

  function isChatGptUrl(value) {
    const url = parseUrl(value);
    return Boolean(
      url
      && url.protocol === 'https:'
      && normalizeHost(url.hostname) === 'chatgpt.com'
    );
  }

  function isAuthOrPaymentPath(value) {
    const url = parseUrl(value);
    if (!url) return false;
    const pathAndHash = `${url.pathname}${url.search}${url.hash}`.toLowerCase();
    return (
      /\/(?:auth|login|signup|sign-up|register|accounts?)\b/.test(pathAndHash)
      || /\b(?:login|sign[ -]?up|create account|payment|billing|checkout)\b/.test(pathAndHash)
    );
  }

  function isAllowedStartUrl(value) {
    return isChatGptUrl(value) && !isAuthOrPaymentPath(value);
  }

  function isCtrlShiftDigit8(event) {
    if (!event?.ctrlKey || !event?.shiftKey) return false;
    const legacyCode = Number(event.keyCode || event.which || 0);
    return event.code === 'Digit8'
      || event.key === '8'
      || legacyCode === 56
      || (event.key === '*' && event.code !== 'NumpadMultiply');
  }

  function isCtrlShiftF8(event) {
    const legacyCode = Number(event?.keyCode || event?.which || 0);
    return Boolean(
      event?.ctrlKey
      && event?.shiftKey
      && !event?.altKey
      && (event.code === 'F8' || event.key === 'F8' || legacyCode === 119)
    );
  }

  function isPlusPromoUrl(value) {
    const url = parseUrl(value);
    return Boolean(
      url
      && url.protocol === 'https:'
      && normalizeHost(url.hostname) === 'chatgpt.com'
      && url.pathname === '/'
      && url.searchParams.get('promo_campaign') === 'plus-1-month-free'
      && url.hash.toLowerCase() === '#pricing'
    );
  }

  function isPlusPromoRoute(value) {
    const url = parseUrl(value);
    const hash = String(url?.hash || '').toLowerCase();
    return Boolean(
      url
      && url.protocol === 'https:'
      && normalizeHost(url.hostname) === 'chatgpt.com'
      && url.pathname === '/'
      && url.searchParams.get('promo_campaign') === 'plus-1-month-free'
      && (hash === '#pricing' || hash.startsWith('#pricing&') || hash.startsWith('#pricing?'))
    );
  }

  function extractCsLiveSessionId(value) {
    const match = String(value || '').match(/\bcs_live_[A-Za-z0-9_-]+\b/);
    return match ? match[0] : '';
  }

  function isAllowedCheckoutPath(url) {
    const host = normalizeHost(url?.hostname);
    const path = String(url?.pathname || '').toLowerCase();
    const hasSession = Boolean(extractCsLiveSessionId(`${url?.pathname || ''}${url?.search || ''}${url?.hash || ''}`));
    if (!hasSession) return false;

    if (host === 'chatgpt.com') {
      return /^\/checkout\/[^/]+\/cs_live_[a-z0-9_-]+(?:\/|$)/i.test(path)
        || (/\/checkout\//i.test(path) && /cs_live_[a-z0-9_-]+/i.test(path));
    }
    if (host === 'checkout.stripe.com') {
      return (/^\/c\/pay\//i.test(path) || /^\/checkout\//i.test(path))
        && /cs_live_[a-z0-9_-]+/i.test(path);
    }
    if (host === 'pay.openai.com') {
      return (/^\/checkout(?:\/|$)/i.test(path) || /\/checkout\//i.test(path))
        && /cs_live_[a-z0-9_-]+/i.test(path);
    }
    return false;
  }

  function parseCheckoutCandidate(value) {
    const url = parseUrl(value);
    if (
      !url
      || url.protocol !== 'https:'
      || !CHECKOUT_HOSTS.has(normalizeHost(url.hostname))
      || !isAllowedCheckoutPath(url)
    ) {
      return null;
    }

    const sessionId = extractCsLiveSessionId(
      `${url.pathname}${url.search}${url.hash}`
    );
    if (!sessionId) return null;
    return Object.freeze({
      url: url.href,
      host: normalizeHost(url.hostname),
      sessionId
    });
  }

  function normalizeProvider(value) {
    const provider = String(value || '').trim().toLowerCase();
    return provider || '';
  }

  function isStripeProvider(value) {
    const provider = normalizeProvider(value);
    return !provider || provider === 'stripe';
  }

  function extractResponseSessionId(data, candidate = null) {
    const values = [
      data?.checkout_session_id,
      data?.checkoutSessionId,
      data?.session_id,
      data?.sessionId,
      candidate?.sessionId
    ];
    const present = values.find((value) => value !== undefined && value !== null && value !== '');
    if (present === undefined) return '';
    const sessionId = extractCsLiveSessionId(present);
    return sessionId && String(present) === sessionId ? sessionId : null;
  }

  function buildCheckoutResponseSummary(data, status) {
    const provider = normalizeProvider(
      data?.checkout_provider ?? data?.checkoutProvider ?? data?.provider
    );
    const candidateValue = (
      data?.url
      ?? data?.checkout_url
      ?? data?.checkoutUrl
      ?? data?.stripe_hosted_url
      ?? data?.hosted_url
      ?? ''
    );
    const candidate = candidateValue ? parseCheckoutCandidate(candidateValue) : null;
    const sessionId = extractResponseSessionId(data, candidate);
    return {
      status: Number(status) || 0,
      provider,
      sessionId,
      checkoutUrl: candidate?.url || '',
      checkoutHost: candidate?.host || '',
      offer: normalizeOfferEvidence(data)
    };
  }

  function normalizeOfferEvidence(value = {}) {
    const source = value?.offer || value || {};
    const billing = source.billing_details || source.billingDetails || {};
    const amountValue = source.amountDueToday
      ?? source.amount_due_today
      ?? source.amount_due
      ?? source.total_due
      ?? source.total_amount;
    const parsedAmount = amountValue === undefined || amountValue === null || amountValue === ''
      ? null
      : Number(String(amountValue).replace(/[^0-9.-]/g, ''));
    return {
      country: String(source.country ?? billing.country ?? '').trim().toUpperCase(),
      currency: String(source.currency ?? billing.currency ?? '').trim().toUpperCase(),
      checkoutUiMode: String(
        source.checkoutUiMode
          ?? source.checkout_ui_mode
          ?? source.uiMode
          ?? ''
      ).trim().toLowerCase(),
      promoCampaignId: String(
        source.promoCampaignId
          ?? source.promo_campaign_id
          ?? source.promo_campaign?.promo_campaign_id
          ?? ''
      ).trim(),
      amountDueToday: Number.isFinite(parsedAmount) ? parsedAmount : null,
      explicitValid: source.ok === true || source.offerEligible === true
    };
  }

  function isValidOfferEvidence(value) {
    const offer = normalizeOfferEvidence(value);
    return offer.country === 'TH'
      && offer.currency === 'THB'
      && offer.checkoutUiMode === 'hosted'
      && offer.promoCampaignId === 'plus-1-month-free'
      && offer.amountDueToday === 0;
  }

  globalThis.__SAF_PLUS_CHECKOUT_SHARED__ = Object.freeze({
    PLUS_CHECKOUT_ENDPOINT_PATH,
    PLUS_PROMO_URL,
    PLUS_CHECKOUT_PAYLOAD,
    CHECKOUT_HOSTS,
    parseUrl,
    isChatGptUrl,
    isAuthOrPaymentPath,
    isAllowedStartUrl,
    isCtrlShiftDigit8,
    isCtrlShiftF8,
    isPlusPromoUrl,
    isPlusPromoRoute,
    extractCsLiveSessionId,
    parseCheckoutCandidate,
    normalizeProvider,
    isStripeProvider,
    extractResponseSessionId,
    buildCheckoutResponseSummary,
    normalizeOfferEvidence,
    isValidOfferEvidence
  });
})();
