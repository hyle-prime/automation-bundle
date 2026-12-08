// ============================================================
// background.js — MV3 Service Worker
//
// Responsibilities:
//   1. Open automation tabs when the extension icon is clicked.
//   2. Receive CONTENT_READY from each tab → send AUTO_RUN back.
//   3. Receive RESULT_FOUND from content scripts → dedup → POST to server.
// ============================================================

importScripts('config.js');   // injects CONFIG into global scope

const LOG = '[BG]';

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// ── Launch tabs (called from popup via START_AUTOMATION message) ─────────────

// Guard: prevents opening a second batch while the first is still launching.
let isLaunchInProgress = false;

async function launchTabs(settings) {
  if (isLaunchInProgress) {
    console.warn(LOG, 'Launch already in progress — request ignored.');
    return { ok: false, error: 'Launch already in progress' };
  }
  isLaunchInProgress = true;

  try {
    const tabCount = Math.max(1, parseInt(settings?.tabCount, 10) || CONFIG.launch.tabCount);
    console.log(LOG, 'START_AUTOMATION received. Opening', tabCount, 'tab(s)…');

    // Clear state from any previous run so dedup starts fresh
    await chrome.storage.local.set({ openedTabs: {}, savedResults: [] });
    pendingResults.clear();

    const urls = CONFIG.launch.urls.filter(Boolean);
    if (!urls.length) {
      console.error(LOG, 'CONFIG.launch.urls is empty — nothing to open.');
      return { ok: false, error: 'No URLs configured' };
    }

    for (let i = 0; i < tabCount; i++) {
      const url = urls[i % urls.length];
      try {
        const tab = await chrome.tabs.create({ url, active: i === 0 });

        // Persist the tab-id → slot mapping immediately after each creation.
        const { openedTabs = {} } = await chrome.storage.local.get('openedTabs');
        openedTabs[String(tab.id)] = i;
        await chrome.storage.local.set({ openedTabs });

        console.log(LOG, `Opened tab ${i + 1}/${tabCount}  id=${tab.id}  url=${url}`);
      } catch (e) {
        console.error(LOG, `Failed to create tab ${i + 1}:`, e.message);
      }

      // Throttle tab creation to avoid triggering rate-limits
      if (i < tabCount - 1) await sleep(CONFIG.launch.tabDelayMs);
    }

    console.log(LOG, 'All tabs opened.');
    return { ok: true };
  } finally {
    isLaunchInProgress = false;
  }
}

// In-memory mutex: tracks results currently being processed to prevent
// a race where two concurrent RESULT_FOUND messages read the same
// savedResults array before either has written back.
const pendingResults = new Set();

// ── Unified message handler ───────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleMessage(message, sender)
    .then(sendResponse)
    .catch((e) => {
      console.error(LOG, 'Unhandled error in message handler:', e.message);
      sendResponse({ ok: false, error: e.message });
    });
  return true;  // keep channel open for the async response
});

async function handleMessage(message, sender) {
  const tabId = String(sender.tab?.id ?? '');

  // ── 0. Popup requests automation start ──────────────────────────────────
  if (message.type === 'START_AUTOMATION') {
    return launchTabs(message.settings);
  }

  // ── 1. Content script signals it is loaded and DOM-ready ─────────────────
  if (message.type === 'CONTENT_READY') {
    console.log(LOG, `CONTENT_READY from tabId=${tabId}`);

    const { openedTabs = {}, uiSettings = null } = await chrome.storage.local.get(['openedTabs', 'uiSettings']);
    const slot = openedTabs[tabId];

    if (slot === undefined) {
      // Tab was not opened by us (e.g. user navigated manually) — ignore
      console.log(LOG, `Tab ${tabId} is not managed — skipping automation.`);
      return { ok: true, managed: false };
    }

    // Return the slot directly in the response, plus uiSettings so the
    // content script can apply the user-configured BIN/year/etc.
    console.log(LOG, `Tab ${tabId} assigned to slot ${slot + 1} — returning slot to content script.`);
    return { ok: true, managed: true, slot, settings: uiSettings };
  }

  // ── 2. Content script found a live result ────────────────────────────────
  if (message.type === 'RESULT_FOUND') {
    const result = String(message.payload || '').trim();

    if (!result) {
      console.warn(LOG, 'RESULT_FOUND with empty payload — ignored.');
      return { ok: false, error: 'Empty payload' };
    }

    // In-memory mutex check: block only concurrent duplicates.
    // The server/file remains authoritative for persisted duplicates.
    if (pendingResults.has(result)) {
      console.log(LOG, 'In-flight duplicate blocked:', result);
      return { ok: false, error: 'Result is already being saved' };
    }
    pendingResults.add(result);

    try {
      // POST to server FIRST; only persist locally if the server accepted it
      const serverOutcome = await sendToServer(result);
      if (!serverOutcome.ok) {
        console.error(LOG, 'Server rejected / unreachable — result NOT persisted:', result);
        return { ok: false, error: serverOutcome.error || 'Server save failed' };
      }

      const { savedResults = [] } = await chrome.storage.local.get('savedResults');
      if (!savedResults.includes(result)) {
        savedResults.push(result);
        await chrome.storage.local.set({ savedResults });
      }

      return {
        ok: true,
        saved: !!serverOutcome.saved,
        duplicate: !!serverOutcome.duplicate,
      };
    } finally {
      pendingResults.delete(result);
    }
  }

  // ── 3. Fetches Python cards for each individual tab ──────────────────────
  if (message.type === 'FETCH_PYTHON_CARDS') {
    try {
      const fetchUrl = CONFIG.serverUrl.replace('/save', '/generate-python');
      const response = await fetch(fetchUrl);
      const data = await response.json();
      if (data.ok) {
        return { ok: true, cards: data.cards };
      } else {
        return { ok: false, error: data.error || 'Lỗi từ Server Node.js' };
      }
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }

  return { ok: false, error: `Unknown message type: "${message.type}"` };
}

// ── Forward a single result to the local HTTP server ─────────────────────────
// Returns the server JSON outcome, or { ok: false, error } on any failure.

async function sendToServer(result) {
  const controller = new AbortController();
  const tid = setTimeout(() => controller.abort(), 8000);  // 8-second hard timeout

  try {
    const response = await fetch(CONFIG.serverUrl, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ result }),
      signal:  controller.signal,
    });
    clearTimeout(tid);

    const responseText = await response.text().catch(() => '');
    let data = {};
    try {
      data = responseText ? JSON.parse(responseText) : {};
    } catch (_) {
      data = { ok: false, error: responseText || 'Invalid server response' };
    }
    if (data.reason === 'duplicate') data.duplicate = true;

    if (response.ok && data.ok) {
      if (data.saved) {
        console.log(LOG, 'Saved to server:', result);
      } else if (data.duplicate) {
        console.log(LOG, 'Server duplicate:', result);
      }
      return data;
    }

    console.error(LOG, `Server responded ${response.status}:`, responseText || data.error || '(no body)');
    return { ok: false, error: data.error || data.reason || `HTTP ${response.status}` };

  } catch (e) {
    clearTimeout(tid);
    if (e.name === 'AbortError') {
      console.error(LOG, '❌ Server request timed out (8 s) for:', result);
    } else {
      console.error(
        LOG,
        '❌ Cannot reach local server — make sure `node server.js` is running.\n  Error:',
        e.message
      );
    }
    return { ok: false, error: e.message };
  }
}
