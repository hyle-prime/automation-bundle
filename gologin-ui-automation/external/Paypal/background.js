const STORAGE_KEYS = {
  profileText: 'paypalSignupProfileText',
  config: 'paypalSignupConfig',
  status: 'paypalSignupStatus',
  debugLog: 'paypalSignupDebugLog'
};

const DEFAULT_CONFIG = {
  delayMinMs: 1000,
  delayMaxMs: 3000,
  typingDelayMinMs: 300,
  typingDelayMaxMs: 450,
  autoClickNext: true
};

const DATA_IMPORT_LINE_COUNT = 15;
const DATA_IMPORT_FILE_NAME = 'data.txt';
const DATA_IMPORT_NATIVE_HOST = 'com.paypal_signup.data_import';
const DUPLICATE_HOTKEY_WINDOW_MS = 1200;
const DEBUG_LOG_LIMIT = 300;
const PAYPAL_SIGNUP_URL_HINT = 'Open a PayPal signup page, for example https://www.paypal.com/us/welcome/signup/.';
const PAYPAL_SIGNUP_PATH_PATTERN = /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?welcome\/signup(?:\/|$)/i;

const KEY_ALIASES = {
  email: 'email',
  phone: 'phone',
  password: 'password',
  lastname: 'lastName',
  last_name: 'lastName',
  'last-name': 'lastName',
  middlename: 'middleName',
  middle_name: 'middleName',
  'middle-name': 'middleName',
  firstname: 'firstName',
  first_name: 'firstName',
  'first-name': 'firstName',
  nationality: 'nationality',
  idtype: 'idType',
  id_type: 'idType',
  'id-type': 'idType',
  identificationtype: 'idType',
  idnumber: 'idNumber',
  id_number: 'idNumber',
  'id-number': 'idNumber',
  identificationnumber: 'idNumber',
  dob: 'dob',
  dateofbirth: 'dob',
  address1: 'address1',
  address_1: 'address1',
  'address-1': 'address1',
  address2: 'address2',
  address_2: 'address2',
  'address-2': 'address2',
  city: 'city',
  state: 'state',
  postalcode: 'postalCode',
  postal_code: 'postalCode',
  'postal-code': 'postalCode',
  zip: 'postalCode',
  zipcode: 'postalCode',
  zip_code: 'postalCode'
};

let importInProgress = null;
let lastImportFinishedAt = 0;
let startInProgress = null;
let lastStartFinishedAt = 0;

function normalizeKey(rawKey) {
  const trimmed = String(rawKey || '').trim();
  const lower = trimmed.toLowerCase();
  if (KEY_ALIASES[lower]) return KEY_ALIASES[lower];

  const compact = lower.replace(/[\s_-]+/g, '');
  if (KEY_ALIASES[compact]) return KEY_ALIASES[compact];

  return compact.replace(/[^a-z0-9]/g, '');
}

function parseProfileText(text) {
  const profile = {};
  const errors = [];

  String(text || '').split(/\r?\n/).forEach((rawLine, index) => {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) return;

    const eqIndex = line.indexOf('=');
    if (eqIndex < 0) {
      errors.push(`Line ${index + 1}: missing "="`);
      return;
    }

    const key = normalizeKey(line.slice(0, eqIndex));
    const value = line.slice(eqIndex + 1).trim();
    if (!key) {
      errors.push(`Line ${index + 1}: empty key`);
      return;
    }

    profile[key] = value;
  });

  if (errors.length) {
    throw new Error(errors.slice(0, 3).join('; '));
  }

  return profile;
}

function validateProfile(profile) {
  const required = [
    'email',
    'phone',
    'password',
    'firstName',
    'lastName',
    'nationality',
    'idType',
    'idNumber',
    'dob',
    'address1',
    'city',
    'state',
    'postalCode'
  ];
  const missing = required.filter((key) => !String(profile[key] || '').trim());
  if (missing.length) {
    throw new Error(`Missing required field(s): ${missing.join(', ')}`);
  }

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(profile.email)) {
    throw new Error('Email format is invalid.');
  }
}

function isAllowedPaypalSignupUrl(tabUrl) {
  try {
    const url = new URL(tabUrl || '');
    return url.protocol === 'https:'
      && url.hostname === 'www.paypal.com'
      && PAYPAL_SIGNUP_PATH_PATTERN.test(url.pathname);
  } catch (error) {
    return false;
  }
}

async function setStatus(text, type = '') {
  const payload = { text: text || 'Ready', type, at: Date.now() };
  await chrome.storage.local.set({ [STORAGE_KEYS.status]: payload });
  await chrome.runtime.sendMessage({ action: 'PAYPAL_SIGNUP_STATUS', ...payload }).catch(() => {});
}

function getTabDebugInfo(tab) {
  if (!tab) return null;
  return {
    id: tab.id || null,
    windowId: tab.windowId || null,
    active: Boolean(tab.active),
    url: tab.url || '',
    title: tab.title || ''
  };
}

function getProfileTextSummary(profileText) {
  const lines = String(profileText || '').split(/\r?\n/).filter((line) => line.trim());
  let keys = [];
  try {
    keys = Object.keys(parseProfileText(profileText));
  } catch (error) {
    keys = [];
  }

  return {
    charCount: String(profileText || '').length,
    lineCount: lines.length,
    keyCount: keys.length,
    keys
  };
}

function sanitizeDebugDetails(details = {}) {
  try {
    return JSON.parse(JSON.stringify(details, (key, value) => {
      if (key.toLowerCase().includes('profiletext')) {
        return getProfileTextSummary(value);
      }
      if (typeof value === 'string' && value.length > 500) {
        return `${value.slice(0, 500)}...`;
      }
      return value;
    }));
  } catch (error) {
    return { serializationError: error.message || 'Unable to serialize details.' };
  }
}

async function addDebugLog(event, details = {}) {
  const entry = {
    at: new Date().toISOString(),
    version: chrome.runtime.getManifest().version,
    event,
    details: sanitizeDebugDetails(details)
  };

  console.log('[PayPalSignupDebug]', entry);

  try {
    const data = await chrome.storage.local.get([STORAGE_KEYS.debugLog]);
    const current = Array.isArray(data[STORAGE_KEYS.debugLog]) ? data[STORAGE_KEYS.debugLog] : [];
    current.push(entry);
    const next = current.slice(-DEBUG_LOG_LIMIT);
    await chrome.storage.local.set({ [STORAGE_KEYS.debugLog]: next });
    await chrome.runtime.sendMessage({ action: 'PAYPAL_SIGNUP_DEBUG_LOG_UPDATED', entry }).catch(() => {});
  } catch (error) {
    console.warn('[PayPalSignupDebug] failed to persist log', error);
  }
}

function sendNativeImportMessage(message) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendNativeMessage(DATA_IMPORT_NATIVE_HOST, message, (response) => {
      const runtimeError = chrome.runtime.lastError;
      if (runtimeError) {
        reject(new Error(runtimeError.message || 'Native import host failed.'));
        return;
      }

      resolve(response);
    });
  });
}

async function consumeDataViaNativeHost() {
  const response = await sendNativeImportMessage({ action: 'consumeData' });
  if (!response || typeof response !== 'object') {
    throw new Error('Native import host returned an invalid response.');
  }
  if (response.ok === false) {
    throw new Error(response.error || 'Native import host failed.');
  }
  return { ...response, source: 'native' };
}

function getImportErrorMessage(error) {
  const message = String(error?.message || '');
  if (message.toLowerCase().includes('specified native messaging host not found')) {
    return 'Native import host is not visible to this browser process. Run install-native-host-admin.bat, fully close and reopen the browser or GoLogin profile, then reload the extension.';
  }
  return error?.message || 'Import failed.';
}

async function importDataFromHelper(options = {}) {
  await addDebugLog('import.request', {
    source: options.source || 'unknown',
    hasConfig: Boolean(options.config),
    importInProgress: Boolean(importInProgress),
    msSinceLastImport: Date.now() - lastImportFinishedAt
  });

  if (importInProgress) {
    await addDebugLog('import.reuse-in-progress', { source: options.source || 'unknown' });
    return importInProgress;
  }
  if (Date.now() - lastImportFinishedAt < DUPLICATE_HOTKEY_WINDOW_MS) {
    await addDebugLog('import.duplicate-blocked', {
      source: options.source || 'unknown',
      msSinceLastImport: Date.now() - lastImportFinishedAt
    });
    return { ok: false, error: 'Import Data was already triggered.' };
  }

  importInProgress = runImportDataFromHelper(options);
  try {
    return await importInProgress;
  } finally {
    lastImportFinishedAt = Date.now();
    importInProgress = null;
  }
}

async function waitForImportBeforeStartIfNeeded() {
  if (!importInProgress) return;

  await addDebugLog('start.waiting-for-import', {});
  await setStatus('Waiting for import data to finish before starting...', 'running');
  const result = await importInProgress;
  await addDebugLog('start.import-wait-finished', { result });
  if (!result?.ok) {
    throw new Error(result?.error || 'Import failed before start.');
  }
}

async function runImportDataFromHelper(options = {}) {
  try {
    await addDebugLog('import.begin', { source: options.source || 'unknown' });
    await setStatus(`Importing ${DATA_IMPORT_FILE_NAME}...`, 'running');

    const result = await consumeDataViaNativeHost();
    await addDebugLog('import.native-response', {
      ok: result.ok,
      source: result.source,
      remainingLines: result.remainingLines,
      dataFile: result.dataFile || null,
      lockWaitMs: Number.isFinite(result.lockWaitMs) ? result.lockWaitMs : null,
      profileLines: Array.isArray(result.profileLines) ? result.profileLines.length : null,
      profileText: result.profileText
    });

    const profileText = String(result.profileText || '').trim();
    const importedLineCount = Array.isArray(result.profileLines)
      ? result.profileLines.length
      : profileText.split(/\r?\n/).filter((line) => line.trim()).length;
    if (importedLineCount < DATA_IMPORT_LINE_COUNT) {
      throw new Error(`${DATA_IMPORT_FILE_NAME} returned ${importedLineCount} line(s). Need ${DATA_IMPORT_LINE_COUNT}.`);
    }

    const importedProfile = parseProfileText(profileText);
    if (!Object.keys(importedProfile).length) {
      throw new Error(`The first ${DATA_IMPORT_LINE_COUNT} lines in ${DATA_IMPORT_FILE_NAME} do not contain key=value data.`);
    }

    const remainingLines = Number.isFinite(result.remainingLines) ? result.remainingLines : '?';
    const statusText = `Imported ${DATA_IMPORT_LINE_COUNT} lines from ${DATA_IMPORT_FILE_NAME}. ${remainingLines} line(s) left.`;
    const nextStorage = {
      [STORAGE_KEYS.profileText]: profileText,
      [STORAGE_KEYS.status]: { text: statusText, type: 'done', at: Date.now() }
    };
    if (options.config && typeof options.config === 'object') {
      nextStorage[STORAGE_KEYS.config] = options.config;
    }

    await chrome.storage.local.set(nextStorage);
    await addDebugLog('import.storage-written', {
      importedLineCount,
      remainingLines,
      profileText
    });
    await chrome.runtime.sendMessage({
      action: 'PAYPAL_SIGNUP_PROFILE_IMPORTED',
      profileText,
      text: statusText,
      type: 'done',
      remainingLines
    }).catch(() => {});
    await chrome.runtime.sendMessage({
      action: 'PAYPAL_SIGNUP_STATUS',
      text: statusText,
      type: 'done',
      at: Date.now()
    }).catch(() => {});

    await addDebugLog('import.success', { importedLineCount, remainingLines });
    return { ok: true, profileText, text: statusText, type: 'done', remainingLines };
  } catch (error) {
    const message = getImportErrorMessage(error);
    await addDebugLog('import.error', { message, rawError: error?.message || String(error) });
    await setStatus(message, 'error');
    return { ok: false, error: message };
  }
}

async function getCommandTab(tab) {
  if (tab?.id) return tab;

  const [lastFocusedTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (lastFocusedTab?.id) return lastFocusedTab;

  const [currentTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return currentTab || null;
}

async function startSignupFromStoredProfile(tab) {
  await addDebugLog('start.request', {
    tab: getTabDebugInfo(tab),
    startInProgress: Boolean(startInProgress),
    importInProgress: Boolean(importInProgress),
    msSinceLastStart: Date.now() - lastStartFinishedAt
  });

  if (startInProgress) {
    await addDebugLog('start.reuse-in-progress', { tab: getTabDebugInfo(tab) });
    return startInProgress;
  }
  if (Date.now() - lastStartFinishedAt < DUPLICATE_HOTKEY_WINDOW_MS) {
    await addDebugLog('start.duplicate-blocked', {
      tab: getTabDebugInfo(tab),
      msSinceLastStart: Date.now() - lastStartFinishedAt
    });
    return { ok: false, error: 'Start was already triggered.' };
  }

  startInProgress = runStartSignupFromStoredProfile(tab);
  try {
    return await startInProgress;
  } finally {
    lastStartFinishedAt = Date.now();
    startInProgress = null;
  }
}

async function runStartSignupFromStoredProfile(tab) {
  try {
    const activeTab = await getCommandTab(tab);
    await addDebugLog('start.active-tab', { requestedTab: getTabDebugInfo(tab), activeTab: getTabDebugInfo(activeTab) });
    if (!activeTab?.id) {
      throw new Error('Active tab not found.');
    }
    if (!isAllowedPaypalSignupUrl(activeTab.url)) {
      throw new Error(PAYPAL_SIGNUP_URL_HINT);
    }

    await waitForImportBeforeStartIfNeeded();

    const data = await chrome.storage.local.get([
      STORAGE_KEYS.profileText,
      STORAGE_KEYS.config
    ]);
    const profileText = data[STORAGE_KEYS.profileText] || '';
    await addDebugLog('start.storage-read', {
      tab: getTabDebugInfo(activeTab),
      profileText,
      hasConfig: Boolean(data[STORAGE_KEYS.config])
    });
    const profile = parseProfileText(profileText);
    validateProfile(profile);

    const config = { ...DEFAULT_CONFIG, ...(data[STORAGE_KEYS.config] || {}) };

    await setStatus('Filling login info', 'running');
    await chrome.scripting.executeScript({
      target: { tabId: activeTab.id },
      files: ['content.js']
    });

    const [result] = await chrome.scripting.executeScript({
      target: { tabId: activeTab.id },
      func: (safeProfile, safeConfig) => {
        if (typeof window.__paypalSignupAutoFill !== 'function') {
          return { ok: false, error: 'Content script function is not available.' };
        }
        return window.__paypalSignupAutoFill(safeProfile, safeConfig);
      },
      args: [profile, config]
    });

    if (result?.result?.ok === false) {
      throw new Error(result.result.error || 'Unable to start.');
    }

    await addDebugLog('start.success', { tab: getTabDebugInfo(activeTab) });
    return { ok: true };
  } catch (error) {
    const message = error.message || 'Error';
    await addDebugLog('start.error', { tab: getTabDebugInfo(tab), message });
    await setStatus(message, 'error');
    return { ok: false, error: message };
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.action === 'PAYPAL_SIGNUP_START_FROM_SHORTCUT') {
    void addDebugLog('message.start-from-shortcut', {
      source: message.source || 'unknown',
      hotkey: message.hotkey || null,
      senderTab: getTabDebugInfo(sender.tab),
      senderFrameId: sender.frameId,
      senderUrl: sender.url || ''
    });
    startSignupFromStoredProfile(sender.tab)
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, error: error.message || 'Error' }));
    return true;
  }

  if (message?.action === 'PAYPAL_SIGNUP_IMPORT_DATA') {
    void addDebugLog('message.import-data', {
      source: message.source || 'unknown',
      hotkey: message.hotkey || null,
      senderTab: getTabDebugInfo(sender.tab),
      senderFrameId: sender.frameId,
      senderUrl: sender.url || '',
      hasConfig: Boolean(message.config)
    });
    importDataFromHelper({ config: message.config, source: message.source || 'runtime-message' })
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, error: error.message || 'Import failed.' }));
    return true;
  }

  if (message?.action === 'PAYPAL_SIGNUP_GET_DEBUG_LOG') {
    chrome.storage.local.get([STORAGE_KEYS.debugLog])
      .then((data) => sendResponse({ ok: true, log: data[STORAGE_KEYS.debugLog] || [] }))
      .catch((error) => sendResponse({ ok: false, error: error.message || 'Unable to read debug log.' }));
    return true;
  }

  if (message?.action === 'PAYPAL_SIGNUP_CLEAR_DEBUG_LOG') {
    chrome.storage.local.set({ [STORAGE_KEYS.debugLog]: [] })
      .then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, error: error.message || 'Unable to clear debug log.' }));
    return true;
  }

  return false;
});
