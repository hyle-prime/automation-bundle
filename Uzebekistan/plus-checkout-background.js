(() => {
  if (globalThis.__SAF_PLUS_CHECKOUT_BACKGROUND__) return;

  const BASE_STORAGE_KEY = '_safPlusCheckoutWorkflow';
  let trustedClickQueue = Promise.resolve();
  function createController(ownerTabId = null) {
  const shared = globalThis.__SAF_PLUS_CHECKOUT_SHARED__;
  const STORAGE_KEY = ownerTabId == null ? BASE_STORAGE_KEY : BASE_STORAGE_KEY + ':' + ownerTabId;
  const DUPLICATE_WINDOW_MS = 1200;
  const WORKFLOW_TIMEOUT_MS = 90000;
  const NATIVE_NAVIGATION_GRACE_MS = 2500;
  const REPORT_TIMEOUT_MS = 400;
  const TRUSTED_CLICK_ATTRIBUTE = 'data-saf-plus-click-token';

  let activeRun = null;
  let lastTriggerAt = 0;
  let startInFlight = false;
  let promoContinuation = null;

  function getStorage() {
    return chrome.storage?.session || chrome.storage?.local;
  }

  function makeRunId(now = Date.now()) {
    return `plus-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  }

  function safeError(error, fallback = 'Plus checkout failed.') {
    const text = String(error?.message || error || fallback)
      .replace(/\b[A-Za-z0-9_-]{20,}\b/g, '<REDACTED>')
      .replace(/https?:\/\/[^\s)]+/gi, '<URL>')
      .replace(/\s+/g, ' ')
      .trim();
    return text.slice(0, 240) || fallback;
  }

  async function hashSessionId(value) {
    const bytes = new TextEncoder().encode(String(value || ''));
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  }

  function delay(milliseconds) {
    return new Promise((resolve) => setTimeout(resolve, milliseconds));
  }

  async function waitForPromoPage(run) {
    while (!run.completed) {
      let tab = null;
      try { tab = await chrome.tabs.get(run.tabId); } catch (error) {}
      if (!tab) throw new Error('The checkout tab was closed.');
      if (tab && shared.isPlusPromoRoute(tab.url) && tab.status === 'complete') return tab;
      await delay(150);
    }
    throw new Error('Checkout workflow was cancelled.');
  }

  function canonicalizePromoLocation(canonicalUrl) {
    const previousUrl = location.href;
    let current = null;
    let canonical = null;
    try {
      current = new URL(previousUrl);
      canonical = new URL(canonicalUrl);
    } catch (error) {
      return { ok: false, changed: false };
    }
    const hash = current.hash.toLowerCase();
    const validRoute = current.protocol === 'https:'
      && current.hostname.toLowerCase().replace(/^www\./, '') === 'chatgpt.com'
      && current.pathname === '/'
      && current.searchParams.get('promo_campaign') === 'plus-1-month-free'
      && (hash === '#pricing' || hash.startsWith('#pricing&') || hash.startsWith('#pricing?'));
    if (!validRoute) return { ok: false, changed: false };
    if (current.href === canonical.href) return { ok: true, changed: false };
    history.replaceState(history.state, document.title, canonical.href);
    try {
      window.dispatchEvent(new HashChangeEvent('hashchange', {
        oldURL: previousUrl,
        newURL: canonical.href
      }));
    } catch (error) {
      window.dispatchEvent(new Event('hashchange'));
    }
    return { ok: true, changed: true };
  }

  async function ensureCanonicalPromoUrl(run, tab) {
    if (shared.isPlusPromoUrl(tab?.url)) return;
    const [result] = await chrome.scripting.executeScript({
      target: { tabId: run.tabId },
      world: 'MAIN',
      func: canonicalizePromoLocation,
      args: [shared.PLUS_PROMO_URL]
    });
    if (!result?.result?.ok) throw new Error('The Plus free-offer pricing route could not be canonicalized.');
    const deadline = Date.now() + 3000;
    while (Date.now() <= deadline) {
      let current = null;
      try { current = await chrome.tabs.get(run.tabId); } catch (error) {}
      if (current && shared.isPlusPromoUrl(current.url)) return;
      if (current && !shared.isPlusPromoRoute(current.url)) break;
      await delay(100);
    }
  }

  async function waitForContentScript(run) {
    while (!run.completed) {
      try {
        const response = await chrome.tabs.sendMessage(run.tabId, {
          action: 'SAF_PLUS_CHECKOUT_PING'
        });
        if (response?.ok === true) return;
      } catch (error) {}
      await delay(150);
    }
    throw new Error('Checkout workflow was cancelled.');
  }

  async function beginPromoNavigation(run) {
    await updateState(run, 'NAVIGATING_PROMO');
    await report(run, 'Opening the Plus free-offer pricing page…', 'running');
    await chrome.tabs.update(run.tabId, { url: shared.PLUS_PROMO_URL });
  }

  async function preparePromoPage(run) {
    const promoTab = await waitForPromoPage(run);
    await ensureCanonicalPromoUrl(run, promoTab);
    await waitForContentScript(run);
  }

  function continuePromoWorkflow(run, options = {}) {
    if (promoContinuation?.runId === run.id) return promoContinuation.promise;
    const promise = (async () => {
      try {
        console.info(`[SAF] Plus checkout continuation entered state=${run.state}`);
        await preparePromoPage(run);
        if (run.completed) return { ok: false, code: 'workflow_finished' };
        console.info('[SAF] Plus checkout promo page ready');
        await updateState(run, 'INSTALLING_HOOK');
        await report(run, 'Installing the one-shot Plus checkout observer…', 'running');
        await chrome.scripting.executeScript({
          target: { tabId: run.tabId },
          world: 'MAIN',
          files: ['plus-checkout-main.js']
        });
        console.info('[SAF] Plus checkout main hook script injected');
        await updateState(run, 'WAITING_OFFER');
        await report(run, 'Waiting for the Plus offer button to become ready…', 'running');
        const response = await chrome.tabs.sendMessage(run.tabId, {
          action: 'SAF_PLUS_CHECKOUT_BEGIN',
          runId: run.id,
          uiSteps: Array.isArray(options.uiSteps) ? options.uiSteps : null
        });
        console.info(`[SAF] Plus checkout begin response code=${String(response?.code || (response?.ok ? 'ok' : 'no_response')).slice(0, 64)}`);
        if (run.completed || run.responseSeen) return { ok: true, code: 'started', runId: run.id };
        if (!response?.ok) {
          return failRun(run, response?.code || 'ui_trigger_failed', response?.error || 'Verified Plus UI trigger failed.');
        }
        if (response.code !== 'waiting_offer') {
          await updateState(run, 'WAITING_CHECKOUT_RESPONSE');
          await report(run, 'Waiting for the Plus checkout request…', 'running');
        }
        return { ok: true, code: 'started', runId: run.id };
      } catch (error) {
        console.info(`[SAF] Plus checkout continuation failed: ${safeError(error, 'workflow_start_failed')}`);
        return failRun(run, 'workflow_start_failed', safeError(error, 'Plus checkout could not start.'));
      }
    })();
    promoContinuation = { runId: run.id, promise };
    const clear = () => {
      if (promoContinuation?.runId === run.id) promoContinuation = null;
    };
    promise.then(clear, clear);
    return promise;
  }

  function clickVerifiedTarget(attribute, token, intent) {
    if (!/^[a-f0-9-]{36}$/i.test(token) || !['profile-menu', 'upgrade', 'plus'].includes(intent)) {
      return { ok: false, code: 'trusted_click_invalid' };
    }
    const matches = Array.from(document.querySelectorAll(`[${attribute}]`))
      .filter((element) => element.getAttribute(attribute) === token);
    if (matches.length !== 1) return { ok: false, code: 'click_target_changed' };
    const element = matches[0];
    const tag = String(element.tagName || '').toLowerCase();
    const role = String(element.getAttribute('role') || '').toLowerCase();
    if (!['button', 'a'].includes(tag) && role !== 'button') {
      return { ok: false, code: 'click_target_invalid' };
    }
    const descriptor = [
      element.getAttribute('aria-label'),
      element.getAttribute('data-testid'),
      element.textContent,
      element.closest('[role="dialog"], article, section, [data-testid*="plan"]')?.textContent
    ].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim().toLowerCase();
    const upgradePattern = /\b(?:upgrade|pricing|get plus|chatgpt plus)\b|อัปเกรด|อัพเกรด|nâng cấp/iu;
    const plusPattern = /\b(?:chatgpt\s*)?plus\b|พลัส/iu;
    const promoOfferPattern = /\b(?:accept|claim|get)\s+(?:the\s+)?(?:free\s+)?offer\b|\bfree\s+offer\b|รับข้อเสนอ|ข้อเสนอฟรี|nhận\s+(?:ưu\s*đãi|khuyến\s*mãi)|ưu\s*đãi\s*miễn\s*phí/iu;
    let isPromoPage = false;
    try {
      const currentUrl = new URL(location.href);
      const currentHash = currentUrl.hash.toLowerCase();
      isPromoPage = currentUrl.protocol === 'https:'
        && currentUrl.hostname.toLowerCase().replace(/^www\./, '') === 'chatgpt.com'
        && currentUrl.pathname === '/'
        && currentUrl.searchParams.get('promo_campaign') === 'plus-1-month-free'
        && (currentHash === '#pricing' || currentHash.startsWith('#pricing&') || currentHash.startsWith('#pricing?'));
    } catch (error) {}
    const forbiddenPattern = /\b(?:pay now|confirm payment|complete purchase|place order)\b|ชำระเงิน|ยืนยันการชำระเงิน/iu;
    if (forbiddenPattern.test(descriptor)) return { ok: false, code: 'payment_action_rejected' };
    if (intent === 'profile-menu' && element.getAttribute('data-testid') !== 'accounts-profile-button') {
      return { ok: false, code: 'profile_menu_target_changed' };
    }
    if (intent === 'upgrade' && !upgradePattern.test(descriptor)) {
      return { ok: false, code: 'upgrade_target_changed' };
    }
    if (intent === 'plus' && !plusPattern.test(descriptor) && !(isPromoPage && promoOfferPattern.test(descriptor))) {
      return { ok: false, code: 'plus_target_changed' };
    }
    try {
      element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    } catch (error) {
      element.scrollIntoView?.();
    }
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    if (
      !element.isConnected
      || !rect.width
      || !rect.height
      || style.display === 'none'
      || style.visibility === 'hidden'
      || style.visibility === 'collapse'
      || style.opacity === '0'
      || element.disabled
      || element.getAttribute('aria-disabled') === 'true'
      || element.closest('[inert]')
    ) return { ok: false, code: 'click_target_unavailable' };
    const topElement = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    if (topElement !== element && !element.contains(topElement)) return { ok: false, code: 'click_target_obscured' };
    element.focus({ preventScroll: true });
    if (document.activeElement !== element) return { ok: false, code: 'click_target_not_focusable' };
    // Focus handlers can rerender the control; verify again before acting.
    if (!element.isConnected || element.getAttribute(attribute) !== token) {
      return { ok: false, code: 'click_target_changed' };
    }
    const currentRect = element.getBoundingClientRect();
    const currentStyle = getComputedStyle(element);
    if (!currentRect.width || !currentRect.height
      || currentStyle.display === 'none'
      || ['hidden', 'collapse'].includes(currentStyle.visibility)
      || currentStyle.opacity === '0'
      || element.disabled || element.getAttribute('aria-disabled') === 'true'
      || element.closest('[inert]')) return { ok: false, code: 'click_target_unavailable' };
    const currentTop = document.elementFromPoint(currentRect.left + currentRect.width / 2, currentRect.top + currentRect.height / 2);
    if (currentTop !== element && !element.contains(currentTop)) return { ok: false, code: 'click_target_obscured' };
    // Consume this exact target token so a duplicate queued message cannot click twice.
    element.removeAttribute(attribute);
    element.click();
    return { ok: true, code: 'trusted_click_dispatched' };
  }

  async function executeTrustedClick(run, message, sender) {
    if (!run || run.completed) return { ok: false, code: 'workflow_finished' };
    if (sender?.id !== chrome.runtime.id || sender?.tab?.id !== run.tabId) {
      return { ok: false, code: 'trusted_click_sender_rejected' };
    }
    const token = String(message?.token || '');
    const intent = String(message?.intent || '');
    if (!/^[a-f0-9-]{36}$/i.test(token) || !['profile-menu', 'upgrade', 'plus'].includes(intent)) {
      return { ok: false, code: 'trusted_click_invalid' };
    }
    if (!chrome.scripting?.executeScript) {
      return { ok: false, code: 'trusted_click_unavailable' };
    }

    try {
      // Keep validation and click in one isolated-world injection. GPM Chromium
      // can crash when this checkout flow attaches the debugger for mouse input.
      const [execution] = await chrome.scripting.executeScript({
        target: { tabId: run.tabId, frameIds: [sender.frameId || 0] },
        func: clickVerifiedTarget,
        args: [TRUSTED_CLICK_ATTRIBUTE, token, intent]
      });
      return execution?.result || { ok: false, code: 'click_target_inspection_failed' };
    } catch (error) {
      return { ok: false, code: 'trusted_click_failed' };
    }
  }

  function queueTrustedClick(run, message, sender) {
    const work = trustedClickQueue
      .catch(() => undefined)
      .then(() => executeTrustedClick(run, message, sender));
    trustedClickQueue = work;
    return work;
  }

  async function getCommandTab(tab) {
    if (tab?.id) return tab;
    const [lastFocused] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (lastFocused?.id) return lastFocused;
    const [current] = await chrome.tabs.query({ active: true, currentWindow: true });
    return current || null;
  }

  async function readLock() {
    const storage = getStorage();
    if (!storage) return null;
    const data = await storage.get(STORAGE_KEY).catch(() => ({}));
    if (data?.[STORAGE_KEY]) return data[STORAGE_KEY];
    if (ownerTabId != null) {
      const legacy = (await storage.get(BASE_STORAGE_KEY))?.[BASE_STORAGE_KEY];
      if (legacy?.tabId === ownerTabId) {
        await storage.set({ [STORAGE_KEY]: legacy });
        await storage.remove(BASE_STORAGE_KEY);
        return legacy;
      }
    }
    return null;
  }

  async function writeLock(run) {
    const storage = getStorage();
    if (!storage) return;
    await storage.set({
      [STORAGE_KEY]: {
        id: run.id,
        tabId: run.tabId,
        state: run.state,
        source: run.source,
        startedAt: run.startedAt,
        waitWithoutDeadline: run.waitWithoutDeadline === true,
        responseSeen: run.responseSeen === true,
        expectedSessionHash: run.expectedSessionHash || '',
        updatedAt: Date.now()
      }
    }).catch(() => {});
  }

  async function clearLock(runId) {
    const storage = getStorage();
    if (!storage) return;
    const current = await readLock();
    if (!current || current.id === runId) await storage.remove(STORAGE_KEY).catch(() => {});
  }

  async function updateState(run, state) {
    run.state = state;
    await writeLock(run);
  }

  async function report(run, text, type = 'running') {
    if (typeof run?.report !== 'function') return;
    let timeoutId = null;
    const timeout = new Promise((resolve) => {
      timeoutId = setTimeout(resolve, REPORT_TIMEOUT_MS);
    });
    try {
      const delivery = Promise.resolve().then(() => run.report(text, type, {
          source: 'plus-checkout',
          sessionId: run.id,
          tabId: run.tabId
        }))
        .catch(() => undefined);
      await Promise.race([delivery, timeout]);
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
    }
  }

  async function cleanupMainHook(run) {
    if (!run?.tabId) return;
    await chrome.tabs.sendMessage(run.tabId, {
      action: 'SAF_PLUS_CHECKOUT_CLEANUP',
      runId: run.id
    }).catch(() => {});
  }

  async function markCheckoutOwned(run) {
    if (!run?.tabId) return;
    await chrome.tabs.sendMessage(run.tabId, {
      action: 'SAF_PLUS_CHECKOUT_MARK_OWNED',
      runId: run.id
    }).catch(() => {});
  }

  async function releaseRun(run, finalState) {
    if (!run || run.completed) return;
    run.completed = true;
    if (run.timeoutId) clearTimeout(run.timeoutId);
    if (run.fallbackTimer) clearTimeout(run.fallbackTimer);
    await updateState(run, finalState).catch(() => {});
    await cleanupMainHook(run);
    await clearLock(run.id);
    if (activeRun?.id === run.id) activeRun = null;
  }

  async function failRun(run, code, text) {
    if (!run || run.completed) return { ok: false, code };
    console.info(`[SAF] Plus checkout stopped code=${String(code).slice(0, 64)}`);
    await report(run, text || 'Plus checkout failed.', 'error');
    await releaseRun(run, 'FAILED');
    return { ok: false, code, error: text || 'Plus checkout failed.' };
  }

  function getResponseCandidate(payload = {}) {
    const candidate = payload.checkoutUrl
      ? shared.parseCheckoutCandidate(payload.checkoutUrl)
      : null;
    if (payload.checkoutUrl && !candidate) return { invalid: true, candidate: null };
    return { invalid: false, candidate };
  }

  function getResponseSession(payload = {}, candidate = null) {
    if (payload.sessionId) {
      const extracted = shared.extractCsLiveSessionId(payload.sessionId);
      if (!extracted || String(payload.sessionId) !== extracted) return null;
      return extracted;
    }
    return candidate?.sessionId || '';
  }

  function normalizePageEvidence(value = {}) {
    const source = value && typeof value === 'object' ? value : {};
    const amount = source.amountDueToday;
    return {
      pageLoaded: source.pageLoaded === true,
      interactive: source.interactive === true,
      planName: String(source.planName || '').trim().toLowerCase(),
      currency: String(source.currency || '').trim().toUpperCase(),
      freeOffer: source.freeOffer === true,
      amountDueToday: amount !== null && amount !== undefined && amount !== '' && Number.isFinite(Number(amount))
        ? Number(amount)
        : null
    };
  }

  function isVerifiedCheckoutPage(pageReady) {
    if (!pageReady || pageReady.readyState !== 'complete') return false;
    const evidence = normalizePageEvidence(pageReady.evidence);
    return evidence.pageLoaded
      && evidence.interactive
      && evidence.planName === 'plus'
      && evidence.currency === 'THB'
      && (evidence.freeOffer || evidence.amountDueToday === 0);
  }

  async function completeIfReady(run) {
    if (!run || run.completed || !run.responseSeen || !run.pageReady) return null;
    if (!run.expectedSessionId && !run.expectedSessionHash) {
      return failRun(run, 'checkout_session_missing', 'Checkout response did not contain a cs_live session.');
    }
    const page = shared.parseCheckoutCandidate(run.pageReady.href);
    if (!page) return failRun(run, 'navigation_invalid', 'Hosted checkout page was not a valid cs_live checkout.');
    const pageSessionMatches = run.expectedSessionId
      ? page.sessionId === run.expectedSessionId
      : await hashSessionId(page.sessionId) === run.expectedSessionHash;
    if (!pageSessionMatches) {
      return failRun(run, 'navigation_mismatch', 'Hosted checkout session did not match the Plus checkout response.');
    }
    if (run.responseCandidate?.sessionId && page.sessionId !== run.responseCandidate.sessionId) {
      return failRun(run, 'navigation_mismatch', 'Hosted checkout session did not match the Plus checkout response.');
    }
    if (!isVerifiedCheckoutPage(run.pageReady)) return null;

    await markCheckoutOwned(run);
    await report(run, 'Plus free-offer checkout is ready in THB.', 'done');
    await releaseRun(run, 'SUCCESS');
    return { ok: true, code: 'checkout_ready' };
  }

  async function fallbackNavigate(run) {
    if (!run || run.completed || !run.responseSeen || run.pageReady || !run.fallbackUrl) return;
    let current = null;
    try { current = await chrome.tabs.get(run.tabId); } catch (error) {}
    if (current?.url) {
      const currentCandidate = shared.parseCheckoutCandidate(current.url);
      if (currentCandidate) {
        run.pageReady = {
          href: current.url,
          readyState: current.status === 'complete' ? 'complete' : 'loading',
          evidence: null
        };
        return;
      }
    }

    const fallbackCandidate = shared.parseCheckoutCandidate(run.fallbackUrl);
    if (!fallbackCandidate || (
      run.expectedSessionId && fallbackCandidate.sessionId !== run.expectedSessionId
    )) {
      await failRun(run, 'checkout_url_invalid', 'Checkout response did not provide a validated same-session URL.');
      return;
    }

    await updateState(run, 'FALLBACK_NAVIGATING');
    await report(run, 'Waiting for the hosted checkout page…', 'running');
    try {
      await chrome.tabs.update(run.tabId, { url: fallbackCandidate.url });
    } catch (error) {
      await failRun(run, 'navigation_failed', 'The same-tab checkout navigation failed.');
    }
  }

  function scheduleFallback(run) {
    if (!run.fallbackUrl || run.fallbackTimer) return;
    run.fallbackTimer = setTimeout(() => {
      fallbackNavigate(run).catch(() => {});
    }, NATIVE_NAVIGATION_GRACE_MS);
    run.fallbackTimer?.unref?.();
  }

  async function handleResponse(run, payload = {}) {
    if (!run || run.completed || run.responseSeen) return { ok: true, code: 'response_ignored' };
    const status = Number(payload.status) || 0;
    console.info(`[SAF] Plus checkout response status=${status}`);
    const provider = shared.normalizeProvider(payload.provider);
    if (payload.ok === false || (status && (status < 200 || status >= 300))) {
      const code = status === 401 || status === 403
        ? 'checkout_auth_or_integrity_failure'
        : 'checkout_response_rejected';
      return failRun(run, code, code === 'checkout_auth_or_integrity_failure'
        ? 'ChatGPT rejected the checkout request because authentication or integrity verification failed.'
        : 'ChatGPT rejected the Plus checkout request.');
    }
    if (!shared.isStripeProvider(provider)) {
      return failRun(run, 'checkout_provider_unexpected', 'Checkout response used an unexpected provider.');
    }
    if (payload.requestPayloadVerified !== true) {
      return failRun(run, 'checkout_payload_unverified', 'The Plus checkout request body could not be verified.');
    }

    const { invalid, candidate } = getResponseCandidate(payload);
    if (invalid) return failRun(run, 'checkout_url_invalid', 'Checkout response did not contain a validated hosted checkout URL.');
    const sessionId = getResponseSession(payload, candidate);
    if (sessionId === null || !sessionId) {
      return failRun(run, 'checkout_session_invalid', 'Checkout response did not contain a valid cs_live session.');
    }
    if (candidate && sessionId && candidate.sessionId !== sessionId) {
      return failRun(run, 'checkout_session_mismatch', 'Checkout response session and URL did not match.');
    }

    run.responseSeen = true;
    run.responseCandidate = candidate;
    run.expectedSessionId = sessionId;
    run.expectedSessionHash = await hashSessionId(sessionId);
    run.fallbackUrl = candidate?.url || '';
    await updateState(run, 'WAITING_CHECKOUT_NAVIGATION');
    await report(run, 'Checkout request accepted; waiting for the hosted page…', 'running');
    scheduleFallback(run);
    const completed = await completeIfReady(run);
    return completed || { ok: true, code: 'waiting_checkout_navigation' };
  }

  async function handlePageReady(run, message = {}) {
    if (!run || run.completed) return { ok: false, code: 'workflow_finished' };
    const href = String(message.href || '');
    const candidate = shared.parseCheckoutCandidate(href);
    if (!candidate) return { ok: false, code: 'not_checkout_page' };
    run.pageReady = {
      href,
      readyState: String(message.readyState || ''),
      evidence: normalizePageEvidence(message.evidence)
    };
    await markCheckoutOwned(run);
    if (run.pageReady.readyState === 'complete' && !isVerifiedCheckoutPage(run.pageReady)) {
      return failRun(run, 'checkout_page_unverified', 'Hosted checkout loaded without verified Plus, THB, and free-offer evidence.');
    }
    const result = await completeIfReady(run);
    return result || { ok: true, owned: true, code: 'checkout_page_observed' };
  }

  async function handleEvent(run, message = {}) {
    if (!run || run.completed) return { ok: false, code: 'workflow_finished' };
    const event = String(message.event || '');
    if (event === 'CHECKOUT_RESPONSE') return handleResponse(run, message.payload || {});
    if (event === 'SEND_FAILED') return failRun(run, 'checkout_send_failed', 'The checkout request failed before a response was observed.');
    if (event === 'HOOK_ERROR') return failRun(run, message.payload?.code || 'hook_error', 'The checkout observer stopped before the Plus request.');
    if (event === 'UI_FAILED') return failRun(run, 'ui_trigger_failed', safeError(message.payload?.error, 'The Plus offer control could not be activated.'));
    if (event === 'UI_WAITING') {
      await writeLock(run);
      return { ok: true, code: 'waiting_offer' };
    }
    if (event === 'UI_STARTED') {
      if (run.responseSeen) return { ok: true, code: 'checkout_already_observed' };
      await updateState(run, 'WAITING_CHECKOUT_RESPONSE');
      await report(run, 'Waiting for the Plus checkout request…', 'running');
      return { ok: true, code: 'waiting_checkout_response' };
    }
    return { ok: true, code: 'event_ignored' };
  }

  async function handleRuntimeMessage(message, sender) {
    const tabId = Number(sender?.tab?.id);
    if (message?.action === 'SAF_PLUS_CHECKOUT_RESUME_PROMO') {
      console.info(`[SAF] Plus checkout promo resume requested active=${Boolean(activeRun)}`);
      if (!activeRun) activeRun = await recoverRunForTab(tabId, String(message.runId || ''), false);
      if (!activeRun || activeRun.tabId !== tabId) return { ok: true, code: 'no_pending_workflow' };
      if (!['NAVIGATING_PROMO', 'INSTALLING_HOOK', 'WAITING_OFFER'].includes(activeRun.state)) {
        return { ok: true, code: 'workflow_already_resumed', state: activeRun.state };
      }
      return continuePromoWorkflow(activeRun);
    }
    if (message?.action === 'SAF_PLUS_CHECKOUT_PAGE_READY') {
      if (!activeRun) activeRun = await recoverRunForTab(tabId, '', true);
      if (!activeRun || activeRun.tabId !== tabId) return { ok: true, owned: false };
      return handlePageReady(activeRun, message);
    }
    if (message?.action === 'SAF_PLUS_CHECKOUT_TRUSTED_CLICK') {
      if (!activeRun) activeRun = await recoverRunForTab(tabId, String(message.runId || ''), false);
      if (!activeRun || activeRun.tabId !== tabId || activeRun.id !== String(message.runId || '')) {
        return { ok: false, code: 'no_active_workflow' };
      }
      return queueTrustedClick(activeRun, message, sender);
    }
    if (message?.action !== 'SAF_PLUS_CHECKOUT_EVENT') return { ok: false, code: 'unsupported_message' };
    if (!activeRun) activeRun = await recoverRunForTab(tabId, String(message.runId || ''), false);
    if (!activeRun || activeRun.tabId !== tabId || activeRun.id !== String(message.runId || '')) {
      return { ok: false, code: 'no_active_workflow' };
    }
    return handleEvent(activeRun, message);
  }

  async function handleTabUpdated(tabId, changeInfo = {}, tab = {}) {
    if (!activeRun || activeRun.tabId !== tabId || activeRun.completed) return;
    const candidate = shared.parseCheckoutCandidate(tab?.url || changeInfo.url || '');
    if (!candidate) return;
    const previous = activeRun.pageReady;
    activeRun.pageReady = {
      href: candidate.url,
      readyState: changeInfo.status === 'complete' || tab.status === 'complete' ? 'complete' : 'loading',
      evidence: previous?.href === candidate.url ? previous.evidence : null
    };
    await markCheckoutOwned(activeRun);
  }

  async function acquireRun(tab, options = {}) {
    const now = Date.now();
    if (activeRun) return { ok: false, code: 'workflow_already_running', error: 'Plus checkout is already running.' };
    if (now - lastTriggerAt < DUPLICATE_WINDOW_MS) {
      return { ok: false, code: 'duplicate_trigger', error: 'Plus checkout was already triggered.' };
    }
    const existing = await readLock();
    if (existing) {
      const updatedAt = Number(existing.updatedAt || existing.startedAt || 0);
      let ownerTab = null;
      if (existing.waitWithoutDeadline === true) {
        try { ownerTab = await chrome.tabs.get(existing.tabId); } catch (error) {}
      }
      if (ownerTab || (existing.waitWithoutDeadline !== true && updatedAt && now - updatedAt < WORKFLOW_TIMEOUT_MS)) {
        return { ok: false, code: 'workflow_already_running', error: 'Plus checkout is already running.' };
      }
      await getStorage()?.remove(STORAGE_KEY).catch(() => {});
    }
    lastTriggerAt = now;
    const run = {
      id: String(options.runId || makeRunId(now)),
      tabId: tab.id,
      source: String(options.source || 'shortcut'),
      report: options.report,
      state: 'INSTALLING_HOOK',
      startedAt: now,
      waitWithoutDeadline: true,
      responseSeen: false,
      pageReady: null,
      responseCandidate: null,
      expectedSessionId: '',
      expectedSessionHash: '',
      fallbackUrl: '',
      completed: false,
      timeoutId: null,
      fallbackTimer: null
    };
    activeRun = run;
    await writeLock(run);
    return { ok: true, run };
  }

  async function recoverRunForTab(tabId, expectedRunId = '', requireResponse = false) {
    const stored = await readLock();
    if (!stored || stored.tabId !== tabId) return null;
    if (expectedRunId && stored.id !== expectedRunId) return null;
    const updatedAt = Number(stored.updatedAt || stored.startedAt || 0);
    if (!updatedAt || (stored.waitWithoutDeadline !== true && Date.now() - updatedAt >= WORKFLOW_TIMEOUT_MS)) return null;
    const responseSeen = stored.responseSeen === true;
    const expectedSessionHash = String(stored.expectedSessionHash || '');
    if (requireResponse && !responseSeen) return null;
    if (responseSeen && !/^[a-f0-9]{64}$/i.test(expectedSessionHash)) {
      return null;
    }
    return {
      id: String(stored.id || ''),
      tabId,
      source: String(stored.source || 'recovered'),
      report: null,
      state: String(stored.state || 'WAITING_CHECKOUT_NAVIGATION'),
      startedAt: Number(stored.startedAt || Date.now()),
      waitWithoutDeadline: stored.waitWithoutDeadline === true,
      responseSeen,
      pageReady: null,
      responseCandidate: null,
      expectedSessionId: '',
      expectedSessionHash,
      fallbackUrl: '',
      completed: false,
      timeoutId: null,
      fallbackTimer: null
    };
  }

  async function start(tab, options = {}) {
    if (startInFlight || activeRun) {
      return {
        ok: false,
        code: 'workflow_already_running',
        error: 'Plus checkout is already running.',
        state: activeRun?.state || 'STARTING',
        source: activeRun?.source || 'unknown',
        ageMs: activeRun?.startedAt ? Math.max(0, Date.now() - activeRun.startedAt) : 0
      };
    }
    startInFlight = true;
    let run = null;
    try {
      const activeTab = await getCommandTab(tab);
      if (!activeTab?.id) return { ok: false, code: 'active_tab_missing', error: 'Active tab was not found.' };
      if (!shared.isAllowedStartUrl(activeTab.url)) {
        return { ok: false, code: 'invalid_start_page', error: 'Open a logged-in chatgpt.com page before starting Plus checkout.' };
      }

      const acquired = await acquireRun(activeTab, options);
      if (!acquired.ok) return acquired;
      run = acquired.run;
    } finally {
      startInFlight = false;
    }
    try {
      await beginPromoNavigation(run);
      return continuePromoWorkflow(run, options);
    } catch (error) {
      return failRun(run, 'workflow_start_failed', safeError(error, 'Plus checkout could not start.'));
    }
  }

  async function handleTabRemoved(tabId) {
    if (!activeRun) activeRun = await recoverRunForTab(tabId, '', false);
    if (activeRun?.tabId === tabId) await releaseRun(activeRun, 'CANCELLED');
  }

  return Object.freeze({
    STORAGE_KEY,
    start,
    handleRuntimeMessage,
    handleTabUpdated,
    handleTabRemoved,
    clickGradedOffer: (run, message, sender) => queueTrustedClick(
      { tabId: run.tabId, completed: false },
      { token: message.token, intent: 'plus' },
      sender
    ),
    getActiveRun: () => activeRun,
    isVerifiedCheckoutPage,
    parseCheckoutCandidate: shared.parseCheckoutCandidate
  });
  }
  const controllers = new Map();
  const utilities = createController();
  function forTab(tabId) {
    if (!Number.isInteger(tabId) || tabId <= 0) return null;
    if (!controllers.has(tabId)) controllers.set(tabId, createController(tabId));
    return controllers.get(tabId);
  }
  globalThis.__SAF_PLUS_CHECKOUT_BACKGROUND__ = Object.freeze({
    get STORAGE_KEY() {
      return controllers.size === 1 ? controllers.values().next().value.STORAGE_KEY : BASE_STORAGE_KEY;
    },
    storageKeyFor: tabId => BASE_STORAGE_KEY + ':' + tabId,
    async start(tab, options = {}) {
      const target = tab?.id ? tab : (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
      return forTab(target?.id)?.start(target, options)
        || { ok: false, code: 'active_tab_missing', error: 'Active tab was not found.' };
    },
    handleRuntimeMessage: (message, sender) =>
      forTab(sender?.tab?.id)?.handleRuntimeMessage(message, sender) || null,
    handleTabUpdated: (tabId, change, tab) =>
      forTab(tabId)?.handleTabUpdated(tabId, change, tab),
    async handleTabRemoved(tabId) {
      const controller = forTab(tabId);
      await controller?.handleTabRemoved(tabId);
      controllers.delete(tabId);
    },
    getActiveRun: tabId => Number.isInteger(tabId)
      ? controllers.get(tabId)?.getActiveRun() || null
      : Array.from(controllers.values()).map(controller => controller.getActiveRun()).find(Boolean) || null,
    clickGradedOffer: utilities.clickGradedOffer,
    isVerifiedCheckoutPage: utilities.isVerifiedCheckoutPage,
    parseCheckoutCandidate: utilities.parseCheckoutCandidate
  });
})();
