(() => {
  'use strict';
  const STORAGE_KEY = '_safMultiTabF8Workflow';
  const ALARM_NAME = 'saf-multi-tab-f8-monitor';
  const SCAN_INTERVAL_MS = 5000;
  function isSuccessUrl(value) {
    try {
      const url = new URL(String(value || ''));
      return url.protocol === 'https:' && url.hostname === 'chatgpt.com'
        && !url.username && !url.password && !url.port
        && url.pathname === '/payments/success';
    } catch (_) { return false; }
  }
  function isCheckoutUrl(value) {
    try {
      const url = new URL(String(value || ''));
      if (isSuccessUrl(url.href)) return true;
      if (url.protocol !== 'https:' || url.username || url.password || url.port) return false;
      if (url.hostname === 'chatgpt.com') {
        return /^\/checkout\/openai_llc\/oaics_[0-9a-f]{32}\/?$/i.test(url.pathname)
          || /^\/checkout\/[^/]+\/cs_live_[a-z0-9_-]+\/?$/i.test(url.pathname);
      }
      if (!['checkout.stripe.com', 'pay.openai.com'].includes(url.hostname)) return false;
      return /cs_live_[a-z0-9_-]+/i.test(url.href)
        && (/^\/c\/pay\//i.test(url.pathname) || /^\/checkout(?:\/|$)/i.test(url.pathname));
    } catch (_) { return false; }
  }
  // Serialized by executeScript. It can inspect an already-open page whose
  // content script predates the new message listener, without waiting for it.
  function readPageState() {
    if (typeof window.__safMultiF8Inspect === 'function') return window.__safMultiF8Inspect();
    const text = element => String(element?.innerText || element?.textContent || '').replace(/\s+/g, ' ').trim();
    const visible = element => element?.isConnected && !element.closest('[hidden],[aria-hidden="true"],[inert]')
      && getComputedStyle(element).display !== 'none' && getComputedStyle(element).visibility !== 'hidden'
      && element.getClientRects().length > 0;
    const offerUnavailable = Array.from(document.querySelectorAll('h2')).some(heading => {
      if (!visible(heading) || text(heading) !== 'ไม่สามารถใช้ข้อเสนอนี้ได้') return false;
      const container = heading.closest('form,dialog,[role="dialog"],[aria-modal="true"]');
      return container && visible(container) && (
        Array.from(container.querySelectorAll('p')).some(p => visible(p)
          && text(p) === 'คุณยังสมัครใช้งานได้โดยไม่ใช้ข้อเสนอนี้ ตรวจสอบราคาปกติก่อนสมัครใช้งาน')
        || Array.from(container.querySelectorAll('button[type="submit"]')).some(button => visible(button) && text(button) === 'ตรวจสอบราคา')
      );
    });
    const ready = Array.from(document.querySelectorAll('button[type="submit"][aria-label="สมัครใช้งาน"]'))
      .filter(button => visible(button) && !button.disabled && button.getAttribute('aria-disabled') !== 'true'
        && button.getAttribute('aria-busy') === 'false' && text(button) === 'สมัครใช้งาน');
    return { ok: true, offerUnavailable, subscribeReady: ready.length === 1,
      autofillRunning: window.__stripeAutoFillRunning === true,
      sessionId: window.__safAutoFillSessionId || null, waitingForResult: false };
  }
  function create(deps) {
    const storage = chrome.storage.session;
    let serial = Promise.resolve(), timer = null, cancelRequested = false, startInFlight = false;
    const pendingStarts = new Map();
    let ownedTabs = new Set();
    function queue(task) {
      const next = serial.catch(() => {}).then(task);
      serial = next.catch(() => {});
      return next;
    }
    async function read() {
      const run = (await storage.get(STORAGE_KEY))[STORAGE_KEY] || null;
      if (run) ownedTabs = new Set(run.tabIds);
      return run;
    }
    async function save(run) {
      if (cancelRequested) throw new Error('cancelled');
      await storage.set({ [STORAGE_KEY]: { ...run, updatedAt: Date.now() } });
      ownedTabs = new Set(run.tabIds);
    }
    async function active(run) {
      return !cancelRequested && (await read())?.id === run.id && !cancelRequested;
    }
    async function report(run, text, type = 'running', tabId = run?.anchorTabId) {
      try { await bounded(() => deps.report(text, type, { source: 'multi-tab-f8', tabId, sessionId: run?.id }), 2000); } catch (_) {}
    }
    async function bounded(task, timeoutMs = 30000) {
      let timeout;
      try {
        return await Promise.race([Promise.resolve().then(task), new Promise((_, reject) => {
          timeout = setTimeout(() => reject(new Error('operation_timeout')), timeoutMs);
        })]);
      } finally { clearTimeout(timeout); }
    }
    async function tell(tabId, message) {
      try { return await bounded(() => chrome.tabs.sendMessage(tabId, message), 10000); } catch (_) { return null; }
    }
    function wake(delay = SCAN_INTERVAL_MS) {
      clearTimeout(timer);
      timer = setTimeout(() => resume().catch(() => {}), delay);
      timer?.unref?.();
    }
    async function ensureAlarm() {
      if (chrome.alarms?.create && !(await chrome.alarms.get(ALARM_NAME))) {
        await chrome.alarms.create(ALARM_NAME, { delayInMinutes: 1, periodInMinutes: 1 });
      }
    }
    async function clear(run) {
      clearTimeout(timer); timer = null;
      if ((await read())?.id === run.id) await storage.remove(STORAGE_KEY);
      await chrome.alarms?.clear(ALARM_NAME);
      ownedTabs.clear();
    }
    async function stopTabs(tabIds, sessionIds) {
      for (const tabId of tabIds) {
        await tell(tabId, { action: 'STOP_AUTOFILL', sessionId: sessionIds?.[String(tabId)] || null });
      }
    }
    async function closeOne(run, tabId, reason) {
      if (!(await active(run))) return;
      await stopTabs([tabId], run.sessionIds);
      try { await chrome.tabs.remove(tabId); } catch (_) {}
      if (await chrome.tabs.get(tabId).catch(() => null)) {
        await report(run, 'Chưa đóng được tab lỗi; sẽ thử lại ở lượt quét sau.', 'error', tabId);
        return;
      }
      run.tabIds = run.tabIds.filter(id => id !== tabId);
      run.acknowledged = run.acknowledged.filter(id => id !== tabId);
      delete run.sessionIds[String(tabId)];
      delete run.attempts[String(tabId)];
      delete run.readyTabs[String(tabId)];
      await save(run);
      await report(run, reason, 'running', run.anchorTabId);
    }
    async function finishSuccess(run, winnerTab) {
      if (!(await active(run))) return { ok: false, code: 'cancelled' };
      run.phase = 'CLOSING';
      run.winnerTabId = winnerTab.id;
      await save(run);
      await chrome.tabs.update(winnerTab.id, { active: true });
      const losers = run.tabIds.filter(id => id !== winnerTab.id);
      await stopTabs(losers, run.sessionIds);
      for (const tabId of losers) {
        if (!(await active(run))) return { ok: false, code: 'cancelled' };
        try { await chrome.tabs.remove(tabId); } catch (_) {}
      }
      const remaining = [];
      for (const tabId of losers) {
        try { await chrome.tabs.get(tabId); remaining.push(tabId); } catch (_) {}
      }
      if (remaining.length) {
        run.tabIds = [winnerTab.id, ...remaining];
        await save(run);
        wake();
        return { ok: true, code: 'closing_remaining_tabs' };
      }
      await clear(run);
      await report(run, 'Đã tìm thấy trang thanh toán thành công; giữ tab này và đóng tất cả tab còn lại.', 'done', winnerTab.id);
      return { ok: true, code: 'success_found', winnerTabId: winnerTab.id };
    }
    async function inspect(run, tab) {
      if (isSuccessUrl(tab.url)) return { success: true };
      try {
        const results = await bounded(() => chrome.scripting.executeScript({
          target: { tabId: tab.id, frameIds: [0] }, func: readPageState
        }), 3000);
        return results?.[0]?.result || { unavailable: true };
      } catch (error) { return { unavailable: true, error: error?.message || 'inspect_failed' }; }
    }
    async function refreshTabs(run) {
      const tabs = [];
      for (const tabId of run.tabIds) {
        try { tabs.push(await chrome.tabs.get(tabId)); } catch (_) {}
      }
      const surviving = new Set(tabs.map(tab => tab.id));
      run.tabIds = run.tabIds.filter(id => surviving.has(id));
      run.acknowledged = run.acknowledged.filter(id => surviving.has(id));
      for (const key of Object.keys(run.sessionIds)) if (!surviving.has(Number(key))) delete run.sessionIds[key];
      return tabs;
    }
    async function launchStart(run, tab) {
      const tabKey = String(tab.id);
      if (pendingStarts.has(tab.id)) return;
      // Keep the session below content.js's 60-character request-id boundary.
      run.sessionIds[tabKey] ||= 'multi-f8-' + crypto.randomUUID();
      const sessionId = run.sessionIds[tabKey];
      run.attempts[tabKey] = (run.attempts[tabKey] || 0) + 1;
      run.dispatchingTabId = tab.id;
      run.dispatchStartedAt = Date.now();
      run.nextDispatchAt = Date.now() + SCAN_INTERVAL_MS;
      await save(run);
      await report(run, 'Đang chuyển sang tab ' + (run.tabIds.indexOf(tab.id) + 1) + '/'
        + run.tabIds.length + ' để gửi Ctrl+Shift+F8...', 'running', tab.id);
      if (!(await active(run))) return;
      await chrome.tabs.update(tab.id, { active: true });
      if (!(await active(run))) return;
      // Do not hold the scan queue while native import or script delivery waits.
      const task = Promise.resolve().then(() => deps.startTab(tab, {
        source: 'multi-tab-f8', hotkey: 'Ctrl+Shift+F8', sessionId, allowPlusCheckout: true,
        isCancelled: async () => !(await active(run)) || !(await read())?.tabIds.includes(tab.id)
      }));
      pendingStarts.set(tab.id, task);
      task.then(
        result => settleStart(run.id, tab.id, sessionId, result),
        error => settleStart(run.id, tab.id, sessionId, { ok: false, error: error?.message || String(error) })
      ).catch(error => recover(error));
      wake();
    }
    async function settleStart(runId, tabId, sessionId, result) {
      return queue(async () => {
        pendingStarts.delete(tabId);
        const run = await read();
        if (!run || run.id !== runId || cancelRequested || !run.tabIds.includes(tabId)
          || run.sessionIds[String(tabId)] !== sessionId) return;
        run.dispatchingTabId = null;
        if (result?.ok && (!Number.isInteger(result.acceptedTabId) || result.acceptedTabId === tabId)) {
          if (!run.acknowledged.includes(tabId)) run.acknowledged.push(tabId);
          await report(run, 'Tab ' + (run.tabIds.indexOf(tabId) + 1) + '/' + run.tabIds.length
            + ' đã nhận Ctrl+Shift+F8 (' + run.acknowledged.length + ' tab đã nhận).', 'running', tabId);
        } else {
          run.lastError = String(result?.error || result?.code || 'F8 chưa xác nhận tiếp nhận').slice(0, 180);
          await report(run, 'Chưa gửi được F8: ' + run.lastError + '; sẽ thử lại.', 'error', tabId);
        }
        run.nextDispatchAt = Math.max(run.nextDispatchAt || 0, Date.now() + SCAN_INTERVAL_MS);
        await save(run);
        wake();
      });
    }
    async function recover(error) {
      const run = await read();
      if (!run || cancelRequested) return;
      run.lastError = String(error?.message || error || 'coordinator_error').slice(0, 180);
      run.dispatchingTabId = pendingStarts.has(run.dispatchingTabId) ? run.dispatchingTabId : null;
      await save(run);
      await report(run, 'Luồng Ctrl+Shift+5 gặp lỗi: ' + run.lastError + '; đang thử lại.', 'error');
      wake();
    }
    async function pump(run) {
      if (!(await active(run))) return { ok: false, code: 'cancelled' };
      if (run.version !== 2) {
        // Old releases could acknowledge a generic response without dispatching
        // into the intended tab. Re-probe those tabs using the new handoff.
        run.version = 2;
        run.acknowledged = [];
        run.sessionIds = {};
        run.dispatchingTabId = null;
        run.nextDispatchAt = 0;
        await save(run);
      }
      const tabs = await refreshTabs(run);
      if (!tabs.length) {
        await clear(run);
        await report(run, 'Không còn tab checkout nào để theo dõi.', 'error');
        return { ok: false, code: 'no_tabs_remaining' };
      }
      const winner = tabs.find(tab => isSuccessUrl(tab.url));
      if (winner) return finishSuccess(run, winner);
      if (run.phase === 'CLOSING') {
        const winnerTab = tabs.find(tab => tab.id === run.winnerTabId);
        if (!winnerTab) {
          await clear(run); await report(run, 'Tab thành công đã bị đóng.', 'error');
          return { ok: false, code: 'winner_closed' };
        }
        return finishSuccess(run, winnerTab);
      }
      const states = await Promise.all(tabs.map(tab => inspect(run, tab)));
      for (let index = 0; index < tabs.length; index++) {
        const tab = tabs[index];
        if (!(await active(run))) return { ok: false, code: 'cancelled' };
        const state = states[index];
        if (state?.offerUnavailable) {
          await closeOne(run, tab.id, 'Đã đóng tab có lỗi ไม่สามารถใช้ข้อเสนอนี้ได้.');
          continue;
        }
        if (state?.subscribeReady && !run.readyTabs[String(tab.id)]) {
          run.readyTabs[String(tab.id)] = Date.now();
          await save(run);
          await report(run, 'Tab đã sẵn sàng bấm สมัครใช้งาน; đang chờ kết quả.', 'running', tab.id);
        }
        if (state?.autofillRunning && !run.acknowledged.includes(tab.id)) {
          run.acknowledged.push(tab.id);
        }
      }
      const refreshed = await refreshTabs(run);
      if (!refreshed.length) {
        await clear(run); await report(run, 'Tất cả tab checkout đều đã đóng do lỗi ưu đãi.', 'error');
        return { ok: false, code: 'all_tabs_failed' };
      }
      if (run.dispatchingTabId && !pendingStarts.has(run.dispatchingTabId)) run.dispatchingTabId = null;
      await save(run);
      const next = refreshed.find(tab => !run.acknowledged.includes(tab.id));
      if (next && !run.dispatchingTabId && Date.now() >= run.nextDispatchAt) {
        await launchStart(run, next);
      } else if (run.phase !== 'MONITOR') {
        if (!next) {
          run.phase = 'MONITOR';
          await save(run);
          await report(run, 'Tất cả tab đã nhận Ctrl+Shift+F8; tiếp tục quét mỗi 5 giây.');
        }
      }
      if (!next && !run.dispatchingTabId) {
        const ready = tabs.find((tab, i) => run.tabIds.includes(tab.id)
          && (states[i]?.subscribeReady || states[i]?.waitingForResult));
        const selected = ready || refreshed[(run.scanIndex || 0) % refreshed.length];
        if (selected) await chrome.tabs.update(selected.id, { active: true });
        run.scanIndex = (run.scanIndex || 0) + 1;
        await save(run);
      }
      wake();
      return { ok: true, code: run.phase === 'MONITOR' ? 'monitoring' : 'dispatching' };
    }
    async function resume() {
      return queue(async () => {
        const run = await read();
        if (!run) { clearTimeout(timer); await chrome.alarms?.clear(ALARM_NAME); return; }
        await ensureAlarm();
        try { return await pump(run); }
        catch (error) {
          await recover(error);
          return { ok: false, code: 'coordinator_error', error: String(error?.message || error) };
        }
      });
    }
    async function start(anchorTab) {
      if (!storage) return { ok: false, code: 'session_storage_unavailable' };
      if (startInFlight) return { ok: true, code: 'already_starting' };
      startInFlight = true;
      try {
        return await queue(async () => {
          const existing = await read();
          if (existing) {
            cancelRequested = false;
            await pump(existing);
            return { ok: true, code: 'already_running', runId: existing.id, tabCount: existing.tabIds.length };
          }
          const allTabs = (await chrome.tabs.query({})).filter(tab => Number.isInteger(tab.id) && isCheckoutUrl(tab.url));
          allTabs.sort((left, right) => (left.windowId - right.windowId) || (left.index - right.index));
          if (!allTabs.length) return { ok: false, code: 'no_checkout_tabs', error: 'Không tìm thấy tab checkout trong profile.' };
          cancelRequested = false;
          const run = { id: 'multi-f8-' + crypto.randomUUID(), version: 2,
            anchorTabId: Number.isInteger(anchorTab?.id) ? anchorTab.id : allTabs[0].id,
            tabIds: allTabs.map(tab => tab.id), acknowledged: [], sessionIds: {}, attempts: {},
            readyTabs: {}, phase: 'DISPATCH', nextDispatchAt: 0, startedAt: Date.now(), winnerTabId: null,
            dispatchingTabId: null, dispatchStartedAt: 0, scanIndex: 0 };
          await save(run); await ensureAlarm();
          await report(run, 'Bắt đầu gửi Ctrl+Shift+F8 lần lượt đến ' + run.tabIds.length + ' tab checkout.');
          await pump(run);
          return { ok: true, code: 'started', runId: run.id, tabCount: run.tabIds.length };
        });
      } finally { startInFlight = false; }
    }
    async function cancel(targetTabId) {
      if (!ownedTabs.size) await read();
      if (!Number.isInteger(targetTabId) || ownedTabs.has(targetTabId)) cancelRequested = true;
      return queue(async () => {
        const run = await read();
        if (!run) return { ok: false, code: 'no_active_workflow' };
        if (Number.isInteger(targetTabId) && !run.tabIds.includes(targetTabId)) return { ok: false, code: 'wrong_tab' };
        cancelRequested = true;
        await stopTabs(run.tabIds, run.sessionIds);
        await clear(run);
        await report(run, 'Đã dừng luồng Ctrl+Shift+5.', 'done');
        return { ok: true, code: 'cancelled' };
      });
    }
    async function handleRemoved(tabId) {
      return queue(async () => {
        const run = await read();
        if (!run || !run.tabIds.includes(tabId)) return;
        run.tabIds = run.tabIds.filter(id => id !== tabId);
        run.acknowledged = run.acknowledged.filter(id => id !== tabId);
        delete run.sessionIds[String(tabId)];
        delete run.attempts[String(tabId)];
        delete run.readyTabs[String(tabId)];
        if (!run.tabIds.length) {
          await clear(run); await report(run, 'Không còn tab checkout nào để theo dõi.', 'error');
          return;
        }
        await save(run); wake(0);
      });
    }
    return Object.freeze({ start, cancel, resume, getActive: read, handleTabUpdated: () => resume(),
      handleTabRemoved: handleRemoved, handleAlarm: alarm => alarm.name === ALARM_NAME ? resume() : Promise.resolve() });
  }
  globalThis.__SAF_MULTI_TAB_F8_FACTORY__ = Object.freeze({
    create, isCheckoutUrl, isSuccessUrl, STORAGE_KEY, ALARM_NAME, SCAN_INTERVAL_MS
  });
})();
