(() => {
  'use strict';
  const STORAGE_KEY = '_safMultiTabF8Workflow';
  const PROTECTION_KEY = '_safMultiTabF8Protection';
  const ALARM_NAME = 'saf-multi-tab-f8-monitor';
  const SCAN_INTERVAL_MS = 5000;
  const ROTATION_INTERVAL_MS = 1000;
  const LEASE_RECOVERY_MS = 30000;
  const FIELD_RELOAD_MAX_ATTEMPTS = 2;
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
      sessionId: window.__safAutoFillSessionId || null,
      acceptedSessionId: window.__safMultiF8AcceptedSessionId || null,
      waitingForResult: false, stopReason: '', finalActionDispatched: null,
      bootId: window.__safMultiF8BootId || null };
  }
  function create(deps) {
    const storage = chrome.storage.session;
    let serial = Promise.resolve(), timer = null, cancelRequested = false, startInFlight = false;
    const pendingStarts = new Map();
    let ownedTabs = new Set();
    let scanInFlight = null, eventTimer = null, lastSavedState = null, alarmReady = false;
    let rotationTimer = null, rotationInFlight = null, lastRotationAt = 0, lastRotatedTabId = null;
    let protectionJournal = null;
    const protectionWarnings = new Set(), probeFailures = new Map(), lastRecoveryAt = new Map();
    const discardedDuringRun = new Set();
    async function loadProtection() {
      if (!protectionJournal) protectionJournal = (await storage.get(PROTECTION_KEY))[PROTECTION_KEY] || {};
      return protectionJournal;
    }
    async function saveProtection() {
      try {
        if (Object.keys(protectionJournal).length) await storage.set({ [PROTECTION_KEY]: protectionJournal });
        else await storage.remove(PROTECTION_KEY);
      } catch (error) { protectionJournal = null; throw error; }
    }
    async function protectTabs(run, tabs) {
      const journal = await loadProtection();
      for (const tab of tabs) {
        if (cancelRequested) return;
        if (typeof tab.autoDiscardable !== 'boolean') continue;
        const key = String(tab.id);
        if (!journal[key] || journal[key].runId !== run.id) {
          journal[key] = { runId: run.id, original: journal[key]?.original ?? tab.autoDiscardable };
          // Persist the original setting before changing browser state.
          await saveProtection();
        }
        if (tab.autoDiscardable && !cancelRequested) {
          try { await chrome.tabs.update(tab.id, { autoDiscardable: false }); }
          catch (_) {
            if (!protectionWarnings.has(tab.id)) {
              protectionWarnings.add(tab.id);
              await report(run, 'Chưa bảo vệ được tab khỏi tự giải phóng; sẽ thử lại.', 'error', tab.id);
            }
          }
        }
      }
    }
    async function restoreProtection() {
      const journal = await loadProtection();
      let changed = false, complete = true;
      if (!Object.keys(journal).length) return true;
      let tabs;
      try { tabs = await chrome.tabs.query({}); } catch (_) { return false; }
      for (const [key, entry] of Object.entries(journal)) {
        try {
          const tab = tabs.find(candidate => candidate.id === Number(key));
          if (tab && tab.autoDiscardable === false && entry.original === true) {
            await chrome.tabs.update(tab.id, { autoDiscardable: true });
          }
          delete journal[key]; changed = true;
        } catch (_) { complete = false; }
      }
      if (changed) await saveProtection();
      return complete;
    }
    function stateSignature(run) {
      const { updatedAt, ...state } = run;
      return JSON.stringify(state);
    }
    async function activateTab(tabId) {
      // Read authoritative state; never cache foreground ownership across scans.
      const tab = await chrome.tabs.get(tabId);
      if (!tab.active || tab.frozen || tab.discarded) await chrome.tabs.update(tabId, { active: true });
    }
    function normalizeRun(run) {
      if (!run) return null;
      run.readyQueue = Array.isArray(run.readyQueue) ? run.readyQueue : [];
      run.submitLease = run.submitLease || null;
      run.readyTabs = run.readyTabs || {};
      run.sessionIds = run.sessionIds || {};
      run.attempts = run.attempts || {};
      run.addressReady = run.addressReady || {};
      run.haltedTabs = run.haltedTabs || {};
      run.fieldReloadAttempts = run.fieldReloadAttempts || {};
      run.lastErrorCode = String(run.lastErrorCode || '');
      run.acceptedTabs = Array.isArray(run.acceptedTabs)
        ? run.acceptedTabs : [...new Set(Array.isArray(run.acknowledged) ? run.acknowledged : [])];
      run.initializingTabId = Number.isInteger(run.initializingTabId) ? run.initializingTabId : null;
      return run;
    }
    function detachTabInitialization(run, tabId, sessionId) {
      const key = String(tabId);
      if (sessionId && run.sessionIds[key] && run.sessionIds[key] !== sessionId) return false;
      if (run.initializingTabId === tabId) run.initializingTabId = null;
      if (run.dispatchingTabId === tabId) run.dispatchingTabId = null;
      run.readyQueue = run.readyQueue.filter(item => item.tabId !== tabId);
      delete run.readyTabs[key];
      return true;
    }
    function progress(run, code, addedTabs = 0) {
      const readyAddresses = run.tabIds.filter(tabId => {
        const sessionId = run.sessionIds[String(tabId)];
        return sessionId && run.addressReady[String(tabId)] === sessionId;
      }).length;
      return {
        ok: true,
        code,
        runId: run.id,
        phase: run.phase,
        tabCount: run.tabIds.length,
        acknowledgedCount: run.acknowledged.length,
        acceptedCount: run.acceptedTabs.length,
        addressReadyCount: readyAddresses,
        readySubmitCount: run.readyQueue.length,
        haltedCount: Object.keys(run.haltedTabs).length,
        reloadPendingCount: Object.values(run.haltedTabs)
          .filter(item => item?.stage === 'RELOAD_PENDING').length,
        submitLeaseActive: Boolean(run.submitLease),
        initializing: Number.isInteger(run.initializingTabId),
        addedTabs,
        lastError: String(run.lastError || '').slice(0, 160),
        lastErrorCode: run.lastErrorCode.slice(0, 80)
      };
    }
    async function adoptCheckoutTabs(run) {
      if (run.phase === 'CLOSING') return 0;
      const allTabs = (await chrome.tabs.query({})).filter(tab => Number.isInteger(tab.id) && isCheckoutUrl(tab.url));
      allTabs.sort((left, right) => (left.windowId - right.windowId) || (left.index - right.index));
      const known = new Set(run.tabIds);
      const additions = allTabs.filter(tab => !known.has(tab.id));
      if (!additions.length) return 0;
      run.tabIds.push(...additions.map(tab => tab.id));
      if (run.phase === 'MONITOR') run.phase = 'DISPATCH';
      run.nextDispatchAt = 0;
      await save(run);
      return additions.length;
    }
    function queue(task) {
      const next = serial.catch(() => {}).then(task);
      serial = next.catch(() => {});
      return next;
    }
    async function read() {
      const run = normalizeRun((await storage.get(STORAGE_KEY))[STORAGE_KEY] || null);
      lastSavedState = run ? stateSignature(run) : null;
      if (run) ownedTabs = new Set(run.tabIds);
      return run;
    }
    async function save(run) {
      if (cancelRequested) throw new Error('cancelled');
      const signature = stateSignature(run);
      if (signature === lastSavedState) return;
      await storage.set({ [STORAGE_KEY]: { ...run, updatedAt: Date.now() } });
      lastSavedState = signature;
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
    function scheduleRotation() {
      if (rotationTimer !== null || cancelRequested) return;
      rotationTimer = setTimeout(() => {
        rotationTimer = null;
        rotateTabs().catch(() => {});
      }, ROTATION_INTERVAL_MS);
      rotationTimer?.unref?.();
    }
    function rotateTabs() {
      if (rotationInFlight) return rotationInFlight;
      const rotation = queue(async () => {
        const run = await read();
        if (!run || cancelRequested) return { ok: false, code: 'no_active_rotation' };
        try {
          if (run.phase === 'CLOSING' || run.submitLease || run.readyQueue.length
            || run.initializingTabId || run.dispatchingTabId) {
            return { ok: true, code: 'rotation_yielded' };
          }
          if (Date.now() - lastRotationAt < ROTATION_INTERVAL_MS) return { ok: true, code: 'rotation_not_due' };
          const tabs = await chrome.tabs.query({});
          const candidates = run.tabIds.map(id => tabs.find(tab => tab.id === id))
            .filter(tab => tab && isCheckoutUrl(tab.url) && run.acknowledged.includes(tab.id)
              && run.sessionIds[String(tab.id)]
              && run.addressReady[String(tab.id)] === run.sessionIds[String(tab.id)]);
          const winner = candidates.find(tab => isSuccessUrl(tab.url));
          if (winner) return finishSuccess(run, winner);
          if (candidates.length < 2) return { ok: true, code: 'rotation_not_needed' };
          if (!(await active(run))) return { ok: false, code: 'cancelled' };
          const previous = candidates.findIndex(tab => tab.id === lastRotatedTabId);
          const singleWindow = new Set(candidates.map(tab => tab.windowId)).size === 1;
          const index = !singleWindow && previous >= 0 ? previous : candidates.findIndex(tab => tab.active);
          const next = candidates[(index + 1) % candidates.length];
          lastRotationAt = Date.now();
          await activateTab(next.id);
          lastRotatedTabId = next.id;
          return { ok: true, code: 'tab_rotated', tabId: next.id };
        } catch (error) {
          await recover(error);
          return { ok: false, code: 'rotation_failed' };
        } finally {
          if (!cancelRequested && (await read())?.id === run.id) scheduleRotation();
        }
      });
      rotationInFlight = rotation.finally(() => { rotationInFlight = null; });
      return rotationInFlight;
    }
    async function ensureAlarm() {
      if (alarmReady) return;
      if (chrome.alarms?.create && !(await chrome.alarms.get(ALARM_NAME))) {
        await chrome.alarms.create(ALARM_NAME, { delayInMinutes: 1, periodInMinutes: 1 });
      }
      alarmReady = true;
    }
    async function clear(run) {
      clearTimeout(timer); timer = null;
      clearTimeout(eventTimer); eventTimer = null;
      clearTimeout(rotationTimer); rotationTimer = null; lastRotationAt = 0;
      lastRotatedTabId = null;
      lastSavedState = null; alarmReady = false;
      const restored = await restoreProtection();
      if ((await read())?.id === run.id) await storage.remove(STORAGE_KEY);
      await chrome.alarms?.clear(ALARM_NAME);
      ownedTabs.clear();
      probeFailures.clear(); lastRecoveryAt.clear();
      protectionWarnings.clear(); discardedDuringRun.clear();
      if (!restored) { await ensureAlarm(); wake(); }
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
      run.acceptedTabs = run.acceptedTabs.filter(id => id !== tabId);
      run.readyQueue = run.readyQueue.filter(item => item.tabId !== tabId);
      if (run.submitLease?.tabId === tabId) run.submitLease = null;
      delete run.sessionIds[String(tabId)];
      delete run.attempts[String(tabId)];
      delete run.readyTabs[String(tabId)];
      delete run.addressReady[String(tabId)];
      delete run.haltedTabs[String(tabId)];
      delete run.fieldReloadAttempts[String(tabId)];
      if (run.initializingTabId === tabId) run.initializingTabId = null;
      await save(run);
      await report(run, reason, 'running', run.anchorTabId);
    }
    async function finishSuccess(run, winnerTab) {
      if (!(await active(run))) return { ok: false, code: 'cancelled' };
      run.phase = 'CLOSING';
      run.winnerTabId = winnerTab.id;
      await save(run);
      if (run.successAccountSaved !== true) {
        let account;
        try { account = await deps.persistSuccessfulAccount(run, winnerTab); }
        catch (_) { account = { ok: false, code: 'success_account_write_failed' }; }
        if (!(await active(run))) return { ok: false, code: 'cancelled' };
        if (!account?.ok) {
          run.lastErrorCode = String(account?.code || 'success_account_write_failed').slice(0, 80);
          await save(run);
          await report(run, 'Đã nhận URL thành công nhưng chưa xác nhận lưu email; giữ tab và thử lại ('
            + run.lastErrorCode + ').', 'error', winnerTab.id);
          wake();
          return { ok: false, code: run.lastErrorCode };
        }
        run.successAccountSaved = true;
        await save(run);
      }
      // Preserve the installed workflow's existing successful-card receipt.
      // Email is saved first so a card write failure cannot lose the account.
      if (run.successCardSaved !== true) {
        let evidenceAttempt = run.submitLease?.tabId === winnerTab.id
          && run.submitLease.sessionId === run.sessionIds[String(winnerTab.id)]
          ? run.submitLease.cardEvidence?.attemptId || '' : '';
        if (deps.getSuccessfulCardEvidenceId) {
          evidenceAttempt = await deps.getSuccessfulCardEvidenceId(run, winnerTab);
          if (!(await active(run))) return { ok: false, code: 'cancelled' };
        }
        const retry = run.cardSaveRetry;
        if (retry && retry.evidenceAttempt === evidenceAttempt
          && (retry.manual === true || Date.now() < retry.nextAt)) {
          return { ok: false, code: retry.manual ? 'success_card_reconciliation_required' : 'success_card_retry_wait' };
        }
        let saved;
        try { saved = await deps.persistSuccessfulCard?.(run, winnerTab); }
        catch (error) { saved = { ok: false, code: /^[a-zA-Z0-9_:-]{1,80}$/.test(String(error?.code || ''))
          ? error.code : 'successful_card_transport_error' }; }
        if (!(await active(run))) return { ok: false, code: 'cancelled' };
        if (!saved?.ok) {
          const safeCode = /^[a-zA-Z0-9_:-]{1,80}$/.test(String(saved?.code || '')) ? saved.code : 'success_card_save_failed';
          const failures = (retry?.evidenceAttempt === evidenceAttempt ? Number(retry.failures || 0) : 0) + 1;
          const permanent = /evidence_missing|invalid|conflict|mismatch|rejected/.test(safeCode);
          run.cardSaveRetry = { evidenceAttempt, failures, manual: permanent || failures >= 6,
            nextAt: Date.now() + Math.min(60000, SCAN_INTERVAL_MS * 2 ** Math.min(failures - 1, 4)) };
          run.lastError = safeCode;
          await save(run);
          const code = safeCode;
          if (run.lastCardErrorCode !== code) {
            run.lastCardErrorCode = code;
            await save(run);
            await report(run, 'Đã nhận URL thành công nhưng chưa lưu được thẻ (' + code + '); giữ bằng chứng để đối chiếu. Ctrl+Shift+5 để thử lưu lại, không submit lại.', 'error', winnerTab.id);
          }
          wake();
          return { ok: true, code: 'success_card_save_retry' };
        }
        delete run.cardSaveRetry;
        delete run.lastCardErrorCode;
        run.successCardSaved = true;
        await save(run);
      }
      await report(run, 'Đã nhận URL thành công; đang đóng các tab còn lại.', 'running', winnerTab.id);
      await activateTab(winnerTab.id);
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
      if (tab.frozen || tab.discarded || tab.status === 'loading') return { unavailable: true };
      try {
        const results = await bounded(() => chrome.scripting.executeScript({
          target: { tabId: tab.id, frameIds: [0] }, func: readPageState
        }), 3000);
        const injection = results?.[0];
        return injection?.result
          ? { ...injection.result, documentId: injection.documentId || null }
          : { unavailable: true };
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
      run.acceptedTabs = run.acceptedTabs.filter(id => surviving.has(id));
      run.readyQueue = run.readyQueue.filter(item => surviving.has(item.tabId));
      if (run.submitLease && !surviving.has(run.submitLease.tabId)) {
        run.submitLease.needsResultVerification = true;
        run.submitLease.tabClosed = true;
        run.submitLease.phase = 'verify_final';
      }
      for (const key of Object.keys(run.sessionIds)) if (!surviving.has(Number(key))) delete run.sessionIds[key];
      for (const key of Object.keys(run.fieldReloadAttempts)) if (!surviving.has(Number(key))) delete run.fieldReloadAttempts[key];
      if (Number.isInteger(run.initializingTabId) && !surviving.has(run.initializingTabId)) run.initializingTabId = null;
      if (Number.isInteger(run.dispatchingTabId) && !surviving.has(run.dispatchingTabId)) run.dispatchingTabId = null;
      return tabs;
    }
    function validSender(run, sender, message) {
      const tabId = sender?.tab?.id;
      return sender?.id === chrome.runtime.id && Number.isInteger(tabId)
        && (!Number.isInteger(sender.frameId) || sender.frameId === 0)
        && run.tabIds.includes(tabId)
        && !run.haltedTabs[String(tabId)]
        && typeof message.sessionId === 'string' && message.sessionId.length > 0
        && run.sessionIds[String(tabId)] === message.sessionId;
    }
    async function resumeInitializingTab(run) {
      if (run.submitLease || !Number.isInteger(run.initializingTabId)) return false;
      const id = run.initializingTabId;
      if (!run.tabIds.includes(id) || run.haltedTabs[String(id)]) {
        run.initializingTabId = null;
        await save(run);
        return false;
      }
      if (run.sessionIds[String(id)] && run.addressReady[String(id)] === run.sessionIds[String(id)]) return false;
      const tab = await chrome.tabs.get(id).catch(() => null);
      if (!tab) return false;
      await activateTab(id);
      return true;
    }
    async function grantNextSubmit(run) {
      if (!(await active(run))) return { ok: false, code: 'cancelled' };
      if (run.submitLease) {
        const tab = await chrome.tabs.get(run.submitLease.tabId).catch(() => null);
        if (!tab) {
          run.submitLease.needsResultVerification = true;
          run.submitLease.tabClosed = true;
          run.submitLease.phase = 'verify_final';
          await save(run);
          return { ok: false, code: 'result_verification_required', tabId: run.submitLease.tabId };
        } else {
          await activateTab(tab.id);
          if (run.submitLease.phase === 'granted' && !run.submitLease.needsResultVerification) {
            await tell(tab.id, { action: 'SAF_MULTI_F8_SUBMIT_GRANT',
              sessionId: run.submitLease.sessionId, token: run.submitLease.token });
          }
          return { ok: true, code: 'lease_active', tabId: tab.id };
        }
      }
      while (run.readyQueue.length) {
        const entry = run.readyQueue[0];
        const tab = await chrome.tabs.get(entry.tabId).catch(() => null);
        if (!tab || !run.tabIds.includes(entry.tabId)) {
          run.readyQueue.shift();
          continue;
        }
        run.submitLease = { ...entry, phase: 'granted', grantedAt: Date.now() };
        await save(run);
        await activateTab(entry.tabId);
        const response = await tell(entry.tabId, { action: 'SAF_MULTI_F8_SUBMIT_GRANT',
          sessionId: entry.sessionId, token: entry.token });
        await report(run, 'Tab đã đủ điều kiện submit và được giữ active để click.', 'running', entry.tabId);
        wake();
        return { ok: true, code: response?.ok ? 'submit_granted' : 'grant_pending', tabId: entry.tabId };
      }
      await save(run);
      await resumeInitializingTab(run);
      return { ok: true, code: 'no_ready_submit' };
    }
    async function handleSubmitMessage(message, sender) {
      return queue(async () => {
        const run = await read();
        if (!run) return { ok: false, code: 'no_active_workflow' };
        if (message.action === 'SAF_MULTI_F8_ADDRESS_READY') {
          if (!validSender(run, sender, message) || message.postalCodeVerified !== true
            || message.provinceVerified !== true) return { ok: false, code: 'address_checkpoint_rejected' };
          run.addressReady[String(sender.tab.id)] = message.sessionId;
          await save(run);
          wake(0);
          return { ok: true, code: 'address_ready' };
        }
        if (!validSender(run, sender, message)
          || !/^[0-9a-f-]{36}$/i.test(String(message.token || ''))) {
          return { ok: false, code: 'sender_rejected' };
        }
        const tabId = sender.tab.id;
        if (run.submitLease?.tabId === tabId && run.submitLease.needsResultVerification
          && message.action !== 'SAF_MULTI_F8_SUBMIT_RESULT') {
          return { ok: false, code: 'result_verification_required' };
        }
        if (message.action === 'SAF_MULTI_F8_SUBMIT_READY') {
          if (!run.readyQueue.some(item => item.tabId === tabId && item.token === message.token)) {
            run.readyQueue.push({ tabId, sessionId: message.sessionId,
              token: message.token, readyAt: Date.now() });
          }
          run.readyTabs[String(tabId)] = Date.now();
          await save(run);
          const granted = run.submitLease?.tabId === tabId && run.submitLease?.token === message.token;
          await grantNextSubmit(run);
          return { ok: true, code: granted || (run.submitLease?.tabId === tabId
            && run.submitLease?.token === message.token) ? 'granted' : 'queued',
            granted: Boolean(run.submitLease?.tabId === tabId && run.submitLease?.token === message.token) };
        }
        const lease = run.submitLease;
        if (!lease || lease.tabId !== tabId || lease.sessionId !== message.sessionId
          || lease.token !== message.token) return { ok: false, code: 'lease_mismatch' };
        if (message.action === 'SAF_MULTI_F8_SUBMIT_PREPARED') {
          const evidence = message.cardEvidence;
          if (!evidence || evidence.schemaVersion !== 1 || evidence.sessionId !== lease.sessionId
            || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(evidence.attemptId || ''))
            || !/^\d{12,19}$/.test(String(evidence.cardNumber || ''))
            || !Number.isFinite(evidence.recordedAt) || evidence.recordedAt > Date.now()
            || (lease.cardEvidence && JSON.stringify(lease.cardEvidence) !== JSON.stringify({
              schemaVersion: 1, sessionId: lease.sessionId, attemptId: evidence.attemptId,
              cardNumber: evidence.cardNumber, expiry: evidence.expiry, routeLength: evidence.routeLength,
              routePrefix: evidence.routePrefix, recordedAt: evidence.recordedAt }))) {
            return { ok: false, code: 'submit_evidence_rejected' };
          }
          lease.cardEvidence = { schemaVersion: 1, sessionId: lease.sessionId,
            attemptId: evidence.attemptId, cardNumber: evidence.cardNumber, expiry: evidence.expiry,
            routeLength: evidence.routeLength, routePrefix: evidence.routePrefix, recordedAt: evidence.recordedAt };
          await save(run);
          return { ok: true, code: 'submit_evidence_saved' };
        }
        if (message.action === 'SAF_MULTI_F8_SUBMIT_DISPATCHED') {
          lease.phase = 'waiting_result';
          lease.dispatchedAt = Date.now();
          await save(run);
          await activateTab(tabId);
          await report(run, 'Đã gửi click submit; giữ tab này active để chờ kết quả.', 'running', tabId);
          wake();
          return { ok: true, code: 'waiting_result' };
        }
        if (message.action === 'SAF_MULTI_F8_SUBMIT_ABORT') {
          run.submitLease = null;
          run.readyQueue = run.readyQueue.filter(item => item.token !== message.token);
          delete run.readyTabs[String(tabId)];
          await save(run);
          if (!await resumeInitializingTab(run)) await grantNextSubmit(run);
          wake();
          return { ok: true, code: 'lease_released' };
        }
        if (message.action === 'SAF_MULTI_F8_SUBMIT_RESULT') {
          if (message.offerUnavailable) {
            run.submitLease = null;
            run.readyQueue = run.readyQueue.filter(item => item.tabId !== tabId);
            await save(run);
            await closeOne(run, tabId, 'Đã đóng tab có lỗi ไม่สามารถใช้ข้อเสนอนี้ได้.');
            if (!await resumeInitializingTab(run)) await grantNextSubmit(run);
          } else if (message.status === 'success') {
            lease.phase = 'waiting_success_url';
            lease.resultAt = Date.now();
            await save(run);
            await activateTab(tabId);
          } else if (message.status !== 'error') {
            // A timeout/unknown result is not authority to release the exact
            // dispatched attempt or to authorize another payment submission.
            lease.phase = 'verify_final';
            lease.needsResultVerification = true;
            lease.resultAt = Date.now();
            await save(run);
          } else {
            run.submitLease = null;
            run.readyQueue = run.readyQueue.filter(item => item.token !== message.token);
            delete run.readyTabs[String(tabId)];
            await save(run);
            if (!await resumeInitializingTab(run)) await grantNextSubmit(run);
          }
          wake();
          return { ok: true, code: 'result_received' };
        }
        return { ok: false, code: 'unsupported_message' };
      });
    }
    async function launchStart(run, tab) {
      const tabKey = String(tab.id);
      if (pendingStarts.has(tab.id)) return;
      // Keep the session below content.js's 60-character request-id boundary.
      run.sessionIds[tabKey] ||= 'multi-f8-' + crypto.randomUUID();
      const sessionId = run.sessionIds[tabKey];
      run.attempts[tabKey] = (run.attempts[tabKey] || 0) + 1;
      run.dispatchingTabId = tab.id;
      run.initializingTabId = tab.id;
      delete run.addressReady[tabKey];
      run.dispatchStartedAt = Date.now();
      run.nextDispatchAt = Date.now() + SCAN_INTERVAL_MS;
      await save(run);
      await report(run, 'Đang chuyển sang tab ' + (run.tabIds.indexOf(tab.id) + 1) + '/'
        + run.tabIds.length + ' để gửi Ctrl+Shift+F8...', 'running', tab.id);
      if (!(await active(run))) return;
      await activateTab(tab.id);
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
          if (!run.acceptedTabs.includes(tabId)) run.acceptedTabs.push(tabId);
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
      if (!Number.isInteger(run.version) || run.version < 2) {
        // Old releases could acknowledge a generic response without dispatching
        // into the intended tab. Re-probe those tabs using the new handoff.
        run.version = 2;
        run.acknowledged = [];
        run.acceptedTabs = [];
        run.sessionIds = {};
        run.dispatchingTabId = null;
        run.nextDispatchAt = 0;
        run.readyQueue = [];
        await save(run);
      }
      if (run.version < 3) {
        run.version = 3;
        if (Number.isInteger(run.initializingTabId)
          && (!run.tabIds.includes(run.initializingTabId)
            || run.haltedTabs[String(run.initializingTabId)])) run.initializingTabId = null;
        if (Number.isInteger(run.dispatchingTabId) && !run.tabIds.includes(run.dispatchingTabId)) {
          run.dispatchingTabId = null;
        }
        if (run.submitLease) {
          run.submitLease.needsResultVerification = true;
          run.submitLease.phase = 'verify_final';
        }
        run.readyQueue = run.readyQueue.filter(item => run.tabIds.includes(item.tabId)
          && run.sessionIds[String(item.tabId)] === item.sessionId);
        await save(run);
      }
      const tabs = await refreshTabs(run);
      if (!tabs.length) {
        if (run.submitLease?.needsResultVerification) {
          await save(run);
          await report(run, 'Không còn tab nhưng vẫn có lượt submit cần xác minh; không tự chạy lại.', 'error');
          return { ok: false, code: 'needs_result_verification' };
        }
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
      await protectTabs(run, tabs);
      const states = await Promise.all(tabs.map(tab => inspect(run, tab)));
      for (let index = 0; index < tabs.length; index++) {
        const tab = tabs[index];
        if (!(await active(run))) return { ok: false, code: 'cancelled' };
        const state = states[index];
        const tabKey = String(tab.id);
        const pendingReload = run.haltedTabs[tabKey]?.stage === 'RELOAD_PENDING'
          ? run.haltedTabs[tabKey] : null;
        if (pendingReload) {
          const documentIdentityChanged = Boolean(
            (pendingReload.bootId && state?.bootId && state.bootId !== pendingReload.bootId)
            || (pendingReload.documentId && state?.documentId
              && state.documentId !== pendingReload.documentId)
          );
          const newDocumentReady = tab.status === 'complete' && !tab.pendingUrl && !tab.frozen && !tab.discarded
            && state?.ok && !state.autofillRunning && !state.waitingForResult
            && state.acceptedSessionId !== pendingReload.sessionId
            && documentIdentityChanged;
          if (newDocumentReady) {
            run.acknowledged = run.acknowledged.filter(id => id !== tab.id);
            run.acceptedTabs = run.acceptedTabs.filter(id => id !== tab.id);
            run.readyQueue = run.readyQueue.filter(item => item.tabId !== tab.id);
            delete run.readyTabs[tabKey];
            delete run.addressReady[tabKey];
            delete run.sessionIds[tabKey];
            delete run.haltedTabs[tabKey];
            run.phase = 'DISPATCH';
            run.nextDispatchAt = 0;
            await save(run);
            await report(run, 'Checkout đã tải lại; đang tự động kích hoạt lại F8 trên tab này.', 'running', tab.id);
          } else if (Date.now() - Number(pendingReload.at || 0) >= LEASE_RECOVERY_MS) {
            const attempts = Number(run.fieldReloadAttempts[tabKey] || 0);
            if (attempts < FIELD_RELOAD_MAX_ATTEMPTS) {
              run.fieldReloadAttempts[tabKey] = attempts + 1;
              run.haltedTabs[tabKey] = { ...pendingReload, at: Date.now(),
                stage: 'RELOAD_PENDING', reason: 'checkout_fields_not_found' };
              await save(run);
              await report(run, 'Checkout vẫn chưa dựng lại field; đang reload lại lần '
                + run.fieldReloadAttempts[tabKey] + '/' + FIELD_RELOAD_MAX_ATTEMPTS + '.', 'error', tab.id);
              try { await chrome.tabs.reload(tab.id); }
              catch (_) { await chrome.tabs.update(tab.id, { url: tab.url }); }
            } else {
              run.haltedTabs[tabKey] = { ...pendingReload, at: Date.now(),
                stage: 'HALTED_PRE_FINAL', reason: 'field_reload_exhausted' };
              detachTabInitialization(run, tab.id, pendingReload.sessionId);
              run.lastErrorCode = 'field_reload_exhausted';
              await save(run);
              await report(run, 'Checkout vẫn không có field sau 2 lần reload; đã cô lập tab và tiếp tục các tab còn lại.', 'error', tab.id);
            }
          }
          continue;
        }
        if (state?.addressReady === true && typeof state.sessionId === 'string'
          && state.sessionId === run.sessionIds[String(tab.id)]) {
          run.addressReady[String(tab.id)] = state.sessionId;
        }
        probeFailures.set(tab.id, state?.unavailable ? (probeFailures.get(tab.id) || 0) + 1 : 0);
        if (tab.discarded || discardedDuringRun.has(tab.id)) {
          discardedDuringRun.delete(tab.id);
          if (run.submitLease?.tabId === tab.id) {
            if (!run.submitLease.needsResultVerification) {
              run.submitLease.needsResultVerification = true;
              await report(run, 'Tab có lượt submit đã bị giải phóng; giữ lượt để xác minh kết quả.', 'error', tab.id);
            }
          } else {
            run.readyQueue = run.readyQueue.filter(item => item.tabId !== tab.id);
            delete run.readyTabs[String(tab.id)];
            const accepted = run.acceptedTabs.includes(tab.id) || run.acknowledged.includes(tab.id);
            if (accepted) {
              if (!run.acceptedTabs.includes(tab.id)) run.acceptedTabs.push(tab.id);
              if (!run.acknowledged.includes(tab.id)) run.acknowledged.push(tab.id);
              if (run.initializingTabId === tab.id) run.initializingTabId = null;
              if (!run.haltedTabs[String(tab.id)]) {
                run.haltedTabs[String(tab.id)] = {
                  sessionId: run.sessionIds[String(tab.id)] || null,
                  at: Date.now(), stage: 'HALTED_PRE_FINAL',
                  reason: 'tab_discarded', taxWaitCode: 'document_discarded'
                };
                await report(run, 'Tab đã bị trình duyệt giải phóng; giữ trạng thái đã nhận F8 và không tự điền lại.', 'error', tab.id);
              }
            }
          }
        }
        if (state?.offerUnavailable) {
          await closeOne(run, tab.id, 'Đã đóng tab có lỗi ไม่สามารถใช้ข้อเสนอนี้ได้.');
          continue;
        }
        if (state?.subscribeReady && !run.readyTabs[String(tab.id)]) {
          run.readyTabs[String(tab.id)] = Date.now();
          await save(run);
          await report(run, 'Tab đã sẵn sàng bấm สมัครใช้งาน; đang chờ kết quả.', 'running', tab.id);
        }
        const acceptedSession = typeof state?.sessionId === 'string'
          && state.sessionId === run.sessionIds[String(tab.id)];
        if ((state?.autofillRunning || acceptedSession) && !run.acknowledged.includes(tab.id)) {
          run.acknowledged.push(tab.id);
        }
        if ((state?.autofillRunning || acceptedSession || typeof state?.acceptedSessionId === 'string')
          && !run.acceptedTabs.includes(tab.id)) run.acceptedTabs.push(tab.id);
        const leaseOwnsTab = run.submitLease?.tabId === tab.id;
        const leaseAge = leaseOwnsTab
          ? Date.now() - Number(run.submitLease.dispatchedAt || run.submitLease.grantedAt || 0) : 0;
        if (leaseOwnsTab && !run.submitLease.needsResultVerification
          && state?.ok && !state.autofillRunning && !state.waitingForResult
          && leaseAge >= LEASE_RECOVERY_MS) {
          run.submitLease.needsResultVerification = true;
          run.submitLease.phase = 'verify_final';
          await save(run);
          await report(run, 'Lượt submit cũ chưa có kết quả chắc chắn; giữ quyền submit để xác minh và không tự chạy lại.', 'error', tab.id);
        }
        const currentSession = run.sessionIds[tabKey];
        const stateBelongsToAttempt = Boolean(currentSession)
          && (state?.sessionId === currentSession || state?.acceptedSessionId === currentSession);
        if (run.acknowledged.includes(tab.id) && stateBelongsToAttempt
          && state?.ok && !state.autofillRunning && !state.waitingForResult
          && !state.waitingForTax && !state.fillPending && !leaseOwnsTab
          && !run.haltedTabs[tabKey]) {
          const stopReason = String(state.stopReason || 'f8_stopped').slice(0, 80);
          const provenPreFinal = state.finalActionDispatched === false;
          detachTabInitialization(run, tab.id, currentSession);
          run.phase = 'DISPATCH';
          run.lastErrorCode = stopReason;

          if (!provenPreFinal) {
            if (!run.submitLease) {
              run.submitLease = {
                tabId: tab.id, sessionId: currentSession, token: null,
                phase: 'verify_final', needsResultVerification: true,
                synthetic: true, grantedAt: Date.now()
              };
            }
            run.haltedTabs[tabKey] = {
              sessionId: currentSession, at: Date.now(), stage: 'VERIFY_FINAL',
              reason: stopReason, taxWaitCode: String(state.taxWaitCode || 'unknown').slice(0, 80)
            };
            await save(run);
            await report(run, 'F8 dừng sau một trạng thái chưa chắc chắn; giữ quyền submit để xác minh và không khởi tạo thêm tab mới.', 'error', tab.id);
            continue;
          }

          if (stopReason === 'checkout_fields_not_found') {
            if (run.submitLease) {
              run.haltedTabs[tabKey] = {
                sessionId: currentSession, at: Date.now(), stage: 'HALTED_PRE_FINAL',
                reason: 'reload_deferred_by_submit_lease', taxWaitCode: stopReason
              };
              await save(run);
              await report(run, 'Tab cần reload nhưng đang có lượt submit cần xác minh; đã cô lập tab và không reload mù.', 'error', tab.id);
              continue;
            }
            const previousAttempts = Number(run.fieldReloadAttempts[tabKey] || 0);
            if (previousAttempts >= FIELD_RELOAD_MAX_ATTEMPTS) {
              run.haltedTabs[tabKey] = {
                sessionId: currentSession, at: Date.now(), stage: 'HALTED_PRE_FINAL',
                reason: 'field_reload_exhausted', taxWaitCode: 'checkout_fields_not_found'
              };
              await save(run);
              await report(run, 'Checkout vẫn không có field sau 2 lần reload; đã cô lập tab và tiếp tục các tab còn lại.', 'error', tab.id);
              continue;
            }
            const attempts = previousAttempts + 1;
            run.fieldReloadAttempts[tabKey] = attempts;
            run.haltedTabs[tabKey] = {
              sessionId: currentSession, at: Date.now(), stage: 'RELOAD_PENDING',
              reason: stopReason, taxWaitCode: stopReason,
              bootId: state.bootId || null, documentId: state.documentId || null
            };
            await save(run);
            await report(run, 'Checkout chưa dựng được field; đang reload riêng tab lỗi và các tab khác vẫn tiếp tục ('
              + attempts + '/' + FIELD_RELOAD_MAX_ATTEMPTS + ').', 'error', tab.id);
            try { await chrome.tabs.reload(tab.id); }
            catch (_) { await chrome.tabs.update(tab.id, { url: tab.url }); }
            wake(100);
            continue;
          }

          run.haltedTabs[tabKey] = {
            sessionId: currentSession, at: Date.now(), stage: 'HALTED_PRE_FINAL',
            reason: stopReason, taxWaitCode: String(state.taxWaitCode || 'unknown').slice(0, 80)
          };
          await save(run);
          await report(run, 'F8 đã dừng trước submit (' + stopReason
            + '); đã cô lập tab lỗi và tiếp tục các tab còn lại.', 'error', tab.id);
        }
      }
      const refreshed = await refreshTabs(run);
      if (!refreshed.length) {
        if (run.submitLease) {
          run.submitLease.needsResultVerification = true;
          run.submitLease.phase = 'verify_final';
          await save(run);
          await report(run, 'Các tab đã biến mất nhưng vẫn có lượt submit cần xác minh; giữ biên nhận và không tự chạy lại.', 'error');
          return { ok: false, code: 'needs_result_verification' };
        }
        await clear(run); await report(run, 'Tất cả tab checkout đều đã đóng do lỗi ưu đãi.', 'error');
        return { ok: false, code: 'all_tabs_failed' };
      }
      if (run.dispatchingTabId && !pendingStarts.has(run.dispatchingTabId)) run.dispatchingTabId = null;
      await save(run);
      if (run.initializingTabId && (!refreshed.some(tab => tab.id === run.initializingTabId)
        || (run.sessionIds[String(run.initializingTabId)]
          && run.addressReady[String(run.initializingTabId)] === run.sessionIds[String(run.initializingTabId)]))) {
        run.initializingTabId = null;
        await save(run);
      }
      if (!run.initializingTabId) {
        // Adopt an in-flight initializer from a worker/release that had not yet
        // persisted this gate. An F8 acknowledgement is not address evidence.
        const unfinished = refreshed.find(tab => {
          const session = run.sessionIds[String(tab.id)];
          const index = tabs.findIndex(item => item.id === tab.id);
          return session && run.acknowledged.includes(tab.id) && states[index]?.autofillRunning
            && run.addressReady[String(tab.id)] !== session;
        });
        if (unfinished) { run.initializingTabId = unfinished.id; await save(run); }
      }
      const pending = refreshed.filter(tab => !run.acknowledged.includes(tab.id)
        && !run.acceptedTabs.includes(tab.id) && !run.haltedTabs[String(tab.id)]);
      const eligible = pending.filter(tab => (!run.initializingTabId || tab.id === run.initializingTabId)
        && tab.status === 'complete' && !tab.frozen && !tab.discarded)
        .sort((left, right) => (Number(run.attempts[String(left.id)] || 0)
          - Number(run.attempts[String(right.id)] || 0))
          || (run.tabIds.indexOf(left.id) - run.tabIds.indexOf(right.id)));
      const next = eligible[0];
      if (next && !run.submitLease && !run.readyQueue.length && !run.dispatchingTabId && Date.now() >= run.nextDispatchAt) {
        await launchStart(run, next);
      } else if (run.phase !== 'MONITOR') {
        if (!pending.length && !run.initializingTabId) {
          run.phase = 'MONITOR';
          await save(run);
          await report(run, 'Tất cả tab đã xác nhận postal code và จังหวัด; tiếp tục theo dõi nền.');
        }
      }
      await grantNextSubmit(run);
      const latestRun = await read();
      if (latestRun && !latestRun.dispatchingTabId) {
        // Healthy background tabs do not need foreground rotation. Recover only
        // a suspended/unresponsive page, without stealing an active submit turn.
        const candidate = refreshed.find(tab => (!latestRun.submitLease || latestRun.submitLease.tabId === tab.id)
          && (!latestRun.initializingTabId || latestRun.initializingTabId === tab.id)
          && (tab.frozen || tab.discarded || (tab.status === 'complete' && probeFailures.get(tab.id) >= 2))
          && Date.now() - (lastRecoveryAt.get(tab.id) || 0) >= LEASE_RECOVERY_MS);
        if (candidate) {
          lastRecoveryAt.set(candidate.id, Date.now());
          await activateTab(candidate.id);
        }
      }
      wake();
      return { ok: true, code: run.phase === 'MONITOR' ? 'monitoring' : 'dispatching' };
    }
    function resume() {
      // A burst shares one queued/in-flight scan instead of serializing hundreds.
      if (scanInFlight) return scanInFlight;
      const scan = queue(async () => {
        const run = await read();
        if (!run) {
          clearTimeout(timer);
          clearTimeout(rotationTimer); rotationTimer = null;
          if (!await restoreProtection()) { await ensureAlarm(); wake(); }
          else { await chrome.alarms?.clear(ALARM_NAME); alarmReady = false; }
          return;
        }
        await ensureAlarm();
        scheduleRotation();
        try { return await pump(run); }
        catch (error) {
          await recover(error);
          return { ok: false, code: 'coordinator_error', error: String(error?.message || error) };
        }
      });
      scanInFlight = scan.finally(() => { scanInFlight = null; });
      return scanInFlight;
    }
    function handleTabUpdated(tabId, changeInfo = {}) {
      if (!changeInfo.url && !changeInfo.status && typeof changeInfo.frozen !== 'boolean'
        && typeof changeInfo.discarded !== 'boolean' && changeInfo.autoDiscardable !== true) return Promise.resolve();
      if (ownedTabs.size && !ownedTabs.has(tabId)) return Promise.resolve();
      // Preserve a short-lived discard even if the user restores the tab before
      // the debounced scan reads tabs.get().
      if (changeInfo.discarded === true) discardedDuringRun.add(tabId);
      // Debounce only page lifecycle events. Submit grant/result messages remain
      // immediate on the serialized queue; the 5-second fallback stays intact.
      if (eventTimer === null) {
        eventTimer = setTimeout(() => {
          eventTimer = null;
          resume().catch(() => {});
        }, 100);
        eventTimer?.unref?.();
      }
      return Promise.resolve();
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
            // Explicit existing-workflow resume retries only persistence;
            // CLOSING never replays a payment submit.
            if (existing.phase === 'CLOSING' && existing.cardSaveRetry) {
              delete existing.cardSaveRetry;
              delete existing.lastCardErrorCode;
              await save(existing);
            }
            await ensureAlarm();
            scheduleRotation();
            const addedTabs = await adoptCheckoutTabs(existing);
            const outcome = await pump(existing);
            const current = await read();
            if (current) {
              const code = current.phase === 'MONITOR' ? 'resumed_monitoring'
                : current.phase === 'CLOSING' ? 'resumed_closing' : 'resumed_dispatching';
              await report(current, 'Ctrl+Shift+5 đã tiếp tục luồng hiện có: '
                + current.acknowledged.length + '/' + current.tabIds.length + ' tab đã nhận F8'
                + (addedTabs ? '; đã nhận thêm ' + addedTabs + ' tab checkout mới.' : '.'),
              'running', Number.isInteger(anchorTab?.id) ? anchorTab.id : current.anchorTabId);
              return { ...progress(current, code, addedTabs), pumpCode: outcome?.code || 'unknown' };
            }
            // A stale workflow can be cleared by pump after its tracked tabs
            // disappear. Continue in this same request so the caller does not
            // need to press Ctrl+Shift+5 a second time.
          }
          const allTabs = (await chrome.tabs.query({})).filter(tab => Number.isInteger(tab.id) && isCheckoutUrl(tab.url));
          allTabs.sort((left, right) => (left.windowId - right.windowId) || (left.index - right.index));
          if (!allTabs.length) return { ok: false, code: 'no_checkout_tabs', error: 'Không tìm thấy tab checkout trong profile.' };
          cancelRequested = false;
          const run = { id: 'multi-f8-' + crypto.randomUUID(), version: 3,
            anchorTabId: Number.isInteger(anchorTab?.id) ? anchorTab.id : allTabs[0].id,
            tabIds: allTabs.map(tab => tab.id), acknowledged: [], sessionIds: {}, attempts: {},
            acceptedTabs: [],
            readyTabs: {}, phase: 'DISPATCH', nextDispatchAt: 0, startedAt: Date.now(), winnerTabId: null,
            dispatchingTabId: null, dispatchStartedAt: 0, scanIndex: 0,
            readyQueue: [], submitLease: null, initializingTabId: null, addressReady: {}, haltedTabs: {} };
          run.fieldReloadAttempts = {};
          await save(run); await ensureAlarm();
          scheduleRotation();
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
        const tabKey = String(tabId);
        const removedLease = run.submitLease?.tabId === tabId ? run.submitLease : null;
        run.tabIds = run.tabIds.filter(id => id !== tabId);
        run.acknowledged = run.acknowledged.filter(id => id !== tabId);
        run.acceptedTabs = run.acceptedTabs.filter(id => id !== tabId);
        run.readyQueue = run.readyQueue.filter(item => item.tabId !== tabId);
        delete run.sessionIds[tabKey];
        delete run.attempts[tabKey];
        delete run.readyTabs[tabKey];
        delete run.addressReady[tabKey];
        delete run.haltedTabs[tabKey];
        delete run.fieldReloadAttempts[tabKey];
        if (run.initializingTabId === tabId) run.initializingTabId = null;
        if (run.dispatchingTabId === tabId) run.dispatchingTabId = null;
        if (removedLease) {
          run.submitLease = {
            ...removedLease,
            needsResultVerification: true,
            tabClosed: true,
            phase: 'verify_final'
          };
          run.lastErrorCode = 'submit_tab_closed_unverified';
        }
        if (!run.tabIds.length) {
          if (run.submitLease) {
            run.submitLease.needsResultVerification = true;
            run.submitLease.tabClosed = true;
            run.submitLease.phase = 'verify_final';
            await save(run);
            await report(run, 'Tab giữ lượt submit đã đóng khi kết quả chưa rõ; giữ biên nhận để không tự submit lại.', 'error');
          } else {
            await clear(run); await report(run, 'Không còn tab checkout nào để theo dõi.', 'error');
          }
          return;
        }
        await save(run); wake(0);
      });
    }
    return Object.freeze({ start, cancel, resume, rotateTabs, getActive: read, handleSubmitMessage,
      handleTabUpdated,
      handleTabRemoved: handleRemoved, handleAlarm: alarm => alarm.name === ALARM_NAME ? resume() : Promise.resolve() });
  }
  globalThis.__SAF_MULTI_TAB_F8_FACTORY__ = Object.freeze({
    create, isCheckoutUrl, isSuccessUrl, STORAGE_KEY, PROTECTION_KEY, ALARM_NAME,
    SCAN_INTERVAL_MS, ROTATION_INTERVAL_MS, LEASE_RECOVERY_MS
  });
})();
