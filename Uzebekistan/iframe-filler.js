(() => {
  const SAF_IFRAME_VERSION = '1.0.81';
  const isStripeHostedFrame = (() => {
    try {
      const href = String(window.location?.href || '');
      return window.top !== window
        && /^https:\/\/js\.stripe\.com(?:[/:?#]|$)/i.test(href);
    } catch (error) {
      return false;
    }
  })();
  if (!isStripeHostedFrame) return;

  const hasExistingIframeFiller = [
    '__stripeIframeFillerLoaded',
    '__stripeIframeFillerV4',
    '__stripeIframeFillerV5',
    '__stripeIframeFillerV6'
  ].some((key) => !!window[key]);
  if (hasExistingIframeFiller) return;
  window.__stripeIframeFillerLoaded = true;
  window.__stripeIframeFillerV4 = true;
  window.__stripeIframeFillerV5 = true;
  window.__stripeIframeFillerV6 = true;

  const url = window.location.href;
  const lowerUrl = url.toLowerCase();
  const lowerTitle = String(document.title || '').toLowerCase();
  const frameDescriptor = `${lowerUrl} ${lowerTitle}`;
  const isAuxiliaryFrame = /(?:3ds|three[-_\s]?d|challenge|captcha|recaptcha|acs|oauth)/i.test(frameDescriptor);
  const isPaymentFrame = !isAuxiliaryFrame && (
    lowerUrl.includes('elements-inner-payment') ||
    lowerTitle.includes('payment input') ||
    lowerTitle.includes('payment element') ||
    lowerTitle.includes('secure payment') ||
    lowerTitle.includes('secure card') ||
    lowerTitle.includes('card input') ||
    lowerTitle.includes('card number')
  );
  const isAddressFrame = !isAuxiliaryFrame && (lowerUrl.includes('elements-inner-address') || (
    lowerUrl.includes('elements-inner-accessory-target') &&
    (lowerUrl.includes('componentname=address') || lowerUrl.includes('componentname%3daddress'))
  ));
  const initialFrameType = isPaymentFrame ? 'PAYMENT' : isAddressFrame ? 'ADDRESS' : 'OTHER';
  const parentOrigin = (() => {
    try { return new URL(document.referrer).origin; } catch (error) { return ''; }
  })();

  function postToParent(message) {
    window.parent.postMessage(message, parentOrigin || '*');
  }

  console.log(`[SAF-iframe] Loaded v${SAF_IFRAME_VERSION}: ${initialFrameType}`);

  function installExtensionHotkeys() {
    if (window.__safIframeHotkeyListenerAdded) return;
    window.__safIframeHotkeyListenerAdded = true;

    const handledEvents = new WeakSet();
    let lastCtrlShift8At = 0;
    let lastCtrlShiftF8At = 0;
    let ctrlShiftOnlyChord = null;
    const isModifierKeyEvent = (event) => {
      const legacyKeyCode = Number(event.keyCode || event.which || 0);
      return event.key === 'Control'
        || event.key === 'Shift'
        || event.code === 'ControlLeft'
        || event.code === 'ControlRight'
        || event.code === 'ShiftLeft'
        || event.code === 'ShiftRight'
        || legacyKeyCode === 16
        || legacyKeyCode === 17;
    };
    const updateCtrlShiftOnlyChord = (event) => {
      const modifierOnly = isModifierKeyEvent(event);
      if (event.type === 'keydown') {
        if (event.ctrlKey && event.shiftKey && !ctrlShiftOnlyChord) {
          ctrlShiftOnlyChord = { startedAt: Date.now(), otherKey: false };
        }
        if (ctrlShiftOnlyChord && !modifierOnly) {
          ctrlShiftOnlyChord.otherKey = true;
        }
        return false;
      }
      if (event.type !== 'keyup') return false;
      const chord = ctrlShiftOnlyChord;
      if (!event.ctrlKey && !event.shiftKey) {
        ctrlShiftOnlyChord = null;
      }
      if (!chord || chord.otherKey || !modifierOnly) return false;
      const elapsed = Date.now() - chord.startedAt;
      const modifierReleaseStarted = !(event.ctrlKey && event.shiftKey);
      if (modifierReleaseStarted && elapsed >= 80 && elapsed <= 3000) {
        ctrlShiftOnlyChord = null;
        return true;
      }
      return false;
    };
    const handleHotkey = (event) => {
      if (handledEvents.has(event)) return;
      if (event.repeat) return;

      const legacyKeyCode = Number(event.keyCode || event.which || 0);
      const isLegacyStartFallback = updateCtrlShiftOnlyChord(event);
      const isImportHotkey = event.ctrlKey
        && event.shiftKey
        && (event.code === 'Digit7' || event.key === '7' || legacyKeyCode === 55);
      const isCardImportHotkey = event.ctrlKey
        && event.shiftKey
        && (event.code === 'Digit6' || event.key === '6' || legacyKeyCode === 54);
      const isCtrlShift8 = event.ctrlKey && event.shiftKey && (
        event.code === 'Digit8'
        || event.key === '8'
        || legacyKeyCode === 56
        || (event.key === '*' && event.code !== 'NumpadMultiply')
      );
      const isLegacyStartCombo = event.ctrlKey
        && event.shiftKey
        && !event.altKey
        && (event.code === 'F8' || event.key === 'F8' || legacyKeyCode === 119)
        || isLegacyStartFallback;
      const isLegacyStartHotkey = (event.key === 'F8' || event.code === 'F8' || legacyKeyCode === 119)
        && !event.ctrlKey
        && !event.shiftKey
        && !event.altKey;
      const isStartHotkey = isLegacyStartHotkey || isLegacyStartCombo || isCtrlShift8;
      const isSaveLiveCardHotkey = event.ctrlKey
        && event.shiftKey
        && (event.code === 'F9' || event.key === 'F9' || legacyKeyCode === 120);

      if (!isImportHotkey && !isCardImportHotkey && !isStartHotkey && !isSaveLiveCardHotkey) return;
      if (event.type === 'keyup' && !isCtrlShift8 && !isLegacyStartCombo) return;
      if (isCtrlShift8 && Date.now() - lastCtrlShift8At < 1000) {
        handledEvents.add(event);
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        return;
      }
      if (isCtrlShift8) lastCtrlShift8At = Date.now();
      if (isLegacyStartCombo && Date.now() - lastCtrlShiftF8At < 1000) {
        handledEvents.add(event);
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        return;
      }
      if (isLegacyStartCombo) lastCtrlShiftF8At = Date.now();

      handledEvents.add(event);
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();

      const action = isCardImportHotkey
        ? 'SAF_IMPORT_CARDS'
        : (isImportHotkey
          ? 'SAF_IMPORT_DATA'
          : (isCtrlShift8 ? 'SAF_PLUS_CHECKOUT_FROM_SHORTCUT' : 'SAF_START_FROM_SHORTCUT'));
      try {
        chrome.runtime.sendMessage({
          ...(isSaveLiveCardHotkey
            ? {
              type: 'SAF_RUN_F9_WORKFLOW',
              trigger: 'keyboard',
              triggeredAt: Date.now()
            }
            : { action }),
          source: 'stripe-iframe-hotkey',
          frameType: getRuntimeFrameType(),
          ...(isLegacyStartCombo ? { allowPlusCheckout: true } : {}),
          hotkey: isSaveLiveCardHotkey
            ? 'Ctrl+Shift+F9'
            : (isCardImportHotkey
              ? 'Ctrl+Shift+6'
              : (isImportHotkey
                ? 'Ctrl+Shift+7'
                : (isCtrlShift8 ? 'Ctrl+Shift+8' : (isLegacyStartCombo ? 'Ctrl+Shift+F8' : 'F8')))),
          frameUrl: window.location.href
        }).catch(() => {});
      } catch (error) {
        console.warn('[SAF-iframe] Hotkey forward failed:', error);
      }
    };

    window.addEventListener('keydown', handleHotkey, true);
    document.addEventListener('keydown', handleHotkey, true);
    window.addEventListener('keyup', handleHotkey, true);
    document.addEventListener('keyup', handleHotkey, true);
  }

  installExtensionHotkeys();

  postToParent({ type: 'STRIPE_IFRAME_READY', frameType: initialFrameType });

  const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
  const SAF_TIMING_CONFIG = window.StripeAutofillTimingConfig;
  if (!SAF_TIMING_CONFIG?.EXACT_FIELD_TIMINGS) {
    console.error('[SAF-iframe] timing-config.js is required before iframe-filler.js');
    return;
  }
  const SAF_TIMING = window.StripeAutofillTiming;
  if (!SAF_TIMING) {
    console.error('[SAF-iframe] timing-utils.js is required before iframe-filler.js');
    return;
  }

  function normalizeText(value) {
    return String(value || '')
      .replace(/[๐-๙]/g, (digit) => String(digit.charCodeAt(0) - 0x0E50))
      .replace(/[٠-٩]/g, (digit) => String(digit.charCodeAt(0) - 0x0660))
      .replace(/[۰-۹]/g, (digit) => String(digit.charCodeAt(0) - 0x06F0))
      .normalize('NFKC')
      .replace(/\p{Cf}+/gu, '')
      .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
      .trim()
      .toLowerCase();
  }

  function uniqueValues(values) {
    const seen = new Set();
    return values.filter((value) => {
      const key = normalizeText(value) || String(value || '').trim().toLowerCase();
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  function computeSettleDelay(value, fallback = 90, min = 40, max = 180) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(max, Math.max(min, Math.round(parsed * 2)));
  }

  function normalizeDelay(value, fallback = 400) {
    const parsed = Number.parseInt(value, 10);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(10000, Math.max(0, parsed));
  }

  function normalizeFieldDelayRange(config = {}, fallback = 400) {
    const legacyDelay = config.delayMs;
    const minSource = config.delayMinMs ?? legacyDelay ?? fallback;
    const maxSource = config.delayMaxMs ?? legacyDelay ?? fallback;
    const first = normalizeDelay(minSource, fallback);
    const second = normalizeDelay(maxSource, fallback);

    return {
      min: Math.min(first, second),
      max: Math.max(first, second)
    };
  }

  function normalizeTypingDelayRange(config = {}) {
    const legacyTypingDelay = config.typeDelay ?? config.typingDelayMs;
    const minSource = config.typingDelayMinMs ?? legacyTypingDelay ?? 25;
    const maxSource = config.typingDelayMaxMs ?? legacyTypingDelay ?? 25;
    const first = normalizeDelay(minSource, 25);
    const second = normalizeDelay(maxSource, 25);

    return {
      min: Math.min(first, second),
      max: Math.max(first, second)
    };
  }

  function getTimingConfig(config = {}) {
    const fieldRange = normalizeFieldDelayRange(config, 400);
    const typingRange = normalizeTypingDelayRange(config);
    return {
      ...(config || {}),
      delayMinMs: fieldRange.min,
      delayMaxMs: fieldRange.max,
      typingDelayMinMs: typingRange.min,
      typingDelayMaxMs: typingRange.max,
      typeDelay: normalizeDelay(config.typeDelay ?? typingRange.min, typingRange.min)
    };
  }

  function getSettleTypingDelay(config = {}) {
    if (typeof config === 'number') return config;
    return normalizeDelay(config.typingDelayMaxMs ?? config.typeDelay, 25);
  }

  function hasPaymentInputs() {
    return PAYMENT_SELECTORS.number.some((selector) => !!$(selector));
  }

  function hasAddressInputs() {
    return Boolean(
      $('#billingAddress-nameInput') ||
      $('#billingAddress-countryInput') ||
      $('input[name="name"]') ||
      $('select[name="country"]') ||
      $('input[name="addressLine1"]') ||
      $('input[autocomplete="billing address-line1"]')
    );
  }

  function getRuntimeFrameType() {
    if (isPaymentFrame || hasPaymentInputs()) return 'PAYMENT';
    if (isAddressFrame || hasAddressInputs()) return 'ADDRESS';
    return initialFrameType || 'OTHER';
  }

  function shouldHandlePaymentMessage(msg) {
    return !!msg?.card && getRuntimeFrameType() === 'PAYMENT';
  }

  function shouldHandleAddressMessage(msg) {
    return !!msg?.billingInfo && getRuntimeFrameType() === 'ADDRESS';
  }

  function getFieldTiming(fieldKey, config = {}) {
    return SAF_TIMING.getFieldTiming(fieldKey, config);
  }

  function randomDelay(min, max, config = {}) {
    return SAF_TIMING.randomBetween(min, max, SAF_TIMING.getDelayOptions(config));
  }

  function setNativeValue(el, value) {
    const valueToSet = String(value ?? '');
    const prototype = Object.getPrototypeOf(el);
    const ownDescriptor = Object.getOwnPropertyDescriptor(el, 'value');
    const prototypeDescriptor = Object.getOwnPropertyDescriptor(prototype, 'value');

    if (prototypeDescriptor?.set && ownDescriptor?.set !== prototypeDescriptor.set) {
      prototypeDescriptor.set.call(el, valueToSet);
      return;
    }

    if (ownDescriptor?.set) {
      ownDescriptor.set.call(el, valueToSet);
      return;
    }

    if (nativeSetter && el instanceof HTMLInputElement) {
      nativeSetter.call(el, valueToSet);
      return;
    }

    el.value = valueToSet;
  }

  function dispatchKeyboardEvent(el, type, key) {
    try {
      el.dispatchEvent(new KeyboardEvent(type, {
        bubbles: true,
        cancelable: true,
        key,
        code: key.length === 1 ? `Key${key.toUpperCase()}` : 'Unidentified',
        keyCode: key.length === 1 ? key.charCodeAt(0) : 0,
        which: key.length === 1 ? key.charCodeAt(0) : 0
      }));
    } catch (error) {}
  }

  function dispatchInputEvent(el, inputType = 'insertText', data = null) {
    try {
      el.dispatchEvent(new InputEvent('input', {
        bubbles: true,
        cancelable: true,
        inputType,
        data
      }));
    } catch (error) {
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }

  function dispatchCommitEvents(el) {
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.dispatchEvent(new Event('blur', { bubbles: true }));
  }

  async function pauseAfterField(config, fieldKey = '') {
    const timing = getFieldTiming(fieldKey, config);
    await sleep(randomDelay(timing.transitionMinMs, timing.transitionMaxMs, config));
  }

  function expandSelectMatchKeys(value) {
    const raw = String(value || '').trim();
    if (!raw) return [];

    const keys = [];
    const push = (part) => {
      const normalized = normalizeText(part);
      if (normalized) keys.push(normalized);
      const compact = normalized.replace(/\s+/g, '');
      if (compact && compact !== normalized) keys.push(compact);
    };

    push(raw);

    // Stripe bilingual labels: "ไทย — English Name"
    String(raw).split(/\s*[—–|]\s*/).forEach((part) => push(part));

    // Drop common suffixes that billing files sometimes include
    const stripped = raw
      .replace(/\b(province|region|state|changwat|oblast|viloyat)\b/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (stripped && stripped !== raw) push(stripped);

    return Array.from(new Set(keys.filter(Boolean)));
  }

  // The local Thailand dataset follows official province spellings, while
  // Stripe's current Address Element uses three legacy English labels. Keep
  // the equivalences at the matcher boundary so existing/imported profiles
  // remain valid and both spellings verify after Stripe commits the option.
  const COUNTRY_ALIAS_GROUPS = Object.freeze([
    Object.freeze(['Pakistan', 'PK']),
    Object.freeze(['Thailand', 'TH']),
    Object.freeze(['Uzbekistan', 'UZ']),
    Object.freeze(['Myanmar', 'MM']),
    Object.freeze(['Singapore', 'SG'])
  ]);
  const STATE_ALIAS_GROUPS = Object.freeze([
    Object.freeze(['Chumphon', 'Chumpon']),
    Object.freeze(['Loburi', 'Lop Buri']),
    Object.freeze(['Phatthalung', 'Phattalung']),
    Object.freeze(['Punjab', 'پنجاب']),
    Object.freeze(['Sindh', 'سندھ']),
    Object.freeze(['Khyber Pakhtunkhwa', 'Khyber Pakhtoonkhwa', 'KPK', 'خیبر پختونخوا']),
    Object.freeze(['Balochistan', 'Baluchistan', 'بلوچستان']),
    Object.freeze(['Federal Capital', 'Islamabad Capital Territory', 'Islamabad', 'وفاقی دارالحکومت']),
    Object.freeze(['Azad Kashmir', 'Azad Jammu and Kashmir', 'AJK', 'آزاد کشمیر']),
    Object.freeze(['Gilgit Baltistan', 'Gilgit-Baltistan', 'GB', 'گلگت بلتستان'])
  ]);

  function expandAliasMatchKeys(value, groups) {
    const keys = new Set(expandSelectMatchKeys(value));

    for (const aliases of groups) {
      const aliasKeys = aliases.flatMap((alias) => expandSelectMatchKeys(alias));
      if (!aliasKeys.some((key) => keys.has(key))) continue;
      aliasKeys.forEach((key) => keys.add(key));
    }

    return Array.from(keys);
  }

  function expandFieldMatchKeys(value, fieldKey = '') {
    if (fieldKey === 'state') return expandAliasMatchKeys(value, STATE_ALIAS_GROUPS);
    if (fieldKey === 'country') return expandAliasMatchKeys(value, COUNTRY_ALIAS_GROUPS);
    return expandSelectMatchKeys(value);
  }

  function optionIdentityKeys(option, fieldKey = '') {
    if (!option) return [];
    const keys = [
      ...expandFieldMatchKeys(option.value, fieldKey),
      ...expandFieldMatchKeys(option.text, fieldKey),
      ...expandFieldMatchKeys(option.label, fieldKey)
    ];

    // Prefer English segment after em dash for bilingual option text.
    const text = String(option.text || option.label || '');
    const split = text.split(/\s*[—–]\s*/);
    if (split.length > 1) {
      keys.push(...expandFieldMatchKeys(split[split.length - 1], fieldKey));
    }

    return Array.from(new Set(keys.filter(Boolean)));
  }

  function selectHasUsableOptions(el) {
    if (!el || el.tagName !== 'SELECT') return false;
    return Array.from(el.options || []).some((option) => {
      if (!option || option.disabled) return false;
      const value = String(option.value || '').trim();
      const text = normalizeText(option.text || option.label || '');
      if (!value) return false;
      if (/^(select|province|state|region|choose)$/i.test(text)) return false;
      return true;
    });
  }

  // â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
  //  ERROR DETECTION inside iframe
  // â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
  let lastReportedError = '';
  let activeCycleId = 0;
  let billingCommitSequence = 0;
  const billingCommitWaiters = new Map();

  function waitForBillingFieldSettlement(fieldKey, config, committedAt) {
    if (config?.billingWholeField !== true) return Promise.resolve(true);
    const commitId = `billing-${activeCycleId}-${++billingCommitSequence}-${fieldKey}`;
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        billingCommitWaiters.delete(commitId);
        resolve(false);
      }, 20000);
      billingCommitWaiters.set(commitId, result => {
        clearTimeout(timer);
        billingCommitWaiters.delete(commitId);
        resolve(result === true);
      });
      postToParent({
        type: 'STRIPE_BILLING_FIELD_COMMITTED', fieldKey, cycleId: activeCycleId,
        commitId, committedAt
      });
    });
  }

  function isElementVisible(el) {
    if (!el) return false;
    if (el.getAttribute('aria-hidden') === 'true') return false;

    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;

    return el.getClientRects().length > 0;
  }

  function looksLikeErrorText(text) {
    const lower = (text || '').toLowerCase();
    return [
      'error',
      'invalid',
      'decline',
      'declined',
      'incorrect',
      'expired',
      'failed',
      'denied',
      'try a different',
      'not supported',
      'does not support',
      'support this type of purchase',
      'unable',
      'insufficient',
      'do not honor',
      'card type',
      'not accepted',
      "isn't accepted",
      'authentication required',
      'incomplete',
      'required',
      'could not authenticate',
      'choose a different payment method',
      'please try again',
      'ì˜¤ë¥˜',
      'ì‹¤íŒ¨',
      'ê±°ë¶€',
      'ê±°ë¶€ë˜ì—ˆìŠµë‹ˆë‹¤',
      'ì¸ì¦í•  ìˆ˜ ì—†ìŠµë‹ˆë‹¤',
      'ê²°ì œ ë°©ì‹ì„ ì¸ì¦í•  ìˆ˜ ì—†ìŠµë‹ˆë‹¤',
      'ë‹¤ë¥¸ ê²°ì œ ë°©ì‹ì„ ì„ íƒ',
      'ë‹¤ì‹œ ì‹œë„',
      'ì§€ì›ë˜ì§€ ì•ŠìŠµë‹ˆë‹¤'
    ].some(keyword => lower.includes(keyword));
  }

  function checkForErrors() {
    const errorSelectors = [
      '[class*="error" i]', '[class*="Error"]',
      '[role="alert"]', '[class*="invalid" i]',
      '[class*="decline" i]', '[class*="warning" i]',
      '[class*="message" i]:not([class*="Message--complete"])',
      'p[class*="Error"]', 'span[class*="Error"]',
      'div[class*="Error"]', '.FieldError'
    ];

    const errors = [];
    for (const sel of errorSelectors) {
      try {
        document.querySelectorAll(sel).forEach(el => {
          const text = el.textContent.trim();
          if (text.length > 3 && text.length < 300 && isElementVisible(el)) {
            if (looksLikeErrorText(text)) {
              errors.push(text);
            }
          }
        });
      } catch(e) {}
    }

    if (errors.length > 0) {
      const errorText = errors[0]; // Take first error
      if (errorText !== lastReportedError) {
        lastReportedError = errorText;
        console.log(`[SAF-iframe] ðŸ”´ Error detected: "${errorText}"`);
        postToParent({
          type: 'STRIPE_IFRAME_ERROR',
          frameType: getRuntimeFrameType(),
          error: errorText,
          cycleId: activeCycleId
        });
      }
      return errorText;
    }
    return null;
  }

  // Monitor DOM for new error elements continuously
  const observer = new MutationObserver(() => {
    checkForErrors();
  });

  observer.observe(document.body || document.documentElement, {
    childList: true,
    subtree: true,
    characterData: true
  });

  // Also check periodically (some errors are CSS-toggled, not DOM-added)
  setInterval(checkForErrors, 1500);

  // â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
  //  Diagnostic
  // â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
  function sendDiagnostic() {
    const inputs = Array.from(document.querySelectorAll('input, select, textarea')).map(el => ({
      tag: el.tagName, type: el.type, name: el.name, id: el.id,
      placeholder: el.placeholder,
      autocomplete: el.getAttribute('autocomplete'),
      visible: el.offsetParent !== null,
      ...(el.tagName === 'SELECT' ? {
        optionCount: el.options.length,
        options: Array.from(el.options).slice(0, 10).map(o => ({ v: o.value, t: o.text.substring(0, 40) }))
      } : {})
    }));
    const data = { frameType: getRuntimeFrameType(), initialFrameType, url: url.substring(0, 120), inputs, inputCount: inputs.length };
    console.log(`[SAF-iframe] Diagnostic:`, data);
    postToParent({ type: 'STRIPE_IFRAME_DIAGNOSTIC', data });
  }

  setTimeout(sendDiagnostic, 1500);

  // â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
  //  Typing simulation
  // â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
  async function typeInto(el, text, config = {}, fieldKey = '') {
    if (!el) return false;
    if (el.disabled || el.readOnly) return false;
    const fieldId = el.id || el.name || '?';
    const finalText = String(text ?? '');
    if (el.tagName === 'SELECT') return selectOption(el, finalText, config, fieldKey);
    text = finalText;
    const timingConfig = getTimingConfig(config);
    const timing = getFieldTiming(fieldKey, timingConfig);
    const wholeBillingValue = timingConfig.billingWholeField === true && [
      'fullName', 'city', 'address1', 'address2', 'postalCode'
    ].includes(fieldKey);
    console.log(`[SAF-iframe] Typing field ${fieldId}`);

    el.scrollIntoView({ block: 'center' });
    await sleep(30);
    el.focus();
    el.click();
    el.dispatchEvent(new Event('focus', { bubbles: true }));

    if (!wholeBillingValue) {
      setNativeValue(el, '');
      dispatchInputEvent(el, 'deleteContentBackward');
      await sleep(40);
    }

    await SAF_TIMING.typeIntoField(el, finalText, timing, {
      focus: false,
      clearBeforeTyping: false,
      wholeValue: wholeBillingValue,
      config: timingConfig,
      sleep,
      getValue: (input) => String(input.value || ''),
      setValue: setNativeValue,
      dispatchKeyboardEvent,
      dispatchInputEvent: (input, char) => dispatchInputEvent(input, 'insertText', char),
      dispatchChangeEvent: dispatchCommitEvents
    });
    console.log(`[SAF-iframe] âœ“ ${fieldId} done (len=${el.value.length})`);
    return true;
  }

  async function typeIntoBillingField(el, text, config = {}, fieldKey = '') {
    if (!el) return false;
    const timingConfig = getTimingConfig(config);
    const committedAt = Date.now();
    const trustedClient = globalThis.StripeAutofillTrustedBilling;
    let filled = null;
    if (trustedClient?.fill) {
      const timing = getFieldTiming(fieldKey, timingConfig);
      const trusted = await trustedClient.fill(el, text, fieldKey, timing, timingConfig);
      if (trusted !== null) {
        console.log(`[SAF-iframe] Trusted billing ${fieldKey} ${trusted ? 'complete' : 'failed'}`);
        filled = trusted;
      } else {
        console.log(`[SAF-iframe] Trusted billing ${fieldKey} unavailable; using DOM fallback`);
      }
    }
    if (filled === null) filled = await typeInto(el, text, timingConfig, fieldKey);
    if (!filled) return false;
    const settled = await waitForBillingFieldSettlement(fieldKey, timingConfig, committedAt);
    if (!settled) console.log(`[SAF-iframe] Billing tax gate failed for ${fieldKey}`);
    return settled;
  }

  // â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
  //  Select dropdown
  // â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
  function findMatchingSelectOption(el, value, { exactOnly = false, fieldKey = '' } = {}) {
    if (!el || el.tagName !== 'SELECT') return null;
    const opts = Array.from(el.options || []).filter((option) => option && !option.disabled);
    const wantedKeys = expandFieldMatchKeys(value, fieldKey);
    if (!wantedKeys.length) return null;

    let best = null;
    let bestScore = 0;

    for (const option of opts) {
      const optionKeys = optionIdentityKeys(option, fieldKey);
      if (!optionKeys.length) continue;

      let score = 0;
      for (const wanted of wantedKeys) {
        if (optionKeys.includes(wanted)) {
          // Exact key hit. Prefer raw option.value matches.
          const valueKey = normalizeText(option.value);
          score = Math.max(score, valueKey === wanted ? 100 : 90);
          continue;
        }

        if (exactOnly) continue;

        for (const optionKey of optionKeys) {
          if (optionKey.length < 2 || wanted.length < 2) continue;
          if (optionKey.includes(wanted) && wanted.length >= 3) {
            score = Math.max(score, 55);
          } else if (wanted.includes(optionKey) && optionKey.length >= 3) {
            score = Math.max(score, 45);
          }
        }
      }

      if (score > bestScore) {
        bestScore = score;
        best = option;
      }
    }

    return bestScore > 0 ? best : null;
  }

  async function selectOption(el, value, config = {}, fieldKey = '') {
    if (!el || el.tagName !== 'SELECT') return false;
    // State and country choices must resolve to a complete normalized label,
    // ISO alias or explicitly declared bilingual alias. Partial text can select
    // a different country/province (for example PA for Pakistan).
    const opt = findMatchingSelectOption(el, value, {
      exactOnly: fieldKey === 'country' || fieldKey === 'state',
      fieldKey
    });

    if (opt) {
      const timingConfig = getTimingConfig(config);
      const committedAt = Date.now();
      const trustedClient = globalThis.StripeAutofillTrustedBilling;
      if (trustedClient?.select) {
        const timing = getFieldTiming(fieldKey, timingConfig);
        const trusted = await trustedClient.select(el, opt, fieldKey, timing, timingConfig);
        if (trusted !== null) {
          console.log(`[SAF-iframe] Trusted billing ${fieldKey || 'select'} ${trusted ? 'complete' : 'failed'}`);
          if (!trusted) return false;
          return waitForBillingFieldSettlement(fieldKey, timingConfig, committedAt);
        }
        console.log(`[SAF-iframe] Trusted billing ${fieldKey || 'select'} unavailable; using DOM fallback`);
      }
      el.focus();
      el.dispatchEvent(new Event('focus', { bubbles: true }));
      setNativeValue(el, opt.value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      el.dispatchEvent(new Event('blur', { bubbles: true }));
      await pauseAfterField(timingConfig, fieldKey);
      console.log(`[SAF-iframe] Selected ${fieldKey || 'field'} option -> ${opt.value}`);
      return waitForBillingFieldSettlement(fieldKey, timingConfig, committedAt);
    }
    console.log(`[SAF-iframe] No option match for ${fieldKey || 'field'}: ${String(value || '').slice(0, 80)}`);
    return false;
  }

  function $(sel) { return document.querySelector(sel); }

  const PAYMENT_SELECTORS = Object.freeze({
    number: Object.freeze([
      '#payment-numberInput',
      '#Field-numberInput',
      'input[name="number"]',
      'input[name="cardnumber"]',
      'input[name="cardNumber"]',
      'input[name="card_number"]',
      'input[autocomplete="cc-number"]'
    ]),
    expiry: Object.freeze([
      '#payment-expiryInput',
      '#Field-expiryInput',
      'input[name="expiry"]',
      'input[name="exp-date"]',
      'input[name="expDate"]',
      'input[autocomplete="cc-exp"]'
    ]),
    cvc: Object.freeze([
      '#payment-cvcInput',
      '#Field-cvcInput',
      'input[name="cvc"]',
      'input[name="cvv"]',
      'input[autocomplete="cc-csc"]'
    ])
  });

  function firstVisible(selectors = []) {
    for (const selector of selectors) {
      const el = $(selector);
      if (el && el.isConnected !== false && isElementVisible(el) && !el.disabled) return el;
    }
    return null;
  }

  function getPaymentFields() {
    return {
      number: firstVisible(PAYMENT_SELECTORS.number),
      expiry: firstVisible(PAYMENT_SELECTORS.expiry),
      cvc: firstVisible(PAYMENT_SELECTORS.cvc)
    };
  }

  function readFieldValue(el) {
    if (!el) return '';
    if (el.tagName === 'SELECT') {
      const selected = el.selectedOptions?.[0];
      return String(el.value || selected?.text || '').trim();
    }
    return String(el.value || '').trim();
  }

  function fieldMatchesExpected(el, expectedValue, fieldKey = '') {
    const expectedKeys = expandFieldMatchKeys(expectedValue, fieldKey);
    if (!expectedKeys.length) return true;
    if (!el) return false;

    if (el.tagName === 'SELECT') {
      const selected = el.selectedOptions?.[0];
      if (!selected || !String(el.value || selected.value || '').trim()) return false;
      const actualKeys = optionIdentityKeys(selected, fieldKey);
      return expectedKeys.some((key) => actualKeys.includes(key));
    }

    const actual = normalizeText(el.value);
    if (!actual) return false;
    return expectedKeys.includes(actual);
  }

  const ADDRESS_STATE_SELECTORS = [
    '#billingAddress-administrativeAreaInput',
    '#shippingAddress-administrativeAreaInput',
    'select[name="administrativeArea"]',
    'input[name="administrativeArea"]',
    'select[autocomplete="billing address-level1"]',
    'input[autocomplete="billing address-level1"]',
    'select[autocomplete="shipping address-level1"]',
    'input[autocomplete="shipping address-level1"]'
  ];
  const ADDRESS_STATE_FILL_TIMEOUT_MS = 10000;
  const ADDRESS_STATE_NO_MATCH_GRACE_MS = 2000;

  function getAllAddressStateCandidates() {
    const candidates = [];
    const seen = new Set();

    for (const selector of ADDRESS_STATE_SELECTORS) {
      const matches = typeof document.querySelectorAll === 'function'
        ? Array.from(document.querySelectorAll(selector))
        : [];
      if (matches.length === 0) {
        const fallback = document.querySelector(selector);
        if (fallback) matches.push(fallback);
      }

      for (const el of matches) {
        if (!el || seen.has(el)) continue;
        seen.add(el);
        candidates.push(el);
      }
    }

    return candidates;
  }

  function getAddressStateCandidates() {
    return getAllAddressStateCandidates().filter((el) => (
      el.isConnected !== false && isElementVisible(el) && !el.disabled
    ));
  }

  function isPakistanStateAbsent(billing = {}) {
    if (normalizeText(billing.country) !== 'pakistan') return false;
    // A province is optional only when the rendered form has no recognized
    // province control at all. Existing hidden/disabled controls remain
    // blocking because skipping them would conceal an incomplete checkout.
    return getAllAddressStateCandidates().length === 0;
  }

  function getAddressStateField(expectedValue = '') {
    const candidates = getAddressStateCandidates();
    if (!expectedValue) return candidates[0] || null;

    return candidates.find((el) => fieldMatchesExpected(el, expectedValue, 'state'))
      || candidates.find((el) => el.tagName === 'SELECT' && !!findMatchingSelectOption(el, expectedValue, {
        exactOnly: true,
        fieldKey: 'state'
      }))
      || candidates[0]
      || null;
  }

  async function isAddressStateStable(value, checks = 4, interval = 120) {
    for (let index = 0; index < checks; index += 1) {
      if (index > 0) await sleep(interval);
      const current = getAddressStateField(value);
      if (!current || !fieldMatchesExpected(current, value, 'state')) return false;
    }
    return true;
  }

  let lastAddressStateDiagnostic = null;

  function buildAddressStateDiagnostic(value, outcome, attempts, startedAt) {
    const controls = getAllAddressStateCandidates().slice(0, 6).map((el) => ({
      tag: String(el.tagName || '').toLowerCase(),
      id: String(el.id || '').slice(0, 100),
      name: String(el.name || el.getAttribute?.('name') || '').slice(0, 100),
      role: String(el.getAttribute?.('role') || '').slice(0, 60),
      autocomplete: String(el.getAttribute?.('autocomplete') || '').slice(0, 100),
      connected: el.isConnected !== false,
      visible: isElementVisible(el),
      disabled: !!el.disabled,
      optionCount: el.tagName === 'SELECT' ? Number(el.options?.length || 0) : 0,
      usableOptions: el.tagName === 'SELECT' ? selectHasUsableOptions(el) : false,
      matchingOption: el.tagName === 'SELECT' ? !!findMatchingSelectOption(el, value, {
        exactOnly: true,
        fieldKey: 'state'
      }) : false,
      value: readFieldValue(el).slice(0, 80)
    }));

    return {
      outcome,
      policyVersion: 'pk-state-exact-v3',
      expected: String(value || '').slice(0, 80),
      attempts,
      elapsedMs: Math.max(0, Date.now() - startedAt),
      controlCount: controls.length,
      availableControlCount: controls.filter((control) => (
        control.connected && control.visible && !control.disabled
      )).length,
      controls
    };
  }

  async function fillAddressState(value, config, timeout = ADDRESS_STATE_FILL_TIMEOUT_MS) {
    const startedAt = Date.now();
    const attemptedInputs = new WeakSet();
    let lastStateField = null;
    let attempts = 0;
    let lastOutcome = 'control-not-found';
    let unmatchedField = null;
    let unmatchedSignature = '';
    let unmatchedSince = 0;

    const finish = (success, outcome) => {
      lastAddressStateDiagnostic = buildAddressStateDiagnostic(value, outcome, attempts, startedAt);
      console.log(
        `[SAF-iframe] State fill ${success ? 'complete' : 'failed'}: ` +
        `outcome=${outcome}, attempts=${attempts}, elapsedMs=${Date.now() - startedAt}, ` +
        `controls=${lastAddressStateDiagnostic.controlCount}`
      );
      return success;
    };

    while ((Date.now() - startedAt) < timeout) {
      attempts += 1;
      const stateEl = getAddressStateField(value);
      if (stateEl && !stateEl.disabled) {
        lastStateField = stateEl;

        if (stateEl.tagName === 'SELECT') {
          if (!selectHasUsableOptions(stateEl)) {
            lastOutcome = 'options-not-ready';
            await sleep(100);
            continue;
          }
          if (fieldMatchesExpected(stateEl, value, 'state')) {
            if (await isAddressStateStable(value)) return finish(true, 'already-set');
            lastOutcome = 'selection-not-stable';
          }
          const matchingOption = findMatchingSelectOption(stateEl, value, {
            exactOnly: true,
            fieldKey: 'state'
          });
          if (matchingOption) {
            unmatchedField = null;
            unmatchedSignature = '';
            unmatchedSince = 0;
            const selected = await selectOption(stateEl, value, config, 'state');
            if (selected && await isAddressStateStable(value)) return finish(true, 'stable');
            lastOutcome = 'selection-not-stable';
          } else {
            lastOutcome = 'no-option-match';
            const options = Array.from(stateEl.options || []);
            const signature = `${options.length}:${options.map((option) => option.value).join('|')}`;
            if (stateEl !== unmatchedField || signature !== unmatchedSignature) {
              unmatchedField = stateEl;
              unmatchedSignature = signature;
              unmatchedSince = Date.now();
            } else if ((Date.now() - unmatchedSince) >= ADDRESS_STATE_NO_MATCH_GRACE_MS) {
              return finish(false, 'no-option-match');
            }
          }
        } else if (stateEl.tagName === 'INPUT') {
          if (attemptedInputs.has(stateEl) && fieldMatchesExpected(stateEl, value, 'state')) {
            if (await isAddressStateStable(value)) return finish(true, 'stable');
          } else if (!attemptedInputs.has(stateEl)) {
            attemptedInputs.add(stateEl);
            const typed = await typeIntoBillingField(stateEl, value, config, 'state');
            if (typed && await isAddressStateStable(value)) return finish(true, 'stable');
          }
          lastOutcome = 'input-not-committed';
        }
      } else {
        const knownControls = getAllAddressStateCandidates();
        lastOutcome = knownControls.length > 0 ? 'control-unavailable' : 'control-not-found';
      }

      await sleep(100);
    }

    const stable = !!lastStateField && await isAddressStateStable(value);
    return finish(stable, stable ? 'stable-at-timeout' : lastOutcome);
  }

  function fieldLabel(el, fallback = 'field') {
    return String(
      el?.getAttribute?.('aria-label') ||
      el?.placeholder ||
      el?.name ||
      el?.id ||
      fallback
    ).trim().toLowerCase();
  }

  function isEmailControl(el) {
    const type = normalizeText(el?.type || el?.getAttribute?.('type'));
    if (type === 'email') return true;

    const inputMode = normalizeText(el?.inputMode || el?.getAttribute?.('inputmode'));
    if (inputMode === 'email') return true;

    const autocompleteTokens = normalizeText(el?.getAttribute?.('autocomplete'))
      .split(/\s+/)
      .filter(Boolean);
    if (autocompleteTokens.includes('email')) return true;

    const descriptor = [
      el?.name,
      el?.id,
      el?.getAttribute?.('aria-label'),
      el?.getAttribute?.('placeholder'),
      el?.getAttribute?.('data-elements-stable-field-name'),
      el?.getAttribute?.('data-testid'),
      Array.from(el?.labels || []).map((label) => (
        label?.innerText || label?.textContent || ''
      )).join(' ')
    ].map(normalizeText).filter(Boolean).join(' ');

    return descriptor.includes('email') || descriptor.includes('e mail');
  }

  function createMissingTracker() {
    const missingFields = [];
    const seen = new Set();

    return {
      missingFields,
      add(label) {
        const key = String(label || '').trim().toLowerCase();
        if (!key || seen.has(key)) return;
        seen.add(key);
        missingFields.push(key);
      }
    };
  }

  async function verifyCompletion(checkFn, settleMs, attempts = 3) {
    let state = checkFn();

    for (let attempt = 1; attempt < attempts; attempt += 1) {
      await sleep(settleMs);
      state = checkFn();
    }

    return state;
  }

  async function waitForElement(resolver, timeout = 6000) {
    const startedAt = Date.now();
    while ((Date.now() - startedAt) < timeout) {
      const el = resolver();
      if (el && el.isConnected !== false && isElementVisible(el) && !el.disabled) return el;
      await sleep(60);
    }
    const el = resolver();
    return el && el.isConnected !== false && isElementVisible(el) && !el.disabled ? el : null;
  }

  function inspectPaymentCompletion(card = {}) {
    const tracker = createMissingTracker();
    const expectedNumber = String(card.number || '').replace(/\D/g, '');
    const expectedExpiry = String(card.expiry || '').replace(/\D/g, '');
    const expectedCvc = String(card.cvc || '').replace(/\D/g, '');

    const fields = getPaymentFields();
    const numEl = fields.number;
    const expEl = fields.expiry;
    const cvcEl = fields.cvc;

    const numberValue = readFieldValue(numEl).replace(/\D/g, '');
    const expiryValue = readFieldValue(expEl).replace(/\D/g, '');
    const cvcValue = readFieldValue(cvcEl).replace(/\D/g, '');

    if (expectedNumber && !numEl) {
      tracker.add('card number');
    } else if (numEl && expectedNumber) {
      const last4 = expectedNumber.slice(-Math.min(4, expectedNumber.length));
      const looksComplete = numberValue.length >= Math.min(expectedNumber.length, 12) &&
        (!last4 || numberValue.endsWith(last4));
      if (!looksComplete) tracker.add('card number');
    }

    if (expectedExpiry && !expEl) {
      tracker.add('expiry');
    } else if (expEl && expectedExpiry) {
      const looksComplete = expiryValue === expectedExpiry || expiryValue.length >= expectedExpiry.length;
      if (!looksComplete) tracker.add('expiry');
    }

    if (expectedCvc && !cvcEl) {
      tracker.add('cvc');
    } else if (cvcEl && expectedCvc) {
      const looksComplete = cvcValue.length >= Math.min(expectedCvc.length, 3);
      if (!looksComplete) tracker.add('cvc');
    }

    return {
      complete: tracker.missingFields.length === 0,
      missingFields: tracker.missingFields,
      snapshot: {
        numberLength: numberValue.length,
        expiryLength: expiryValue.length,
        cvcLength: cvcValue.length
      }
    };
  }

  function inspectAddressCompletion(billing = {}) {
    const tracker = createMissingTracker();

    const checkExpectedField = (value, label, resolver, fieldKey = '') => {
      if (!value) return;
      const el = resolver();
      if (!el || !fieldMatchesExpected(el, value, fieldKey)) tracker.add(label);
    };

    checkExpectedField(billing.fullName, 'name', () => $('#billingAddress-nameInput') || $('input[name="name"]'), 'fullName');
    const countryField = $('#billingAddress-countryInput') || $('select[name="country"]');
    // Some hosted checkout variants lock the session country and omit the
    // country control entirely. Only validate country when the current form
    // actually renders a control for it.
    if (countryField) {
      checkExpectedField(billing.country, 'country', () => countryField, 'country');
    }
    if (billing.doSi && !isPakistanStateAbsent(billing) &&
        !fieldMatchesExpected(getAddressStateField(billing.doSi), billing.doSi, 'state')) {
      tracker.add('state');
    }
    checkExpectedField(billing.city, 'city', () => $('#billingAddress-localityInput') || $('input[name="locality"]'), 'city');
    checkExpectedField(billing.address1, 'address line 1', () => $('#billingAddress-addressLine1Input') || $('input[name="addressLine1"]'), 'address1');
    checkExpectedField(billing.address2, 'address line 2', () => $('#billingAddress-addressLine2Input') || $('input[name="addressLine2"]'), 'address2');
    checkExpectedField(billing.postalCode, 'postal code', () => $('#billingAddress-postalCodeInput') || $('input[name="postalCode"]'), 'postalCode');
    document.querySelectorAll('input, select, textarea').forEach((el) => {
      if (!isElementVisible(el) || el.disabled) return;
      // Email is intentionally outside this extension's address contract.
      if (isEmailControl(el)) return;
      const required = el.required || String(el.getAttribute('aria-required') || '').toLowerCase() === 'true';
      if (!required) return;
      if (readFieldValue(el)) return;
      tracker.add(fieldLabel(el, 'required field'));
    });

    return {
      complete: tracker.missingFields.length === 0,
      missingFields: tracker.missingFields
    };
  }

  const REPAIRABLE_ADDRESS_FIELDS = Object.freeze([
    Object.freeze({
      billingKey: 'fullName', resultKey: 'name', label: 'name',
      resolver: () => $('#billingAddress-nameInput') || $('input[name="name"]')
    }),
    Object.freeze({
      billingKey: 'city', resultKey: 'city', label: 'city',
      resolver: () => $('#billingAddress-localityInput') || $('input[name="locality"]')
    }),
    Object.freeze({
      billingKey: 'address1', resultKey: 'address1', label: 'address line 1',
      resolver: () => $('#billingAddress-addressLine1Input') || $('input[name="addressLine1"]')
    }),
    Object.freeze({
      billingKey: 'address2', resultKey: 'address2', label: 'address line 2',
      resolver: () => $('#billingAddress-addressLine2Input') || $('input[name="addressLine2"]')
    }),
    Object.freeze({
      billingKey: 'postalCode', resultKey: 'postalCode', label: 'postal code',
      resolver: () => $('#billingAddress-postalCodeInput') || $('input[name="postalCode"]')
    })
  ]);

  async function repairCurrentAddressFields(billing, completion, timingConfig, results) {
    const missing = new Set(completion?.missingFields || []);
    const repaired = [];

    for (const field of REPAIRABLE_ADDRESS_FIELDS) {
      const expected = billing[field.billingKey];
      if (!expected || !missing.has(field.label)) continue;

      // Province selection can replace Stripe's address inputs. Resolve the
      // current node instead of writing through a stale element reference.
      const el = await waitForElement(field.resolver, 2000);
      if (!el || fieldMatchesExpected(el, expected, field.billingKey)) continue;

      results[field.resultKey] = await typeIntoBillingField(
        el, expected, timingConfig, field.billingKey
      );
      if (results[field.resultKey]) repaired.push(field.label);
    }

    return repaired;
  }

  async function reconcileAddressAfterState(billing, timingConfig, results, completion) {
    const settleMs = computeSettleDelay(getSettleTypingDelay(timingConfig), 80, 40, 150);
    let current = completion;

    // Two bounded passes cover both directions of Stripe's rerender: choosing
    // a province can rebuild text inputs, and committing a rebuilt input can
    // in turn replace the province control.
    for (let pass = 0; pass < 2 && !current.complete; pass += 1) {
      let changed = false;

      if (billing.doSi && results.doSi === true && current.missingFields.includes('state') &&
          !isPakistanStateAbsent(billing)) {
        console.log('[SAF-iframe] State changed during verification; repairing current control');
        results.doSi = await fillAddressState(billing.doSi, timingConfig, 4000);
        changed = true;
      }

      const repaired = await repairCurrentAddressFields(billing, current, timingConfig, results);
      if (repaired.length) {
        console.log(`[SAF-iframe] Repaired address fields after province rerender: ${repaired.join(', ')}`);
        changed = true;
      }

      if (!changed) break;
      current = await verifyCompletion(() => inspectAddressCompletion(billing), settleMs);
    }

    return current;
  }

  // â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
  //  FILL PAYMENT
  // â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
  async function fillPayment(card, config) {
    console.log('[SAF-iframe] === Filling payment ===');
    lastReportedError = ''; // Reset error state
    const r = {};
    const timingConfig = getTimingConfig(config);
    const settleTypingDelay = getSettleTypingDelay(timingConfig);

    const fields = getPaymentFields();
    r.cardNumber = await typeInto(fields.number, card.number, timingConfig, 'cardNumber');

    r.cardExpiry = await typeInto(fields.expiry, card.expiry.replace('/', ''), timingConfig, 'cardExpiry');

    r.cardCvc = await typeInto(fields.cvc, card.cvc, timingConfig, 'cardCvc');

    r.completion = await verifyCompletion(
      () => inspectPaymentCompletion(card),
      computeSettleDelay(settleTypingDelay, 80, 40, 150)
    );
    if (!r.completion.complete) {
      console.log(`[SAF-iframe] Payment incomplete: ${r.completion.missingFields.join(', ')}`);
    }

    // Check for immediate validation errors (e.g. "card type not accepted")
    const immediateError = checkForErrors();
    if (immediateError) {
      r.validationError = immediateError;
      console.log(`[SAF-iframe] âš  Validation error after filling: ${immediateError}`);
    }

    console.log('[SAF-iframe] Payment results:', r);
    return r;
  }

  // â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
  //  FILL ADDRESS
  // â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
  async function fillAddress(billing, config) {
    console.log('[SAF-iframe] === Filling address ===');
    const r = {};
    lastAddressStateDiagnostic = null;
    const timingConfig = getTimingConfig(config);
    const settleTypingDelay = getSettleTypingDelay(timingConfig);

    if (billing.fullName) {
      const el = $('#billingAddress-nameInput') || $('input[name="name"]');
      if (el) r.name = await typeIntoBillingField(el, billing.fullName, timingConfig, 'fullName');
    }

    if (billing.city) {
      const el = $('#billingAddress-localityInput') || $('input[name="locality"]');
      if (el) r.city = await typeIntoBillingField(el, billing.city, timingConfig, 'city');
    }

    if (billing.address1) {
      const el = $('#billingAddress-addressLine1Input') || $('input[name="addressLine1"]');
      if (el) r.address1 = await typeIntoBillingField(el, billing.address1, timingConfig, 'address1');
    }

    const address2El = $('#billingAddress-addressLine2Input') || $('input[name="addressLine2"]');
    if (address2El) r.address2 = await typeIntoBillingField(address2El, billing.address2 || '', timingConfig, 'address2');

    if (billing.postalCode) {
      const el = $('#billingAddress-postalCodeInput') || $('input[name="postalCode"]');
      if (el) r.postalCode = await typeIntoBillingField(el, billing.postalCode, timingConfig, 'postalCode');
    }

    // Stripe can rebuild state again after city/postal typing. Fill it last;
    // this one routine waits for the current control, matching options and a
    // stable committed value under a single deadline.
    if (billing.doSi) {
      r.doSi = await fillAddressState(billing.doSi, timingConfig, ADDRESS_STATE_FILL_TIMEOUT_MS);
    }

    r.completion = await verifyCompletion(
      () => inspectAddressCompletion(billing),
      computeSettleDelay(settleTypingDelay, 80, 40, 150)
    );
    r.completion = await reconcileAddressAfterState(
      billing, timingConfig, r, r.completion
    );
    // Checkout supplies the country by default. Read its final value only;
    // changing it can rebuild the address form and discard other field values.
    // A missing control means this checkout fixed the country at session level.
    const countryField = $('#billingAddress-countryInput') || $('select[name="country"]');
    r.countryNotApplicable = !!billing.country && !countryField;
    if (billing.country && countryField) {
      r.country = fieldMatchesExpected(
        countryField, billing.country, 'country'
      );
    }
    if (r.countryNotApplicable) {
      console.log('[SAF-iframe] Country control not rendered; checkout country is fixed');
    }
    if (billing.country && !r.countryNotApplicable && r.country === false) {
      r.completion.complete = false;
      if (!r.completion.missingFields.includes('country')) {
        r.completion.missingFields.push('country');
      }
    }
    r.stateNotApplicable = !!billing.doSi && isPakistanStateAbsent(billing);
    if (r.stateNotApplicable) {
      if (lastAddressStateDiagnostic &&
          ['control-not-found', 'control-unavailable'].includes(lastAddressStateDiagnostic.outcome)) {
        lastAddressStateDiagnostic.outcome = 'not-present-for-pakistan';
      }
      // The optional state decision is made against the final rendered form.
      // Verification may have observed an earlier rerender, so reconcile only
      // this field; every other missing field stays blocking.
      r.completion.missingFields = r.completion.missingFields.filter((field) => field !== 'state');
      r.completion.complete = r.completion.missingFields.length === 0;
    }
    if (billing.doSi && r.doSi !== true && !r.stateNotApplicable) {
      r.completion.complete = false;
      if (!r.completion.missingFields.includes('state')) {
        r.completion.missingFields.push('state');
      }
    }
    if (billing.doSi && lastAddressStateDiagnostic) {
      r.stateDiagnostic = lastAddressStateDiagnostic;
      r.completion.diagnostics = {
        ...(r.completion.diagnostics || {}),
        state: lastAddressStateDiagnostic
      };
    }
    if (!r.completion.complete) {
      console.log(`[SAF-iframe] Address incomplete: ${r.completion.missingFields.join(', ')}`);
    }

    console.log('[SAF-iframe] Address results:', r);
    return r;
  }

  // â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
  //  CLEAR PAYMENT FIELDS (for next card)
  // â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
  async function clearPaymentFields() {
    console.log('[SAF-iframe] Clearing payment fields...');
    lastReportedError = '';

    for (const el of Object.values(getPaymentFields()).filter(Boolean)) {
      el.focus();
      setNativeValue(el, '');
      dispatchInputEvent(el, 'deleteContentBackward');
      dispatchCommitEvents(el);
      await sleep(30);
    }
    console.log('[SAF-iframe] âœ“ Cleared');
  }

  // â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
  //  MESSAGE LISTENER
  // â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
  window.addEventListener('message', async (event) => {
    if (event.source !== window.parent) return;
    if (parentOrigin && event.origin !== parentOrigin) return;
    const msg = event.data;
    if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return;
    if (!msg.type.startsWith('STRIPE_')) return;

    if (msg.type === 'STRIPE_BILLING_FIELD_SETTLED') {
      const commitId = String(msg.commitId || '');
      const waiter = billingCommitWaiters.get(commitId);
      if (waiter && Number(msg.cycleId) === activeCycleId) waiter(msg.ok === true);
      return;
    }

    if (msg.type === 'STRIPE_AUTOFILL_DATA') {
      const runtimeFrameType = getRuntimeFrameType();
      console.log(`[SAF-iframe] Received fill command (${runtimeFrameType})`);
      try {
        let results = {};
        const timingConfig = getTimingConfig(msg.config || { typeDelay: msg.typeDelay });
        activeCycleId = Number(msg.cycleId) || 0;

        if (runtimeFrameType === 'PAYMENT' && msg.card) {
          results = await fillPayment(msg.card, timingConfig);
        }
        if (runtimeFrameType === 'ADDRESS' && msg.billingInfo) {
          results = await fillAddress(msg.billingInfo, timingConfig);
        }

        postToParent({
          type: 'STRIPE_AUTOFILL_DONE', frameType: runtimeFrameType, results, success: true, cycleId: msg.cycleId || 0
        });
      } catch (err) {
        console.error(`[SAF-iframe] Error:`, err);
        postToParent({
          type: 'STRIPE_AUTOFILL_DONE', frameType: getRuntimeFrameType(), success: false, error: err.message, cycleId: msg.cycleId || 0
        });
      }
    }

    if (msg.type === 'STRIPE_AUTOFILL_CLEAR' && getRuntimeFrameType() === 'PAYMENT') {
      await clearPaymentFields();
      postToParent({
        type: 'STRIPE_AUTOFILL_CLEARED',
        frameType: getRuntimeFrameType(),
        cycleId: msg.cycleId || 0
      });
    }

    if (msg.type === 'STRIPE_AUTOFILL_INSPECT') {
      try {
        let results = {};

        const runtimeFrameType = getRuntimeFrameType();
        if (runtimeFrameType === 'PAYMENT' && msg.card) {
          results = { completion: inspectPaymentCompletion(msg.card) };
        }
        if (runtimeFrameType === 'ADDRESS' && msg.billingInfo) {
          results = { completion: inspectAddressCompletion(msg.billingInfo) };
        }

        postToParent({
          type: 'STRIPE_AUTOFILL_INSPECTED',
          frameType: runtimeFrameType,
          results,
          success: true,
          cycleId: msg.cycleId || 0
        });
      } catch (err) {
        postToParent({
          type: 'STRIPE_AUTOFILL_INSPECTED',
          frameType: getRuntimeFrameType(),
          success: false,
          error: err.message,
          cycleId: msg.cycleId || 0
        });
      }
    }

    if (msg.type === 'STRIPE_CHECK_ERRORS') {
      const err = checkForErrors();
      postToParent({
        type: 'STRIPE_ERROR_REPORT',
        frameType: getRuntimeFrameType(),
        error: err || null,
        cycleId: activeCycleId
      });
    }

    if (msg.type === 'STRIPE_AUTOFILL_DIAGNOSTIC') sendDiagnostic();
  });

  postToParent({ type: 'STRIPE_IFRAME_READY', frameType: getRuntimeFrameType(), initialFrameType });
  console.log(`[SAF-iframe] Ready (${getRuntimeFrameType()}) âœ“`);
})();


