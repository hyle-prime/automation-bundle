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

function $(id) {
  return document.getElementById(id);
}

function getImportErrorMessage(error) {
  return error?.message || 'Import failed.';
}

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

function parseNumber(value, fallback, min, max = Number.POSITIVE_INFINITY) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  const valueAtLeastMin = Math.max(min, parsed);
  return Number.isFinite(max) ? Math.min(max, valueAtLeastMin) : valueAtLeastMin;
}

function parseFieldDelay(value, fallback = DEFAULT_CONFIG.delayMinMs) {
  return parseNumber(value, fallback, 0, 3000);
}

function parseTypingDelay(value) {
  return parseNumber(value, 25, 0);
}

function getFieldDelayRange(config = {}) {
  const legacyDelay = config.delayMs;
  const minSource = config.delayMinMs ?? legacyDelay ?? DEFAULT_CONFIG.delayMinMs;
  const maxSource = config.delayMaxMs ?? legacyDelay ?? DEFAULT_CONFIG.delayMaxMs;
  const first = parseFieldDelay(minSource);
  const second = parseFieldDelay(maxSource);

  return {
    delayMinMs: Math.min(first, second),
    delayMaxMs: Math.max(first, second)
  };
}

function getTypingDelayRange(config = {}) {
  const legacyTypingDelay = config.typingDelayMs;
  const minSource = config.typingDelayMinMs ?? legacyTypingDelay ?? DEFAULT_CONFIG.typingDelayMinMs;
  const maxSource = config.typingDelayMaxMs ?? legacyTypingDelay ?? DEFAULT_CONFIG.typingDelayMaxMs;
  const first = parseTypingDelay(minSource);
  const second = parseTypingDelay(maxSource);

  return {
    typingDelayMinMs: Math.min(first, second),
    typingDelayMaxMs: Math.max(first, second)
  };
}

function getConfigFromForm() {
  const fieldRange = getFieldDelayRange({
    delayMinMs: $('delayMinMs').value,
    delayMaxMs: $('delayMaxMs').value
  });
  const typingRange = getTypingDelayRange({
    typingDelayMinMs: $('typingDelayMinMs').value,
    typingDelayMaxMs: $('typingDelayMaxMs').value
  });

  return {
    ...fieldRange,
    ...typingRange,
    autoClickNext: $('autoClickNext').checked
  };
}

function setConfig(config = {}) {
  const merged = { ...DEFAULT_CONFIG, ...config };
  const hasNewFieldRange = config.delayMinMs !== undefined || config.delayMaxMs !== undefined;
  const fieldRange = !hasNewFieldRange && config.delayMs !== undefined
    ? getFieldDelayRange({ delayMs: config.delayMs })
    : getFieldDelayRange(merged);
  const hasNewTypingRange = config.typingDelayMinMs !== undefined || config.typingDelayMaxMs !== undefined;
  const typingRange = !hasNewTypingRange && config.typingDelayMs !== undefined
    ? getTypingDelayRange({ typingDelayMs: config.typingDelayMs })
    : getTypingDelayRange(merged);
  $('delayMinMs').value = String(fieldRange.delayMinMs);
  $('delayMaxMs').value = String(fieldRange.delayMaxMs);
  $('typingDelayMinMs').value = String(typingRange.typingDelayMinMs);
  $('typingDelayMaxMs').value = String(typingRange.typingDelayMaxMs);
  $('autoClickNext').checked = merged.autoClickNext !== false;
}

function isLegacyDefaultConfig(config) {
  if (!config || typeof config !== 'object') return false;

  const delayMin = Number.parseInt(config.delayMinMs ?? config.delayMs, 10);
  const delayMax = Number.parseInt(config.delayMaxMs ?? config.delayMs, 10);
  const typingMin = Number.parseInt(config.typingDelayMinMs ?? config.typingDelayMs, 10);
  const typingMax = Number.parseInt(config.typingDelayMaxMs ?? config.typingDelayMs, 10);

  return delayMin === 400
    && delayMax === 400
    && typingMin === 15
    && typingMax === 35;
}

function setStatus(text, type = '') {
  const status = $('status');
  status.textContent = text || 'Ready';
  status.className = type || '';
}

function formatDebugLog(log) {
  if (!Array.isArray(log) || !log.length) {
    return '';
  }

  return log.map((entry) => {
    const details = entry.details ? ` ${JSON.stringify(entry.details)}` : '';
    return `[${entry.at || ''}] v${entry.version || ''} ${entry.event || ''}${details}`;
  }).join('\n');
}

async function refreshDebugLog() {
  const response = await chrome.runtime.sendMessage({ action: 'PAYPAL_SIGNUP_GET_DEBUG_LOG' });
  if (!response?.ok) {
    throw new Error(response?.error || 'Unable to read debug log.');
  }

  $('debugLog').value = formatDebugLog(response.log || []);
}

async function copyDebugLog() {
  await refreshDebugLog();
  await navigator.clipboard.writeText($('debugLog').value || '');
  setStatus('Debug log copied', 'done');
}

async function clearDebugLog() {
  const response = await chrome.runtime.sendMessage({ action: 'PAYPAL_SIGNUP_CLEAR_DEBUG_LOG' });
  if (!response?.ok) {
    throw new Error(response?.error || 'Unable to clear debug log.');
  }
  $('debugLog').value = '';
  setStatus('Debug log cleared', 'done');
}

async function saveState(statusText = 'Saved') {
  const config = getConfigFromForm();
  await chrome.storage.local.set({
    [STORAGE_KEYS.profileText]: $('profileText').value,
    [STORAGE_KEYS.config]: config,
    [STORAGE_KEYS.status]: { text: statusText, type: 'done', at: Date.now() }
  });
  setStatus(statusText, 'done');
}

async function importDataFromFile() {
  const importButton = $('btnImport');
  importButton.disabled = true;

  try {
    setStatus(`Importing ${DATA_IMPORT_FILE_NAME}...`, 'running');
    const response = await chrome.runtime.sendMessage({
      action: 'PAYPAL_SIGNUP_IMPORT_DATA',
      config: getConfigFromForm()
    });

    if (!response?.ok) {
      throw new Error(response?.error || 'Import failed.');
    }

    if (typeof response.profileText === 'string') {
      $('profileText').value = response.profileText;
    }
    setStatus(response.text || `Imported ${DATA_IMPORT_LINE_COUNT} lines from ${DATA_IMPORT_FILE_NAME}.`, response.type || 'done');
  } catch (error) {
    const message = getImportErrorMessage(error);
    setStatus(message, 'error');
    await chrome.storage.local.set({
      [STORAGE_KEYS.status]: { text: message, type: 'error', at: Date.now() }
    });
  } finally {
    importButton.disabled = false;
  }
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab || null;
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

async function sendStopToActiveTab() {
  const tab = await getActiveTab();
  if (!tab?.id) return;

  try {
    await chrome.tabs.sendMessage(tab.id, { action: 'PAYPAL_SIGNUP_STOP' });
  } catch (error) {
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => {
          if (typeof window.__paypalSignupStop === 'function') {
            window.__paypalSignupStop();
            return true;
          }
          return false;
        }
      });
    } catch (innerError) {}
  }
}

async function startSignup() {
  try {
    const profileText = $('profileText').value;
    const profile = parseProfileText(profileText);
    validateProfile(profile);

    const config = getConfigFromForm();
    await chrome.storage.local.set({
      [STORAGE_KEYS.profileText]: profileText,
      [STORAGE_KEYS.config]: config,
      [STORAGE_KEYS.status]: { text: 'Ready', type: '', at: Date.now() }
    });

    const tab = await getActiveTab();
    if (!tab?.id) {
      throw new Error('Active tab not found.');
    }
    if (!isAllowedPaypalSignupUrl(tab.url)) {
      throw new Error(PAYPAL_SIGNUP_URL_HINT);
    }

    setStatus('Filling login info', 'running');

    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ['content.js']
    });

    const [result] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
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
  } catch (error) {
    setStatus(error.message || 'Error', 'error');
    await chrome.storage.local.set({
      [STORAGE_KEYS.status]: { text: error.message || 'Error', type: 'error', at: Date.now() }
    });
  }
}

document.addEventListener('DOMContentLoaded', async () => {
  const data = await chrome.storage.local.get([
    STORAGE_KEYS.profileText,
    STORAGE_KEYS.config,
    STORAGE_KEYS.status,
    STORAGE_KEYS.debugLog
  ]);

  $('profileText').value = data[STORAGE_KEYS.profileText] || '';
  const storedConfig = data[STORAGE_KEYS.config];
  const shouldMigrateDefaultConfig = isLegacyDefaultConfig(storedConfig);
  setConfig(shouldMigrateDefaultConfig ? DEFAULT_CONFIG : storedConfig);
  if (shouldMigrateDefaultConfig) {
    await chrome.storage.local.set({ [STORAGE_KEYS.config]: DEFAULT_CONFIG });
  }

  const savedStatus = data[STORAGE_KEYS.status];
  if (savedStatus?.text) {
    setStatus(savedStatus.text, savedStatus.type || '');
  } else {
    setStatus('Ready');
  }

  $('debugLog').value = formatDebugLog(data[STORAGE_KEYS.debugLog] || []);
});

$('btnSave').addEventListener('click', async () => {
  try {
    parseProfileText($('profileText').value);
    await saveState('Saved');
  } catch (error) {
    setStatus(error.message, 'error');
  }
});

$('btnImport').addEventListener('click', importDataFromFile);

$('btnStart').addEventListener('click', startSignup);

document.addEventListener('keydown', (event) => {
  if (event.repeat) return;

  if (event.key === 'F8') {
    event.preventDefault();
    $('btnStart').click();
    return;
  }

  if (event.ctrlKey && event.shiftKey && event.code === 'Digit7') {
    event.preventDefault();
    $('btnImport').click();
  }
});

$('btnStop').addEventListener('click', async () => {
  await sendStopToActiveTab();
  setStatus('Stopped', 'stopped');
  await chrome.storage.local.set({
    [STORAGE_KEYS.status]: { text: 'Stopped', type: 'stopped', at: Date.now() }
  });
});

$('btnClear').addEventListener('click', async () => {
  await sendStopToActiveTab();
  $('profileText').value = '';
  setConfig(DEFAULT_CONFIG);
  setStatus('Ready');
  await chrome.storage.local.remove([
    STORAGE_KEYS.profileText,
    STORAGE_KEYS.config,
    STORAGE_KEYS.status
  ]);
});

$('btnRefreshDebugLog').addEventListener('click', async () => {
  try {
    await refreshDebugLog();
    setStatus('Debug log refreshed', 'done');
  } catch (error) {
    setStatus(error.message || 'Unable to refresh debug log', 'error');
  }
});

$('btnCopyDebugLog').addEventListener('click', async () => {
  try {
    await copyDebugLog();
  } catch (error) {
    setStatus(error.message || 'Unable to copy debug log', 'error');
  }
});

$('btnClearDebugLog').addEventListener('click', async () => {
  try {
    await clearDebugLog();
  } catch (error) {
    setStatus(error.message || 'Unable to clear debug log', 'error');
  }
});

chrome.runtime.onMessage.addListener((message) => {
  if (message?.action === 'PAYPAL_SIGNUP_PROFILE_IMPORTED') {
    if (typeof message.profileText === 'string') {
      $('profileText').value = message.profileText;
    }
    setStatus(message.text, message.type || 'done');
    return;
  }

  if (message?.action === 'PAYPAL_SIGNUP_STATUS') {
    setStatus(message.text, message.type || '');
    return;
  }

  if (message?.action === 'PAYPAL_SIGNUP_DEBUG_LOG_UPDATED') {
    refreshDebugLog().catch(() => {});
  }
});
