(() => {
  'use strict';
  // Retain message/storage names for existing Digit9 entry points; no scoring.
  const STORAGE_KEY = '_safGradedCheckoutWorkflow';
  const DONE_KEY_PREFIX = '_safGradedDone_';
  const ALARM_NAME = 'saf-checkout-six-tabs';
  const PRICING_URL = 'https://chatgpt.com/?promo_campaign=plus-1-month-free#pricing';
  const TARGET_COUNT = 5;
  const STEP_TIMEOUT_MS = 60000;
  const RETRY_DELAY_MS = 5000;
  const PAGE_RETRY_DELAY_MS = 20000;
  const POLL_MS = 2000;
  const PAGE_FILES = ['plus-checkout-shared.js', 'plus-checkout-content.js'];
  const PRE_DISPATCH_ERRORS = new Set([
    'click_target_changed', 'click_target_unavailable',
    'click_target_obscured', 'click_target_not_focusable'
  ]);
  function isPricingUrl(value) {
    try {
      const url = new URL(String(value || ''));
      return url.protocol === 'https:' && url.hostname === 'chatgpt.com'
        && !url.username && !url.password && !url.port && url.pathname === '/'
        && url.searchParams.get('promo_campaign') === 'plus-1-month-free'
        && /^#pricing(?:$|[?&])/i.test(url.hash);
    } catch (_) { return false; }
  }
  function checkoutIdentity(value) {
    try {
      const url = new URL(String(value || ''));
      if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
      const oaics = url.hostname === 'chatgpt.com'
        && url.pathname.match(/^\/checkout\/openai_llc\/oaics_([0-9a-f]{32})\/?$/i);
      if (oaics) return { identifier: oaics[1].toLowerCase(), url: url.href };
      if (!['chatgpt.com', 'checkout.stripe.com', 'pay.openai.com'].includes(url.hostname)) return null;
      const hosted = globalThis.__SAF_PLUS_CHECKOUT_SHARED__?.parseCheckoutCandidate(url.href);
      return hosted ? { identifier: hosted.sessionId, url: url.href } : null;
    } catch (_) { return null; }
  }
  function isCsLiveCheckout(checkout) {
    return Boolean(checkout && /^cs_live_[A-Za-z0-9_-]+$/.test(String(checkout.identifier || '')));
  }
  // Runs in the extension's isolated world. Only the supplied summary error
  // permits a click; never target a payment form's submit button.
  function inspectCheckoutSummary(expectedUrl, runId, allowClick, deadline) {
    if (location.href !== expectedUrl || document.readyState !== 'complete') return { state: 'page_changed' };
    if (Date.now() > deadline) return { state: 'inspection_expired' };
    if (globalThis.__stripeAutoFillRunning) return { state: 'other_workflow_running' };
    const normalize = value => String(value || '').replace(/\s+/g, ' ').trim();
    const visible = element => {
      const style = getComputedStyle(element), rect = element.getBoundingClientRect();
      return element.isConnected && rect.width > 0 && rect.height > 0
        && style.display !== 'none' && style.visibility === 'visible' && Number(style.opacity) !== 0;
    };
    const cards = Array.from(document.querySelectorAll(
      '[data-testid="checkout-summary-column"] [data-checkout-part="summary-card"]'));
    const alerts = cards.flatMap(card => Array.from(card.querySelectorAll('[role="alert"]')))
      .filter(visible);
    const matches = alerts.filter(alert => normalize(alert.textContent)
      === 'ไม่สามารถดำเนินการชำระเงินให้เสร็จสิ้นได้ โปรดลองอีกครั้ง');
    const previous = globalThis.__safCheckoutSummaryRetry;
    if (!alerts.length) {
      // A vanished alert can be an intermediate loading state, not completion.
      if (previous?.runId === runId && Date.now() - previous.at < 5000) return { state: 'retry_pending' };
      globalThis.__safCheckoutSummaryRetry = null;
      return { state: cards.length ? 'ready' : 'summary_not_ready' };
    }
    if (matches.length !== 1 || alerts.length !== 1) return { state: 'summary_error_unrecognized' };
    const alert = matches[0], container = alert.parentElement;
    const buttons = Array.from(container?.querySelectorAll('button[type="button"]') || [])
      .filter(button => visible(button) && normalize(button.textContent) === 'ลองใหม่');
    if (buttons.length !== 1) return { state: 'retry_target_unavailable' };
    const button = buttons[0];
    if (previous?.runId === runId && previous.button === button && previous.alert === alert) {
      return { state: 'retry_pending' }; // Also covers a lost executeScript response.
    }
    if (!allowClick) return { state: 'retry_pending' };
    if (button.disabled || button.getAttribute('aria-disabled') === 'true'
      || button.getAttribute('aria-busy') === 'true' || button.closest('[inert], [aria-disabled="true"]')) {
      return { state: 'retry_target_unavailable' };
    }
    button.scrollIntoView({ block: 'center', inline: 'nearest' });
    const rect = button.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    if (hit !== button && !button.contains(hit)) return { state: 'retry_target_obscured' };
    // Save before dispatch so concurrent wakeups cannot click the same render twice.
    globalThis.__safCheckoutSummaryRetry = { runId, button, alert, at: Date.now() };
    button.click();
    return { state: 'retry_dispatched' };
  }
  function create(deps) {
    const storage = chrome.storage.session;
    let serial = Promise.resolve(), startInFlight = false, cancelRequested = false, timer = null;
    let ownedTabs = new Set();
    function queue(task) {
      const next = serial.catch(() => {}).then(task);
      serial = next.catch(() => {});
      return next;
    }
    async function read() {
      const run = (await storage.get(STORAGE_KEY))[STORAGE_KEY] || null;
      if (run) ownedTabs = new Set([run.tabId, run.rootTabId, ...(run.completed || []).map(item => item.tabId)]);
      return run;
    }
    async function save(run) {
      if (cancelRequested) throw new Error('cancelled');
      await storage.set({ [STORAGE_KEY]: { ...run, updatedAt: Date.now() } });
      ownedTabs = new Set([run.tabId, run.rootTabId, ...(run.completed || []).map(item => item.tabId)]);
    }
    async function active(run) {
      return !cancelRequested && (await read())?.id === run.id && !cancelRequested;
    }
    async function ownsTab(run, tabId) {
      if ([run.tabId, run.rootTabId, ...(run.completed || []).map(item => item.tabId)].includes(tabId)) return true;
      if (!run.pendingMarker) return false;
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      return Boolean(tab && (tab.url === run.pendingMarker || tab.pendingUrl === run.pendingMarker));
    }
    async function report(run, text, type = 'running') {
      try { await deps.report(text, type, { source: 'checkout-batch', tabId: run.tabId, sessionId: run.id }); } catch (_) {}
    }
    async function bounded(task) {
      let timeout;
      try {
        return await Promise.race([Promise.resolve().then(task), new Promise((_, reject) => {
          timeout = setTimeout(() => reject(new Error('page_operation_timeout')), 10000);
        })]);
      } finally { clearTimeout(timeout); }
    }
    async function tell(tabId, message) {
      try { return await bounded(() => chrome.tabs.sendMessage(tabId, message)); } catch (_) { return null; }
    }
    function wake(delay = POLL_MS) {
      clearTimeout(timer);
      timer = setTimeout(() => resume().catch(() => {}), delay);
      timer?.unref?.();
    }
    async function ensureAlarm() {
      // Recreate a missing alarm on worker startup (Chrome alarms documentation).
      if (chrome.alarms?.create && !(await chrome.alarms.get(ALARM_NAME))) {
        await chrome.alarms.create(ALARM_NAME, { delayInMinutes: 1, periodInMinutes: 1 });
      }
    }
    async function stop(run, text, type = 'done') {
      if ((await read())?.id !== run.id) return;
      clearTimeout(timer);
      timer = null;
      await storage.remove(STORAGE_KEY);
      await chrome.alarms?.clear(ALARM_NAME);
      ownedTabs.clear();
      await tell(run.tabId, { action: 'SAF_GRADED_CLEANUP', runId: run.id });
      await report(run, text, type);
      // A persisted handoff already has a reserved or created ledger entry.
      // Keep that replay fence and release cancellation only after teardown.
      if (run.handoff && cancelRequested) cancelRequested = false;
    }
    async function retry(run, reason) {
      if (run.state === 'HANDOFF_PENDING') return { ok: false, code: 'handoff_unconfirmed' };
      if (!(await active(run))) return { ok: false, code: 'cancelled' };
      run.state = 'RETRY';
      run.retryAt = Date.now() + PAGE_RETRY_DELAY_MS;
      await save(run);
      await tell(run.tabId, { action: 'SAF_GRADED_CLEANUP', runId: run.id });
      await report(run, 'Tab ' + (run.completed.length + 1) + '/' + TARGET_COUNT + ': ' + String(reason).slice(0, 160)
        + '; sẽ thử lại trên tab này.');
      wake(PAGE_RETRY_DELAY_MS);
      return { ok: true, code: 'retry_scheduled' };
    }
    async function closeProfileForCsLive(run, tab, checkout) {
      if (!(await active(run)) || !isCsLiveCheckout(checkout)) return { ok: false, code: 'cancelled' };
      Object.assign(run, { state: 'CLOSE_PROFILE_CSLIVE', retryAt: Date.now() + RETRY_DELAY_MS });
      await save(run);
      let result;
      try { result = await deps.closeProfile?.(run, tab, checkout); }
      catch (error) { result = { ok: false, error: error?.message || String(error) }; }
      if (!result?.ok) {
        await report(run, 'Đã gặp checkout cs_live nhưng chưa đóng được profile; đang thử lại.', 'error');
        wake(RETRY_DELAY_MS);
        return { ok: true, code: 'cslive_close_retry' };
      }
      await stop(run, 'Checkout cs_live đã được phát hiện; đã dừng luồng và lên lịch đóng profile.', 'done');
      return { ok: true, code: 'cslive_profile_close_scheduled' };
    }
    async function startMultiF8AfterBatch(run) {
      if (!(await active(run))) return { ok: false, code: 'cancelled' };
      const tabs = await chrome.tabs.query({});
      pruneCompleted(run, tabs);
      const incomplete = run.completed.find(item => {
        const tab = tabs.find(candidate => candidate.id === item.tabId);
        return !tab || tab.status !== 'complete' || tab.pendingUrl
          || checkoutIdentity(tab.url)?.identifier !== item.identifier;
      });
      if (run.completed.length < TARGET_COUNT || incomplete) {
        Object.assign(run, { state: 'CREATE_TAB', retryAt: 0, multiF8HandoffAt: 0 });
        await save(run);
        return nextTab(run);
      }
      const anchorId = run.completed[0]?.tabId || run.tabId;
      const anchor = tabs.find(tab => tab.id === anchorId) || await chrome.tabs.get(anchorId).catch(() => null);
      if (!anchor) {
        Object.assign(run, { state: 'CREATE_TAB', retryAt: 0, multiF8HandoffAt: 0 });
        await save(run);
        return nextTab(run);
      }
      let result;
      try {
        result = await deps.startMultiTab(anchor);
      } catch (error) {
        result = { ok: false, error: error?.message || String(error) };
      }
      if (!(await active(run))) return { ok: false, code: 'cancelled' };
      if (result?.ok) {
        await stop(run, 'Đã mở đủ ' + TARGET_COUNT + ' tab checkout; đã tự động kích hoạt Ctrl+Shift+5.', 'done');
        return { ok: true, code: 'batch_complete', completedCount: TARGET_COUNT,
          multiF8Code: result.code || 'started' };
      }
      run.state = 'START_MULTI_F8';
      run.retryAt = Date.now() + RETRY_DELAY_MS;
      run.multiF8LastError = String(result?.error || result?.code || 'Không khởi động được Ctrl+Shift+5').slice(0, 160);
      await save(run);
      await report(run, 'Đã đủ ' + TARGET_COUNT + ' tab nhưng chưa kích hoạt được Ctrl+Shift+5: '
        + run.multiF8LastError + '; sẽ thử lại.', 'error');
      wake(RETRY_DELAY_MS);
      return { ok: true, code: 'multi_f8_retry_scheduled' };
    }
    async function beginAttempt(run, guard) {
      if (!(await active(run))) return { ok: false, code: 'cancelled' };
      const current = await chrome.tabs.get(run.tabId);
      if (guard && (!await guard() || await deps.otherWorkflowActive(current))) return { ok: false };
      if (!guard && await deps.otherWorkflowActive(current)) return retry(run, 'Một quy trình khác đang dùng tab');
      if (!(await active(run))) return { ok: false, code: 'cancelled' };
      await tell(run.tabId, { action: 'SAF_GRADED_CLEANUP', runId: run.id });
      if (!(await active(run))) return { ok: false, code: 'cancelled' };
      if (guard && !await guard()) return { ok: false };
      Object.assign(run, { state: guard ? 'HANDOFF_PENDING' : 'WAIT_OFFER', attempt: (run.attempt || 0) + 1,
        attemptId: crypto.randomUUID(), stepStartedAt: Date.now(), retryAt: 0 });
      await save(run);
      await storage.remove(DONE_KEY_PREFIX + run.tabId);
      await report(run, 'Đang mở checkout ' + (run.completed.length + 1) + '/' + TARGET_COUNT + ', lần thử ' + run.attempt + '.');
      try {
        if (!(await active(run))) return { ok: false, code: 'cancelled' };
        if (guard && !await guard()) return { ok: false };
        await chrome.tabs.update(run.tabId, { url: PRICING_URL });
        if (guard) {
          if (!await active(run)) return { ok: false };
          run.state = 'WAIT_OFFER';
          await save(run);
        }
        wake();
        return { ok: true, code: 'waiting_offer' };
      } catch (error) { return guard ? { ok: false } : retry(run, error?.message || 'Không mở được pricing'); }
    }
    function pruneCompleted(run, tabs) {
      // Loading, pending navigation and URL changes do not free a physical slot.
      // Only an authoritative tab inventory (or onRemoved) can release it.
      const present = new Set(tabs.map(tab => tab.id)), seen = new Set();
      run.completed = run.completed.filter(item => {
        if (!present.has(item.tabId) || seen.has(item.tabId)) return false;
        seen.add(item.tabId);
        return true;
      });
    }
    async function nextTab(run) {
      if (!(await active(run))) return { ok: false, code: 'cancelled' };
      if (Date.now() < (run.retryAt || 0)) { wake(); return { ok: true, code: 'waiting_tab_retry' }; }
      try {
        const tabs = await chrome.tabs.query({});
        pruneCompleted(run, tabs);
        const reserved = run.pendingMarker
          ? tabs.filter(tab => tab.url === run.pendingMarker || tab.pendingUrl === run.pendingMarker) : [];
        if (reserved.length > 1) throw new Error('Có nhiều tab trùng reservation');
        const unfinished = !reserved.length && run.completed.find(item => {
          const tab = tabs.find(candidate => candidate.id === item.tabId);
          return tab.status !== 'complete' || tab.pendingUrl
            || checkoutIdentity(tab.url)?.identifier !== item.identifier;
        });
        if (unfinished) {
          // Repair this existing slot instead of allocating a seventh tab.
          const next = { ...run, tabId: unfinished.tabId, state: 'WAIT_CHECKOUT',
            completed: run.completed.filter(item => item.tabId !== unfinished.tabId),
            pendingMarker: '', retryAt: 0, attemptId: crypto.randomUUID(), stepStartedAt: Date.now() };
          await save(next);
          wake();
          return { ok: true, code: 'rechecking_existing_tab' };
        }
        if (!reserved.length && run.completed.length >= TARGET_COUNT) {
          Object.assign(run, { state: 'START_MULTI_F8', retryAt: 0,
            multiF8HandoffAt: run.multiF8HandoffAt || Date.now() });
          await save(run);
          return startMultiF8AfterBatch(run);
        }
        const existing = !reserved.length && tabs.find(tab => tab.windowId === run.windowId
          && !run.completed.some(item => item.tabId === tab.id) && checkoutIdentity(tab.url));
        if (existing) {
          // Reuse an existing checkout, including one opened by the page itself.
          const next = { ...run, tabId: existing.id, state: 'WAIT_CHECKOUT', pendingMarker: '',
            retryAt: 0, attempt: 0, attemptId: crypto.randomUUID(), stepStartedAt: Date.now() };
          await save(next);
          wake();
          return { ok: true, code: 'rechecking_existing_tab' };
        }
        // Reserve a unique blank URL before create(). A lost response or worker
        // restart adopts this tab instead of creating a duplicate.
        if (!run.pendingMarker) {
          run.pendingMarker = 'about:blank#saf-checkout-batch-' + crypto.randomUUID();
          await save(run);
        }
        if (!(await active(run))) return { ok: false, code: 'cancelled' };
        const created = reserved[0] || await chrome.tabs.create({ url: run.pendingMarker, active: true,
          ...(Number.isInteger(run.windowId) ? { windowId: run.windowId } : {}) });
        if (!Number.isInteger(created?.id)) throw new Error('Không tạo được tab mới');
        if (!(await active(run))) return { ok: false, code: 'cancelled' };
        const next = { ...run, tabId: created.id, state: 'RETRY', pendingMarker: '',
          retryAt: 0, attempt: 0, stepStartedAt: Date.now() };
        await save(next);
        return beginAttempt(next);
      } catch (error) {
        if (!(await active(run))) return { ok: false, code: 'cancelled' };
        run.retryAt = Date.now() + RETRY_DELAY_MS;
        await save(run);
        await report(run, 'Chưa mở được tab tiếp theo: ' + String(error?.message || error).slice(0, 140) + '; đang thử lại.');
        wake(RETRY_DELAY_MS);
        return { ok: true, code: 'tab_retry_scheduled' };
      }
    }
    async function complete(run, tab, checkout) {
      if (!(await active(run))) return { ok: false, code: 'cancelled' };
      if (!run.completed.some(item => item.tabId === tab.id)) {
        run.completed.push({ tabId: tab.id, identifier: checkout.identifier, url: checkout.url });
      }
      Object.assign(run, { state: 'CREATE_TAB', pendingMarker: '', retryAt: 0 });
      await save(run);
      await storage.set({ [DONE_KEY_PREFIX + tab.id]: { identifier: checkout.identifier, batchId: run.id } });
      await tell(tab.id, { action: 'SAF_GRADED_CLEANUP', runId: run.id });
      await tell(tab.id, { action: 'SAF_GRADED_SHOW_DONE', identifier: checkout.identifier });
      await report(run, 'Đã tải xong checkout ' + run.completed.length + '/' + TARGET_COUNT + '.');
      if (!(await active(run))) return { ok: false, code: 'cancelled' };
      return nextTab(run);
    }
    async function checkLoadedPage(run, tab, checkout) {
      let state = 'inspection_unavailable';
      try {
        const results = await bounded(() => chrome.scripting.executeScript({
          target: { tabId: tab.id }, func: inspectCheckoutSummary,
          args: [tab.url, run.id, run.state !== 'RETRY', Date.now() + 10000]
        }));
        state = results?.find(result => result.frameId === 0)?.result?.state || state;
      } catch (_) {}
      if (!(await active(run))) return { ok: false, code: 'cancelled' };
      // Re-read after DOM inspection/click: the tab may already have navigated.
      const current = await chrome.tabs.get(tab.id);
      if (current.url === tab.url && current.status === 'complete' && !current.pendingUrl) {
        if (checkout && state === 'ready') return complete(run, current, checkout);
        // Pricing can render the checkout error without changing its URL.
        // Clearing that error still does not establish a checkout identity.
        if (!checkout && run.state !== 'WAIT_SUMMARY_RETRY'
          && (state === 'ready' || state === 'summary_not_ready')) return null;
      }
      // The existing guarded offer finder can still recover a missing pricing
      // probe. A checkout must always pass inspection before being counted.
      if (!checkout && state === 'inspection_unavailable' && run.state !== 'WAIT_SUMMARY_RETRY') return null;
      if (state === 'other_workflow_running') {
        wake(RETRY_DELAY_MS);
        return { ok: true, code: state };
      }
      if (run.state === 'RETRY') {
        if (Date.now() >= run.retryAt) return beginAttempt(run);
        wake(RETRY_DELAY_MS);
        return { ok: true, code: 'waiting_retry' };
      }
      if (run.state !== 'WAIT_SUMMARY_RETRY') {
        Object.assign(run, { state: 'WAIT_SUMMARY_RETRY', stepStartedAt: Date.now() });
        await save(run);
        await tell(run.tabId, { action: 'SAF_GRADED_CLEANUP', runId: run.id });
        await report(run, state === 'retry_dispatched'
          ? 'Checkout báo lỗi tải; đã bấm ลองใหม่ và đang chờ trên tab này.'
          : 'Đang chờ checkout tải lại trên tab này: ' + state + '.');
      }
      if (Date.now() - run.stepStartedAt >= STEP_TIMEOUT_MS) return retry(run, 'Checkout chưa khôi phục sau khi tải lại');
      wake(RETRY_DELAY_MS);
      return { ok: true, code: state };
    }
    async function waitOffer(run, tab) {
      const message = { action: 'SAF_GRADED_WAIT_OFFER', runId: run.id, attemptId: run.attemptId };
      let response = await tell(tab.id, message);
      if (!(await active(run))) return { ok: false, code: 'cancelled' };
      if (!response && tab.status === 'complete') {
        try { await bounded(() => chrome.scripting.executeScript({ target: { tabId: tab.id }, files: PAGE_FILES })); }
        catch (error) { return retry(run, error?.message || 'Không nạp được chức năng mở checkout'); }
        if (!(await active(run))) return { ok: false, code: 'cancelled' };
        const current = await chrome.tabs.get(tab.id);
        if (!isPricingUrl(current.url)) { wake(); return { ok: true, code: 'page_changed' }; }
        response = await tell(tab.id, message);
      }
      if (response && !response.ok && !['pricing_not_ready', 'checkout_changed'].includes(response.code)) {
        return retry(run, response.error || response.code || 'Không mở được checkout');
      }
      wake();
      return { ok: true, code: 'waiting_offer' };
    }
    async function pump(run) {
      if (run.state === 'HANDOFF_PENDING') return { ok: false, code: 'handoff_unconfirmed' };
      if (!(await active(run))) {
        if (cancelRequested) await stop(run, 'Đã dừng mở các tab checkout.');
        return { ok: false, code: 'cancelled' };
      }
      if (run.version === 2 && run.state === 'CREATE_TAB') {
        return nextTab(run);
      }
      if (run.version === 2 && run.state === 'START_MULTI_F8') {
        if (Date.now() < (run.retryAt || 0)) { wake(RETRY_DELAY_MS); return { ok: true, code: 'waiting_multi_f8_retry' }; }
        return startMultiF8AfterBatch(run);
      }
      let tab;
      try { tab = await chrome.tabs.get(run.tabId); }
      catch (_) { await stop(run, 'Tab đang xử lý đã đóng; đã dừng mở checkout.'); return { ok: false, code: 'tab_closed' }; }
      if (run.version !== 2) {
        // Resume an old search without consulting any grade or score.
        run = { id: run.id, version: 2, rootTabId: run.tabId, tabId: run.tabId, windowId: tab.windowId,
          completed: [], state: 'WAIT_CHECKOUT', attempt: 0, attemptId: crypto.randomUUID(),
          stepStartedAt: Date.now(), retryAt: 0, pendingMarker: '' };
        await save(run);
      }
      const checkout = checkoutIdentity(tab.url);
      if (isCsLiveCheckout(checkout)) return closeProfileForCsLive(run, tab, checkout);
      if ((checkout || isPricingUrl(tab.url)) && tab.status === 'complete' && !tab.pendingUrl) {
        const result = await checkLoadedPage(run, tab, checkout);
        if (result) return result;
      }
      if (run.state === 'RETRY') {
        if (checkout && tab.status === 'loading' && Date.now() - run.stepStartedAt < STEP_TIMEOUT_MS) {
          wake(); return { ok: true, code: 'waiting_checkout_load' };
        }
        if (Date.now() >= run.retryAt) return beginAttempt(run);
        wake(); return { ok: true, code: 'waiting_retry' };
      }
      if (Date.now() - run.stepStartedAt >= STEP_TIMEOUT_MS) return retry(run, 'Hết thời gian chờ checkout');
      if (run.state === 'WAIT_OFFER' && isPricingUrl(tab.url) && tab.status === 'complete') return waitOffer(run, tab);
      wake();
      return { ok: true, code: run.state === 'WAIT_CHECKOUT' ? 'waiting_checkout' : 'waiting_page_load' };
    }
    async function resume() {
      return queue(async () => {
        const run = await read();
        if (!run) { clearTimeout(timer); await chrome.alarms?.clear(ALARM_NAME); return; }
        await ensureAlarm();
        return pump(run);
      });
    }
    async function start(tab, options = {}) {
      if (!storage) return { ok: false, code: 'session_storage_unavailable' };
      if (options.handoff && cancelRequested) return { ok: false, code: 'handoff_unconfirmed' };
      if (startInFlight) return { ok: true, code: 'already_starting' };
      startInFlight = true;
      try {
        return await queue(async () => {
          const existing = await read();
          const owner = options.handoff;
          const unknown = { ok: false, code: 'handoff_unconfirmed' };
          const valid = async () => !cancelRequested && await options.current()
            && !cancelRequested && Date.now() < owner.expiresAt;
          const key = owner && 'graded_receipt_v1_' + owner.jobId;
          if (owner) {
            const previous = (await options.ledger.get(key))[key];
            if (!await valid()) return unknown;
            if (previous !== undefined) {
              if (existing?.state === 'HANDOFF_PENDING' || previous?.state !== 'created' || !previous.runId || !existing ||
                  existing.id !== previous.runId || existing.rootTabId !== owner.tabId ||
                  JSON.stringify(existing.handoff) !== JSON.stringify(owner) ||
                  JSON.stringify(previous.owner) !== JSON.stringify(owner)) return unknown;
              return { ok: true, code: 'same_run', runId: existing.id, owner };
            }
            if (existing || options.queryOnly) return unknown;
          }
          if (existing) {
            await pump(existing);
            return { ok: true, code: 'already_running', runId: existing.id };
          }
          const target = await deps.getTab(tab);
          if (!Number.isInteger(target?.id)) return { ok: false, code: 'tab_missing' };
          const current = await chrome.tabs.get(target.id);
          if (await deps.otherWorkflowActive(current)) return { ok: false, code: 'other_workflow_running',
            error: 'Quy trình Ctrl+Shift+8 đang chạy trong tab này.' };
          if (owner && cancelRequested) return unknown;
          cancelRequested = false;
          const run = { id: 'checkout-batch-' + crypto.randomUUID(), version: 2, rootTabId: current.id,
            tabId: current.id, windowId: current.windowId, state: 'WAIT_CHECKOUT', completed: [], attempt: 0,
            retryAt: 0, pendingMarker: '', source: String(options.source || 'shortcut'),
            startedAt: Date.now(), stepStartedAt: Date.now() };
          if (owner) {
            if (current.id !== owner.tabId || !await valid()) return unknown;
            run.handoff = owner;
            run.state = 'HANDOFF_PENDING';
            await options.ledger.set({ [key]: { state: 'reserved', owner, runId: run.id } });
            if (!await valid()) return unknown;
            await save(run);
            if (!await valid()) return unknown;
            // A pending run is inert on restart. No replay after ambiguous persistence.
            await options.ledger.set({ [key]: { state: 'created', owner, runId: run.id } });
            if (!await valid()) return unknown;
            const result = await beginAttempt(run, valid);
            if (result?.code !== 'waiting_offer') return unknown;
            await ensureAlarm();
            return { ok: true, code: 'created', runId: run.id, owner };
          }
          await save(run);
          await ensureAlarm();
          if (checkoutIdentity(current.url)) await pump(run);
          else await beginAttempt(run);
          return { ok: true, code: 'started', runId: run.id };
        });
      } finally { startInFlight = false; }
    }
    async function handleMessage(message, sender = {}) {
      if (message.action === 'SAF_GRADED_CANCEL') {
        if (!Number.isInteger(message.targetTabId) || ownedTabs.has(message.targetTabId)) cancelRequested = true;
        else {
          const pending = await read();
          if (pending && await ownsTab(pending, message.targetTabId)) cancelRequested = true;
        }
      }
      return queue(async () => {
        if (message.action === 'SAF_GRADED_GET_DONE') {
          if (sender.id !== chrome.runtime.id || !Number.isInteger(sender.tab?.id)
            || (Number.isInteger(sender.frameId) && sender.frameId !== 0)) return { ok: false, code: 'sender_rejected' };
          const done = (await storage.get(DONE_KEY_PREFIX + sender.tab.id))[DONE_KEY_PREFIX + sender.tab.id];
          const tab = await chrome.tabs.get(sender.tab.id).catch(() => null);
          return { ok: true, identifier: done && checkoutIdentity(tab?.url)?.identifier === done.identifier ? done.identifier : null };
        }
        const run = await read();
        if (!run) return { ok: false, code: 'no_active_workflow' };
        if (message.action === 'SAF_GRADED_CANCEL') {
          if (Number.isInteger(message.targetTabId) && !(await ownsTab(run, message.targetTabId))) return { ok: false, code: 'wrong_tab' };
          await stop(run, 'Đã dừng mở các tab checkout.');
          return { ok: true, code: 'cancelled' };
        }
        if (sender.id !== chrome.runtime.id || sender.tab?.id !== run.tabId
          || (Number.isInteger(sender.frameId) && sender.frameId !== 0)
          || (message.runId && message.runId !== run.id)) return { ok: false, code: 'sender_rejected' };
        if (message.action === 'SAF_GRADED_PAGE_READY') return pump(run);
        if (message.attemptId !== run.attemptId) return { ok: false, code: 'workflow_changed' };
        if (message.action === 'SAF_GRADED_CONTENT_ERROR') return retry(run, message.error || 'Lỗi mở checkout');
        if (message.action !== 'SAF_GRADED_OFFER_CLICK') return { ok: false, code: 'unsupported_message' };
        const tab = await chrome.tabs.get(run.tabId);
        if (run.state !== 'WAIT_OFFER' || !isPricingUrl(tab.url) || tab.status !== 'complete'
          || !(await active(run))) return { ok: false, code: 'workflow_changed' };
        run.state = 'WAIT_CHECKOUT';
        run.stepStartedAt = Date.now();
        await save(run);
        let result;
        try { result = await bounded(() => deps.clickOffer(run, message, sender)); }
        catch (_) { result = { ok: false, code: 'trusted_click_failed' }; }
        if (!(await active(run))) return { ok: false, code: 'cancelled' };
        if (!result?.ok && PRE_DISPATCH_ERRORS.has(result?.code)) {
          run.state = 'WAIT_OFFER';
          await save(run);
          wake();
          return result;
        }
        wake();
        return { ok: true, code: result?.ok ? 'clicked' : 'click_outcome_unknown' };
      });
    }
    async function handleTabRemoved(tabId) {
      return queue(async () => {
        await storage.remove(DONE_KEY_PREFIX + tabId);
        const run = await read();
        if (!run) return;
        if (run.tabId === tabId && run.state !== 'CREATE_TAB') {
          cancelRequested = true;
          return stop(run, 'Tab đang xử lý đã đóng; đã dừng mở checkout.');
        }
        if ((run.completed || []).some(item => item.tabId === tabId)) {
          run.completed = run.completed.filter(item => item.tabId !== tabId);
          await save(run);
          wake();
        }
      });
    }
    async function handleNavigationError(details) {
      return queue(async () => {
        const run = await read();
        if (!run || run.tabId !== details.tabId || details.frameId !== 0 || run.state === 'CREATE_TAB') return;
        if (details.timeStamp && details.timeStamp < run.stepStartedAt) return;
        return retry(run, 'Trang tải lỗi: ' + (details.error || 'navigation_error'));
      });
    }
    return Object.freeze({ start, handleMessage, getActive: read, resume,
      handleTabUpdated: () => resume(), handleTabRemoved, handleNavigationError,
      handleAlarm: alarm => alarm.name === ALARM_NAME ? resume() : Promise.resolve() });
  }
  globalThis.__SAF_GRADED_CHECKOUT_FACTORY__ = Object.freeze({
    create, isPricingUrl, checkoutIdentity, isCsLiveCheckout,
    STORAGE_KEY, ALARM_NAME, STEP_TIMEOUT_MS, RETRY_DELAY_MS, PAGE_RETRY_DELAY_MS, TARGET_COUNT
  });
})();
