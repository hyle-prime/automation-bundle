importScripts("extension_adapter.js", "student_pdf_native_adapter.js", "student_workflow.js?build=20261012-formless-school-rebind", "native_bridge_client.js");
importScripts("trusted_input.js?build=20261130-native-pipeline");

const GLA_SOURCE = "gla_chatgpt_helper";
const LEGACY_NATIVE_HOST = "com.gla_chatgpt_login_bridge";
const COMPANION_NATIVE_HOST = "com.gla_chatgpt_login_bridge_autocreate";
const SAF_EXTENSION_ID = "oeiofggfobphplhofdknonobekddbpgm";
const AUTO_CREATE_BINDING_KEY = "gla_auto_create_account_binding_v1";
let verifiedAutoCreateBinding = "";
const DEFAULT_BRIDGE_PORT = 38476;
const SESSION_KEY = "gla_chatgpt_helper_nonce";
const SESSION_PORT_KEY = "gla_chatgpt_helper_port";
const SESSION_PHASE_KEY = "gla_chatgpt_helper_phase";
const SESSION_TRANSPORT_KEY = "gla_chatgpt_helper_input_transport";
const SESSION_REGISTRATION_ACTION_KEY = "gla_chatgpt_helper_registration_action";
const LOCAL_EXPIRES_KEY = "gla_chatgpt_helper_storage_expires_at";
const LOCAL_LOGIN_DEADLINE_KEY = "gla_chatgpt_helper_login_expires_at";
const LOCAL_REGISTRATION_DEADLINE_KEY = "gla_chatgpt_helper_registration_expires_at";
const STORAGE_TTL_MS = 12 * 60 * 1000;
let memoryNonce = "";
let memoryPort = DEFAULT_BRIDGE_PORT;
let memoryPhase = "";
let memoryTransport = "browser";
let memoryRegistrationAction = null;
let automationOwnerTabId = null;
let automationOwnerNonce = "";
let automationOwnerDomain = "";
let verifiedNoiLoginAttempt = null;
let noiPresenceRevision = 0;
function clearNoiLoginAttempt() { verifiedNoiLoginAttempt = null; noiPresenceRevision += 1; }

function clearAutomationOwner() {
  clearNoiLoginAttempt();
  automationOwnerTabId = null;
  automationOwnerNonce = "";
  automationOwnerDomain = "";
}

function normalizeRegistrationAction(value) {
  if (!value || typeof value !== "object") return null;
  const id = String(value.id || "");
  const step = String(value.step || "");
  const status = String(value.status || "");
  const sourceState = String(value.sourceState || "");
  const createdAt = Number(value.createdAt);
  if (!/^[a-f0-9-]{36}$/i.test(id)
    || !["email_submit", "password_submit", "otp_submit", "profile_submit"].includes(step)
    || !["intent", "dispatched"].includes(status)
    || ![
      "registration_email_step",
      "registration_password_step",
      "registration_otp_step",
      "registration_profile_step"
    ].includes(sourceState)
    || !Number.isFinite(createdAt)
    || createdAt <= 0) return null;
  return { id, step, status, sourceState, createdAt };
}

function senderTabId(sender) {
  const tabId = Number(sender?.tab?.id);
  return Number.isInteger(tabId) && tabId >= 0 ? tabId : null;
}

function senderWindowId(sender) {
  const windowId = Number(sender?.tab?.windowId);
  return Number.isInteger(windowId) && windowId >= 0 ? windowId : null;
}

function activateSenderTab(sender) {
  return new Promise((resolve) => {
    const tabId = senderTabId(sender);
    const windowId = senderWindowId(sender);
    if (tabId === null || windowId === null || !chrome.tabs?.update || !chrome.windows?.update) {
      resolve({ ok: false, reason: "sender_tab_activation_unavailable" });
      return;
    }
    chrome.tabs.update(tabId, { active: true }, () => {
      const tabError = chrome.runtime.lastError;
      if (tabError) {
        resolve({ ok: false, reason: "sender_tab_activation_failed" });
        return;
      }
      chrome.windows.update(windowId, { focused: true }, () => {
        const windowError = chrome.runtime.lastError;
        if (windowError) {
          resolve({ ok: false, reason: "sender_window_activation_failed" });
          return;
        }
        resolve({ ok: true, tabActivated: true });
      });
    });
  });
}

function payloadDomain(message) {
  const domain = String(message?.payload?.domain || "").trim().toLowerCase();
  return domain === "chatgpt.com" || domain === "auth.openai.com" ? domain : "";
}

function registrationCanReturnToChatGpt() {
  return [
    "registration_otp_dispatched",
    "registration_otp_submitted",
    "registration_profile_dispatched",
    "registration_profile_submitted",
    "registration_onboarding_submitted",
    "registration_waiting_auth",
    "registration_mfa_email_otp_requested",
    "registration_mfa_email_otp_submitted",
    "registration_mfa_verifying",
    "registration_mfa_verified"
  ].some((phase) => memoryPhase === phase || memoryPhase.startsWith(`${phase}:`));
}

function authorizeAutomationTab(message, sender, allowPresenceTransfer = false) {
  const tabId = senderTabId(sender);
  const nonce = String(message?.payload?.nonce || "");
  const domain = payloadDomain(message);
  if (tabId === null || !nonce) return { ok: true };
  if (automationOwnerTabId === null) {
    automationOwnerTabId = tabId;
    automationOwnerNonce = nonce;
    automationOwnerDomain = domain;
    return { ok: true };
  }
  if (automationOwnerNonce !== nonce) return { ok: false, reason: "tab_not_owner" };
  if (automationOwnerTabId === tabId) {
    if (domain) automationOwnerDomain = domain;
    return { ok: true };
  }
  if (!allowPresenceTransfer) return { ok: false, reason: "tab_not_owner" };
  const enteringAuth = automationOwnerDomain === "chatgpt.com" && domain === "auth.openai.com";
  const returningToChatGpt = automationOwnerDomain === "auth.openai.com"
    && domain === "chatgpt.com"
    && registrationCanReturnToChatGpt();
  if (!enteringAuth && !returningToChatGpt) return { ok: false, reason: "tab_not_owner" };
  clearNoiLoginAttempt();
  automationOwnerTabId = tabId;
  automationOwnerDomain = domain;
  return { ok: true };
}

function ownerAllowsStorageMutation(sender) {
  const tabId = senderTabId(sender);
  return automationOwnerTabId === null || tabId === null || tabId === automationOwnerTabId;
}

async function authorizeHelperPage(sender, publicShellOnly = false) {
  const tabId = senderTabId(sender);
  if (sender?.id !== chrome.runtime.id || sender.frameId !== 0 || tabId === null) {
    return { ok: false, reason: "trusted_sender_rejected" };
  }
  const permitted = (value) => {
    const url = new URL(value);
    return ["https://chatgpt.com", "https://auth.openai.com"].includes(url.origin)
      && !url.username && !url.password
      && !(url.origin === "https://chatgpt.com" && /^\/students(?:\/|$)/i.test(url.pathname))
      && (!publicShellOnly || url.origin === "https://chatgpt.com" && url.pathname === "/");
  };
  try {
    // sender.url is a snapshot. Recheck the live tab before queued debugger work.
    if (!permitted(sender.url)) return { ok: false, reason: "helper_page_scope_rejected" };
    const current = await chrome.tabs.get(tabId);
    if (!permitted(current?.url) || current.pendingUrl && !permitted(current.pendingUrl)
      || new URL(current.url).origin !== new URL(sender.url).origin) {
      return { ok: false, reason: "helper_page_scope_rejected" };
    }
    return { ok: true };
  } catch {
    return { ok: false, reason: "helper_page_scope_unavailable" };
  }
}

async function authorizeTrustedInput(payload, sender) {
  if (sender?.id !== chrome.runtime.id || sender.frameId !== 0) {
    return { ok: false, reason: "trusted_sender_rejected" };
  }
  let origin;
  try { origin = new URL(sender.url).origin; } catch { return { ok: false, reason: "trusted_sender_rejected" }; }
  if (!["https://chatgpt.com", "https://auth.openai.com"].includes(origin)
    || origin !== `https://${payload.domain}`) {
    return { ok: false, reason: "trusted_sender_rejected" };
  }
  if (payload.publicBootstrap === true
    && (origin !== "https://chatgpt.com" || new URL(sender.url).pathname !== "/")) {
    return { ok: false, reason: "trusted_sender_rejected" };
  }
  const pageScope = await authorizeHelperPage(sender, payload.action === "capture");
  if (!pageScope.ok) return pageScope;
  if (await storageGet(SESSION_TRANSPORT_KEY) === "dom") {
    return { ok: false, reason: "gpm4_dom_transport", fallbackAllowed: true, inputDispatched: false };
  }
  const nonce = await storageGet(SESSION_KEY);
  if (!nonce || payload.nonce !== nonce) return { ok: false, reason: "trusted_nonce_rejected" };
  return authorizeAutomationTab({ payload }, sender);
}

try {
  chrome.storage?.session?.setAccessLevel?.({ accessLevel: "TRUSTED_CONTEXTS" })?.catch(() => {});
} catch {
  // Older Chromium builds may not support storage.session access levels.
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage?.session?.remove?.([SESSION_KEY, SESSION_PORT_KEY, SESSION_PHASE_KEY, SESSION_TRANSPORT_KEY, SESSION_REGISTRATION_ACTION_KEY]).catch(() => {});
  chrome.storage?.local?.remove?.([SESSION_KEY, SESSION_PORT_KEY, SESSION_PHASE_KEY, SESSION_TRANSPORT_KEY, SESSION_REGISTRATION_ACTION_KEY, LOCAL_EXPIRES_KEY, LOCAL_LOGIN_DEADLINE_KEY, LOCAL_REGISTRATION_DEADLINE_KEY]).catch(() => {});
  memoryNonce = "";
  memoryPort = DEFAULT_BRIDGE_PORT;
  memoryPhase = "";
  memoryTransport = "browser";
  memoryRegistrationAction = null;
  clearAutomationOwner();
});

chrome.tabs?.onRemoved?.addListener((tabId) => {
  if (tabId === automationOwnerTabId) clearAutomationOwner();
});

function normalizeBridgePort(value) {
  const port = Number(value);
  if (Number.isInteger(port) && port > 0 && port <= 65535) return port;
  return DEFAULT_BRIDGE_PORT;
}

async function storageSet(key, value) {
  if (key === SESSION_KEY && value !== await storageGet(SESSION_KEY)) {
    clearNoiLoginAttempt();
    await Promise.allSettled([
      chrome.storage?.local?.remove?.([LOCAL_LOGIN_DEADLINE_KEY, LOCAL_REGISTRATION_DEADLINE_KEY, SESSION_REGISTRATION_ACTION_KEY]),
      chrome.storage?.session?.remove?.(SESSION_REGISTRATION_ACTION_KEY)
    ]);
    memoryRegistrationAction = null;
  }
  if (key === SESSION_KEY) memoryNonce = typeof value === "string" ? value : "";
  if (key === SESSION_PORT_KEY) memoryPort = normalizeBridgePort(value);
  if (key === SESSION_PHASE_KEY) memoryPhase = typeof value === "string" ? value : "";
  if (key === SESSION_TRANSPORT_KEY) memoryTransport = value === "dom" ? "dom" : "browser";
  if (key === SESSION_REGISTRATION_ACTION_KEY) {
    const action = normalizeRegistrationAction(value);
    if (!action) throw new Error("invalid_registration_action");
    value = action;
    memoryRegistrationAction = action;
  }
  const saved = await chrome.storage?.local?.get?.([LOCAL_LOGIN_DEADLINE_KEY, LOCAL_REGISTRATION_DEADLINE_KEY]);
  const jobDeadline = Number(saved?.[LOCAL_REGISTRATION_DEADLINE_KEY] ?? saved?.[LOCAL_LOGIN_DEADLINE_KEY]);
  const expiresAt = Number.isFinite(jobDeadline) && jobDeadline > 0
    ? jobDeadline
    : Date.now() + STORAGE_TTL_MS;
  await Promise.allSettled([
    chrome.storage?.session?.set?.({ [key]: value }),
    chrome.storage?.local?.set?.({ [key]: value, [LOCAL_EXPIRES_KEY]: expiresAt })
  ]);
}

async function storageGet(key) {
  try {
    const sessionValue = await chrome.storage?.session?.get?.(key);
    if (sessionValue && sessionValue[key] !== undefined) return sessionValue[key];
  } catch {
    // Fall through to local compatibility storage.
  }
  try {
    const localValue = await chrome.storage?.local?.get?.([key, LOCAL_EXPIRES_KEY]);
    if (localValue && Number(localValue[LOCAL_EXPIRES_KEY] || 0) > Date.now() && localValue[key] !== undefined) {
      return localValue[key];
    }
  } catch {
    // Fall through to in-memory backup.
  }
  if (key === SESSION_PORT_KEY) return memoryPort;
  if (key === SESSION_PHASE_KEY) return memoryPhase;
  if (key === SESSION_TRANSPORT_KEY) return memoryTransport;
  if (key === SESSION_REGISTRATION_ACTION_KEY) return memoryRegistrationAction;
  return memoryNonce;
}

async function storageRemove(key) {
  if (key === SESSION_KEY) memoryNonce = "";
  if (key === SESSION_PORT_KEY) memoryPort = DEFAULT_BRIDGE_PORT;
  if (key === SESSION_PHASE_KEY) memoryPhase = "";
  if (key === SESSION_TRANSPORT_KEY) memoryTransport = "browser";
  if (key === SESSION_REGISTRATION_ACTION_KEY) memoryRegistrationAction = null;
  await Promise.allSettled([
    chrome.storage?.session?.remove?.(key),
    chrome.storage?.local?.remove?.([
      key, LOCAL_EXPIRES_KEY,
      ...(key === SESSION_KEY ? [LOCAL_LOGIN_DEADLINE_KEY, LOCAL_REGISTRATION_DEADLINE_KEY] : [])
    ])
  ]);
}

const nativeBridgeTransports = new Map([LEGACY_NATIVE_HOST, COMPANION_NATIVE_HOST].map(hostName => [hostName,
  GlaNativeBridgeClient.createNativeBridgeTransport({ runtime: chrome.runtime, hostName, maxPending: 64 })
]));

async function postBridgeNative(path, payload) {
  const port = Number(await storageGet(SESSION_PORT_KEY));
  const hostName = port === 38477 ? COMPANION_NATIVE_HOST : LEGACY_NATIVE_HOST;
  return nativeBridgeTransports.get(hostName).request(path, payload);
}

async function postBridgeWithFallback(path, payload) {
  const nativeFirst = await postBridgeNative(path, payload);
  if (nativeFirst?.ok) return { ...nativeFirst, transport: "native" };
  return {
    ...(nativeFirst && typeof nativeFirst === "object" ? nativeFirst : {}),
    ok: false,
    reason: nativeFirst?.reason || "native_bridge_unreachable"
  };
}

// A presence response belongs to the exact Operator job and contains only the
// account address, never a password or TOTP. Do not begin Auto Create login
// until the companion extension has durably associated that job and profile.
async function ensureAutoCreateAccountBinding(binding, expectedJobId) {
  const jobId = String(binding?.jobId || "");
  const profileId = String(binding?.profileId || "");
  const email = String(binding?.email || "").trim();
  if (jobId !== expectedJobId || !/^[A-Za-z0-9_-]{8,100}$/.test(jobId)
    || !/^[a-f0-9]{24}$/.test(profileId)
    || !/^[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}$/i.test(email)) {
    return { ok: false, reason: "account_binding_invalid" };
  }
  const key = `${profileId}:${jobId}:${email}`;
  if (verifiedAutoCreateBinding === key) return { ok: true };
  try {
    const result = await chrome.runtime.sendMessage(SAF_EXTENSION_ID, {
      action: "SAF_AUTO_CREATE_BIND_ACCOUNT", profileId, jobId, email
    });
    if (result?.ok !== true || result.profileId !== profileId || result.jobId !== jobId) {
      return { ok: false, reason: String(result?.code || "account_binding_unconfirmed").slice(0, 80) };
    }
    await chrome.storage.local.set({ [AUTO_CREATE_BINDING_KEY]: { profileId, jobId } });
    verifiedAutoCreateBinding = key;
    return { ok: true };
  } catch {
    return { ok: false, reason: "account_binding_unavailable" };
  }
}

function createLoginInputInteraction(payload, sender) {
  let lease;
  const requestId = crypto.randomUUID();
  const send = action => postBridgeWithFallback("/extension-event", {
    type: "login_input_lease", action, requestId,
    nonce: payload.nonce, domain: payload.domain,
    helperVersion: payload.helperVersion, loginAttemptId: payload.loginAttemptId,
    ...(lease ? { leaseId: lease.leaseId } : {})
  });
  const allowed = async () => {
    const scope = await authorizeHelperPage(sender);
    return scope.ok ? authorizeAutomationTab({ payload }, sender) : scope;
  };
  return {
    async acquire() {
      const deadline = Date.now() + 20_000;
      do {
        const owner = await allowed();
        if (!owner.ok) return owner;
        const response = await send("acquire");
        if (response?.ok && typeof response.leaseId === "string" && Number.isFinite(response.expiresAt)) {
          lease = { leaseId: response.leaseId, expiresAt: response.expiresAt };
          return { ok: true };
        }
        if (response?.reason !== "login_input_busy") return { ok: false, reason: "login_input_lease_unavailable" };
        await new Promise(resolve => setTimeout(resolve, 100));
      } while (Date.now() < deadline);
      return { ok: false, reason: "login_input_lease_timeout" };
    },
    async validate() {
      if (!lease || Date.now() + 500 >= lease.expiresAt) return { ok: false, reason: "login_input_lease_lost" };
      const owner = await allowed();
      if (!owner.ok) return owner;
      const response = await send("validate");
      return response?.ok && Date.now() + 500 < lease.expiresAt
        ? { ok: true } : { ok: false, reason: "login_input_lease_lost" };
    },
    async release() {
      if (!lease) return;
      try { await send("release"); } finally { lease = undefined; }
    }
  };
}

function captureVisibleTabPng(ownerTab) {
  return new Promise((resolve) => {
    if (!chrome.tabs?.captureVisibleTab || !chrome.tabs?.get
      || !Number.isInteger(ownerTab?.id) || !Number.isInteger(ownerTab?.windowId)) {
      resolve({ ok: false, reason: "capture_visible_tab_unavailable" });
      return;
    }
    chrome.tabs.get(ownerTab.id, (before) => {
      if (chrome.runtime.lastError || !before?.active || before.windowId !== ownerTab.windowId) {
        resolve({ ok: false, reason: "capture_tab_not_active" });
        return;
      }
    chrome.tabs.captureVisibleTab(ownerTab.windowId, { format: "png" }, (imageData) => {
      const runtimeError = chrome.runtime.lastError;
      if (runtimeError || !imageData) {
        resolve({
          ok: false,
          reason: "capture_visible_tab_failed",
          detail: String(runtimeError?.message || "empty_image").slice(0, 120)
        });
        return;
      }
      chrome.tabs.get(ownerTab.id, (after) => {
        if (chrome.runtime.lastError || !after?.active || after.windowId !== ownerTab.windowId) {
          resolve({ ok: false, reason: "capture_tab_changed" });
          return;
        }
        resolve({ ok: true, imageData });
      });
    });
    });
  });
}

let offerRotationStorageTail = Promise.resolve();
async function offerRotationBindingCurrent(sender, nonce) {
  const owns = () => Number.isInteger(automationOwnerTabId)
    && sender?.tab?.id === automationOwnerTabId && nonce === automationOwnerNonce;
  if (sender?.id !== chrome.runtime.id || sender.frameId !== 0 || !Number.isInteger(sender.tab?.id)
    || typeof sender.documentId !== "string" || !sender.documentId || typeof nonce !== "string" || !nonce
    || !owns()) return false;
  if (await storageGet(SESSION_KEY) !== nonce || !owns()) return false;
  const frame = await chrome.webNavigation.getFrame({ tabId: sender.tab.id, frameId: 0 });
  return frame?.documentId === sender.documentId && await storageGet(SESSION_KEY) === nonce
    && owns();
}
async function verifyNoiLoginAttempt(sender, payload) {
  const binding = verifiedNoiLoginAttempt;
  if (!binding || !payload || binding.nonce !== payload.nonce || binding.loginAttemptId !== payload.loginAttemptId
    || binding.tabId !== sender?.tab?.id || binding.documentId !== sender?.documentId) return false;
  return await offerRotationBindingCurrent(sender, payload.nonce) && verifiedNoiLoginAttempt === binding;
}
Object.defineProperty(globalThis, "verifyNoiLoginAttempt", { value: verifyNoiLoginAttempt, writable: false });

// Job and tab scoped TOTP boundary survives cross-origin navigation and worker restarts.
// No code, credential, page content or account identifier is stored.
let loginTotpProgressTail = Promise.resolve();
function loginTotpProgressKey(nonce, tabId) {
  return "gla_login_totp_progress_v1:" + nonce + ":" + tabId;
}
async function loginTotpProgress(message, sender) {
  const p = message.payload || {};
  if (!await offerRotationBindingCurrent(sender, p.nonce)) return { ok: false };
  const key = loginTotpProgressKey(p.nonce, sender.tab.id);
  const row = (await chrome.storage.local.get(key))[key];
  if (!await offerRotationBindingCurrent(sender, p.nonce)) return { ok: false };
  if (p.action === "read") {
    return { ok: true, loginUrlAfterTotp: Boolean(row && row.expiresAt > Date.now()
      && row.status === "committed") };
  }
  if (p.action === "prepare") {
    if (typeof p.token !== "string" || !/^[a-f0-9-]{36}$/i.test(p.token)
      || !Number.isFinite(p.expiresAt) || p.expiresAt <= Date.now()) return { ok: false };
    if (row && row.expiresAt > Date.now()
      && row.status === "committed") {
      return { ok: true, token: row.token, prior: true };
    }
    await chrome.storage.local.set({ [key]: {
      token: p.token, documentId: sender.documentId, status: "pending", expiresAt: p.expiresAt
    } });
    return { ok: await offerRotationBindingCurrent(sender, p.nonce), token: p.token, prior: false };
  }
  if (!row || row.token !== p.token || row.documentId !== sender.documentId) return { ok: false };
  if (p.action === "rollback" && row.status === "pending") await chrome.storage.local.remove(key);
  else if (p.action === "commit") await chrome.storage.local.set({ [key]: { ...row, status: "committed" } });
  else return { ok: false };
  return { ok: await offerRotationBindingCurrent(sender, p.nonce) };
}
function queueLoginTotpProgress(message, sender) {
  const operation = loginTotpProgressTail.catch(() => undefined).then(() => loginTotpProgress(message, sender));
  loginTotpProgressTail = operation.then(() => undefined, () => undefined);
  return operation;
}

function queueLoginTotpDispatch(payload, sender, interaction) {
  const operation = loginTotpProgressTail.catch(() => undefined).then(async () => {
    const denied = { ok: false, inputDispatched: false, fallbackAllowed: false };
    if (payload.action !== "click" || payload.loginInteraction !== true
      || !await offerRotationBindingCurrent(sender, payload.nonce)) return denied;
    const key = loginTotpProgressKey(payload.nonce, sender.tab.id);
    const row = (await chrome.storage.local.get(key))[key];
    if (!row || row.token !== payload.loginTotpToken || row.expiresAt <= Date.now()
      || !await offerRotationBindingCurrent(sender, payload.nonce)) return denied;
    const result = await GlaTrustedInput.dispatch(payload, sender, authorizeTrustedInput, undefined, interaction);
    // The initiating document can disappear after the click. Its persisted token
    // and tab/job ownership fence this completion without requiring that document.
    if (result?.ok === true && result.inputDispatched !== false
      && automationOwnerTabId === sender.tab.id && automationOwnerNonce === payload.nonce
      && await storageGet(SESSION_KEY) === payload.nonce) {
      const current = (await chrome.storage.local.get(key))[key];
      if (current?.token === row.token) {
        await chrome.storage.local.set({ [key]: { ...current, status: "committed" } });
      }
    } else if (result?.inputDispatched === false && row.status === "pending") {
      await chrome.storage.local.remove(key);
    }
    return result;
  });
  loginTotpProgressTail = operation.then(() => undefined, () => undefined);
  return operation;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.source !== GLA_SOURCE) return false;

  if (message.type === "gla_chatgpt_login_totp_progress") {
    void queueLoginTotpProgress(message, sender).then(sendResponse, () => sendResponse({ ok: false }));
    return true;
  }
  if (message.type === "gla_verified_handoff") {
    (async () => {
      const p = message.payload;
      const binding = (await chrome.storage.local.get(AUTO_CREATE_BINDING_KEY))[AUTO_CREATE_BINDING_KEY];
      if (!binding || binding.jobId !== p.nonce || !await verifyNoiLoginAttempt(sender, p)) return { ok: false };
      const owner = { jobId: binding.jobId, profileId: binding.profileId, tabId: sender.tab.id,
        documentId: sender.documentId, loginAttemptId: p.loginAttemptId, requestId: p.requestId, expiresAt: p.expiresAt };
      const send = queryOnly => chrome.runtime.sendMessage(SAF_EXTENSION_ID, { action: "SAF_VERIFIED_HANDOFF", owner, queryOnly });
      const receipt = await send(false).catch(() => send(true));
      if (!receipt?.ok || !["created", "same_run"].includes(receipt.code) || !receipt.runId ||
          JSON.stringify(receipt.owner) !== JSON.stringify(owner) || !await verifyNoiLoginAttempt(sender, p)
          || Date.now() >= owner.expiresAt) return { ok: false };
      return { ok: true, requestId: p.requestId, runId: receipt.runId, code: receipt.code };
    })().then(sendResponse, () => sendResponse({ ok: false }));
    return true;
  }

  if (message.type === "gla_chatgpt_trusted_input") {
    (async () => {
      if (await storageGet(SESSION_TRANSPORT_KEY) === "dom") {
        const result = { ok: false, reason: "gpm4_dom_transport", fallbackAllowed: true, inputDispatched: false };
        GlaTrustedInput?.logTransport?.(message.payload, result);
        return result;
      }
      if (message.payload?.publicBootstrap === true && GlaTrustedInput?.capabilities?.publicBootstrapFocus !== true) {
        return { ok: false, reason: "public_bootstrap_focus_unavailable", fallbackAllowed: false, inputDispatched: false };
      }
      if (message.payload?.loginInteraction === true && message.payload?.action === "click" && GlaTrustedInput?.capabilities?.sharedClickLease !== true) {
        return { ok: false, reason: "login_input_lease_unavailable", inputDispatched: false, fallbackAllowed: false };
      }
      const interaction = message.payload?.loginInteraction === true && message.payload?.action === "click"
        ? createLoginInputInteraction(message.payload, sender) : undefined;
      if (message.payload?.loginTotpToken) return queueLoginTotpDispatch(message.payload, sender, interaction);
      return GlaTrustedInput.dispatch(message.payload, sender, authorizeTrustedInput, undefined, interaction);
    })()
      .then(sendResponse)
      .catch(() => sendResponse({ ok: false, reason: "trusted_input_failed", fallbackAllowed: false, inputDispatched: true }));
    return true;
  }

  if (message.type === "gla_chatgpt_ping") {
    sendResponse({ ok: true, workerBuild: "20261008-login-pointer", trustedInputBuild: GlaTrustedInput?.build, sharedClickLease: GlaTrustedInput?.capabilities?.sharedClickLease === true, bootstrapTabReady: GlaTrustedInput?.capabilities?.bootstrapTabReady === true, clickFocus: GlaTrustedInput?.capabilities?.clickFocus === true, publicBootstrapFocus: GlaTrustedInput?.capabilities?.publicBootstrapFocus === true,
      crashGuardBuild: "20261012-live-page-scope",
      pointerSupported: typeof GlaTrustedInput?.capturePublicLoginShell === "function" });
    return true;
  }
  if (message.type === "gla_chatgpt_capture_visible_tab") {
    (async () => {
      try {
        const pageScope = await authorizeHelperPage(sender, message.payload?.notes === "login_stall_public_shell");
        if (!pageScope.ok) {
          sendResponse(pageScope);
          return;
        }
        const ownership = authorizeAutomationTab(message, sender);
        if (!ownership.ok) {
          sendResponse(ownership);
          return;
        }
        if (await storageGet(SESSION_TRANSPORT_KEY) === "dom") {
          sendResponse({ ok: false, reason: "gpm4_dom_transport" });
          return;
        }
        const captured = message.payload?.notes === "login_stall_public_shell"
          ? await GlaTrustedInput.capturePublicLoginShell(message.payload, sender, authorizeTrustedInput)
          : await captureVisibleTabPng(sender.tab);
        if (!captured.ok) {
          sendResponse(captured);
          return;
        }
        const result = await postBridgeWithFallback("/claim-screenshot", {
          ...(message.payload || {}),
          imageData: captured.imageData || `data:image/png;base64,${captured.screenshotBase64}`
        });
        sendResponse(result);
      } catch {
        sendResponse({ ok: false, reason: "capture_visible_tab_error" });
      }
    })();
    return true;
  }
  // Rotation counters belong to the current login job, never the nonce key.
  if (["gla_chatgpt_offer_rotation_get", "gla_chatgpt_offer_rotation_set", "gla_chatgpt_offer_rotation_remove"].includes(message.type)) {
    const operation = offerRotationStorageTail.catch(() => undefined).then(async () => {
      const nonce = message.payload?.nonce;
      const current = () => offerRotationBindingCurrent(sender, nonce);
      if (!await current()) return { ok: false, reason: "stale_rotation_binding" };
      // Each job has its own storage address. Even a write completing after
      // navigation cannot overwrite the next job's counter.
      const key = `gla_noi_offer_rotation_count_v1:${nonce}`;
      if (message.type === "gla_chatgpt_offer_rotation_remove") {
        // The receipt lane owns the monotonic counter. A cached document may
        // request removal but must never reset the applied-effect budget.
        return { ok: true };
      }
      if (message.type === "gla_chatgpt_offer_rotation_set") {
        const count = message.payload?.count;
        if (!Number.isInteger(count) || count < 0 || count > 4) return { ok: false, reason: "invalid_rotation_count" };
        const row = (await chrome.storage.local.get(key))[key];
        if (!await current()) return { ok: false, reason: "stale_rotation_binding" };
        return row?.nonce === nonce && row.count === count ? { ok: true }
          : { ok: false, reason: "rotation_counter_receipt_owned" };
      }
      let row = (await chrome.storage.local.get(key))[key];
      if (!await current()) return { ok: false, reason: "stale_rotation_binding" };
      if (row === undefined) {
        const legacy = (await chrome.storage.session.get("gla_noi_offer_rotation_count_v1"))["gla_noi_offer_rotation_count_v1"];
        if (!await current()) return { ok: false, reason: "stale_rotation_binding" };
        if (legacy !== undefined) {
          if (!legacy || typeof legacy !== "object" || legacy.nonce !== nonce
            || !Number.isInteger(legacy.count) || legacy.count < 0 || legacy.count > 5) {
            return { ok: false, reason: "rotation_legacy_state_unconfirmed" };
          }
          row = { nonce, count: legacy.count };
          // This per-nonce write cannot reset another job, even if ownership
          // changes while storage completes. Keep legacy evidence intact.
          await chrome.storage.local.set({ [key]: row });
        }
      }
      if (!await current()) return { ok: false, reason: "stale_rotation_binding" };
      if (row === undefined) return { ok: true, count: 0 };
      if (row?.nonce !== nonce || !Number.isInteger(row.count) || row.count < 0 || row.count > 5) {
        return { ok: false, reason: "rotation_counter_unconfirmed" };
      }
      return { ok: true, count: row.count };
    });
    offerRotationStorageTail = operation.then(() => undefined, () => undefined);
    void operation.then(sendResponse, () => sendResponse({ ok: false, reason: "rotation_storage_failed" }));
    return true;
  }
  if (message.type === "gla_chatgpt_nonce_set") {
    storageSet(SESSION_KEY, typeof message.payload?.nonce === "string" ? message.payload.nonce : "")
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false, reason: "nonce_set_failed" }));
    return true;
  }
  if (message.type === "gla_chatgpt_nonce_get") {
    storageGet(SESSION_KEY)
      .then((nonce) => sendResponse({ ok: true, nonce: typeof nonce === "string" ? nonce : "" }))
      .catch(() => sendResponse({ ok: true, nonce: memoryNonce }));
    return true;
  }
  if (message.type === "gla_chatgpt_nonce_remove") {
    if (!ownerAllowsStorageMutation(sender)) {
      sendResponse({ ok: false, reason: "tab_not_owner" });
      return true;
    }
    storageRemove(SESSION_KEY)
      .then(() => {
        clearAutomationOwner();
        sendResponse({ ok: true });
      })
      .catch(() => sendResponse({ ok: false, reason: "nonce_remove_failed" }));
    return true;
  }
  if (message.type === "gla_chatgpt_port_set") {
    storageSet(SESSION_PORT_KEY, normalizeBridgePort(message.payload?.port))
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false, reason: "port_set_failed" }));
    return true;
  }
  if (message.type === "gla_chatgpt_port_get") {
    storageGet(SESSION_PORT_KEY)
      .then((port) => sendResponse({ ok: true, port: normalizeBridgePort(port) }))
      .catch(() => sendResponse({ ok: true, port: memoryPort }));
    return true;
  }
  if (message.type === "gla_chatgpt_port_remove") {
    storageRemove(SESSION_PORT_KEY)
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false, reason: "port_remove_failed" }));
    return true;
  }
  if (message.type === "gla_chatgpt_phase_set") {
    if (!ownerAllowsStorageMutation(sender)) {
      sendResponse({ ok: false, reason: "tab_not_owner" });
      return true;
    }
    storageSet(SESSION_PHASE_KEY, typeof message.payload?.phase === "string" ? message.payload.phase : "")
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false, reason: "phase_set_failed" }));
    return true;
  }
  if (message.type === "gla_chatgpt_phase_get") {
    storageGet(SESSION_PHASE_KEY)
      .then((phase) => sendResponse({ ok: true, phase: typeof phase === "string" ? phase : "" }))
      .catch(() => sendResponse({ ok: true, phase: memoryPhase }));
    return true;
  }
  if (message.type === "gla_chatgpt_phase_remove") {
    if (!ownerAllowsStorageMutation(sender)) {
      sendResponse({ ok: false, reason: "tab_not_owner" });
      return true;
    }
    storageRemove(SESSION_PHASE_KEY)
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false, reason: "phase_remove_failed" }));
    return true;
  }
  if (message.type === "gla_chatgpt_registration_action_set") {
    if (!ownerAllowsStorageMutation(sender)) {
      sendResponse({ ok: false, reason: "tab_not_owner" });
      return true;
    }
    const action = normalizeRegistrationAction(message.payload?.action);
    if (!action) {
      sendResponse({ ok: false, reason: "invalid_registration_action" });
      return true;
    }
    storageSet(SESSION_REGISTRATION_ACTION_KEY, action)
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false, reason: "registration_action_set_failed" }));
    return true;
  }
  if (message.type === "gla_chatgpt_registration_action_get") {
    storageGet(SESSION_REGISTRATION_ACTION_KEY)
      .then((action) => sendResponse({ ok: true, action: normalizeRegistrationAction(action) }))
      .catch(() => sendResponse({ ok: true, action: memoryRegistrationAction }));
    return true;
  }
  if (message.type === "gla_chatgpt_registration_action_remove") {
    if (!ownerAllowsStorageMutation(sender)) {
      sendResponse({ ok: false, reason: "tab_not_owner" });
      return true;
    }
    storageRemove(SESSION_REGISTRATION_ACTION_KEY)
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false, reason: "registration_action_remove_failed" }));
    return true;
  }
  if (message.type === "gla_chatgpt_transport_set") {
    storageSet(SESSION_TRANSPORT_KEY, message.payload?.transport === "dom" ? "dom" : "browser")
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false, reason: "transport_set_failed" }));
    return true;
  }
  if (message.type === "gla_chatgpt_transport_get") {
    storageGet(SESSION_TRANSPORT_KEY)
      .then((transport) => sendResponse({ ok: true, transport: transport === "dom" ? "dom" : "browser" }))
      .catch(() => sendResponse({ ok: true, transport: memoryTransport }));
    return true;
  }
  if (message.type === "gla_chatgpt_transport_remove") {
    storageRemove(SESSION_TRANSPORT_KEY)
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false, reason: "transport_remove_failed" }));
    return true;
  }
  const routeByType = {
    gla_chatgpt_extension_event: "/extension-event",
    gla_chatgpt_credential_request: "/credential-request",
    gla_chatgpt_registration_birthdate_input: "/registration-birthdate-input",
    gla_chatgpt_registration_window_activation: "/registration-window-activation",
    gla_chatgpt_totp_request: "/totp-request",
    gla_chatgpt_mfa_enrollment: "/mfa-enrollment",
    gla_chatgpt_mfa_enrollment_complete: "/mfa-enrollment-complete",
    gla_chatgpt_login_result: "/login-result"
  };
  const route = routeByType[message.type];
  if (!route) return false;
  const allowPresenceTransfer = message.type === "gla_chatgpt_extension_event"
    && ["presence", "presence_no_nonce"].includes(String(message.payload?.type || ""));
  const ownership = authorizeAutomationTab(message, sender, allowPresenceTransfer);
  if (!ownership.ok) {
    sendResponse(ownership);
    return true;
  }
  const noiPresence = message.type === "gla_chatgpt_extension_event" && message.payload?.type === "presence";
  const presenceRevision = noiPresence ? ++noiPresenceRevision : 0;

  (async () => {
    const interaction = message.type === "gla_chatgpt_registration_window_activation" && message.payload?.loginInteraction === true
      ? createLoginInputInteraction(message.payload, sender) : undefined;
    let acquired = false;
    try {
      if (interaction) {
        const lease = await interaction.acquire();
        if (!lease.ok) { sendResponse(lease); return; }
        acquired = true;
        const valid = await interaction.validate();
        if (!valid.ok) { sendResponse(valid); return; }
      }
      const result = await postBridgeWithFallback(route, message.payload || {});
      if (noiPresence && result?.ok === true && result.terminal !== true && result.mode === "login") {
        const progress = await queueLoginTotpProgress({
          payload: { nonce: message.payload.nonce, action: "read" }
        }, sender).catch(() => ({ ok: false }));
        result.loginUrlAfterTotp = progress.ok === true && progress.loginUrlAfterTotp === true;
      }

      if (noiPresence && presenceRevision === noiPresenceRevision) {
        const payload = message.payload;
        if (result?.ok === true && result.terminal !== true && result.mode === "login"
          && result.autoCreateOfferGate === true && typeof payload.loginAttemptId === "string"
          && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(payload.loginAttemptId)
          && await offerRotationBindingCurrent(sender, payload.nonce) && presenceRevision === noiPresenceRevision) {
          verifiedNoiLoginAttempt = { nonce: payload.nonce, loginAttemptId: payload.loginAttemptId,
            tabId: sender.tab.id, documentId: sender.documentId };
        } else if (presenceRevision === noiPresenceRevision) verifiedNoiLoginAttempt = null;
      }
      if (message.type === "gla_chatgpt_extension_event"
        && message.payload?.type === "presence" && result?.ok
        && result.mode === "login" && result.autoCreateOfferGate === true) {
        const binding = await ensureAutoCreateAccountBinding(result.autoCreateAccountBinding, message.payload.nonce);
        if (!binding.ok) { sendResponse(binding); return; }
        // The page-facing content script needs the login state, not the email.
        delete result.autoCreateAccountBinding;
      }
      const deadlineKey = result?.mode === "registration" ? LOCAL_REGISTRATION_DEADLINE_KEY : LOCAL_LOGIN_DEADLINE_KEY;
      const expiresAt = result?.mode === "registration" ? result.registrationExpiresAt : result?.loginExpiresAt;
      if (
        message.type === "gla_chatgpt_extension_event"
        && message.payload?.type === "presence"
        && result?.ok && ["login", "registration"].includes(result.mode)
        && Number.isFinite(expiresAt) && expiresAt > Date.now()
        && message.payload.nonce === await storageGet(SESSION_KEY)
      ) {
        // Only a live job acknowledged by the local bridge can extend storage.
        // Store no credentials, and do not refresh this absolute deadline on
        // navigation, phase changes, or browser restarts.
        await chrome.storage?.local?.set?.({
          [deadlineKey]: expiresAt,
          [LOCAL_EXPIRES_KEY]: expiresAt
        });
      }
      if (
        message.type === "gla_chatgpt_registration_window_activation"
        && result?.ok
        && result?.status === "activated"
      ) {
        if (interaction) {
          const valid = await interaction.validate();
          if (!valid.ok) { sendResponse(valid); return; }
        }
        const tabActivation = await activateSenderTab(sender);
        if (!tabActivation.ok) {
          sendResponse(tabActivation);
          return;
        }
        sendResponse({ ...result, tabActivated: true });
        return;
      }
      sendResponse(result);
    } catch {
      sendResponse({ ok: false, reason: "bridge_unreachable" });
    } finally {
      if (acquired) await interaction.release().catch(() => {});
    }
  })();
  return true;
});
