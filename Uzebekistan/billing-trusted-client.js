(() => {
  'use strict';

  const MESSAGE_TYPE = 'SAF_TRUSTED_BILLING_INPUT_V1';
  const TARGET_ATTRIBUTE = 'data-saf-trusted-billing-target';
  const FIELD_ATTRIBUTE = 'data-saf-trusted-billing-field';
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
  const BLOCKED_FIELD = /(?:card.?number|card.?expiry|card.?cvc|\bcvc\b|\bcvv\b|cc-number|cc-exp|cc-csc)/i;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function descriptor(element) {
    return [
      element?.id,
      element?.getAttribute?.('name'),
      element?.getAttribute?.('autocomplete'),
      element?.getAttribute?.('aria-label'),
      element?.getAttribute?.('placeholder')
    ].filter(Boolean).join(' ');
  }

  function targetAllowed(element, fieldKey, action) {
    if (!element || !ALLOWED_FIELDS.has(fieldKey) || BLOCKED_FIELD.test(descriptor(element))) return false;
    if (element.disabled || element.readOnly || element.getAttribute?.('aria-disabled') === 'true') return false;
    if (element.closest?.('[inert]')) return false;
    const tag = String(element.tagName || '').toLowerCase();
    if (action === 'select') return SELECT_FIELDS.has(fieldKey) && tag === 'select';
    const type = String(element.getAttribute?.('type') || 'text').toLowerCase();
    return tag === 'textarea' || (tag === 'input'
      && ['text', 'email', 'search', 'tel', 'url', 'number'].includes(type));
  }

  function typingPlan(value, timing, config = {}) {
    const characters = Array.from(String(value ?? ''));
    const timingApi = globalThis.StripeAutofillTiming;
    const options = timingApi?.getDelayOptions?.(config) || {};
    const randomBetween = (min, max) => timingApi?.randomBetween
      ? timingApi.randomBetween(min, max, options)
      : Math.max(0, Number(min) || 0);
    const delays = characters.map((character, index) => {
      let delay = randomBetween(timing.typingMinMs, timing.typingMaxMs);
      if (timingApi?.shouldGroupPause?.(timing, index, characters.length)) {
        delay += randomBetween(timing.groupPauseMinMs, timing.groupPauseMaxMs);
      }
      if (timingApi?.shouldCharacterPause?.(timing, character, options)) {
        delay += randomBetween(timing.characterPauseMinMs, timing.characterPauseMaxMs);
      }
      return delay;
    });
    const initialDelay = timing.initialPauseMinMs === undefined
      ? 0
      : randomBetween(timing.initialPauseMinMs, timing.initialPauseMaxMs);
    const transitionDelay = randomBetween(timing.transitionMinMs, timing.transitionMaxMs);
    return { delays, initialDelay, transitionDelay };
  }

  function createToken() {
    const cryptoApi = globalThis.crypto;
    if (typeof cryptoApi?.randomUUID === 'function') return cryptoApi.randomUUID();
    const bytes = new Uint8Array(16);
    cryptoApi.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }

  async function prepareTarget(element, fieldKey) {
    try {
      element.scrollIntoView?.({ block: 'center', inline: 'center', behavior: 'instant' });
    } catch {
      element.scrollIntoView?.();
    }
    try {
      element.focus?.({ preventScroll: true });
    } catch {
      element.focus?.();
    }
    const token = createToken();
    const previousToken = element.getAttribute(TARGET_ATTRIBUTE);
    const previousField = element.getAttribute(FIELD_ATTRIBUTE);
    element.setAttribute(TARGET_ATTRIBUTE, token);
    element.setAttribute(FIELD_ATTRIBUTE, fieldKey);
    return () => {
      if (element.getAttribute(TARGET_ATTRIBUTE) === token) {
        if (previousToken === null) element.removeAttribute(TARGET_ATTRIBUTE);
        else element.setAttribute(TARGET_ATTRIBUTE, previousToken);
      }
      if (element.getAttribute(FIELD_ATTRIBUTE) === fieldKey) {
        if (previousField === null) element.removeAttribute(FIELD_ATTRIBUTE);
        else element.setAttribute(FIELD_ATTRIBUTE, previousField);
      }
    };
  }

  async function send(element, fieldKey, payload) {
    const cleanup = await prepareTarget(element, fieldKey);
    const token = element.getAttribute(TARGET_ATTRIBUTE);
    try {
      return await chrome.runtime.sendMessage({
        type: MESSAGE_TYPE,
        payload: { token, fieldKey, ...payload }
      });
    } catch {
      return { ok: false, reason: 'trusted_input_channel_failed', fallbackAllowed: false, inputDispatched: true };
    } finally {
      cleanup();
    }
  }

  async function fill(element, value, fieldKey, timing, config = {}) {
    if (!targetAllowed(element, fieldKey, 'fill')) return false;
    const expected = String(value ?? '');
    if (!expected && fieldKey !== 'address2') return false;
    // F8 whole-field mode commits through one controlled DOM input event. The
    // current trusted channel is a safe fallback handshake and must not turn it
    // back into per-character input if its implementation changes later.
    if (config.billingWholeField === true) return null;
    const plan = typingPlan(expected, timing, config);
    try {
      element.select?.();
      if (plan.initialDelay) await sleep(plan.initialDelay);
      const result = await send(element, fieldKey, {
        action: 'fill',
        value: expected,
        delays: plan.delays
      });
      if (result?.fallbackAllowed && result?.inputDispatched === false) return null;
      if (!result?.ok || !element.isConnected || String(element.value ?? '') !== expected) return false;
      element.blur?.();
      element.focus?.({ preventScroll: true });
      if (plan.transitionDelay) await sleep(plan.transitionDelay);
      return element.isConnected && String(element.value ?? '') === expected;
    } catch {
      return false;
    }
  }

  async function select(element, option, fieldKey, timing, config = {}) {
    if (!targetAllowed(element, fieldKey, 'select') || !option) return false;
    const enabledOptions = Array.from(element.options || []).filter((item) => item && !item.disabled);
    const optionRank = enabledOptions.indexOf(option);
    if (optionRank < 0) return false;
    const timingApi = globalThis.StripeAutofillTiming;
    const delayOptions = timingApi?.getDelayOptions?.(config) || {};
    const transitionDelay = timingApi?.randomBetween
      ? timingApi.randomBetween(timing.transitionMinMs, timing.transitionMaxMs, delayOptions)
      : 0;
    const result = await send(element, fieldKey, {
      action: 'select',
      value: String(option.value ?? ''),
      optionRank
    });
    if (result?.fallbackAllowed && result?.inputDispatched === false) return null;
    if (!result?.ok || !element.isConnected || String(element.value ?? '') !== String(option.value ?? '')) return false;
    if (transitionDelay) await sleep(transitionDelay);
    return element.isConnected && String(element.value ?? '') === String(option.value ?? '');
  }

  globalThis.StripeAutofillTrustedBilling = Object.freeze({
    allowedFields: Object.freeze(Array.from(ALLOWED_FIELDS)),
    targetAllowed,
    fill,
    select
  });
})();
