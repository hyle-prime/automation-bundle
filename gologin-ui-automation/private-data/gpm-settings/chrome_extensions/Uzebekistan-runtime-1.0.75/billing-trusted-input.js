(() => {
  'use strict';

  const MESSAGE_TYPE = 'SAF_TRUSTED_BILLING_INPUT_V1';
  const ALLOWED_FIELDS = new Set([
    'fullName',
    'country',
    'state',
    'city',
    'address1',
    'address2',
    'postalCode'
  ]);
  const SELECT_FIELDS = new Set(['country', 'state']);
  const queues = new Map();

  function validateRequest(payload, sender) {
    if (
      sender?.id !== chrome.runtime.id
      || !Number.isInteger(sender?.tab?.id)
      || !Number.isInteger(sender?.tab?.windowId)
      || !Number.isInteger(sender?.frameId)
    ) return { ok: false, reason: 'trusted_sender_rejected' };
    try {
      const url = new URL(sender.url || '');
      if (!['http:', 'https:'].includes(url.protocol)) {
        return { ok: false, reason: 'trusted_sender_rejected' };
      }
    } catch {
      return { ok: false, reason: 'trusted_sender_rejected' };
    }
    if (
      !payload
      || !/^[a-f0-9-]{36}$/i.test(String(payload.token || ''))
      || !ALLOWED_FIELDS.has(payload.fieldKey)
      || !['fill', 'select'].includes(payload.action)
    ) return { ok: false, reason: 'invalid_trusted_billing_request' };

    if (payload.action === 'fill') {
      const characters = typeof payload.value === 'string' ? Array.from(payload.value) : [];
      const emptyAddress2 = payload.fieldKey === 'address2' && payload.value === '';
      const valid = (characters.length > 0 || emptyAddress2)
        && characters.length <= 512
        && !/[\r\n]/.test(payload.value)
        && Array.isArray(payload.delays)
        && payload.delays.length === characters.length
        && payload.delays.every((ms) => Number.isFinite(ms) && ms >= 0 && ms <= 4000)
        && payload.delays.reduce((sum, ms) => sum + ms, 0) <= 180000;
      if (!valid) return { ok: false, reason: 'invalid_trusted_billing_request' };
    }

    if (payload.action === 'select') {
      const valid = SELECT_FIELDS.has(payload.fieldKey)
        && typeof payload.value === 'string'
        && payload.value.length <= 256
        && Number.isInteger(payload.optionRank)
        && payload.optionRank >= 0
        && payload.optionRank <= 300;
      if (!valid) return { ok: false, reason: 'invalid_trusted_billing_request' };
    }
    return { ok: true };
  }

  async function execute(payload, _sender, queuedAt) {
    const startedAt = Date.now();
    // GPM Chromium can crash when chrome.debugger attaches. Billing address
    // fields use the existing content-script DOM fallback instead. Keep this
    // response behind validateRequest; card fields are never allowed here.
    payload.value = '';
    return {
      ok: false,
      reason: 'debugger_unavailable',
      inputDispatched: false,
      released: true,
      fallbackAllowed: true,
      queueMs: startedAt - queuedAt,
      attachMs: 0,
      commandMs: 0,
      waitMs: 0,
      detachMs: 0,
      elapsedMs: Date.now() - queuedAt
    };
  }

  function dispatch(payload, sender) {
    const valid = validateRequest(payload, sender);
    if (!valid.ok) return Promise.resolve({ ...valid, fallbackAllowed: false, inputDispatched: false });
    const queuedAt = Date.now();
    const queueKey = sender.tab.windowId;
    const previous = queues.get(queueKey) || Promise.resolve();
    const work = previous.catch(() => undefined).then(() => execute(payload, sender, queuedAt));
    queues.set(queueKey, work);
    void work.finally(() => {
      if (queues.get(queueKey) === work) queues.delete(queueKey);
    }).catch(() => undefined);
    return work;
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type !== MESSAGE_TYPE) return false;
    dispatch(message.payload, sender)
      .then(sendResponse)
      .catch(() => sendResponse({
        ok: false,
        reason: 'trusted_input_failed',
        fallbackAllowed: false,
        inputDispatched: true
      }));
    return true;
  });

  globalThis.StripeAutofillTrustedBillingInput = Object.freeze({
    MESSAGE_TYPE,
    allowedFields: Object.freeze(Array.from(ALLOWED_FIELDS)),
    validateRequest,
    dispatch
  });
})();
