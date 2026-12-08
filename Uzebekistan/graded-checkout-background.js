(() => {
  'use strict';
  // Retain message/storage names for existing Digit9 entry points; no scoring.
  const STORAGE_KEY = '_safGradedCheckoutWorkflow';
  const DONE_KEY_PREFIX = '_safGradedDone_';
  const ALARM_NAME = 'saf-checkout-six-tabs';
  const PRICING_URL = 'https://chatgpt.com/#pricing';
  const TARGET_COUNT = 6;
  const STEP_TIMEOUT_MS = 60000;
  const RETRY_DELAY_MS = 5000;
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
    }
    async function retry(run, reason) {
      if (!(await active(run))) return { ok: false, code: 'cancelled' };
      run.state = 'RETRY';
      run.retryAt = Date.now() + RETRY_DELAY_MS;
      await save(run);
      await tell(run.tabId, { action: 'SAF_GRADED_CLEANUP', runId: run.id });
      await report(run, 'Tab ' + (run.completed.length + 1) + '/6: ' + String(reason).slice(0, 160)
        + '; sẽ thử lại trên tab này.');
      wake(RETRY_DELAY_MS);
      return { ok: true, code: 'retry_scheduled' };
    }
    async function beginAttempt(run) {
      if (!(await active(run))) return { ok: false, code: 'cancelled' };
      const current = await chrome.tabs.get(run.tabId);
      if (await deps.otherWorkflowActive(current)) return retry(run, 'Một quy trình khác đang dùng tab');
      if (!(await active(run))) return { ok: false, code: 'cancelled' };
      await tell(run.tabId, { action: 'SAF_GRADED_CLEANUP', runId: run.id });
      if (!(await active(run))) return { ok: false, code: 'cancelled' };
      Object.assign(run, { state: 'WAIT_OFFER', attempt: (run.attempt || 0) + 1,
        attemptId: crypto.randomUUID(), stepStartedAt: Date.now(), retryAt: 0 });
      await save(run);
      await storage.remove(DONE_KEY_PREFIX + run.tabId);
      await report(run, 'Đang mở checkout ' + (run.completed.length + 1) + '/6, lần thử ' + run.attempt + '.');
      try {
        if (!(await active(run))) return { ok: false, code: 'cancelled' };
        await chrome.tabs.update(run.tabId, { url: PRICING_URL });
        wake();
        return { ok: true, code: 'waiting_offer' };
      } catch (error) { return retry(run, error?.message || 'Không mở được pricing'); }
    }
    async function pruneCompleted(run) {
      const kept = [];
      for (const item of run.completed) {
        let tab = null;
        try { tab = await chrome.tabs.get(item.tabId); } catch (_) {}
        if (tab?.status === 'complete' && !tab.pendingUrl
          && checkoutIdentity(tab.url)?.identifier === item.identifier) kept.push(item);
      }
      run.completed = kept;
    }
    async function nextTab(run) {
      if (!(await active(run))) return { ok: false, code: 'cancelled' };
      if (Date.now() < (run.retryAt || 0)) { wake(); return { ok: true, code: 'waiting_tab_retry' }; }
      try {
        // Reserve a unique blank URL before create(). A lost response or worker
        // restart adopts this tab instead of creating a duplicate.
        if (!run.pendingMarker) {
          run.pendingMarker = 'about:blank#saf-checkout-batch-' + crypto.randomUUID();
          await save(run);
        }
        const tabs = await chrome.tabs.query(Number.isInteger(run.windowId) ? { windowId: run.windowId } : {});
        const reserved = tabs.filter(tab => tab.url === run.pendingMarker || tab.pendingUrl === run.pendingMarker);
        if (reserved.length > 1) throw new Error('Có nhiều tab trùng reservation');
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
      await pruneCompleted(run);
      if (!(await active(run))) return { ok: false, code: 'cancelled' };
      if (!run.completed.some(item => item.tabId === tab.id)) {
        run.completed.push({ tabId: tab.id, identifier: checkout.identifier, url: checkout.url });
      }
      Object.assign(run, { state: 'CREATE_TAB', pendingMarker: '', retryAt: 0 });
      await save(run);
      await storage.set({ [DONE_KEY_PREFIX + tab.id]: { identifier: checkout.identifier, batchId: run.id } });
      await tell(tab.id, { action: 'SAF_GRADED_CLEANUP', runId: run.id });
      await tell(tab.id, { action: 'SAF_GRADED_SHOW_DONE', identifier: checkout.identifier });
      await report(run, 'Đã tải xong checkout ' + run.completed.length + '/6.');
      if (!(await active(run))) return { ok: false, code: 'cancelled' };
      if (run.completed.length >= TARGET_COUNT) {
        await stop(run, 'Đã mở đủ 6 tab checkout và tất cả đã tải xong.', 'done');
        return { ok: true, code: 'batch_complete', completedCount: TARGET_COUNT };
      }
      return nextTab(run);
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
      if (!(await active(run))) {
        if (cancelRequested) await stop(run, 'Đã dừng mở các tab checkout.');
        return { ok: false, code: 'cancelled' };
      }
      if (run.version === 2 && run.state === 'CREATE_TAB') {
        await pruneCompleted(run);
        await save(run);
        if (run.completed.length >= TARGET_COUNT) {
          await stop(run, 'Đã mở đủ 6 tab checkout và tất cả đã tải xong.');
          return { ok: true, code: 'batch_complete', completedCount: TARGET_COUNT };
        }
        return nextTab(run);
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
      if (checkout && tab.status === 'complete' && !tab.pendingUrl) return complete(run, tab, checkout);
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
      if (startInFlight) return { ok: true, code: 'already_starting' };
      startInFlight = true;
      try {
        return await queue(async () => {
          const existing = await read();
          if (existing) {
            await pump(existing);
            return { ok: true, code: 'already_running', runId: existing.id };
          }
          const target = await deps.getTab(tab);
          if (!Number.isInteger(target?.id)) return { ok: false, code: 'tab_missing' };
          const current = await chrome.tabs.get(target.id);
          if (await deps.otherWorkflowActive(current)) return { ok: false, code: 'other_workflow_running',
            error: 'Quy trình Ctrl+Shift+8 đang chạy trong tab này.' };
          cancelRequested = false;
          const run = { id: 'checkout-batch-' + crypto.randomUUID(), version: 2, rootTabId: current.id,
            tabId: current.id, windowId: current.windowId, state: 'RETRY', completed: [], attempt: 0,
            retryAt: 0, pendingMarker: '', source: String(options.source || 'shortcut'),
            startedAt: Date.now(), stepStartedAt: Date.now() };
          await save(run);
          await ensureAlarm();
          await beginAttempt(run);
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
    create, isPricingUrl, checkoutIdentity, STORAGE_KEY, ALARM_NAME, STEP_TIMEOUT_MS, RETRY_DELAY_MS, TARGET_COUNT
  });
})();
