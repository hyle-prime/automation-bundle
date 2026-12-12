(() => {
  const SAF_CONTENT_VERSION = '1.0.81';
  const STRIPE_FRAME_ORIGIN = 'https://js.stripe.com';
  const STRIPE_FRAME_RESPONSE_TIMEOUT_MS = Object.freeze({
    PAYMENT: 60000,
    ADDRESS: 120000
  });
  if (window.__stripeAutoFillLoaded) {
    const loadedVersion = window.__stripeAutoFillVersion || 'legacy';
    console.log(`[SAF] Already loaded v${loadedVersion}; reload the page to activate v${SAF_CONTENT_VERSION}`);
    return;
  }
  window.__stripeAutoFillLoaded = true;
  window.__stripeAutoFillVersion = SAF_CONTENT_VERSION;

  let stopRequested = false;
  let stopRequestVersion = 0;
  let lastStripeError = null;
  let iframeError = null;
  let pageBridgeError = null;
  let pageBridgeSuccess = null;
  let pageBridgeOfferUnavailable = null;
  const billingTaxState = {
    version: 0, inFlight: new Set(), starts: { taxes: 0, update_tax_id: 0 },
    ends: { taxes: 0, update_tax_id: 0 }, failures: 0, requests: new Map()
  };
  const billingTaxWaiters = new Set();
  let billingTaxWaitDepth = 0;
  let lastBillingTaxWaitCode = '';
  let lastSubmitContext = null;
  let lastSubmitStartedUrl = '';
  let lastSubmitResultBaseline = null;
  let submitPageErrorTracker = null;
  let activeSubmitToken = 0;
  let submitTokenSequence = 0;
  let activeSubmitFillCycleId = 0;
  let submitResultPending = false;
  let activeAsyncFillCycleId = 0;
  let fillResultPending = false;
  let activeFillCycleId = 0;
  let activeClearCycleId = 0;
  let activeInspectCycleId = 0;
  let armedFillCycleId = 0;
  let pendingMultiTabSubmitTurn = null;
  // A multi-tab dispatch can succeed in this document even when its response
  // is lost on the way back to the coordinator. Remember acceptance before
  // starting any asynchronous work so a retry with the same session is a
  // read-only acknowledgement instead of a second autofill run.
  let acceptedDirectMultiTabSessionId = '';
  const submitReadinessWakeups = new Set();
  let knownAuxiliaryIframes = new WeakSet();
  let popupChallengeDetectedAt = 0;
  let popupChallengeMessage = '';
  let popupChallengeType = '';  // '3ds' | 'captcha' | 'unknown'
  let lastCardPreview = null;
  let cardLogs = [];
  const submitReadyTimeoutMs = 1000000;
  const submitResultTimeoutMs = 1000000;
  const STATUS_HISTORY_KEY_PREFIX = '_sessionStatusEntry_';
  const ACTIVE_STATUS_SESSION_KEY = '_activeStatusSessionId';
  const CANCELLED_SESSION_KEY_PREFIX = '_autofillCancelledSession_';
  const MAX_CARDS_PER_RUN = 10;
  const CHECKOUT_RELOAD_RESUME_TTL_MS = 5 * 60 * 1000;
  const CHECKOUT_FIELD_WAIT_MS = 15000;
  const CHECKOUT_RELOAD_FIELD_WAIT_MS = 60000;
  const BILLING_TAX_SETTLE_TIMEOUT_MS = 15000;
  const BILLING_TAX_QUIET_MS = 750;
  const BILLING_TAX_NO_ACTIVITY_MS = 1000;
  const PAGE_SUCCESS_KEYWORDS = ['subscription active', 'payment successful'];
  const OFFER_UNAVAILABLE_TITLE = 'ไม่สามารถใช้ข้อเสนอนี้ได้';
  const OFFER_UNAVAILABLE_DESCRIPTION = 'คุณยังสมัครใช้งานได้โดยไม่ใช้ข้อเสนอนี้ ตรวจสอบราคาปกติก่อนสมัครใช้งาน';
  const OFFER_REVIEW_PRICE_LABEL = 'ตรวจสอบราคา';
  let currentStatusSessionId = null;
  const PROFILE_TOAST_LIMIT = 4;
  const PROFILE_TOAST_SEEN_LIMIT = 100;
  const PROFILE_TOAST_DURATIONS = Object.freeze({
    running: 4000,
    done: 6000,
    error: 9000
  });
  const activeProfileToasts = [];
  const seenProfileToastIds = new Set();
  const seenProfileToastOrder = [];
  let profileToastUi = null;
  let profileCardIndicator = null;

  console.log(`[SAF] Content script loaded v${SAF_CONTENT_VERSION}:`, window.location.href);

  function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

  function wakeBillingTaxWaiters() {
    for (const wake of billingTaxWaiters) wake();
  }

  function noteBillingTaxActivity(payload = {}) {
    const phase = String(payload.phase || '');
    const kind = String(payload.kind || '');
    const requestId = String(payload.requestId || '');
    if (!['start', 'end'].includes(phase) || !['taxes', 'update_tax_id'].includes(kind)
      || !/^tax-\d+$/.test(requestId)) return false;
    if (phase === 'start') {
      if (billingTaxState.inFlight.has(requestId)) return false;
      billingTaxState.inFlight.add(requestId);
      billingTaxState.starts[kind] += 1;
      billingTaxState.requests.set(requestId, {
        kind, startVersion: billingTaxState.version + 1,
        startedAt: Number(payload.at) || Date.now(), ended: false, ok: null
      });
    } else {
      const request = billingTaxState.requests.get(requestId);
      if (!request || request.kind !== kind || request.ended || !billingTaxState.inFlight.has(requestId)) return false;
      billingTaxState.inFlight.delete(requestId);
      request.ended = true;
      request.ok = payload.ok === true;
      billingTaxState.ends[kind] += 1;
      if (payload.ok !== true) billingTaxState.failures += 1;
    }
    billingTaxState.version += 1;
    if (billingTaxState.requests.size > 100) {
      for (const [id, request] of billingTaxState.requests) {
        if (request.ended && request.startVersion < billingTaxState.version - 100) billingTaxState.requests.delete(id);
      }
    }
    wakeBillingTaxWaiters();
    return true;
  }

  function captureBillingTaxBaseline(sinceAt = 0) {
    return {
      version: billingTaxState.version,
      sinceAt: Number(sinceAt) || 0,
      starts: { ...billingTaxState.starts }, ends: { ...billingTaxState.ends },
      failures: billingTaxState.failures
    };
  }

  function waitForBillingTaxSignal(timeoutMs) {
    return new Promise(resolve => {
      let settled = false;
      let timer = null;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        billingTaxWaiters.delete(finish);
        resolve();
      };
      billingTaxWaiters.add(finish);
      timer = setTimeout(finish, Math.max(1, timeoutMs));
    });
  }

  async function waitForBillingTaxSettled(baseline, options = {}) {
    billingTaxWaitDepth += 1;
    try {
      const result = await waitForBillingTaxSettledInternal(baseline, options);
      lastBillingTaxWaitCode = result.code;
      return result;
    } finally { billingTaxWaitDepth -= 1; }
  }

  async function waitForBillingTaxSettledInternal(baseline, options = {}) {
    const timeoutMs = Number(options.timeoutMs) || BILLING_TAX_SETTLE_TIMEOUT_MS;
    const quietMs = Number(options.quietMs) || BILLING_TAX_QUIET_MS;
    const noActivityGraceMs = Number(options.noActivityGraceMs) || BILLING_TAX_NO_ACTIVITY_MS;
    const startedAt = Date.now();
    const deltas = () => {
      const requests = Array.from(billingTaxState.requests.values())
        .filter(request => request.startVersion > baseline.version
          || (baseline.sinceAt > 0 && request.startedAt >= baseline.sinceAt));
      const tax = requests.filter(request => request.kind === 'taxes');
      const update = requests.filter(request => request.kind === 'update_tax_id');
      return {
        taxStarts: tax.length, taxEnds: tax.filter(request => request.ended).length,
        updateStarts: update.length, updateEnds: update.filter(request => request.ended).length,
        failures: requests.filter(request => request.ended && request.ok !== true).length,
        inFlight: requests.filter(request => !request.ended).length
      };
    };
    if (deltas().taxStarts === 0 && deltas().updateStarts === 0) {
      await waitForBillingTaxSignal(noActivityGraceMs);
      if (deltas().taxStarts === 0 && deltas().updateStarts === 0) return { ok: true, code: 'no_tax_activity' };
    }
    while (Date.now() - startedAt < timeoutMs) {
      if (stopRequested) return { ok: false, code: 'stopped' };
      const current = deltas();
      if (current.failures > 0) return { ok: false, code: 'tax_request_failed', ...current };
      const paired = current.taxStarts > 0
        && current.taxEnds === current.taxStarts
        && current.updateEnds === current.updateStarts
        && current.inFlight === 0;
      if (paired) {
        const stableVersion = billingTaxState.version;
        await waitForBillingTaxSignal(quietMs);
        if (billingTaxState.version === stableVersion && deltas().inFlight === 0) {
          return { ok: true, code: 'tax_settled', ...deltas() };
        }
        continue;
      }
      await waitForBillingTaxSignal(Math.min(1000, timeoutMs - (Date.now() - startedAt)));
    }
    return { ok: false, code: 'tax_settle_timeout', ...deltas() };
  }
  const SAF_TIMING_CONFIG = window.StripeAutofillTimingConfig;
  if (!SAF_TIMING_CONFIG?.EXACT_FIELD_TIMINGS) {
    console.error('[SAF] timing-config.js is required before content.js');
    return;
  }
  const SAF_TIMING = window.StripeAutofillTiming;
  if (!SAF_TIMING) {
    console.error('[SAF] timing-utils.js is required before content.js');
    return;
  }

  function computeSettleDelay(value, fallback = 120, min = 40, max = 250) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(max, Math.max(min, Math.round(parsed * 2.5)));
  }

  function normalizeDelay(value, fallback, min = 0, max = 60000) {
    const parsed = Number.parseInt(value, 10);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(max, Math.max(min, parsed));
  }

  function normalizeDelayRange(config = {}, minKey, maxKey, legacyKey, minFallback, maxFallback, maxAllowed = 10000) {
    const legacyValue = config[legacyKey];
    const first = normalizeDelay(config[minKey] ?? legacyValue, minFallback, 0, maxAllowed);
    const second = normalizeDelay(config[maxKey] ?? legacyValue, maxFallback, 0, maxAllowed);
    return [Math.min(first, second), Math.max(first, second)];
  }

  function normalizeAutofillConfig(config = {}) {
    const [delayMinMs, delayMaxMs] = normalizeDelayRange(
      config,
      'delayMinMs',
      'delayMaxMs',
      'delayMs',
      800,
      2000
    );
    const [typingDelayMinMs, typingDelayMaxMs] = normalizeDelayRange(
      config,
      'typingDelayMinMs',
      'typingDelayMaxMs',
      'typeDelay',
      90,
      150
    );

    return {
      ...(config || {}),
      cardDelay: normalizeDelay(config?.cardDelay, 1000, 0, 600000),
      delayMinMs,
      delayMaxMs,
      typingDelayMinMs,
      typingDelayMaxMs,
      typeDelay: normalizeDelay(config?.typeDelay ?? typingDelayMinMs, typingDelayMinMs, 0, 10000)
    };
  }

  function accelerateTypingConfig(config = {}, multiplier = 1) {
    const normalized = normalizeAutofillConfig(config);
    const speed = Number(multiplier);
    if (!Number.isFinite(speed) || speed <= 1) return normalized;
    if (Number(normalized.typingSpeedMultiplier) === speed) return normalized;
    return {
      ...normalized,
      typingSpeedMultiplier: speed,
      typingDelayMinMs: Math.round(normalized.typingDelayMinMs / speed),
      typingDelayMaxMs: Math.round(normalized.typingDelayMaxMs / speed),
      typeDelay: Math.round(normalized.typeDelay / speed)
    };
  }

  function getSettleTypingDelay(config = {}) {
    if (typeof config === 'number') return config;
    return normalizeDelay(config.typingDelayMaxMs ?? config.typeDelay, 120, 0, 10000);
  }

  function normalizeStatusType(type) {
    if (type === 'error') return 'error';
    if (type === 'done') return 'done';
    return 'running';
  }

  function getProfileToastUi() {
    if (profileToastUi?.host?.isConnected) return profileToastUi;
    if (!document.documentElement || typeof document.createElement !== 'function') return null;

    const host = document.createElement('div');
    host.id = 'saf-profile-toast-host';
    host.style.cssText = [
      'all:initial',
      'position:fixed',
      'inset:0',
      'pointer-events:none',
      'z-index:2147483647'
    ].join(';');
    host.setAttribute('aria-hidden', 'false');

    const root = typeof host.attachShadow === 'function'
      ? host.attachShadow({ mode: 'open' })
      : host;
    const style = document.createElement('style');
    style.textContent = `
      :host { all: initial; }
      .saf-toast-stack {
        position: fixed;
        top: 16px;
        right: 16px;
        display: flex;
        flex-direction: column;
        align-items: flex-end;
        gap: 10px;
        width: min(390px, calc(100vw - 24px));
        pointer-events: none;
        z-index: 2147483647;
      }
      .saf-toast {
        box-sizing: border-box;
        width: 100%;
        padding: 13px 15px;
        border: 1px solid rgba(148, 163, 184, 0.34);
        border-left: 4px solid #f59e0b;
        border-radius: 10px;
        background: rgba(15, 23, 42, 0.96);
        color: #f8fafc;
        box-shadow: 0 14px 34px rgba(2, 6, 23, 0.34);
        font: 600 14px/1.45 system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        letter-spacing: normal;
        overflow-wrap: anywhere;
        white-space: normal;
        pointer-events: none;
        animation: saf-toast-in 160ms ease-out both;
      }
      .saf-toast[data-type="done"] { border-left-color: #22c55e; }
      .saf-toast[data-type="error"] { border-left-color: #ef4444; }
      .saf-toast[data-type="running"] { border-left-color: #f59e0b; }
      .saf-card-indicator {
        box-sizing: border-box;
        display: inline-flex;
        align-items: center;
        gap: 9px;
        width: fit-content;
        max-width: 100%;
        padding: 9px 13px 9px 11px;
        border: 1px solid #ffce98;
        border-radius: 12px;
        background: linear-gradient(135deg, #ffbd69, #fb923c 58%, #f97316);
        color: #431407;
        box-shadow: 0 9px 24px rgba(124, 45, 18, 0.32), inset 0 1px 0 rgba(255, 247, 237, 0.7);
        font: 700 14px/1.3 system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        letter-spacing: 0.01em;
        white-space: nowrap;
        pointer-events: none;
      }
      .saf-card-indicator::before {
        content: '';
        flex: none;
        width: 8px;
        height: 8px;
        border-radius: 50%;
        background: #9a3412;
        box-shadow: 0 0 0 3px rgba(124, 45, 18, 0.16);
      }
      @keyframes saf-toast-in {
        from { opacity: 0; transform: translate3d(16px, -4px, 0); }
        to { opacity: 1; transform: translate3d(0, 0, 0); }
      }
      @media (max-width: 520px) {
        .saf-toast-stack { top: 10px; right: 10px; width: calc(100vw - 20px); }
      }
      @media (prefers-reduced-motion: reduce) {
        .saf-toast { animation: none; }
      }
    `;
    const stack = document.createElement('div');
    stack.className = 'saf-toast-stack';
    stack.setAttribute('aria-live', 'polite');
    stack.setAttribute('aria-relevant', 'additions');
    root.appendChild(style);
    root.appendChild(stack);
    document.documentElement.appendChild(host);
    profileToastUi = { host, root, stack };
    return profileToastUi;
  }

  function updateProfileCardIndicator(progress) {
    try {
      const index = Number(progress?.index);
      const total = Number(progress?.total);
      if (!progress?.active || !Number.isSafeInteger(index) || !Number.isSafeInteger(total)
        || index < 1 || total < index) {
        profileCardIndicator?.remove();
        profileCardIndicator = null;
        return;
      }

      const ui = getProfileToastUi();
      if (!ui) return;
      if (!profileCardIndicator?.isConnected) {
        profileCardIndicator = document.createElement('div');
        profileCardIndicator.className = 'saf-card-indicator';
        profileCardIndicator.setAttribute('role', 'status');
        profileCardIndicator.setAttribute('aria-live', 'polite');
        if (typeof ui.stack.insertBefore === 'function') {
          ui.stack.insertBefore(profileCardIndicator, ui.stack.firstChild);
        } else {
          ui.stack.appendChild(profileCardIndicator);
        }
      }
      const text = `Thẻ ${index}/${total}`;
      if (profileCardIndicator.textContent !== text) profileCardIndicator.textContent = text;
    } catch (error) {
      // A visual indicator must not interrupt the checkout workflow.
    }
  }

  function removeProfileToast(toast) {
    const index = activeProfileToasts.indexOf(toast);
    if (index >= 0) activeProfileToasts.splice(index, 1);
    try { toast.remove(); } catch (error) {}
  }

  function rememberProfileToastId(eventId) {
    if (!eventId || seenProfileToastIds.has(eventId)) return;
    seenProfileToastIds.add(eventId);
    seenProfileToastOrder.push(eventId);
    while (seenProfileToastOrder.length > PROFILE_TOAST_SEEN_LIMIT) {
      seenProfileToastIds.delete(seenProfileToastOrder.shift());
    }
  }

  function showProfileToast(text, type = 'running', options = {}) {
    const eventId = String(options.eventId || '').trim().slice(0, 180);
    if (eventId && seenProfileToastIds.has(eventId)) {
      return { shown: false, reason: 'duplicate' };
    }

    const message = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 600);
    if (!message) return { shown: false, reason: 'empty' };
    const ui = getProfileToastUi();
    if (!ui) return { shown: false, reason: 'document_unavailable' };

    rememberProfileToastId(eventId);
    const normalizedType = normalizeStatusType(type);
    const toast = document.createElement('div');
    toast.className = 'saf-toast';
    toast.dataset.type = normalizedType;
    toast.setAttribute('role', normalizedType === 'error' ? 'alert' : 'status');
    toast.textContent = message;
    ui.stack.appendChild(toast);
    activeProfileToasts.push(toast);

    while (activeProfileToasts.length > PROFILE_TOAST_LIMIT) {
      removeProfileToast(activeProfileToasts[0]);
    }

    const requestedDuration = Number(options.durationMs);
    const durationMs = Number.isFinite(requestedDuration)
      ? Math.max(0, Math.min(30000, Math.round(requestedDuration)))
      : PROFILE_TOAST_DURATIONS[normalizedType];
    if (durationMs > 0) {
      setTimeout(() => removeProfileToast(toast), durationMs);
    }
    return { shown: true, toast, type: normalizedType, durationMs };
  }

  function buildStatusHistoryEntry(text, type, options = {}) {
    const at = Date.now();
    const entry = {
      id: `${at}_${Math.random().toString(36).slice(2, 8)}`,
      at,
      text: String(text || ''),
      type: normalizeStatusType(type),
      source: options.source || 'content',
      sessionId: options.sessionId || currentStatusSessionId || null
    };
    if (options.logs && options.logs.length) {
      entry.logs = options.logs;
    }
    return entry;
  }

  function getStatusHistoryKey(entry) {
    return `${STATUS_HISTORY_KEY_PREFIX}${entry.at}_${entry.id}`;
  }

  function persistStatusHistory(text, type, options = {}) {
    const entry = buildStatusHistoryEntry(text, type, options);
    void (async () => {
      try {
        await chrome.storage.local.set({ [getStatusHistoryKey(entry)]: entry });
      } catch (e) {}
    })();
    return entry;
  }

  function rememberActiveStatusSession(sessionId) {
    currentStatusSessionId = sessionId || null;
    if (!sessionId) return;
    try { chrome.storage.local.set({ [ACTIVE_STATUS_SESSION_KEY]: sessionId }); } catch (e) {}
  }

  async function clearActiveStatusSession(sessionId = currentStatusSessionId) {
    currentStatusSessionId = null;
    if (!sessionId) return;

    try {
      const data = await chrome.storage.local.get(ACTIVE_STATUS_SESSION_KEY);
      if (data[ACTIVE_STATUS_SESSION_KEY] === sessionId) {
        await chrome.storage.local.remove(ACTIVE_STATUS_SESSION_KEY);
      }
    } catch (e) {}
  }

  async function isAutofillSessionCancelled(sessionId) {
    if (!sessionId) return false;
    try {
      const key = `${CANCELLED_SESSION_KEY_PREFIX}${sessionId}`;
      const data = await chrome.storage.local.get([key, '_pendingCommand']);
      const pending = data._pendingCommand;
      return !!data[key] || (pending?.action === 'STOP'
        && (!pending.sessionId || pending.sessionId === sessionId));
    } catch (error) {
      log('Cancellation state could not be verified; stopping autofill');
      return true;
    }
  }

  async function persistAutofillCancellation(sessionId = currentStatusSessionId) {
    if (!sessionId) {
      const data = await chrome.storage.local.get([ACTIVE_STATUS_SESSION_KEY, '_pendingCommand']);
      sessionId = data[ACTIVE_STATUS_SESSION_KEY] || data._pendingCommand?.sessionId || null;
    }
    if (sessionId) {
      await chrome.storage.local.set({
        [`${CANCELLED_SESSION_KEY_PREFIX}${sessionId}`]: {
          sessionId,
          cancelledAt: Date.now()
        }
      });
    } else {
      await chrome.storage.local.set({ _pendingCommand: { action: 'STOP', timestamp: Date.now() } });
    }
  }

  async function blockSubmitForCancelledSession() {
    if (stopRequested || await isAutofillSessionCancelled(currentStatusSessionId) || stopRequested) {
      stopRequested = true;
      return blockSubmitWhenStopped();
    }
    return null;
  }

  function log(msg) {
    console.log(`[SAF] ${msg}`);
    if (window.__stripeAutoFillRunning) {
      cardLogs.push({ t: Date.now(), m: msg });
    }
    try { chrome.runtime.sendMessage({ action: 'LOG', text: msg }); } catch(e) {}
  }

  function sendStatus(text, type, options = {}) {
    const entry = persistStatusHistory(text, type, { source: 'content', ...options });
    try {
      chrome.runtime.sendMessage({
        action: 'STATUS_UPDATE',
        text,
        type,
        at: entry.at,
        sessionId: entry.sessionId
      });
    } catch(e) {}
  }

  let stripeIframeEnsureInProgress = null;
  let lastStripeIframeEnsureAt = 0;

  function sendRuntimeMessageSafe(message, timeoutMs = 2500) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result || null);
      };
      const timer = setTimeout(() => {
        finish({
          ok: false,
          code: 'runtime_message_timeout',
          error: `No runtime response within ${timeoutMs}ms`
        });
      }, timeoutMs);

      try {
        chrome.runtime.sendMessage(message, (response) => {
          const runtimeError = chrome.runtime.lastError;
          if (runtimeError) {
            finish({
              ok: false,
              code: 'runtime_message_failed',
              error: runtimeError.message || 'Runtime message failed.'
            });
            return;
          }
          finish(response || null);
        });
      } catch (error) {
        finish({
          ok: false,
          code: 'runtime_message_threw',
          error: error?.message || String(error)
        });
      }
    });
  }

  async function ensureStripeIframeFillers(reason = 'checkout', options = {}) {
    if (!chrome.runtime?.sendMessage) return { ok: false, code: 'runtime_unavailable' };
    const now = Date.now();
    const minIntervalMs = options.force ? 0 : 1200;
    if (stripeIframeEnsureInProgress) return stripeIframeEnsureInProgress;
    if (!options.force && now - lastStripeIframeEnsureAt < minIntervalMs) {
      return { ok: true, code: 'recently_ensured', skipped: true };
    }

    lastStripeIframeEnsureAt = now;
    stripeIframeEnsureInProgress = sendRuntimeMessageSafe({
      action: 'SAF_ENSURE_STRIPE_IFRAME_FILLERS',
      reason,
      at: now
    }).then(async (result) => {
      const frameCount = result?.frameCount ?? 'all';
      const injected = result?.injected ?? 0;
      const failed = result?.failed ?? 0;
      log(`Stripe iframe filler ensure (${reason}): frames=${frameCount}, injected=${injected}, failed=${failed}`);
      if (injected > 0) await sleep(150);
      return result || { ok: false, code: 'empty_response' };
    }).catch((error) => {
      log(`Stripe iframe filler ensure failed (${reason}): ${error?.message || error}`);
      return { ok: false, code: 'runtime_error', error: error?.message || String(error) };
    }).finally(() => {
      stripeIframeEnsureInProgress = null;
    });

    return stripeIframeEnsureInProgress;
  }

  function formatCardNumber(number) {
    const digits = String(number || '').replace(/\D/g, '');
    if (!digits) return '---- ---- ---- ----';
    return digits.replace(/(.{4})/g, '$1 ').trim();
  }

  function parseCardLine(cardText) {
    const line = String(cardText || '').trim();
    const parts = line.split('|').map((part) => part.trim());
    if (parts.length < 3) {
      throw new Error('Card import returned invalid format');
    }

    if (parts.length >= 5 && /^\d{1,2}\/\d{2,4}$/.test(parts[1])) {
      const card = {
        number: parts[0].replace(/\D/g, ''),
        expiry: parts[1],
        cvc: parts[2].replace(/\D/g, '')
      };
      const routeLength = Number.parseInt(parts[3], 10);
      const routePrefix = String(parts[4] || '').trim();
      if (Number.isInteger(routeLength) && routeLength > 0
        && routePrefix.length === routeLength && /^\d+$/.test(routePrefix)
        && card.number.startsWith(routePrefix)) {
        card.routeLength = routeLength;
        card.routePrefix = routePrefix;
      }
      return card;
    }

    if (parts.length >= 4) {
      const month = parts[1].replace(/\D/g, '').padStart(2, '0').slice(-2);
      const yearDigits = parts[2].replace(/\D/g, '');
      const year = yearDigits.length === 4 ? yearDigits.slice(-2) : yearDigits;
      const card = {
        number: parts[0].replace(/\D/g, ''),
        expiry: `${month}/${year}`,
        cvc: parts[3].replace(/\D/g, '')
      };
      const routeLength = Number.parseInt(parts[4], 10);
      const routePrefix = String(parts[5] || '').trim();
      if (Number.isInteger(routeLength) && routeLength > 0
        && routePrefix.length === routeLength && /^\d+$/.test(routePrefix)
        && card.number.startsWith(routePrefix)) {
        card.routeLength = routeLength;
        card.routePrefix = routePrefix;
      }
      return card;
    }

    return {
      number: parts[0].replace(/\D/g, ''),
      expiry: parts[1],
      cvc: parts[2].replace(/\D/g, '')
    };
  }

  function normalizeCardLimit(value, fallback = MAX_CARDS_PER_RUN) {
    const parsed = Number.parseInt(value, 10);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(MAX_CARDS_PER_RUN, Math.max(1, parsed));
  }

  async function requestNextAutofillCard(index, total, sessionId) {
    const response = await chrome.runtime.sendMessage({
      action: 'SAF_GET_NEXT_CARD',
      index,
      total,
      sessionId,
      source: 'content'
    });

    if (!response?.ok) {
      throw new Error(response?.error || 'Unable to import next card.');
    }

    const card = response.card || parseCardLine(response.cardText);
    if (!card?.number || !card?.expiry || !card?.cvc) {
      throw new Error('Card import returned incomplete card data.');
    }
    return {
      card,
      source: response.source || 'results.txt',
      remainingLines: response.remainingLines
    };
  }

  async function requestNextAutofillBillingInfo(index, total, sessionId, config) {
    const response = await chrome.runtime.sendMessage({
      action: 'SAF_GET_NEXT_BILLING',
      index,
      total,
      sessionId,
      config: config || {},
      source: 'content'
    });

    if (!response?.ok) {
      throw new Error(response?.error || 'Unable to import next billing data.');
    }

    const billingInfo = sanitizeBillingInfo(response.billingInfo);
    const missingBillingFields = getMissingBillingFields(billingInfo);
    if (missingBillingFields.length) {
      throw new Error(`Billing import returned incomplete data. Missing: ${missingBillingFields.join(', ')}`);
    }

    return {
      billingInfo,
      country: response.country || billingInfo.country || '',
      remainingLines: response.remainingLines,
      remainingEntries: response.remainingEntries
    };
  }

  function getMissingBillingFields(billingInfo = {}) {
    const required = [
      ['country', 'Country'],
      ['fullName', 'Full Name'],
      ['city', 'City'],
      ['address1', 'Address 1'],
      ['postalCode', 'Postal Code']
    ];
    return required
      .filter(([key]) => !String(billingInfo[key] || '').trim())
      .map(([, label]) => label);
  }

  function sanitizeBillingInfo(billingInfo = {}) {
    const source = billingInfo && typeof billingInfo === 'object' ? billingInfo : {};
    return {
      fullName: source.fullName || '',
      country: source.country || '',
      doSi: source.doSi || '',
      city: source.city || '',
      address1: source.address1 || '',
      address2: source.address2 || '',
      postalCode: source.postalCode || ''
    };
  }

  function buildCardPreview(card, index, total, state, phase, detail, billingInfo = {}) {
    return {
      active: true,
      state,
      phase,
      detail,
      index,
      total,
      cardNumber: formatCardNumber(card?.number),
      maskedNumber: formatCardNumber(card?.number),
      last4: String(card?.number || '').replace(/\D/g, '').slice(-4),
      expiry: card?.expiry || '--/--',
      cvc: card?.cvc || '---',
      routeLength: Number.isInteger(card?.routeLength) ? card.routeLength : null,
      routePrefix: card?.routePrefix ? String(card.routePrefix) : null,
      country: billingInfo?.country || '',
      updatedAt: Date.now()
    };
  }

  function updateCardPreview(preview) {
    const payload = {
      ...preview,
      updatedAt: Date.now()
    };
    lastCardPreview = payload;
    updateProfileCardIndicator(payload);
    try { chrome.runtime.sendMessage({ action: 'CARD_PROGRESS', progress: payload }); } catch (e) {}
    try { chrome.storage.local.set({ _autoFillProgress: payload }); } catch (e) {}
  }

  function clearCardPreview(overrides = null) {
    if (lastCardPreview) {
      updateCardPreview({
        ...lastCardPreview,
        active: false,
        ...(overrides || {})
      });
      return;
    }

    if (overrides) {
      updateCardPreview({
        active: false,
        state: 'idle',
        phase: 'Standby',
        detail: 'No active run',
        index: 0,
        total: 0,
        cardNumber: '---- ---- ---- ----',
        maskedNumber: '•••• •••• •••• ••••',
        last4: '',
        expiry: '--/--',
        cvc: '---',
        country: '',
        ...overrides
      });
      return;
    }

    try { chrome.storage.local.remove('_autoFillProgress'); } catch (e) {}
  }

  function normalizeText(text) {
    return (text || '').replace(/\s+/g, ' ').trim();
  }

  function isPostSubmitStripeError(message = '') {
    const lower = normalizeText(message).toLowerCase();
    if (!lower) return false;

    return [
      'declin',
      'generic_decline',
      'insufficient_funds',
      'do_not_honor',
      'pickup_card',
      'lost_card',
      'stolen_card',
      'transaction_not_allowed',
      'authentication required',
      'authentication_required',
      'payment_failed',
      'processing_error',
      'try again later'
    ].some((part) => lower.includes(part));
  }

  function isStopImmediatelyMessage(message = '') {
    const lower = normalizeText(message).toLowerCase();
    if (!lower) return false;

    if (lower.includes('something went wrong') && lower.includes('please try again')) return true;
    if (isPaymentNotApprovedMessage(lower)) return true;
    if (lower.includes('บัตรของคุณถูกปฏิเสธ')) return true;
    if (lower.includes('เราตรวจสอบสิทธิ์วิธีการชำระเงินของคุณไม่ได้')) return true;

    return false;
  }

  function isPaymentNotApprovedMessage(message = '') {
    const lower = normalizeText(message).toLowerCase();
    if (!lower) return false;
    return lower.includes('payment was not approved')
      || lower.includes('payment not approved')
      || lower.includes('การชำระเงินไม่ได้รับอนุมัติ');
  }

  function isOfferUnavailableMessage(message = '') {
    return normalizeText(message).includes(OFFER_UNAVAILABLE_TITLE);
  }

  function isOfferUnavailableResult(result) {
    return result?.status === 'error' && (
      result.failureClass === 'offer_unavailable'
      || result.code === 'offer_unavailable'
      || isOfferUnavailableMessage(result.message || result.reason || '')
    );
  }

  function buildOfferUnavailableResult(message, source = 'page') {
    return {
      status: 'error',
      code: 'offer_unavailable',
      failureClass: 'offer_unavailable',
      message: normalizeText(message),
      source,
      terminalFailure: true,
      stopImmediately: true,
      stopRun: true
    };
  }

  function findOfferUnavailableDialog(root = document) {
    const matches = new Map();
    for (const heading of root.querySelectorAll('h2')) {
      if (!isVisible(heading) || normalizeText(heading.innerText || heading.textContent) !== OFFER_UNAVAILABLE_TITLE) continue;
      if (heading.closest('[aria-hidden="true"], [hidden], [inert]')) continue;
      const container = heading.closest('form') || heading.closest('dialog, [role="dialog"], [aria-modal="true"]');
      if (!container || !isVisible(container)) continue;
      const descriptions = Array.from(container.querySelectorAll('p'))
        .filter(el => isVisible(el) && !el.closest('[aria-hidden="true"], [hidden], [inert]'))
        .map(el => normalizeText(el.innerText || el.textContent)).filter(Boolean);
      const reviewButton = Array.from(container.querySelectorAll('button[type="submit"]')).find(el => (
        isVisible(el) && normalizeText(el.innerText || el.textContent) === OFFER_REVIEW_PRICE_LABEL
      ));
      if (!descriptions.includes(OFFER_UNAVAILABLE_DESCRIPTION) && !reviewButton) continue;
      const titleText = normalizeText(heading.innerText || heading.textContent);
      const message = descriptions.length
        ? `${titleText} — ${descriptions.join(' ')}`
        : titleText;
      matches.set(container, { element: container, message });
    }
    // Do not attribute an ambiguous collection of dialogs to the current submit.
    return matches.size === 1 ? matches.values().next().value : null;
  }

  function findReadySubscriptionButton(root = document) {
    const matches = Array.from(root.querySelectorAll('button[type="submit"][aria-label="สมัครใช้งาน"]'))
      .filter((button) => {
        if (!isVisible(button) || isElementDisabled(button)
          || button.getAttribute('aria-busy') !== 'false') return false;
        const labels = Array.from(button.querySelectorAll('span'))
          .filter(isVisible).map(span => normalizeText(span.innerText || span.textContent));
        return labels.includes('สมัครใช้งาน');
      });
    return matches.length === 1 ? matches[0] : null;
  }
  window.__safMultiF8Inspect = () => {
    // A background probe also wakes a wait whose timer was throttled. It does
    // not grant a submit turn or click any control.
    for (const wake of submitReadinessWakeups) wake();
    const offer = findOfferUnavailableDialog();
    const checkpoint = window.__safMultiF8AddressCheckpoint;
    return { ok: true, href: window.location.href, offerUnavailable: Boolean(offer),
      offerMessage: offer?.message || '', subscribeReady: Boolean(findReadySubscriptionButton()),
      addressReady: Boolean(checkpoint?.sessionId === window.__safAutoFillSessionId
        && checkpoint?.postalCodeVerified === true && checkpoint?.provinceVerified === true),
      autofillRunning: window.__stripeAutoFillRunning === true,
      waitingForTax: billingTaxWaitDepth > 0,
      fillPending: fillResultPending,
      taxWaitCode: lastBillingTaxWaitCode,
      waitingForResult: submitResultPending, sessionId: window.__safAutoFillSessionId || null,
      acceptedSessionId: acceptedDirectMultiTabSessionId || null };
  };

  async function reportMultiTabAddressReady(sessionId, response) {
    const result = response?.results;
    if (stopRequested || !sessionId || window.__safAutoFillSessionId !== sessionId
      || response?.success === false || result?.postalCode !== true || result?.doSi !== true
      || result?.completion?.complete !== true) return false;
    const checkpoint = { sessionId, postalCodeVerified: true, provinceVerified: true };
    window.__safMultiF8AddressCheckpoint = checkpoint;
    try {
      const reply = await chrome.runtime.sendMessage({ action: 'SAF_MULTI_F8_ADDRESS_READY', ...checkpoint });
      return reply?.ok === true;
    } catch (_) { return false; } // The background inspection can recover this checkpoint.
  }

  async function sendMultiTabSubmitMessage(action, turn, fields = {}) {
    if (!turn) return { ok: true, code: 'not_multi_tab' };
    return chrome.runtime.sendMessage({
      action, sessionId: turn.sessionId, token: turn.token, ...fields
    });
  }

  async function acquireMultiTabSubmitTurn(sessionId) {
    if (!sessionId) throw new Error('Missing multi-tab submit session.');
    if (pendingMultiTabSubmitTurn) throw new Error('A submit turn is already pending in this tab.');
    const turn = { sessionId, token: crypto.randomUUID() };
    let resolveTurn;
    let rejectTurn;
    const granted = new Promise((resolve, reject) => {
      resolveTurn = resolve;
      rejectTurn = reject;
    });
    pendingMultiTabSubmitTurn = { ...turn, resolve: resolveTurn, reject: rejectTurn };
    while (pendingMultiTabSubmitTurn?.token === turn.token && !stopRequested) {
      try {
        const response = await sendMultiTabSubmitMessage('SAF_MULTI_F8_SUBMIT_READY', turn);
        if (!response?.ok) {
          if (['no_active_workflow', 'sender_rejected'].includes(response?.code)) {
            throw new Error(response?.code || 'Submit coordinator rejected this tab.');
          }
        } else if (response.granted) {
          pendingMultiTabSubmitTurn?.resolve(turn);
        }
      } catch (error) {
        if (/no_active_workflow|sender_rejected/.test(String(error?.message || error))) {
          pendingMultiTabSubmitTurn = null;
          rejectTurn(error);
          throw error;
        }
      }
      if (pendingMultiTabSubmitTurn?.token !== turn.token || stopRequested) break;
      const completed = await Promise.race([
        granted.then(() => true),
        sleep(1000).then(() => false)
      ]);
      if (completed) break;
    }
    if (stopRequested) {
      const error = new Error('Run stopped while waiting for submit turn.');
      pendingMultiTabSubmitTurn = null;
      rejectTurn(error);
      throw error;
    }
    const result = await granted;
    if (pendingMultiTabSubmitTurn?.token === turn.token) pendingMultiTabSubmitTurn = null;
    return result;
  }

  async function releaseMultiTabSubmitTurn(turn, reason) {
    if (!turn) return;
    await sendMultiTabSubmitMessage('SAF_MULTI_F8_SUBMIT_ABORT', turn, { reason }).catch(() => {});
  }

  function shouldAcceptAsyncIframeError(message, cycleId = 0) {
    const normalized = normalizeText(message);
    if (!normalized) return false;

    const numericCycleId = Number(cycleId) || 0;

    if (submitResultPending) {
      if (!numericCycleId || !activeSubmitFillCycleId) return true;
      return numericCycleId === activeSubmitFillCycleId;
    }

    if (fillResultPending) return false;

    return false;
  }

  function isVisible(el) {
    if (!el || !(el instanceof Element)) return false;
    if (el.getAttribute('aria-hidden') === 'true') return false;

    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;

    return el.getClientRects().length > 0;
  }

  const BROWSER_SAVE_PROMPT_KEYWORDS = Object.freeze([
    'save card',
    'save this card',
    'save payment method',
    'save and fill payment',
    'save address',
    'save this address',
    'บันทึกบัตรไหม',
    'บันทึกบัตร',
    'บันทึกที่อยู่ไหม',
    'บันทึกที่อยู่'
  ]);

  const BROWSER_SAVE_DISMISS_KEYWORDS = Object.freeze([
    'no thanks',
    'not now',
    'maybe later',
    'cancel',
    'dismiss',
    'ไม่เป็นไร',
    'ไม่ใช่ตอนนี้',
    'ปิด'
  ]);

  function elementText(el) {
    return normalizeText(el?.innerText || el?.textContent || el?.value || el?.getAttribute?.('aria-label') || '');
  }

  function textHasAnyKeyword(text, keywords) {
    const lower = normalizeText(text).toLowerCase();
    return !!lower && keywords.some((keyword) => lower.includes(keyword));
  }

  const dismissedBrowserSavePrompts = new Set();

  function dismissBrowserSavePromptOnce() {
    const dialogs = Array.from(document.querySelectorAll('dialog, [role="dialog"], [aria-modal="true"]'))
      .filter(isVisible);
    for (const previous of dismissedBrowserSavePrompts) {
      if (!dialogs.includes(previous)) dismissedBrowserSavePrompts.delete(previous);
    }

    const candidates = [];
    for (const dialog of dialogs) {
      if (!textHasAnyKeyword(elementText(dialog), BROWSER_SAVE_PROMPT_KEYWORDS)) continue;
      for (const button of dialog.querySelectorAll('button, [role="button"], input[type="button"], input[type="submit"]')) {
        if (!isVisible(button) || isElementDisabled(button)) continue;
        const label = elementText(button).toLowerCase();
        if (!BROWSER_SAVE_DISMISS_KEYWORDS.includes(label)) continue;
        const nearestDialog = button.closest?.('dialog, [role="dialog"], [aria-modal="true"]');
        if (nearestDialog && nearestDialog !== dialog) continue;
        candidates.push({ dialog, button, label });
      }
    }
    if (candidates.length !== 1 || dismissedBrowserSavePrompts.has(candidates[0].dialog)) return false;

    const candidate = candidates[0];
    // A failed or ambiguous click must not be replayed until this dialog closes.
    dismissedBrowserSavePrompts.add(candidate.dialog);
    const result = clickElement(candidate.button);
    if (!result?.eventObserved) return false;
    log('Dismissed a save-card or save-address dialog.');
    return true;
  }

  function installBrowserSavePromptSuppressor() {
    if (window.__safBrowserSavePromptSuppressorInstalled) return;
    window.__safBrowserSavePromptSuppressorInstalled = true;

    let scanScheduled = false;
    const scan = () => {
      scanScheduled = false;
      try { dismissBrowserSavePromptOnce(); } catch (error) {}
    };
    const scheduleScan = () => {
      if (scanScheduled) return;
      scanScheduled = true;
      setTimeout(scan, 100);
    };

    scan();
    const observerRoot = document.body || document.documentElement;
    if (observerRoot && typeof MutationObserver === 'function') {
      const observer = new MutationObserver(scheduleScan);
      observer.observe(observerRoot, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ['class', 'style', 'hidden', 'aria-hidden']
      });
    }
    setInterval(scheduleScan, 1000);
  }

  function getStripeFrameDescriptor(el) {
    if (!el) return '';
    return [
      el.title || '',
      el.name || '',
      el.id || '',
      el.getAttribute?.('aria-label') || '',
      el.getAttribute?.('src') || el.src || ''
    ].join(' ').toLowerCase();
  }

  function isAuxiliaryStripeFrameDescriptor(descriptor) {
    return /(?:3ds|three[-_\s]?d|challenge|captcha|recaptcha|acs|oauth)/i.test(descriptor || '');
  }

  function normalizeStripeFrameType(value) {
    const normalized = String(value || '').toUpperCase();
    return normalized === 'PAYMENT' || normalized === 'ADDRESS' ? normalized : '';
  }

  function isStripeFrameCandidate(el) {
    const descriptor = getStripeFrameDescriptor(el);
    if (!descriptor || isAuxiliaryStripeFrameDescriptor(descriptor)) return false;
    return descriptor.includes('js.stripe.com')
      || descriptor.includes('stripe.com')
      || descriptor.includes('stripe')
      || descriptor.includes('elements-inner-');
  }

  function getReportedStripeFrameType(el) {
    if (!el?.contentWindow) return '';
    const diagnostic = getStripeFrameDiagnostic(el);
    const diagnosticType = normalizeStripeFrameType(diagnostic?.frameType);
    if (diagnosticType) return diagnosticType;
    if (diagnosticHasCompletePaymentFields(diagnostic)) return 'PAYMENT';

    const ready = stripeFrameReadyAt.get(el.contentWindow);
    return normalizeStripeFrameType(ready?.frameType);
  }

  function getKnownStripeFrameType(el) {
    return getStripeFrameType(el) || getReportedStripeFrameType(el);
  }

  function getStripeFrameElementBySource(source) {
    if (!source || typeof source !== 'object') return null;
    return Array.from(document.querySelectorAll('iframe')).find((el) => (
      el?.contentWindow === source && isStripeFrameCandidate(el)
    )) || null;
  }

  function getStripeFrameType(el) {
    const descriptor = getStripeFrameDescriptor(el);
    if (!descriptor || isAuxiliaryStripeFrameDescriptor(descriptor)) return null;

    const isStripeFrame = descriptor.includes('js.stripe.com') || descriptor.includes('stripe.com') || descriptor.includes('stripe');
    const isElementsFrame = descriptor.includes('elements-inner-') || descriptor.includes('element') || descriptor.includes('secure');
    if (!isStripeFrame && !isElementsFrame) return null;

    if (
      descriptor.includes('elements-inner-address') ||
      descriptor.includes('componentname=address') ||
      descriptor.includes('componentname%3daddress') ||
      descriptor.includes('billing address') ||
      /\baddress\b/.test(descriptor)
    ) return 'ADDRESS';

    if (
      descriptor.includes('elements-inner-payment') ||
      descriptor.includes('payment input') ||
      descriptor.includes('payment element') ||
      descriptor.includes('secure payment') ||
      descriptor.includes('secure card') ||
      descriptor.includes('card input') ||
      descriptor.includes('card number')
    ) return 'PAYMENT';

    return null;
  }

  function scoreStripeFrame(el, frameType = '') {
    const diagnostic = getStripeFrameDiagnostic(el);
    const hasCompletePaymentDiagnostic = frameType === 'PAYMENT'
      && diagnosticHasCompletePaymentFields(diagnostic);

    if (!hasCompletePaymentDiagnostic && !isVisible(el)) return -1;
    const rect = el.getBoundingClientRect?.();
    if (!rect && !hasCompletePaymentDiagnostic) return -1;

    const width = Math.max(0, rect?.width || 0);
    const height = Math.max(0, rect?.height || 0);
    if (!hasCompletePaymentDiagnostic && (width < 4 || height < 4)) return -1;

    let score = Math.max(1, width * height);
    const withinViewport =
      rect &&
      rect.bottom > 0 &&
      rect.right > 0 &&
      rect.top < window.innerHeight &&
      rect.left < window.innerWidth;

    if (withinViewport) score += 1000;

    const reportedType = getReportedStripeFrameType(el);
    if (frameType && reportedType === frameType) score += 500000;

    if (hasCompletePaymentDiagnostic) {
      score += 1000000;
    }

    return score;
  }

  function getActiveStripeFrameTargets() {
    const best = {
      PAYMENT: { el: null, score: -1 },
      ADDRESS: { el: null, score: -1 }
    };

    document.querySelectorAll('iframe').forEach((el) => {
      if (!isStripeFrameCandidate(el)) return;
      const frameType = getKnownStripeFrameType(el);
      if (!frameType) return;

      const score = scoreStripeFrame(el, frameType);
      if (score < 0 || score <= best[frameType].score) return;
      best[frameType] = { el, score };
    });

    return {
      payment: best.PAYMENT.el,
      address: best.ADDRESS.el
    };
  }

  function getStripeFrameTargetFallback(frameType) {
    const wantedType = normalizeStripeFrameType(frameType);
    if (!wantedType) return null;

    const candidates = Array.from(document.querySelectorAll('iframe')).filter((el) => {
      if (!el?.contentWindow || !isStripeFrameCandidate(el)) return false;
      const directType = getStripeFrameType(el);
      const reportedType = getReportedStripeFrameType(el);
      if (directType === wantedType || reportedType === wantedType) return true;

      const descriptor = getStripeFrameDescriptor(el);
      if (wantedType === 'PAYMENT') {
        return descriptor.includes('elements-inner-payment')
          || descriptor.includes('secure payment')
          || descriptor.includes('payment input');
      }
      if (wantedType === 'ADDRESS') {
        return descriptor.includes('elements-inner-address')
          || descriptor.includes('componentname=address')
          || descriptor.includes('componentname%3daddress')
          || descriptor.includes('billing address');
      }
      return false;
    });

    candidates.sort((a, b) => {
      const diagnosticA = wantedType === 'PAYMENT' && diagnosticHasCompletePaymentFields(getStripeFrameDiagnostic(a)) ? 1 : 0;
      const diagnosticB = wantedType === 'PAYMENT' && diagnosticHasCompletePaymentFields(getStripeFrameDiagnostic(b)) ? 1 : 0;
      if (diagnosticA !== diagnosticB) return diagnosticB - diagnosticA;
      const rectA = a.getBoundingClientRect?.();
      const rectB = b.getBoundingClientRect?.();
      const areaA = Math.max(0, rectA?.width || 0) * Math.max(0, rectA?.height || 0);
      const areaB = Math.max(0, rectB?.width || 0) * Math.max(0, rectB?.height || 0);
      return areaB - areaA;
    });

    return candidates[0] || null;
  }

  function looksLikeFailureText(text) {
    const lower = normalizeText(text).toLowerCase();
    // Skip very short strings or strings that are just form labels
    if (lower.length < 8) return false;
    // Strong signals — always match
    const strongKeywords = [
      'card was declined',
      'payment failed',
      'payment unsuccessful',
      'payment was not approved',
      'payment not approved',
      'การชำระเงินไม่ได้รับอนุมัติ',
      'could not be completed',
      'do not honor',
      'could not authenticate',
      'unable to authenticate',
      'choose a different payment method',
      'support this type of purchase',
      'authentication required',
      'try a different',
      "isn't accepted",
      'not accepted',
      'not supported',
      'does not support',
      'บัตรของคุณถูกปฏิเสธ',
      'เราตรวจสอบสิทธิ์วิธีการชำระเงินของคุณไม่ได้',
      'โปรดเลือกวิธีการชำระเงินอื่นและลองอีกครั้ง',
      '결제 방식을 인증할 수 없습니다',
      '다른 결제 방식을 선택',
      '거부되었습니다',
      '인증할 수 없습니다'
    ];
    if (strongKeywords.some(kw => lower.includes(kw))) return true;
    // Weaker signals — require at least 2 matches or match in a payment-related context
    const weakKeywords = [
      'decline',
      'declined',
      'insufficient',
      'incorrect',
      'expired',
      'invalid',
      'denied',
      'unable',
      'failed',
      'please try again',
      '오류',
      '실패',
      '거부',
      '다시 시도',
      '지원되지 않습니다'
    ];
    const weakMatches = weakKeywords.filter(kw => lower.includes(kw));
    if (weakMatches.length >= 1) {
      // If it also contains a payment context word, that's strong enough
      const contextWords = ['card', 'payment', 'transaction', 'charge', 'billing', '결제', '카드'];
      if (contextWords.some(w => lower.includes(w))) return true;
      // If the text is inside a short alert-like string, accept it
      if (lower.length <= 120) return true;
    }
    // "error" alone is too generic — only match with payment context
    if (lower.includes('error')) {
      const contextWords = ['card', 'payment', 'transaction', 'charge', 'billing', 'stripe', '결제', '카드'];
      if (contextWords.some(w => lower.includes(w))) return true;
    }
    return false;
  }

  function collectFailureTextCandidates(root, onElement = null) {
    if (!root) return [];

    const selectors = [
      '[role="alert"]',
      '[aria-live="assertive"]',
      '[class*="error" i]',
      '[class*="alert" i]',
      '[class*="warning" i]',
      '[class*="fail" i]',
      '[class*="declin" i]',
      '[class*="invalid" i]',
      '[data-testid*="error" i]'
    ];

    const results = [];
    const seen = new Set();
    const push = (value) => {
      const text = normalizeText(value);
      if (text.length < 4 || text.length > 260 || seen.has(text)) return;
      seen.add(text);
      results.push(text);
    };

    const offerDialog = findOfferUnavailableDialog(root);
    if (offerDialog) {
      push(offerDialog.message);
      if (onElement) onElement(offerDialog.element, offerDialog.message);
    }

    for (const sel of selectors) {
      try {
        root.querySelectorAll(sel).forEach((el) => {
          if (!isVisible(el)) return;

          const text = normalizeText(el.innerText || el.textContent);
          if (looksLikeFailureText(text)) {
            if (text.length >= 4 && text.length <= 260 && onElement) onElement(el, text);
            push(text);
          }
        });
      } catch (e) {}
    }

    const rawText = root.innerText || root.textContent || '';
    for (const line of rawText.split(/\n+/)) {
      const text = normalizeText(line);
      if (text.length < 6 || text.length > 220) continue;
      if (looksLikeFailureText(text)) push(text);
    }

    return results;
  }

  function capturePageFailureState() {
    const scopes = [lastSubmitContext, document.body, document.documentElement].filter(Boolean);
    const pageMessages = new Set();
    const pageErrorElements = new Map();

    for (const scope of scopes) {
      for (const text of collectFailureTextCandidates(scope, (el, message) => pageErrorElements.set(el, message))) {
        pageMessages.add(text);
      }
    }
    return { pageMessages, pageErrorElements };
  }

  function getPageFailureMessage(previousMessages = new Set(), state = capturePageFailureState()) {
    const candidates = [...state.pageMessages].filter(text => !previousMessages.has(text));
    return candidates.find(isOfferUnavailableMessage) || candidates.find(isStopImmediatelyMessage) || candidates[0] || null;
  }

  function captureSubmitResultBaseline() {
    const { pageMessages, pageErrorElements } = capturePageFailureState();
    const successWords = new Set();

    const bodyTextBaseline = (document.body?.innerText || '').toLowerCase();
    for (const keyword of PAGE_SUCCESS_KEYWORDS) {
      if (bodyTextBaseline.includes(keyword)) successWords.add(keyword);
    }

    return { pageMessages, pageErrorElements, successWords };
  }

  function stopSubmitPageErrorTracking() {
    if (submitPageErrorTracker) submitPageErrorTracker.disconnect();
    submitPageErrorTracker = null;
  }

  function startSubmitPageErrorTracking(baseline, submitToken) {
    stopSubmitPageErrorTracking();
    const ignoredMessages = new Set(baseline.pageMessages || []);
    let error = null;
    const root = document.body || document.documentElement;
    const isFreshErrorMutation = (record, el, text) => {
      if (record.type === 'childList') {
        if (Array.from(record.addedNodes || []).some(node => node === el || node.contains?.(el))) return true;
        if (record.target !== el && !el.contains?.(record.target)) return false;
        return [...(record.addedNodes || []), ...(record.removedNodes || [])].some(node => {
          const changedText = normalizeText(node.textContent || '');
          return changedText === text || (changedText.length >= 8 && looksLikeFailureText(changedText));
        });
      }
      if (record.type === 'characterData' && el.contains?.(record.target)) {
        const changedText = normalizeText(record.target.textContent || '');
        return changedText === text || (changedText.length >= 8 && looksLikeFailureText(changedText));
      }
      return false;
    };
    const scan = (records = []) => {
      if (activeSubmitToken !== submitToken || !submitResultPending) return error;
      const state = capturePageFailureState();
      // A message that cleared after this submit may be a new result if it returns.
      for (const previous of ignoredMessages) {
        if (!state.pageMessages.has(previous)) ignoredMessages.delete(previous);
        else if (records.some(record => (
          record.type === 'characterData' && normalizeText(record.target.textContent || '') === previous
        ) || (record.type === 'childList' && Array.from(record.addedNodes || []).some(node => (
          normalizeText(node.textContent || '') === previous
        ))))) ignoredMessages.delete(previous);
      }
      // Replacing/reissuing an alert can retain exactly the same text in one DOM batch.
      for (const [el, text] of state.pageErrorElements) {
        if (ignoredMessages.has(text) && records.some(record => isFreshErrorMutation(record, el, text))) {
          ignoredMessages.delete(text);
        }
      }
      const freshError = getPageFailureMessage(ignoredMessages, state);
      if (freshError && !isOfferUnavailableMessage(error || '')) error = freshError;
      return error;
    };
    const observer = root && typeof MutationObserver === 'function'
      ? new MutationObserver(records => scan(records)) : null;
    if (observer) {
      observer.observe(root, { childList: true, subtree: true, characterData: true, attributes: true,
        attributeFilter: ['class', 'style', 'hidden', 'aria-hidden', 'disabled'] });
    }
    submitPageErrorTracker = {
      token: submitToken,
      read: () => scan(observer?.takeRecords?.() || []),
      disconnect: () => observer?.disconnect()
    };
  }

  function getElementLabel(el) {
    if (!el) return '';

    return normalizeText([
      el.innerText || el.textContent || '',
      el.value || '',
      el.getAttribute?.('aria-label') || '',
      el.getAttribute?.('title') || ''
    ].join(' '));
  }

  function getElementIdentity(el) {
    if (!el) return '';

    return normalizeText([
      el.getAttribute?.('data-testid') || '',
      el.getAttribute?.('data-test') || '',
      el.getAttribute?.('name') || '',
      el.id || '',
      typeof el.className === 'string' ? el.className : ''
    ].join(' '));
  }

  function containsSubmitAction(text, { identity = false } = {}) {
    const lower = normalizeText(text).toLowerCase();
    if (!lower) return false;

    const semanticPatterns = [
      /\bpay(?:ment)?\b/,
      /\bsubmit\b/,
      /\bsubscribe\b/,
      /\bcheckout\b/,
      /\bplace[\s_-]*order\b/,
      /\bcomplete[\s_-]*(?:order|purchase)\b/,
      /\bpurchase\b/,
      /\bbuy\b/,
      /\bconfirm\b/,
      /\bdonate\b/,
      /\bstart[\s_-]*trial\b/,
      /\bcontinue\b/,
      /\bthanh[\s_-]*to[aá]n\b/
    ];
    if (!identity) return semanticPatterns.some((pattern) => pattern.test(lower));

    return (
      /(^|[\s_-])(?:submit(?:button)?|checkout(?:button)?)([\s_-]|$)/.test(lower) ||
      /(^|[\s_-])(?:pay|payment|purchase|order|confirm)[\s_-]*(?:button|btn|submit|action|cta)([\s_-]|$)/.test(lower)
    );
  }

  function looksLikeSubmitAction(label, el) {
    const type = (el?.getAttribute?.('type') || '').toLowerCase();

    if (type === 'submit') return true;
    return containsSubmitAction(label) || containsSubmitAction(getElementIdentity(el), { identity: true });
  }

  function getVisibleAuxiliaryIframes() {
    return Array.from(document.querySelectorAll('iframe')).filter((el) => {
      if (!isVisible(el)) return false;

      const title = (el.title || '').toLowerCase();
      const src = (el.src || '').toLowerCase();
      if (getStripeFrameType(el)) return false;

      return true;
    });
  }

  function sanitizeFrameLabel(value) {
    return normalizeText(String(value || '').split('?')[0]).slice(0, 160);
  }

  function markKnownAuxiliaryIframes() {
    knownAuxiliaryIframes = new WeakSet();
    getVisibleAuxiliaryIframes().forEach((el) => {
      knownAuxiliaryIframes.add(el);
    });
  }

  function describePopupFrame(el) {
    const title = sanitizeFrameLabel(el.title || '');
    const src = sanitizeFrameLabel(el.src || '');
    const lower = `${title} ${src}`.toLowerCase();
    const rawSrc = (el.src || '').toLowerCase();
    const rect = el.getBoundingClientRect();

    // ── Detect captcha vs 3DS ──
    const isCaptcha = rawSrc.includes('hcaptcha.com') || rawSrc.includes('recaptcha')
      || rawSrc.includes('captcha') || lower.includes('captcha');

    let score = 0;
    if (isCaptcha) {
      // Captcha frames still get a score so they're detected, but typed separately
      score += 20;
    } else {
      if (lower.includes('3ds') || lower.includes('acs') || lower.includes('authenticate') || lower.includes('authentication')) score += 20;
      if (lower.includes('challenge') || lower.includes('verify') || lower.includes('secure')) score += 16;
      if (lower.includes('vacs') || lower.includes('visa') || lower.includes('mastercard')) score += 12;
    }

    const area = rect.width * rect.height;
    const viewportArea = Math.max(1, window.innerWidth * window.innerHeight);
    if (area >= viewportArea * 0.08) score += 10;
    if (rect.width >= 220 && rect.height >= 140) score += 8;

    const centerX = rect.left + rect.width / 2;
    const centerY = rect.top + rect.height / 2;
    const centered = Math.abs(centerX - window.innerWidth / 2) <= window.innerWidth * 0.28
      && Math.abs(centerY - window.innerHeight / 2) <= window.innerHeight * 0.28;
    if (centered) score += 8;

    const summary = title || src || 'auxiliary iframe popup';
    const popupType = isCaptcha ? 'captcha' : (
      (lower.includes('3ds') || lower.includes('acs') || lower.includes('authenticate')
        || lower.includes('authentication') || lower.includes('vacs')
        || lower.includes('visa') || lower.includes('mastercard'))
      ? '3ds' : 'unknown'
    );
    return { el, title, src, summary, rect, score, popupType };
  }

  function getPopupFrameCandidates({ newOnly = true } = {}) {
    return getVisibleAuxiliaryIframes()
      .filter((el) => !newOnly || !knownAuxiliaryIframes.has(el))
      .map(describePopupFrame)
      .filter((entry) => entry.score >= 12)
      .sort((a, b) => b.score - a.score);
  }

  function shouldRestartPopupChallengeClock(summary, type = 'unknown') {
    if (!popupChallengeDetectedAt) return true;
    if (popupChallengeType === 'unknown' && type !== 'unknown') return true;
    if (!summary || !popupChallengeMessage) return false;
    return ['css-popup', 'auxiliary iframe popup'].includes(popupChallengeMessage)
      && popupChallengeMessage !== summary;
  }

  function rememberPopupChallenge(summary, type = 'unknown') {
    if (shouldRestartPopupChallengeClock(summary, type)) {
      popupChallengeDetectedAt = Date.now();
      popupChallengeType = type;
      if (summary) popupChallengeMessage = summary;
      if (type === 'captcha') {
        log(`\u{1F6E1} CAPTCHA popup detected${summary ? ': ' + summary : ''}`);
      } else {
        log(`\u{1F510} 3DS/Authentication popup detected${summary ? ': ' + summary : ''}`);
      }
    }
    if (!popupChallengeMessage && summary) popupChallengeMessage = summary;
    // Upgrade type if we get a more specific detection later
    if (popupChallengeType === 'unknown' && type !== 'unknown') popupChallengeType = type;
  }

  function clickElement(el) {
    if (!el) return { eventObserved: false, error: 'missing-element' };

    try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch (e) {}
    try { el.focus({ preventScroll: true }); } catch (e) {}

    let eventObserved = false;
    const observeClick = () => { eventObserved = true; };
    try { el.addEventListener('click', observeClick, { capture: true, once: true }); } catch (e) {}

    try {
      el.click();
      return { eventObserved };
    } catch (error) {
      return {
        eventObserved,
        error: normalizeText(error?.message || String(error || 'click failed'))
      };
    } finally {
      try { el.removeEventListener('click', observeClick, { capture: true }); } catch (e) {}
    }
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

  async function pauseAfterTopField(config, fieldKey) {
    const timing = getFieldTiming(fieldKey, config);
    await sleep(randomDelay(timing.transitionMinMs, timing.transitionMaxMs, config));
  }

  function findFirstVisible(selectors = []) {
    for (const selector of selectors) {
      const el = document.querySelector(selector);
      if (el && isVisible(el) && !isElementDisabled(el)) return el;
    }
    return null;
  }

  const TOP_CHECKOUT_SELECTORS = {
    cardNumber: ['#cardNumber', 'input[name="cardNumber"]', 'input[autocomplete="cc-number"]'],
    cardExpiry: ['#cardExpiry', 'input[name="cardExpiry"]', 'input[autocomplete="cc-exp"]'],
    cardCvc: ['#cardCvc', 'input[name="cardCvc"]', 'input[autocomplete="cc-csc"]'],
    fullName: ['#billingName', 'input[name="billingName"]', 'input[autocomplete="cc-name"]'],
    country: ['#billingCountry', 'select[name="billingCountry"]', 'select[autocomplete="billing country"]'],
    state: ['#billingAdministrativeArea', 'input[name="billingAdministrativeArea"]', 'select[name="billingAdministrativeArea"]', 'input[autocomplete="billing address-level1"]', 'select[autocomplete="billing address-level1"]'],
    city: ['#billingLocality', 'input[name="billingLocality"]', 'input[autocomplete="billing address-level2"]'],
    address1: ['#billingAddressLine1', 'input[name="billingAddressLine1"]', 'input[autocomplete="billing address-line1"]'],
    address2: ['#billingAddressLine2', 'input[name="billingAddressLine2"]', 'input[autocomplete="billing address-line2"]'],
    postalCode: ['#billingPostalCode', 'input[name="billingPostalCode"]', 'input[autocomplete="billing postal-code"]']
  };

  function getTopCheckoutFields() {
    const fields = {};
    Object.keys(TOP_CHECKOUT_SELECTORS).forEach((key) => {
      fields[key] = findFirstVisible(TOP_CHECKOUT_SELECTORS[key]);
    });
    return fields;
  }

  function isPakistanTopStateAbsent(billing = {}, fields = getTopCheckoutFields()) {
    if (normalizeText(billing.country).toLowerCase() !== 'pakistan') return false;
    // The country field has its own completion check. Treat only an absent
    // state widget as optional; a rendered state widget must still match.
    return TOP_CHECKOUT_SELECTORS.state.every((selector) => !document.querySelector(selector));
  }

  async function waitForTopField(key, timeout = 12000) {
    const startedAt = Date.now();
    while ((Date.now() - startedAt) < timeout) {
      const field = findFirstVisible(TOP_CHECKOUT_SELECTORS[key] || []);
      if (field) return field;
      await sleep(100);
    }
    return findFirstVisible(TOP_CHECKOUT_SELECTORS[key] || []);
  }

  function hasTopPageCheckoutFields() {
    const fields = getTopCheckoutFields();
    return Boolean(fields.cardNumber && fields.cardExpiry && fields.cardCvc);
  }

  function hasTopPageAddressFields() {
    const fields = getTopCheckoutFields();
    return Boolean(
      fields.fullName ||
      fields.country ||
      fields.state ||
      fields.city ||
      fields.address1 ||
      fields.address2 ||
      fields.postalCode
    );
  }

  async function waitForTopPageAddressFields(timeout = 8000) {
    const startedAt = Date.now();
    while ((Date.now() - startedAt) < timeout) {
      if (hasTopPageAddressFields()) return true;
      await sleep(100);
    }
    return hasTopPageAddressFields();
  }

  function detectCheckoutFillMode() {
    if (hasTopPageCheckoutFields()) return 'top-page';
    const frames = getActiveStripeFrameTargets();
    if (frames.payment || frames.address) return 'iframe';
    return '';
  }

  function getCheckoutDetectionSnapshot() {
    const frames = Array.from(document.querySelectorAll('iframe')).map((el, index) => {
      const rect = el.getBoundingClientRect?.() || {};
      const descriptor = getStripeFrameDescriptor(el);
      return {
        index,
        type: getKnownStripeFrameType(el) || 'OTHER',
        visible: isVisible(el),
        width: Math.round(Number(rect.width) || 0),
        height: Math.round(Number(rect.height) || 0),
        descriptor: descriptor.replace(/https?:\/\/[^\s)]+/gi, '<URL>').slice(0, 180)
      };
    });
    return {
      readyState: document.readyState,
      url: window.location.href.replace(/https?:\/\/[^\s)]+/gi, '<URL>'),
      topFields: Object.fromEntries(Object.entries(getTopCheckoutFields()).map(([key, value]) => [key, !!value])),
      stripeFrames: frames
    };
  }

  async function waitForCheckoutFillMode(timeout = CHECKOUT_FIELD_WAIT_MS) {
    const startedAt = Date.now();
    let lastSnapshotLogAt = 0;
    while ((Date.now() - startedAt) < timeout) {
      const mode = detectCheckoutFillMode();
      if (mode) return mode;
      const elapsed = Date.now() - startedAt;
      if (elapsed > 4000 && elapsed - lastSnapshotLogAt > 10000) {
        lastSnapshotLogAt = elapsed;
        try {
          log(`Checkout field wait snapshot: ${JSON.stringify(getCheckoutDetectionSnapshot()).slice(0, 1200)}`);
        } catch (error) {}
      }
      await sleep(150);
    }
    return detectCheckoutFillMode();
  }

  const TOP_COUNTRY_ALIAS_GROUPS = Object.freeze([
    Object.freeze(['Pakistan', 'PK']),
    Object.freeze(['Thailand', 'TH']),
    Object.freeze(['Uzbekistan', 'UZ']),
    Object.freeze(['Myanmar', 'MM']),
    Object.freeze(['Singapore', 'SG'])
  ]);
  const TOP_STATE_ALIAS_GROUPS = Object.freeze([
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

  function normalizeTopMatchKey(value) {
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

  function addTopRawMatchKeys(keys, value) {
    const push = (part) => {
      const key = normalizeTopMatchKey(part);
      if (!key) return;
      keys.add(key);
      keys.add(key.replace(/\s+/g, ''));
    };
    push(value);
    String(value || '').split(/\s*[—–|]\s*/).forEach(push);
    return keys;
  }

  function addTopAliasKeys(keys, groups) {
    for (const aliases of groups) {
      const aliasKeys = new Set();
      aliases.forEach((alias) => addTopRawMatchKeys(aliasKeys, alias));
      if (!Array.from(aliasKeys).some((key) => keys.has(key))) continue;
      aliasKeys.forEach((key) => keys.add(key));
    }
    return keys;
  }

  function expandTopFieldMatchKeys(value, fieldKey = '') {
    const keys = addTopRawMatchKeys(new Set(), value);
    if (fieldKey === 'state') addTopAliasKeys(keys, TOP_STATE_ALIAS_GROUPS);
    if (fieldKey === 'country') addTopAliasKeys(keys, TOP_COUNTRY_ALIAS_GROUPS);
    return keys;
  }

  async function typeIntoTopField(el, text, config, fieldKey = '') {
    if (!el) return false;
    if (el.disabled || el.readOnly) return false;
    const finalText = String(text ?? '');
    if (el.tagName === 'SELECT') return selectTopOption(el, finalText, config, fieldKey);
    const fieldId = el.id || el.name || el.getAttribute('aria-label') || '?';
    const wholeBillingValue = config.billingWholeField === true && [
      'fullName', 'city', 'address1', 'address2', 'postalCode'
    ].includes(fieldKey);
    const timing = getFieldTiming(fieldKey, config);
    log(`Top field: typing ${fieldId}`);

    try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch (error) {}
    await sleep(30);
    try { el.focus({ preventScroll: true }); } catch (error) { try { el.focus(); } catch (inner) {} }
    try { el.click(); } catch (error) {}
    el.dispatchEvent(new Event('focus', { bubbles: true }));

    if (!wholeBillingValue) {
      setNativeValue(el, '');
      dispatchInputEvent(el, 'deleteContentBackward');
      await sleep(30);
    }

    return SAF_TIMING.typeIntoField(el, finalText, timing, {
      focus: false,
      clearBeforeTyping: false,
      wholeValue: wholeBillingValue,
      config,
      sleep,
      getValue: (input) => String(input.value || ''),
      setValue: setNativeValue,
      dispatchKeyboardEvent,
      dispatchInputEvent: (input, char) => dispatchInputEvent(input, 'insertText', char),
      dispatchChangeEvent: dispatchCommitEvents
    });
  }

  async function typeIntoTopBillingField(el, text, config, fieldKey) {
    if (!el) return false;
    const trustedClient = globalThis.StripeAutofillTrustedBilling;
    let filled = null;
    if (trustedClient?.fill) {
      const timing = getFieldTiming(fieldKey, config);
      const trusted = await trustedClient.fill(el, text, fieldKey, timing, config);
      if (trusted !== null) {
        log(`Top billing field: trusted ${fieldKey} ${trusted ? 'complete' : 'failed'}`);
        filled = trusted;
      } else {
        log(`Top billing field: trusted ${fieldKey} unavailable, using DOM fallback`);
      }
    }
    if (filled === null) filled = await typeIntoTopField(el, text, config, fieldKey);
    return filled;
  }

  async function selectTopOption(el, value, config, fieldKey = '') {
    if (!el || el.tagName !== 'SELECT') return false;
    const wantedRaw = String(value || '').trim();
    if (!wantedRaw) return false;

    const wantedKeys = expandTopFieldMatchKeys(wantedRaw, fieldKey);

    const options = Array.from(el.options || []).filter((item) => item && !item.disabled);
    const scoreOption = (item) => {
      const optionKeys = new Set();
      addTopRawMatchKeys(optionKeys, item.value);
      addTopRawMatchKeys(optionKeys, item.text);
      addTopRawMatchKeys(optionKeys, item.label);
      let score = 0;
      for (const wanted of wantedKeys) {
        if (optionKeys.has(wanted)) score = Math.max(score, 100);
      }
      return score;
    };

    let option = null;
    let bestScore = 0;
    for (const item of options) {
      const score = scoreOption(item);
      if (score > bestScore) {
        bestScore = score;
        option = item;
      }
    }

    if (!option || bestScore <= 0) return false;
    const trustedClient = globalThis.StripeAutofillTrustedBilling;
    if (trustedClient?.select) {
      const timing = getFieldTiming(fieldKey, config);
      const trusted = await trustedClient.select(el, option, fieldKey, timing, config);
      if (trusted !== null) {
        log(`Top billing field: trusted ${fieldKey || 'select'} ${trusted ? 'complete' : 'failed'}`);
        return trusted;
      }
      log(`Top billing field: trusted ${fieldKey || 'select'} unavailable, using DOM fallback`);
    }
    try { el.focus({ preventScroll: true }); } catch (error) { try { el.focus(); } catch (inner) {} }
    setNativeValue(el, option.value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    dispatchCommitEvents(el);
    await pauseAfterTopField(config, fieldKey);
    log(`Top field: selected ${fieldKey || 'field'} option`);
    return true;
  }

  function topFieldMatchesExpected(el, expectedValue, fieldKey = '') {
    const expectedKeys = expandTopFieldMatchKeys(expectedValue, fieldKey);
    if (!expectedKeys.size) return true;
    if (!el) return false;
    const expectedList = Array.from(expectedKeys);

    const selected = el.tagName === 'SELECT' ? el.selectedOptions?.[0] : null;
    const candidates = el.tagName === 'SELECT'
      ? [el.value, selected?.value, selected?.text, selected?.label]
      : [el.value];

    return candidates.some((candidate) => {
      const actualKeys = expandTopFieldMatchKeys(candidate, fieldKey);
      return Array.from(actualKeys).some((actualKey) => expectedList.includes(actualKey));
    });
  }

  async function fillTopState(el, state, config) {
    if (!el || !state) return false;
    const startedAt = Date.now();
    const attemptedInputs = new WeakSet();
    let stateEl = el;

    while ((Date.now() - startedAt) < 4000) {
      if (stateEl && !stateEl.disabled) {
        if (stateEl.tagName === 'SELECT') {
          const selected = await selectTopOption(stateEl, state, config, 'state');
          const committedState = findFirstVisible(TOP_CHECKOUT_SELECTORS.state) || stateEl;
          if (selected && topFieldMatchesExpected(committedState, state, 'state')) return true;
        } else if (stateEl.tagName === 'INPUT' && !attemptedInputs.has(stateEl)) {
          attemptedInputs.add(stateEl);
          const typed = await typeIntoTopBillingField(stateEl, state, config, 'state');
          const committedState = findFirstVisible(TOP_CHECKOUT_SELECTORS.state) || stateEl;
          if (typed && topFieldMatchesExpected(committedState, state, 'state')) return true;
        }
      }

      await sleep(100);
      stateEl = findFirstVisible(TOP_CHECKOUT_SELECTORS.state);
    }

    return topFieldMatchesExpected(stateEl, state, 'state');
  }

  function readTopFieldValue(el) {
    if (!el) return '';
    if (el.tagName === 'SELECT') {
      const selected = el.selectedOptions?.[0];
      return String(el.value || selected?.text || '').trim();
    }
    return String(el.value || '').trim();
  }

  function createMissingTracker() {
    const seen = new Set();
    const missingFields = [];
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

  function inspectTopPaymentCompletion(card = {}) {
    const fields = getTopCheckoutFields();
    const tracker = createMissingTracker();
    const expectedNumber = String(card.number || '').replace(/\D/g, '');
    const expectedExpiry = String(card.expiry || '').replace(/\D/g, '');
    const expectedCvc = String(card.cvc || '').replace(/\D/g, '');
    const numberValue = readTopFieldValue(fields.cardNumber).replace(/\D/g, '');
    const expiryValue = readTopFieldValue(fields.cardExpiry).replace(/\D/g, '');
    const cvcValue = readTopFieldValue(fields.cardCvc).replace(/\D/g, '');

    if (!fields.cardNumber || !numberValue || (expectedNumber && !numberValue.endsWith(expectedNumber.slice(-4)))) tracker.add('card number');
    if (!fields.cardExpiry || !expiryValue || (expectedExpiry && expiryValue.length < Math.min(expectedExpiry.length, 4))) tracker.add('expiry');
    if (!fields.cardCvc || !cvcValue || (expectedCvc && cvcValue.length < Math.min(expectedCvc.length, 3))) tracker.add('cvc');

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

  function inspectTopAddressCompletion(billing = {}) {
    const fields = getTopCheckoutFields();
    const tracker = createMissingTracker();

    const check = (field, value, label, required = true, fieldKey = '') => {
      if (!value) return;
      if (!field) {
        if (required) tracker.add(label);
        return;
      }
      if (!topFieldMatchesExpected(field, value, fieldKey)) tracker.add(label);
    };

    check(fields.fullName, billing.fullName, 'name', true, 'fullName');
    // A hosted checkout can lock country in the session and omit the selector.
    // Validate it only on variants that expose a country control.
    if (billing.country && fields.country && !topFieldMatchesExpected(fields.country, billing.country, 'country')) {
      tracker.add('country');
    }
    if (billing.doSi && !isPakistanTopStateAbsent(billing, fields) &&
        !topFieldMatchesExpected(fields.state, billing.doSi, 'state')) {
      tracker.add('state');
    }
    check(fields.city, billing.city, 'city', true, 'city');
    check(fields.address1, billing.address1, 'address line 1', true, 'address1');
    check(fields.address2, billing.address2, 'address line 2', false, 'address2');
    check(fields.postalCode, billing.postalCode, 'postal code', true, 'postalCode');

    return {
      complete: tracker.missingFields.length === 0,
      missingFields: tracker.missingFields
    };
  }

  const REPAIRABLE_TOP_ADDRESS_FIELDS = Object.freeze([
    Object.freeze({ billingKey: 'fullName', resultKey: 'fullName', label: 'name', fieldKey: 'fullName' }),
    Object.freeze({ billingKey: 'city', resultKey: 'city', label: 'city', fieldKey: 'city' }),
    Object.freeze({ billingKey: 'address1', resultKey: 'address1', label: 'address line 1', fieldKey: 'address1' }),
    Object.freeze({ billingKey: 'address2', resultKey: 'address2', label: 'address line 2', fieldKey: 'address2' }),
    Object.freeze({ billingKey: 'postalCode', resultKey: 'postalCode', label: 'postal code', fieldKey: 'postalCode' })
  ]);

  async function repairCurrentTopAddressFields(billing, completion, config, results) {
    const missing = new Set(completion?.missingFields || []);
    const repaired = [];

    for (const field of REPAIRABLE_TOP_ADDRESS_FIELDS) {
      const expected = billing[field.billingKey];
      if (!expected || !missing.has(field.label)) continue;

      // Reacquire the live node because committing Province can replace the
      // address subtree while leaving the same visible labels on screen.
      const el = await waitForTopField(field.fieldKey, 2000);
      if (!el || topFieldMatchesExpected(el, expected, field.fieldKey)) continue;

      results[field.resultKey] = await typeIntoTopBillingField(
        el, expected, config, field.fieldKey
      );
      if (results[field.resultKey]) repaired.push(field.label);
    }

    return repaired;
  }

  async function reconcileTopAddressAfterState(billing, config, results, completion) {
    let current = completion;

    for (let pass = 0; pass < 2 && !current.complete; pass += 1) {
      let changed = false;

      if (billing.doSi && current.missingFields.includes('state') && !isPakistanTopStateAbsent(billing)) {
        const currentStateField = await waitForTopField('state', 4000);
        if (currentStateField) {
          log('Top state changed during verification; repairing current control');
          results.state = await fillTopState(currentStateField, billing.doSi, config);
          changed = true;
        }
      }

      const repaired = await repairCurrentTopAddressFields(billing, current, config, results);
      if (repaired.length) {
        log(`Repaired top address fields after province rerender: ${repaired.join(', ')}`);
        changed = true;
      }

      if (!changed) break;
      await pauseAfterTopField(config, 'state');
      current = inspectTopAddressCompletion(billing);
    }

    return current;
  }

  async function clearTopPagePaymentFields(config) {
    if (!hasTopPageCheckoutFields()) return false;
    const fields = getTopCheckoutFields();
    for (const field of [fields.cardNumber, fields.cardExpiry, fields.cardCvc]) {
      if (!field) continue;
      try { field.focus({ preventScroll: true }); } catch (error) { try { field.focus(); } catch (inner) {} }
      setNativeValue(field, '');
      dispatchInputEvent(field, 'deleteContentBackward');
      dispatchCommitEvents(field);
      await sleep(30);
    }
    await pauseAfterTopField(config);
    log('Top page payment fields cleared');
    return true;
  }

  async function fillTopPageCheckout(billingInfo, card, config, options = {}) {
    const { includePayment = true, includeAddress = true } = options;
    const results = {};

    if (includePayment) {
      results.cardNumber = await typeIntoTopField(await waitForTopField('cardNumber', 8000), card.number, config, 'cardNumber');
      results.cardExpiry = await typeIntoTopField(await waitForTopField('cardExpiry', 8000), String(card.expiry || '').replace(/\D/g, ''), config, 'cardExpiry');
      results.cardCvc = await typeIntoTopField(await waitForTopField('cardCvc', 8000), card.cvc, config, 'cardCvc');
      results.paymentCompletion = inspectTopPaymentCompletion(card);
    }

    if (includeAddress) {
      if (config.billingWholeField === true && billingInfo.doSi) {
        const stateField = await waitForTopField('state', 3000);
        if (stateField) results.state = await fillTopState(stateField, billingInfo.doSi, config);
      }
      results.fullName = await typeIntoTopBillingField(await waitForTopField('fullName', 12000), billingInfo.fullName, config, 'fullName');
      if (config.billingWholeField !== true && billingInfo.doSi) {
        const stateField = await waitForTopField('state', 3000);
        if (stateField) results.state = await fillTopState(stateField, billingInfo.doSi, config);
      }
      results.city = await typeIntoTopBillingField(await waitForTopField('city', 12000), billingInfo.city, config, 'city');
      results.address1 = await typeIntoTopBillingField(await waitForTopField('address1', 12000), billingInfo.address1, config, 'address1');
      const address2Field = await waitForTopField('address2', 3000);
      if (address2Field) results.address2 = await typeIntoTopBillingField(address2Field, billingInfo.address2 || '', config, 'address2');
      results.postalCode = await typeIntoTopBillingField(await waitForTopField('postalCode', 12000), billingInfo.postalCode, config, 'postalCode');
      // City and postcode changes can rebuild the current province control.
      // Verify the current control after every other address field and repair
      // it once when the committed state drifted during that rerender.
      if (billingInfo.doSi && !isPakistanTopStateAbsent(billingInfo) &&
          !topFieldMatchesExpected(findFirstVisible(TOP_CHECKOUT_SELECTORS.state), billingInfo.doSi, 'state')) {
        const currentStateField = await waitForTopField('state', 4000);
        if (currentStateField) {
          results.state = await fillTopState(currentStateField, billingInfo.doSi, config);
        }
      }
      results.addressCompletion = inspectTopAddressCompletion(billingInfo);
      results.addressCompletion = await reconcileTopAddressAfterState(
        billingInfo, config, results, results.addressCompletion
      );
      // The hosted checkout already chooses the country. Inspect its current
      // value without focusing or dispatching events to that field. Some
      // checkout variants fix country at session level and render no control.
      const countryField = getTopCheckoutFields().country;
      results.countryNotApplicable = !!billingInfo.country && !countryField;
      results.country = !!billingInfo.country && !!countryField && topFieldMatchesExpected(
        countryField, billingInfo.country, 'country'
      );
      if (results.countryNotApplicable) {
        log('Top country control not rendered; checkout country is fixed');
      }
      if (billingInfo.country && !results.countryNotApplicable && results.country === false) {
        results.addressCompletion.complete = false;
        if (!results.addressCompletion.missingFields.includes('country')) {
          results.addressCompletion.missingFields.push('country');
        }
      }
      results.stateNotApplicable = !!billingInfo.doSi && isPakistanTopStateAbsent(billingInfo);
      if (billingInfo.doSi && results.state !== true && !results.stateNotApplicable) {
        results.addressCompletion.complete = false;
        if (!results.addressCompletion.missingFields.includes('state')) {
          results.addressCompletion.missingFields.push('state');
        }
      }
    }

    return {
      PAYMENT: includePayment ? {
        frameType: 'PAYMENT',
        success: true,
        results: {
          cardNumber: results.cardNumber,
          cardExpiry: results.cardExpiry,
          cardCvc: results.cardCvc,
          completion: results.paymentCompletion
        }
      } : null,
      ADDRESS: includeAddress ? {
        frameType: 'ADDRESS',
        success: true,
        results: {
          name: results.fullName,
          country: results.country,
          doSi: results.state,
          stateNotApplicable: results.stateNotApplicable,
          city: results.city,
          address1: results.address1,
          address2: results.address2,
          postalCode: results.postalCode,
          completion: results.addressCompletion
        }
      } : null
    };
  }

  function isElementDisabled(el) {
    if (!el) return true;
    if ('disabled' in el && el.disabled) return true;
    try {
      if (el.matches?.(':disabled')) return true;
    } catch (e) {}
    if (String(el.getAttribute?.('aria-disabled') || '').toLowerCase() === 'true') return true;
    if (String(el.getAttribute?.('data-disabled') || '').toLowerCase() === 'true') return true;
    if (String(el.getAttribute?.('data-state') || '').toLowerCase() === 'disabled') return true;
    try {
      if (el.closest?.('[inert]')) return true;
    } catch (e) {}
    const className = typeof el.className === 'string' ? el.className.toLowerCase() : '';
    if (
      className.includes('submitbutton--incomplete') ||
      /(^|\s)(?:is-|btn-)?disabled(?:\s|$)/.test(className)
    ) return true;
    return false;
  }

  function isSubmitButtonLoading(el) {
    if (!el) return false;

    const busyValues = new Set(['true', 'loading', 'pending', 'submitting', 'processing', 'busy']);
    const busyAttributes = ['aria-busy', 'data-loading', 'data-state', 'data-status'];
    for (const name of busyAttributes) {
      const value = String(el.getAttribute?.(name) || '').trim().toLowerCase();
      if (busyValues.has(value)) return true;
    }

    const className = typeof el.className === 'string' ? el.className.toLowerCase() : '';
    const hasBusyClass = className.split(/\s+/).some((token) => (
      /(?:^|--|[_-])(?:is[_-])?(?:loading|submitting|processing|pending|busy)(?:$|--|[_-])/.test(token)
    ));
    if (hasBusyClass) return true;

    try {
      const selector = [
        '[aria-busy="true"]',
        '[role="progressbar"]',
        '[data-loading="true"]',
        '[data-state="loading"]',
        '[data-state="pending"]',
        '[class*="spinner"]',
        '[class*="Spinner"]',
        '[class*="loading"]',
        '[class*="Loading"]'
      ].join(',');
      const indicators = Array.from(el.querySelectorAll?.(selector) || []);
      if (indicators.some((indicator) => {
        if (!indicator || !(indicator instanceof Element)) return false;
        const style = window.getComputedStyle?.(indicator);
        if (style?.display === 'none' || style?.visibility === 'hidden' || style?.opacity === '0') return false;
        const rect = indicator.getBoundingClientRect?.();
        if (rect && (rect.width < 1 || rect.height < 1)) return false;
        return (indicator.getClientRects?.().length || 0) > 0;
      })) return true;
    } catch (e) {}

    return false;
  }

  function getSubmitReadinessBlockReason(el) {
    if (!el) return 'missing';
    if (el.isConnected === false) return 'detached';
    if (!isVisible(el)) return 'hidden';
    if (isSubmitButtonLoading(el)) return 'loading';
    if (isElementDisabled(el)) return 'disabled';
    return '';
  }

  function getSubmitStateSignature(el) {
    if (!el) return '';
    return [
      typeof el.className === 'string' ? el.className : '',
      el.getAttribute?.('aria-busy') || '',
      el.getAttribute?.('aria-disabled') || '',
      el.getAttribute?.('data-loading') || '',
      el.getAttribute?.('data-state') || '',
      el.getAttribute?.('data-status') || '',
      normalizeText(el.textContent || el.value || ''),
      typeof el.innerHTML === 'string' ? el.innerHTML : ''
    ].join('|');
  }

  function getSubmitBlockReason(el) {
    const readinessBlockReason = getSubmitReadinessBlockReason(el);
    if (readinessBlockReason) return readinessBlockReason;

    const style = window.getComputedStyle?.(el);
    if (style?.pointerEvents === 'none') return 'pointer-events-none';

    const rect = el.getBoundingClientRect?.();
    if (!rect || rect.width < 1 || rect.height < 1) return 'zero-size';
    if (typeof document.elementFromPoint !== 'function') return '';

    const viewportWidth = Math.max(1, window.innerWidth || document.documentElement?.clientWidth || 1);
    const viewportHeight = Math.max(1, window.innerHeight || document.documentElement?.clientHeight || 1);
    const centerX = Math.min(viewportWidth - 1, Math.max(0, rect.left + (rect.width / 2)));
    const centerY = Math.min(viewportHeight - 1, Math.max(0, rect.top + (rect.height / 2)));
    const hit = document.elementFromPoint(centerX, centerY);
    if (hit && hit !== el && !el.contains?.(hit)) return 'covered';
    return '';
  }

  function findCommonAncestor(elements = []) {
    const nodes = elements.filter((el) => el instanceof Element);
    if (nodes.length === 0) return null;
    if (nodes.length === 1) return nodes[0].parentElement || nodes[0];

    const ancestorChains = nodes.map((el) => {
      const chain = [];
      let current = el;
      while (current) {
        chain.push(current);
        current = current.parentElement;
      }
      return chain;
    });

    for (const candidate of ancestorChains[0]) {
      if (ancestorChains.every((chain) => chain.includes(candidate))) return candidate;
    }

    return null;
  }

  function getSubmitSearchScopes() {
    const scopes = [];
    const seen = new Set();
    const addScope = (el, priority) => {
      if (!(el instanceof Element) || seen.has(el)) return;
      if (!el.querySelector?.('button, input[type="submit"], [role="button"]')) return;
      seen.add(el);
      scopes.push({ el, priority });
    };

    const targets = getActiveStripeFrameTargets();
    const frames = [targets.payment, targets.address].filter((el) => el instanceof Element);
    const commonAncestor = findCommonAncestor(frames);

    frames.forEach((frame) => {
      addScope(frame.closest('form'), 120);
      addScope(frame.closest('[role="dialog"]'), 116);
      addScope(frame.closest('dialog'), 116);

      let current = frame.parentElement;
      let depth = 0;
      while (current && current !== document.body && current !== document.documentElement && depth < 6) {
        addScope(current, 108 - (depth * 8));
        current = current.parentElement;
        depth += 1;
      }
    });

    if (commonAncestor) {
      addScope(commonAncestor.closest('form'), 118);

      let current = commonAncestor;
      let depth = 0;
      while (current && current !== document.body && current !== document.documentElement && depth < 5) {
        addScope(current, 100 - (depth * 6));
        current = current.parentElement;
        depth += 1;
      }
    }

    addScope(lastSubmitContext, 94);
    addScope(document.body, 0);

    scopes.sort((a, b) => b.priority - a.priority);
    return scopes;
  }

  function getSubmitCandidates({ allowDisabled = true } = {}) {
    const selectors = ['button[type="submit"]', 'input[type="submit"]', 'button', '[role="button"]'];
    const candidates = new Map();
    const frameTargets = getActiveStripeFrameTargets();
    const frames = [frameTargets.payment, frameTargets.address].filter((el) => el instanceof Element);
    const commonAncestor = findCommonAncestor(frames);

    getSubmitSearchScopes().forEach((scope) => {
      scope.el.querySelectorAll(selectors.join(',')).forEach((el) => {
        if (!isVisible(el)) return;
        if (!allowDisabled && getSubmitReadinessBlockReason(el)) return;

        const label = getElementLabel(el);
        if (!looksLikeSubmitAction(label, el)) return;

        const lower = label.toLowerCase();
        const type = (el.getAttribute?.('type') || '').toLowerCase();
        let score = scope.priority;

        if (type === 'submit') score += 35;
        if (/\bpay(?:ment)?\b/.test(lower)) score += 14;
        if (/\bsubscribe\b/.test(lower)) score += 12;
        if (/\bcheckout\b/.test(lower)) score += 10;
        if (/\b(?:place|complete)[\s_-]*order\b/.test(lower)) score += 10;
        if (/\b(?:complete[\s_-]*purchase|purchase|buy)\b/.test(lower)) score += 8;
        if (/\bconfirm\b/.test(lower)) score += 6;
        if (/\bcontinue\b/.test(lower)) score += 2;
        if (!getSubmitReadinessBlockReason(el)) score += 5;

        const parentForm = el.closest('form');
        if (parentForm && frames.some((frame) => parentForm.contains(frame))) score += 18;
        if (commonAncestor && commonAncestor.contains(el)) score += 12;

        const existing = candidates.get(el);
        if (!existing || score > existing.score) {
          candidates.set(el, { el, score, label, type, scopePriority: scope.priority });
        }
      });
    });

    return Array.from(candidates.values()).sort((a, b) => b.score - a.score);
  }

  function findSubmitButton({ allowDisabled = true } = {}) {
    return getSubmitCandidates({ allowDisabled })[0]?.el || null;
  }

  function refreshReadySubmitButton(initialButton) {
    const button = findSubmitButton({ allowDisabled: false });
    if (!button) {
      return {
        button: null,
        reason: initialButton?.isConnected === false ? 'detached' : 'disabled',
        rerendered: false
      };
    }
    return {
      button,
      reason: '',
      rerendered: button !== initialButton
    };
  }

  function logSubmitCandidateSnapshot(reason) {
    const snapshot = getSubmitCandidates({ allowDisabled: true }).slice(0, 5).map((entry) => ({
      label: entry.label.slice(0, 80),
      type: entry.type || 'button',
      score: entry.score,
      scopePriority: entry.scopePriority,
      disabled: isElementDisabled(entry.el),
      loading: isSubmitButtonLoading(entry.el),
      connected: entry.el.isConnected !== false
    }));
    log(`Submit diagnostics (${reason}): ${JSON.stringify(snapshot)}`);
  }

  async function waitForReadySubmitButton(timeout = 15000, stableMs = 1000) {
    const startedAt = Date.now();
    let fallback = null;
    let stableButton = null;
    let stableSignature = '';
    let stableSince = 0;
    let lastReason = 'not-found';
    let wakeWait = null;
    let waitTimer = null;
    const notify = () => wakeWait?.();
    submitReadinessWakeups.add(notify);
    const observer = typeof MutationObserver === 'function' && document.documentElement
      ? new MutationObserver(records => {
        if (!fallback || fallback.isConnected === false || !records.length || records.some(record => {
          const target = record.target.nodeType === 3 ? record.target.parentElement : record.target;
          return target === fallback || target?.contains?.(fallback) || fallback.contains?.(target);
        })) notify();
      }) : null;
    observer?.observe(document.documentElement, {
      subtree: true, childList: true, characterData: true, attributes: true,
      attributeFilter: ['disabled', 'aria-disabled', 'aria-busy', 'aria-hidden', 'aria-label',
        'data-state', 'data-loading', 'data-disabled', 'class', 'style', 'hidden', 'inert', 'type']
    });
    document.addEventListener?.('visibilitychange', notify);
    const waitForChange = delay => new Promise(resolve => {
      wakeWait = () => {
        clearTimeout(waitTimer);
        wakeWait = null;
        resolve();
      };
      waitTimer = setTimeout(notify, delay);
    });

    try {
      while ((Date.now() - startedAt) < timeout) {
        if (stopRequested) {
          return { button: fallback, ready: false, reason: 'stopped' };
        }
        const anyButton = findSubmitButton({ allowDisabled: true });
        if (anyButton) {
          fallback = anyButton;
          lastReason = getSubmitReadinessBlockReason(anyButton);
          if (!lastReason) {
            const signature = getSubmitStateSignature(anyButton);
            if (stableButton !== anyButton || stableSignature !== signature) {
              stableButton = anyButton;
              stableSignature = signature;
              stableSince = Date.now();
            }
            if ((Date.now() - stableSince) >= stableMs) {
              return { button: anyButton, ready: true, reason: '' };
            }
          } else {
            stableButton = null;
            stableSignature = '';
            stableSince = 0;
          }
        } else {
          lastReason = 'not-found';
          stableButton = null;
          stableSignature = '';
          stableSince = 0;
        }

        // DOM changes wake this wait immediately, even in a hidden tab. Keep a
        // low-frequency fallback for CSS/layout changes and cancellation.
        const stableRemaining = stableButton ? Math.max(1, stableMs - (Date.now() - stableSince)) : 1000;
        await waitForChange(Math.min(1000, stableRemaining, timeout - (Date.now() - startedAt)));
      }

      return { button: fallback, ready: false, reason: lastReason };
    } finally {
      observer?.disconnect();
      clearTimeout(waitTimer);
      wakeWait = null;
      submitReadinessWakeups.delete(notify);
      document.removeEventListener?.('visibilitychange', notify);
    }
  }

  function describeSubmitFailureReason(reason) {
    if (reason === 'stopped') return 'Run stopped before submit';
    if (reason === 'not-armed') return 'Fill state changed before submit';
    if (reason === 'disabled') return 'Submit button stayed disabled';
    if (reason === 'loading') return 'Submit button stayed in loading state';
    if (reason === 'detached') return 'Submit button was replaced before click';
    if (reason === 'covered') return 'Submit button is covered by another UI element';
    if (reason === 'pointer-events-none') return 'Submit button is not accepting pointer input';
    if (reason === 'click-not-dispatched') return 'Submit button did not dispatch a click event';
    if (reason === 'not-found') return 'Submit button not found near checkout';
    return 'Submit step failed';
  }

  function blockSubmitWhenStopped() {
    if (!stopRequested) return null;
    armedFillCycleId = 0;
    log('Submit blocked: stop was requested before the click');
    return { ok: false, reason: 'stopped', fatal: false };
  }

  function buildBridgeErrorMessage(payload) {
    if (!payload) return '';

    const error = payload.error || {};
    const status = Number(payload.status) || 0;
    const url = String(payload.url || '');
    const code = error.declineCode || error.decline_code || error.code || '';
    const message = normalizeText(error.message || payload.body || '');

    if (url.includes('hcaptcha.com') && status === 429) {
      return 'hCaptcha rate-limited (429)';
    }

    if (url.includes('/v1/payment_pages/') && url.includes('/confirm') && status === 402) {
      if (code && message) return `${code}: ${message}`;
      if (message) return message;
      return 'Stripe confirm failed (402)';
    }

    if (status >= 400) {
      if (code && message) return `${code}: ${message}`;
      if (message) return message;
      return `Request failed (${status})`;
    }

    return '';
  }

  // Classifies explicit payment failures for diagnostics. Advancing to a new
  // card uses a clean checkout for every non-success result, regardless of source.
  function isExplicitPaymentFailure(message = '', error = {}) {
    const code = String(error.declineCode || error.decline_code || error.code || '').toLowerCase();
    const terminalCodes = [
      'card_declined', 'generic_decline', 'insufficient_funds', 'do_not_honor',
      'lost_card', 'stolen_card', 'pickup_card', 'transaction_not_allowed',
      'payment_intent_authentication_failure', 'authentication_failed'
    ];
    if (terminalCodes.includes(code)) return true;
    const text = normalizeText(message).toLowerCase();
    return /\b(?:your |this |the )?card (?:was |has been |is )?declined\b/.test(text)
      || /\b(?:card |payment )?authentication (?:has |had )?failed\b/.test(text)
      || /\b(?:could not|unable to) authenticate (?:your |this |the )?(?:card|payment|payment method)\b/.test(text)
      || text.includes('บัตรของคุณถูกปฏิเสธ')
      || /\bpayment (?:was )?not approved\b/.test(text)
      || text.includes('การชำระเงินไม่ได้รับอนุมัติ');
  }

  function classifyAttemptFailure(result) {
    if (result?.status !== 'error') return null;
    const message = normalizeText(result.message || result.reason || '');
    if (isOfferUnavailableResult(result)) {
      return { failureClass: 'offer_unavailable', failureReasonRaw: message || OFFER_UNAVAILABLE_TITLE };
    }
    const lower = message.toLowerCase();
    const code = String(result.error?.declineCode || result.error?.decline_code || result.error?.code || '').toLowerCase();
    const transient = [
      'authentication required', 'authentication_required', '3ds', 'challenge',
      'captcha', 'redirect detected', 'network error', 'timeout', 'timed out',
      'processing_error', 'try again later', 'pending'
    ].some(part => lower.includes(part) || code === part);
    if (transient) return null;

    const issuerDecline = [
      'card_declined', 'generic_decline', 'insufficient_funds', 'do_not_honor',
      'lost_card', 'stolen_card', 'pickup_card', 'transaction_not_allowed'
    ].includes(code)
      || /\b(?:your |this |the )?card (?:was |has been |is )?declined\b/.test(lower)
      || lower.includes('บัตรของคุณถูกปฏิเสธ');
    if (issuerDecline) return { failureClass: 'issuer_decline', failureReasonRaw: message || code };

    const authenticationFailed = ['payment_intent_authentication_failure', 'authentication_failed'].includes(code)
      || /\b(?:card |payment )?authentication (?:has |had )?failed\b/.test(lower)
      || /\b(?:could not|unable to|we are unable to) authenticate (?:your |this |the )?(?:card|payment|payment method)\b/.test(lower)
      || lower.includes('เราตรวจสอบสิทธิ์วิธีการชำระเงินของคุณไม่ได้')
      || lower.includes('ไม่สามารถตรวจสอบสิทธิ์วิธีการชำระเงิน');
    if (authenticationFailed) {
      return { failureClass: 'payment_authentication_failed', failureReasonRaw: message || code };
    }

    if (result.terminalFailure === true && message) {
      return { failureClass: 'unknown_failure', failureReasonRaw: message };
    }
    return null;
  }

  function createAttemptRequestId(sessionId, index, phase = '') {
    const safeSession = String(sessionId || 'session').replace(/[^A-Za-z0-9._:-]/g, '-').slice(0, 60);
    // Stable for one logical card attempt so a lost native-host response can
    // be retried without creating a second JSONL event.
    return `f9-attempt-${safeSession}-${index}${phase ? `-${phase}` : ''}`;
  }

  async function recordAttemptStarted(card, sessionId, index) {
    const routeLength = Number.parseInt(card?.routeLength, 10);
    const response = await chrome.runtime.sendMessage({
      action: 'SAF_RECORD_ATTEMPT_STARTED',
      event: {
        requestId: createAttemptRequestId(sessionId, index, 'started'),
        cardNumber: String(card?.number || '').replace(/\D/g, ''),
        expiry: String(card?.expiry || '').trim(),
        routeLength: Number.isInteger(routeLength) ? routeLength : null,
        routePrefix: String(card?.routePrefix || '').trim() || null
      }
    });
    if (!response?.ok || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(response.attemptId || ''))) {
      throw new Error(response?.code || response?.error || 'Attempt start could not be saved.');
    }
    return { recorded: true, attemptId: String(response.attemptId).toLowerCase() };
  }

  async function recordAttemptResult(card, result, sessionId, index, attemptId = '') {
    const success = result?.status === 'success';
    const classified = success ? null : classifyAttemptFailure(result);
    if (!success && !classified) return { recorded: false, reason: 'not-final' };
    const pan = String(card?.number || '').replace(/\D/g, '');
    const expiry = String(card?.expiry || '').trim();
    const routeLength = Number.parseInt(card?.routeLength, 10);
    const routePrefix = String(card?.routePrefix || '').trim();
    const response = await chrome.runtime.sendMessage({
      action: attemptId ? 'SAF_RECORD_ATTEMPT_RESULT' : 'SAF_RECORD_ATTEMPT_EVENT',
      event: {
        schemaVersion: 1,
        requestId: createAttemptRequestId(sessionId, index, attemptId ? 'result' : ''),
        ...(attemptId ? { attemptId } : {}),
        outcome: success ? 'success' : 'failure',
        failureReasonRaw: classified?.failureReasonRaw || null,
        failureClass: classified?.failureClass || null,
        countsAsFailure: !success && classified?.failureClass !== 'offer_unavailable',
        cardNumber: pan,
        expiry,
        routeLength: Number.isInteger(routeLength) ? routeLength : null,
        routePrefix: routePrefix || null
      }
    });
    if (!response?.ok) {
      throw new Error(response?.code || response?.error || 'Attempt event could not be saved.');
    }
    return { recorded: true, failureClass: classified?.failureClass || null, attemptId: response.attemptId };
  }

  async function recordFinalFailureAttempt(card, result, sessionId, index, attemptId = '') {
    if (result?.status !== 'error') return { recorded: false, reason: 'not-final' };
    return recordAttemptResult(card, result, sessionId, index, attemptId);
  }

  function isExplicitConfirmFailure(payload) {
    if (Number(payload?.status) !== 402) return false;
    try {
      const url = new URL(String(payload.url || ''));
      if (url.origin !== 'https://api.stripe.com'
        || !/^\/v1\/payment_pages\/[^/]+\/confirm$/.test(url.pathname)) return false;
    } catch (e) { return false; }
    return isExplicitPaymentFailure(payload.error?.message || '', payload.error || {});
  }

  function shouldReloadAfterSubmitFailure(result) {
    return result?.status === 'error' && !isOfferUnavailableResult(result);
  }

  function isOaicsCheckoutUrl(value) {
    try {
      const url = new URL(String(value || ''));
      return url.protocol === 'https:' && url.hostname === 'chatgpt.com'
        && !url.username && !url.password && !url.port
        && /^\/checkout\/openai_llc\/oaics_[0-9a-fA-F]{32}\/?$/.test(url.pathname);
    } catch (error) { return false; }
  }

  function isSameCheckoutPageUrl(currentUrl, expectedUrl) {
    try {
      const current = new URL(String(currentUrl || ''));
      const expected = new URL(String(expectedUrl || ''));
      return current.origin === expected.origin
        && current.pathname === expected.pathname
        && current.search === expected.search;
    } catch (e) {
      return false;
    }
  }

  function resetAutofillRuntimeForNavigation() {
    stopSubmitPageErrorTracking();
    window.__stripeAutoFillRunning = false;
    submitResultPending = false;
    fillResultPending = false;
    activeSubmitToken = 0;
    activeSubmitFillCycleId = 0;
    activeAsyncFillCycleId = 0;
    armedFillCycleId = 0;
  }

  function buildCheckoutReloadResumeCommand({
    billingInfo,
    staticCards,
    config,
    lazyCards,
    totalCards,
    nextIndex,
    checkoutUrl,
    sessionId,
    multiTab = false,
    billingWholeField = false
  }) {
    return {
      action: 'START_AUTOFILL',
      billingInfo: sanitizeBillingInfo(billingInfo),
      cards: lazyCards ? [] : staticCards,
      config,
      lazyCards,
      cardLimit: totalCards,
      startIndex: nextIndex,
      resumeAfterCheckoutReload: true,
      resumeSafetyVersion: 1,
      allowPlusCheckout: true,
      ...(multiTab ? { multiTab: true } : {}),
      ...(billingWholeField ? { billingWholeField: true } : {}),
      checkoutUrl,
      timestamp: Date.now(),
      resumeAt: Date.now() + normalizeDelay(config?.cardDelay, 1000, 0, 600000),
      sessionId
    };
  }

  async function queueAutofillResumeAfterCheckoutReload({
    billingInfo,
    staticCards,
    config,
    lazyCards,
    totalCards,
    nextIndex,
    checkoutUrl,
    sessionId,
    multiTab = false,
    billingWholeField = false
  }) {
    if (stopRequested || nextIndex >= totalCards || isOaicsCheckoutUrl(checkoutUrl)) return false;
    if (await isAutofillSessionCancelled(sessionId)) {
      stopRequested = true;
      return false;
    }
    let parsedCheckoutUrl;
    try {
      parsedCheckoutUrl = new URL(String(checkoutUrl || ''));
      if (!['http:', 'https:'].includes(parsedCheckoutUrl.protocol)) return false;
    } catch (e) {
      return false;
    }

    const command = buildCheckoutReloadResumeCommand({
      billingInfo,
      staticCards,
      config,
      lazyCards,
      totalCards,
      nextIndex,
      checkoutUrl,
      sessionId,
      multiTab,
      billingWholeField
    });
    const progress = buildCardPreview(
      staticCards[nextIndex] || {},
      nextIndex + 1,
      totalCards,
      'running',
      'Reloading Checkout',
      'Waiting for a clean checkout before filling the next card',
      billingInfo
    );

    try {
      lastCardPreview = progress;
      await chrome.storage.local.set({
        _pendingCommand: command,
        _autoFillProgress: progress
      });
    } catch (error) {
      log(`Unable to save checkout reload continuation: ${error?.message || error}`);
      return false;
    }

    if (stopRequested || await isAutofillSessionCancelled(sessionId) || stopRequested) {
      stopRequested = true;
      await chrome.storage.local.remove('_pendingCommand');
      log('Stop requested while saving continuation; navigation cancelled');
      return false;
    }

    updateProfileCardIndicator(progress);
    try { chrome.runtime.sendMessage({ action: 'CARD_PROGRESS', progress }); } catch (e) {}
    sendStatus(`🔄 Tải lại checkout trước thẻ ${nextIndex + 1}/${totalCards}...`, 'running', { sessionId });
    persistStatusHistory(`Reloading checkout before card ${nextIndex + 1}/${totalCards}`, 'running', {
      sessionId,
      source: 'content'
    });
    resetAutofillRuntimeForNavigation();
    log(`Continuation saved; loading a clean checkout before card ${nextIndex + 1}/${totalCards}`);
    if (isSameCheckoutPageUrl(window.location.href, parsedCheckoutUrl.href)) {
      window.location.reload();
    } else {
      window.location.assign(parsedCheckoutUrl.href);
    }
    return true;
  }

  async function finishAutofillRun(sessionId, reloadAfterFailure, checkoutUrl) {
    resetAutofillRuntimeForNavigation();
    updateProfileCardIndicator(null);
    await chrome.storage.local.remove(['_pendingCommand', '_autoFillProgress']);
    await clearActiveStatusSession(sessionId);
    // A redirect may be an ongoing authentication flow. Never reload that page.
    if (reloadAfterFailure && !stopRequested && !isOaicsCheckoutUrl(checkoutUrl)
      && window.location.href === checkoutUrl) {
      window.location.reload();
    }
  }

  function isPaymentNotApprovedResult(result) {
    if (result?.status !== 'error') return false;
    return isPaymentNotApprovedMessage(result.message || result.reason || '');
  }

  async function stopAndCloseProfileForPaymentNotApproved(sessionId, message) {
    stopRequested = true;
    stopRequestVersion += 1;
    window.__stripeAutoFillRunning = false;
    updateProfileCardIndicator(null);
    await persistAutofillCancellation(sessionId).catch(() => {});
    await chrome.storage.local.remove(['_pendingCommand', '_autoFillProgress']).catch(() => {});
    await clearActiveStatusSession(sessionId);
    try {
      await chrome.runtime.sendMessage({
        action: 'SAF_CLOSE_PROFILE',
        reason: 'payment_not_approved',
        message: normalizeText(message),
        sessionId
      });
    } catch (error) {
      log(`Profile close request failed: ${error?.message || error}`);
    }
  }

  function notePageBridgeError(message, source, terminalFailure = false) {
    const text = normalizeText(message);
    if (!text) return;

    pageBridgeError = { message: text, source, terminalFailure };
    log(`🔴 ${source}: ${text}`);
  }

  function getPageBridgeSuccess(payload) {
    if (!payload) return null;
    const url = String(payload.url || '').toLowerCase();
    const statusCode = Number(payload.status) || 0;
    const paymentStatus = String(payload.paymentStatus || '').trim().toLowerCase();
    if (!url.includes('/v1/payment_pages/') || !url.includes('/confirm')) return null;
    if (statusCode < 200 || statusCode >= 300) return null;
    if (!['succeeded', 'paid', 'complete', 'completed', 'active'].includes(paymentStatus)) return null;
    return { detail: paymentStatus, source: 'page-request' };
  }

  function startSubmitMonitoring(fillCycleId = 0) {
    activeSubmitToken = ++submitTokenSequence;
    activeSubmitFillCycleId = Number(fillCycleId) || 0;
    submitResultPending = true;
    pageBridgeError = null;
    pageBridgeSuccess = null;
    pageBridgeOfferUnavailable = null;
    popupChallengeDetectedAt = 0;
    popupChallengeMessage = '';
    popupChallengeType = '';
    markKnownAuxiliaryIframes();
    // Observe before dispatching the click so synchronous error clear/repaint is not lost.
    startSubmitPageErrorTracking(lastSubmitResultBaseline || captureSubmitResultBaseline(), activeSubmitToken);
    window.postMessage({
      source: 'SAF_CONTENT_SCRIPT',
      event: 'SUBMIT_START',
      token: activeSubmitToken
    }, '*');
  }

  // ══════════════════════════════════════════════
  //  Console interceptor (for "Failed to process Stripe checkout")
  // ══════════════════════════════════════════════
  const origConsoleLog = console.log.bind(console);
  const origConsoleError = console.error.bind(console);

  function interceptConsole(origFn, args) {
    if (submitResultPending || fillResultPending) {
      for (const arg of args) {
        if (typeof arg === 'string' && arg.includes('Failed to process Stripe checkout')) {
          const errorObj = args.find(a => typeof a === 'object' && a !== null);
          lastStripeError = errorObj || { raw: arg };
        }
        if (typeof arg === 'object' && arg?.error?.decline_code) {
          lastStripeError = arg;
        }
      }
    }
    return origFn(...args);
  }

  console.log = function(...args) {
    if (args[0]?.startsWith?.('[SAF]')) return origConsoleLog(...args);
    return interceptConsole(origConsoleLog, args);
  };
  console.error = function(...args) {
    return interceptConsole(origConsoleError, args);
  };

  // ══════════════════════════════════════════════
  //  Iframe communication
  // ══════════════════════════════════════════════
  const iframeResponses = [];
  const clearResponses = [];
  const inspectResponses = [];
  const stripeFrameReadyAt = new WeakMap();
  const stripeFrameDiagnostics = new WeakMap();

  function buildAddressStateDiagnosticSuffix(completion) {
    const diagnostic = completion?.diagnostics?.state;
    if (!diagnostic || typeof diagnostic !== 'object') return '';

    const controls = Array.isArray(diagnostic.controls) ? diagnostic.controls : [];
    const control = controls.find((entry) => entry?.connected && entry?.visible && !entry?.disabled)
      || controls[0]
      || null;
    const details = [];

    if (diagnostic.outcome) details.push(String(diagnostic.outcome));
    if (diagnostic.policyVersion) details.push(String(diagnostic.policyVersion));
    if (diagnostic.expected) details.push(`expected "${String(diagnostic.expected).slice(0, 60)}"`);
    if (control?.tag) {
      const optionDetail = control.tag === 'select' ? `, options=${Number(control.optionCount) || 0}` : '';
      details.push(`${control.tag}${optionDetail}`);
    } else {
      details.push('control=none');
    }
    if (Number.isFinite(Number(diagnostic.elapsedMs))) {
      details.push(`${Math.max(0, Math.round(Number(diagnostic.elapsedMs)))}ms`);
    }

    return details.length ? ` (${details.join('; ')})` : '';
  }

  function buildIncompleteIframeMessage(frameType, completion) {
    const missingFields = Array.isArray(completion?.missingFields) ? completion.missingFields.filter(Boolean) : [];
    const label = frameType === 'PAYMENT' ? 'Payment' : frameType === 'ADDRESS' ? 'Address' : frameType || 'Iframe';
    const diagnosticSuffix = frameType === 'ADDRESS' && missingFields.includes('state')
      ? buildAddressStateDiagnosticSuffix(completion)
      : '';
    return missingFields.length > 0
      ? `${label} incomplete: ${missingFields.join(', ')}${diagnosticSuffix}`
      : `${label} incomplete`;
  }

  function buildMissingFrameResponseMessage(frameType) {
    return frameType === 'ADDRESS'
      ? 'Address frame did not respond for this card'
      : 'Payment frame did not respond for this card';
  }

  function isStructuralFillError(message) {
    const lower = normalizeText(message).toLowerCase();
    if (!lower) return false;
    return [
      'address frame did not respond',
      'address incomplete',
      'payment frame did not respond',
      'payment incomplete',
      'field is incomplete',
      'this field is incomplete',
      'required field',
      'complete all required',
      'fill out all required',
      'missing required'
    ].some((part) => lower.includes(part));
  }

  function isTrustedStripeFrameMessage(event) {
    if (!event || event.origin !== STRIPE_FRAME_ORIGIN) return false;
    return Boolean(getStripeFrameElementBySource(event.source));
  }

  window.addEventListener('message', (e) => {
    if (!e.data) return;

    if (e.source === window && e.data.source === 'SAF_PAGE_BRIDGE') {
      if (e.data.event === 'bridge_ready') {
        log('✓ Page bridge ready');
        return;
      }

      if (e.data.event === 'billing_tax_activity') {
        noteBillingTaxActivity(e.data.payload);
        return;
      }

      if (!activeSubmitToken || (Number(e.data.token) || 0) !== activeSubmitToken) return;

      if (e.data.event === 'console_error') {
        const err = e.data.payload?.error;
        if (err) {
          lastStripeError = {
            error: {
              message: err.message || '',
              code: err.code || '',
              decline_code: err.declineCode || err.decline_code || '',
              type: err.type || ''
            }
          };
          log(`🔴 Page console error: ${(err.declineCode || err.code || 'error')}: ${err.message || 'Unknown error'}`);
        } else if (e.data.payload?.text) {
          lastStripeError = { raw: e.data.payload.text };
          log(`🔴 Page console error: ${e.data.payload.text.substring(0, 180)}`);
        }
        return;
      }

      if (e.data.event === 'request_result') {
        if (e.data.payload?.checkoutResult?.promoRemoved === true) {
          pageBridgeSuccess = null;
          pageBridgeOfferUnavailable = buildOfferUnavailableResult('promo_removed', 'page-confirm');
          log('Checkout confirm removed the promotion; stopping before any retry.');
          return;
        }
        const message = buildBridgeErrorMessage(e.data.payload);
        if (message) {
          notePageBridgeError(message, 'page-request', isExplicitConfirmFailure(e.data.payload));
        }
        const confirmedSuccess = getPageBridgeSuccess(e.data.payload);
        if (confirmedSuccess) pageBridgeSuccess = confirmedSuccess;
        return;
      }

      return;
    }

    if (!e.data.type || !isTrustedStripeFrameMessage(e)) return;

    if (e.data.type === 'STRIPE_IFRAME_DIAGNOSTIC') {
      const diagnostic = e.data.data || null;
      if (e.source && typeof e.source === 'object') {
        stripeFrameDiagnostics.set(e.source, {
          data: diagnostic,
          at: Date.now()
        });
      }
      log(`📊 ${diagnostic?.frameType || 'OTHER'}: ${Number(diagnostic?.inputCount) || 0} inputs`);
    }
    if (e.data.type === 'STRIPE_IFRAME_READY') {
      if (e.source && typeof e.source === 'object') {
        stripeFrameReadyAt.set(e.source, {
          frameType: normalizeStripeFrameType(e.data.frameType) || e.data.frameType,
          initialFrameType: normalizeStripeFrameType(e.data.initialFrameType) || e.data.initialFrameType || e.data.frameType,
          at: Date.now()
        });
      }
      log(`✓ Iframe ready: ${e.data.frameType}`);
    }
    if (e.data.type === 'STRIPE_AUTOFILL_CLEARED') {
      clearResponses.push(e.data);
      log(`âœ“ ${e.data.frameType} cleared`);
    }
    if (e.data.type === 'STRIPE_AUTOFILL_INSPECTED') {
      inspectResponses.push(e.data);
      log(`Inspect ${e.data.frameType}: ${JSON.stringify(e.data.results)}`);
    }
    if (e.data.type === 'STRIPE_AUTOFILL_DONE') {
      iframeResponses.push(e.data);
      const responseCycleId = Number(e.data.cycleId) || 0;
      const isCurrentFillCycle = fillResultPending && responseCycleId > 0 && responseCycleId === activeFillCycleId;
      log(`✓ ${e.data.frameType} done: ${JSON.stringify(e.data.results)}`);

      if (isCurrentFillCycle && e.data.results?.validationError) {
        iframeError = iframeError || e.data.results.validationError;
        log(`Payment validation blocked submit: ${e.data.results.validationError}`);
      }
      if (isCurrentFillCycle && e.data.results?.completion?.complete === false) {
        const incompleteMessage = buildIncompleteIframeMessage(e.data.frameType, e.data.results.completion);
        iframeError = iframeError || incompleteMessage;
        log(`Iframe completion blocked submit: ${incompleteMessage}`);
      }
      if (isCurrentFillCycle && e.data.success === false && e.data.error) {
        iframeError = e.data.error;
        log(`🔴 ${e.data.frameType} fill error: ${iframeError}`);
      }
    }
    // Error reported by iframe's MutationObserver
    if (e.data.type === 'STRIPE_IFRAME_ERROR') {
      if (shouldAcceptAsyncIframeError(e.data.error, e.data.cycleId)) {
        iframeError = e.data.error;
        log(`🔴 Iframe ${e.data.frameType} error: ${iframeError}`);
      } else if (e.data.error) {
        log(`Ignoring stale iframe ${e.data.frameType} error outside submit wait: ${normalizeText(e.data.error).substring(0, 140)}`);
      }
    }
    // On-demand error check response
    if (e.data.type === 'STRIPE_ERROR_REPORT') {
      if (e.data.error && shouldAcceptAsyncIframeError(e.data.error, e.data.cycleId)) {
        iframeError = e.data.error;
        log(`🔴 Error report from ${e.data.frameType}: ${iframeError}`);
      } else if (e.data.error) {
        log(`Ignoring stale error report from ${e.data.frameType}: ${normalizeText(e.data.error).substring(0, 140)}`);
      }
    }
  });

  function sendToStripeIframes(billingInfo, card, config, cycleId, options = {}) {
    const {
      includePayment = true,
      includeAddress = true
    } = options;
    const msg = {
      type: 'STRIPE_AUTOFILL_DATA',
      billingInfo: includeAddress ? sanitizeBillingInfo(billingInfo) : null,
      card: includePayment ? card : null,
      config,
      typeDelay: getSettleTypingDelay(config),
      cycleId
    };
    const targets = getActiveStripeFrameTargets();
    const expectedTypes = [];
    if (includePayment && targets.payment?.contentWindow) {
      try {
        targets.payment.contentWindow.postMessage(msg, STRIPE_FRAME_ORIGIN);
        expectedTypes.push('PAYMENT');
      } catch (e) {}
    }
    if (includeAddress && targets.address?.contentWindow) {
      try {
        targets.address.contentWindow.postMessage(msg, STRIPE_FRAME_ORIGIN);
        expectedTypes.push('ADDRESS');
      } catch (e) {}
    }
    log(`Sent data → ${expectedTypes.join(', ') || '0'} frame(s)`);
    return expectedTypes;
  }

  function getStripeFrameTarget(frameType) {
    const targets = getActiveStripeFrameTargets();
    const target = frameType === 'PAYMENT' ? targets.payment : targets.address;
    return target || getStripeFrameTargetFallback(frameType);
  }

  async function waitForStripeFrameTarget(frameType, timeout = 12000) {
    const startedAt = Date.now();
    let lastDiagnosticRequestAt = -Infinity;
    let lastEnsureRequestAt = -Infinity;
    await ensureStripeIframeFillers(`wait-${frameType}`, { force: true });
    while ((Date.now() - startedAt) < timeout) {
      const elapsed = Date.now() - startedAt;
      if (elapsed - lastEnsureRequestAt >= 1500) {
        lastEnsureRequestAt = elapsed;
        await ensureStripeIframeFillers(`wait-${frameType}`);
      }
      if (elapsed - lastDiagnosticRequestAt >= 350) {
        lastDiagnosticRequestAt = elapsed;
        requestStripeFrameDiagnostics(frameType);
      }

      const target = getStripeFrameTarget(frameType);
      if (target?.contentWindow) return target;
      await sleep(100);
    }
    requestStripeFrameDiagnostics(frameType);
    const target = getStripeFrameTarget(frameType);
    return target?.contentWindow ? target : null;
  }

  function normalizeDiagnosticInputValue(value) {
    return String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ');
  }

  function diagnosticInputDescriptor(input) {
    if (!input || typeof input !== 'object') return '';
    return [input.id, input.name, input.autocomplete, input.placeholder, input.type, input.tag]
      .map(normalizeDiagnosticInputValue)
      .filter(Boolean)
      .join(' ');
  }

  function diagnosticHasVisiblePaymentField(diagnostic, fieldType) {
    const inputs = Array.isArray(diagnostic?.inputs) ? diagnostic.inputs : [];
    return inputs.some((input) => {
      if (!input || input.visible === false) return false;
      const descriptor = diagnosticInputDescriptor(input);
      if (!descriptor) return false;
      if (fieldType === 'number') {
        return /\bcc number\b/.test(descriptor)
          || /\b(card ?)?number(input)?\b/.test(descriptor)
          || /\bnumber\b/.test(descriptor);
      }
      if (fieldType === 'expiry') {
        return /\bcc exp\b/.test(descriptor)
          || /\bexp(ir(y|ation)?| date)?(input)?\b/.test(descriptor)
          || /\bexpiry\b/.test(descriptor);
      }
      if (fieldType === 'cvc') {
        return /\bcc csc\b/.test(descriptor)
          || /\b(cvc|cvv|security code|securitycode)(input)?\b/.test(descriptor);
      }
      return false;
    });
  }

  function diagnosticHasCompletePaymentFields(diagnostic) {
    return diagnosticHasVisiblePaymentField(diagnostic, 'number')
      && diagnosticHasVisiblePaymentField(diagnostic, 'expiry')
      && diagnosticHasVisiblePaymentField(diagnostic, 'cvc');
  }

  function getStripeFrameDiagnostic(target) {
    return target?.contentWindow ? stripeFrameDiagnostics.get(target.contentWindow)?.data || null : null;
  }

  function requestStripeFrameDiagnostic(target) {
    try {
      target?.contentWindow?.postMessage({ type: 'STRIPE_AUTOFILL_DIAGNOSTIC' }, STRIPE_FRAME_ORIGIN);
      return true;
    } catch (error) {
      return false;
    }
  }

  function requestStripeFrameDiagnostics(frameType = '') {
    const wantedType = normalizeStripeFrameType(frameType);
    let count = 0;
    document.querySelectorAll('iframe').forEach((el) => {
      if (!el?.contentWindow || !isStripeFrameCandidate(el)) return;
      const knownType = getKnownStripeFrameType(el);
      if (wantedType && knownType && knownType !== wantedType) return;
      if (requestStripeFrameDiagnostic(el)) count += 1;
    });
    return count;
  }

  function isStripeFrameReady(frameType, target) {
    if (!target?.contentWindow) return false;
    const ready = stripeFrameReadyAt.get(target.contentWindow);
    const diagnostic = getStripeFrameDiagnostic(target);
    if (frameType === 'PAYMENT') {
      return diagnosticHasCompletePaymentFields(diagnostic);
    }
    return ready?.frameType === frameType;
  }

  async function waitForStripeFrameReady(frameType, target, timeout = 7000) {
    if (!target?.contentWindow) return false;
    const startedAt = Date.now();
    let lastDiagnosticRequestAt = 0;

    while ((Date.now() - startedAt) < timeout) {
      if (isStripeFrameReady(frameType, target)) return true;
      const elapsed = Date.now() - startedAt;
      if (frameType === 'PAYMENT' && elapsed - lastDiagnosticRequestAt >= 500) {
        lastDiagnosticRequestAt = elapsed;
        requestStripeFrameDiagnostic(target);
      } else if (frameType !== 'PAYMENT' && !lastDiagnosticRequestAt && elapsed > 500) {
        lastDiagnosticRequestAt = elapsed;
        requestStripeFrameDiagnostic(target);
      }
      await sleep(100);
    }

    return isStripeFrameReady(frameType, target);
  }

  function buildIframeFillMessage(frameType, billingInfo, card, config, cycleId) {
    const isPayment = frameType === 'PAYMENT';
    return {
      type: 'STRIPE_AUTOFILL_DATA',
      billingInfo: isPayment ? null : sanitizeBillingInfo(billingInfo),
      card: isPayment ? card : null,
      config,
      typeDelay: getSettleTypingDelay(config),
      cycleId
    };
  }

  function responseHasBlockingFillIssue(frameType, response) {
    if (!response) return true;
    if (response.success !== true) return true;
    if (response.results?.completion?.complete !== true) return true;
    if (response.results?.validationError) return true;
    return false;
  }

  async function fillSingleStripeIframe(frameType, billingInfo, card, config, cycleId) {
    const startedAt = Date.now();
    const timeout = STRIPE_FRAME_RESPONSE_TIMEOUT_MS[frameType] || STRIPE_FRAME_RESPONSE_TIMEOUT_MS.PAYMENT;
    let target = await waitForStripeFrameTarget(frameType, frameType === 'ADDRESS' ? 15000 : 15000);
    const expectedTypes = [frameType];

    if (!target?.contentWindow) {
      log(`Iframe fill timing: frame=${frameType}, outcome=target-missing, elapsedMs=${Date.now() - startedAt}, timeoutMs=${timeout}`);
      return {
        complete: false,
        timedOut: true,
        responses: {},
        respondedTypes: [],
        expectedTypes,
        missingFrameTypes: expectedTypes
      };
    }

    const readyTimeout = frameType === 'ADDRESS' ? 10000 : 15000;
    const ready = await waitForStripeFrameReady(frameType, target, readyTimeout);
    const latestTarget = getStripeFrameTarget(frameType);
    if (latestTarget?.contentWindow && latestTarget !== target && isStripeFrameReady(frameType, latestTarget)) {
      target = latestTarget;
      log(`Iframe ${frameType} target refreshed after diagnostic handshake`);
    }
    if (!ready && !isStripeFrameReady(frameType, target)) {
      log(`Iframe ${frameType} did not send ready within ${readyTimeout}ms; posting fill command as fallback`);
    }

    const msg = buildIframeFillMessage(frameType, billingInfo, card, config, cycleId);
    try {
      target.contentWindow.postMessage(msg, STRIPE_FRAME_ORIGIN);
    } catch (e) {
      log(`Iframe fill timing: frame=${frameType}, outcome=post-failed, elapsedMs=${Date.now() - startedAt}, timeoutMs=${timeout}`);
      return {
        complete: false,
        timedOut: false,
        responses: {},
        respondedTypes: [],
        expectedTypes,
        missingFrameTypes: expectedTypes
      };
    }

    log(`Sent data -> ${frameType} frame`);
    const result = await waitForExpectedIframeResponses(cycleId, expectedTypes, timeout);
    const outcome = result.complete ? 'responded' : result.timedOut ? 'timed-out' : 'incomplete';
    log(`Iframe fill timing: frame=${frameType}, outcome=${outcome}, elapsedMs=${Date.now() - startedAt}, timeoutMs=${timeout}`);
    return result;
  }

  async function fillStripeIframesSequential(billingInfo, card, config, cycleId, options = {}) {
    const {
      includePayment = true,
      includeAddress = true
    } = options;

    const expectedTypes = [];
    const responses = {};
    const respondedTypes = [];
    const missingFrameTypes = [];
    let timedOut = false;

    const merge = (result) => {
      for (const type of result.expectedTypes || []) {
        if (!expectedTypes.includes(type)) expectedTypes.push(type);
      }
      for (const type of result.respondedTypes || []) {
        if (!respondedTypes.includes(type)) respondedTypes.push(type);
      }
      Object.assign(responses, result.responses || {});
      for (const type of result.missingFrameTypes || []) {
        if (!missingFrameTypes.includes(type)) missingFrameTypes.push(type);
      }
      timedOut = timedOut || !!result.timedOut;
    };

    if (includePayment) {
      const paymentResult = await fillSingleStripeIframe('PAYMENT', billingInfo, card, config, cycleId);
      merge(paymentResult);
      if (responseHasBlockingFillIssue('PAYMENT', paymentResult.responses?.PAYMENT)) {
        return {
          complete: false,
          timedOut,
          responses,
          respondedTypes,
          expectedTypes,
          missingFrameTypes
        };
      }
    }

    if (includeAddress) {
      const addressResult = await fillSingleStripeIframe('ADDRESS', billingInfo, card, config, cycleId);
      merge(addressResult);
    }

    return {
      complete: expectedTypes.length > 0 &&
        expectedTypes.every((type) => !responseHasBlockingFillIssue(type, responses[type])) &&
        missingFrameTypes.length === 0,
      timedOut,
      responses,
      respondedTypes,
      expectedTypes,
      missingFrameTypes
    };
  }

  function requestIframeInspection(billingInfo, card, cycleId, options = {}) {
    const {
      includePayment = false,
      includeAddress = false
    } = options;
    const msg = {
      type: 'STRIPE_AUTOFILL_INSPECT',
      billingInfo: includeAddress ? sanitizeBillingInfo(billingInfo) : null,
      card: includePayment ? card : null,
      cycleId
    };
    const targets = getActiveStripeFrameTargets();
    const expectedTypes = [];

    if (includePayment && targets.payment?.contentWindow) {
      try {
        targets.payment.contentWindow.postMessage(msg, STRIPE_FRAME_ORIGIN);
        expectedTypes.push('PAYMENT');
      } catch (e) {}
    }
    if (includeAddress && targets.address?.contentWindow) {
      try {
        targets.address.contentWindow.postMessage(msg, STRIPE_FRAME_ORIGIN);
        expectedTypes.push('ADDRESS');
      } catch (e) {}
    }

    return expectedTypes;
  }

  function askIframesForErrors() {
    const targets = getActiveStripeFrameTargets();
    [targets.payment, targets.address].filter(Boolean).forEach((frame) => {
      try { frame.contentWindow.postMessage({ type: 'STRIPE_CHECK_ERRORS' }, STRIPE_FRAME_ORIGIN); } catch(e) {}
    });
  }

  function sendClearToPaymentIframe(cycleId) {
    const targets = getActiveStripeFrameTargets();
    if (!targets.payment?.contentWindow) return 0;

    try {
      targets.payment.contentWindow.postMessage({ type: 'STRIPE_AUTOFILL_CLEAR', cycleId }, STRIPE_FRAME_ORIGIN);
      return 1;
    } catch (e) {
      return 0;
    }
  }

  function waitForPaymentClear(cycleId, expectedCount = 1, timeout = 5000) {
    return new Promise(resolve => {
      if (expectedCount <= 0) {
        resolve(true);
        return;
      }

      let gotPayment = 0;

      const timer = setTimeout(() => { clearInterval(check); resolve(gotPayment >= expectedCount); }, timeout);
      const check = setInterval(() => {
        for (let i = 0; i < clearResponses.length; i++) {
          if ((clearResponses[i].cycleId || 0) !== cycleId) continue;
          if (clearResponses[i].frameType === 'PAYMENT') gotPayment = 1;
        }
        if (gotPayment >= expectedCount) {
          clearTimeout(timer); clearInterval(check);
          resolve(true);
        }
      }, 60);
    });
  }

  function waitForIframeResponses(cycleId, expectedCount = 2, timeout = 40000) {
    return new Promise(resolve => {
      if (expectedCount <= 0) {
        resolve(false);
        return;
      }

      let gotPayment = 0, gotAddress = 0;

      const timer = setTimeout(() => { clearInterval(check); resolve((gotPayment + gotAddress) > 0); }, timeout);
      const check = setInterval(() => {
        for (let i = 0; i < iframeResponses.length; i++) {
          if ((iframeResponses[i].cycleId || 0) !== cycleId) continue;
          if (iframeResponses[i].frameType === 'PAYMENT') gotPayment = 1;
          if (iframeResponses[i].frameType === 'ADDRESS') gotAddress = 1;
        }
        if ((gotPayment + gotAddress) >= expectedCount) {
          clearTimeout(timer); clearInterval(check);
          log(`✓ Both iframes responded`);
          resolve(true);
        }
      }, 60);
    });
  }

  function waitForExpectedIframeResponses(cycleId, expectedTypes = [], timeout = 40000) {
    return new Promise(resolve => {
      const expected = Array.from(new Set((expectedTypes || []).filter(Boolean)));
      if (expected.length <= 0) {
        resolve({ complete: false, timedOut: false, responses: {}, expectedTypes: [] });
        return;
      }

      const collectResponses = () => {
        const responses = {};

        for (let i = 0; i < iframeResponses.length; i++) {
          const response = iframeResponses[i];
          if ((response.cycleId || 0) !== cycleId) continue;
          if (!expected.includes(response.frameType)) continue;
          if (!responses[response.frameType]) responses[response.frameType] = response;
        }

        const respondedTypes = expected.filter((type) => !!responses[type]);
        return {
          responses,
          respondedTypes,
          complete: respondedTypes.length >= expected.length
        };
      };

      const initial = collectResponses();
      if (initial.complete) {
        log(`âœ“ Expected iframes responded`);
        resolve({ ...initial, timedOut: false, expectedTypes: expected });
        return;
      }

      const timer = setTimeout(() => {
        clearInterval(check);
        const result = collectResponses();
        resolve({ ...result, timedOut: true, expectedTypes: expected });
      }, timeout);

      const check = setInterval(() => {
        const result = collectResponses();
        if (!result.complete) return;
        clearTimeout(timer);
        clearInterval(check);
        log(`âœ“ Expected iframes responded`);
        resolve({ ...result, timedOut: false, expectedTypes: expected });
      }, 60);
    });
  }

  function waitForExpectedInspectResponses(cycleId, expectedTypes = [], timeout = 8000) {
    return new Promise(resolve => {
      const expected = Array.from(new Set((expectedTypes || []).filter(Boolean)));
      if (expected.length <= 0) {
        resolve({ complete: false, timedOut: false, responses: {}, expectedTypes: [] });
        return;
      }

      const collectResponses = () => {
        const responses = {};

        for (let i = 0; i < inspectResponses.length; i++) {
          const response = inspectResponses[i];
          if ((response.cycleId || 0) !== cycleId) continue;
          if (!expected.includes(response.frameType)) continue;
          if (!responses[response.frameType]) responses[response.frameType] = response;
        }

        const respondedTypes = expected.filter((type) => !!responses[type]);
        return {
          responses,
          respondedTypes,
          complete: respondedTypes.length >= expected.length
        };
      };

      const initial = collectResponses();
      if (initial.complete) {
        resolve({ ...initial, timedOut: false, expectedTypes: expected });
        return;
      }

      const timer = setTimeout(() => {
        clearInterval(check);
        const result = collectResponses();
        resolve({ ...result, timedOut: true, expectedTypes: expected });
      }, timeout);

      const check = setInterval(() => {
        const result = collectResponses();
        if (!result.complete) return;
        clearTimeout(timer);
        clearInterval(check);
        resolve({ ...result, timedOut: false, expectedTypes: expected });
      }, 60);
    });
  }

  async function inspectReusableBillingState(billingInfo, timeout = 8000) {
    if (hasTopPageCheckoutFields()) {
      const completion = inspectTopAddressCompletion(billingInfo);
      if (completion.complete) {
        return {
          canReuse: true,
          response: {
            success: true,
            results: { completion }
          }
        };
      }
      return {
        canReuse: false,
        reason: buildIncompleteIframeMessage('ADDRESS', completion),
        response: {
          success: true,
          results: { completion }
        }
      };
    }

    const inspectCycleId = ++activeInspectCycleId;
    const expectedTypes = requestIframeInspection(billingInfo, null, inspectCycleId, { includeAddress: true });

    if (!expectedTypes.includes('ADDRESS')) {
      return { canReuse: false, reason: 'Address frame unavailable for billing reuse' };
    }

    const result = await waitForExpectedInspectResponses(inspectCycleId, expectedTypes, timeout);
    const addressResponse = result.responses?.ADDRESS || null;

    if (!addressResponse) {
      return { canReuse: false, reason: 'Address frame did not confirm the saved billing info' };
    }

    if (addressResponse.success === false) {
      return { canReuse: false, reason: addressResponse.error || 'Address inspection failed' };
    }

    if (addressResponse.results?.completion?.complete === false) {
      return {
        canReuse: false,
        reason: buildIncompleteIframeMessage('ADDRESS', addressResponse.results.completion),
        response: addressResponse
      };
    }

    return { canReuse: true, response: addressResponse };
  }

  async function fillTopPageAddressIfAvailable(billingInfo, config, waitMs = 8000) {
    const available = await waitForTopPageAddressFields(waitMs);
    if (!available) return null;

    log('Top-page billing fields detected, filling side info before submit');
    const responses = await fillTopPageCheckout(billingInfo, {}, config, {
      includePayment: false,
      includeAddress: true
    });
    return responses.ADDRESS || null;
  }

  // ══════════════════════════════════════════════
  //  Submit button click
  // ══════════════════════════════════════════════
  async function clickSubmit(config, fillCycleId, beforeSubmit = null) {
    const persistedStopAtEntry = await blockSubmitForCancelledSession();
    if (persistedStopAtEntry) return persistedStopAtEntry;
    const stoppedAtEntry = blockSubmitWhenStopped();
    if (stoppedAtEntry) return stoppedAtEntry;
    const existingOfferDialog = findOfferUnavailableDialog();
    if (existingOfferDialog) {
      return { ok: false, reason: 'offer_unavailable', message: existingOfferDialog.message, fatal: true };
    }
    if (!fillCycleId || armedFillCycleId !== fillCycleId) {
      log('Submit blocked: current fill cycle is not armed');
      return { ok: false, reason: 'not-armed', fatal: true };
    }

    const maxAttempts = 3;
    const readyDeadline = Date.now() + submitReadyTimeoutMs;
    let lastReason = 'not-found';
    let submitLifecycle = null;
    const abortLifecycle = async (reason) => {
      const lifecycle = submitLifecycle;
      submitLifecycle = null;
      try { await lifecycle?.onAborted?.(reason); } catch (_) {}
    };

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const remainingReadyWaitMs = Math.max(0, readyDeadline - Date.now());
      if (remainingReadyWaitMs <= 0) break;
      const { button: initialSubmitBtn, ready, reason: readinessReason } = await waitForReadySubmitButton(
        remainingReadyWaitMs,
        1000
      );
      const stoppedAfterWait = blockSubmitWhenStopped();
      if (stoppedAfterWait) return { ...stoppedAfterWait, attempts: attempt };

      if (readinessReason === 'stopped') {
        return { ok: false, reason: 'stopped', fatal: false, attempts: attempt };
      }

      if (!initialSubmitBtn) {
        log('⚠ Submit not found');
        lastReason = 'not-found';
        log(`Submit attempt ${attempt}/${maxAttempts}: button not found`);
        logSubmitCandidateSnapshot(lastReason);
        break;
      }

      if (!ready) {
        lastReason = readinessReason || getSubmitReadinessBlockReason(initialSubmitBtn) || 'not-ready';
        log(`Submit not ready after waiting (${lastReason})`);
        log(`Submit attempt ${attempt}/${maxAttempts}: button stayed ${lastReason}`);
        logSubmitCandidateSnapshot(lastReason);
        break;
      }

      let submitBtn = initialSubmitBtn;
      try { submitBtn.scrollIntoView({ block: 'center', inline: 'center' }); } catch (e) {}
      await sleep(32);
      const stoppedAfterScroll = blockSubmitWhenStopped();
      if (stoppedAfterScroll) return { ...stoppedAfterScroll, attempts: attempt };

      const refreshed = refreshReadySubmitButton(initialSubmitBtn);
      if (!refreshed.button) {
        lastReason = refreshed.reason;
        log(`Submit attempt ${attempt}/${maxAttempts}: ${lastReason} after checkout rerender`);
        logSubmitCandidateSnapshot(lastReason);
        await sleep(200 * attempt);
        continue;
      }
      if (refreshed.rerendered) {
        log(`Submit attempt ${attempt}/${maxAttempts}: button rerendered, rechecking fresh DOM element`);
        const replacementWaitMs = Math.max(0, Math.min(5000, readyDeadline - Date.now()));
        const stabilizedReplacement = await waitForReadySubmitButton(replacementWaitMs, 1000);
        if (stabilizedReplacement.reason === 'stopped') {
          return { ok: false, reason: 'stopped', fatal: false, attempts: attempt };
        }
        if (!stabilizedReplacement.button || !stabilizedReplacement.ready) {
          lastReason = stabilizedReplacement.reason || 'not-ready';
          log(`Submit attempt ${attempt}/${maxAttempts}: replacement button stayed ${lastReason}`);
          logSubmitCandidateSnapshot(lastReason);
          await sleep(200 * attempt);
          continue;
        }
        submitBtn = stabilizedReplacement.button;
        try { submitBtn.scrollIntoView({ block: 'center', inline: 'center' }); } catch (e) {}
        await sleep(32);
        const stoppedAfterRerender = blockSubmitWhenStopped();
        if (stoppedAfterRerender) return { ...stoppedAfterRerender, attempts: attempt };
      }

      const blockReason = getSubmitBlockReason(submitBtn);
      if (blockReason) {
        lastReason = blockReason;
        log(`Submit attempt ${attempt}/${maxAttempts}: blocked (${blockReason})`);
        logSubmitCandidateSnapshot(blockReason);
        await sleep(200 * attempt);
        continue;
      }

      const stoppedBeforeClick = await blockSubmitForCancelledSession();
      if (stoppedBeforeClick) return { ...stoppedBeforeClick, attempts: attempt };

      const latestBlockReason = getSubmitBlockReason(submitBtn);
      if (latestBlockReason) return { ok: false, reason: latestBlockReason, fatal: true, attempts: attempt };

      const offerDialogBeforeClick = findOfferUnavailableDialog();
      if (offerDialogBeforeClick) {
        return { ok: false, reason: 'offer_unavailable', message: offerDialogBeforeClick.message, fatal: true, attempts: attempt };
      }

      if (typeof beforeSubmit === 'function') {
        try {
          submitLifecycle = await beforeSubmit() || null;
        } catch (error) {
          return { ok: false, reason: 'attempt-log-failed', message: error?.message || String(error), fatal: true, attempts: attempt };
        }
        const stoppedAfterWriteAhead = await blockSubmitForCancelledSession();
        if (stoppedAfterWriteAhead) {
          await abortLifecycle('stopped');
          return { ...stoppedAfterWriteAhead, attempts: attempt };
        }
        const offerAfterWriteAhead = findOfferUnavailableDialog();
        if (offerAfterWriteAhead) {
          await abortLifecycle('offer_unavailable');
          return { ok: false, reason: 'offer_unavailable', message: offerAfterWriteAhead.message, fatal: true, attempts: attempt };
        }
        const refreshedAfterWriteAhead = refreshReadySubmitButton(submitBtn);
        if (!refreshedAfterWriteAhead.button || refreshedAfterWriteAhead.rerendered) {
          lastReason = refreshedAfterWriteAhead.reason || 'rerendered';
          await abortLifecycle(lastReason);
          continue;
        }
        submitBtn = refreshedAfterWriteAhead.button;
        const postWriteBlockReason = getSubmitBlockReason(submitBtn);
        if (postWriteBlockReason) {
          lastReason = postWriteBlockReason;
          await abortLifecycle(lastReason);
          continue;
        }
      }

      log(`Submit: "${getElementLabel(submitBtn).substring(0, 40)}"`);
      lastSubmitContext =
        submitBtn.closest('form') ||
        submitBtn.closest('[role="dialog"]') ||
        submitBtn.closest('dialog') ||
        submitBtn.closest('section, article, main, aside, div') ||
        submitBtn.parentElement ||
        document.body;
      lastSubmitStartedUrl = window.location.href;
      lastSubmitResultBaseline = captureSubmitResultBaseline();
      startSubmitMonitoring(fillCycleId);

      const clickResult = clickElement(submitBtn);
      await sleep(40);
      if (!clickResult.eventObserved) {
        stopSubmitPageErrorTracking();
        submitResultPending = false;
        activeSubmitFillCycleId = 0;
        lastReason = 'click-not-dispatched';
        await abortLifecycle(lastReason);
        log(`Submit attempt ${attempt}/${maxAttempts}: click event not observed${clickResult.error ? ` (${clickResult.error})` : ''}`);
        logSubmitCandidateSnapshot(lastReason);
        return { ok: false, reason: lastReason, fatal: true, attempts: attempt };
      }

      armedFillCycleId = 0;
      log('✓ Submit click event dispatched');
      try { await submitLifecycle?.onDispatched?.(); } catch (_) {}
      return { ok: true, attempts: attempt, submitTurn: submitLifecycle?.turn || null };
    }

    return { ok: false, reason: lastReason, fatal: true, attempts: maxAttempts };
  }

  // ══════════════════════════════════════════════
  //  Wait for result — console, iframe, main page DOM
  // ══════════════════════════════════════════════
  function summarizeSubmitResultUrl(url) {
    try {
      const parsed = new URL(String(url || ''), window.location.href);
      return `${parsed.origin}${parsed.pathname}`;
    } catch (e) {
      return normalizeText(String(url || '').split('?')[0]).slice(0, 240);
    }
  }

  function classifySubmitResultUrl(url) {
    const lower = summarizeSubmitResultUrl(url).toLowerCase();
    if (!lower) return '';
    if (['hcaptcha', 'recaptcha', 'captcha'].some((part) => lower.includes(part))) return 'captcha';
    if (['3ds', 'challenge', 'authenticate', 'authentication', 'verify', 'verification', 'secure'].some((part) => lower.includes(part))) return 'challenge';
    if (['cancel', 'canceled', 'cancelled', 'error', 'fail', 'failure', 'declin', 'denied'].some((part) => lower.includes(part))) return 'error';
    return '';
  }

  function findNewPageSuccessKeyword(text, baselineWords = new Set()) {
    const lower = String(text || '').toLowerCase();
    return PAGE_SUCCESS_KEYWORDS.find((keyword) => (
      lower.includes(keyword) && !baselineWords.has(keyword)
    )) || '';
  }

  function isUnknownSubmitResult(result) {
    return !result || !['success', 'error'].includes(result.status);
  }

  function waitForSubmitResult(timeout = submitResultTimeoutMs) {
    return new Promise(resolve => {
      const startUrl = lastSubmitStartedUrl || window.location.href;
      const submitStartedAt = Date.now();
      const PAGE_ERROR_GRACE_MS = 2500;
      const REDIRECT_SETTLE_MS = 3000;
      const baseline = lastSubmitResultBaseline || captureSubmitResultBaseline();
      const baselineSuccessWords = new Set(baseline.successWords || []);

      let resolved = false;
      let lastObservedUrl = startUrl;
      let redirectedUrl = '';
      let redirectObservedAt = 0;
      if (!submitPageErrorTracker || submitPageErrorTracker.token !== activeSubmitToken) {
        startSubmitPageErrorTracking(baseline, activeSubmitToken);
      }
      const pageTracker = submitPageErrorTracker;

      const done = (result) => {
        if (resolved) return;
        resolved = true;
        submitResultPending = false;
        activeSubmitFillCycleId = 0;
        pageTracker.disconnect();
        if (submitPageErrorTracker === pageTracker) submitPageErrorTracker = null;
        clearInterval(checker);
        clearTimeout(timer);
        resolve(result);
      };

      const timer = setTimeout(() => done({ status: 'timeout' }), timeout);

      const checker = setInterval(() => {
        const elapsed = Date.now() - submitStartedAt;

        const currentUrl = window.location.href;
        if (currentUrl !== lastObservedUrl) {
          lastObservedUrl = currentUrl;
          redirectedUrl = currentUrl;
          redirectObservedAt = Date.now();
        }
        const redirectType = redirectObservedAt ? classifySubmitResultUrl(redirectedUrl) : '';
        const redirectAge = redirectObservedAt ? (Date.now() - redirectObservedAt) : 0;

        const observedPageError = pageTracker.read();
        if (pageBridgeOfferUnavailable) {
          done(pageBridgeOfferUnavailable);
          return;
        }
        // This dialog explicitly ends offer checkout; keep its exact business
        // error even when generic network errors or success text also appear.
        if (observedPageError && isOfferUnavailableMessage(observedPageError)) {
          done(buildOfferUnavailableResult(observedPageError));
          return;
        }
        const successKeyword = findNewPageSuccessKeyword(
          document.body?.innerText || '', baselineSuccessWords
        );
        if ((pageBridgeSuccess || successKeyword)
          && (lastStripeError || iframeError || pageBridgeError?.message || observedPageError)) {
          done({ status: 'unknown', reason: 'conflicting-payment-signals' });
          return;
        }

        // 1. Console interceptor caught "Failed to process Stripe checkout"
        if (lastStripeError) {
          const err = lastStripeError;
          let message = typeof err === 'string' ? err : (err.raw || err.message || 'Unknown error');
          if (err.error) {
            const code = err.error.decline_code || err.error.code || '';
            message = code ? `${code}: ${err.error.message}` : (err.error.message || 'Unknown');
          }
          done({ status: 'error', message, source: 'console', terminalFailure: isExplicitPaymentFailure(message, err.error || {}) });
          return;
        }

        // 2. Iframe reported error (e.g. "This card type isn't accepted")
        if (iframeError) {
          done({ status: 'error', message: iframeError, source: 'iframe' });
          return;
        }

        // 3. Main page bridge detected a network/app failure
        if (pageBridgeError?.message) {
          done({ status: 'error', message: pageBridgeError.message, source: pageBridgeError.source || 'page-request', terminalFailure: pageBridgeError.terminalFailure === true });
          return;
        }

        // 4. Confirm endpoint returned a transaction-specific terminal status.
        if (pageBridgeSuccess) {
          done({ status: 'success', detail: pageBridgeSuccess.detail, source: pageBridgeSuccess.source });
          return;
        }

        // 5. A new transaction-specific success phrase appeared on the page.
        if (successKeyword) {
          done({ status: 'success', detail: successKeyword });
          return;
        }

        // 6. Authentication / verification / captcha popup appeared after submit
        const popupFrame = getPopupFrameCandidates()[0];
        if (popupFrame) rememberPopupChallenge(popupFrame.summary, popupFrame.popupType);

        // Captcha popups: never auto-fail — user must solve manually
        // 3DS / unknown popups: fail after grace period

        // 6b. Challenge redirect to captcha URL — also wait for user
        if (redirectType === 'captcha') {
          // Don't auto-resolve; wait indefinitely for user to solve.
          // Exit this polling tick and keep waiting for the next one.
          return;
        }

        // 7. Main page error rendered outside Stripe iframes
        if (observedPageError && isStopImmediatelyMessage(observedPageError)) {
          done({ status: 'error', message: observedPageError, source: 'page', stopImmediately: true });
          return;
        }
        if (elapsed >= PAGE_ERROR_GRACE_MS && observedPageError) {
          done({ status: 'error', message: observedPageError, source: 'page' });
          return;
        }

        // 8. Challenge redirect — wait for settle before deciding it's an error
        //    Some sites redirect through 3DS URL as part of normal auth flow
        if (redirectType === 'challenge' && redirectAge >= REDIRECT_SETTLE_MS) {
          done({
            status: 'error',
            message: `Authentication redirect detected: ${summarizeSubmitResultUrl(redirectedUrl)}`,
            source: 'redirect'
          });
          return;
        }

        // 9. Error redirect — also needs settle time to avoid false positives
        if (redirectType === 'error' && redirectAge >= 1500) {
          done({
            status: 'error',
            message: `Redirected to error page: ${summarizeSubmitResultUrl(redirectedUrl)}`,
            source: 'redirect'
          });
          return;
        }

        // 10. Ask iframes to check for errors while polling the page
        askIframesForErrors();

      }, 500);
    });
  }

  // ══════════════════════════════════════════════
  //  MAIN ORCHESTRATOR
  // ══════════════════════════════════════════════
  async function runAutoFill(billingInfo, cards, config, options = {}) {
    billingInfo = sanitizeBillingInfo(billingInfo);
    config = normalizeAutofillConfig(config || {});
    if (options.multiTab) config = accelerateTypingConfig(config, 2);
    if (options.multiTab || options.billingWholeField) config = { ...config, billingWholeField: true };
    const sessionId = options.sessionId || `run_${Date.now()}`;
    if (options.multiTab && window.__safMultiF8AddressCheckpoint?.sessionId !== sessionId) {
      window.__safMultiF8AddressCheckpoint = null;
    }
    const stopVersionAtEntry = stopRequestVersion;
    if ((options.resumeAfterCheckoutReload && stopRequested)
      || await isAutofillSessionCancelled(sessionId)
      || stopRequestVersion !== stopVersionAtEntry) {
      stopRequested = true;
      log('Cancelled autofill session cannot start or resume');
      await finishAutofillRun(sessionId, false);
      return;
    }
    const staticCards = Array.isArray(cards) ? cards.filter(Boolean) : [];
    window.__safAutoFillSessionId = sessionId;
    const lazyCards = options.lazyCards === true || staticCards.length === 0;
    const requestedTotal = lazyCards ? options.cardLimit : (options.cardLimit || staticCards.length);
    const totalCards = lazyCards
      ? normalizeCardLimit(requestedTotal, MAX_CARDS_PER_RUN)
      : Math.min(staticCards.length, normalizeCardLimit(requestedTotal, staticCards.length || 1));
    const requestedStartIndex = Number.parseInt(options.startIndex, 10);
    const startIndex = Number.isFinite(requestedStartIndex)
      ? Math.min(totalCards, Math.max(0, requestedStartIndex))
      : 0;
    rememberActiveStatusSession(sessionId);
    stopRequested = false;
    lastCardPreview = null;
    let abortedByError = false;
    let abortReason = '';
    let billingReuseArmed = false;
    let reloadAfterFailure = false;
    const checkoutUrl = window.location.href;
    const oaicsCheckout = isOaicsCheckoutUrl(checkoutUrl);
    window.__stripeAutoFillRunning = true;
    const missingBillingFields = getMissingBillingFields(billingInfo);
    if (missingBillingFields.length) {
      const message = `Import billing data before starting. Missing: ${missingBillingFields.join(', ')}`;
      sendStatus(message, 'error', { sessionId });
      clearCardPreview({ state: 'error', phase: 'Stopped', detail: message });
      window.__stripeAutoFillRunning = false;
      await chrome.storage.local.remove('_pendingCommand');
      await clearActiveStatusSession(sessionId);
      log(message);
      return;
    }
    persistStatusHistory(`${startIndex > 0 ? 'Run resumed' : 'Run started'} (${totalCards} card(s))`, 'running', {
      sessionId,
      source: 'content'
    });
    log(`Starting: ${totalCards} card(s)`);
    if (totalCards > 0) {
      updateCardPreview(buildCardPreview(
        staticCards[startIndex] || {},
        startIndex + 1,
        totalCards,
        'running',
        'Preparing',
        lazyCards
          ? `Waiting to import card ${startIndex + 1}`
          : (startIndex > 0 ? 'Resuming after checkout reload' : 'Detecting checkout fields'),
        billingInfo
      ));
    } else {
      clearCardPreview({ state: 'idle', phase: 'Standby', detail: 'No cards loaded' });
    }
    const checkoutFieldWaitMs = options.resumeAfterCheckoutReload
      ? CHECKOUT_RELOAD_FIELD_WAIT_MS
      : CHECKOUT_FIELD_WAIT_MS;
    log(`Detecting checkout fields (${checkoutFieldWaitMs}ms timeout)...`);
    if (options.resumeAfterCheckoutReload) {
      sendStatus(`Đợi checkout sẵn sàng sau khi reload thẻ ${startIndex + 1}/${totalCards}...`, 'running', { sessionId });
    }
    let fillMode = await waitForCheckoutFillMode(checkoutFieldWaitMs);
    if (!fillMode) {
      const message = 'Checkout fields not found';
      try { log(`Checkout fields not found snapshot: ${JSON.stringify(getCheckoutDetectionSnapshot()).slice(0, 1500)}`); } catch (error) {}
      sendStatus(message, 'error', { sessionId });
      clearCardPreview({ state: 'error', phase: 'Stopped', detail: message });
      window.__stripeAutoFillRunning = false;
      await chrome.storage.local.remove('_pendingCommand');
      await clearActiveStatusSession(sessionId);
      log(message);
      return;
    }
    log(fillMode === 'top-page' ? 'Using top-page checkout filler' : 'Using Stripe iframe checkout filler');

    for (let i = startIndex; i < totalCards; i++) {
      if (stopRequested) {
        sendStatus(`⏹ Dừng tại thẻ ${i + 1}/${totalCards}`, 'error');
        clearCardPreview({ state: 'stopped', phase: 'Stopped', detail: 'Stop requested' });
        break;
      }

      const paymentOnlyRetry = oaicsCheckout && i > startIndex && billingReuseArmed;
      if (paymentOnlyRetry && !isSameCheckoutPageUrl(window.location.href, checkoutUrl)) {
        abortedByError = true;
        abortReason = 'Trang OAICS đã thay đổi; đã dừng thử thẻ tiếp theo.';
        break;
      }

      cardLogs = [];  // Reset logs for this card
      let card = staticCards[i] || null;
      let cardSource = 'stored list';

      if (lazyCards) {
        try {
          updateCardPreview(buildCardPreview({}, i + 1, totalCards, 'running', 'Importing', 'Loading next card', billingInfo));
          sendStatus(`🔄 [${i + 1}/${totalCards}] Importing card...`, 'running');
          const nextCard = await requestNextAutofillCard(i + 1, totalCards, sessionId);
          card = nextCard.card;
          cardSource = nextCard.source;
          log(`Imported card ${i + 1}/${totalCards} from ${cardSource}`);
        } catch (error) {
          const message = error.message || 'Unable to import next card.';
          abortedByError = true;
          abortReason = message;
          sendStatus(`❌ [${i + 1}/${totalCards}] ${message}`, 'error', { logs: cardLogs.slice() });
          updateCardPreview(buildCardPreview({}, i + 1, totalCards, 'error', 'Import Error', message, billingInfo));
          break;
        }
      }

      if (i > 0 && !paymentOnlyRetry) {
        try {
          updateCardPreview(buildCardPreview(card || {}, i + 1, totalCards, 'running', 'Importing', 'Loading next billing data', billingInfo));
          sendStatus(`🔄 [${i + 1}/${totalCards}] Importing billing data...`, 'running');
          const nextBilling = await requestNextAutofillBillingInfo(i + 1, totalCards, sessionId, config);
          billingInfo = nextBilling.billingInfo;
          billingReuseArmed = false;
          log(`Imported billing profile ${i + 1}/${totalCards}${nextBilling.country ? ` (${nextBilling.country})` : ''}`);
        } catch (error) {
          const message = error.message || 'Unable to import next billing data.';
          abortedByError = true;
          abortReason = message;
          sendStatus(`❌ [${i + 1}/${totalCards}] ${message}`, 'error', { logs: cardLogs.slice() });
          updateCardPreview(buildCardPreview(card || {}, i + 1, totalCards, 'error', 'Import Error', message, billingInfo));
          break;
        }
      }

      if (!card?.number || !card?.expiry || !card?.cvc) {
        abortedByError = true;
        abortReason = 'Card data is incomplete';
        sendStatus(`❌ [${i + 1}/${totalCards}] ${abortReason}`, 'error', { logs: cardLogs.slice() });
        updateCardPreview(buildCardPreview(card || {}, i + 1, totalCards, 'error', 'Import Error', abortReason, billingInfo));
        break;
      }

      const label = formatCardNumber(card.number);

      // Reset error state for this card
      lastStripeError = null;
      iframeError = null;
      pageBridgeError = null;
      pageBridgeSuccess = null;
      pageBridgeOfferUnavailable = null;
      lastSubmitResultBaseline = null;
      submitResultPending = false;
      activeSubmitToken = 0;
      activeSubmitFillCycleId = 0;
      fillResultPending = false;
      activeAsyncFillCycleId = 0;
      armedFillCycleId = 0;
      popupChallengeDetectedAt = 0;
      popupChallengeMessage = '';
      popupChallengeType = '';
      markKnownAuxiliaryIframes();
      if (fillMode !== 'top-page') {
        await ensureStripeIframeFillers(`card-${i + 1}-pre-fill`, { force: true });
      }
      updateCardPreview(buildCardPreview(card, i + 1, totalCards, 'running', 'Clearing', 'Removing previous card data', billingInfo));
      log('Clearing payment fields before fill');
      if (fillMode === 'top-page') {
        if (!hasTopPageCheckoutFields()) {
          fillMode = await waitForCheckoutFillMode(3000);
        }
        await clearTopPagePaymentFields(config);
      } else {
        const clearCycleId = ++activeClearCycleId;
        const clearCount = sendClearToPaymentIframe(clearCycleId);
        if (clearCount > 0) {
          await waitForPaymentClear(clearCycleId, clearCount, 5000);
          await sleep(30);
        }
      }

      // ── Step 1: Fill ──
      sendStatus(`🔄 [${i + 1}/${totalCards}] ${label} — điền...`, 'running');
      log(`── Card ${i + 1}: ${label} ──`);
      const wantsBillingReuse = billingReuseArmed && i > 0;
      let reuseSideInfo = paymentOnlyRetry || wantsBillingReuse;
      let fillDetail = 'Typing card and billing fields';

      if (paymentOnlyRetry) {
        fillDetail = 'Chỉ thay thẻ, giữ nguyên thông tin địa chỉ';
        log('OAICS retry: replacing payment fields only; billing import and refill disabled');
      } else if (wantsBillingReuse) {
        const billingInspection = await inspectReusableBillingState(billingInfo, 8000);
        if (billingInspection.canReuse) {
          reuseSideInfo = true;
          fillDetail = 'Clearing old card and typing card fields only';
          log('Reusing side info from the previous submit');
        } else {
          reuseSideInfo = false;
          fillDetail = 'Billing info was reset, refilling side info';
          log(`Billing reuse unavailable: ${billingInspection.reason}`);
        }
      }

      updateCardPreview(buildCardPreview(
        card,
        i + 1,
        totalCards,
        'running',
        'Filling',
        fillDetail,
        billingInfo
      ));

      const fillCycleId = ++activeFillCycleId;
      activeAsyncFillCycleId = fillCycleId;
      fillResultPending = true;
      const taxBaseline = config.billingWholeField === true ? captureBillingTaxBaseline() : null;
      const fillOptions = { includePayment: true, includeAddress: !reuseSideInfo };
      let expectedFrameTypes = [];
      let fillResponse = null;
      if (fillMode === 'top-page') {
        const topResponses = await fillTopPageCheckout(billingInfo, card, config, fillOptions);
        expectedFrameTypes = ['PAYMENT'];
        if (fillOptions.includeAddress) expectedFrameTypes.push('ADDRESS');
        const responses = {};
        if (topResponses.PAYMENT) responses.PAYMENT = topResponses.PAYMENT;
        if (topResponses.ADDRESS) responses.ADDRESS = topResponses.ADDRESS;
        fillResponse = {
          complete: expectedFrameTypes.every((type) => !responseHasBlockingFillIssue(type, responses[type])),
          responses,
          expectedTypes: expectedFrameTypes,
          timedOut: false
        };
        log(`Filled top-page checkout fields: ${expectedFrameTypes.join(', ')}`);
      } else {
        fillResponse = await fillStripeIframesSequential(billingInfo, card, config, fillCycleId, fillOptions);
        expectedFrameTypes = fillResponse.expectedTypes || [];
      }

      let paymentResponse = fillResponse.responses?.PAYMENT || null;
      let addressResponse = fillResponse.responses?.ADDRESS || null;
      let addressFilledThisCycle = expectedFrameTypes.includes('ADDRESS');

      if (!paymentResponse) {
        iframeError = iframeError || buildMissingFrameResponseMessage('PAYMENT');
      }
      if (paymentResponse?.success === false && paymentResponse.error) {
        iframeError = iframeError || paymentResponse.error;
      }
      if (paymentResponse?.results?.validationError) {
        iframeError = iframeError || paymentResponse.results.validationError;
        log(`Payment validation blocked submit: ${paymentResponse.results.validationError}`);
      }
      if (paymentResponse?.results?.completion?.complete === false) {
        const paymentIncompleteMessage = buildIncompleteIframeMessage('PAYMENT', paymentResponse.results.completion);
        iframeError = iframeError || paymentIncompleteMessage;
        log(`Payment completion blocked submit: ${paymentIncompleteMessage}`);
      }
      if (reuseSideInfo && !paymentOnlyRetry && !iframeError) {
        const { button: submitReadyButton, ready: submitReady } = await waitForReadySubmitButton(1200, 240);
        if (!submitReadyButton || !submitReady || isElementDisabled(submitReadyButton)) {
          log('Billing reuse fallback: submit not ready, refilling side info');
          const recoveryResponse = fillMode === 'top-page'
            ? { responses: await fillTopPageCheckout(billingInfo, card, config, { includePayment: false, includeAddress: true }), expectedTypes: ['ADDRESS'] }
            : await fillStripeIframesSequential(billingInfo, card, config, fillCycleId, {
              includePayment: false,
              includeAddress: true
            });
          const recoveryTypes = recoveryResponse.expectedTypes || [];

          if (recoveryTypes.includes('ADDRESS')) {
            expectedFrameTypes = Array.from(new Set([...expectedFrameTypes, ...recoveryTypes]));
            addressFilledThisCycle = true;
            addressResponse = recoveryResponse.responses?.ADDRESS || addressResponse;
          }
        }
      }

      if (fillOptions.includeAddress && fillMode !== 'top-page' && !iframeError) {
        const shouldTryTopPageAddress = !addressResponse || addressResponse?.results?.completion?.complete === false;
        if (shouldTryTopPageAddress) {
          updateCardPreview(buildCardPreview(card, i + 1, totalCards, 'running', 'Billing', 'Waiting for billing fields before submit', billingInfo));
          const topPageAddressResponse = await fillTopPageAddressIfAvailable(
            billingInfo,
            config,
            addressResponse ? 2000 : 10000
          );
          if (topPageAddressResponse) {
            addressResponse = topPageAddressResponse;
            addressFilledThisCycle = true;
            if (!expectedFrameTypes.includes('ADDRESS')) expectedFrameTypes.push('ADDRESS');
            fillResponse.responses = {
              ...(fillResponse.responses || {}),
              ADDRESS: topPageAddressResponse
            };
            fillResponse.missingFrameTypes = (fillResponse.missingFrameTypes || []).filter((type) => type !== 'ADDRESS');
            fillResponse.expectedTypes = expectedFrameTypes;
            fillResponse.complete = expectedFrameTypes.every((type) => !!fillResponse.responses?.[type])
              && (fillResponse.missingFrameTypes || []).length === 0;
          }
        }
      }

      if (addressFilledThisCycle && !addressResponse) {
        iframeError = iframeError || buildMissingFrameResponseMessage('ADDRESS');
      }
      if (addressResponse?.success === false && addressResponse.error) {
        iframeError = iframeError || addressResponse.error;
      }
      if (addressResponse?.results?.completion?.complete === false) {
        const addressIncompleteMessage = buildIncompleteIframeMessage('ADDRESS', addressResponse.results.completion);
        log(`Address completion note before submit: ${addressIncompleteMessage}`);
        if (addressFilledThisCycle) {
          iframeError = iframeError || addressIncompleteMessage;
        }
      }

      if (stopRequested) {
        fillResultPending = false;
        activeAsyncFillCycleId = 0;
        armedFillCycleId = 0;
        log('Stop requested after fill; current card will not be submitted');
        break;
      }

      // Billing completion releases the foreground initializer immediately.
      // Tax continues in this tab; submit readiness will request focus later.
      if (!iframeError && options.multiTab) {
        await reportMultiTabAddressReady(sessionId, addressResponse);
      }

      if (!iframeError && addressFilledThisCycle && taxBaseline) {
        sendStatus(`⏳ [${i + 1}/${totalCards}] ${label} — chờ cập nhật thuế cuối...`, 'running');
        const taxResult = await waitForBillingTaxSettled(taxBaseline, {
          timeoutMs: BILLING_TAX_SETTLE_TIMEOUT_MS,
          quietMs: BILLING_TAX_QUIET_MS, noActivityGraceMs: BILLING_TAX_NO_ACTIVITY_MS
        });
        if (!taxResult.ok) {
          if (options.multiTab && taxResult.code === 'tax_settle_timeout') {
            // Network instrumentation is advisory after its bounded observation
            // window. The checkout button is the authoritative readiness gate
            // and clickSubmit keeps waiting for it without refilling the form.
            sendStatus(`⏳ [${i + 1}/${totalCards}] ${label} — tax vẫn đang cập nhật; tiếp tục chờ nút submit...`, 'running');
            log('Tax tracking timed out; multi-tab run will keep waiting for stable submit readiness');
          } else {
            iframeError = `Billing tax update did not settle (${taxResult.code})`;
            log(`Tax settle blocked submit: ${taxResult.code}`);
          }
        } else {
          log(`Tax settle complete: ${taxResult.code}; taxes=${taxResult.taxEnds || 0}, update_tax_id=${taxResult.updateEnds || 0}`);
        }
      }

      if (!iframeError && fillResponse.complete) {
        armedFillCycleId = fillCycleId;
      }

      // Do not advance to the next card unless this card reached submit.
      if (iframeError) {
        fillResultPending = false;
        activeAsyncFillCycleId = 0;
        log(`VALIDATION ERROR: ${iframeError}`);
        sendStatus(`❌ [${i + 1}/${totalCards}] ${label} — ${iframeError}`, 'error', { logs: cardLogs.slice() });
        updateCardPreview(buildCardPreview(card, i + 1, totalCards, 'error', 'Validation Error', iframeError, billingInfo));
        abortedByError = true;
        abortReason = iframeError;
        break;
      }

      // ── Step 2: Submit ──
      fillResultPending = false;
      activeAsyncFillCycleId = 0;
      sendStatus(`🔄 [${i + 1}/${totalCards}] ${label} — submit...`, 'running');
      updateCardPreview(buildCardPreview(card, i + 1, totalCards, 'running', 'Submitting', 'Clicking the checkout button', billingInfo));
      if (await blockSubmitForCancelledSession()) break;
      if (paymentOnlyRetry && !isSameCheckoutPageUrl(window.location.href, checkoutUrl)) {
        abortedByError = true;
        abortReason = 'Trang OAICS đã thay đổi; đã dừng trước khi submit.';
        break;
      }
      let attemptId = '';
      let multiTabTurn = null;
      const submitAttempt = await clickSubmit(config, fillCycleId, async () => {
        const turn = options.multiTab ? await acquireMultiTabSubmitTurn(sessionId) : null;
        try {
          const started = await recordAttemptStarted(card, sessionId, i + 1);
          attemptId = started.attemptId;
          const preview = { ...lastCardPreview, attemptId };
          await chrome.storage.local.set({ _autoFillProgress: preview });
          updateCardPreview(preview);
          return {
            turn,
            onAborted: reason => releaseMultiTabSubmitTurn(turn, reason),
            onDispatched: () => sendMultiTabSubmitMessage('SAF_MULTI_F8_SUBMIT_DISPATCHED', turn)
          };
        } catch (error) {
          await releaseMultiTabSubmitTurn(turn, 'attempt_log_failed');
          throw error;
        }
      });
      multiTabTurn = submitAttempt.submitTurn || null;
      if (!submitAttempt.ok) {
        if (submitAttempt.reason === 'stopped') {
          log('Run stopped before submit click');
          break;
        }
        const submitError = ['offer_unavailable', 'attempt-log-failed'].includes(submitAttempt.reason)
          ? submitAttempt.message
          : describeSubmitFailureReason(submitAttempt.reason);
        sendStatus(`⚠ [${i + 1}/${totalCards}] ${label} — nút submit?`, 'error');
        sendStatus(`⚠ [${i + 1}/${totalCards}] ${label} — ${submitError}`, 'error');
        updateCardPreview(buildCardPreview(card, i + 1, totalCards, 'error', 'Submit Error', submitError, billingInfo));
        log(`SUBMIT ERROR: ${submitError}`);
        abortedByError = true;
        abortReason = submitError;
        if (submitAttempt.reason === 'offer_unavailable') {
          stopRequested = true;
          stopRequestVersion += 1;
          await persistAutofillCancellation(sessionId).catch(error => log(`Unable to persist offer stop: ${error?.message || error}`));
        }
        break;
      }
      billingReuseArmed = true;

      // ── Step 3: Wait for result ──
      sendStatus(`⏳ [${i + 1}/${totalCards}] ${label} — chờ kết quả...`, 'running');
      updateCardPreview({ ...buildCardPreview(card, i + 1, totalCards, 'running', 'Waiting', 'Awaiting checkout result', billingInfo), attemptId });
      const result = await waitForSubmitResult(submitResultTimeoutMs);
      if (multiTabTurn) {
        await sendMultiTabSubmitMessage('SAF_MULTI_F8_SUBMIT_RESULT', multiTabTurn, {
          status: result?.status || 'unknown',
          offerUnavailable: isOfferUnavailableResult(result)
        }).catch(() => {});
      }

      log(`Result: ${(JSON.stringify(result) || 'null').substring(0, 300)}`);

      if (result?.status === 'success') {
        try {
          await recordAttemptResult(card, result, sessionId, i + 1, attemptId);
        } catch (error) {
          abortedByError = true;
          abortReason = `Thanh toán thành công nhưng không thể ghi attempt_result: ${error?.message || error}`;
          sendStatus(abortReason, 'error', { logs: cardLogs.slice(), sessionId });
          break;
        }
        sendStatus(`✅ [${i + 1}/${totalCards}] ${label} — THÀNH CÔNG! 🎉`, 'done', { logs: cardLogs.slice() });
        updateCardPreview({ ...buildCardPreview(card, i + 1, totalCards, 'success', 'Approved', 'Payment accepted', billingInfo), attemptId });
        break;
      } else if (result?.status === 'error') {
        reloadAfterFailure = !oaicsCheckout && shouldReloadAfterSubmitFailure(result);
        const failureDetail = result.message || 'Checkout returned an error';
        const offerUnavailable = isOfferUnavailableResult(result);
        if (offerUnavailable) {
          // Stop before any awaited write, including a failed logger or delayed
          // continuation. Never reinterpret an offer failure as a card retry.
          stopRequested = true;
          stopRequestVersion += 1;
          reloadAfterFailure = false;
          abortedByError = true;
          abortReason = failureDetail;
          await persistAutofillCancellation(sessionId).catch(error => log(`Unable to persist offer stop: ${error?.message || error}`));
        }
        log(`CHECKOUT ERROR: ${failureDetail}`);
        sendStatus(`❌ [${i + 1}/${totalCards}] ${label} — ${result.message}`, 'error', { logs: cardLogs.slice() });
        updateCardPreview(buildCardPreview(card, i + 1, totalCards, 'error', 'Checkout Error', failureDetail, billingInfo));

        try {
          const recorded = await recordFinalFailureAttempt(card, result, sessionId, i + 1, attemptId);
          if (recorded.recorded) log(`Attempt event saved (${recorded.failureClass}, ${recorded.attemptId || 'sequence assigned'}).`);
        } catch (error) {
          abortedByError = true;
          abortReason = `Không thể ghi attempt_events.jsonl: ${error?.message || error}`;
          sendStatus(`⛔ [${i + 1}/${totalCards}] ${label} — ${abortReason}`, 'error', { logs: cardLogs.slice(), sessionId });
          break;
        }

        if (offerUnavailable) {
          log(`offer_unavailable: ${failureDetail}`);
          break;
        }

        if (isPaymentNotApprovedResult(result)) {
          log('Payment not approved is terminal; stopping run and closing profile');
          sendStatus(`⛔ [${i + 1}/${totalCards}] ${label} — payment not approved, tắt profile`, 'error', { logs: cardLogs.slice(), sessionId });
          updateCardPreview(buildCardPreview(card, i + 1, totalCards, 'error', 'Payment Not Approved', 'Stopping and closing this profile', billingInfo));
          await stopAndCloseProfileForPaymentNotApproved(sessionId, failureDetail);
          return;
        }

        if (oaicsCheckout && result.terminalFailure !== true
          && !isExplicitPaymentFailure(failureDetail, result.error || {})) {
          abortedByError = true;
          abortReason = 'Checkout chưa xác nhận thanh toán bị từ chối; đã dừng thử thẻ tiếp theo.';
          break;
        }
        if (oaicsCheckout && i < totalCards - 1) {
          if (await blockSubmitForCancelledSession()) break;
          if (!isSameCheckoutPageUrl(window.location.href, checkoutUrl)
            || result.source === 'redirect' || popupChallengeDetectedAt) {
            abortedByError = true;
            abortReason = 'Checkout đã chuyển trang hoặc đang xác thực; đã dừng thử thẻ tiếp theo.';
            break;
          }
          sendStatus(`🔄 Chuẩn bị thẻ ${i + 2}/${totalCards}; giữ nguyên trang OAICS và địa chỉ.`, 'running', { sessionId });
          await sleep(config.cardDelay);
          if (await blockSubmitForCancelledSession()) break;
          if (!isSameCheckoutPageUrl(window.location.href, checkoutUrl)) {
            abortedByError = true;
            abortReason = 'Trang OAICS đã thay đổi trong lúc chờ; đã dừng thử thẻ tiếp theo.';
            break;
          }
          continue;
        }
        if (i < totalCards - 1) {
          const queuedForReload = await queueAutofillResumeAfterCheckoutReload({
            billingInfo,
            staticCards,
            config,
            lazyCards,
            totalCards,
            nextIndex: i + 1,
            checkoutUrl,
            sessionId,
            multiTab: options.multiTab === true,
            billingWholeField: options.billingWholeField === true || options.multiTab === true
          });
          if (queuedForReload) return;
        }
        abortedByError = true;
        abortReason = failureDetail;
        reloadAfterFailure = false;
        log('Checkout error received; no next card is available or the reload continuation could not be saved');
        break;
      } else if (isUnknownSubmitResult(result)) {
        const unknownDetail = result?.reason || result?.message || result?.status || 'No recognized checkout result';
        sendStatus(`⚠ [${i + 1}/${totalCards}] ${label} — ${unknownDetail}`, 'error', { logs: cardLogs.slice() });
        updateCardPreview(buildCardPreview(card, i + 1, totalCards, 'error', 'Unknown Result', unknownDetail, billingInfo));
        if (oaicsCheckout) {
          abortedByError = true;
          abortReason = 'Chưa xác định được kết quả thanh toán; đã dừng thử thẻ tiếp theo.';
          break;
        }
        if (i < totalCards - 1) {
          const queuedForReload = await queueAutofillResumeAfterCheckoutReload({
            billingInfo,
            staticCards,
            config,
            lazyCards,
            totalCards,
            nextIndex: i + 1,
            checkoutUrl,
            sessionId,
            multiTab: options.multiTab === true,
            billingWholeField: options.billingWholeField === true || options.multiTab === true
          });
          if (queuedForReload) return;
        }
        abortedByError = true;
        abortReason = unknownDetail;
        log('Unknown checkout result received; no next card is available or the reload continuation could not be saved');
        break;
      }

      // ── Next card ──
      if (i < totalCards - 1) {
        const queuedForReload = await queueAutofillResumeAfterCheckoutReload({
          billingInfo,
          staticCards,
          config,
          lazyCards,
          totalCards,
          nextIndex: i + 1,
          checkoutUrl,
          sessionId,
          multiTab: options.multiTab === true,
          billingWholeField: options.billingWholeField === true || options.multiTab === true
        });
        if (queuedForReload) return;
        abortedByError = true;
        abortReason = 'Unable to reload checkout before the next card';
        break;
      }
    }

    window.__stripeAutoFillRunning = false;
    if (abortedByError) {
      log(`Run aborted: ${abortReason}`);
      clearCardPreview({ state: 'error', phase: 'Stopped', detail: abortReason });
    } else if (!stopRequested) {
      sendStatus(`🏁 Hoàn thành — đã thử ${totalCards} thẻ`, 'done');
    }
    clearCardPreview();
    await finishAutofillRun(sessionId, reloadAfterFailure, checkoutUrl);
    log('══ All done ══');
  }

  // ══════════════════════════════════════════════
  //  MESSAGE LISTENER & PENDING COMMAND
  // ══════════════════════════════════════════════
  const IMPORTING_TITLE_MARKER = '[IMPORTING]';
  const IMPORT_OK_TITLE_MARKER = '[IMPORT OK]';
  const IMPORT_ERROR_TITLE_MARKER = '[IMPORT ERROR]';

  function stripImportTitleMarker(title = document.title) {
    return String(title || '')
      .replace(/^\s*(\[(?:IMPORTING|IMPORT OK|IMPORT ERROR)\]\s*)+/i, '')
      .trim();
  }

  function setImportTitleMarker(marker) {
    const cleanTitle = stripImportTitleMarker();
    const applyMarker = () => {
      const currentCleanTitle = stripImportTitleMarker() || cleanTitle || 'Stripe';
      document.title = `${marker} ${currentCleanTitle}`.trim();
    };

    applyMarker();
    if (marker !== IMPORTING_TITLE_MARKER) {
      setTimeout(applyMarker, 500);
      setTimeout(applyMarker, 1500);
    }
  }

  function installHotkeyListener() {
    if (window.__safHotkeyListenerAdded) return;
    window.__safHotkeyListenerAdded = true;

    const handledEvents = new WeakSet();
    let lastPlusCheckoutHotkeyAt = 0;
    let lastLegacyStartHotkeyAt = 0;
    let lastGradedCheckoutHotkeyAt = 0;
    let lastMultiTabF8HotkeyAt = 0;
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
    const isCheckoutHotkeyFallbackAllowed = () => /\/checkout\/.+cs_live_/i.test(window.location.href);
    const updateCtrlShiftOnlyChord = (event) => {
      if (!isCheckoutHotkeyFallbackAllowed()) {
        ctrlShiftOnlyChord = null;
        return false;
      }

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
      const isMultiTabF8Hotkey = event.ctrlKey
        && event.shiftKey
        && !event.altKey
        && (event.code === 'Digit5' || event.key === '5' || legacyKeyCode === 53);
      const isGradedCheckoutHotkey = event.ctrlKey
        && event.shiftKey
        && !event.altKey
        && (event.code === 'Digit9' || event.key === '9' || legacyKeyCode === 57);
      const isLegacyStartHotkey = (event.key === 'F8' || event.code === 'F8' || legacyKeyCode === 119)
        && !event.ctrlKey
        && !event.shiftKey
        && !event.altKey;
      const isLegacyStartCombo = globalThis.__SAF_PLUS_CHECKOUT_SHARED__?.isCtrlShiftF8(event)
        || (
          event.ctrlKey
          && event.shiftKey
          && !event.altKey
          && (event.code === 'F8' || event.key === 'F8' || legacyKeyCode === 119)
        )
        || isLegacyStartFallback;
      const isPlusCheckoutHotkey = globalThis.__SAF_PLUS_CHECKOUT_SHARED__?.isCtrlShiftDigit8(event)
        || (event.ctrlKey && event.shiftKey && legacyKeyCode === 56);
      const isSaveLiveCardHotkey = event.ctrlKey
        && event.shiftKey
        && (event.code === 'F9' || event.key === 'F9' || legacyKeyCode === 120);

      if (!isImportHotkey && !isCardImportHotkey && !isLegacyStartHotkey && !isLegacyStartCombo
        && !isPlusCheckoutHotkey && !isSaveLiveCardHotkey && !isGradedCheckoutHotkey && !isMultiTabF8Hotkey) return;
      if (event.type === 'keyup' && !isPlusCheckoutHotkey && !isLegacyStartCombo
        && !isGradedCheckoutHotkey && !isMultiTabF8Hotkey) return;

      if (isPlusCheckoutHotkey && Date.now() - lastPlusCheckoutHotkeyAt < 1000) {
        handledEvents.add(event);
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        return;
      }
      if (isLegacyStartCombo && Date.now() - lastLegacyStartHotkeyAt < 1000) {
        handledEvents.add(event);
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        return;
      }

      if (isGradedCheckoutHotkey && Date.now() - lastGradedCheckoutHotkeyAt < 1000) {
        handledEvents.add(event);
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        return;
      }
      if (isMultiTabF8Hotkey && Date.now() - lastMultiTabF8HotkeyAt < 1000) {
        handledEvents.add(event);
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        return;
      }
      if (isMultiTabF8Hotkey) {
        lastMultiTabF8HotkeyAt = Date.now();
        log('Ctrl+Shift+5 recognized; starting F8 on every checkout tab.');
        try { showProfileToast('Đã nhận Ctrl+Shift+5; đang chạy F8 trên mọi tab checkout...', 'running'); } catch (_) {}
      }
      if (isGradedCheckoutHotkey) {
        lastGradedCheckoutHotkeyAt = Date.now();
        log('Ctrl+Shift+9 recognized on ' + event.type + '; requesting five checkout tabs.');
        try { showProfileToast('Đã nhận Ctrl+Shift+9; đang mở 5 tab checkout...', 'running'); } catch (_) {}
      }

      if (isPlusCheckoutHotkey) {
        lastPlusCheckoutHotkeyAt = Date.now();
        log(`Ctrl+Shift+8 recognized on ${event.type}; starting Plus checkout workflow.`);
      }
      if (isLegacyStartCombo) {
        lastLegacyStartHotkeyAt = Date.now();
        log(`Ctrl+Shift+F8 recognized on ${event.type}${isLegacyStartFallback ? ' via modifier fallback' : ''}; starting legacy autofill workflow.`);
      }

      if (
        isLegacyStartHotkey
        && (window.__SAF_PLUS_CHECKOUT_PAGE__ || window.__SAF_PLUS_CHECKOUT_OWNED__)
      ) {
        return;
      }

      handledEvents.add(event);
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();

      const action = isMultiTabF8Hotkey
        ? 'SAF_MULTI_F8_START'
        : isGradedCheckoutHotkey ? 'SAF_GRADED_START'
        : isCardImportHotkey ? 'SAF_IMPORT_CARDS'
        : (isImportHotkey
          ? 'SAF_IMPORT_DATA'
          : (isPlusCheckoutHotkey ? 'SAF_PLUS_CHECKOUT_FROM_SHORTCUT' : 'SAF_START_FROM_SHORTCUT'));
      if (isImportHotkey) {
        setImportTitleMarker(IMPORTING_TITLE_MARKER);
      }

      sendRuntimeMessageSafe({
        ...(isSaveLiveCardHotkey
          ? {
            type: 'SAF_RUN_F9_WORKFLOW',
            trigger: 'keyboard',
            triggeredAt: Date.now()
          }
          : { action }),
        source: 'content-hotkey',
        ...(isLegacyStartCombo ? { allowPlusCheckout: true } : {}),
        hotkey: isSaveLiveCardHotkey
          ? 'Ctrl+Shift+F9'
          : (isMultiTabF8Hotkey
            ? 'Ctrl+Shift+5'
            : isGradedCheckoutHotkey
            ? 'Ctrl+Shift+9'
            : isCardImportHotkey
            ? 'Ctrl+Shift+6'
            : (isImportHotkey
              ? 'Ctrl+Shift+7'
              : (isPlusCheckoutHotkey ? 'Ctrl+Shift+8' : (isLegacyStartCombo ? 'Ctrl+Shift+F8' : 'F8')))),
        ...(isSaveLiveCardHotkey && lastCardPreview ? { progress: lastCardPreview } : {}),
        pageUrl: window.location.href,
        pageTitle: document.title
      }, (isPlusCheckoutHotkey || isLegacyStartCombo || isMultiTabF8Hotkey) ? 120000 : 30000).then((response) => {
        if (isMultiTabF8Hotkey) {
          log('Multi-tab F8 response: ' + (response?.code || 'no_response'));
          try {
            showProfileToast(response?.ok
              ? ('Ctrl+Shift+5 đã nhận: ' + (response.tabCount || '?') + ' tab checkout.')
              : (response?.error || 'Không khởi động được Ctrl+Shift+5; mở extension để xem trạng thái.'),
              response?.ok ? 'running' : 'error');
          } catch (_) {}
        }
        if (isPlusCheckoutHotkey) {
          const details = [
            response?.state ? `state=${String(response.state).slice(0, 48)}` : '',
            response?.source ? `source=${String(response.source).slice(0, 48)}` : '',
            Number.isFinite(Number(response?.ageMs)) ? `ageMs=${Math.max(0, Math.round(Number(response.ageMs)))}` : ''
          ].filter(Boolean).join(' ');
          log(`Plus checkout start response: ${response?.code || (response?.ok ? 'ok' : 'no_response')}${details ? ` ${details}` : ''}`);
        }
        if (isPlusCheckoutHotkey && !response?.ok) {
          try { showProfileToast(response?.error || 'Không khởi động được Ctrl+Shift+8.', 'error'); } catch (_) {}
        }
        if (isLegacyStartCombo) {
          log(`Legacy autofill start response: ${response?.ok ? 'ok' : (response?.error || response?.reason || 'no_response')}`);
        }
        if (isGradedCheckoutHotkey) {
          log('Graded checkout start response: ' + (response?.code || (response?.ok ? 'ok' : 'no_response')));
          if (!response?.ok) {
            try { showProfileToast(response?.error || 'Không khởi động được Ctrl+Shift+9; mở extension để xem trạng thái.', 'error'); } catch (_) {}
          }
        }
        if (!isImportHotkey) return;
        setImportTitleMarker(response?.ok ? IMPORT_OK_TITLE_MARKER : IMPORT_ERROR_TITLE_MARKER);
      }).catch((error) => {
        if (isMultiTabF8Hotkey) {
          try { showProfileToast('Không liên lạc được với module Ctrl+Shift+5: ' + String(error?.message || error).slice(0, 140), 'error'); } catch (_) {}
        }
        if (isGradedCheckoutHotkey) {
          log('Graded checkout start message failed.');
          try { showProfileToast('Không liên lạc được với extension; hãy tải lại extension.', 'error'); } catch (_) {}
        }
        if (isPlusCheckoutHotkey || isLegacyStartCombo) {
          const reason = String(error?.message || 'runtime_message_failed')
            .replace(/https?:\/\/[^\s)]+/gi, '<URL>')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 160);
          log(`${isPlusCheckoutHotkey ? 'Plus checkout' : 'Legacy autofill'} start message failed: ${reason || 'runtime_message_failed'}`);
        }
        if (isImportHotkey) {
          setImportTitleMarker(IMPORT_ERROR_TITLE_MARKER);
        }
      });
    };

    window.addEventListener('keydown', handleHotkey, true);
    document.addEventListener('keydown', handleHotkey, true);
    window.addEventListener('keyup', handleHotkey, true);
    document.addEventListener('keyup', handleHotkey, true);
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.action === 'PING') {
      sendResponse({ pong: true, version: SAF_CONTENT_VERSION });
      return;
    }
    if (msg.action === 'SAF_SHOW_TOAST') {
      const result = showProfileToast(msg.text, msg.type, { eventId: msg.eventId });
      sendResponse({ ok: result.shown, reason: result.reason || null });
      return;
    }
    if (msg.action === 'SAF_MULTI_F8_INSPECT') {
      sendResponse(window.__safMultiF8Inspect());
      return;
    }
    if (msg.action === 'SAF_MULTI_F8_SUBMIT_GRANT') {
      const waiter = pendingMultiTabSubmitTurn;
      const accepted = waiter && waiter.sessionId === msg.sessionId && waiter.token === msg.token;
      if (accepted) waiter.resolve({ sessionId: waiter.sessionId, token: waiter.token });
      sendResponse({ ok: Boolean(accepted) });
      return;
    }
    if (msg.action === 'STOP_AUTOFILL') {
      stopRequested = true;
      if (pendingMultiTabSubmitTurn) {
        pendingMultiTabSubmitTurn.reject(new Error('Run stopped while waiting for submit turn.'));
        pendingMultiTabSubmitTurn = null;
      }
      stopRequestVersion += 1;
      if (!submitResultPending) armedFillCycleId = 0;
      persistStatusHistory('Stop requested', 'error', { source: 'content' });
      clearCardPreview({ state: 'stopped', phase: 'Stopped', detail: 'Stop requested' });
      persistAutofillCancellation(msg.sessionId || currentStatusSessionId).then(() => {
        sendResponse({ ok: true });
      }).catch(() => {
        log('Stop is active in this page, but durable cancellation could not be saved');
        sendResponse({ ok: false, reason: 'cancellation_persistence_failed' });
      });
      return true;
    }
    if (msg.action === 'START_AUTOFILL') {
      if (
        !msg.allowPlusCheckout
        && (window.__SAF_PLUS_CHECKOUT_PAGE__ || window.__SAF_PLUS_CHECKOUT_OWNED__)
      ) {
        sendResponse({ ok: false, reason: 'plus_checkout_owned' });
        log('Ignoring legacy START_AUTOFILL on hosted Plus checkout.');
        return;
      }
      sendResponse({ ok: true });
      // Remove pending command from storage to prevent double-run with checkPendingCommand
      chrome.storage.local.remove('_pendingCommand').catch(() => {});
      if (window.__stripeAutoFillRunning) {
        log('Already running, ignoring duplicate START');
        return;
      }
      const scheduledStartStopVersion = stopRequestVersion;
      const scheduledSessionId = msg.sessionId || `run_${Date.now()}`;
      currentStatusSessionId = scheduledSessionId;
      setTimeout(() => {
        if (stopRequestVersion !== scheduledStartStopVersion) {
          log('Stop requested before delayed START; refusing to start');
          return;
        }
        return runAutoFill(msg.billingInfo, msg.cards, msg.config, {
          sessionId: scheduledSessionId,
          lazyCards: msg.lazyCards,
          cardLimit: msg.cardLimit,
          startIndex: msg.startIndex,
          allowPlusCheckout: msg.allowPlusCheckout,
          billingWholeField: msg.billingWholeField === true
        });
      }, 200);
    }
  });

  async function restoreCheckoutResumeIndicator() {
    try {
      const data = await chrome.storage.local.get('_pendingCommand');
      const cmd = data._pendingCommand;
      if (window.__stripeAutoFillRunning || stopRequested || cmd?.action !== 'START_AUTOFILL'
        || !cmd.resumeAfterCheckoutReload || cmd.resumeSafetyVersion !== 1
        || (cmd.timestamp && Date.now() - cmd.timestamp > CHECKOUT_RELOAD_RESUME_TTL_MS)
        || !isSameCheckoutPageUrl(window.location.href, cmd.checkoutUrl)
        || await isAutofillSessionCancelled(cmd.sessionId) || stopRequested) return;
      const latest = await chrome.storage.local.get('_pendingCommand');
      if (stopRequested || window.__stripeAutoFillRunning || latest._pendingCommand?.action !== 'START_AUTOFILL'
        || latest._pendingCommand?.sessionId !== cmd.sessionId
        || latest._pendingCommand?.timestamp !== cmd.timestamp) return;
      const total = normalizeCardLimit(cmd.cardLimit || cmd.cards?.length || MAX_CARDS_PER_RUN, MAX_CARDS_PER_RUN);
      const index = Math.min(total, Math.max(0, Number.parseInt(cmd.startIndex, 10) || 0)) + 1;
      updateProfileCardIndicator({ active: true, index, total });
    } catch (error) {
      // The existing continuation check remains authoritative if storage is unavailable.
    }
  }

  async function checkPendingCommand() {
    log('Checking pending commands...');
    const data = await chrome.storage.local.get('_pendingCommand');
    const pendingCommand = data._pendingCommand;
    if (
      (window.__SAF_PLUS_CHECKOUT_PAGE__ || window.__SAF_PLUS_CHECKOUT_OWNED__)
      && !pendingCommand?.allowPlusCheckout
    ) {
      log('Skipping legacy autofill on hosted Plus checkout.');
      return;
    }
    if (window.__stripeAutoFillRunning) {
      log('Already running, skipping pending command check');
      return;
    }
    if (pendingCommand?.action === 'START_AUTOFILL') {
      const cmd = pendingCommand;
      if (cmd.resumeAfterCheckoutReload && cmd.resumeSafetyVersion !== 1) {
        log('Legacy checkout continuation has no verified safety state; stopping');
        stopRequested = true;
        await persistAutofillCancellation(cmd.sessionId);
        await finishAutofillRun(cmd.sessionId, false);
        return;
      }
      const pendingTtlMs = cmd.resumeAfterCheckoutReload ? CHECKOUT_RELOAD_RESUME_TTL_MS : 30000;
      if (cmd.timestamp && Date.now() - cmd.timestamp > pendingTtlMs) {
        log('Expired pending autofill command');
        await chrome.storage.local.remove('_pendingCommand');
        if (cmd.resumeAfterCheckoutReload) {
          await chrome.storage.local.remove('_autoFillProgress');
          await clearActiveStatusSession(cmd.sessionId);
        }
        return;
      }
      if (
        cmd.resumeAfterCheckoutReload
        && !isSameCheckoutPageUrl(window.location.href, cmd.checkoutUrl)
      ) {
        log('Ignoring checkout reload continuation on a different page');
        return;
      }
      if (stopRequested || await isAutofillSessionCancelled(cmd.sessionId) || stopRequested) {
        stopRequested = true;
        await finishAutofillRun(cmd.sessionId, false);
        return;
      }
      await chrome.storage.local.remove('_pendingCommand');
      const pendingCardLimit = normalizeCardLimit(cmd.cardLimit || cmd.cards?.length || MAX_CARDS_PER_RUN, MAX_CARDS_PER_RUN);
      const pendingStartIndex = Math.min(
        pendingCardLimit,
        Math.max(0, Number.parseInt(cmd.startIndex, 10) || 0)
      );
      if (cmd.resumeAfterCheckoutReload) {
        updateProfileCardIndicator({ active: true, index: pendingStartIndex + 1, total: pendingCardLimit });
      }
      if (cmd.resumeAfterCheckoutReload && Number(cmd.resumeAt) > Date.now()) {
        window.__stripeAutoFillRunning = true;
        await sleep(Math.min(CHECKOUT_RELOAD_RESUME_TTL_MS, Number(cmd.resumeAt) - Date.now()));
        window.__stripeAutoFillRunning = false;
        if (stopRequested || await isAutofillSessionCancelled(cmd.sessionId) || stopRequested) {
          updateProfileCardIndicator(null);
          await chrome.storage.local.remove('_autoFillProgress');
          await clearActiveStatusSession(cmd.sessionId);
          return;
        }
      }
      log(`Found START: card ${pendingStartIndex + 1}/${pendingCardLimit}`);
      await runAutoFill(cmd.billingInfo, cmd.cards, cmd.config, {
        sessionId: cmd.sessionId,
        lazyCards: cmd.lazyCards,
        cardLimit: pendingCardLimit,
        startIndex: pendingStartIndex,
        resumeAfterCheckoutReload: cmd.resumeAfterCheckoutReload,
        multiTab: cmd.multiTab === true,
        billingWholeField: cmd.billingWholeField === true,
        allowPlusCheckout: cmd.allowPlusCheckout
      });
      return;
    }
    if (data._pendingCommand?.action === 'STOP') {
      stopRequested = true;
      stopRequestVersion += 1;
      await persistAutofillCancellation(data._pendingCommand.sessionId);
      if (!submitResultPending) armedFillCycleId = 0;
      persistStatusHistory('Stop requested', 'error', { source: 'content' });
      clearCardPreview({ state: 'stopped', phase: 'Stopped', detail: 'Stop requested' });
      await chrome.storage.local.remove('_pendingCommand');
    }
    log('No pending command');
  }

  // Expose direct trigger — receives data as args, no chrome.storage needed
  window.__safRunAutoFill = (billingInfo, cards, config, sessionId, options = {}) => {
    const normalizedSessionId = String(sessionId || '').trim();
    const isMultiTabSession = options?.multiTab === true && normalizedSessionId.length > 0;
    if (isMultiTabSession && acceptedDirectMultiTabSessionId) {
      console.log('[SAF] This document already accepted a multi-tab session; acknowledging without restarting');
      return 'already-accepted';
    }
    if (window.__stripeAutoFillRunning) {
      console.log('[SAF] Already running, ignoring');
      return 'already-running';
    }
    if (isMultiTabSession) {
      // At-most-once per document, not merely per session. A coordinator can
      // lose its persisted session or see a discard/reload signal and generate
      // a new id; that must not refill an already populated document.
      acceptedDirectMultiTabSessionId = normalizedSessionId;
      window.__safMultiF8AcceptedSessionId = normalizedSessionId;
    }
    if (!options.multiTab) {
      try { chrome.storage.local.remove('_pendingCommand'); } catch (e) {}
    }
    window.__safAutoFillSessionId = normalizedSessionId || sessionId;
    console.log('[SAF] Starting via direct trigger');
    runAutoFill(billingInfo, cards, config, {
      ...(options || {}), sessionId: normalizedSessionId || sessionId
    });
    return 'started';
  };

  if (typeof globalThis !== 'undefined' && globalThis.__SAF_ENABLE_TEST_HOOKS__) {
    globalThis.__SAF_TEST_HOOKS__ = Object.freeze({
      buildIframeFillMessage,
      noteBillingTaxActivity,
      captureBillingTaxBaseline,
      waitForBillingTaxSettled,
      accelerateTypingConfig,
      parseCardLine,
      classifySubmitResultUrl,
      clickSubmit,
      clickElement,
      containsSubmitAction,
      findSubmitButton,
      getElementLabel,
      getStripeFrameType,
      getKnownStripeFrameType,
      getActiveStripeFrameTargets,
      isStripeFrameCandidate,
      requestStripeFrameDiagnostics,
      getCheckoutDetectionSnapshot,
      waitForCheckoutFillMode,
      getSubmitBlockReason,
      getSubmitCandidates,
      fillTopPageCheckout,
      hasTopPageAddressFields,
      inspectTopAddressCompletion,
      isTrustedStripeFrameMessage,
      isElementDisabled,
      isSubmitButtonLoading,
      isUnknownSubmitResult,
      isStopImmediatelyMessage,
      isPaymentNotApprovedMessage,
      isPaymentNotApprovedResult,
      isOfferUnavailableResult,
      findOfferUnavailableDialog,
      findReadySubscriptionButton,
      reportMultiTabAddressReady,
      acquireMultiTabSubmitTurn,
      releaseMultiTabSubmitTurn,
      looksLikeFailureText,
      looksLikeSubmitAction,
      dismissBrowserSavePromptOnce,
      findNewPageSuccessKeyword,
      getPageBridgeSuccess,
      startSubmitMonitoring,
      waitForSubmitResult,
      waitForStripeFrameReady,
      isStripeFrameReady,
      diagnosticHasCompletePaymentFields,
      diagnosticHasVisiblePaymentField,
      isExplicitConfirmFailure,
      classifyAttemptFailure,
      recordAttemptStarted,
      recordAttemptResult,
      recordFinalFailureAttempt,
      isAutofillSessionCancelled,
      persistAutofillCancellation,
      isOaicsCheckoutUrl,
      isSameCheckoutPageUrl,
      shouldReloadAfterSubmitFailure,
      buildCheckoutReloadResumeCommand,
      queueAutofillResumeAfterCheckoutReload,
      checkPendingCommand,
      finishAutofillRun,
      runAutoFill,
      refreshReadySubmitButton,
      waitForReadySubmitButton,
      responseHasBlockingFillIssue,
      sanitizeBillingInfo,
      topFieldMatchesExpected,
      buildIncompleteIframeMessage,
      showProfileToast,
      prepareSubmitCycleForTest(cycleId, sessionId = null) {
        stopRequested = false;
        currentStatusSessionId = sessionId;
        submitResultPending = false;
        armedFillCycleId = Number(cycleId) || 0;
      }
    });
  }

  installBrowserSavePromptSuppressor();
  installHotkeyListener();
  void restoreCheckoutResumeIndicator();
  setTimeout(checkPendingCommand, 1000);
  log('Content script ready ✓');
})();


