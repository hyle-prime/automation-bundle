(() => {
const CONTENT_SCRIPT_BUILD_ID = '2026-05-01-signup-country-flex-v22-import-confirm';

if (window.__paypalSignupContentBuildId === CONTENT_SCRIPT_BUILD_ID) {
return;
}

if (typeof window.__paypalSignupStop === 'function') {
try {
window.__paypalSignupStop({ clearResume: false });
} catch (error) {}
}

window.__paypalSignupContentLoaded = true;
window.__paypalSignupContentBuildId = CONTENT_SCRIPT_BUILD_ID;

const STATUS_STORAGE_KEY = 'paypalSignupStatus';
const SIGNUP_RESUME_STORAGE_KEY = 'paypalSignupResume';
const POST_ONBOARDING_STORAGE_KEY = 'paypalSignupPostOnboarding';
const PAYPAL_HOME_URL = 'https://www.paypal.com/';
const PAYPAL_SIGNUP_PATH_PATTERN = /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?welcome\/signup(?:\/|$)/i;
const POST_CREATE_HOME_DELAY_MS = 5000;
const IMPORTING_TITLE_MARKER = '[IMPORTING]';
const IMPORT_OK_TITLE_MARKER = '[IMPORT OK]';
const IMPORT_ERROR_TITLE_MARKER = '[IMPORT ERROR]';
const SIGNUP_RESUME_TTL_MS = 60 * 60 * 1000;
const KNOWN_HASHES = new Set([
'#/login_info',
'#/login_info_phone',
'#/password',
'#/basic_info_g3',
'#/additional_info_g3',
'#/address'
]);

let stopRequested = false;
let running = false;
let resumeCheckTimer = null;
let postOnboardingResumeCheckTimer = null;
let lastSignupResumeAttemptAt = 0;
const MAX_TIMER_DELAY_MS = 2147483647;

class VerificationDetectedError extends Error {
constructor(message) {
super(message);
this.name = 'VerificationDetectedError';
}
}

class StopRequestedError extends Error {
constructor() {
super('Stopped');
this.name = 'StopRequestedError';
}
}

function sleep(ms) {
const delay = Math.max(0, Number(ms) || 0);
if (delay <= MAX_TIMER_DELAY_MS) {
return new Promise((resolve) => setTimeout(resolve, delay));
}

return new Promise((resolve) => {
let remaining = delay;

const waitNextChunk = () => {
if (remaining <= 0) {
resolve();
return;
}

const chunk = Math.min(remaining, MAX_TIMER_DELAY_MS);
remaining -= chunk;
setTimeout(waitNextChunk, chunk);
};

waitNextChunk();
});
}

function normalizeDelay(value, fallback = 400) {
const parsed = Number.parseInt(value, 10);
if (!Number.isFinite(parsed)) return fallback;
return Math.min(10000, Math.max(0, parsed));
}

function normalizeFieldDelayRange(config = {}, fallback = 400) {
const legacyDelay = config.delayMs;
const minSource = config.delayMinMs ?? legacyDelay ?? fallback;
const maxSource = config.delayMaxMs ?? legacyDelay ?? fallback;
const first = normalizeDelay(minSource, fallback);
const second = normalizeDelay(maxSource, fallback);

return {
min: Math.min(first, second),
max: Math.max(first, second)
};
}

function normalizeTypingDelay(value, fallback = 25) {
const parsed = Number.parseInt(value, 10);
if (!Number.isFinite(parsed)) return fallback;
return Math.max(0, parsed);
}

function normalizeTypingDelayRange(config = {}) {
const legacyTypingDelay = config.typingDelayMs;
const minSource = config.typingDelayMinMs ?? legacyTypingDelay ?? 25;
const maxSource = config.typingDelayMaxMs ?? legacyTypingDelay ?? 25;
const first = normalizeTypingDelay(minSource, 25);
const second = normalizeTypingDelay(maxSource, 25);

return {
min: Math.min(first, second),
max: Math.max(first, second)
};
}

function randomIntBetween(min, max) {
if (max <= min) return min;
return Math.floor(Math.random() * (max - min + 1)) + min;
}

function randomFieldDelay(config, fallback = 400) {
const fieldDelayRange = normalizeFieldDelayRange(config, fallback);
return randomIntBetween(fieldDelayRange.min, fieldDelayRange.max);
}

const FIELD_TIMINGS = {
email: { typingDelayMinMs: 90, typingDelayMaxMs: 240, delayMinMs: 700, delayMaxMs: 1800 },
phone: { typingDelayMinMs: 100, typingDelayMaxMs: 280, delayMinMs: 600, delayMaxMs: 1400 },
password: { typingDelayMinMs: 170, typingDelayMaxMs: 450, delayMinMs: 1200, delayMaxMs: 3200 },
lastName: { typingDelayMinMs: 80, typingDelayMaxMs: 180, delayMinMs: 350, delayMaxMs: 900 },
middleName: { typingDelayMinMs: 90, typingDelayMaxMs: 220, delayMinMs: 300, delayMaxMs: 900 },
firstName: { typingDelayMinMs: 90, typingDelayMaxMs: 220, delayMinMs: 350, delayMaxMs: 900 },
nationality: { typingDelayMinMs: 0, typingDelayMaxMs: 0, delayMinMs: 1200, delayMaxMs: 3200 },
idType: { typingDelayMinMs: 0, typingDelayMaxMs: 0, delayMinMs: 900, delayMaxMs: 2200 },
idNumber: { typingDelayMinMs: 170, typingDelayMaxMs: 430, delayMinMs: 2500, delayMaxMs: 6500 },
dob: { typingDelayMinMs: 130, typingDelayMaxMs: 330, delayMinMs: 900, delayMaxMs: 2200 },
address1: { typingDelayMinMs: 100, typingDelayMaxMs: 260, delayMinMs: 1400, delayMaxMs: 4000 },
address2: { typingDelayMinMs: 100, typingDelayMaxMs: 260, delayMinMs: 1400, delayMaxMs: 4000 },
city: { typingDelayMinMs: 90, typingDelayMaxMs: 230, delayMinMs: 600, delayMaxMs: 1400 },
state: { typingDelayMinMs: 0, typingDelayMaxMs: 0, delayMinMs: 1000, delayMaxMs: 2800 },
postalCode: { typingDelayMinMs: 120, typingDelayMaxMs: 320, delayMinMs: 700, delayMaxMs: 1600 },
terms: { typingDelayMinMs: 0, typingDelayMaxMs: 0, delayMinMs: 1500, delayMaxMs: 7000 },
marketingOptIn: { typingDelayMinMs: 0, typingDelayMaxMs: 0, delayMinMs: 500, delayMaxMs: 1500 }
};

function withFieldTiming(config, timingKey) {
const timing = FIELD_TIMINGS[timingKey];
if (!timing) return config;
return {
...config,
...timing
};
}

function canonicalHash(hash = window.location.hash) {
return String(hash || '').split('?')[0].replace(/\/$/, '');
}

function normalizeText(text) {
return String(text || '').replace(/\s+/g, ' ').trim();
}

function stripImportTitleMarker(title = document.title) {
return String(title || '')
.replace(/^\s*(\[(?:IMPORTING|IMPORT OK|IMPORT ERROR)\]\s*)+/i, '')
.trim();
}

function setImportTitleMarker(marker) {
const cleanTitle = stripImportTitleMarker();
const applyMarker = () => {
const currentCleanTitle = stripImportTitleMarker() || cleanTitle || 'PayPal';
document.title = `${marker} ${currentCleanTitle}`.trim();
};

applyMarker();
if (marker !== IMPORTING_TITLE_MARKER) {
setTimeout(applyMarker, 500);
setTimeout(applyMarker, 1500);
}
}

function normalizeOptionText(text) {
return normalizeText(text)
.toLowerCase()
.normalize('NFD')
.replace(/[đĐ]/g, 'd')
.replace(/[\u0300-\u036f]/g, '')
.replace(/[^a-z0-9]/g, '');
}

function sendStatus(text, type = 'running') {
const payload = { text, type, at: Date.now() };

try {
chrome.runtime.sendMessage({
action: 'PAYPAL_SIGNUP_STATUS',
...payload
});
} catch (error) {}

try {
chrome.storage.local.set({ [STATUS_STORAGE_KEY]: payload });
} catch (error) {}
}

async function storageGet(keys) {
try {
return await chrome.storage.local.get(keys);
} catch (error) {
return {};
}
}

async function storageSet(items) {
try {
await chrome.storage.local.set(items);
} catch (error) {}
}

async function storageRemove(keys) {
try {
await chrome.storage.local.remove(keys);
} catch (error) {}
}

function isSignupPath() {
return window.location.hostname === 'www.paypal.com'
&& PAYPAL_SIGNUP_PATH_PATTERN.test(window.location.pathname);
}

function getStoredConfig(config = {}) {
return {
delayMinMs: config.delayMinMs,
delayMaxMs: config.delayMaxMs,
typingDelayMinMs: config.typingDelayMinMs,
typingDelayMaxMs: config.typingDelayMaxMs,
autoClickNext: config.autoClickNext !== false
};
}

async function setSignupResumeState(profile, config, state = {}) {
await storageSet({
[SIGNUP_RESUME_STORAGE_KEY]: {
profile,
config: getStoredConfig(config),
currentHash: canonicalHash(),
state: state.state || 'active',
reason: state.reason || '',
at: Date.now()
}
});
}

async function clearSignupResumeState() {
await storageRemove(SIGNUP_RESUME_STORAGE_KEY);
}

function assertNotStopped() {
if (stopRequested) {
throw new StopRequestedError();
}
}

function isVisible(el) {
if (!el || !(el instanceof Element)) return false;
if (el.hidden || el.getAttribute('aria-hidden') === 'true') return false;

const style = window.getComputedStyle(el);
if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
return false;
}

const rect = el.getBoundingClientRect();
return rect.width > 0 && rect.height > 0;
}

function detectChallengeOrVerification() {
const frameKeywords = ['recaptcha', 'captcha', 'challenge', 'verify'];
for (const frame of document.querySelectorAll('iframe')) {
const label = `${frame.getAttribute('src') || ''} ${frame.getAttribute('title') || ''} ${frame.getAttribute('name') || ''}`.toLowerCase();
if (frameKeywords.some((keyword) => label.includes(keyword)) && isVisible(frame)) {
return `Verification detected: ${frame.getAttribute('title') || 'challenge iframe'}`;
}
}

for (const input of document.querySelectorAll('input')) {
if (isVisible(input) && String(input.autocomplete || '').toLowerCase() === 'one-time-code') {
return 'Verification detected: one-time code input';
}
}

const bodyText = normalizeText(document.body?.innerText || '').toLowerCase();
const textPatterns = [
/\botp\b/,
/one[- ]?time code/,
/verification code/,
/verify your phone/,
/verify your email/,
/phone verification/,
/email verification/,
/security check/,
/\bcaptcha\b/,
/enter (the )?(verification|one[- ]?time|otp) code/,
/code (sent|was sent)/,
/confirm your email/,
/confirm your phone/
];

if (textPatterns.some((pattern) => pattern.test(bodyText))) {
return 'Verification detected. Please continue manually.';
}

return '';
}

function assertNoChallenge() {
const challengeMessage = detectChallengeOrVerification();
if (challengeMessage) {
throw new VerificationDetectedError(challengeMessage);
}
}

async function waitForSelector(selector, timeout = 15000, options = {}) {
const requireVisible = options.requireVisible !== false;
const startedAt = Date.now();
let foundHidden = false;

while (Date.now() - startedAt < timeout) {
assertNotStopped();
assertNoChallenge();

const candidates = Array.from(document.querySelectorAll(selector));
const el = requireVisible ? candidates.find((candidate) => isVisible(candidate)) : candidates[0];
if (el) {
return el;
}

if (candidates.length) foundHidden = true;

await sleep(100);
}

throw new Error(`${foundHidden ? 'Element is hidden' : 'Element not found'}: ${selector}`);
}

async function waitForEnabledButton(selector, timeout = 12000) {
const startedAt = Date.now();
let foundButton = false;
let foundVisible = false;

while (Date.now() - startedAt < timeout) {
assertNotStopped();
assertNoChallenge();

const candidates = Array.from(document.querySelectorAll(selector));
if (candidates.length) foundButton = true;

for (const button of candidates) {
if (!isVisible(button)) {
continue;
}

foundVisible = true;
const disabled = Boolean(button.disabled)
|| String(button.getAttribute('aria-disabled') || '').toLowerCase() === 'true';

if (!disabled) {
return button;
}
}

await sleep(120);
}

if (!foundButton) {
throw new Error(`Element not found: ${selector}`);
}

if (!foundVisible) {
throw new Error(`Button hidden too long: ${selector}`);
}

throw new Error(`Button disabled too long: ${selector}`);
}

function setNativeValue(el, value) {
const valueToSet = String(value ?? '');
const prototype = Object.getPrototypeOf(el);
const ownDescriptor = Object.getOwnPropertyDescriptor(el, 'value');
const prototypeDescriptor = Object.getOwnPropertyDescriptor(prototype, 'value');

if (prototypeDescriptor?.set && ownDescriptor?.set !== prototypeDescriptor.set) {
prototypeDescriptor.set.call(el, valueToSet);
return;
}

if (ownDescriptor?.set) {
ownDescriptor.set.call(el, valueToSet);
return;
}

el.value = valueToSet;
}

function setNativeChecked(el, checked) {
const checkedToSet = Boolean(checked);
const prototype = Object.getPrototypeOf(el);
const ownDescriptor = Object.getOwnPropertyDescriptor(el, 'checked');
const prototypeDescriptor = Object.getOwnPropertyDescriptor(prototype, 'checked');

if (prototypeDescriptor?.set && ownDescriptor?.set !== prototypeDescriptor.set) {
prototypeDescriptor.set.call(el, checkedToSet);
return;
}

if (ownDescriptor?.set) {
ownDescriptor.set.call(el, checkedToSet);
return;
}

el.checked = checkedToSet;
}

function dispatchEditEvents(el) {
const keyboardBase = {
bubbles: true,
cancelable: true,
key: 'Unidentified',
code: 'Unidentified'
};

try { el.dispatchEvent(new KeyboardEvent('keydown', keyboardBase)); } catch (error) {}
try { el.dispatchEvent(new KeyboardEvent('keypress', keyboardBase)); } catch (error) {}
el.dispatchEvent(new Event('input', { bubbles: true }));
try { el.dispatchEvent(new KeyboardEvent('keyup', keyboardBase)); } catch (error) {}
el.dispatchEvent(new Event('change', { bubbles: true }));
el.dispatchEvent(new Event('blur', { bubbles: true }));
}

function dispatchKeyboardEvent(el, type, key) {
try {
el.dispatchEvent(new KeyboardEvent(type, {
bubbles: true,
cancelable: true,
key,
code: key.length === 1 ? `Key${key.toUpperCase()}` : 'Unidentified'
}));
} catch (error) {}
}

function dispatchInputEvent(el) {
el.dispatchEvent(new Event('input', { bubbles: true }));
}

function dispatchCommitEvents(el) {
el.dispatchEvent(new Event('change', { bubbles: true }));
el.dispatchEvent(new Event('blur', { bubbles: true }));
}

function dispatchCheckboxEvents(el) {
el.dispatchEvent(new Event('input', { bubbles: true }));
el.dispatchEvent(new Event('change', { bubbles: true }));
}

async function typeNativeValue(el, value, config) {
const finalValue = String(value ?? '');
const typingDelayRange = normalizeTypingDelayRange(config);

if (typingDelayRange.max <= 0 || finalValue.length <= 1) {
setNativeValue(el, finalValue);
dispatchEditEvents(el);
return;
}

setNativeValue(el, '');
dispatchInputEvent(el);

let currentValue = '';
for (let index = 0; index < finalValue.length; index += 1) {
const char = finalValue[index];
assertNotStopped();
assertNoChallenge();

dispatchKeyboardEvent(el, 'keydown', char);
dispatchKeyboardEvent(el, 'keypress', char);
currentValue += char;
setNativeValue(el, currentValue);
dispatchInputEvent(el);
dispatchKeyboardEvent(el, 'keyup', char);

if (index >= finalValue.length - 1) {
continue;
}

await sleep(randomIntBetween(typingDelayRange.min, typingDelayRange.max));
}

dispatchCommitEvents(el);
}

async function pauseAfterField(config) {
await sleep(randomFieldDelay(config, 400));
}

async function pauseBeforeButtonClick(config) {
await sleep(randomFieldDelay(config, 1000));
}

async function fillInput(selector, value, config, timingKey) {
if (value === undefined || value === null) return;

const fieldConfig = withFieldTiming(config, timingKey);
const input = await waitForSelector(selector);
try {
input.scrollIntoView({ block: 'center', inline: 'nearest' });
} catch (error) {}
try {
input.focus({ preventScroll: true });
} catch (error) {
input.focus();
}

await typeNativeValue(input, value, fieldConfig);
await pauseAfterField(fieldConfig);
}

function findSelectOption(select, value) {
const desiredValue = String(value);
const options = Array.from(select.options || []);
const normalizedDesired = normalizeOptionText(desiredValue);

return options.find((option) => option.value === desiredValue)
|| options.find((option) => normalizeOptionText(option.value) === normalizedDesired)
|| options.find((option) => normalizeOptionText(option.textContent) === normalizedDesired)
|| null;
}

async function fillSelect(selector, value, config, timingKey) {
if (value === undefined || value === null || value === '') return;

const fieldConfig = withFieldTiming(config, timingKey);
const desiredValue = String(value);
const startedAt = Date.now();
const timeout = 30000;
const select = await waitForSelector(selector, timeout, { requireVisible: false });
let matchedOption = findSelectOption(select, value);

while (!matchedOption && Date.now() - startedAt < timeout) {
assertNotStopped();
assertNoChallenge();
await sleep(150);
matchedOption = findSelectOption(select, value);
}

if (!matchedOption) {
throw new Error(`Select option not found for ${selector}: ${desiredValue}`);
}

if (isVisible(select)) {
try {
select.scrollIntoView({ block: 'center', inline: 'nearest' });
} catch (error) {}
try {
select.focus({ preventScroll: true });
} catch (error) {
select.focus();
}
}

setNativeValue(select, matchedOption.value);
select.dispatchEvent(new Event('input', { bubbles: true }));
select.dispatchEvent(new Event('change', { bubbles: true }));
select.dispatchEvent(new Event('blur', { bubbles: true }));
await pauseAfterField(fieldConfig);
}

function clickElement(el) {
const rect = el.getBoundingClientRect();
const clientX = rect.left + rect.width / 2;
const clientY = rect.top + rect.height / 2;
const pointerOptions = {
bubbles: true,
cancelable: true,
view: window,
clientX,
clientY,
button: 0,
buttons: 1
};

try { el.scrollIntoView({ block: 'center', inline: 'nearest' }); } catch (error) {}
try { el.focus({ preventScroll: true }); } catch (error) {}
try { el.dispatchEvent(new PointerEvent('pointerdown', pointerOptions)); } catch (error) {}
try { el.dispatchEvent(new MouseEvent('mousedown', pointerOptions)); } catch (error) {}
try { el.dispatchEvent(new PointerEvent('pointerup', pointerOptions)); } catch (error) {}
try { el.dispatchEvent(new MouseEvent('mouseup', pointerOptions)); } catch (error) {}
el.click();
}

async function clickButton(selector, timeout = 12000, config = {}) {
let button = await waitForEnabledButton(selector, timeout);
await pauseBeforeButtonClick(config);
button = await waitForEnabledButton(selector, 5000);
clickElement(button);
}

function getPostOnboardingConfig(config = {}) {
return {
delayMinMs: config.delayMinMs,
delayMaxMs: config.delayMaxMs,
typingDelayMinMs: config.typingDelayMinMs,
typingDelayMaxMs: config.typingDelayMaxMs
};
}

async function setPostOnboardingState(step, config) {
await storageSet({
[POST_ONBOARDING_STORAGE_KEY]: {
step,
config: getPostOnboardingConfig(config),
at: Date.now()
}
});
}

async function clearPostOnboardingState() {
await storageRemove(POST_ONBOARDING_STORAGE_KEY);
}

async function openPaypalHomeAfterCreate() {
sendStatus('Create Account clicked. Opening PayPal home in 5 seconds...', 'running');
await sleep(POST_CREATE_HOME_DELAY_MS);
await clearSignupResumeState();
await clearPostOnboardingState();
sendStatus('Opening PayPal home...', 'done');
window.location.assign(PAYPAL_HOME_URL);
}

async function resumePendingPostOnboarding() {
if (running) return;

const data = await storageGet(POST_ONBOARDING_STORAGE_KEY);
const pending = data?.[POST_ONBOARDING_STORAGE_KEY];
if (!pending?.step) return;

const ageMs = Date.now() - Number(pending.at || 0);
if (ageMs > 15 * 60 * 1000) {
await clearPostOnboardingState();
return;
}

const config = pending.config || {};

running = true;
try {
if (['open_paypal_home', 'go_shopping', 'not_now'].includes(pending.step)) {
await openPaypalHomeAfterCreate();
return;
}
await clearPostOnboardingState();
} catch (error) {
if (error instanceof StopRequestedError) {
sendStatus('Stopped', 'stopped');
return;
}

if (error instanceof VerificationDetectedError) {
sendStatus('Verification detected. Please continue manually.', 'stopped');
return;
}

sendStatus(`Error: ${error.message || 'Unknown error'}`, 'error');
} finally {
running = false;
}
}

function scheduleSignupResumeCheck(delay = 500) {
if (resumeCheckTimer) {
clearTimeout(resumeCheckTimer);
}

resumeCheckTimer = setTimeout(() => {
resumeCheckTimer = null;
void resumePendingSignup();
}, delay);
}

function schedulePostOnboardingResumeCheck(delay = 500) {
if (postOnboardingResumeCheckTimer) {
clearTimeout(postOnboardingResumeCheckTimer);
}

postOnboardingResumeCheckTimer = setTimeout(() => {
postOnboardingResumeCheckTimer = null;
void resumePendingPostOnboarding();
}, delay);
}

async function resumePendingSignup() {
if (running || stopRequested) return;

const data = await storageGet(SIGNUP_RESUME_STORAGE_KEY);
const pending = data?.[SIGNUP_RESUME_STORAGE_KEY];
if (!pending?.profile || !pending?.config) return;

const ageMs = Date.now() - Number(pending.at || 0);
if (ageMs > SIGNUP_RESUME_TTL_MS) {
await clearSignupResumeState();
return;
}

if (!isSignupPath() || !KNOWN_HASHES.has(canonicalHash())) {
return;
}

if (pending.state === 'error' && pending.currentHash === canonicalHash()) {
return;
}

if (detectChallengeOrVerification()) {
scheduleSignupResumeCheck(2000);
return;
}

const now = Date.now();
if (now - lastSignupResumeAttemptAt < 3000) {
scheduleSignupResumeCheck(3000 - (now - lastSignupResumeAttemptAt));
return;
}

lastSignupResumeAttemptAt = now;
sendStatus('Resuming signup after manual step...', 'running');
void runProfile(pending.profile, pending.config);
}

function installSignupResumeWatchers() {
if (window.__paypalSignupResumeWatchersAdded) return;
window.__paypalSignupResumeWatchersAdded = true;

window.addEventListener('hashchange', () => {
scheduleSignupResumeCheck(500);
schedulePostOnboardingResumeCheck(500);
});
window.addEventListener('pageshow', () => {
scheduleSignupResumeCheck(500);
schedulePostOnboardingResumeCheck(500);
});
window.addEventListener('focus', () => {
scheduleSignupResumeCheck(500);
schedulePostOnboardingResumeCheck(500);
});
document.addEventListener('visibilitychange', () => {
if (!document.hidden) {
scheduleSignupResumeCheck(500);
schedulePostOnboardingResumeCheck(500);
}
});

setInterval(() => {
void resumePendingSignup();
void resumePendingPostOnboarding();
}, 2500);
}

async function waitForHash(expectedHash, timeout = 20000) {
const expected = canonicalHash(expectedHash);
const startedAt = Date.now();
let lastHash = canonicalHash();

while (Date.now() - startedAt < timeout) {
assertNotStopped();
assertNoChallenge();

const currentHash = canonicalHash();
if (currentHash === expected) {
return;
}

if (currentHash !== lastHash) {
lastHash = currentHash;
if (currentHash && !KNOWN_HASHES.has(currentHash)) {
throw new VerificationDetectedError('Verification detected. Please continue manually.');
}
}

await sleep(150);
}

throw new Error(`Timed out waiting for ${expected}. Current step: ${canonicalHash() || '(none)'}`);
}

async function waitForKnownHash(timeout = 15000) {
const startedAt = Date.now();

while (Date.now() - startedAt < timeout) {
assertNotStopped();
assertNoChallenge();

const currentHash = canonicalHash();
if (KNOWN_HASHES.has(currentHash)) {
return currentHash;
}

await sleep(150);
}

return canonicalHash();
}

async function finishIntermediateStep(nextHash, config, buttonSelector) {
if (config?.autoClickNext === false) {
sendStatus('Step filled. Please click Next manually.', 'done');
return false;
}

await clickButton(buttonSelector, 12000, config);
await waitForHash(nextHash);
return true;
}

async function fillLoginInfo(profile, config) {
sendStatus('Filling login info', 'running');
await fillInput('input#paypalAccountData_email', profile.email, config, 'email');
return finishIntermediateStep('#/login_info_phone', config, 'button#paypalAccountData_submit');
}

async function fillPhone(profile, config) {
sendStatus('Filling phone', 'running');
await fillInput('input#paypalAccountData_ph___', profile.phone, config, 'phone');
return finishIntermediateStep('#/password', config, 'button#paypalAccountData_submit');
}

async function fillPassword(profile, config) {
sendStatus('Filling password', 'running');
await fillInput('input#paypalAccountData_password', profile.password, config, 'password');
return finishIntermediateStep('#/basic_info_g3', config, 'button#paypalAccountData_submit');
}

async function fillName(profile, config) {
sendStatus('Filling name', 'running');
await fillInput('input#paypalAccountData_lastName', profile.lastName, config, 'lastName');
await fillInput('input#paypalAccountData_middleName', profile.middleName, config, 'middleName');
await fillInput('input#paypalAccountData_firstName', profile.firstName, config, 'firstName');
return finishIntermediateStep('#/additional_info_g3', config, 'button#paypalAccountData_emailPassword');
}

async function fillIdInfo(profile, config) {
sendStatus('Filling ID info', 'running');
await fillSelect('select#dropdownMenuSelect_paypalAccountData_nationality', profile.nationality, config, 'nationality');
await fillSelect('select#dropdownMenuSelect_paypalAccountData_idNumType', profile.idType, config, 'idType');
await fillInput('input#paypalAccountData_identificationNum', profile.idNumber, config, 'idNumber');
await fillInput('input#paypalAccountData_dob', profile.dob, config, 'dob');
return finishIntermediateStep('#/address', config, 'button#paypalAccountData_emailPassword');
}

// Checkbox inputs can be visually hidden behind PayPal's custom labels.
function findVisibleCheckboxLabel(checkbox) {
const labels = Array.from(checkbox.labels || []);
const directLabel = labels.find((label) => isVisible(label));
if (directLabel) return directLabel;

if (!checkbox.id) return null;

try {
return Array.from(document.querySelectorAll(`label[for="${CSS.escape(checkbox.id)}"]`))
.find((label) => isVisible(label)) || null;
} catch (error) {
return null;
}
}

async function waitForCheckboxChecked(selector, timeout = 1500) {
const startedAt = Date.now();

while (Date.now() - startedAt < timeout) {
assertNotStopped();
assertNoChallenge();

const checkedBox = Array.from(document.querySelectorAll(selector)).find((candidate) => candidate.checked);
if (checkedBox) {
return checkedBox;
}

await sleep(80);
}

return null;
}

async function tickCheckbox(selector, config, timingKey) {
const fieldConfig = withFieldTiming(config, timingKey);
const checkbox = await waitForSelector(selector, 15000, { requireVisible: false });
const disabled = Boolean(checkbox.disabled)
|| String(checkbox.getAttribute('aria-disabled') || '').toLowerCase() === 'true';

if (disabled) {
throw new Error(`Checkbox disabled: ${selector}`);
}

if (checkbox.checked) {
return;
}

const clickable = isVisible(checkbox) ? checkbox : findVisibleCheckboxLabel(checkbox) || checkbox;
clickElement(clickable);

let checkedBox = await waitForCheckboxChecked(selector);
if (!checkedBox) {
const fallbackCheckbox = Array.from(document.querySelectorAll(selector))
.find((candidate) => !candidate.disabled) || checkbox;
setNativeChecked(fallbackCheckbox, true);
dispatchCheckboxEvents(fallbackCheckbox);
checkedBox = await waitForCheckboxChecked(selector);
}

if (!checkedBox) {
throw new Error(`Checkbox did not become checked: ${selector}`);
}

await sleep(randomFieldDelay(fieldConfig, 400));
}

async function fillAddress(profile, config) {
sendStatus('Filling address', 'running');
await fillInput('input#paypalAccountData_address1_0', profile.address1, config, 'address1');
await fillInput('input#paypalAccountData_address2_0', profile.address2, config, 'address2');
await fillInput('input#paypalAccountData_city_0', profile.city, config, 'city');
await fillSelect('select#dropdownMenuSelect_paypalAccountData_state_0', profile.state, config, 'state');
await fillInput('input#paypalAccountData_zip_0', profile.postalCode, config, 'postalCode');

// Finish the address step by ticking both checkboxes and submitting the form.
sendStatus('Ticking terms checkbox...', 'running');
await tickCheckbox('input#paypalAccountData_termsAgree', config, 'terms');

sendStatus('Ticking marketing opt-in...', 'running');
await tickCheckbox('input#paypalAccountData_marketingOptIn', config, 'marketingOptIn');

sendStatus('Clicking Agree and Create Account...', 'running');
await setPostOnboardingState('open_paypal_home', config);
try {
await clickButton('button#paypalAccountData_emailPassword', 12000, config);
} catch (error) {
await clearPostOnboardingState();
throw error;
}

await openPaypalHomeAfterCreate();
return false;
}

async function runProfile(profile, rawConfig = {}) {
const mergedRawConfig = {
delayMinMs: 1000,
delayMaxMs: 3000,
typingDelayMinMs: 300,
typingDelayMaxMs: 450,
...rawConfig
};
const fieldDelayRange = normalizeFieldDelayRange(mergedRawConfig, 1000);
const typingDelayRange = normalizeTypingDelayRange(mergedRawConfig);
const config = {
delayMinMs: fieldDelayRange.min,
delayMaxMs: fieldDelayRange.max,
typingDelayMinMs: typingDelayRange.min,
typingDelayMaxMs: typingDelayRange.max,
autoClickNext: mergedRawConfig.autoClickNext !== false
};

stopRequested = false;
running = true;

if (profile && Object.keys(profile).length) {
await setSignupResumeState(profile, config);
}

try {
let currentHash = await waitForKnownHash();
if (!KNOWN_HASHES.has(currentHash)) {
throw new Error(`Unsupported PayPal signup step: ${currentHash || '(no hash)'}`);
}

for (let i = 0; i < 8; i += 1) {
assertNotStopped();
assertNoChallenge();
currentHash = canonicalHash();

let shouldContinue = false;
if (currentHash === '#/login_info') {
shouldContinue = await fillLoginInfo(profile, config);
} else if (currentHash === '#/login_info_phone') {
shouldContinue = await fillPhone(profile, config);
} else if (currentHash === '#/password') {
shouldContinue = await fillPassword(profile, config);
} else if (currentHash === '#/basic_info_g3') {
shouldContinue = await fillName(profile, config);
} else if (currentHash === '#/additional_info_g3') {
shouldContinue = await fillIdInfo(profile, config);
} else if (currentHash === '#/address') {
shouldContinue = await fillAddress(profile, config);
} else {
throw new Error(`Unsupported PayPal signup step: ${currentHash || '(no hash)'}`);
}

if (!shouldContinue) {
return;
}
}

throw new Error('Stopped after too many step transitions.');
} catch (error) {
if (error instanceof StopRequestedError) {
sendStatus('Stopped', 'stopped');
return;
}

if (error instanceof VerificationDetectedError) {
await setSignupResumeState(profile, config, {
state: 'waiting_manual',
reason: error.message || 'verification'
});
sendStatus('Verification detected. Auto-resume will retry after you continue manually.', 'stopped');
scheduleSignupResumeCheck(2000);
return;
}

await setSignupResumeState(profile, config, {
state: 'error',
reason: error.message || 'Unknown error'
});
sendStatus(`Error: ${error.message || 'Unknown error'}`, 'error');
} finally {
running = false;
}
}

window.__paypalSignupStop = (options = {}) => {
stopRequested = true;
if (options.clearResume !== false) {
void clearSignupResumeState();
void clearPostOnboardingState();
}
sendStatus('Stopped', 'stopped');
return true;
};

window.__paypalSignupAutoFill = (profile, config) => {
if (running) {
return { ok: false, error: 'A PayPal signup fill is already running.' };
}

setTimeout(() => {
void runProfile(profile || {}, config || {});
}, 0);

return { ok: true };
};

if (!window.__paypalSignupStopListenerAdded) {
window.__paypalSignupStopListenerAdded = true;
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
if (message?.action === 'PAYPAL_SIGNUP_STOP') {
window.__paypalSignupStop();
sendResponse({ ok: true });
}
});
}

if (!window.__paypalSignupHotkeyListenerAdded) {
window.__paypalSignupHotkeyListenerAdded = true;
const handledHotkeyEvents = new WeakSet();
const handlePaypalSignupHotkey = (event) => {
if (handledHotkeyEvents.has(event)) return;
if (event.repeat) return;

const isStartHotkey = event.key === 'F8'
|| (event.ctrlKey && event.shiftKey && (event.code === 'Digit8' || event.key === '8'));
const isImportHotkey = event.ctrlKey
&& event.shiftKey
&& (event.code === 'Digit7' || event.key === '7');

if (!isStartHotkey && !isImportHotkey) return;

handledHotkeyEvents.add(event);
event.preventDefault();
event.stopPropagation();
event.stopImmediatePropagation();

const action = isImportHotkey
? 'PAYPAL_SIGNUP_IMPORT_DATA'
: 'PAYPAL_SIGNUP_START_FROM_SHORTCUT';
const message = {
action,
source: 'content-hotkey',
hotkey: isImportHotkey ? 'Ctrl+Shift+7' : (event.key === 'F8' ? 'F8' : 'Ctrl+Shift+8'),
pageUrl: window.location.href,
pageTitle: document.title,
buildId: CONTENT_SCRIPT_BUILD_ID,
eventKey: event.key,
eventCode: event.code,
ctrlKey: event.ctrlKey,
shiftKey: event.shiftKey,
altKey: event.altKey,
metaKey: event.metaKey
};

if (isImportHotkey) {
setImportTitleMarker(IMPORTING_TITLE_MARKER);
}

chrome.runtime.sendMessage(message).then((response) => {
if (!isImportHotkey) return;
setImportTitleMarker(response?.ok ? IMPORT_OK_TITLE_MARKER : IMPORT_ERROR_TITLE_MARKER);
}).catch(() => {
if (isImportHotkey) {
setImportTitleMarker(IMPORT_ERROR_TITLE_MARKER);
}
});
};
window.addEventListener('keydown', handlePaypalSignupHotkey, true);
document.addEventListener('keydown', handlePaypalSignupHotkey, true);
}

installSignupResumeWatchers();

setTimeout(() => {
void resumePendingPostOnboarding();
void resumePendingSignup();
}, 0);
})();
