// ============================================================
// content.js — Content Script  (injected into chkr.cc pages)
//
// CONFIG is defined in config.js, which is listed first in the
// manifest's content_scripts array and therefore runs before this file.
//
// Flow:
//   1. Notify background: CONTENT_READY
//   2. Background returns { managed: true, slot: N } in the same response
//   3. Run the full automation (modal → fill → submit → start)
//   4. Watch #liveResults with MutationObserver
//   5. On each new Live row: parse → deduplicate → send RESULT_FOUND
// ============================================================

(function () {
  'use strict';

  const LOG = '[Content]';

  // Per-tab dedup: results already forwarded in this tab's lifetime
  const sentResults       = new Set();
  let   scraperObserver   = null;
  let   automationStarted = false;

  // ─── Logging ──────────────────────────────────────────────────────────────

  function log(...a)  { if (CONFIG.debug) console.log(LOG,  ...a); }
  function warn(...a) { console.warn(LOG, ...a); }
  function err(...a)  { console.error(LOG, ...a); }
  function sleep(ms)  { return new Promise((r) => setTimeout(r, ms)); }

  // ─── DOM helpers ──────────────────────────────────────────────────────────

  function isVisible(el) {
    if (!(el instanceof Element)) return false;
    const s = window.getComputedStyle(el);
    const r = el.getBoundingClientRect();
    return (
      s.display     !== 'none'   &&
      s.visibility  !== 'hidden' &&
      s.opacity     !== '0'      &&
      r.width  > 0  &&
      r.height > 0
    );
  }

  /**
   * waitForAnySelector(selectors, timeoutMs, requireVisible)
   * Resolves with the first element matching any of the given CSS selectors.
   * When requireVisible is true, only resolves for elements that pass isVisible().
   */
  function waitForAnySelector(selectors, timeoutMs, requireVisible) {
    const sels = (Array.isArray(selectors) ? selectors : [selectors]).filter(Boolean);
    const ms   = timeoutMs || CONFIG.timing.defaultTimeoutMs;

    return new Promise((resolve, reject) => {
      const find = () => {
        for (const sel of sels) {
          try {
            if (requireVisible) {
              const match = Array.from(document.querySelectorAll(sel)).find(isVisible);
              if (match) return match;
            } else {
              const el = document.querySelector(sel);
              if (el) return el;
            }
          } catch (_) { /* skip invalid selector */ }
        }
        return null;
      };

      // Already in DOM?
      const initial = find();
      if (initial) return resolve(initial);

      const observer = new MutationObserver(() => {
        const found = find();
        if (found) {
          observer.disconnect();
          clearTimeout(tid);
          resolve(found);
        }
      });

      const tid = setTimeout(() => {
        observer.disconnect();
        reject(new Error(`Timeout (${ms} ms) waiting for: ${sels.join(' | ')}`));
      }, ms);

      observer.observe(document.documentElement, {
        childList:       true,
        subtree:         true,
        attributes:      true,
        attributeFilter: ['class', 'style', 'hidden', 'aria-hidden'],
      });
    });
  }

  /**
   * clickElement(el, label)
   * Fires the full mouse-event sequence expected by most JS frameworks.
   */
  function clickElement(el, label) {
    if (!el) throw new Error('Cannot click null element: ' + label);
    el.scrollIntoView({ block: 'center', inline: 'center' });
    ['mouseover', 'mousedown', 'mouseup'].forEach((type) =>
      el.dispatchEvent(new MouseEvent(type, { bubbles: true }))
    );
    el.click();
    log('Clicked:', label);
  }

  /**
   * setInputValue(el, value)
   * Sets a value in a way that triggers React / Vue / Angular change detection.
   */
  function setInputValue(el, value) {
    if (!el) throw new Error('Cannot set value on null element');
    const text = String(value ?? '');
    el.focus();

    // <select> — find matching option
    if (el instanceof HTMLSelectElement) {
      const opt = Array.from(el.options).find(
        (o) => o.value === text || o.textContent.trim() === text
      );
      if (opt) el.value = opt.value;
      el.dispatchEvent(new Event('input',  { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      el.dispatchEvent(new Event('blur',   { bubbles: true }));
      log('Selected option:', el.value, 'in', el.id || el.name);
      return;
    }

    // <input> / <textarea> — use native setter to bypass React's synthetic system
    const proto  = el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) setter.call(el, text);
    else        el.value = text;

    el.dispatchEvent(new InputEvent('input',  { bubbles: true, cancelable: true, inputType: 'insertText', data: text }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.dispatchEvent(new Event('blur',   { bubbles: true }));
    log('Filled', el.id || el.name || el.tagName, '=', text);
  }

  // ─── Automation flow ──────────────────────────────────────────────────────

  async function runAutomation(slot, settings) {
    if (automationStarted) { warn('Automation already started on this tab.'); return; }
    automationStarted = true;
    log('▶ Auto-run start  (slot', slot + 1, ')');

    try {
      // 1. Ensure DOM is interactive
      if (document.readyState === 'loading') {
        await new Promise((r) => document.addEventListener('DOMContentLoaded', r, { once: true }));
      }
      await sleep(300);

      // Nhánh xử lý: Nếu tạo thẻ từ Python -> Điền thẳng vào #cc và chạy
      if (settings && settings.mode === 'python') {
        log('Chế độ Python: Yêu cầu Background gọi local server để sinh thẻ mới riêng cho tab này...');
        
        const res = await new Promise((resolve) => {
          chrome.runtime.sendMessage({ type: 'FETCH_PYTHON_CARDS' }, resolve);
        });

        if (!res || !res.ok) {
          err('Lỗi khi sinh thẻ từ Python cho tab này:', res?.error);
          return;
        }

        const finalCardsToSubmit = res.cards;
        if(!finalCardsToSubmit) {
             log('Không có thẻ để điền. Dừng auto.');
             return;
        }

        // Tìm thẻ textarea có id="cc"
        const textarea = await waitForAnySelector('#cc, textarea.mono-text, textarea[placeholder*="455225"]', CONFIG.timing.defaultTimeoutMs);
        setInputValue(textarea, finalCardsToSubmit);
        await sleep(500);

        // Tìm nút start/submit và bấm
        // Lấy từ config.js nếu có, hoặc dùng selectors cơ bản
        const startBtn = await waitForAnySelector(
          CONFIG.selectors.startButton || ['#start', 'button#btn-start', 'button.btn'],
          CONFIG.timing.defaultTimeoutMs
        );
        clickElement(startBtn, 'Nút bắt đầu check');
        
        await sleep(CONFIG.timing.afterSubmitMs);
        await startScraper();
        return;
      }

      // 2. Click the button that opens the modal — must be visible before clicking
      log('Waiting for modal trigger…');
      const modalTrigger = await waitForAnySelector(
        CONFIG.selectors.modalTrigger,
        CONFIG.timing.defaultTimeoutMs,
        true   // requireVisible — don't click a hidden button
      );
      clickElement(modalTrigger, 'modal trigger');
      await sleep(CONFIG.timing.afterClickMs);

      // 3. Wait for modal — require it to be visible so hidden modals don't match
      log('Waiting for modal…');
      const modal = await waitForAnySelector(
        CONFIG.selectors.modalRoot,
        CONFIG.timing.modalTimeoutMs,
        true   // requireVisible
      );
      log('Modal is open.');
      await sleep(200);

      // 4. Fill each form field — prefer queries scoped within the modal
      for (const field of CONFIG.fillFields) {
        // Skip fields intentionally left empty (value '' means "use site default")
        if (field.value === '' || field.value == null) {
          log(`Field "${field.key}" value is empty — leaving site default.`);
          continue;
        }
        try {
          // Try modal scope first, fall back to document-wide
          let el = null;
          for (const sel of (Array.isArray(field.selectors) ? field.selectors : [field.selectors])) {
            try { el = modal.querySelector(sel); if (el) break; } catch (_) {}
          }
          if (!el) el = await waitForAnySelector(field.selectors, CONFIG.timing.fieldTimeoutMs);
          setInputValue(el, field.value);
          await sleep(75);
        } catch (e) {
          warn(`Field "${field.key}" not found — skipping:`, e.message);
        }
      }

      // 5. Find and click the submit / generate button
      let submitBtn = null;

      // 5a. Try the explicit selector list first
      for (const sel of CONFIG.selectors.submitInModal) {
        try {
          const candidate = modal.querySelector(sel) || document.querySelector(sel);
          if (!candidate || !isVisible(candidate)) continue;
          const text = (candidate.innerText || candidate.textContent || '').trim().toLowerCase();
          if (['close', 'cancel', 'stop'].some((w) => text.includes(w))) continue;
          submitBtn = candidate;
          break;
        } catch (_) { /* skip invalid selector */ }
      }

      // 5b. Fallback: find a visible button whose label matches submitButtonText
      if (!submitBtn) {
        const allBtns = Array.from(
          modal.querySelectorAll('button, a, input[type="submit"], [role="button"]')
        );
        submitBtn = allBtns.find((btn) => {
          if (!isVisible(btn)) return false;
          const t = (btn.innerText || btn.textContent || '').trim().toLowerCase();
          return CONFIG.submitButtonText.some((kw) => t.includes(kw));
        }) || null;
      }

      if (submitBtn) {
        clickElement(submitBtn, 'submit/generate');
      } else {
        // 5c. Last resort: programmatically submit the nearest <form>
        const form = modal.querySelector('form');
        if (form) {
          typeof form.requestSubmit === 'function'
            ? form.requestSubmit()
            : form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
          log('Submitted modal form as fallback.');
        } else {
          throw new Error('No submit button or form found inside the modal.');
        }
      }

      await sleep(CONFIG.timing.afterSubmitMs);

      // 6. Click the Start button
      log('Waiting for start button…');
      const startBtn = await waitForAnySelector(
        CONFIG.selectors.startButton,
        CONFIG.timing.defaultTimeoutMs
      );
      clickElement(startBtn, 'start button');

      // 7. Begin live-results scraping
      await startScraper();

      log('✅ Automation complete  (slot', slot + 1, ')');
    } catch (e) {
      err('❌ Automation failed:', e.message, e);
      // Reset flag so the tab can be retried if notifyReady is called again
      automationStarted = false;
    }
  }

  // ─── Live result scraper ──────────────────────────────────────────────────

  /**
   * Checks whether a result <div> is flagged as "Live" by the site.
   * Normalises inline style strings before comparing so minor formatting
   * differences (spaces around `:`) do not cause misses.
   * ★ ADJUST CONFIG.scraper.liveIndicator if the site changes its markup.
   */
  function isLiveEntry(div) {
    const { tag, style: styleSnippet, text: indicatorText } = CONFIG.scraper.liveIndicator;
    const nodes = div.querySelectorAll(tag || 'b');
    for (const b of nodes) {
      const bText = (b.textContent || '').trim().toLowerCase();
      if (!bText.includes(indicatorText.toLowerCase())) continue;
      if (!styleSnippet) return true;
      // Normalise spaces around ':' and ';' before substring match
      const normalise = (s) => s.replace(/\s*:\s*/g, ':').replace(/\s*;\s*/g, ';').toLowerCase();
      if (normalise(b.getAttribute('style') || '').includes(normalise(styleSnippet))) return true;
    }
    return false;
  }

  /**
   * parseResult(div) → "cardnumber|mm/yy|cvv" or null
   * ★ ADJUST CONFIG.resultRegex if the site changes its result format.
   */
  function parseResult(div) {
    const text = div.textContent || '';
    const m    = text.match(CONFIG.resultRegex);
    if (!m) return null;
    const [, card, month, year, cvv] = m;
    const yy = year.length === 4 ? year.slice(-2) : year;
    const mm = month.padStart(2, '0');
    return `${card}|${mm}/${yy}|${cvv}`;
  }

  // WeakSet so processed nodes are GC-able when the DOM removes them
  const processedNodes = new WeakSet();
  const parseRetryCounts = new WeakMap();
  const pendingResults = new Set();
  const MAX_PARSE_ATTEMPTS = 5;
  const PARSE_RETRY_DELAY_MS = 250;
  const MAX_SEND_ATTEMPTS = 3;
  const SEND_RETRY_BASE_MS = 1000;

  function scheduleParseRetry(node) {
    const attempts = parseRetryCounts.get(node) || 0;
    if (attempts >= MAX_PARSE_ATTEMPTS) {
      warn('Live entry but unparseable:', node.textContent.trim().slice(0, 100));
      return;
    }

    parseRetryCounts.set(node, attempts + 1);
    setTimeout(() => processNode(node), PARSE_RETRY_DELAY_MS * (attempts + 1));
  }

  function forwardResult(node, result, attempt) {
    chrome.runtime.sendMessage({ type: 'RESULT_FOUND', payload: result }, (res) => {
      const retry = (reason) => {
        if (attempt >= MAX_SEND_ATTEMPTS) {
          pendingResults.delete(result);
          err('Result save failed after retries:', result, reason);
          return;
        }
        setTimeout(
          () => forwardResult(node, result, attempt + 1),
          SEND_RETRY_BASE_MS * attempt
        );
      };

      if (chrome.runtime.lastError) {
        retry(chrome.runtime.lastError.message);
        return;
      }

      if (res?.ok) {
        pendingResults.delete(result);
        sentResults.add(result);
        processedNodes.add(node);
        log(res.duplicate ? 'Background confirmed duplicate.' : 'Background confirmed result saved.');
        return;
      }

      retry(res?.error || 'background rejected result');
    });
  }

  function processNode(node) {
    if (!(node instanceof HTMLElement)) return;
    if (processedNodes.has(node))       return;

    // Check Live status before marking processed; rows can be inserted first
    // and receive their final text/classes shortly after.
    if (!isLiveEntry(node)) return;

    const result = parseResult(node);
    if (!result) {
      scheduleParseRetry(node);
      return;
    }
    parseRetryCounts.delete(node);

    // Per-tab dedup only after a previous send was confirmed.
    if (sentResults.has(result)) {
      processedNodes.add(node);
      log('Local dup skipped:', result);
      return;
    }
    if (pendingResults.has(result)) {
      log('Local in-flight dup skipped:', result);
      return;
    }

    pendingResults.add(result);
    log('LIVE:', result);
    forwardResult(node, result, 1);
  }

  /**
   * startScraper()
   * Waits for the live-results container, then attaches a MutationObserver.
   */
  async function startScraper() {
    const sel = CONFIG.scraper.resultsContainerSelector;
    log('Starting scraper, watching:', sel);

    let container = document.querySelector(sel);
    if (!container) {
      try {
        container = await waitForAnySelector([sel], 60000);
      } catch (e) {
        warn('Results container not found within 60 s:', sel);
        return;
      }
    }

    // Handle any rows that are already present
    Array.from(container.children).forEach((child) => {
      if (child instanceof HTMLElement && child.tagName === 'DIV') processNode(child);
    });

    // Watch for newly inserted rows AND text/attribute mutations on existing rows
    if (scraperObserver) scraperObserver.disconnect();
    scraperObserver = new MutationObserver((mutations) => {
      for (const mut of mutations) {
        // Newly added nodes
        for (const node of mut.addedNodes) {
          if (!(node instanceof HTMLElement)) continue;
          if (node.tagName === 'DIV') processNode(node);
          node.querySelectorAll('div').forEach(processNode);
        }
        // Text or attribute change on an existing node — re-check its ancestor div
        // This catches rows inserted without "Live" text that update after the fact.
        // Scope to direct children of the container to avoid noisy deep mutations.
        if (mut.type === 'characterData' || mut.type === 'attributes') {
          const el = (mut.target.nodeType === Node.TEXT_NODE
            ? mut.target.parentElement
            : mut.target
          )?.closest('div');
          // Only process if this div is a direct child of the results container
          if (el && el.parentElement === container) processNode(el);
        }
      }
    });
    scraperObserver.observe(container, {
      childList:     true,
      subtree:       true,
      characterData: true,
      attributes:    true,
    });
    log('🔍 Scraper active on', sel);
  }

  // ─── Apply UI settings from popup over CONFIG defaults ────────────────────

  function applySettings(s) {
    if (!s) return;
    const map = ['bin', 'month', 'year', 'cvv', 'quantity'];
    for (const key of map) {
      if (s[key] === undefined) continue;
      const field = CONFIG.fillFields.find((f) => f.key === key);
      if (field) field.value = s[key];
    }
  }

  // ─── Notify background and receive slot assignment in the same response ─────
  //
  // OLD (broken) design:
  //   content → CONTENT_READY → background → tabs.sendMessage(AUTO_RUN) → content
  //   Problem: chrome.tabs.sendMessage to a background (inactive) tab has no
  //   persistent port, so tabs 2-6 never received AUTO_RUN.
  //
  // NEW design:
  //   content → CONTENT_READY → background returns { managed: true, slot: N }
  //   Content script reads slot from the callback of its OWN sendMessage.
  //   Same port → always delivered regardless of tab active/inactive state.

  const MAX_NOTIFY_RETRIES = 5;

  function notifyReady(attempt) {
    const try_ = attempt || 1;
    chrome.runtime.sendMessage({ type: 'CONTENT_READY' }, (res) => {
      if (chrome.runtime.lastError) {
        if (try_ >= MAX_NOTIFY_RETRIES) {
          err('CONTENT_READY failed after', MAX_NOTIFY_RETRIES, 'attempts — giving up.',
              chrome.runtime.lastError.message);
          return;
        }
        warn(`CONTENT_READY failed (attempt ${try_}/${MAX_NOTIFY_RETRIES}), retrying in 1 s:`,
             chrome.runtime.lastError.message);
        setTimeout(() => notifyReady(try_ + 1), 1000);
        return;
      }

      if (res?.managed && res.slot !== undefined) {
        // Background confirmed this tab is managed and returned its slot.
        // Apply UI settings (BIN, year, etc.) before running automation.
        if (res.settings) applySettings(res.settings);
        log(`Tab managed — slot ${res.slot + 1}. Starting automation in 600 ms…`);
        setTimeout(() => runAutomation(res.slot, res.settings), 600);

      } else if (!res?.managed && try_ <= 3) {
        // Background running but tabId not yet in openedTabs.
        // Rare race: tab loaded before background finished saving its ID.
        log(`Not managed yet (attempt ${try_}/3) — retrying in 1 s…`);
        setTimeout(() => notifyReady(try_ + 1), 1000);

      } else {
        log('Tab not managed by this extension run — no automation.');
      }
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', notifyReady, { once: true });
  } else {
    notifyReady();
  }

})();
