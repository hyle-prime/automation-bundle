const FIELDS = [
  'country',
  'billingText',
  'cardList',
  'cardDelay',
  'delayMinMs',
  'delayMaxMs',
  'typingDelayMinMs',
  'typingDelayMaxMs'
];

const PROGRESS_KEY = '_autoFillProgress';
const STATUS_HISTORY_KEY_PREFIX = '_sessionStatusEntry_';
const ACTIVE_STATUS_SESSION_KEY = '_activeStatusSessionId';
const CANCELLED_SESSION_KEY_PREFIX = '_autofillCancelledSession_';
const CHATGPT_ACCOUNT_EMAIL_KEY = '_chatGptAccountEmail';
const MAX_CARDS_PER_START = 10;

const DEFAULT_CONFIG = {
  cardDelay: 1000,
  delayMinMs: 800,
  delayMaxMs: 2000,
  typingDelayMinMs: 80,
  typingDelayMaxMs: 150
};

const DEFAULT_PROGRESS = {
  active: false,
  state: 'idle',
  phase: 'Standby',
  index: 0,
  total: 0,
  cardNumber: '---- ---- ---- ----',
  maskedNumber: '•••• •••• •••• ••••',
  expiry: '--/--',
  cvc: '---',
  detail: 'Waiting to start',
  country: ''
};
let currentLiveCardProgress = { ...DEFAULT_PROGRESS };

function $(id) {
  return document.getElementById(id);
}

function parseNumber(value, fallback, min = 0, max = 60000) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function normalizeRange(firstValue, secondValue, firstFallback, secondFallback, min, max) {
  const first = parseNumber(firstValue, firstFallback, min, max);
  const second = parseNumber(secondValue, secondFallback, min, max);
  return [Math.min(first, second), Math.max(first, second)];
}

function getConfigFromForm() {
  const [delayMinMs, delayMaxMs] = normalizeRange(
    $('delayMinMs').value,
    $('delayMaxMs').value,
    DEFAULT_CONFIG.delayMinMs,
    DEFAULT_CONFIG.delayMaxMs,
    0,
    10000
  );
  const [typingDelayMinMs, typingDelayMaxMs] = normalizeRange(
    $('typingDelayMinMs').value,
    $('typingDelayMaxMs').value,
    DEFAULT_CONFIG.typingDelayMinMs,
    DEFAULT_CONFIG.typingDelayMaxMs,
    0,
    10000
  );

  return {
    cardDelay: parseNumber($('cardDelay').value, DEFAULT_CONFIG.cardDelay, 0, 600000),
    delayMinMs,
    delayMaxMs,
    typingDelayMinMs,
    typingDelayMaxMs
  };
}

function setConfig(config = {}) {
  const legacyTypeDelay = config.typingDelayMinMs === undefined
    && config.typingDelayMaxMs === undefined
    && config.typeDelay !== undefined
    ? config.typeDelay
    : undefined;
  const [delayMinMs, delayMaxMs] = normalizeRange(
    config.delayMinMs,
    config.delayMaxMs,
    DEFAULT_CONFIG.delayMinMs,
    DEFAULT_CONFIG.delayMaxMs,
    0,
    10000
  );
  const [typingDelayMinMs, typingDelayMaxMs] = normalizeRange(
    config.typingDelayMinMs ?? legacyTypeDelay,
    config.typingDelayMaxMs ?? legacyTypeDelay,
    DEFAULT_CONFIG.typingDelayMinMs,
    DEFAULT_CONFIG.typingDelayMaxMs,
    0,
    10000
  );

  $('cardDelay').value = String(parseNumber(config.cardDelay, DEFAULT_CONFIG.cardDelay, 0, 600000));
  $('delayMinMs').value = String(delayMinMs);
  $('delayMaxMs').value = String(delayMaxMs);
  $('typingDelayMinMs').value = String(typingDelayMinMs);
  $('typingDelayMaxMs').value = String(typingDelayMaxMs);
}

function maskCardNumber(number) {
  const digits = String(number || '').replace(/\D/g, '');
  if (!digits) return DEFAULT_PROGRESS.cardNumber;
  return digits.replace(/(.{4})/g, '$1 ').trim();
}

function humanizeState(state) {
  const map = {
    idle: 'Idle',
    running: 'Running',
    success: 'Approved',
    error: 'Error',
    done: 'Done',
    stopped: 'Stopped'
  };
  return map[state] || 'Running';
}

function renderCardProgress(progress) {
  const data = { ...DEFAULT_PROGRESS, ...(progress || {}) };
  currentLiveCardProgress = data;
  const state = data.state || (data.active ? 'running' : 'idle');
  const cardEl = $('liveCard');
  if (!cardEl) return;

  cardEl.dataset.state = state;
  $('liveCardState').textContent = humanizeState(state);
  $('liveCardPhase').textContent = data.phase || 'Standby';
  $('liveCardNumber').textContent = data.cardNumber || data.maskedNumber || DEFAULT_PROGRESS.cardNumber;
  $('liveCardIndex').textContent = data.total ? `Card ${data.index}/${data.total}` : 'No active run';
  $('liveCardExpiry').textContent = data.expiry || '--/--';
  if ($('liveCardCvc')) $('liveCardCvc').textContent = data.cvc || '---';

  const detail = [data.detail, data.country].filter(Boolean).join(' • ');
  $('liveCardDetail').textContent = detail || DEFAULT_PROGRESS.detail;
}

function normalizeChatGptAccountEmail(value) {
  return String(value || '').trim().replace(/^email\s*/i, '');
}

function renderChatGptAccountEmail(value) {
  const input = $('chatGptAccountEmail');
  const copyButton = $('btnCopyChatGptEmail');
  if (!input || !copyButton) return;

  const email = normalizeChatGptAccountEmail(value);
  input.value = email;
  copyButton.disabled = !email;
}

function buildInitialProgress(cardsOrTotal, country) {
  const cards = Array.isArray(cardsOrTotal) ? cardsOrTotal : [];
  const total = Array.isArray(cardsOrTotal)
    ? cards.length
    : Math.min(MAX_CARDS_PER_START, Math.max(0, parseNumber(cardsOrTotal, MAX_CARDS_PER_START, 0, 100)));
  const first = cards[0] || {};
  return {
    active: Boolean(total),
    state: total ? 'running' : 'idle',
    phase: total ? 'Preparing' : 'Standby',
    index: total ? 1 : 0,
    total,
    cardNumber: maskCardNumber(first.number),
    maskedNumber: maskCardNumber(first.number),
    expiry: first.expiry || '--/--',
    cvc: first.cvc || '---',
    detail: total ? 'Waiting for Stripe iframes' : 'No cards loaded',
    country: country || '',
    updatedAt: Date.now()
  };
}

function normalizeStatusType(type) {
  if (type === 'error') return 'error';
  if (type === 'done') return 'done';
  if (type === 'stopped') return 'error';
  return 'running';
}

function statusClassFromType(type) {
  return normalizeStatusType(type) === 'running' ? 'running' : normalizeStatusType(type);
}

function humanizeStatusType(type) {
  const map = {
    running: 'Running',
    done: 'Done',
    error: 'Error'
  };
  return map[normalizeStatusType(type)] || 'Running';
}

function buildStatusHistoryEntry(text, type, options = {}) {
  const at = Date.now();
  return {
    id: `${at}_${Math.random().toString(36).slice(2, 8)}`,
    at,
    text: String(text || ''),
    type: normalizeStatusType(type),
    source: options.source || 'popup',
    sessionId: options.sessionId || null
  };
}

function getStatusHistoryKey(entry) {
  return `${STATUS_HISTORY_KEY_PREFIX}${entry.at}_${entry.id}`;
}

function extractStatusHistoryEntries(storageData) {
  return Object.entries(storageData || {})
    .filter(([key, value]) => key.startsWith(STATUS_HISTORY_KEY_PREFIX) && value)
    .map(([, value]) => value)
    .sort((a, b) => Number(b.at || 0) - Number(a.at || 0));
}

async function appendStatusHistory(text, type, options = {}) {
  const entry = buildStatusHistoryEntry(text, type, options);
  await chrome.storage.local.set({ [getStatusHistoryKey(entry)]: entry });
  return entry;
}

function formatStatusHistoryTime(value) {
  const date = new Date(Number(value || 0));
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function renderStatusHistory(entries) {
  const container = $('statusHistory');
  if (!container) return;
  container.textContent = '';

  if (!entries.length) {
    const empty = document.createElement('div');
    empty.className = 'status-history-empty';
    empty.textContent = 'No saved session status yet.';
    container.appendChild(empty);
    return;
  }

  entries.slice(0, 25).forEach((entry) => {
    const item = document.createElement('div');
    item.className = 'status-history-item';
    item.dataset.type = normalizeStatusType(entry.type);

    const top = document.createElement('div');
    top.className = 'status-history-top';

    const time = document.createElement('div');
    time.className = 'status-history-time';
    time.textContent = formatStatusHistoryTime(entry.at);

    const type = document.createElement('div');
    type.className = 'status-history-type';
    type.textContent = humanizeStatusType(entry.type);

    const text = document.createElement('div');
    text.className = 'status-history-text';
    text.textContent = entry.text || '';

    top.appendChild(time);
    top.appendChild(type);
    item.appendChild(top);
    item.appendChild(text);
    container.appendChild(item);
  });
}

function syncLatestStatusFromHistory(entries) {
  if (!entries.length) return;
  const latest = entries[0];
  if (!latest?.text) return;
  setStatus(latest.text, statusClassFromType(latest.type));
}

async function refreshStatusHistory(syncLatestStatus = false) {
  const data = await chrome.storage.local.get(null);
  const entries = extractStatusHistoryEntries(data);
  renderStatusHistory(entries);
  if (syncLatestStatus) syncLatestStatusFromHistory(entries);
  return entries;
}

function setStatus(text, cls) {
  const el = $('status');
  el.textContent = text || 'Ready';
  el.className = cls || '';
}

function addLog(msg) {
  const log = $('log');
  if (!log) return;
  const time = new Date().toLocaleTimeString();
  log.textContent += `[${time}] ${msg}\n`;
  log.scrollTop = log.scrollHeight;
}

function parseBillingText(text) {
  const lines = String(text || '').trim().split(/\r?\n/).map((line) => line.trim());
  return {
    fullName: lines[0] || '',
    doSi: lines[1] || '',
    city: lines[2] || '',
    address1: lines[3] || '',
    address2: lines[4] || '',
    postalCode: lines[5] || ''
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

function getFieldDataFromForm() {
  const data = {};
  FIELDS.forEach((field) => {
    data[field] = $(field).value;
  });
  return data;
}

async function saveState(statusText = 'Saved') {
  const data = getFieldDataFromForm();
  const config = getConfigFromForm();
  await chrome.storage.local.set({
    ...data,
    cardDelay: String(config.cardDelay),
    delayMinMs: String(config.delayMinMs),
    delayMaxMs: String(config.delayMaxMs),
    typingDelayMinMs: String(config.typingDelayMinMs),
    typingDelayMaxMs: String(config.typingDelayMaxMs)
  });
  setStatus(statusText, 'done');
}

async function refreshThaiProvinces() {
  const select = $('thaiProvince');
  if (!select) return;
  try {
    const [response, saved] = await Promise.all([
      chrome.runtime.sendMessage({ action: 'SAF_LIST_THAI_PROVINCES' }),
      chrome.storage.local.get('_safThaiProvinceV1')
    ]);
    if (!response?.ok || !Array.isArray(response.provinces))
      throw new Error(response?.error || 'Không đọc được kho SQLite.');
    const wanted = select.value || saved._safThaiProvinceV1 || '';
    select.replaceChildren(new Option('Ngẫu nhiên trong toàn kho Thái Lan', ''));
    let total = 0;
    for (const province of response.provinces) {
      const count = Number(province.available) || 0;
      total += count;
      select.add(new Option(province.nameEn + ' · ' + province.nameTh + ' · còn ' + count, province.nameEn));
    }
    select.value = response.provinces.some(province => province.nameEn === wanted) ? wanted : '';
    $('thaiProvinceStatus').textContent = response.provinces.length + ' tỉnh · còn ' + total + ' bộ';
  } catch (error) {
    $('thaiProvinceStatus').textContent = error.message || 'Không đọc được kho SQLite.';
  }
}

async function importUzbekistanData() {
  const selectedProvince = $('thaiProvince')?.value || '';
  const button = $('btnImport');
  button.disabled = true;

  try {
    await chrome.storage.local.set({ _safThaiProvinceV1: selectedProvince });
    await saveState('Importing data...');
    setStatus('Importing data...', 'running');
    addLog('Import requested');

    const response = await chrome.runtime.sendMessage({
      action: 'SAF_IMPORT_DATA',
      province: selectedProvince,
      source: 'popup',
      config: getConfigFromForm()
    });

    if (!response?.ok) {
      throw new Error(response?.error || 'Import failed.');
    }

    $('country').value = response.country || response.countryValue || '';
    $('billingText').value = response.billingText || '';
    $('cardList').value = response.cardList || '';
    setStatus(response.text || 'Imported data', 'done');
    $('countryQueueSummary').textContent = response.text || 'Imported data.';
    addLog(response.text || 'Imported data');
  } catch (error) {
    setStatus(error.message || 'Import failed', 'error');
    $('countryQueueSummary').textContent = error.message || 'Import failed';
    addLog(`Import failed: ${error.message || error}`);
    await appendStatusHistory(error.message || 'Import failed', 'error', { source: 'popup' }).catch(() => {});
  } finally {
    await refreshThaiProvinces();
    button.disabled = false;
  }
}

async function importResultsCards() {
  const button = $('btnImportCards');
  button.disabled = true;

  try {
    await saveState('Importing cards...');
    setStatus('Importing cards...', 'running');
    addLog('Card import requested');

    const response = await chrome.runtime.sendMessage({
      action: 'SAF_IMPORT_CARDS',
      source: 'popup',
      count: 1
    });

    if (!response?.ok) {
      throw new Error(response?.error || 'Card import failed.');
    }

    $('cardList').value = response.cardList || '';
    setStatus(response.text || 'Imported cards', 'done');
    addLog(response.text || 'Imported cards');
  } catch (error) {
    setStatus(error.message || 'Card import failed', 'error');
    addLog(`Card import failed: ${error.message || error}`);
    await appendStatusHistory(error.message || 'Card import failed', 'error', { source: 'popup' }).catch(() => {});
  } finally {
    button.disabled = false;
  }
}

async function saveLiveCard() {
  const button = $('btnSaveLiveCard');
  button.disabled = true;

  try {
    const response = await chrome.runtime.sendMessage({
      type: 'SAF_RUN_F9_WORKFLOW',
      trigger: 'popup_button',
      triggeredAt: Date.now(),
      source: 'popup',
      progress: currentLiveCardProgress
    });

    if (!response?.ok) {
      throw new Error(response?.error || 'Unable to save Live Card.');
    }

    setStatus(response.text || 'F9 workflow completed', 'done');
    addLog(response.text || 'F9 workflow completed');
  } catch (error) {
    setStatus(error.message || 'F9 workflow failed', 'error');
    addLog(`F9 workflow failed: ${error.message || error}`);
  } finally {
    button.disabled = false;
  }
}

async function copyChatGptAccountEmail() {
  const input = $('chatGptAccountEmail');
  const email = normalizeChatGptAccountEmail(input?.value);
  if (!email) return;

  try {
    await navigator.clipboard.writeText(email);
  } catch (clipboardError) {
    input.focus();
    input.select();
    const copied = document.execCommand('copy');
    input.setSelectionRange(0, 0);
    input.blur();

    if (!copied) {
      throw new Error('Clipboard access was blocked. Copy the displayed email manually.');
    }
  }

  setStatus('ChatGPT account email copied.', 'done');
  addLog('ChatGPT account email copied.');
}

async function startAutofill(options = {}) {
  try {
    $('log').textContent = '';
    const data = getFieldDataFromForm();
    const cardLimit = MAX_CARDS_PER_START;
    const config = getConfigFromForm();
    const initialProgress = buildInitialProgress(cardLimit, data.country || '');
    const sessionId = `run_${Date.now()}`;

    renderCardProgress(initialProgress);
    await chrome.storage.local.set({
      cardList: data.cardList,
      cardDelay: String(config.cardDelay),
      delayMinMs: String(config.delayMinMs),
      delayMaxMs: String(config.delayMaxMs),
      typingDelayMinMs: String(config.typingDelayMinMs),
      typingDelayMaxMs: String(config.typingDelayMaxMs),
      [PROGRESS_KEY]: initialProgress,
      [ACTIVE_STATUS_SESSION_KEY]: sessionId
    });

    await appendStatusHistory(`Run queued from popup (auto import + max ${cardLimit} card(s))`, 'running', {
      sessionId,
      source: 'popup'
    });
    setStatus('Importing data and starting...', 'running');
    addLog(`Auto-import billing data enabled, lazy card import max ${cardLimit} card(s)`);

    const targetTab = await getActiveTab().catch(() => null);
    const response = await chrome.runtime.sendMessage({
      action: 'SAF_START_FROM_POPUP',
      source: 'popup',
      sessionId,
      config,
      allowPlusCheckout: true,
      captureCheckoutLink: options.captureCheckoutLink === true,
      targetTabId: targetTab?.id,
      targetTabUrl: targetTab?.url,
      targetWindowId: targetTab?.windowId
    });

    if (!response?.ok) {
      throw new Error(response?.error || 'Unable to start.');
    }

    addLog('Autofill started');
  } catch (error) {
    setStatus(error.message || 'Error', 'error');
    addLog(`Start failed: ${error.message || error}`);
    await appendStatusHistory(error.message || 'Error', 'error', { source: 'popup' }).catch(() => {});
    await chrome.storage.local.remove(ACTIVE_STATUS_SESSION_KEY).catch(() => {});
  }
}

async function getActiveTab() {
  const queries = [
    { active: true, lastFocusedWindow: true },
    { active: true, currentWindow: true }
  ];
  for (const query of queries) {
    const [tab] = await chrome.tabs.query(query);
    if (tab?.id) return tab;
  }
  return null;
}

async function startGradedCheckout() {
  try {
    const tab = await getActiveTab();
    if (!tab?.id) throw new Error('Không tìm thấy tab đang hoạt động.');
    const response = await chrome.runtime.sendMessage({
      action: 'SAF_GRADED_START', source: 'popup-hotkey',
      targetTabId: tab.id, targetTabUrl: tab.url || ''
    });
    if (!response?.ok) throw new Error(response?.error || 'Không khởi động được quy trình mở checkout.');
    setStatus('Đang mở lần lượt 5 tab checkout; tab lỗi sẽ được thử lại...', 'running');
  } catch (error) {
    setStatus(error.message || 'Không khởi động được.', 'error');
    addLog(error.message || 'Không khởi động được quy trình mở checkout.');
  }
}

async function startMultiTabF8() {
  try {
    const tab = await getActiveTab();
    const response = await chrome.runtime.sendMessage({
      action: 'SAF_MULTI_F8_START', source: 'popup-hotkey',
      targetTabId: tab?.id, targetTabUrl: tab?.url || ''
    });
    if (!response?.ok) throw new Error(response?.error || 'Không khởi động được Ctrl+Shift+5.');
    setStatus('Đang chạy F8 lần lượt và quét các tab checkout mỗi 5 giây...', 'running');
  } catch (error) {
    setStatus(error.message || 'Không khởi động được Ctrl+Shift+5.', 'error');
    addLog(error.message || 'Không khởi động được Ctrl+Shift+5.');
  }
}

async function stopAutofill() {
  let storageData = {};
  try {
    storageData = await chrome.storage.local.get([PROGRESS_KEY, ACTIVE_STATUS_SESSION_KEY, '_pendingCommand']);
  } catch (error) {
    addLog('Unable to read cancellation state; attempting to stop the active page');
  }
  const currentProgress = storageData[PROGRESS_KEY];
  const sessionId = storageData[ACTIVE_STATUS_SESSION_KEY] || storageData._pendingCommand?.sessionId || null;
  const stoppedProgress = {
    ...DEFAULT_PROGRESS,
    ...(currentProgress || {}),
    active: false,
    state: 'stopped',
    phase: 'Stopped',
    detail: 'Stop requested',
    updatedAt: Date.now()
  };

  renderCardProgress(stoppedProgress);
  setStatus('Stopping...', 'running');
  let cancellationSaved = false;
  try {
    await chrome.storage.local.set({
      [PROGRESS_KEY]: stoppedProgress,
      _pendingCommand: { action: 'STOP', sessionId, timestamp: Date.now() },
      ...(sessionId ? {
        [`${CANCELLED_SESSION_KEY_PREFIX}${sessionId}`]: { sessionId, cancelledAt: Date.now() }
      } : {})
    });
    cancellationSaved = true;
  } catch (error) {
    addLog('Unable to save cancellation; attempting to stop the active page');
  }
  await appendStatusHistory('Stop requested', 'error', { sessionId, source: 'popup' }).catch(() => {});

  try {
    const tab = await getActiveTab();
    if (tab?.id) {
      const gradedCancellation = chrome.runtime?.sendMessage
        ? chrome.runtime.sendMessage({ action: 'SAF_GRADED_CANCEL', targetTabId: tab.id }).catch(() => {})
        : Promise.resolve();
      const multiF8Cancellation = chrome.runtime?.sendMessage
        ? chrome.runtime.sendMessage({ action: 'SAF_MULTI_F8_CANCEL', targetTabId: tab.id }).catch(() => {})
        : Promise.resolve();
      const response = await chrome.tabs.sendMessage(tab.id, { action: 'STOP_AUTOFILL', sessionId });
      cancellationSaved = cancellationSaved || response?.ok === true;
      await gradedCancellation;
      await multiF8Cancellation;
    }
  } catch (error) {
    addLog(`Stop message note: ${error.message || error}`);
  }
  setStatus(cancellationSaved ? 'Stopped' : 'Stop could not be saved; close the checkout tab', 'error');
}

document.addEventListener('DOMContentLoaded', async () => {
  const data = await chrome.storage.local.get(null);

  $('country').value = data.country || $('country').value || '';
  $('billingText').value = data.billingText || '';
  $('cardList').value = data.cardList || '';
  setConfig(data);

  renderCardProgress(data[PROGRESS_KEY]);
  renderChatGptAccountEmail(data[CHATGPT_ACCOUNT_EMAIL_KEY]);
  await refreshStatusHistory(true);
  await refreshThaiProvinces();
  if (!$('status').textContent || $('status').textContent === 'Ready') {
    setStatus('Ready');
  }
});

$('btnSave').addEventListener('click', async () => {
  try {
    await saveState('Saved');
    await appendStatusHistory('Settings saved', 'done', { source: 'popup' });
    addLog('Settings saved');
  } catch (error) {
    setStatus(error.message || 'Save failed', 'error');
  }
});

$('btnImport').addEventListener('click', importUzbekistanData);
$('btnImportCards').addEventListener('click', importResultsCards);
$('btnSaveLiveCard').addEventListener('click', saveLiveCard);
$('btnCopyChatGptEmail').addEventListener('click', () => {
  copyChatGptAccountEmail().catch((error) => {
    setStatus(error.message || 'Unable to copy ChatGPT account email.', 'error');
    addLog(`Copy ChatGPT account email failed: ${error.message || error}`);
  });
});
$('btnStart').addEventListener('click', startAutofill);
$('btnStop').addEventListener('click', stopAutofill);
$('btnGradedCheckout').addEventListener('click', startGradedCheckout);
$('btnMultiTabF8').addEventListener('click', startMultiTabF8);

document.addEventListener('keydown', (event) => {
  if (event.repeat) return;

  const legacyKeyCode = Number(event.keyCode || event.which || 0);

  if (event.ctrlKey && event.shiftKey && (event.code === 'F9' || event.key === 'F9' || legacyKeyCode === 120)) {
    event.preventDefault();
    $('btnSaveLiveCard').click();
    return;
  }

  if (event.ctrlKey && event.shiftKey && (event.code === 'Digit7' || event.key === '7' || legacyKeyCode === 55)) {
    event.preventDefault();
    $('btnImport').click();
    return;
  }

  if (event.ctrlKey && event.shiftKey && (event.code === 'Digit6' || event.key === '6' || legacyKeyCode === 54)) {
    event.preventDefault();
    $('btnImportCards').click();
    return;
  }

  if (event.ctrlKey && event.shiftKey && !event.altKey
    && (event.code === 'Digit5' || event.key === '5' || legacyKeyCode === 53)) {
    event.preventDefault();
    startMultiTabF8();
    return;
  }

  if (event.ctrlKey && event.shiftKey && !event.altKey
    && (event.code === 'Digit9' || event.key === '9' || legacyKeyCode === 57)) {
    event.preventDefault();
    startGradedCheckout();
    return;
  }

  const isStart = event.ctrlKey
    && event.shiftKey
    && !event.altKey
    && (event.code === 'F8' || event.key === 'F8' || legacyKeyCode === 119);
  if (isStart) {
    event.preventDefault();
    startAutofill({ captureCheckoutLink: true });
  }
});

let ctrlShiftOnlyChord = null;
function isModifierKeyEvent(event) {
  const legacyKeyCode = Number(event.keyCode || event.which || 0);
  return event.key === 'Control'
    || event.key === 'Shift'
    || event.code === 'ControlLeft'
    || event.code === 'ControlRight'
    || event.code === 'ShiftLeft'
    || event.code === 'ShiftRight'
    || legacyKeyCode === 16
    || legacyKeyCode === 17;
}
document.addEventListener('keyup', (event) => {
  if (event.repeat) return;
  const chord = ctrlShiftOnlyChord;
  const modifierOnly = isModifierKeyEvent(event);
  if (!event.ctrlKey && !event.shiftKey) {
    ctrlShiftOnlyChord = null;
  }
  if (!chord || chord.otherKey || !modifierOnly) return;
  const elapsed = Date.now() - chord.startedAt;
  const modifierReleaseStarted = !(event.ctrlKey && event.shiftKey);
  if (modifierReleaseStarted && elapsed >= 80 && elapsed <= 3000) {
    ctrlShiftOnlyChord = null;
    event.preventDefault();
    $('btnStart').click();
  }
});
document.addEventListener('keydown', (event) => {
  if (event.repeat) return;
  const modifierOnly = isModifierKeyEvent(event);
  if (event.ctrlKey && event.shiftKey && !ctrlShiftOnlyChord) {
    ctrlShiftOnlyChord = { startedAt: Date.now(), otherKey: false };
  }
  if (ctrlShiftOnlyChord && !modifierOnly) {
    ctrlShiftOnlyChord.otherKey = true;
  }
}, true);

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.action === 'LOG') {
    addLog(msg.text);
    return;
  }

  if (msg.action === 'STATUS_UPDATE') {
    setStatus(msg.text, statusClassFromType(msg.type));
    refreshStatusHistory().catch(() => {});
    return;
  }

  if (msg.action === 'CARD_PROGRESS') {
    renderCardProgress(msg.progress);
    return;
  }

  if (msg.action === 'SAF_IMPORTED_DATA') {
    $('country').value = msg.country || msg.countryValue || '';
    $('billingText').value = msg.billingText || '';
    $('cardList').value = msg.cardList || '';
    setStatus(msg.text || 'Imported data', msg.type || 'done');
    $('countryQueueSummary').textContent = msg.text || 'Imported data.';
    return;
  }

  if (msg.action === 'SAF_IMPORTED_CARDS') {
    $('cardList').value = msg.cardList || '';
    setStatus(msg.text || 'Imported cards', msg.type || 'done');
  }
});

$('btnClearStatusHistory').addEventListener('click', async () => {
  const data = await chrome.storage.local.get(null);
  const keys = Object.keys(data).filter((key) => key.startsWith(STATUS_HISTORY_KEY_PREFIX));
  if (keys.length) {
    await chrome.storage.local.remove(keys);
  }
  renderStatusHistory([]);
  setStatus('History cleared', 'done');
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local') return;
  if (changes[PROGRESS_KEY]) {
    renderCardProgress(changes[PROGRESS_KEY].newValue);
  }
  if (changes[CHATGPT_ACCOUNT_EMAIL_KEY]) {
    renderChatGptAccountEmail(changes[CHATGPT_ACCOUNT_EMAIL_KEY].newValue);
  }
});

$('thaiProvince')?.addEventListener('change', () => {
  chrome.storage.local.set({ _safThaiProvinceV1: $('thaiProvince').value }).catch(error => {
    setStatus(error.message || 'Không lưu được tỉnh.', 'error');
  });
});
