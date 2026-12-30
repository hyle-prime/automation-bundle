(() => {
  const shared = globalThis.__SAF_PLUS_CHECKOUT_SHARED__;
  if (!shared || window.__SAF_PLUS_CHECKOUT_CONTENT_LOADED__) return;
  window.__SAF_PLUS_CHECKOUT_CONTENT_LOADED__ = true;

  let activeRunId = '';
  let checkoutRequestStarted = false;
  let checkoutEvidenceTask = null;
  let gradedOfferTask = null;
  let gradedBackTask = null;
  let gradedGeneration = 0;
  const mainEvents = new Map();
  const PROMO_OFFER_SETTLE_MS = 0;
  let offerHeartbeat = null;
  const offerDiagnosticReasons = new Set();
  console.info('[SAF] Plus checkout content revision=plus-offer-wait-20261119');

  function safeMessage(value) {
    return String(value || '').replace(/\s+/g, ' ').trim().slice(0, 240);
  }

  function sendRuntime(message) {
    try {
      return Promise.resolve(chrome.runtime.sendMessage(message)).catch(() => null);
    } catch (error) {
      return Promise.resolve(null);
    }
  }

  function showGradedDone(identifier) {
    if (!identifier || gradedCheckoutId() !== identifier) return false;
    if (document.getElementById('saf-graded-done')) return true;
    const host = document.createElement('div');
    host.id = 'saf-graded-done';
    host.style.cssText = 'all:initial;position:fixed;top:16px;left:16px;z-index:2147483647;pointer-events:none';
    const root = host.attachShadow({ mode: 'open' });
    const badge = document.createElement('div');
    badge.setAttribute('role', 'status');
    badge.textContent = 'Done';
    badge.style.cssText = 'font:700 14px/1.3 system-ui,sans-serif;color:#064e3b;background:#a7f3d0;border:1px solid #34d399;border-radius:10px;padding:9px 14px;box-shadow:0 6px 18px rgba(0,0,0,.24)';
    root.appendChild(badge);
    document.documentElement.appendChild(host);
    return true;
  }

  function emitMain(event, runId) {
    window.postMessage({
      source: 'SAF_PLUS_CHECKOUT_CONTENT',
      event,
      runId: String(runId || '')
    }, '*');
  }

  function waitForMainEvent(runId, eventName, timeoutMs = 5000) {
    const id = String(runId || '');
    const key = `${id}:${eventName}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        mainEvents.delete(key);
        resolve({ ok: false, code: 'main_hook_timeout' });
      }, Math.max(100, Math.min(15000, Number(timeoutMs) || 5000)));
      mainEvents.set(key, (payload) => {
        clearTimeout(timer);
        mainEvents.delete(key);
        resolve(payload || { ok: true });
      });
    });
  }

  function isVisible(element) {
    if (!element || !element.isConnected) return false;
    if (element.getClientRects && element.getClientRects().length === 0) return false;
    const style = window.getComputedStyle?.(element);
    return !style || (style.visibility !== 'hidden' && style.display !== 'none');
  }

  function isDisabled(element) {
    return Boolean(
      element?.disabled
      || element?.getAttribute?.('aria-disabled') === 'true'
      || element?.getAttribute?.('data-disabled') === 'true'
    );
  }

  function isOfferDialogRendered(dialog) {
    if (!dialog?.isConnected) return false;
    if (isVisible(dialog)) return true;
    if (window.getComputedStyle?.(dialog)?.display !== 'contents') return false;
    // display:contents has no rectangle. Its visible, hit-tested button still
    // belongs to this dialog and the same uniquely identified Plus card.
    for (let ancestor = dialog; ancestor; ancestor = ancestor.parentElement) {
      const style = window.getComputedStyle?.(ancestor);
      if (ancestor.hidden || ancestor.getAttribute?.('aria-hidden') === 'true'
        || ancestor.hasAttribute?.('inert') || style?.display === 'none'
        || ['hidden', 'collapse'].includes(style?.visibility)) return false;
    }
    return true;
  }

  function normalizeText(value) {
    return String(value || '').replace(/\s+/g, ' ').trim().toLowerCase();
  }

  function elementLabel(element) {
    return normalizeText([
      element?.getAttribute?.('aria-label'),
      element?.getAttribute?.('title'),
      element?.getAttribute?.('data-testid'),
      element?.textContent
    ].filter(Boolean).join(' '));
  }

  function nearbyContext(element) {
    let current = element?.parentElement || null;
    for (let depth = 0; current && depth < 6; depth += 1, current = current.parentElement) {
      const text = normalizeText(current.textContent);
      if (text.length >= 4 && text.length <= 1600 && /\b(?:chatgpt\s*)?plus\b|พลัส/iu.test(text)) {
        return text;
      }
    }
    return '';
  }

  function visibleActions() {
    return Array.from(document.querySelectorAll('button, a[href], [role="button"]'))
      .filter((element) => isVisible(element) && !isDisabled(element));
  }

  function scoreUpgradeAction(element) {
    const label = elementLabel(element);
    if (/composer|upload|attachment|add files?|เพิ่มไฟล์/.test(label)) return 0;
    if (!/\b(?:upgrade|upgrade plan|pricing)\b|อัปเกรด|อัพเกรด|nâng cấp/iu.test(label)) return 0;
    let score = 10;
    if (/upgrade.plan|upgrade-button|pricing/i.test(element.getAttribute?.('data-testid') || '')) score += 4;
    if (/\b(?:chatgpt\s*)?plus\b|พลัส/iu.test(label)) score += 3;
    return score;
  }

  function scorePlusAction(element) {
    const label = elementLabel(element);
    const context = nearbyContext(element);
    if (/composer|upload|attachment|add files?|เพิ่มไฟล์/.test(label)) return 0;
    const plusInLabel = /\b(?:chatgpt\s*)?plus\b|พลัส/iu.test(label);
    const plusInContext = /\b(?:chatgpt\s*)?plus\b|พลัส/iu.test(context);
    const isPromoPage = shared.isPlusPromoRoute(window.location.href);
    const acceptOfferPattern = /\b(?:accept|claim|get)\s+(?:the\s+)?(?:free\s+)?offer\b|รับข้อเสนอ|nhận\s+(?:ưu\s*đãi|khuyến\s*mãi)/iu;
    const freeOfferPattern = /\bfree\s+offer\b|ข้อเสนอฟรี|ưu\s*đãi\s*miễn\s*phí/iu;
    if (isPromoPage && (acceptOfferPattern.test(label) || freeOfferPattern.test(label))) {
      let score = acceptOfferPattern.test(label) ? 22 : 16;
      if (plusInLabel || plusInContext) score += 3;
      if (element.closest?.('[role="dialog"]')) score += 4;
      return score;
    }
    if (!plusInLabel && !plusInContext) return 0;
    const actionPattern = /\b(?:get|upgrade|select|choose|start|continue|subscribe)\b|อัปเกรด|อัพเกรด|เลือก|เริ่ม|สมัคร|nâng cấp|chọn|bắt đầu/iu;
    if (!actionPattern.test(label) && !plusInLabel) return 0;
    if (/\b(?:pro|team|business|enterprise)\b/i.test(label) && !plusInLabel) return 0;
    let score = plusInLabel ? 12 : 7;
    if (actionPattern.test(label)) score += 4;
    if (/plus.*(?:button|cta)|(?:button|cta).*plus/i.test(element.getAttribute?.('data-testid') || '')) score += 3;
    if (plusInContext) score += 2;
    return score;
  }

  function isPromoEntryAction(element) {
    if (!shared.isPlusPromoRoute(window.location.href)) return false;
    const label = elementLabel(element);
    const context = nearbyContext(element);
    const offerPattern = /\b(?:accept|claim|get)\s+(?:the\s+)?(?:free\s+)?offer\b|\bfree\s+offer\b|รับข้อเสนอ|ข้อเสนอฟรี|nhận\s+(?:ưu\s*đãi|khuyến\s*mãi)|ưu\s*đãi\s*miễn\s*phí/iu;
    return offerPattern.test(label)
      && !/\b(?:chatgpt\s*)?plus\b|พลัส/iu.test(context)
      && !element.closest?.('[role="dialog"]');
  }

  function uniqueBestAction(score, description) {
    const scored = visibleActions()
      .map((element) => ({ element, score: score(element) }))
      .filter((entry) => entry.score > 0)
      .sort((left, right) => right.score - left.score);
    if (!scored.length) return null;
    const best = scored[0].score;
    const winners = scored.filter((entry) => entry.score === best);
    if (winners.length !== 1) throw new Error(`${description} matched multiple visible controls.`);
    return winners[0].element;
  }

  async function waitForAction(finder, description, timeoutMs = 12000) {
    const deadline = Date.now() + Math.max(100, Math.min(30000, Number(timeoutMs) || 12000));
    while (Date.now() <= deadline) {
      const element = finder();
      if (element) return element;
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
    throw new Error(`${description} was not found.`);
  }

  function createClickToken() {
    if (typeof crypto?.randomUUID === 'function') return crypto.randomUUID();
    const values = new Uint8Array(16);
    crypto.getRandomValues(values);
    values[6] = (values[6] & 0x0f) | 0x40;
    values[8] = (values[8] & 0x3f) | 0x80;
    const hex = Array.from(values, (value) => value.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }

  async function trustedClick(element, intent, options = {}) {
    if (!isVisible(element) || isDisabled(element)) throw new Error('Verified UI control became unavailable.');
    const attribute = 'data-saf-plus-click-token';
    const token = createClickToken();
    const previous = element.getAttribute(attribute);
    element.setAttribute(attribute, token);
    const observeClick = (event) => console.info(`[SAF] Plus checkout offer click observed trusted=${event.isTrusted === true}`);
    element.addEventListener?.('click', observeClick, { once: true });
    try {
      const result = await sendRuntime({
        action: options.action || 'SAF_PLUS_CHECKOUT_TRUSTED_CLICK',
        runId: options.runId || activeRunId,
        token,
        intent
      });
      if (!result?.ok) {
        const error = new Error(result?.code || 'Trusted checkout click failed.');
        error.beforeDispatch = ['click_target_changed', 'click_target_unavailable', 'click_target_obscured', 'click_target_not_focusable'].includes(result?.code);
        throw error;
      }
    } finally {
      element.removeEventListener?.('click', observeClick);
      if (element.getAttribute(attribute) === token) {
        if (previous === null) element.removeAttribute(attribute);
        else element.setAttribute(attribute, previous);
      }
    }
  }

  function isOfferReady(element) {
    if (!isVisible(element) || isDisabled(element) || element.getAttribute?.('aria-busy') === 'true'
      || element.closest?.('[inert], [aria-hidden="true"]')) return false;
    const rect = element.getBoundingClientRect?.();
    if (!rect) return true;
    const style = window.getComputedStyle?.(element);
    if (!rect.width || !rect.height || style?.opacity === '0' || style?.pointerEvents === 'none') return false;
    const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
    let clipped = x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight;
    for (let parent = element.parentElement; parent && !clipped; parent = parent.parentElement) {
      const parentStyle = window.getComputedStyle(parent), bounds = parent.getBoundingClientRect();
      clipped = (/^(auto|scroll|hidden|clip)$/.test(parentStyle.overflowX) && (x < bounds.left || x >= bounds.right))
        || (/^(auto|scroll|hidden|clip)$/.test(parentStyle.overflowY) && (y < bounds.top || y >= bounds.bottom));
    }
    if (clipped) {
      element.scrollIntoView?.({ block: 'center', inline: 'nearest', behavior: 'instant' });
    }
    const current = element.getBoundingClientRect();
    const hit = document.elementFromPoint?.(current.left + current.width / 2, current.top + current.height / 2);
    return Boolean(hit && (hit === element || element.contains(hit)));
  }

  function waitForOfferUpdate() {
    return new Promise(resolve => {
      let observer;
      const done = () => { clearTimeout(timer); observer?.disconnect(); resolve(); };
      const timer = setTimeout(done, 200);
      if (typeof MutationObserver === 'function' && document.documentElement) {
        observer = new MutationObserver(done);
        observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
      }
    });
  }

  function logRejectedOffer(element, dialog, branch, reason, cardGuardCount = 0) {
    const key = `${branch}:${reason}`;
    if (offerDiagnosticReasons.has(key) || offerDiagnosticReasons.size >= 8) return;
    offerDiagnosticReasons.add(key);
    const buttonStyle = window.getComputedStyle?.(element);
    const dialogStyle = dialog ? window.getComputedStyle?.(dialog) : null;
    let ancestorHidden = false;
    for (let ancestor = element.parentElement; ancestor; ancestor = ancestor.parentElement) {
      const style = window.getComputedStyle?.(ancestor);
      if (ancestor.hidden || style?.display === 'none' || style?.visibility === 'hidden') {
        ancestorHidden = true;
        break;
      }
    }
    console.info(`[SAF] Plus checkout offer discarded ${JSON.stringify({
      branch, reason, cardGuardCount,
      buttonRectCount: element.getClientRects?.().length ?? null,
      dialogRectCount: dialog?.getClientRects?.().length ?? null,
      buttonDisplay: buttonStyle?.display || '', buttonVisibility: buttonStyle?.visibility || '',
      dialogDisplay: dialogStyle?.display || '', dialogVisibility: dialogStyle?.visibility || '',
      dialogConnected: Boolean(dialog?.isConnected), ancestorHidden
    })}`);
  }

  function findPromoOffer() {
    const legacy = Array.from(document.querySelectorAll('button[data-testid="select-plan-button-plus-upgrade"]'))
      .filter(isVisible);
    if (legacy.length > 1) throw new Error('Verified UI step matched multiple visible controls.');
    const guarded = [];
    for (const element of document.querySelectorAll('button, [role="button"]')) {
      const label = normalizeText(element.textContent);
      const branch = label === 'รับสิทธิ์ฟรี' ? 'thai-plus-card'
        : label === 'claim free offer' ? 'english-plus-card' : '';
      if (!branch) continue;
      const dialog = element.closest?.('[role="dialog"]');
      if (!isVisible(element)) {
        logRejectedOffer(element, dialog, branch, 'button-not-visible');
        continue;
      }
      if (!isOfferDialogRendered(dialog)) {
        logRejectedOffer(element, dialog, branch, dialog ? 'dialog-not-visible' : 'dialog-missing');
        continue;
      }
      let cardGuardCount = 0;
      let accepted = false;
      let card = element.parentElement;
      for (let depth = 0; card && card !== dialog && depth < 6; depth += 1, card = card.parentElement) {
        cardGuardCount += 1;
        const text = normalizeText(card.textContent);
        const actions = Array.from(card.querySelectorAll('button,[role="button"]'));
        const headings = Array.from(card.querySelectorAll('h3[data-testid="pricing-column-plan-name"]'));
        const names = headings.length === 1
          ? Array.from(headings[0].querySelectorAll(':scope > span:not([data-testid="pricing-column-badge"])')) : [];
        const isPlusCard = headings.length
          ? headings.length === 1 && names.length === 1 && /^(?:chatgpt\s+)?plus$/.test(normalizeText(names[0].textContent))
          : /^chatgpt\s+plus\b/.test(text);
        if (isPlusCard && actions.length === 1 && actions[0] === element) {
          guarded.push({ element, branch, descriptor: `${text}|${elementLabel(element)}` });
          accepted = true;
          break;
        }
      }
      if (!accepted) logRejectedOffer(element, dialog, branch, 'card-guard-failed', cardGuardCount);
    }
    if (guarded.length > 1 || (legacy.length && guarded.some(entry => entry.element !== legacy[0]))) {
      throw new Error('Verified UI step matched multiple visible controls.');
    }
    if (legacy.length) return { element: legacy[0], branch: 'legacy-testid', descriptor: elementLabel(legacy[0]) };
    return guarded[0] || null;
  }

  function isGradedPricingUrl(value = window.location.href) {
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && url.hostname === 'chatgpt.com'
        && !url.username && !url.password && !url.port && url.pathname === '/'
        && /^#pricing(?:$|[?&])/i.test(url.hash);
    } catch (_) { return false; }
  }

  function gradedCheckoutId(value = window.location.href) {
    try {
      const url = new URL(value);
      if (url.protocol !== 'https:' || url.hostname !== 'chatgpt.com'
        || url.username || url.password || url.port) return '';
      return url.pathname.match(/^\/checkout\/openai_llc\/oaics_([0-9a-fA-F]{32})\/?$/)?.[1]?.toLowerCase() || '';
    } catch (_) { return ''; }
  }

  function startGradedOffer(message) {
    const runId = String(message?.runId || '');
    if (!runId || !isGradedPricingUrl()) return { ok: false, code: 'pricing_not_ready' };
    if (activeRunId) return { ok: false, code: 'other_workflow_running' };
    if (gradedOfferTask?.runId === runId) return { ok: true, code: 'waiting_offer' };
    const generation = ++gradedGeneration;
    const current = () => generation === gradedGeneration && isGradedPricingUrl();
    const task = (async () => {
      while (current()) {
        const offer = findPromoOffer();
        if (!offer || normalizeText(offer.element?.textContent) !== 'รับสิทธิ์ฟรี'
          || !isOfferReady(offer.element)) {
          await waitForOfferUpdate();
          continue;
        }
        const confirmed = findPromoOffer();
        if (!confirmed || confirmed.element !== offer.element || confirmed.descriptor !== offer.descriptor
          || normalizeText(confirmed.element.textContent) !== 'รับสิทธิ์ฟรี'
          || !isOfferReady(confirmed.element)) continue;
        try {
          await trustedClick(confirmed.element, 'plus', { action: 'SAF_GRADED_OFFER_CLICK', runId });
          return;
        } catch (error) {
          if (error.beforeDispatch && current()) {
            await waitForOfferUpdate();
            continue;
          }
          if (current() && error.message !== 'workflow_changed' && error.message !== 'no_active_workflow') throw error;
          return;
        }
      }
    })().catch((error) => {
      if (current()) return sendRuntime({
        action: 'SAF_GRADED_CONTENT_ERROR', runId,
        error: safeMessage(error?.message || 'Không tìm thấy nút ưu đãi hợp lệ.')
      });
    }).finally(() => {
      if (gradedOfferTask?.promise === task) gradedOfferTask = null;
    });
    gradedOfferTask = { runId, promise: task };
    return { ok: true, code: 'waiting_offer' };
  }

  const GRADED_BACK_SELECTOR = '#root > div.contents > div > div > main > div.mx-auto.flex.h-fit.flex-col.px-6.pt-6.sm\\:pb-15.md\\:pt-10.w-fit.max-w-\\[1060px\\].md\\:mt-15 > div.relative.flex.items-center.mb-11 > button';

  function startGradedBack(message) {
    const runId = String(message?.runId || '');
    const identifier = String(message?.identifier || '');
    if (!runId || !identifier || gradedCheckoutId() !== identifier) {
      return { ok: false, code: 'checkout_changed' };
    }
    if (gradedBackTask?.runId === runId && gradedBackTask.identifier === identifier) {
      return { ok: true, code: 'waiting_back' };
    }
    const generation = ++gradedGeneration;
    const current = () => generation === gradedGeneration && gradedCheckoutId() === identifier;
    const task = (async () => {
      while (current()) {
        const matches = Array.from(document.querySelectorAll(GRADED_BACK_SELECTOR));
        if (matches.length > 1) throw new Error('Nút quay lại không xác định duy nhất.');
        const button = matches[0];
        if (!button || !isOfferReady(button)) {
          await waitForOfferUpdate();
          continue;
        }
        const permission = await sendRuntime({ action: 'SAF_GRADED_BACK_READY', runId, identifier });
        if (!permission?.ok || !current()) return;
        const latest = Array.from(document.querySelectorAll(GRADED_BACK_SELECTOR));
        if (latest.length !== 1 || latest[0] !== button || !isOfferReady(button)) {
          throw new Error('Nút quay lại đã thay đổi trước khi bấm.');
        }
        button.click();
        return;
      }
    })().catch((error) => {
      if (current()) return sendRuntime({
        action: 'SAF_GRADED_CONTENT_ERROR', runId, error: safeMessage(error?.message || 'Không bấm được nút quay lại.')
      });
    }).finally(() => {
      if (gradedBackTask?.promise === task) gradedBackTask = null;
    });
    gradedBackTask = { runId, identifier, promise: task };
    return { ok: true, code: 'waiting_back' };
  }

  async function activatePromoOffer(_retryWaitMs, settleMs = PROMO_OFFER_SETTLE_MS) {
    const runId = activeRunId;
    const checkWorkflow = () => {
      if (activeRunId !== runId) throw new Error('Checkout workflow was cancelled.');
      if (checkoutRequestStarted || shared.parseCheckoutCandidate(window.location.href)) return true;
      if (!shared.isPlusPromoRoute(window.location.href)) throw new Error('Promo page changed before checkout started.');
      return false;
    };
    while (true) {
      if (checkWorkflow()) return { ok: true, code: 'plus_ui_triggered' };
      const offer = await waitForStableFinder(findPromoOffer, null, settleMs, checkWorkflow);
      if (checkWorkflow()) return { ok: true, code: 'plus_ui_triggered' };
      const currentOffer = findPromoOffer();
      if (!currentOffer || currentOffer.element !== offer.element || currentOffer.descriptor !== offer.descriptor
        || currentOffer.branch !== offer.branch || !isOfferReady(currentOffer.element)) {
        await waitForOfferUpdate();
        continue;
      }
      console.info(`[SAF] Plus checkout offer activation branch=${offer.branch}`);
      try {
        await trustedClick(offer.element, 'plus');
      } catch (error) {
        if (error.beforeDispatch) { await waitForOfferUpdate(); continue; }
        if (error.message !== 'trusted_click_failed' && error.message !== 'click_target_inspection_failed') throw error;
        // The channel can close after the click. Observe the request without
        // creating another checkout session from an uncertain dispatch.
      }
      while (true) {
        if (checkWorkflow()) return { ok: true, code: 'plus_ui_triggered' };
        await waitForOfferUpdate();
      }
    }
  }

  async function runVerifiedPlusUi(options = {}) {
    if (shared.isPlusPromoRoute(window.location.href)) {
      // The document can be complete before React renders the pricing modal.
      return activatePromoOffer(options.retryWaitMs, options.settleMs);
    }
    let plusAction = uniqueBestAction(scorePlusAction, 'Plus action');
    if (!plusAction) {
      let upgradeAction = uniqueBestAction(scoreUpgradeAction, 'Upgrade action');
      if (!upgradeAction) {
        const profileButtons = Array.from(document.querySelectorAll('[data-testid="accounts-profile-button"]'))
          .filter((element) => isVisible(element) && !isDisabled(element));
        if (profileButtons.length !== 1) throw new Error('A unique Upgrade or profile-menu control was not found.');
        await trustedClick(profileButtons[0], 'profile-menu');
        upgradeAction = await waitForAction(
          () => uniqueBestAction(scoreUpgradeAction, 'Upgrade action'),
          'Upgrade action',
          6000
        );
      }
      await trustedClick(upgradeAction, 'upgrade');
      plusAction = await waitForAction(
        () => uniqueBestAction(scorePlusAction, 'Plus action'),
        'Plus action',
        15000
      );
    }
    const entryAction = isPromoEntryAction(plusAction);
    await trustedClick(plusAction, 'plus');
    if (entryAction) {
      const firstAction = plusAction;
      plusAction = await waitForAction(
        () => {
          const candidate = uniqueBestAction(scorePlusAction, 'Plus offer action');
          return candidate && candidate !== firstAction && !isPromoEntryAction(candidate) ? candidate : null;
        },
        'Plus offer action',
        15000
      );
      await trustedClick(plusAction, 'plus');
    }
    return { ok: true, code: 'plus_ui_triggered' };
  }

  async function waitForSelector(selector, timeoutMs = 10000) {
    const cleanSelector = String(selector || '').trim();
    if (!cleanSelector) throw new Error('UI step is missing a selector.');
    const deadline = Date.now() + Math.max(100, Math.min(30000, Number(timeoutMs) || 10000));
    while (Date.now() <= deadline) {
      let matches = [];
      try {
        matches = Array.from(document.querySelectorAll(cleanSelector))
          .filter((candidate) => isVisible(candidate) && !isDisabled(candidate));
      } catch (error) {
        throw new Error('UI step selector is invalid.');
      }
      if (matches.length === 1) return matches[0];
      if (matches.length > 1) throw new Error('Verified UI step matched multiple visible controls.');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error('Verified UI step timed out.');
  }

  async function waitForStableSelector(selector, timeoutMs = 10000, settleMs = PROMO_OFFER_SETTLE_MS) {
    const cleanSelector = String(selector || '').trim();
    if (!cleanSelector) throw new Error('UI step is missing a selector.');
    const found = await waitForStableFinder(() => {
      let matches;
      try {
        matches = Array.from(document.querySelectorAll(cleanSelector)).filter(isVisible);
      } catch (error) {
        throw new Error('UI step selector is invalid.');
      }
      if (matches.length > 1) throw new Error('Verified UI step matched multiple visible controls.');
      return matches.length ? { element: matches[0], descriptor: elementLabel(matches[0]), branch: 'selector' } : null;
    }, timeoutMs, settleMs);
    return found.element;
  }

  async function waitForStableFinder(finder, timeoutMs = 10000, settleMs = PROMO_OFFER_SETTLE_MS, shouldStop = () => false) {
    const safeTimeoutMs = timeoutMs === null ? Infinity : Math.max(100, Math.min(30000, Number(timeoutMs) || 10000));
    const safeSettleMs = Math.max(0, Math.min(5000, Number(settleMs) || 0));
    const deadline = Date.now() + safeTimeoutMs + safeSettleMs;
    let candidate = null;
    let stableSince = 0;
    while (Date.now() <= deadline) {
      if (shouldStop()) return null;
      const found = finder();
      if (found && isOfferReady(found.element)) {
        const now = Date.now();
        if (!candidate || candidate.element !== found.element || candidate.descriptor !== found.descriptor
          || candidate.branch !== found.branch) {
          candidate = found;
          stableSince = now;
          console.info(`[SAF] Plus checkout offer detected branch=${found.branch}; settleMs=${safeSettleMs}`);
        }
        if (now - stableSince >= safeSettleMs) return found;
      } else {
        candidate = null;
        stableSince = 0;
      }
      await waitForOfferUpdate();
    }
    throw new Error('Verified UI step did not remain stable before checkout started.');
  }

  async function runStepDefinition(steps) {
    if (!Array.isArray(steps) || !steps.length) {
      throw new Error('No verified Plus UI steps were supplied.');
    }
    for (const step of steps) {
      const action = String(step?.action || '').trim().toLowerCase();
      const element = await waitForSelector(step?.selector, step?.timeoutMs);
      if (action !== 'click') throw new Error(`Unsupported verified UI action: ${action || 'missing'}.`);
      element.click();
      if (step.waitForSelector) await waitForSelector(step.waitForSelector, step.waitTimeoutMs);
    }
  }

  async function runUiTrigger(message) {
    const adapter = globalThis.__SAF_PLUS_CHECKOUT_UI_ADAPTER__;
    if (typeof adapter === 'function') {
      const result = await adapter({
        runId: activeRunId,
        location: window.location.href,
        waitForSelector,
        message
      });
      if (result?.ok === false) throw new Error(result.error || 'Verified Plus UI trigger failed.');
      return result || { ok: true, code: 'ui_triggered' };
    }

    const steps = message?.uiSteps || globalThis.__SAF_PLUS_CHECKOUT_UI_STEPS__;
    if (Array.isArray(steps) && steps.length) {
      await runStepDefinition(steps);
      return { ok: true, code: 'ui_triggered' };
    }
    return runVerifiedPlusUi();
  }

  function collectCheckoutEvidence() {
    const body = document.body;
    const text = normalizeText(body?.innerText || body?.textContent || '');
    const interactive = Array.from(document.querySelectorAll('form, iframe[src], input, button, [role="button"]'))
      .some((element) => isVisible(element));
    const planName = /\bchatgpt\s*plus\b|\bplus\b|พลัส/iu.test(text) ? 'plus' : '';
    const currency = /\bthb\b|฿/iu.test(text) ? 'THB' : '';
    const zeroAmount = /(?:฿|\bthb\b)\s*0(?:[.,]00)?(?![\d.,])|(?<![\d.,+-])\b0(?:[.,]00)?(?![\d.,])\s*(?:฿|\bthb\b)/iu.test(text);
    const freeOffer = zeroAmount || /\b(?:free|no charge|due today\s*0)\b|ฟรี|ไม่มีค่าใช้จ่าย/iu.test(text);
    return {
      pageLoaded: document.readyState === 'complete' && Boolean(body && body.children.length),
      interactive,
      planName,
      currency,
      freeOffer,
      amountDueToday: zeroAmount ? 0 : null
    };
  }

  async function readOfferEvidence(timeoutMs = 60000) {
    const validator = globalThis.__SAF_PLUS_CHECKOUT_OFFER_VALIDATOR__;
    if (typeof validator === 'function') {
      try {
        const value = await validator({
          location: window.location.href,
          waitForSelector
        });
        if (value?.ok === false) return { pageLoaded: false };
        return { ...collectCheckoutEvidence(), ...value };
      } catch (error) {
        return { pageLoaded: false };
      }
    }

    const deadline = Date.now() + Math.max(100, Math.min(60000, Number(timeoutMs) || 60000));
    let evidence = collectCheckoutEvidence();
    while (Date.now() <= deadline) {
      evidence = collectCheckoutEvidence();
      if (
        evidence.pageLoaded
        && evidence.interactive
        && evidence.planName === 'plus'
        && evidence.currency === 'THB'
        && evidence.freeOffer
      ) return evidence;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    return evidence;
  }

  async function begin(message) {
    const runId = String(message?.runId || '').trim();
    if (!runId) return { ok: false, code: 'missing_run_id', error: 'Checkout run id is missing.' };
    if (!shared.isAllowedStartUrl(window.location.href)) {
      return { ok: false, code: 'invalid_start_page', error: 'Open a logged-in chatgpt.com page before starting.' };
    }
    if (activeRunId === runId) return { ok: true, code: 'waiting_offer' };
    if (activeRunId) {
      return { ok: false, code: 'workflow_already_running', error: 'Plus checkout is already running in this tab.' };
    }

    activeRunId = runId;
    offerDiagnosticReasons.clear();
    checkoutRequestStarted = false;
    console.info('[SAF] Plus checkout content begin received');
    const hookReady = waitForMainEvent(runId, 'HOOK_READY');
    emitMain('INSTALL_HOOK', runId);
    const hook = await hookReady;
    console.info(`[SAF] Plus checkout hook handshake code=${String(hook?.event || hook?.code || (hook?.ok ? 'ok' : 'no_response')).slice(0, 64)}`);
    if (hook?.event === 'HOOK_ERROR' || hook?.ok === false) {
      activeRunId = '';
      return { ok: false, code: hook.code || 'hook_install_failed', error: 'Checkout observer could not be installed.' };
    }

    clearInterval(offerHeartbeat);
    const heartbeat = setInterval(() => {
      if (activeRunId === runId && !checkoutRequestStarted) sendRuntime({
        action: 'SAF_PLUS_CHECKOUT_EVENT', event: 'UI_WAITING', runId
      });
    }, 15_000);
    offerHeartbeat = heartbeat;
    // A short acknowledgement releases the MV3 message channel while DOM
    // observation continues in this document, even on a very slow connection.
    void (async () => { try {
      console.info('[SAF] Plus checkout UI trigger starting');
      const result = await runUiTrigger(message);
      if (activeRunId !== runId) return;
      console.info(`[SAF] Plus checkout UI trigger result=${String(result?.code || 'ok').slice(0, 64)}`);
      await sendRuntime({
        action: 'SAF_PLUS_CHECKOUT_EVENT',
        event: 'UI_STARTED',
        runId,
        payload: { ok: true }
      });
    } catch (error) {
      if (activeRunId !== runId) return;
      console.info(`[SAF] Plus checkout UI trigger failed: ${safeMessage(error) || 'unknown'}`);
      emitMain('CLEANUP_HOOK', runId);
      activeRunId = '';
      await sendRuntime({ action: 'SAF_PLUS_CHECKOUT_EVENT', event: 'UI_FAILED', runId,
        payload: { code: 'ui_trigger_failed', error: safeMessage(error) || 'Verified Plus UI trigger failed.' } });
    } finally {
      clearInterval(heartbeat);
      if (offerHeartbeat === heartbeat) offerHeartbeat = null;
    } })();
    return { ok: true, code: 'waiting_offer' };
  }

  function reportCheckoutPage() {
    if (checkoutEvidenceTask || !shared.parseCheckoutCandidate(window.location.href)) return;
    window.__SAF_PLUS_CHECKOUT_PAGE__ = true;
    checkoutEvidenceTask = readOfferEvidence().then((evidence) => sendRuntime({
      action: 'SAF_PLUS_CHECKOUT_PAGE_READY',
      href: window.location.href,
      readyState: document.readyState,
      evidence
    })).then((result) => {
      if (result?.owned) window.__SAF_PLUS_CHECKOUT_OWNED__ = true;
      console.info(`[SAF] Plus checkout page verification=${String(result?.code || 'unavailable').slice(0, 64)}`);
    }).finally(() => { checkoutEvidenceTask = null; });
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window || !event.data || event.data.source !== 'SAF_PLUS_CHECKOUT_MAIN') return;
    const runId = String(event.data.runId || '');
    if (runId === activeRunId && ['CHECKOUT_REQUEST_STARTED', 'CHECKOUT_RESPONSE', 'SEND_FAILED'].includes(event.data.event)) {
      checkoutRequestStarted = true;
      if (event.data.event === 'CHECKOUT_REQUEST_STARTED') console.info('[SAF] Plus checkout request started; offer retries stopped');
    }
    const key = `${runId}:${event.data.event || ''}`;
    const waiter = mainEvents.get(key);
    if (waiter) waiter({ ok: event.data.event !== 'HOOK_ERROR', ...event.data.payload, event: event.data.event });

    if (runId && activeRunId === runId && [
      'CHECKOUT_RESPONSE',
      'SEND_FAILED',
      'HOOK_ERROR'
    ].includes(event.data.event)) {
      sendRuntime({
        action: 'SAF_PLUS_CHECKOUT_EVENT',
        event: event.data.event,
        runId,
        payload: event.data.payload || {}
      });
    }
  });

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.action === 'SAF_GRADED_SHOW_DONE') {
      sendResponse({ ok: showGradedDone(message.identifier) });
      return false;
    }
    if (message?.action === 'SAF_GRADED_CLEAR_DONE') {
      document.getElementById('saf-graded-done')?.remove();
      sendResponse({ ok: true });
      return false;
    }
    if (message?.action === 'SAF_GRADED_WAIT_OFFER') {
      sendResponse(startGradedOffer(message));
      return false;
    }
    if (message?.action === 'SAF_GRADED_WAIT_BACK') {
      sendResponse(startGradedBack(message));
      return false;
    }
    if (message?.action === 'SAF_GRADED_CLEANUP') {
      gradedGeneration += 1;
      gradedOfferTask = null;
      gradedBackTask = null;
      sendResponse({ ok: true });
      return false;
    }
    if (message?.action === 'SAF_PLUS_CHECKOUT_PING') {
      sendResponse({ ok: true, href: window.location.href });
      return false;
    }
    if (message?.action === 'SAF_PLUS_CHECKOUT_BEGIN') {
      begin(message).then(sendResponse).catch((error) => sendResponse({
        ok: false,
        code: 'ui_trigger_failed',
        error: safeMessage(error) || 'Verified Plus UI trigger failed.'
      }));
      return true;
    }
    if (message?.action === 'SAF_PLUS_CHECKOUT_CLEANUP') {
      if (!message.runId || message.runId === activeRunId) {
        emitMain('CLEANUP_HOOK', message.runId || activeRunId);
        activeRunId = '';
        clearInterval(offerHeartbeat);
        offerHeartbeat = null;
      }
      sendResponse({ ok: true });
      return false;
    }
    if (message?.action === 'SAF_PLUS_CHECKOUT_MARK_OWNED') {
      if (
        !message.runId
        || message.runId === activeRunId
        || Boolean(shared.parseCheckoutCandidate(window.location.href))
      ) {
        window.__SAF_PLUS_CHECKOUT_OWNED__ = true;
        reportCheckoutPage();
      }
      sendResponse({ ok: true });
      return false;
    }
    return false;
  });

  if (shared.isPlusPromoRoute(window.location.href)) {
    setTimeout(() => {
      console.info('[SAF] Plus checkout promo page requesting resume');
      sendRuntime({
        action: 'SAF_PLUS_CHECKOUT_RESUME_PROMO'
      }).then((result) => {
        console.info(`[SAF] Plus checkout promo resume response=${String(result?.code || (result?.ok ? 'ok' : 'no_response')).slice(0, 64)}`);
      });
    }, 0);
  }

  if (shared.parseCheckoutCandidate(window.location.href)) {
    reportCheckoutPage();
  }

  if (isGradedPricingUrl() || gradedCheckoutId()) {
    setTimeout(() => sendRuntime({ action: 'SAF_GRADED_PAGE_READY' }), 0);
  }
  if (gradedCheckoutId()) {
    sendRuntime({ action: 'SAF_GRADED_GET_DONE' }).then(result => {
      if (result?.ok && result.identifier) showGradedDone(result.identifier);
    });
  }

  if (globalThis.__SAF_ENABLE_TEST_HOOKS__) {
    globalThis.__SAF_PLUS_CHECKOUT_CONTENT_TEST_HOOKS__ = {
      begin,
      runVerifiedPlusUi,
      activatePromoOffer,
      runStepDefinition,
      waitForSelector,
      waitForStableSelector,
      waitForStableFinder,
      findPromoOffer,
      startGradedOffer,
      startGradedBack,
      gradedCheckoutId,
      isGradedPricingUrl,
      scoreUpgradeAction,
      scorePlusAction,
      isPromoEntryAction,
      collectCheckoutEvidence
    };
  }
})();
