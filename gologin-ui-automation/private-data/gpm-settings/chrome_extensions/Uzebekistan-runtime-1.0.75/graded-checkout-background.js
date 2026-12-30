(() => {
  'use strict';
  const STORAGE_KEY = '_safGradedCheckoutWorkflow';
  const DONE_KEY_PREFIX = '_safGradedDone_';
  const PRICING_URL = 'https://chatgpt.com/#pricing';
  const MIN_ACCEPTED_SCORE = 96;
  const PRE_DISPATCH_ERRORS = new Set([
    'click_target_changed', 'click_target_unavailable',
    'click_target_obscured', 'click_target_not_focusable'
  ]);
  const REPEAT_START_GUARD_MS = 1500;
  const WAIT_LABELS = Object.freeze({
    WAIT_OFFER: 'đang chờ nút รับสิทธิ์ฟรี',
    WAIT_CHECKOUT: 'đang chờ link checkout',
    WAIT_BACK: 'đang chờ nút quay lại pricing',
    RETURNING: 'đang quay lại pricing',
    WAIT_UI: 'đang giữ link checkout đã chọn',
    STARTING_F8: 'đang giữ link checkout đã chọn'
  });
  const OFFER_PAGE_FILES = Object.freeze(['plus-checkout-shared.js', 'plus-checkout-content.js']);

  function isPricingUrl(value) {
    try {
      const url = new URL(String(value || ''));
      return url.protocol === 'https:' && url.hostname === 'chatgpt.com'
        && !url.username && !url.password && !url.port && url.pathname === '/'
        && /^#pricing(?:$|[?&])/i.test(url.hash);
    } catch (_) { return false; }
  }

  function isOtherCheckout(value) {
    try {
      const url = new URL(String(value || ''));
      if (url.protocol !== 'https:') return false;
      if (url.hostname === 'chatgpt.com' && /^\/checkout\//.test(url.pathname)) return true;
      return ['checkout.stripe.com', 'pay.openai.com'].includes(url.hostname)
        && (/cs_live_/i.test(url.href) || /^\/(?:c\/pay|checkout)\//i.test(url.pathname));
    } catch (_) { return false; }
  }

  function isSelectedGrade(grade) {
    return grade?.redFlagCount === 0 && grade.tier === 'S'
      && Number.isFinite(grade.score) && grade.score >= MIN_ACCEPTED_SCORE;
  }

  function create(deps) {
    let serial = Promise.resolve();
    let startInFlight = false;
    let cancelRequested = false;
    let activeTabId = null;
    const storage = chrome.storage.session;

    function queue(task) {
      const next = serial.catch(() => {}).then(task);
      serial = next.catch(() => {});
      return next;
    }

    async function read() {
      const data = await storage.get(STORAGE_KEY);
      const run = data[STORAGE_KEY] || null;
      if (run) activeTabId = run.tabId;
      return run;
    }

    async function save(run) {
      activeTabId = run.tabId;
      await storage.set({ [STORAGE_KEY]: { ...run, updatedAt: Date.now() } });
    }

    async function report(run, message, type = 'running') {
      try { await deps.report(message, type, { source: 'graded-checkout', tabId: run.tabId, sessionId: run.id }); }
      catch (_) {}
    }

    async function tell(tabId, message) {
      try { return await chrome.tabs.sendMessage(tabId, message); }
      catch (_) { return null; }
    }

    async function stop(run, message, type = 'error') {
      const current = await read();
      if (!current || current.id !== run.id) return;
      await storage.remove(STORAGE_KEY);
      activeTabId = null;
      await tell(run.tabId, { action: 'SAF_GRADED_CLEANUP', runId: run.id });
      await report(run, message, type);
    }

    async function finishSelected(run, grade) {
      await storage.set({ [DONE_KEY_PREFIX + run.tabId]: { identifier: grade.identifier } });
      await stop(run, 'Đã chọn link OAICS hạng ' + grade.tier + ' (' + grade.score
        + ' điểm). Bạn có thể tự thao tác trên trang checkout.', 'done');
      await tell(run.tabId, { action: 'SAF_GRADED_SHOW_DONE', identifier: grade.identifier });
      return { ok: true, code: 'grade_selected', tier: grade.tier, score: grade.score };
    }

    async function sendToPage(run, tab, message, files) {
      const first = await tell(run.tabId, message);
      if (first?.ok) return first;
      if (first) {
        if (['pricing_not_ready', 'checkout_changed'].includes(first.code)) {
          return { ok: true, code: 'page_not_ready' };
        }
        await stop(run, 'Không thể tiếp tục trên trang: ' + (first.error || first.code || 'lỗi không xác định'));
        return { ok: false, code: first.code || 'page_listener_failed' };
      }
      if (tab.status === 'loading') return { ok: true, code: 'waiting_page_load' };

      try {
        await chrome.scripting.executeScript({ target: { tabId: run.tabId }, files: Array.from(files) });
        const current = await chrome.tabs.get(run.tabId);
        const stillOnTarget = message.action === 'SAF_GRADED_WAIT_OFFER'
          ? isPricingUrl(current?.url)
          : deps.grade(current?.url)?.identifier === run.identifier;
        if (!stillOnTarget) return { ok: true, code: 'page_changed' };
        if (cancelRequested) {
          await stop(run, 'Đã dừng tìm link checkout.', 'done');
          return { ok: false, code: 'cancelled' };
        }
        const retry = await tell(run.tabId, message);
        if (retry?.ok) return retry;
        if (retry && ['pricing_not_ready', 'checkout_changed'].includes(retry.code)) {
          return { ok: true, code: 'page_not_ready' };
        }
        throw new Error(retry?.error || retry?.code || 'không nhận được phản hồi từ trang');
      } catch (error) {
        let current = null;
        try { current = await chrome.tabs.get(run.tabId); } catch (_) {}
        if (current?.status === 'loading' || (current?.url && current.url !== tab.url)) {
          return { ok: true, code: 'waiting_page_load' };
        }
        await stop(run, 'Không nạp được chức năng trên trang. Hãy tải lại trang ChatGPT: '
          + String(error?.message || error).slice(0, 120));
        return { ok: false, code: 'page_injection_failed' };
      }
    }

    async function inspect(run, tab) {
      if (!run || !tab || tab.id !== run.tabId) return { ok: false, code: 'wrong_tab' };
      const url = String(tab.url || '');
      if (run.state === 'RETURNING' && isPricingUrl(url)) {
        run.state = 'WAIT_OFFER';
        run.attempt += 1;
        await save(run);
        await report(run, 'Đã quay lại pricing; đang chờ nút รับสิทธิ์ฟรี.');
      }
      if (run.state === 'WAIT_OFFER') {
        if (isPricingUrl(url)) {
          return sendToPage(run, tab, { action: 'SAF_GRADED_WAIT_OFFER', runId: run.id }, OFFER_PAGE_FILES);
        }
        return { ok: true, code: 'waiting_offer' };
      }
      if (run.state === 'WAIT_CHECKOUT') {
        const grade = deps.grade(url);
        if (grade) {
          run.identifier = grade.identifier;
          run.tier = grade.tier;
          run.score = grade.score;
          if (isSelectedGrade(grade)) {
            return finishSelected(run, grade);
          } else {
            run.state = 'WAIT_BACK';
            await save(run);
            await report(run, 'Link OAICS hạng ' + grade.tier + ' (' + grade.score
              + ' điểm); đang chờ nút quay lại pricing.');
          }
        } else if (isOtherCheckout(url)) {
          await stop(run, 'Checkout không phải dạng OAICS; đã dừng quy trình.');
          return { ok: false, code: 'non_oaics_checkout' };
        } else {
          return { ok: true, code: 'waiting_checkout' };
        }
      }
      if (run.state === 'WAIT_UI' || run.state === 'STARTING_F8') {
        const grade = deps.grade(url);
        if (!isSelectedGrade(grade) || grade.identifier !== run.identifier) {
          await stop(run, 'Trang checkout đã thay đổi; đã dừng để tránh thao tác nhầm.');
          return { ok: false, code: 'checkout_changed' };
        }
        return finishSelected(run, grade);
      }
      if (run.state === 'WAIT_BACK') {
        const grade = deps.grade(url);
        if (!grade || grade.identifier !== run.identifier) {
          await stop(run, 'Trang checkout đã thay đổi; đã dừng để tránh thao tác nhầm.');
          return { ok: false, code: 'checkout_changed' };
        }
        return sendToPage(run, tab, {
          action: 'SAF_GRADED_WAIT_BACK',
          runId: run.id, identifier: run.identifier
        }, OFFER_PAGE_FILES);
      }
      return { ok: true, code: run.state.toLowerCase() };
    }

    async function start(tab, options = {}) {
      if (!storage) return { ok: false, code: 'session_storage_unavailable', error: 'Bộ nhớ phiên của extension không khả dụng.' };
      if (startInFlight) return { ok: true, code: 'already_starting' };
      startInFlight = true;
      try {
        return await queue(async () => {
          let existing = await read();
          const target = await deps.getTab(tab);
          if (!Number.isInteger(target?.id)) {
            return { ok: false, code: 'tab_missing', error: 'Không tìm thấy tab để mở pricing.' };
          }
          if (existing) {
            let owner = null;
            try { owner = await chrome.tabs.get(existing.tabId); } catch (_) {}
            if (!owner) {
              await storage.remove(STORAGE_KEY);
              activeTabId = null;
              existing = null;
            } else {
              if (owner.id === target.id && ['WAIT_UI', 'STARTING_F8'].includes(existing.state)) {
                return inspect(existing, owner);
              }
              const canResume = owner.id === target.id && existing.state === 'WAIT_OFFER'
                && !isPricingUrl(owner.url) && owner.status !== 'loading'
                && Date.now() - Number(existing.startedAt || 0) >= REPEAT_START_GUARD_MS;
              if (canResume) {
                await report(existing, 'Đã nhận Ctrl+Shift+9; đang mở lại trang pricing.');
                try {
                  const navigated = await chrome.tabs.update(existing.tabId, { url: PRICING_URL });
                  const inspected = navigated ? await inspect(existing, navigated) : null;
                  if (inspected?.ok === false) return inspected;
                  return { ok: true, code: 'resumed_pricing', runId: existing.id };
                } catch (error) {
                  await stop(existing, 'Không mở lại được trang pricing: ' + (error?.message || error));
                  return { ok: false, code: 'pricing_navigation_failed' };
                }
              }
              const label = WAIT_LABELS[existing.state] || 'đang chạy';
              if (owner.id === target.id) {
                await report(existing, 'Đã nhận Ctrl+Shift+9; quy trình ' + label + '. Bấm Stop để dừng.');
                if (existing.state === 'WAIT_OFFER' && isPricingUrl(owner.url)) await inspect(existing, owner);
              } else {
                try {
                  await deps.report('Quy trình Ctrl+Shift+9 đang chạy trong một tab khác. Bấm Stop ở tab đó để dừng.', 'running', {
                    source: 'graded-checkout', tabId: target.id, sessionId: existing.id
                  });
                } catch (_) {}
              }
              return { ok: true, code: 'already_running', runId: existing.id };
            }
          }
          if (await deps.otherWorkflowActive(target)) {
            return { ok: false, code: 'other_workflow_running', error: 'Quy trình Ctrl+Shift+8 đang chạy trong tab này.' };
          }
          await storage.remove(DONE_KEY_PREFIX + target.id);
          await tell(target.id, { action: 'SAF_GRADED_CLEAR_DONE' });
          const run = {
            id: 'grade-' + crypto.randomUUID(), tabId: target.id, state: 'WAIT_OFFER',
            attempt: 1, source: String(options.source || 'shortcut'),
            startedAt: Date.now(), identifier: '', tier: '', score: null
          };
          cancelRequested = false;
          await save(run);
          await report(run, 'Đang mở trang pricing để tìm link hạng S từ 96 điểm, không có cờ đỏ.');
          try {
            const navigated = await chrome.tabs.update(run.tabId, { url: PRICING_URL });
            const inspected = navigated ? await inspect(run, navigated) : null;
            if (inspected?.ok === false) return inspected;
          } catch (error) {
            await stop(run, 'Không mở được trang pricing: ' + (error?.message || error));
            return { ok: false, code: 'pricing_navigation_failed' };
          }
          return { ok: true, code: 'started', runId: run.id };
        });
      } finally { startInFlight = false; }
    }

    async function handleMessage(message, sender = {}) {
      if (message.action === 'SAF_GRADED_GET_DONE') {
        if (sender.id !== chrome.runtime.id || !Number.isInteger(sender.tab?.id)
          || (Number.isInteger(sender.frameId) && sender.frameId !== 0)) return { ok: false };
        const data = await storage.get(DONE_KEY_PREFIX + sender.tab.id);
        const identifier = data[DONE_KEY_PREFIX + sender.tab.id]?.identifier;
        const grade = deps.grade(sender.url || sender.tab.url);
        return { ok: true, identifier: grade?.identifier === identifier ? identifier : null };
      }
      if (message.action === 'SAF_GRADED_CANCEL') {
        if (activeTabId === null) await read();
        if (!Number.isInteger(message.targetTabId) || message.targetTabId === activeTabId) cancelRequested = true;
      }
      return queue(async () => {
        const run = await read();
        if (!run) return { ok: false, code: 'no_active_workflow' };
        if (message.action === 'SAF_GRADED_CANCEL') {
          if (Number.isInteger(message.targetTabId) && message.targetTabId !== run.tabId) {
            return { ok: false, code: 'wrong_tab' };
          }
          await stop(run, 'Đã dừng tìm link checkout.', 'done');
          return { ok: true, code: 'cancelled' };
        }
        if (sender.id !== chrome.runtime.id || sender.tab?.id !== run.tabId
          || (Number.isInteger(sender.frameId) && sender.frameId !== 0)
          || (message.runId && message.runId !== run.id)) {
          return { ok: false, code: 'sender_rejected' };
        }
        let tab;
        try { tab = await chrome.tabs.get(run.tabId); }
        catch (_) {
          await stop(run, 'Tab checkout đã đóng; đã dừng quy trình.');
          return { ok: false, code: 'tab_closed' };
        }
        if (message.action === 'SAF_GRADED_PAGE_READY') return inspect(run, tab);
        if (message.action === 'SAF_GRADED_OFFER_CLICK') {
          if (run.state !== 'WAIT_OFFER' || !isPricingUrl(tab.url)) {
            return { ok: false, code: 'workflow_changed' };
          }
          // Persist before dispatch. If delivery is ambiguous, never click again.
          run.state = 'WAIT_CHECKOUT';
          await save(run);
          const result = await deps.clickOffer(run, message, sender);
          if (!result?.ok && PRE_DISPATCH_ERRORS.has(result?.code)) {
            run.state = 'WAIT_OFFER';
            await save(run);
            return result;
          }
          if (!result?.ok && !['trusted_click_failed', 'click_target_inspection_failed'].includes(result?.code)) {
            await stop(run, 'Không bấm được nút ưu đãi: ' + (result?.code || 'unknown'));
            return result || { ok: false, code: 'offer_click_failed' };
          }
          await report(run, 'Đã gửi thao tác chọn ưu đãi; đang chờ link checkout.');
          return { ok: true, code: result?.ok ? 'clicked' : 'click_outcome_unknown' };
        }
        if (message.action === 'SAF_GRADED_BACK_READY') {
          const grade = deps.grade(tab.url);
          if (run.state !== 'WAIT_BACK' || !grade || grade.identifier !== run.identifier
            || message.identifier !== run.identifier) return { ok: false, code: 'checkout_changed' };
          run.state = 'RETURNING';
          await save(run);
          return { ok: true, code: 'back_allowed' };
        }
        if (message.action === 'SAF_GRADED_UI_READY') {
          if (!['WAIT_UI', 'STARTING_F8'].includes(run.state) || message.identifier !== run.identifier) {
            return { ok: false, code: 'checkout_changed' };
          }
          // Ignore the old automatic F8 handoff and finish a previous run safely.
          return inspect(run, tab);
        }
        if (message.action === 'SAF_GRADED_CONTENT_ERROR') {
          await stop(run, 'Đã dừng quy trình: ' + String(message.error || 'lỗi giao diện').slice(0, 180));
          return { ok: false, code: 'content_error' };
        }
        return { ok: false, code: 'unsupported_message' };
      });
    }

    async function handleTabUpdated(tabId) {
      return queue(async () => {
        const run = await read();
        if (!run || run.tabId !== tabId) return;
        let tab;
        try { tab = await chrome.tabs.get(tabId); } catch (_) { return; }
        await inspect(run, tab);
      });
    }

    async function handleTabRemoved(tabId) {
      return queue(async () => {
        await storage.remove(DONE_KEY_PREFIX + tabId);
        const run = await read();
        if (run?.tabId === tabId) await stop(run, 'Tab đã đóng; đã dừng tìm link.', 'done');
      });
    }

    return Object.freeze({ start, handleMessage, handleTabUpdated, handleTabRemoved, getActive: read });
  }

  globalThis.__SAF_GRADED_CHECKOUT_FACTORY__ = Object.freeze({ create, isPricingUrl, isOtherCheckout, STORAGE_KEY });
})();
