if (typeof importScripts === 'function') {
  importScripts(
    'billing-trusted-input.js',
    'thai-address-client.js',
    'plus-checkout-shared.js',
    'plus-checkout-background.js',
    'graded-checkout-background.js',
    'multi-tab-f8-background.js'
  );
}

const PLUS_CHECKOUT_BACKGROUND = globalThis.__SAF_PLUS_CHECKOUT_BACKGROUND__ || null;
console.info(`[SAF] Background loaded v1.0.83; plus checkout=${PLUS_CHECKOUT_BACKGROUND ? 'ready' : 'unavailable'}`);

const STORAGE_FIELDS = [
  'country',
  'billingText',
  'cardList',
  'cardDelay',
  'delayMinMs',
  'delayMaxMs',
  'typingDelayMinMs',
  'typingDelayMaxMs',
  'typeDelay'
];

const PROGRESS_KEY = '_autoFillProgress';
const SUCCESSFUL_PAYMENT_CARD_KEY = '_safLastSuccessfulPaymentCard';
const STATUS_HISTORY_KEY_PREFIX = '_sessionStatusEntry_';
const ACTIVE_STATUS_SESSION_KEY = '_activeStatusSessionId';
const NATIVE_HOST = 'com.stripe_autofill_new_site.data_import';
const THAI_ADDRESS_API = globalThis.__SAF_THAI_ADDRESS_CLIENT__;
function notifyThaiAddressProgress(event) {
  const { tabId, runId, stage, geo, result } = event || {};
  if (!Number.isInteger(tabId) || tabId <= 0 || !runId || !['geo', 'address'].includes(stage)) return;
  let text;
  let type = 'done';
  if (stage === 'geo') {
    if (geo?.selectionMode === 'geo') {
      text = '✓ Đã đọc vùng ChatGPT · ' + geo.country + ' · ' + geo.region;
    } else {
      text = 'ChatGPT chưa cung cấp đủ country/region';
      type = 'running';
    }
  } else {
    text = (result?.resolvedMode === 'matched'
      ? '✓ Đã lấy bộ dữ liệu phù hợp'
      : '✓ Đã lấy bộ dữ liệu dự phòng')
      + ' · ' + result.country + ' · ' + result.region;
  }
  // Send directly before async history writes, in stage order, to this tab's top frame.
  try {
    Promise.resolve(chrome.tabs.sendMessage(tabId, {
      action: 'SAF_SHOW_TOAST',
      eventId: 'thai:' + tabId + ':' + runId + ':' + stage,
      text, type, variant: type === 'done' ? 'success' : null,
      sessionId: runId
    }, { frameId: 0 })).catch(() => {});
  } catch (_) {}
  try {
    Promise.resolve(sendStatus(
      stage === 'address' ? text + ' · bộ ' + result.recordId : text,
      type, { source: 'ctrl-shift-f8', sessionId: runId }
    )).catch(() => {});
  } catch (_) {}
}

const THAI_ADDRESS_CLIENT = THAI_ADDRESS_API?.create({
  storage: chrome.storage.local,
  tabStorage: chrome.storage.session || chrome.storage.local,
  send: message => sendNativeImportMessage(message),
  // Read only the requesting tab's ChatGPT response, including /checkout/*.
  // Never query another tab or an external geolocation service.
  fetchGeo: tabId => THAI_ADDRESS_API.fetchChatgptLocation(tabId),
  requireGeo: true,
  onProgress: notifyThaiAddressProgress
}) || null;
globalThis.__SAF_THAI_ADDRESS_RUNTIME__ = {
  prepareTab: async (tabId, runId) => {
    if (!THAI_ADDRESS_CLIENT) throw new Error('SQLite client chưa nạp. Reload extension trước Ctrl+Shift+F8.');
    return THAI_ADDRESS_CLIENT.prepareTab(tabId, runId);
  }
};

const DUPLICATE_HOTKEY_WINDOW_MS = 1200;
const IMPORTING_TITLE_MARKER = '[IMPORTING]';
const IMPORT_OK_TITLE_MARKER = '[IMPORT OK]';
const IMPORT_ERROR_TITLE_MARKER = '[IMPORT ERROR]';
const RESULTS_CARD_BATCH_SIZE = 1;
const MAX_CARDS_PER_START = 10;
const CHATGPT_ACCOUNT_URL = 'https://chatgpt.com/settings/account';
const CHATGPT_ACCOUNT_EMAIL_KEY = '_chatGptAccountEmail';
const AUTO_CREATE_HELPER_ID = 'mkgohmbhiedjbkcaakpmfkpoffonapeb';
const AUTO_CREATE_BINDING_KEY = '_safAutoCreateBindingV1';
const AUTO_CREATE_SUCCESS_OUTBOX_KEY = '_safAutoCreateSuccessOutboxV1';
const AUTO_CREATE_SUCCESS_ALARM = 'saf-auto-create-success-outbox';
const F9_WORKFLOW_STORAGE_KEY = '_safF9Workflow';
const F9_WORKFLOW_STALE_MS = 120000;
const OAICS_TAB_KEY_PREFIX = '_safOaicsLinkTab_';
const CHATGPT_ACCOUNT_EMAIL_SELECTOR = '#account-email span.select-text';
const CHATGPT_EMAIL_READ_TIMEOUT_MS = 20000;
const CHATGPT_EMAIL_POLL_INTERVAL_MS = 250;
const CHATGPT_NAVIGATION_TIMEOUT_MS = 30000;
const PROFILE_CLOSE_DELAY_MS = 500;
const STRIPE_IFRAME_FILLER_FILES = Object.freeze([
  'timing-config.js',
  'timing-utils.js',
  'billing-trusted-client.js',
  'iframe-filler.js'
]);

const F9_WORKFLOW_STATES = Object.freeze({
  IDLE: 'IDLE',
  COUNTING_TRIGGER: 'COUNTING_TRIGGER',
  SAVING_CARD: 'SAVING_CARD',
  NAVIGATING_CHATGPT: 'NAVIGATING_CHATGPT',
  READING_EMAIL: 'READING_EMAIL',
  UPDATING_SHEET: 'UPDATING_SHEET',
  SUCCESS: 'SUCCESS',
  FAILED: 'FAILED'
});

const DEFAULT_CONFIG = {
  cardDelay: 1000,
  delayMinMs: 800,
  delayMaxMs: 2000,
  typingDelayMinMs: 80,
  typingDelayMaxMs: 150
};

// gen_thai.py keeps the legacy "Thailand" country line and emits Thai-only
// address text on lines 2-6. Convert the Thai province only at the checkout
// boundary; the seven-line queue itself remains unchanged.
const THAILAND_PROVINCE_EN_BY_TH = Object.freeze({
  'กรุงเทพมหานคร': 'Bangkok',
  'สมุทรปราการ': 'Samut Prakan',
  'นนทบุรี': 'Nonthaburi',
  'ปทุมธานี': 'Pathum Thani',
  'พระนครศรีอยุธยา': 'Phra Nakhon Si Ayutthaya',
  'อ่างทอง': 'Ang Thong',
  'ลพบุรี': 'Lop Buri',
  'สิงห์บุรี': 'Sing Buri',
  'ชัยนาท': 'Chai Nat',
  'สระบุรี': 'Saraburi',
  'ชลบุรี': 'Chon Buri',
  'ระยอง': 'Rayong',
  'จันทบุรี': 'Chanthaburi',
  'ตราด': 'Trat',
  'ฉะเชิงเทรา': 'Chachoengsao',
  'ปราจีนบุรี': 'Prachin Buri',
  'นครนายก': 'Nakhon Nayok',
  'สระแก้ว': 'Sa Kaeo',
  'นครราชสีมา': 'Nakhon Ratchasima',
  'บุรีรัมย์': 'Buri Ram',
  'สุรินทร์': 'Surin',
  'ศรีสะเกษ': 'Si Sa Ket',
  'อุบลราชธานี': 'Ubon Ratchathani',
  'ยโสธร': 'Yasothon',
  'ชัยภูมิ': 'Chaiyaphum',
  'อำนาจเจริญ': 'Amnat Charoen',
  'บึงกาฬ': 'Bueng Kan',
  'หนองบัวลำภู': 'Nong Bua Lam Phu',
  'ขอนแก่น': 'Khon Kaen',
  'อุดรธานี': 'Udon Thani',
  'เลย': 'Loei',
  'หนองคาย': 'Nong Khai',
  'มหาสารคาม': 'Maha Sarakham',
  'ร้อยเอ็ด': 'Roi Et',
  'กาฬสินธุ์': 'Kalasin',
  'สกลนคร': 'Sakon Nakhon',
  'นครพนม': 'Nakhon Phanom',
  'มุกดาหาร': 'Mukdahan',
  'เชียงใหม่': 'Chiang Mai',
  'ลำพูน': 'Lamphun',
  'ลำปาง': 'Lampang',
  'อุตรดิตถ์': 'Uttaradit',
  'แพร่': 'Phrae',
  'น่าน': 'Nan',
  'พะเยา': 'Phayao',
  'เชียงราย': 'Chiang Rai',
  'แม่ฮ่องสอน': 'Mae Hong Son',
  'นครสวรรค์': 'Nakhon Sawan',
  'อุทัยธานี': 'Uthai Thani',
  'กำแพงเพชร': 'Kamphaeng Phet',
  'ตาก': 'Tak',
  'สุโขทัย': 'Sukhothai',
  'พิษณุโลก': 'Phitsanulok',
  'พิจิตร': 'Phichit',
  'เพชรบูรณ์': 'Phetchabun',
  'ราชบุรี': 'Ratchaburi',
  'กาญจนบุรี': 'Kanchanaburi',
  'สุพรรณบุรี': 'Suphan Buri',
  'นครปฐม': 'Nakhon Pathom',
  'สมุทรสาคร': 'Samut Sakhon',
  'สมุทรสงคราม': 'Samut Songkhram',
  'เพชรบุรี': 'Phetchaburi',
  'ประจวบคีรีขันธ์': 'Prachuap Khiri Khan',
  'นครศรีธรรมราช': 'Nakhon Si Thammarat',
  'กระบี่': 'Krabi',
  'พังงา': 'Phang Nga',
  'ภูเก็ต': 'Phuket',
  'สุราษฎร์ธานี': 'Surat Thani',
  'ระนอง': 'Ranong',
  'ชุมพร': 'Chumphon',
  'สงขลา': 'Songkhla',
  'สตูล': 'Satun',
  'ตรัง': 'Trang',
  'พัทลุง': 'Phatthalung',
  'ปัตตานี': 'Pattani',
  'ยะลา': 'Yala',
  'นราธิวาส': 'Narathiwat'
});

let importInProgress = null;
let lastImportFinishedAt = 0;
let lastImportSucceededAt = 0;
let cardsImportInProgress = null;
let lastCardsImportFinishedAt = 0;
let startInProgress = null;
let lastStartFinishedAt = 0;
let f9WorkflowRuntimeLocked = false;
let f9WorkflowRuntimeId = null;
const pendingOaicsSaves = new Map();
const checkoutStartReservations = new Map();
const GRADED_CHECKOUT_BACKGROUND = globalThis.__SAF_GRADED_CHECKOUT_FACTORY__?.create({
  getTab: getCommandTab,
  report: sendStatus,
  startMultiTab: (anchor) => MULTI_TAB_F8_BACKGROUND
    ? MULTI_TAB_F8_BACKGROUND.start(anchor)
    : Promise.resolve({ ok: false, code: 'multi_f8_unavailable', error: 'Module Ctrl+Shift+5 chưa được nạp.' }),
  otherWorkflowActive: async (tab) => {
    if (PLUS_CHECKOUT_BACKGROUND?.getActiveRun(tab?.id)?.tabId === tab?.id) return true;
    const key = PLUS_CHECKOUT_BACKGROUND?.storageKeyFor?.(tab?.id) || PLUS_CHECKOUT_BACKGROUND?.STORAGE_KEY;
    if (!key || !chrome.storage.session) return false;
    const stored = await chrome.storage.session.get(key);
    return stored[key]?.tabId === tab?.id;
  },
  closeProfile: (run, tab) => closeProfileWindowForTerminalPaymentFailure({
    reason: 'cslive_checkout', sessionId: run?.id || null
  }, { tab }),
  clickOffer: (run, message, sender) => PLUS_CHECKOUT_BACKGROUND.clickGradedOffer(run, message, sender)
}) || null;
const MULTI_TAB_F8_BACKGROUND = globalThis.__SAF_MULTI_TAB_F8_FACTORY__?.create({
  report: sendStatus,
  startTab: (tab, options) => startWithOaicsCapture(tab, options, true),
  persistSuccessfulCard: (run, winnerTab) => persistSuccessfulPaymentCard(run, winnerTab),
  getSuccessfulCardEvidenceId: async (run, winnerTab) => {
    const result = await persistSuccessfulPaymentCard(run, winnerTab, { probeOnly: true });
    return result.ok ? result.evidenceAttempt : '';
  },
  persistSuccessfulAccount: () => recordAutoCreateSuccess()
}) || null;

async function reserveCheckoutStart(kind, tab, task) {
  const target = await getCommandTab(tab);
  if (!Number.isInteger(target?.id)) {
    return { ok: false, code: 'active_tab_missing', error: 'Không tìm thấy tab đang hoạt động.' };
  }
  const current = checkoutStartReservations.get(target.id);
  if (current) {
    return current === kind
      ? { ok: true, code: 'already_starting' }
      : { ok: false, code: 'other_workflow_starting', error: 'Một quy trình checkout khác đang khởi động trong tab này.' };
  }
  checkoutStartReservations.set(target.id, kind);
  try { return await task(target); }
  finally { checkoutStartReservations.delete(target.id); }
}

// Billing email was removed from checkout. Delete only its obsolete storage key;
// the F9 account email uses CHATGPT_ACCOUNT_EMAIL_KEY and remains untouched.
try {
  chrome.storage.local.remove('email').catch(() => {});
} catch (error) {}

applyProfileStartupPreferences('startup');
chrome.runtime?.onInstalled?.addListener?.(() => {
  applyProfileStartupPreferences('installed');
});
chrome.runtime?.onStartup?.addListener?.(() => {
  applyProfileStartupPreferences('browser-startup');
});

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

function getConfigFromData(data = {}) {
  const legacyTypeDelay = data.typingDelayMinMs === undefined
    && data.typingDelayMaxMs === undefined
    && data.typeDelay !== undefined
    ? data.typeDelay
    : undefined;
  const [delayMinMs, delayMaxMs] = normalizeRange(
    data.delayMinMs,
    data.delayMaxMs,
    DEFAULT_CONFIG.delayMinMs,
    DEFAULT_CONFIG.delayMaxMs,
    0,
    10000
  );
  const [typingDelayMinMs, typingDelayMaxMs] = normalizeRange(
    data.typingDelayMinMs ?? legacyTypeDelay,
    data.typingDelayMaxMs ?? legacyTypeDelay,
    DEFAULT_CONFIG.typingDelayMinMs,
    DEFAULT_CONFIG.typingDelayMaxMs,
    0,
    10000
  );

  return {
    cardDelay: parseNumber(data.cardDelay, DEFAULT_CONFIG.cardDelay, 0, 600000),
    delayMinMs,
    delayMaxMs,
    typingDelayMinMs,
    typingDelayMaxMs
  };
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

function normalizeCheckoutCountry(value) {
  const country = String(value || '').trim();
  return country === 'ประเทศไทย' ? 'Thailand' : country;
}

function normalizeCheckoutProvince(countryValue, provinceValue) {
  const province = String(provinceValue || '').trim();
  if (normalizeCheckoutCountry(countryValue) !== 'Thailand') return province;
  return THAILAND_PROVINCE_EN_BY_TH[province] || province;
}

function buildBillingInfoFromData(data = {}) {
  const parsed = parseBillingText(data.billingText);
  const country = normalizeCheckoutCountry(data.country);
  return {
    fullName: parsed.fullName,
    country,
    doSi: normalizeCheckoutProvince(country, parsed.doSi),
    city: parsed.city,
    address1: parsed.address1,
    address2: parsed.address2,
    postalCode: parsed.postalCode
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

function parseCardList(cardList) {
  const lines = String(cardList || '').trim().split(/\r?\n/).filter((line) => line.trim());
  if (!lines.length) {
    throw new Error('No cards provided');
  }

  return lines.map((line, index) => {
    const parts = line.trim().split('|');
    if (parts.length < 3) {
      throw new Error(`Line ${index + 1} has invalid format (use: Number|MM/YY|CVC)`);
    }

    const card = {
      number: parts[0].trim(),
      expiry: parts[1].trim(),
      cvc: parts[2].trim()
    };
    const routeLength = Number.parseInt(parts[3], 10);
    const routePrefix = String(parts[4] || '').trim();
    const pan = card.number.replace(/\D/g, '');
    if (Number.isInteger(routeLength) && routeLength > 0
      && routePrefix.length === routeLength && /^\d+$/.test(routePrefix)
      && pan.startsWith(routePrefix)) {
      card.routeLength = routeLength;
      card.routePrefix = routePrefix;
    }
    return card;
  });
}

function parseSingleCard(cardText) {
  return parseCardList(cardText)[0];
}

function cardTextWithAssignedRoute(cardText, result = {}) {
  const card = parseSingleCard(cardText);
  const routeLength = Number.parseInt(result.routeLength, 10);
  const routePrefix = String(result.routePrefix || '').trim();
  const pan = String(card.number || '').replace(/\D/g, '');
  if (!Number.isInteger(routeLength) || routeLength <= 0
    || routePrefix.length !== routeLength || !/^\d+$/.test(routePrefix)
    || !pan.startsWith(routePrefix)) return cardText;
  return `${pan}|${card.expiry}|${card.cvc}|${routeLength}|${routePrefix}`;
}

function maskCardNumber(number) {
  const digits = String(number || '').replace(/\D/g, '');
  if (!digits) return '---- ---- ---- ----';
  return digits.replace(/(.{4})/g, '$1 ').trim();
}

function buildSuccessCardRecord(progress = {}) {
  const cardNumber = String(progress.cardNumber || progress.maskedNumber || '').replace(/\D/g, '');
  if (cardNumber.length < 12 || cardNumber.length > 19) {
    throw new Error('Live Card does not contain a valid card number.');
  }

  const expiryDigits = String(progress.expiry || '').replace(/\D/g, '');
  let month = '';
  let year = '';
  if (expiryDigits.length === 4) {
    month = expiryDigits.slice(0, 2);
    year = expiryDigits.slice(2, 4);
  } else if (expiryDigits.length === 6) {
    month = expiryDigits.slice(0, 2);
    year = expiryDigits.slice(4, 6);
  } else {
    throw new Error('Live Card does not contain a valid expiry date.');
  }

  const monthNumber = Number.parseInt(month, 10);
  if (!Number.isInteger(monthNumber) || monthNumber < 1 || monthNumber > 12) {
    throw new Error('Live Card does not contain a valid expiry date.');
  }

  const routeLength = Number.parseInt(progress.routeLength, 10);
  const routePrefix = String(progress.routePrefix || '').trim();
  const hasRouteLength = progress.routeLength !== null && progress.routeLength !== undefined
    && String(progress.routeLength).trim() !== '';
  const hasRoutePrefix = routePrefix !== '';
  const hasRoute = hasRouteLength || hasRoutePrefix;
  if (hasRoute && (!hasRouteLength || !hasRoutePrefix
    || ![8, 9, 10, 11].includes(routeLength)
    || routePrefix.length !== routeLength || !/^\d+$/.test(routePrefix)
    || !cardNumber.startsWith(routePrefix))) {
    throw new Error('Live Card contains incomplete or invalid routing metadata.');
  }

  return {
    cardNumber,
    expiry: `${String(monthNumber).padStart(2, '0')}/${year}`,
    routeLength: hasRoute ? routeLength : null,
    routePrefix: hasRoute ? routePrefix : null,
    attemptId: String(progress.attemptId || '').trim().toLowerCase()
  };
}

function buildInitialProgress(cardsOrTotal, country) {
  const cards = Array.isArray(cardsOrTotal) ? cardsOrTotal : [];
  const total = Array.isArray(cardsOrTotal)
    ? cards.length
    : parseNumber(cardsOrTotal, MAX_CARDS_PER_START, 0, 100);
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
  return 'running';
}

function buildStatusHistoryEntry(text, type, options = {}) {
  const at = Date.now();
  return {
    id: `${at}_${Math.random().toString(36).slice(2, 8)}`,
    at,
    text: String(text || ''),
    type: normalizeStatusType(type),
    source: options.source || 'background',
    sessionId: options.sessionId || null,
    logs: options.logs || undefined
  };
}

function getStatusHistoryKey(entry) {
  return `${STATUS_HISTORY_KEY_PREFIX}${entry.at}_${entry.id}`;
}

async function appendStatusHistory(text, type, options = {}) {
  const entry = buildStatusHistoryEntry(text, type, options);
  await chrome.storage.local.set({ [getStatusHistoryKey(entry)]: entry });
  return entry;
}

async function sendStatus(text, type = 'running', options = {}) {
  const entry = await appendStatusHistory(text, type, options).catch(() => null);
  const at = entry?.at || Date.now();
  await chrome.runtime.sendMessage({
    action: 'STATUS_UPDATE',
    text,
    type,
    at,
    sessionId: options.sessionId || null
  }).catch(() => {});

  if (Number.isInteger(options.tabId)) {
    await chrome.tabs.sendMessage(options.tabId, {
      action: 'SAF_SHOW_TOAST',
      eventId: entry?.id || `${at}_${options.sessionId || 'status'}`,
      text,
      type: normalizeStatusType(type),
      at,
      sessionId: options.sessionId || null
    }).catch(() => {});
  }
}

async function sendLog(text) {
  await chrome.runtime.sendMessage({ action: 'LOG', text }).catch(() => {});
}

async function setActionBadge(text, color, clearAfterMs = 0) {
  if (!chrome.action?.setBadgeText) return;
  await chrome.action.setBadgeText({ text }).catch(() => {});
  if (color && chrome.action?.setBadgeBackgroundColor) {
    await chrome.action.setBadgeBackgroundColor({ color }).catch(() => {});
  }
  if (clearAfterMs > 0) {
    setTimeout(() => {
      chrome.action.setBadgeText({ text: '' }).catch(() => {});
    }, clearAfterMs);
  }
}

function getChromeSetting(setting, details = {}) {
  return new Promise((resolve, reject) => {
    if (!setting?.get) {
      reject(new Error('Chrome setting is unavailable.'));
      return;
    }
    try {
      setting.get(details, (result) => {
        const runtimeError = chrome.runtime?.lastError;
        if (runtimeError) {
          reject(new Error(runtimeError.message || 'Chrome setting read failed.'));
          return;
        }
        resolve(result || {});
      });
    } catch (error) {
      reject(error);
    }
  });
}

function setChromeSetting(setting, details = {}) {
  return new Promise((resolve, reject) => {
    if (!setting?.set) {
      reject(new Error('Chrome setting is unavailable.'));
      return;
    }
    try {
      setting.set(details, () => {
        const runtimeError = chrome.runtime?.lastError;
        if (runtimeError) {
          reject(new Error(runtimeError.message || 'Chrome setting write failed.'));
          return;
        }
        resolve();
      });
    } catch (error) {
      reject(error);
    }
  });
}

function chromeSettingCanBeControlled(levelOfControl) {
  return levelOfControl === 'controllable_by_this_extension'
    || levelOfControl === 'controlled_by_this_extension';
}

async function disableAutofillPrivacySetting(settingName, label, reason = 'startup') {
  const setting = chrome.privacy?.services?.[settingName];
  if (!setting) {
    await sendLog(`${label} privacy setting is unavailable in this browser.`);
    return { ok: false, settingName, reason: 'privacy_setting_unavailable' };
  }

  const details = await getChromeSetting(setting, {});
  if (!chromeSettingCanBeControlled(details.levelOfControl)) {
    await sendLog(`${label} setting is ${details.levelOfControl || 'not controllable'}; browser save prompts may still appear.`);
    return { ok: false, settingName, reason: details.levelOfControl || 'not_controllable' };
  }

  if (details.value === false) {
    return { ok: true, settingName, changed: false, reason };
  }

  await setChromeSetting(setting, { value: false });
  await sendLog(`${label} disabled (${reason}).`);
  return { ok: true, settingName, changed: true, reason };
}

async function disableBrowserAutofillPrompts(reason = 'startup') {
  const results = await Promise.allSettled([
    disableAutofillPrivacySetting('autofillCreditCardEnabled', 'Credit card autofill', reason),
    disableAutofillPrivacySetting('autofillAddressEnabled', 'Address autofill', reason)
  ]);
  return results.map((result) => (
    result.status === 'fulfilled'
      ? result.value
      : { ok: false, reason: 'setting_failed', error: result.reason?.message || String(result.reason) }
  ));
}

async function disableCreditCardAutofill(reason = 'startup') {
  return disableAutofillPrivacySetting('autofillCreditCardEnabled', 'Credit card autofill', reason);
}

function applyProfileStartupPreferences(reason = 'startup') {
  return disableBrowserAutofillPrompts(reason).catch((error) => {
    sendLog(`Unable to disable browser autofill prompts: ${error?.message || error}`).catch(() => {});
    return { ok: false, reason: 'setting_failed', error: error?.message || String(error) };
  });
}

async function closeProfileWindowForTerminalPaymentFailure(message = {}, sender = {}) {
  const sessionId = message.sessionId || null;
  const tabId = sender?.tab?.id;
  const windowId = sender?.tab?.windowId;
  const csLiveCheckout = message.reason === 'cslive_checkout';
  await chrome.storage.local.remove([
    '_pendingCommand',
    PROGRESS_KEY,
    ACTIVE_STATUS_SESSION_KEY
  ]).catch(() => {});
  await sendStatus(csLiveCheckout
    ? 'Đã gặp checkout cs_live — dừng luồng và tắt profile.'
    : 'Payment not approved — dừng hẳn và tắt profile.', csLiveCheckout ? 'done' : 'error', {
    sessionId,
    tabId
  });

  if (!Number.isInteger(windowId) || !chrome.windows?.remove) {
    return { ok: false, code: 'window_unavailable' };
  }

  setTimeout(() => {
    chrome.windows.remove(windowId).catch((error) => {
      sendLog(`Unable to close profile window ${windowId}: ${error?.message || error}`).catch(() => {});
    });
  }, PROFILE_CLOSE_DELAY_MS);

  return { ok: true, code: 'profile_close_scheduled', windowId };
}

function sendNativeImportMessage(message) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendNativeMessage(NATIVE_HOST, message, (response) => {
      const runtimeError = chrome.runtime.lastError;
      if (runtimeError) {
        reject(new Error(runtimeError.message || 'Native import host failed.'));
        return;
      }
      resolve(response);
    });
  });
}

let autoCreateAccountQueue = Promise.resolve();
const AUTO_CREATE_NATIVE_TIMEOUT_MS = 20000;
function serializeAutoCreateAccount(task) {
  const next = autoCreateAccountQueue.catch(() => {}).then(task);
  autoCreateAccountQueue = next.catch(() => {});
  return next;
}

function validAutoCreateIdentity(value) {
  return value && /^[a-f0-9]{24}$/.test(String(value.profileId || ''))
    && /^[A-Za-z0-9_-]{8,100}$/.test(String(value.jobId || ''));
}

function isAutoCreateSuccessUrl(value) {
  try {
    const url = new URL(String(value || ''));
    return url.protocol === 'https:' && url.hostname === 'chatgpt.com'
      && !url.username && !url.password && !url.port && url.pathname === '/payments/success';
  } catch (_) { return false; }
}

async function sendAutoCreateNativeMessage(message) {
  let timer;
  try {
    return await Promise.race([
      sendNativeImportMessage(message),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('native_ack_timeout')), AUTO_CREATE_NATIVE_TIMEOUT_MS);
      })
    ]);
  } finally { clearTimeout(timer); }
}

async function bindAutoCreateAccount(message, sender) {
  if (sender?.id !== AUTO_CREATE_HELPER_ID || !validAutoCreateIdentity(message)
    || !/^[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}$/i.test(String(message.email || '').trim())) {
    return { ok: false, code: 'account_binding_rejected' };
  }
  return serializeAutoCreateAccount(async () => {
    const identity = { profileId: message.profileId, jobId: message.jobId };
    const stored = await chrome.storage.local.get(AUTO_CREATE_BINDING_KEY);
    const previous = stored[AUTO_CREATE_BINDING_KEY];
    if (previous && (!validAutoCreateIdentity(previous) || previous.profileId !== identity.profileId)) {
      return { ok: false, code: 'account_profile_conflict' };
    }
    const requestId = `f9-bind-${identity.jobId}`;
    const response = await sendAutoCreateNativeMessage({ schemaVersion: 1,
      action: 'persistAutoCreateAccountBinding', requestId, ...identity, email: String(message.email).trim() });
    validateNativeWorkflowResponse(response, requestId);
    if (!response.ok || response.profileId !== identity.profileId || response.jobId !== identity.jobId) {
      return { ok: false, code: String(response.code || 'account_binding_unconfirmed') };
    }
    await chrome.storage.local.set({ [AUTO_CREATE_BINDING_KEY]: identity });
    const readback = (await chrome.storage.local.get(AUTO_CREATE_BINDING_KEY))[AUTO_CREATE_BINDING_KEY];
    if (readback?.profileId !== identity.profileId || readback?.jobId !== identity.jobId) {
      return { ok: false, code: 'account_binding_readback_failed' };
    }
    return { ok: true, code: 'account_binding_saved', ...identity };
  }).catch(() => ({ ok: false, code: 'account_binding_unavailable' }));
}

async function scheduleAutoCreateSuccessRetry() {
  if (chrome.alarms?.create) {
    await chrome.alarms.create(AUTO_CREATE_SUCCESS_ALARM, { delayInMinutes: 1, periodInMinutes: 1 });
  }
}

// This function is always called inside serializeAutoCreateAccount. The
// outbox contains only opaque profile/job IDs; the email stays in the native
// binding journal until it is written to the user's success file.
async function flushAutoCreateSuccessOutbox() {
  const stored = await chrome.storage.local.get(AUTO_CREATE_SUCCESS_OUTBOX_KEY);
  const saved = stored[AUTO_CREATE_SUCCESS_OUTBOX_KEY];
  if (saved !== undefined && (!saved || typeof saved !== 'object' || Array.isArray(saved))) {
    throw new Error('success_outbox_invalid');
  }
  const outbox = { ...(saved || {}) };
  let lastFailure = '';
  for (const [key, entry] of Object.entries(outbox)) {
    if (!validAutoCreateIdentity(entry) || key !== `${entry.profileId}:${entry.jobId}`) {
      lastFailure = 'success_outbox_invalid';
      continue;
    }
    try {
      const requestId = `f9-success-account-${entry.jobId}`;
      const response = await sendAutoCreateNativeMessage({ schemaVersion: 1,
        action: 'appendAutoCreateSuccessAccount', requestId,
        profileId: entry.profileId, jobId: entry.jobId });
      validateNativeWorkflowResponse(response, requestId);
      if (!response.ok || response.profileId !== entry.profileId || response.jobId !== entry.jobId) {
        lastFailure = String(response.code || 'success_account_unconfirmed');
        continue;
      }
      delete outbox[key];
      await chrome.storage.local.set({ [AUTO_CREATE_SUCCESS_OUTBOX_KEY]: outbox });
    } catch (_) {
      lastFailure = 'success_account_write_failed';
    }
  }
  if (Object.keys(outbox).length) await scheduleAutoCreateSuccessRetry();
  else await chrome.alarms?.clear?.(AUTO_CREATE_SUCCESS_ALARM);
  return { ok: Object.keys(outbox).length === 0, code: lastFailure || 'success_account_saved' };
}

function retryAutoCreateSuccessOutbox() {
  return serializeAutoCreateAccount(async () => {
    const localResult = await flushAutoCreateSuccessOutbox();
    const stored = await chrome.storage.local.get(AUTO_CREATE_BINDING_KEY);
    if (!validAutoCreateIdentity(stored[AUTO_CREATE_BINDING_KEY])) return localResult;
    const requestId = 'f9-success-reconcile-pending';
    try {
      const response = await sendAutoCreateNativeMessage({ schemaVersion: 1,
        action: 'reconcileAutoCreateSuccessAccounts', requestId });
      validateNativeWorkflowResponse(response, requestId);
      if (response.ok) return localResult;
    } catch (_) { /* The native journal remains for the next retry. */ }
    await scheduleAutoCreateSuccessRetry();
    return { ok: false, code: 'success_reconciliation_pending' };
  })
    .catch(() => ({ ok: false, code: 'success_outbox_unavailable' }));
}

function recordAutoCreateSuccess() {
  return serializeAutoCreateAccount(async () => {
    const stored = await chrome.storage.local.get([AUTO_CREATE_BINDING_KEY, AUTO_CREATE_SUCCESS_OUTBOX_KEY]);
    const binding = stored[AUTO_CREATE_BINDING_KEY];
    if (!validAutoCreateIdentity(binding)) return { ok: false, code: 'account_binding_missing' };
    const saved = stored[AUTO_CREATE_SUCCESS_OUTBOX_KEY];
    if (saved !== undefined && (!saved || typeof saved !== 'object' || Array.isArray(saved))) {
      return { ok: false, code: 'success_outbox_invalid' };
    }
    const outbox = { ...(saved || {}) };
    const key = `${binding.profileId}:${binding.jobId}`;
    outbox[key] ||= { profileId: binding.profileId, jobId: binding.jobId, observedAt: Date.now() };
    await chrome.storage.local.set({ [AUTO_CREATE_SUCCESS_OUTBOX_KEY]: outbox });
    await scheduleAutoCreateSuccessRetry();
    return flushAutoCreateSuccessOutbox();
  }).catch(() => ({ ok: false, code: 'success_outbox_unavailable' }));
}

async function recoverAutoCreateSuccess() {
  await retryAutoCreateSuccessOutbox();
  try {
    const stored = await chrome.storage.local.get(AUTO_CREATE_BINDING_KEY);
    if (!validAutoCreateIdentity(stored[AUTO_CREATE_BINDING_KEY])) return;
    const tabs = await chrome.tabs.query({});
    if (tabs.some(tab => isAutoCreateSuccessUrl(tab.url))) await recordAutoCreateSuccess();
  } catch (_) { /* Existing outbox remains scheduled for the next wake. */ }
}

async function verifiedHandoff(message, sender) {
  const owner = message.owner;
  const reject = { ok: false, code: 'handoff_unconfirmed' };
  if (sender?.id !== AUTO_CREATE_HELPER_ID || !owner || !validAutoCreateIdentity(owner)
      || !Number.isInteger(owner.tabId) || !Number.isSafeInteger(owner.expiresAt)
      || owner.expiresAt > Date.now() + 35000 || !owner.documentId
      || ![owner.loginAttemptId, owner.requestId].every(v => typeof v === 'string' && /^[a-f0-9-]{36}$/i.test(v))) return reject;
  const current = async () => {
    const binding = (await chrome.storage.local.get(AUTO_CREATE_BINDING_KEY))[AUTO_CREATE_BINDING_KEY];
    if (binding?.jobId !== owner.jobId || binding.profileId !== owner.profileId) return false;
    const frame = await chrome.webNavigation.getFrame({ tabId: owner.tabId, frameId: 0 });
    return frame?.documentId === owner.documentId && new URL(frame.url).origin === 'https://chatgpt.com'
      && Date.now() < owner.expiresAt;
  };
  if (!await current()) return reject;
  return reserveCheckoutStart('graded', { id: owner.tabId }, target =>
    GRADED_CHECKOUT_BACKGROUND.start(target, { source: 'auto-create-offer-gate', handoff: owner,
      ledger: chrome.storage.local, current, queryOnly: message.queryOnly === true }));
}

chrome.runtime.onMessageExternal?.addListener((message, sender, sendResponse) => {
  if (message?.action === 'SAF_VERIFIED_HANDOFF') {
    serializeAutoCreateAccount(() => verifiedHandoff(message, sender))
      .then(sendResponse, () => sendResponse({ ok: false, code: 'handoff_unconfirmed' }));
    return true;
  }
  if (message?.action !== 'SAF_AUTO_CREATE_BIND_ACCOUNT') return false;
  bindAutoCreateAccount(message, sender).then((result) => {
    sendResponse(result);
    if (result.ok) recoverAutoCreateSuccess().catch(() => {});
  })
    .catch(() => sendResponse({ ok: false, code: 'account_binding_unavailable' }));
  return true;
});

chrome.tabs?.onUpdated?.addListener((tabId, changeInfo, tab) => {
  if (isAutoCreateSuccessUrl(changeInfo?.url)
    || (changeInfo?.status === 'complete' && isAutoCreateSuccessUrl(tab?.url))) {
    recordAutoCreateSuccess().catch(() => {});
  }
});
chrome.webNavigation?.onCommitted?.addListener((details) => {
  if (details?.frameId === 0 && isAutoCreateSuccessUrl(details.url)) {
    recordAutoCreateSuccess().catch(() => {});
  }
});
chrome.alarms?.onAlarm?.addListener((alarm) => {
  if (alarm?.name === AUTO_CREATE_SUCCESS_ALARM) retryAutoCreateSuccessOutbox().catch(() => {});
});
chrome.runtime.onStartup?.addListener?.(() => { recoverAutoCreateSuccess().catch(() => {}); });
recoverAutoCreateSuccess().catch(() => {});

function getOaicsIdentifier(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || parsed.hostname !== 'chatgpt.com'
      || parsed.username || parsed.password || (parsed.port && parsed.port !== '443')) return '';
    return parsed.pathname.match(/^\/checkout\/openai_llc\/oaics_([0-9a-fA-F]{32})\/?$/)?.[1]?.toLowerCase() || '';
  } catch (_) {
    return '';
  }
}

function getOaicsTabStorage() {
  if (!chrome.storage.session) throw new Error('Không có bộ nhớ phiên để theo dõi link theo tab.');
  return chrome.storage.session;
}

function queueOaicsSave(tab) {
  if (!Number.isInteger(tab?.id)) return Promise.resolve();
  const tabId = tab.id;
  const previous = pendingOaicsSaves.get(tabId) || Promise.resolve();
  const task = previous.catch(() => {}).then(async () => {
    const storage = getOaicsTabStorage();
    const key = `${OAICS_TAB_KEY_PREFIX}${tabId}`;
    await storage.remove(key);
    const identifier = getOaicsIdentifier(tab.url);
    if (!identifier) return;

    const response = await sendNativeImportMessage({ action: 'saveOaicsLink', url: tab.url });
    if (!response?.ok || response.identifier !== identifier) {
      throw new Error(response?.error || response?.code || 'Native host không hỗ trợ lưu link OAICS.');
    }
    await storage.set({ [key]: { identifier } });
    await sendStatus(response.code === 'already_exists'
      ? 'Link OAICS đã có trong link_result.txt; không ghi trùng.'
      : 'Đã lưu link OAICS vào link_result.txt.', 'done', { tabId });
  });
  pendingOaicsSaves.set(tabId, task);
  task.then(
    () => { if (pendingOaicsSaves.get(tabId) === task) pendingOaicsSaves.delete(tabId); },
    () => { if (pendingOaicsSaves.get(tabId) === task) pendingOaicsSaves.delete(tabId); }
  );
  return task;
}

async function markSavedOaicsForTab(tabId, currentUrl = '') {
  try {
    const pending = pendingOaicsSaves.get(tabId);
    if (pending) await pending;
    const key = `${OAICS_TAB_KEY_PREFIX}${tabId}`;
    const stored = await getOaicsTabStorage().get(key);
    const identifier = stored[key]?.identifier;
    if (!identifier) return;
    const currentIdentifier = getOaicsIdentifier(currentUrl);
    if (currentIdentifier && currentIdentifier !== identifier) {
      throw new Error('Trang OAICS hiện tại khác link đã lưu bằng F8 trên tab này.');
    }
    const response = await sendNativeImportMessage({ action: 'markOaicsLink', identifier });
    if (!response?.ok || response.identifier !== identifier) {
      throw new Error(response?.error || response?.code || 'Không đánh dấu được link OAICS.');
    }
    await sendStatus(response.code === 'already_marked'
      ? 'Link OAICS này đã được đánh dấu X.'
      : 'Đã đánh dấu X cho link OAICS trong link_result.txt.', 'done', { tabId });
  } catch (error) {
    await sendStatus(`Không thể đánh dấu link OAICS: ${error?.message || error}`, 'error', { tabId }).catch(() => {});
  }
}

async function startWithOaicsCapture(tab, options, shouldCapture) {
  if (await options?.isCancelled?.()) return { ok: false, code: 'cancelled', error: 'Đã dừng luồng F8.' };
  if (shouldCapture && Number.isInteger(tab?.id)) {
    try {
      await queueOaicsSave(tab);
    } catch (error) {
      await sendStatus(`Không thể lưu link OAICS: ${error?.message || error}`, 'error', { tabId: tab.id }).catch(() => {});
    }
  }
  if (await options?.isCancelled?.()) return { ok: false, code: 'cancelled', error: 'Đã dừng luồng F8.' };
  return startFromStoredData(tab, options);
}

async function consumeUzbekistanViaNativeHost(options = {}) {
  if (THAI_ADDRESS_CLIENT) {
    const saved = await chrome.storage.local.get('_safThaiProvinceV1');
    return THAI_ADDRESS_CLIENT.importProvince(typeof options.province === 'string' ? options.province : saved._safThaiProvinceV1 || '');
  }
  const response = await sendNativeImportMessage({ action: 'consumeUzbekistan' });
  if (!response || typeof response !== 'object') {
    throw new Error('Native import host returned an invalid response.');
  }
  if (response.ok === false) {
    throw new Error(response.error || 'Native import host failed.');
  }
  return response;
}

async function consumeNextCardViaNativeHost() {
  const response = await sendNativeImportMessage({ action: 'consumeNextCard' });
  if (!response || typeof response !== 'object') {
    throw new Error('Native import host returned an invalid response.');
  }
  if (response.ok === false) {
    throw new Error(response.error || 'Native import host failed.');
  }
  return response;
}

function getF9WorkflowStorage() {
  return chrome.storage.session || chrome.storage.local;
}

function createF9WorkflowError(code, message, details = {}) {
  const error = new Error(message || code || 'F9 workflow failed.');
  error.code = code || 'invalid_response';
  Object.assign(error, details);
  return error;
}

function normalizeChatGptAccountEmail(value) {
  const text = String(value ?? '').trim().replace(/^email\s*/i, '');
  const match = text.match(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i);
  if (!match) {
    throw createF9WorkflowError('invalid_email', 'ChatGPT Account did not return a valid email address.');
  }
  return match[0].trim().toLowerCase();
}

function isChatGptAccountUrl(value) {
  try {
    const url = new URL(String(value || ''));
    return url.protocol === 'https:'
      && url.hostname.toLowerCase() === 'chatgpt.com'
      && url.pathname.replace(/\/+$/, '').toLowerCase() === '/settings/account';
  } catch (error) {
    return false;
  }
}

function getSafeDiagnosticMessage(error) {
  return String(error?.message || error || 'Unknown error')
    .replace(/\b[^\s@]+@[^\s@]+\.[^\s@]+\b/gi, '<EMAIL>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
}

function createF9WorkflowId(now = Date.now()) {
  const timestamp = new Date(now)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z');
  return `f9-${timestamp}-${Math.random().toString(16).slice(2, 8).padEnd(6, '0')}`;
}

async function getStoredF9Workflow() {
  const storage = getF9WorkflowStorage();
  const data = await storage.get(F9_WORKFLOW_STORAGE_KEY);
  return data[F9_WORKFLOW_STORAGE_KEY] || null;
}

async function persistF9WorkflowState(workflow, state) {
  workflow.state = state;
  workflow.updatedAt = Date.now();
  await getF9WorkflowStorage().set({
    [F9_WORKFLOW_STORAGE_KEY]: {
      id: workflow.id,
      state: workflow.state,
      tabId: workflow.tabId,
      trigger: workflow.trigger,
      startedAt: workflow.startedAt,
      updatedAt: workflow.updatedAt
    }
  });
}

async function releaseF9Workflow(workflowId) {
  const storage = getF9WorkflowStorage();
  const current = await getStoredF9Workflow().catch(() => null);
  if (!current || current.id === workflowId) {
    await storage.remove(F9_WORKFLOW_STORAGE_KEY).catch(() => {});
  }
}

async function getActiveF9WorkflowOrClearStale() {
  const existing = await getStoredF9Workflow().catch(() => null);
  if (!existing) return null;

  if (existing.state === F9_WORKFLOW_STATES.IDLE) {
    await getF9WorkflowStorage().remove(F9_WORKFLOW_STORAGE_KEY).catch(() => {});
    return null;
  }

  const lastUpdatedAt = Number(existing.updatedAt || existing.startedAt || 0);
  if (lastUpdatedAt > 0 && Date.now() - lastUpdatedAt <= F9_WORKFLOW_STALE_MS) {
    return existing;
  }

  const storage = getF9WorkflowStorage();
  await storage.set({
    [F9_WORKFLOW_STORAGE_KEY]: {
      id: existing.id || null,
      state: F9_WORKFLOW_STATES.FAILED,
      code: 'workflow_timeout',
      tabId: existing.tabId,
      trigger: existing.trigger || 'unknown',
      startedAt: existing.startedAt || 0,
      updatedAt: Date.now()
    }
  }).catch(() => {});
  await sendStatus(getF9StatusMessage('workflow_timeout'), 'error', {
    source: 'f9-workflow',
    sessionId: existing.id || null
  });
  await storage.remove(F9_WORKFLOW_STORAGE_KEY).catch(() => {});
  return null;
}

async function captureF9TabId(sender) {
  if (Number.isInteger(sender?.tab?.id)) return sender.tab.id;

  const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!Number.isInteger(activeTab?.id)) {
    throw createF9WorkflowError('invalid_request', 'Không xác định được tab đã kích hoạt F9.');
  }
  return activeTab.id;
}

async function navigateCapturedTabToChatGpt(tabId) {
  return new Promise((resolve, reject) => {
    let completed = false;
    let timeoutId = null;

    const cleanup = () => {
      if (timeoutId) clearTimeout(timeoutId);
      chrome.tabs.onUpdated.removeListener(onUpdated);
    };
    const finish = (error, tab) => {
      if (completed) return;
      completed = true;
      cleanup();
      if (error) reject(error);
      else resolve(tab);
    };
    const checkTab = (tab) => {
      if (!tab || tab.id !== tabId) return false;
      if (tab.status === 'complete' && isChatGptAccountUrl(tab.url)) {
        finish(null, tab);
        return true;
      }
      return false;
    };
    const onUpdated = (updatedTabId, changeInfo, tab) => {
      if (updatedTabId !== tabId) return;
      if (changeInfo.status === 'complete' || changeInfo.url) checkTab(tab);
    };

    chrome.tabs.onUpdated.addListener(onUpdated);
    timeoutId = setTimeout(() => {
      finish(createF9WorkflowError(
        'navigation_failed',
        'ChatGPT Account không tải xong trong thời hạn cho phép.'
      ));
    }, CHATGPT_NAVIGATION_TIMEOUT_MS);

    chrome.tabs.update(tabId, { url: CHATGPT_ACCOUNT_URL }).then((tab) => {
      if (checkTab(tab)) return;
      chrome.tabs.get(tabId).then(checkTab).catch((error) => {
        finish(createF9WorkflowError('navigation_failed', getSafeDiagnosticMessage(error)));
      });
    }).catch((error) => {
      finish(createF9WorkflowError('navigation_failed', getSafeDiagnosticMessage(error)));
    });
  });
}

function readChatGptAccountEmailFromDocument(selector, timeoutMs, pollIntervalMs, requestId) {
  const emailPattern = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i;
  const extractEmail = (value) => {
    const text = String(value ?? '').trim().replace(/^email\s*/i, '');
    const match = text.match(emailPattern);
    return match ? match[0].trim() : '';
  };
  const isVisible = (element) => {
    if (!element || element.getClientRects().length === 0) return false;
    const style = window.getComputedStyle(element);
    return style.visibility !== 'hidden' && style.display !== 'none';
  };
  const readEmail = () => {
    const elements = Array.from(document.querySelectorAll(selector)).filter(isVisible);
    const matches = elements
      .map((element) => extractEmail(element.innerText || element.textContent || ''))
      .filter(Boolean);
    const uniqueEmails = Array.from(new Set(matches.map((email) => email.toLowerCase())));

    if (uniqueEmails.length === 1) return { email: uniqueEmails[0], ambiguous: false };
    return { email: '', ambiguous: uniqueEmails.length > 1 };
  };

  if (
    window.location.hostname.toLowerCase() !== 'chatgpt.com'
    || window.location.pathname.replace(/\/+$/, '').toLowerCase() !== '/settings/account'
  ) {
    return {
      ok: false,
      code: 'email_timeout',
      requestId,
      error: 'ChatGPT Account route did not load.'
    };
  }

  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs;
    let sawAmbiguousEmail = false;
    const poll = () => {
      const result = readEmail();
      if (result.email) {
        resolve({ ok: true, code: 'email_found', requestId, email: result.email });
        return;
      }
      sawAmbiguousEmail = sawAmbiguousEmail || result.ambiguous;
      if (Date.now() >= deadline) {
        resolve({
          ok: false,
          code: 'email_timeout',
          requestId,
          error: sawAmbiguousEmail
            ? 'ChatGPT Account returned more than one visible account email.'
            : 'ChatGPT Account email field was not found within 20 seconds.'
        });
        return;
      }
      setTimeout(poll, pollIntervalMs);
    };
    poll();
  });
}

async function readChatGptAccountEmail(tabId, requestId) {
  let results;
  try {
    results = await chrome.scripting.executeScript({
      target: { tabId },
      func: readChatGptAccountEmailFromDocument,
      args: [
        CHATGPT_ACCOUNT_EMAIL_SELECTOR,
        CHATGPT_EMAIL_READ_TIMEOUT_MS,
        CHATGPT_EMAIL_POLL_INTERVAL_MS,
        requestId
      ]
    });
  } catch (error) {
    throw createF9WorkflowError('email_timeout', getSafeDiagnosticMessage(error));
  }

  const result = results?.[0]?.result;
  if (result?.requestId !== requestId) {
    throw createF9WorkflowError('invalid_response', 'ChatGPT email capture requestId did not match.');
  }
  if (!result?.ok || !result.email) {
    throw createF9WorkflowError(
      result?.code || 'email_timeout',
      result?.error || 'ChatGPT Account email was not found.'
    );
  }
  return normalizeChatGptAccountEmail(result.email);
}

async function persistChatGptAccountEmail(email) {
  await chrome.storage.local.set({
    [CHATGPT_ACCOUNT_EMAIL_KEY]: email,
    lastChatGptAccountEmail: email,
    _chatGptAccountEmailUpdatedAt: Date.now()
  });
}

function validateNativeWorkflowResponse(response, requestId) {
  if (
    !response
    || typeof response !== 'object'
    || response.schemaVersion !== 1
    || response.requestId !== requestId
    || typeof response.ok !== 'boolean'
    || typeof response.code !== 'string'
    || !response.code
  ) {
    throw createF9WorkflowError('invalid_response', 'Native host returned an invalid workflow response.');
  }
  return response;
}

async function incrementGoogleSheetCounter(requestId) {
  let response;
  try {
    response = await sendNativeImportMessage({
      schemaVersion: 1,
      action: 'increment_google_sheet_counter',
      requestId
    });
  } catch (error) {
    throw createF9WorkflowError('network_error', getImportErrorMessage(error));
  }

  validateNativeWorkflowResponse(response, requestId);
  if (!response.ok) {
    throw createF9WorkflowError(response.code, response.error || response.code, {
      attempts: response.attempts
    });
  }
  return response;
}

function getCounterSuccessText(response) {
  const counterValue = Number(response?.counterValue);
  if (Number.isSafeInteger(counterValue)) {
    return `✅ Đã xác nhận KHO PLUS I1 = ${counterValue}.`;
  }
  return '✅ Đã xác nhận lần kích hoạt này trong KHO PLUS I1.';
}

function announceCounterSuccessOnce(state, response, statusOptions) {
  if (!state) return Promise.resolve(false);
  if (state.successAnnouncementPromise) return state.successAnnouncementPromise;

  state.successAnnounced = true;
  state.successAnnouncementPromise = sendStatus(
    getCounterSuccessText(response),
    'done',
    statusOptions
  ).then(() => true);
  return state.successAnnouncementPromise;
}

function startGoogleSheetCounter(requestId, statusOptions) {
  const state = {
    requestSent: true,
    confirmed: false,
    settled: false,
    code: 'pending',
    response: null,
    error: null,
    startedAt: Date.now(),
    elapsedMs: 0,
    successAnnounced: false,
    successAnnouncementPromise: null,
    promise: null
  };

  state.promise = incrementGoogleSheetCounter(requestId).then(
    (response) => {
      state.confirmed = true;
      state.settled = true;
      state.code = response.code;
      state.response = response;
      state.elapsedMs = Date.now() - state.startedAt;
      console.info('[SAF F9] I1 counter acknowledgement', {
        requestId,
        code: state.code,
        elapsedMs: state.elapsedMs
      });
      announceCounterSuccessOnce(state, response, statusOptions).catch(() => {});
      return state;
    },
    (error) => {
      state.settled = true;
      state.code = String(error?.code || 'invalid_response');
      state.error = error;
      state.elapsedMs = Date.now() - state.startedAt;
      console.warn('[SAF F9] I1 counter acknowledgement unavailable', {
        requestId,
        code: state.code,
        elapsedMs: state.elapsedMs
      });
      return state;
    }
  );
  return state;
}

async function updateGoogleSheetStatus(requestId, email, counterPreincremented = false) {
  let response;
  try {
    response = await sendNativeImportMessage({
      schemaVersion: 1,
      action: 'update_google_sheet_status',
      requestId,
      email,
      counterPreincremented: counterPreincremented === true
    });
  } catch (error) {
    throw createF9WorkflowError('network_error', getImportErrorMessage(error));
  }

  validateNativeWorkflowResponse(response, requestId);
  if (!response.ok) {
    throw createF9WorkflowError(response.code, response.error || response.code, {
      matchCount: response.matchCount,
      attempts: response.attempts,
      counterValue: response.counterValue,
      counterIncremented: response.counterIncremented,
      counterDeduplicated: response.counterDeduplicated
    });
  }
  return response;
}

function getF9StatusMessage(code, context = {}) {
  const email = context.email || 'email tài khoản ChatGPT';
  const matchCount = Number(context.matchCount || 0);
  const messages = {
    workflow_already_running: 'Một workflow F9 khác đang chạy. Yêu cầu mới đã bị bỏ qua.',
    workflow_timeout: 'Workflow F9 đã quá thời hạn và lock đã được giải phóng.',
    card_save_failed: 'Không thể lưu Live Card vào success_card.txt. Workflow đã dừng.',
    local_write_access_denied: 'Windows từ chối quyền ghi file cục bộ. Hãy kiểm tra quyền thư mục Uzebekistan.',
    local_write_io_failed: 'File cục bộ đang bị chương trình khác khóa hoặc thiết bị lưu trữ báo lỗi I/O.',
    attempt_hmac_key_unavailable: 'Thiếu ATTEMPT_EVENTS_HMAC_KEY hợp lệ; chưa ghi success_card hoặc attempt event.',
    invalid_attempt_event: 'Dữ liệu attempt không hợp lệ; chưa ghi event.',
    attempt_card_invalid: 'PAN của attempt không hợp lệ; chưa ghi event.',
    attempt_expiry_invalid: 'Ngày hết hạn của attempt không hợp lệ; chưa ghi event.',
    attempt_route_missing: 'Route chỉ có một trong hai trường length/prefix; chưa ghi event.',
    attempt_route_invalid: 'Route được gán không thuộc L8/L9/L10/L11 hoặc sai định dạng.',
    attempt_route_mismatch: 'Route được gán không khớp PAN của attempt; đã chặn ghi sai attribution.',
    attempt_failure_invalid: 'Kết quả thất bại thiếu failure class hoặc lý do hợp lệ.',
    attempt_event_write_failed: 'Không thể ghi attempt_events.jsonl. Workflow đã dừng.',
    attempt_event_access_denied: 'Windows từ chối quyền ghi attempt_events.jsonl.',
    attempt_event_io_failed: 'attempt_events.jsonl đang bị chương trình khác khóa hoặc thiết bị lưu trữ báo lỗi I/O.',
    attempt_event_log_invalid: 'attempt_events.jsonl có JSON hoặc event_sequence không hợp lệ; chưa ghi thêm dữ liệu.',
    request_id_conflict: 'requestId đã tồn tại nhưng nội dung attempt khác; đã chặn ghi lặp sai dữ liệu.',
    attempt_event_lock_timeout: 'Đang có profile khác ghi attempt_events.jsonl; đã hết thời gian chờ khóa.',
    email_timeout: 'Không tìm thấy email tài khoản trong trang ChatGPT Account trong thời hạn cho phép.',
    invalid_email: 'Email đọc từ ChatGPT Account không hợp lệ.',
    sheet_not_found: 'Không tìm thấy sheet KHO PLUS.',
    header_not_found: 'Không tìm thấy cột Gmail hoặc Trạng Thái trong KHO PLUS. I1 đã được tính cho lần kích hoạt này.',
    duplicate_header: 'KHO PLUS có header Gmail hoặc Trạng Thái bị trùng; không đổi trạng thái hàng nào. I1 đã được tính cho lần kích hoạt này.',
    invalid_counter: 'Ô I1 trong KHO PLUS phải chứa một số nguyên và không được là công thức.',
    invalid_secret: 'Apps Script từ chối shared secret; không cập nhật dòng nào.',
    invalid_request: 'Yêu cầu cập nhật Google Sheet không hợp lệ.',
    invalid_action: 'Native host chưa hỗ trợ bước tăng I1 trước khi mở ChatGPT. Hãy dùng stripe_autofill_native_host.exe mới.',
    busy: 'Google Sheet đang bận sau các lần retry; không cập nhật dòng nào.',
    sheet_config_missing: 'Thiếu google_sheet_status_config.json cạnh native host.',
    sheet_endpoint_missing: 'Cấu hình native host thiếu webAppUrl.',
    sheet_secret_missing: 'Cấu hình native host thiếu sharedSecret.',
    sheet_feature_disabled: 'Tính năng cập nhật Google Sheet đang bị tắt trong cấu hình native host.',
    invalid_config: 'Cấu hình Google Sheet của native host không hợp lệ.',
    network_error: 'Không thể kết nối Google Apps Script sau các lần retry.',
    timeout: 'Google Apps Script hết thời gian chờ sau 3 attempts.',
    invalid_response: 'Google Apps Script hoặc native host trả response không hợp lệ.',
    navigation_failed: 'Không thể mở đúng tab ChatGPT Account.'
  };

  if (code === 'email_not_found') {
    return `Không tìm thấy ${email} trong cột Gmail của KHO PLUS. Không đổi trạng thái hàng nào; I1 đã được tính cho lần kích hoạt này.`;
  }
  if (code === 'duplicate_email') {
    return `Tìm thấy ${matchCount || 'nhiều'} dòng chứa ${email}. Không đổi trạng thái hàng nào; I1 đã được tính cho lần kích hoạt này.`;
  }
  return messages[code] || `Workflow F9 thất bại (${code || 'unknown_error'}).`;
}

async function saveLiveCardToSuccessFile(options = {}) {
  const requestId = String(options.requestId || '');
  try {
    const hasSuppliedProgress = Object.prototype.hasOwnProperty.call(options, 'progress');
    const stored = hasSuppliedProgress
      ? {}
      : await chrome.storage.local.get(PROGRESS_KEY).catch(() => ({}));
    const record = buildSuccessCardRecord(hasSuppliedProgress ? options.progress : stored[PROGRESS_KEY]);
    const response = await sendNativeImportMessage({
      schemaVersion: 1,
      action: 'appendSuccessCard',
      requestId,
      cardNumber: record.cardNumber,
      expiry: record.expiry,
      routeLength: record.routeLength,
      routePrefix: record.routePrefix,
      ...(record.attemptId ? { attemptId: record.attemptId } : {})
    });

    validateNativeWorkflowResponse(response, requestId);
    if (!response.ok) {
      const code = String(response.code || 'card_save_failed');
      throw createF9WorkflowError(code, response.error || getF9StatusMessage(code));
    }
    return { ok: true, code: response.code };
  } catch (error) {
    if (error?.code) throw error;
    throw createF9WorkflowError('card_save_failed', getImportErrorMessage(error));
  }
}

async function persistSuccessfulPaymentCard(run, winnerTab, options = {}) {
  const tabId = winnerTab?.id;
  const stored = await chrome.storage.local.get([SUCCESSFUL_PAYMENT_CARD_KEY, PROGRESS_KEY]).catch(() => ({}));
  const expectedSessionId = run?.sessionIds?.[String(tabId)];
  const explicit = stored[SUCCESSFUL_PAYMENT_CARD_KEY];
  const fallback = stored[PROGRESS_KEY];
  const owned = run?.submitLease?.tabId === tabId
    && run.submitLease.sessionId === expectedSessionId ? run.submitLease.cardEvidence : null;
  const progress = owned || (explicit?.sessionId === expectedSessionId ? explicit
    : fallback?.sessionId === expectedSessionId ? fallback : null);
  const evidenceAt = Number(progress?.recordedAt ?? progress?.updatedAt);
  if (!progress || progress.schemaVersion !== 1 || !Number.isInteger(tabId)
    || expectedSessionId !== progress.sessionId
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(progress.attemptId || ''))
    || !Number.isFinite(evidenceAt) || evidenceAt > Date.now()
    || (!owned && Date.now() - evidenceAt > 10 * 60 * 1000)) {
    return { ok: false, code: 'successful_card_evidence_missing', error: 'Successful card evidence is unavailable.' };
  }
  let record;
  try { record = buildSuccessCardRecord(progress); }
  catch (_) { return { ok: false, code: 'successful_card_evidence_invalid' }; }
  const attemptId = String(progress.attemptId).toLowerCase();
  if (options.probeOnly === true) return { ok: true, evidenceAttempt: attemptId };
  const resultRequestId = `f9-success-url-${attemptId}`;
  const resultResponse = await sendNativeImportMessage({
    schemaVersion: 1,
    action: 'appendAttemptResult',
    requestId: resultRequestId,
    attemptId,
    outcome: 'success',
    failureReasonRaw: null,
    failureClass: null,
    countsAsFailure: false,
    source: 'live_attempt',
    cardNumber: record.cardNumber,
    expiry: record.expiry,
    routeLength: record.routeLength,
    routePrefix: record.routePrefix
  });
  validateNativeWorkflowResponse(resultResponse, resultRequestId);
  if (!resultResponse?.ok) return { ok: false, code: resultResponse?.code || 'attempt_result_write_failed',
    error: 'Successful attempt result could not be saved.' };
  const requestId = `f9-successful-card-${attemptId}`;
  const response = await sendNativeImportMessage({
    schemaVersion: 1,
    action: 'appendSuccessfulPaymentCard',
    requestId,
    attemptId,
    cardNumber: record.cardNumber,
    expiry: record.expiry,
    routeLength: record.routeLength,
    routePrefix: record.routePrefix
  });
  validateNativeWorkflowResponse(response, requestId);
  if (!response?.ok) return { ok: false, code: response?.code || 'successful_card_save_failed',
    error: 'Successful card could not be saved.' };
  // Shared previews belong to all tabs. Never remove another tab's evidence
  // after native awaits; the exact owned lease is cleared with its workflow.
  // Retaining these legacy previews also avoids a read/remove race.
  return { ok: true, code: response.code || 'successful_card_saved' };
}

async function appendAttemptEventViaNativeHost(event = {}) {
  const requestId = String(event.requestId || '');
  const action = event.eventType === 'attempt_started' ? 'appendAttemptStarted'
    : event.eventType === 'attempt_result' ? 'appendAttemptResult' : 'appendAttemptEvent';
  const response = await sendNativeImportMessage({
    schemaVersion: 1,
    action,
    requestId,
    ...(event.attemptId ? { attemptId: event.attemptId } : {}),
    outcome: event.outcome,
    failureReasonRaw: event.failureReasonRaw,
    failureClass: event.failureClass,
    countsAsFailure: event.countsAsFailure === true,
    cardNumber: event.cardNumber,
    expiry: event.expiry,
    routeLength: event.routeLength,
    routePrefix: event.routePrefix,
    source: 'live_attempt'
  });
  validateNativeWorkflowResponse(response, requestId);
  if (!response.ok) {
    const code = String(response.code || 'attempt_event_write_failed');
    throw createF9WorkflowError(code, response.error || getF9StatusMessage(code));
  }
  return response;
}

function getF9SuccessStatusMessage(response, email) {
  if (response.code === 'already_ready') {
    return `✅ ${email} — hàng ${response.row} đã ở trạng thái Sẵn sàng.`;
  }
  return `✅ ${email} — đã cập nhật hàng ${response.row} thành Sẵn sàng.`;
}

async function runF9Workflow(workflow, options = {}) {
  const statusOptions = {
    source: 'f9-workflow',
    sessionId: workflow.id,
    tabId: workflow.tabId
  };
  try {
    await persistF9WorkflowState(workflow, F9_WORKFLOW_STATES.SAVING_CARD);
    await sendStatus('Saving Live Card...', 'running', statusOptions);
    const saveResponse = await saveLiveCardToSuccessFile({
      requestId: workflow.id,
      ...(Object.prototype.hasOwnProperty.call(options, 'progress') ? { progress: options.progress } : {})
    });
    await sendStatus('✅ Đã lưu Live Card vào success_card.txt.', 'done', statusOptions);

    await persistF9WorkflowState(workflow, F9_WORKFLOW_STATES.NAVIGATING_CHATGPT);
    await sendStatus('Đang mở ChatGPT Account...', 'running', statusOptions);
    await navigateCapturedTabToChatGpt(workflow.tabId);
    await sendStatus('✅ Đã mở ChatGPT Account.', 'done', statusOptions);

    await persistF9WorkflowState(workflow, F9_WORKFLOW_STATES.READING_EMAIL);
    await sendStatus('Đang đọc Account Email...', 'running', statusOptions);
    const email = await readChatGptAccountEmail(workflow.tabId, workflow.id);
    await persistChatGptAccountEmail(email);
    await sendStatus(`✅ Đã điền Account Email: ${email}.`, 'done', statusOptions);

    const text = '✅ Workflow F9 đã lưu card và cập nhật Account Email.';

    await persistF9WorkflowState(workflow, F9_WORKFLOW_STATES.SUCCESS);
    await sendStatus(text, 'done', statusOptions);
    await setActionBadge('OK', '#16a34a', 3000);
    return {
      schemaVersion: 1,
      ok: true,
      code: saveResponse.code,
      requestId: workflow.id,
      email,
      text
    };
  } catch (error) {
    const code = String(error?.code || 'invalid_response');
    await persistF9WorkflowState(workflow, F9_WORKFLOW_STATES.FAILED).catch(() => {});
    const text = getF9StatusMessage(code);
    await sendStatus(text, 'error', statusOptions);
    await setActionBadge('ERR', '#dc2626', 5000);
    return {
      schemaVersion: 1,
      ok: false,
      code,
      requestId: workflow.id,
      attempts: error?.attempts,
      error: text
    };
  } finally {
    await releaseF9Workflow(workflow.id);
  }
}

async function handleF9WorkflowRequest(message = {}, sender = {}) {
  if (f9WorkflowRuntimeLocked) {
    const text = getF9StatusMessage('workflow_already_running');
    await sendStatus(text, 'error', {
      source: 'f9-workflow',
      sessionId: f9WorkflowRuntimeId
    }).catch(() => {});
    return {
      schemaVersion: 1,
      ok: false,
      code: 'workflow_already_running',
      requestId: f9WorkflowRuntimeId,
      error: text
    };
  }

  f9WorkflowRuntimeLocked = true;
  let workflow = null;
  try {
    const tabId = await captureF9TabId(sender);
    const existing = await getActiveF9WorkflowOrClearStale();
    if (existing) {
      const text = getF9StatusMessage('workflow_already_running');
      await sendStatus(text, 'error', {
        source: 'f9-workflow',
        sessionId: existing.id || null,
        tabId: existing.tabId
      });
      return {
        schemaVersion: 1,
        ok: false,
        code: 'workflow_already_running',
        requestId: existing.id || null,
        error: text
      };
    }

    const now = Date.now();
    workflow = {
      id: createF9WorkflowId(now),
      state: F9_WORKFLOW_STATES.IDLE,
      tabId,
      trigger: String(message.trigger || 'unknown'),
      triggeredAt: Number(message.triggeredAt || now),
      startedAt: now,
      updatedAt: now
    };
    f9WorkflowRuntimeId = workflow.id;
    await persistF9WorkflowState(workflow, F9_WORKFLOW_STATES.SAVING_CARD);
    const currentTab = sender?.tab || await chrome.tabs.get(tabId).catch(() => null);
    await markSavedOaicsForTab(tabId, message.pageUrl || currentTab?.url || '');
    return await runF9Workflow(workflow, message);
  } catch (error) {
    const code = String(error?.code || 'invalid_request');
    const text = getF9StatusMessage(code);
    await sendStatus(text, 'error', {
      source: 'f9-workflow',
      sessionId: workflow?.id || null
    }).catch(() => {});
    if (workflow?.id) await releaseF9Workflow(workflow.id);
    return {
      schemaVersion: 1,
      ok: false,
      code,
      requestId: workflow?.id || null,
      error: text
    };
  } finally {
    f9WorkflowRuntimeLocked = false;
    f9WorkflowRuntimeId = null;
  }
}

function getImportErrorMessage(error) {
  const message = String(error?.message || '');
  if (message.toLowerCase().includes('specified native messaging host not found')) {
    return 'Native import host is not visible. Run install-stripe-native-host-user.bat or install-stripe-native-host-admin.bat from this extension folder, fully close and reopen the browser or GoLogin profile, then reload the extension.';
  }
  return error?.message || 'Import failed.';
}

let activeBillingImportKey = null;
async function importUzbekistanData(options = {}) {
  const operationKey = (options.sessionId || 'manual') + ':' + (options.tabId ?? '') + ':' + (options.index ?? 'start') + ':' + (options.province || '');
  if (importInProgress) {
    if (options.joinInProgress !== false && activeBillingImportKey === operationKey) return importInProgress;
    await importInProgress;
    return importUzbekistanData(options);
  }
  if (!options.allowRecentRepeat && Date.now() - lastImportFinishedAt < DUPLICATE_HOTKEY_WINDOW_MS) {
    return { ok: false, error: 'Import was already triggered.' };
  }

  activeBillingImportKey = operationKey;
  importInProgress = runImportUzbekistanData(options);
  try {
    const result = await importInProgress;
    if (result?.ok && options.markFreshForStart !== false) {
      lastImportSucceededAt = Date.now();
    }
    return result;
  } finally {
    lastImportFinishedAt = Date.now();
    importInProgress = null;
  }
}

async function importResultsCards(options = {}) {
  if (cardsImportInProgress) return cardsImportInProgress;
  if (Date.now() - lastCardsImportFinishedAt < DUPLICATE_HOTKEY_WINDOW_MS) {
    return { ok: false, error: 'Card import was already triggered.' };
  }

  cardsImportInProgress = runImportResultsCards(options);
  try {
    return await cardsImportInProgress;
  } finally {
    lastCardsImportFinishedAt = Date.now();
    cardsImportInProgress = null;
  }
}

async function runImportResultsCards(options = {}) {
  try {
    await setActionBadge('1', '#7c3aed');
    await sendStatus('Importing 1 card...', 'running');
    const result = await consumeNextCardViaNativeHost();

    const cardText = String(result.cardText || '').trim();
    if (!cardText) {
      throw new Error('Import returned empty card data.');
    }
    parseSingleCard(cardText);

    const importedLines = Number.isFinite(result.importedLines) ? result.importedLines : cardText.split(/\r?\n/).filter(Boolean).length;
    const remainingLines = Number.isFinite(result.remainingLines) ? result.remainingLines : '?';
    const source = result.source || 'results.txt';
    const statusText = `Imported ${importedLines} card(s) from results.txt. ${remainingLines} card(s) left.`;

    const routedCardText = cardTextWithAssignedRoute(cardText, result);
    await chrome.storage.local.set({ cardList: routedCardText });
    await sendStatus(statusText, 'done');
    await setActionBadge('OK', '#16a34a', 3500);
    await chrome.runtime.sendMessage({
      action: 'SAF_IMPORTED_CARDS',
      cardList: routedCardText,
      text: statusText,
      type: 'done',
      importedLines,
      remainingLines,
      source,
      resultsFile: result.resultsFile || ''
    }).catch(() => {});

    return {
      ok: true,
      cardList: routedCardText,
      text: statusText,
      importedLines,
      remainingLines,
      source,
      resultsFile: result.resultsFile || ''
    };
  } catch (error) {
    const message = getImportErrorMessage(error);
    await sendStatus(message, 'error');
    await setActionBadge('ERR', '#dc2626', 6000);
    return { ok: false, error: message };
  }
}

async function getNextAutofillCard(options = {}) {
  try {
    const result = await consumeNextCardViaNativeHost();
    const cardText = String(result.cardText || '').trim();
    if (!cardText) {
      throw new Error('Import returned empty card data.');
    }

    const card = parseSingleCard(cardText);
    const routeLength = Number.parseInt(result.routeLength, 10);
    const routePrefix = String(result.routePrefix || '').trim();
    if (Number.isInteger(routeLength) && routeLength > 0
      && routePrefix.length === routeLength && /^\d+$/.test(routePrefix)
      && card.number.startsWith(routePrefix)) {
      card.routeLength = routeLength;
      card.routePrefix = routePrefix;
    }
    return {
      ok: true,
      card,
      cardText,
      importedLines: Number.isFinite(result.importedLines) ? result.importedLines : 1,
      remainingLines: Number.isFinite(result.remainingLines) ? result.remainingLines : 0,
      source: result.source || 'results.txt',
      resultsFile: result.resultsFile || '',
      index: options.index || null,
      total: options.total || null
    };
  } catch (error) {
    return { ok: false, error: getImportErrorMessage(error) };
  }
}

async function getNextAutofillBillingInfo(options = {}) {
  try {
    const result = await importUzbekistanData({
      config: options.config || {},
      source: options.source || 'content-next-billing',
      sessionId: options.sessionId || null,
      tabId: options.tabId,
      index: options.index,
      allowRecentRepeat: true,
      joinInProgress: false,
      markFreshForStart: false
    });

    if (!result?.ok) {
      throw new Error(result?.error || 'Billing import failed.');
    }

    const billingInfo = buildBillingInfoFromData({
      country: result.country,
      billingText: result.billingText
    });
    const missingBillingFields = getMissingBillingFields(billingInfo);
    if (missingBillingFields.length) {
      throw new Error(`Imported billing data is incomplete. Missing: ${missingBillingFields.join(', ')}`);
    }

    return {
      ok: true,
      billingInfo,
      country: billingInfo.country,
      text: result.text || '',
      remainingLines: result.remainingLines,
      remainingEntries: result.remainingEntries,
      index: options.index || null,
      total: options.total || null
    };
  } catch (error) {
    return { ok: false, error: getImportErrorMessage(error) };
  }
}

async function setImportTitleMarkerOnTab(tab, marker) {
  if (!tab?.id) return;
  const url = String(tab.url || '');
  if (!/^https?:\/\//i.test(url)) return;

  await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: (nextMarker) => {
      const markerPattern = /^\s*(\[(?:IMPORTING|IMPORT OK|IMPORT ERROR)\]\s*)+/i;
      const stripMarker = (title) => String(title || '').replace(markerPattern, '').trim();
      const cleanTitle = stripMarker(document.title) || 'Stripe';
      const applyMarker = () => {
        const currentCleanTitle = stripMarker(document.title) || cleanTitle;
        document.title = `${nextMarker} ${currentCleanTitle}`.trim();
      };

      applyMarker();
      if (nextMarker !== '[IMPORTING]') {
        setTimeout(applyMarker, 500);
        setTimeout(applyMarker, 1500);
      }
    },
    args: [marker]
  }).catch(() => {});
}

async function runImportUzbekistanData(options = {}) {
  const statusOptions = {
    sessionId: options.sessionId || null,
    source: options.source || 'background'
  };

  try {
    await setActionBadge('IMP', '#2563eb');
    await sendStatus('Importing data...', 'running', statusOptions);
    const tabResult = THAI_ADDRESS_CLIENT && Number.isInteger(options.tabId)
      ? (options.index == null
        ? await THAI_ADDRESS_CLIENT.initialForTab(options.tabId)
        : await THAI_ADDRESS_CLIENT.nextForTab(options.tabId, options.sessionId, options.index))
      : null;
    const result = tabResult || await consumeUzbekistanViaNativeHost(options);

    const country = String(result.countryValue || result.country || '').trim();
    const billingText = String(result.billingText || '').trim();
    if (!country) {
      throw new Error('Import returned empty country data.');
    }
    if (!billingText) {
      throw new Error('Import returned empty billing data.');
    }

    const storedConfig = await chrome.storage.local.get(STORAGE_FIELDS).catch(() => ({}));
    const config = getConfigFromData({ ...storedConfig, ...(options.config || {}) });
    const remainingLines = Number.isFinite(result.remainingLines) ? result.remainingLines : '?';
    const remainingEntries = Number.isFinite(result.remainingEntries) ? result.remainingEntries : '?';
    const statusText = `Imported ${country}${result.region ? " · " + result.region : ""} data. ${remainingEntries} profile(s), ${remainingLines} line(s) left.`;

    await chrome.storage.local.set({
      country,
      billingText,
      cardDelay: String(config.cardDelay),
      delayMinMs: String(config.delayMinMs),
      delayMaxMs: String(config.delayMaxMs),
      typingDelayMinMs: String(config.typingDelayMinMs),
      typingDelayMaxMs: String(config.typingDelayMaxMs)
    });

    if (result.manualRequestKey) await THAI_ADDRESS_CLIENT.finishManualImport(result);
    await sendStatus(statusText, 'done', statusOptions);
    await setActionBadge('OK', '#16a34a', 3500);
    await chrome.runtime.sendMessage({
      action: 'SAF_IMPORTED_DATA',
      country,
      billingText,
      cardList: '',
      text: statusText,
      type: 'done',
      remainingLines,
      remainingEntries
    }).catch(() => {});

    return {
      ok: true,
      country,
      billingText,
      cardList: '',
      text: statusText,
      remainingLines,
      remainingEntries
    };
  } catch (error) {
    const message = getImportErrorMessage(error);
    await sendStatus(message, 'error', statusOptions);
    await setActionBadge('ERR', '#dc2626', 6000);
    return { ok: false, error: message };
  }
}

async function getCommandTab(tab) {
  if (tab?.id) {
    if (tab.url) return tab;
    try {
      const currentTab = await chrome.tabs.get(tab.id);
      return { ...currentTab, ...tab, url: tab.url || currentTab?.url || '' };
    } catch (error) {
      return tab;
    }
  }

  const [lastFocusedTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (lastFocusedTab?.id) return lastFocusedTab;

  const [currentTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return currentTab || null;
}

function isAllowedWebUrl(tabUrl) {
  try {
    const url = new URL(tabUrl || '');
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch (error) {
    return false;
  }
}

function isStripeIframeFillerTargetUrl(frameUrl) {
  try {
    const url = new URL(frameUrl || '');
    if (url.protocol !== 'https:' || url.hostname !== 'js.stripe.com') return false;
    const descriptor = `${url.pathname} ${url.search}`.toLowerCase();
    if (!descriptor.includes('elements-inner-')) return false;
    return !/(?:3ds|three[-_\s]?d|challenge|captcha|recaptcha|acs|oauth)/i.test(descriptor);
  } catch (error) {
    return false;
  }
}

async function getStripeIframeFillerTargets(tabId) {
  if (!Number.isInteger(tabId) || !chrome.webNavigation?.getAllFrames) return [];
  const frames = await chrome.webNavigation.getAllFrames({ tabId }).catch(() => []);
  return (Array.isArray(frames) ? frames : [])
    .filter((frame) => Number.isInteger(frame?.frameId) && frame.frameId !== 0)
    .filter((frame) => isStripeIframeFillerTargetUrl(frame.url))
    .map((frame) => ({
      frameId: frame.frameId,
      url: frame.url || ''
    }));
}

async function injectStripeIframeFillerIntoFrame(tabId, frameId) {
  await chrome.scripting.executeScript({
    target: { tabId, frameIds: [frameId] },
    files: STRIPE_IFRAME_FILLER_FILES,
    injectImmediately: true
  });
}

async function ensureStripeIframeFillersForTab(tabId) {
  if (!Number.isInteger(tabId)) {
    return { ok: false, code: 'missing_tab' };
  }

  if (!chrome.webNavigation?.getAllFrames) {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: STRIPE_IFRAME_FILLER_FILES,
      injectImmediately: true
    });
    return {
      ok: true,
      code: 'fallback_all_frames',
      frameCount: null,
      injected: 1,
      failed: 0
    };
  }

  const targets = await getStripeIframeFillerTargets(tabId);
  let injected = 0;
  let failed = 0;

  for (const target of targets) {
    try {
      await injectStripeIframeFillerIntoFrame(tabId, target.frameId);
      injected += 1;
    } catch (error) {
      failed += 1;
      await sendLog(`Stripe iframe filler injection failed for frame ${target.frameId}: ${error?.message || error}`);
    }
  }

  return {
    ok: failed === 0,
    code: failed === 0 ? 'ok' : 'partial_injection_failure',
    frameCount: targets.length,
    injected,
    failed
  };
}

async function waitForImportBeforeStartIfNeeded() {
  if (importInProgress) {
    await sendStatus('Waiting for import to finish before starting...', 'running');
    const result = await importInProgress;
    if (!result?.ok) {
      throw new Error(result?.error || 'Import failed before start.');
    }
  }

  if (cardsImportInProgress) {
    await sendStatus('Waiting for card import to finish before starting...', 'running');
    const cardResult = await cardsImportInProgress;
    if (!cardResult?.ok) {
      throw new Error(cardResult?.error || 'Card import failed before start.');
    }
  }
}

async function importBillingDataBeforeStart(options = {}) {
  if (THAI_ADDRESS_CLIENT && Number.isInteger(options.tabId)) {
    const bound = await THAI_ADDRESS_CLIENT.initialForTab(options.tabId);
    if (bound) return bound;
  }
  const storedData = await chrome.storage.local.get(STORAGE_FIELDS).catch(() => ({}));
  const parsed = parseBillingText(storedData.billingText);
  const billingInfo = {
    fullName: parsed.fullName,
    country: storedData.country || '',
    city: parsed.city,
    address1: parsed.address1,
    postalCode: parsed.postalCode
  };
  const hasFreshImportedBilling = Date.now() - lastImportSucceededAt < DUPLICATE_HOTKEY_WINDOW_MS
    && getMissingBillingFields(billingInfo).length === 0;

  if (hasFreshImportedBilling) {
    await sendStatus('Using just imported billing data before start...', 'running', {
      sessionId: options.sessionId || null,
      source: options.source || 'background'
    });
    return { ok: true, reused: true, country: storedData.country, billingText: storedData.billingText };
  }

  const result = await importUzbekistanData({
    config: { ...storedData, ...(options.config || {}) },
    source: `${options.source || 'background'}-auto-import`,
    sessionId: options.sessionId || null,
    allowRecentRepeat: true
  });

  if (!result?.ok) {
    throw new Error(result?.error || 'Import failed before start.');
  }

  return result;
}

const pendingTabStarts = new Map();
const recentTabStarts = new Map();
let tabStartTail = Promise.resolve();
async function startFromStoredData(tab, options = {}) {
  const target = await getCommandTab(tab);
  const key = String(target?.id || 'active') + ':' + (options.sessionId || '');
  if (pendingTabStarts.has(key)) return pendingTabStarts.get(key);
  if (Date.now() - (recentTabStarts.get(key) || 0) < DUPLICATE_HOTKEY_WINDOW_MS)
    return { ok: false, error: 'Start was already triggered.' };
  const task = tabStartTail.catch(() => {}).then(() => runStartFromStoredData(target, options));
  pendingTabStarts.set(key, task);
  tabStartTail = task;
  try { return await task; }
  finally {
    pendingTabStarts.delete(key);
    recentTabStarts.set(key, Date.now());
    for (const [oldKey, at] of recentTabStarts)
      if (Date.now() - at >= DUPLICATE_HOTKEY_WINDOW_MS) recentTabStarts.delete(oldKey);
  }
}

async function runStartFromStoredData(tab, options = {}) {
  const sessionId = options.sessionId || `run_${Date.now()}`;
  const multiTab = options.source === 'multi-tab-f8';
  const billingWholeField = multiTab || options.hotkey === 'Ctrl+Shift+F8';
  const contentFiles = ['timing-config.js', 'timing-utils.js', 'billing-trusted-client.js', 'content.js'];
  const checkCancelled = async () => {
    if (await options.isCancelled?.()) throw new Error('Đã dừng luồng ' + (multiTab ? 'Ctrl+Shift+5' : 'Ctrl+Shift+F8') + '.');
  };

  try {
    const activeTab = await getCommandTab(tab);
    if (!activeTab?.id) {
      throw new Error('Active tab not found.');
    }
    if (!isAllowedWebUrl(activeTab.url)) {
      throw new Error('Open the Stripe checkout page in an http/https tab before starting.');
    }
    await checkCancelled();
    if (multiTab) {
      await sendStatus('F8: đang chuẩn bị dữ liệu cho tab này...', 'running', { sessionId, tabId: activeTab.id });
    }

    await waitForImportBeforeStartIfNeeded();
    await checkCancelled();
    if (billingWholeField) {
      // Ctrl+Shift+F8 owns the per-tab allocation. Install its toast receiver
      // before either milestone, then reuse that receipt for the initial fill.
      await chrome.scripting.executeScript({
        target: { tabId: activeTab.id },
        files: contentFiles
      });
      await checkCancelled();
      await globalThis.__SAF_THAI_ADDRESS_RUNTIME__.prepareTab(activeTab.id, sessionId);
      await checkCancelled();
    }
    const initialBilling = await importBillingDataBeforeStart({
      source: options.source || 'background',
      sessionId,
      tabId: activeTab.id,
      config: options.config || {}
    });
    await checkCancelled();

    const data = await chrome.storage.local.get(STORAGE_FIELDS);
    const cardLimit = MAX_CARDS_PER_START;
    const billingInfo = buildBillingInfoFromData({ ...data, country: initialBilling.country || data.country, billingText: initialBilling.billingText || data.billingText });
    const missingBillingFields = getMissingBillingFields(billingInfo);
    if (missingBillingFields.length) {
      throw new Error(`Import billing data before starting. Missing: ${missingBillingFields.join(', ')}`);
    }
    const config = getConfigFromData(data);
    const progress = buildInitialProgress(cardLimit, billingInfo.country);

    await chrome.storage.local.set({
      ...data,
      country: billingInfo.country,
      cardDelay: String(config.cardDelay),
      delayMinMs: String(config.delayMinMs),
      delayMaxMs: String(config.delayMaxMs),
      typingDelayMinMs: String(config.typingDelayMinMs),
      typingDelayMaxMs: String(config.typingDelayMaxMs),
      [PROGRESS_KEY]: progress,
      [ACTIVE_STATUS_SESSION_KEY]: sessionId,
      // Multi-tab dispatch is direct and targeted. A shared pending command
      // could otherwise be consumed by a different checkout document.
      ...(!multiTab ? { _pendingCommand: {
        action: 'START_AUTOFILL',
        billingInfo,
        cards: [],
        config,
        lazyCards: true,
        cardLimit,
        allowPlusCheckout: options.allowPlusCheckout === true,
        billingWholeField,
        timestamp: Date.now(),
        sessionId
      } } : {})
    });

    await appendStatusHistory(`Run queued (max ${cardLimit} card(s))`, 'running', {
      sessionId,
      source: options.source || 'background'
    }).catch(() => {});
    await chrome.runtime.sendMessage({ action: 'CARD_PROGRESS', progress }).catch(() => {});

    if (!billingWholeField) {
      await chrome.scripting.executeScript({
        target: { tabId: activeTab.id },
        files: contentFiles
      });
    }

    await chrome.scripting.executeScript({
      target: { tabId: activeTab.id },
      world: 'MAIN',
      files: ['page-bridge.js']
    }).catch((error) => sendLog(`page-bridge.js note: ${error.message || error}`));

    await ensureStripeIframeFillersForTab(activeTab.id).then((result) => {
      sendLog(`Stripe iframe filler ensure at start: frames=${result.frameCount ?? 'all'}, injected=${result.injected}, failed=${result.failed}`);
    }).catch((error) => sendLog(`iframe-filler.js note: ${error.message || error}`));
    await checkCancelled();

    await sendStatus(`Running: card 1/${cardLimit}`, 'running', { sessionId });

    const [triggerResult] = await chrome.scripting.executeScript({
      target: { tabId: activeTab.id },
      func: (safeBillingInfo, safeCards, safeConfig, safeSessionId, safeOptions) => {
        if (typeof window.__safRunAutoFill !== 'function') {
          return 'not-ready';
        }
        return window.__safRunAutoFill(safeBillingInfo, safeCards, safeConfig, safeSessionId, safeOptions);
      },
      args: [billingInfo, [], config, sessionId, {
        lazyCards: true,
        cardLimit,
        allowPlusCheckout: options.allowPlusCheckout === true,
        multiTab,
        billingWholeField
      }]
    });

    const result = triggerResult?.result || 'unknown';
    if (multiTab && result !== 'started' && result !== 'already-running' && result !== 'already-accepted') {
      throw new Error('Tab chưa xác nhận nhận F8; hãy tải lại trang checkout để nạp content script mới.');
    }
    if (result !== 'started' && result !== 'already-running' && result !== 'already-accepted') {
      await chrome.tabs.sendMessage(activeTab.id, {
        action: 'START_AUTOFILL',
        billingInfo,
        cards: [],
        config,
        lazyCards: true,
        cardLimit,
        allowPlusCheckout: options.allowPlusCheckout === true,
        billingWholeField,
        sessionId
      });
    }

    return { ok: true, sessionId, cardCount: cardLimit, acceptedTabId: activeTab.id, dispatchCode: result };
  } catch (error) {
    const message = error.message || 'Error';
    await sendStatus(message, 'error', { sessionId, ...(billingWholeField ? { tabId: tab?.id } : {}) });
    await chrome.storage.local.remove(ACTIVE_STATUS_SESSION_KEY).catch(() => {});
    return { ok: false, error: message };
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.action === 'SAF_LIST_THAI_PROVINCES') {
    sendNativeImportMessage({ action: 'listThaiProvinces' }).then(sendResponse)
      .catch(error => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message?.action === 'SAF_MULTI_F8_START') {
    if (!MULTI_TAB_F8_BACKGROUND) {
      sendResponse({ ok: false, code: 'multi_f8_unavailable', error: 'Module Ctrl+Shift+5 chưa được nạp; hãy tải lại extension.' });
      return false;
    }
    const anchor = Number.isInteger(message.targetTabId)
      ? { id: message.targetTabId, url: message.targetTabUrl || '' } : sender.tab;
    MULTI_TAB_F8_BACKGROUND.start(anchor).then(sendResponse)
      .catch(error => sendResponse({ ok: false, code: 'multi_f8_error', error: error.message || String(error) }));
    return true;
  }
  if (message?.action === 'SAF_MULTI_F8_CANCEL') {
    MULTI_TAB_F8_BACKGROUND?.cancel(message.targetTabId).then(sendResponse)
      .catch(error => sendResponse({ ok: false, code: 'multi_f8_error', error: error.message || String(error) }));
    return true;
  }
  if ([
    'SAF_MULTI_F8_ADDRESS_READY', 'SAF_MULTI_F8_SUBMIT_PREPARED', 'SAF_MULTI_F8_SUBMIT_READY', 'SAF_MULTI_F8_SUBMIT_DISPATCHED',
    'SAF_MULTI_F8_SUBMIT_ABORT', 'SAF_MULTI_F8_SUBMIT_RESULT'
  ].includes(message?.action)) {
    if (!MULTI_TAB_F8_BACKGROUND) {
      sendResponse({ ok: false, code: 'multi_f8_unavailable' });
      return false;
    }
    MULTI_TAB_F8_BACKGROUND.handleSubmitMessage(message, sender).then(sendResponse)
      .catch(error => sendResponse({ ok: false, code: 'multi_f8_error', error: error.message || String(error) }));
    return true;
  }
  if (message?.action === 'SAF_GRADED_START') {
    console.info('[SAF GRADED] Start requested via extension message.');
    if (!GRADED_CHECKOUT_BACKGROUND || !PLUS_CHECKOUT_BACKGROUND) {
      sendResponse({ ok: false, code: 'graded_checkout_unavailable' });
      return false;
    }
    const explicitTab = Number.isInteger(message.targetTabId)
      ? { id: message.targetTabId, url: message.targetTabUrl || '' } : null;
    reserveCheckoutStart('graded', explicitTab || sender.tab,
      (target) => GRADED_CHECKOUT_BACKGROUND.start(target, { source: message.source }))
      .then(async (result) => {
        if (!result?.ok) await sendStatus(result?.error || 'Không khởi động được quy trình mở 5 tab checkout.', 'error', {
          tabId: explicitTab?.id || sender.tab?.id
        }).catch(() => {});
        sendResponse(result);
      }).catch((error) => sendResponse({ ok: false, error: error.message || 'Không khởi động được.' }));
    return true;
  }

  if (GRADED_CHECKOUT_BACKGROUND && [
    'SAF_GRADED_CANCEL', 'SAF_GRADED_GET_DONE', 'SAF_GRADED_PAGE_READY', 'SAF_GRADED_OFFER_CLICK',
    'SAF_GRADED_BACK_READY', 'SAF_GRADED_UI_READY', 'SAF_GRADED_CONTENT_ERROR'
  ].includes(message?.action)) {
    GRADED_CHECKOUT_BACKGROUND.handleMessage(message, sender)
      .then(sendResponse).catch((error) => sendResponse({ ok: false, error: error.message || 'Lỗi quy trình.' }));
    return true;
  }

  if (
    PLUS_CHECKOUT_BACKGROUND
    && (
      message?.action === 'SAF_PLUS_CHECKOUT_FROM_SHORTCUT'
      || message?.action === 'SAF_PLUS_CHECKOUT_RESUME_PROMO'
      || message?.action === 'SAF_PLUS_CHECKOUT_PAGE_READY'
      || message?.action === 'SAF_PLUS_CHECKOUT_EVENT'
      || message?.action === 'SAF_PLUS_CHECKOUT_TRUSTED_CLICK'
    )
  ) {
    const task = message.action === 'SAF_PLUS_CHECKOUT_FROM_SHORTCUT'
      ? reserveCheckoutStart('plus', sender.tab, async (target) => {
        const gradedRun = await GRADED_CHECKOUT_BACKGROUND?.getActive();
        if (gradedRun?.tabId === target.id) {
          return { ok: false, code: 'graded_workflow_running', error: 'Quy trình Ctrl+Shift+9 đang chạy trong tab này.' };
        }
        return PLUS_CHECKOUT_BACKGROUND.start(target, {
          source: message.source || 'content-hotkey',
          report: sendStatus
        });
      })
      : PLUS_CHECKOUT_BACKGROUND.handleRuntimeMessage(message, sender);
    Promise.resolve(task).then(sendResponse).catch((error) => {
      sendResponse({ ok: false, code: 'plus_checkout_error', error: error.message || 'Plus checkout failed.' });
    });
    return true;
  }

  if (message?.type === 'SAF_RUN_F9_WORKFLOW') {
    handleF9WorkflowRequest(message, sender).then(sendResponse).catch((error) => {
      sendResponse({
        schemaVersion: 1,
        ok: false,
        code: error?.code || 'invalid_request',
        error: getF9StatusMessage(error?.code || 'invalid_request')
      });
    });
    return true;
  }

  if (['SAF_RECORD_ATTEMPT_EVENT', 'SAF_RECORD_ATTEMPT_STARTED', 'SAF_RECORD_ATTEMPT_RESULT'].includes(message?.action)) {
    const eventType = message.action === 'SAF_RECORD_ATTEMPT_STARTED' ? 'attempt_started'
      : message.action === 'SAF_RECORD_ATTEMPT_RESULT' ? 'attempt_result' : '';
    appendAttemptEventViaNativeHost({ ...(message.event || {}), eventType }).then(sendResponse).catch((error) => {
      sendResponse({
        ok: false,
        code: error?.code || 'attempt_event_write_failed',
        error: error?.message || 'Attempt event could not be saved.'
      });
    });
    return true;
  }

  if (message?.action === 'SAF_CLOSE_PROFILE') {
    closeProfileWindowForTerminalPaymentFailure(message, sender).then(sendResponse).catch((error) => {
      sendResponse({ ok: false, code: 'profile_close_failed', error: error.message || 'Unable to close profile.' });
    });
    return true;
  }

  if (message?.action === 'SAF_ENSURE_STRIPE_IFRAME_FILLERS') {
    ensureStripeIframeFillersForTab(sender?.tab?.id).then(sendResponse).catch((error) => {
      sendResponse({
        ok: false,
        code: 'stripe_iframe_injection_failed',
        error: error.message || 'Unable to inject Stripe iframe filler.'
      });
    });
    return true;
  }

  if (message?.action === 'SAF_IMPORT_CARDS') {
    importResultsCards({
      count: message.count,
      source: message.source || 'runtime-message'
    }).then(sendResponse).catch((error) => {
      sendResponse({ ok: false, error: error.message || 'Card import failed.' });
    });
    return true;
  }

  if (message?.action === 'SAF_IMPORT_DATA') {
    importUzbekistanData({
      province: message.province,
      config: message.config || {},
      source: message.source || 'runtime-message'
    }).then(sendResponse).catch((error) => {
      sendResponse({ ok: false, error: error.message || 'Import failed.' });
    });
    return true;
  }

  if (message?.action === 'SAF_GET_NEXT_CARD') {
    getNextAutofillCard({
      index: message.index,
      total: message.total,
      sessionId: message.sessionId,
      source: message.source || 'runtime-message'
    }).then(sendResponse).catch((error) => {
      sendResponse({ ok: false, error: error.message || 'Card import failed.' });
    });
    return true;
  }

  if (message?.action === 'SAF_GET_NEXT_BILLING') {
    getNextAutofillBillingInfo({
      index: message.index,
      total: message.total,
      sessionId: message.sessionId,
      tabId: sender?.tab?.id,
      config: message.config || {},
      source: message.source || 'runtime-message'
    }).then(sendResponse).catch((error) => {
      sendResponse({ ok: false, error: error.message || 'Billing import failed.' });
    });
    return true;
  }

  if (message?.action === 'SAF_START_FROM_SHORTCUT' || message?.action === 'SAF_START_FROM_POPUP') {
    const explicitTargetTab = Number.isInteger(message.targetTabId)
      ? {
        id: message.targetTabId,
        url: message.targetTabUrl || '',
        windowId: message.targetWindowId
      }
      : null;
    const targetTab = explicitTargetTab || (sender.tab && {
      ...sender.tab,
      url: message.pageUrl || sender.tab.url
    });
    startWithOaicsCapture(targetTab, {
      source: message.source || 'runtime-message',
      sessionId: message.sessionId,
      config: message.config || {},
      hotkey: message.hotkey,
      allowPlusCheckout: message.allowPlusCheckout === true
    }, message.hotkey === 'Ctrl+Shift+F8' || message.captureCheckoutLink === true).then(sendResponse).catch((error) => {
      sendResponse({ ok: false, error: error.message || 'Error' });
    });
    return true;
  }

  return false;
});

if (chrome.commands?.onCommand) {
  chrome.commands.onCommand.addListener((command, tab) => {
    if (command === 'saf-import-cards') {
      importResultsCards({
        source: 'extension-command',
        hotkey: 'Ctrl+Shift+6',
        count: RESULTS_CARD_BATCH_SIZE
      }).catch((error) => {
        sendStatus(error.message || 'Card import failed.', 'error').catch(() => {});
      });
      return;
    }

    if (command === 'saf-import-data') {
      (async () => {
        const commandTab = await getCommandTab(tab).catch(() => tab);
        await setImportTitleMarkerOnTab(commandTab, IMPORTING_TITLE_MARKER);
        const response = await importUzbekistanData({
          source: 'extension-command',
          hotkey: 'Ctrl+Shift+7'
        });
        await setImportTitleMarkerOnTab(
          commandTab,
          response?.ok ? IMPORT_OK_TITLE_MARKER : IMPORT_ERROR_TITLE_MARKER
        );
      })().catch((error) => {
        setImportTitleMarkerOnTab(tab, IMPORT_ERROR_TITLE_MARKER).catch(() => {});
        sendStatus(error.message || 'Import failed.', 'error').catch(() => {});
      });
      return;
    }

    if (command === 'saf-graded-checkout') {
      console.info('[SAF GRADED] Ctrl+Shift+9 extension command received.');
      const reportStartError = async (message) => {
        const active = await getCommandTab(tab).catch(() => tab);
        await sendStatus(message, 'error', { tabId: active?.id }).catch(() => {});
      };
      reserveCheckoutStart('graded', tab, (target) => GRADED_CHECKOUT_BACKGROUND?.start(target, { source: 'extension-command' }))
        .then((result) => {
          console.info('[SAF GRADED] Start response: ' + String(result?.code || (result?.ok ? 'ok' : 'no_response')));
          if (!result?.ok) return reportStartError(result?.error || 'Không khởi động được quy trình mở 5 tab checkout.');
        }).catch((error) => reportStartError(error?.message || 'Không khởi động được quy trình mở 5 tab checkout.'));
      return;
    }

    if (command === 'saf-legacy-start') {
      startWithOaicsCapture(tab, {
        source: 'extension-command',
        hotkey: 'Ctrl+Shift+F8',
        allowPlusCheckout: true
      }, true).catch((error) => {
        sendStatus(error.message || 'Autofill start failed.', 'error').catch(() => {});
      });
      return;
    }

    if (command === 'saf-start') {
      if (PLUS_CHECKOUT_BACKGROUND) {
        const reportStartError = async (message) => {
          const active = await getCommandTab(tab).catch(() => tab);
          await sendStatus(message, 'error', { tabId: active?.id }).catch(() => {});
        };
        reserveCheckoutStart('plus', tab, async (target) => {
          const gradedRun = await GRADED_CHECKOUT_BACKGROUND?.getActive();
          if (gradedRun?.tabId === target.id) {
            return { ok: false, code: 'graded_workflow_running', error: 'Quy trình Ctrl+Shift+9 đang chạy trong tab này.' };
          }
          return PLUS_CHECKOUT_BACKGROUND.start(target, {
            source: 'extension-command',
            hotkey: 'Ctrl+Shift+8',
            report: sendStatus
          });
        }).then((result) => {
          if (!result?.ok) return reportStartError(result?.error || 'Plus checkout failed.');
        }).catch((error) => {
          reportStartError(error.message || 'Plus checkout failed.');
        });
      }
    }
  });
}

if (PLUS_CHECKOUT_BACKGROUND && chrome.tabs?.onUpdated?.addListener) {
  chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    PLUS_CHECKOUT_BACKGROUND.handleTabUpdated(tabId, changeInfo, tab).catch(() => {});
  });
}

if (GRADED_CHECKOUT_BACKGROUND && chrome.tabs?.onUpdated?.addListener) {
  chrome.tabs.onUpdated.addListener((tabId) => {
    GRADED_CHECKOUT_BACKGROUND.handleTabUpdated(tabId).catch(() => {});
  });
}
if (MULTI_TAB_F8_BACKGROUND && chrome.tabs?.onUpdated?.addListener) {
  chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    MULTI_TAB_F8_BACKGROUND.handleTabUpdated(tabId, changeInfo).catch(() => {});
  });
}

if (GRADED_CHECKOUT_BACKGROUND && chrome.tabs?.onRemoved?.addListener) {
  chrome.tabs.onRemoved.addListener((tabId) => {
    GRADED_CHECKOUT_BACKGROUND.handleTabRemoved(tabId).catch(() => {});
  });
}
if (MULTI_TAB_F8_BACKGROUND && chrome.tabs?.onRemoved?.addListener) {
  chrome.tabs.onRemoved.addListener((tabId) => {
    MULTI_TAB_F8_BACKGROUND.handleTabRemoved(tabId).catch(() => {});
  });
}

if (GRADED_CHECKOUT_BACKGROUND && chrome.alarms?.onAlarm?.addListener) {
  chrome.alarms.onAlarm.addListener((alarm) => {
    GRADED_CHECKOUT_BACKGROUND.handleAlarm(alarm).catch(() => {});
  });
}
if (MULTI_TAB_F8_BACKGROUND && chrome.alarms?.onAlarm?.addListener) {
  chrome.alarms.onAlarm.addListener((alarm) => {
    MULTI_TAB_F8_BACKGROUND.handleAlarm(alarm).catch(() => {});
  });
}
if (GRADED_CHECKOUT_BACKGROUND && chrome.webNavigation?.onErrorOccurred?.addListener) {
  chrome.webNavigation.onErrorOccurred.addListener((details) => {
    GRADED_CHECKOUT_BACKGROUND.handleNavigationError(details).catch(() => {});
  });
}
// Restore an unfinished batch whenever the MV3 service worker wakes.
GRADED_CHECKOUT_BACKGROUND?.resume().catch(() => {});
MULTI_TAB_F8_BACKGROUND?.resume().catch(() => {});

if (PLUS_CHECKOUT_BACKGROUND && chrome.tabs?.onRemoved?.addListener) {
  chrome.tabs.onRemoved.addListener((tabId) => {
    PLUS_CHECKOUT_BACKGROUND.handleTabRemoved(tabId).catch(() => {});
  });
}

chrome.tabs?.onRemoved?.addListener?.((tabId) => {
  THAI_ADDRESS_CLIENT?.forgetTab(tabId).catch(() => {});
  const key = `${OAICS_TAB_KEY_PREFIX}${tabId}`;
  const pending = pendingOaicsSaves.get(tabId) || Promise.resolve();
  pending.catch(() => {}).then(() => chrome.storage.session?.remove(key)).catch(() => {});
});

if (globalThis.__SAF_ENABLE_TEST_HOOKS__) {
  globalThis.__SAF_TEST_HOOKS__ = {
    F9_WORKFLOW_STATES,
    THAILAND_PROVINCE_EN_BY_TH,
    buildBillingInfoFromData,
    cardTextWithAssignedRoute,
    normalizeChatGptAccountEmail,
    readChatGptAccountEmailFromDocument,
    handleF9WorkflowRequest,
    persistSuccessfulPaymentCard,
    bindAutoCreateAccount,
    recordAutoCreateSuccess,
    retryAutoCreateSuccessOutbox,
    isAutoCreateSuccessUrl,
    appendAttemptEventViaNativeHost,
    getOaicsIdentifier,
    queueOaicsSave,
    markSavedOaicsForTab,
    GRADED_CHECKOUT_BACKGROUND,
    MULTI_TAB_F8_BACKGROUND,
    disableCreditCardAutofill,
    disableBrowserAutofillPrompts,
    closeProfileWindowForTerminalPaymentFailure,
    ensureStripeIframeFillersForTab,
    isStripeIframeFillerTargetUrl,
    getF9StatusMessage,
    PLUS_CHECKOUT_BACKGROUND
  };
}

