"use strict";
const electron = require("electron");
const channels = {
  discover: "discover",
  "dry-run": "dry-run",
  "apply-defaults": "apply-defaults",
  "quick-create": "quick-create",
  "retry-gpm-login": "retry-gpm-login",
  "register-chatgpt": "register-chatgpt",
  "create-profiles": "create-profiles",
  "edit-profiles": "edit-profiles",
  "bulk-edit": "bulk-edit",
  "remove-extension": "remove-extension"
};
const api = {
  startAutoCreate: (request, target) => electron.ipcRenderer.invoke("auto-create:start", request, target, "start"),
  resumeAutoCreate: (target) => electron.ipcRenderer.invoke("auto-create:start", void 0, target, "resume"),
  pauseAutoCreate: (target) => electron.ipcRenderer.invoke("auto-create:pause", target),
  stopAutoCreate: (target) => electron.ipcRenderer.invoke("auto-create:stop", target),
  getAutoCreateSuccessCount: () => electron.ipcRenderer.invoke("auto-create:success-count"),
  getAutoCreateStatus: () => electron.ipcRenderer.invoke("auto-create:status"),
  onAutoCreateSnapshot: (listener) => {
    const handler = (_event, snapshot) => listener(snapshot);
    electron.ipcRenderer.on("auto-create:snapshot", handler);
    return () => electron.ipcRenderer.removeListener("auto-create:snapshot", handler);
  },
  studentPreview: (path) => electron.ipcRenderer.invoke("student:preview", path),
  studentSaveOAuth: (input) => electron.ipcRenderer.invoke("student:oauth-save", input),
  studentImportOAuth: () => electron.ipcRenderer.invoke("student:oauth-import"),
  studentSetup: () => electron.ipcRenderer.invoke("student:setup"),
  studentConfigure: (input) => electron.ipcRenderer.invoke("student:configure", input),
  studentOutlookCheck: (email) => electron.ipcRenderer.invoke("student:outlook-check", email),
  studentStatus: () => electron.ipcRenderer.invoke("student:status"),
  studentStop: () => electron.ipcRenderer.invoke("student:stop"),
  getSettings: () => electron.ipcRenderer.invoke("settings:get"),
  saveSettings: (settings) => electron.ipcRenderer.invoke("settings:save", settings),
  testNovProxy: (settings) => electron.ipcRenderer.invoke("novproxy:test-api", settings),
  testCliproxy: (settings) => electron.ipcRenderer.invoke("cliproxy:test-api", settings),
  testGpm: (settings) => electron.ipcRenderer.invoke("gpm:test-api", settings),
  extractProxies: (request) => electron.ipcRenderer.invoke("proxy:extract", request),
  rankCliproxy: (request) => electron.ipcRenderer.invoke("proxy:rank-whitelist", request),
  noiBridgeStatus: () => electron.ipcRenderer.invoke("noi:latency-status"),
  noiBridgeEnable: () => electron.ipcRenderer.invoke("noi:latency-enable"),
  noiBridgeStart: (id) => electron.ipcRenderer.invoke("noi:latency-start", id),
  noiBridgeApprove: (id, fingerprint) => electron.ipcRenderer.invoke("noi:latency-approve", id, fingerprint),
  noiBridgeStop: () => electron.ipcRenderer.invoke("noi:latency-stop"),
  onCliproxyProgress: (listener) => {
    const handler = (_event, snapshot) => listener(snapshot);
    electron.ipcRenderer.on("proxy:rank-whitelist-progress", handler);
    return () => electron.ipcRenderer.removeListener("proxy:rank-whitelist-progress", handler);
  },
  copyProxyText: (value) => electron.ipcRenderer.invoke("proxy:copy", value),
  selectConfig: () => electron.ipcRenderer.invoke("config:select"),
  loadConfig: (path) => electron.ipcRenderer.invoke("config:load", path),
  validateConfig: (path) => electron.ipcRenderer.invoke("config:validate", path),
  runJob: (request) => electron.ipcRenderer.invoke(channels[request.command], request),
  stopJob: () => electron.ipcRenderer.invoke("stop-job"),
  openScreenshot: (path, mode = "preview") => electron.ipcRenderer.invoke("open-screenshot", path, mode),
  exportReport: (request) => electron.ipcRenderer.invoke("export-report", request),
  scanWindows: (options) => electron.ipcRenderer.invoke("window-arranger:scan", options),
  arrangeWindows: (options) => electron.ipcRenderer.invoke("window-arranger:arrange", options),
  autoArrangeWindows: (options) => electron.ipcRenderer.invoke("window-arranger:auto-arrange", options),
  getAutoArrangeStatus: () => electron.ipcRenderer.invoke("window-arranger:auto-status"),
  setAutoArrangeEnabled: (enabled) => electron.ipcRenderer.invoke("window-arranger:auto-set-enabled", enabled),
  openWindowArranger: () => electron.ipcRenderer.invoke("window-arranger:open"),
  getRunningProfiles: () => electron.ipcRenderer.invoke("dashboard:running-profiles"),
  rotateProxy: (request) => electron.ipcRenderer.invoke("dashboard:rotate-proxy", request),
  getFingerprintRegistry: () => electron.ipcRenderer.invoke("fingerprint:get-registry"),
  inspectRegistrationProfile: (profileName) => electron.ipcRenderer.invoke("registration:profile", profileName),
  listRegistrationProfiles: () => electron.ipcRenderer.invoke("registration:profiles"),
  listOtpGmailServices: () => electron.ipcRenderer.invoke("registration:services"),
  listRegistrationEmailServices: (provider) => electron.ipcRenderer.invoke("registration:email-services", provider),
  measureFingerprint: (request) => electron.ipcRenderer.invoke("fingerprint:measure", request),
  getPathForFile: (file) => electron.webUtils.getPathForFile(file),
  onJobEvent: (listener) => {
    const handler = (_event, payload) => listener(payload);
    electron.ipcRenderer.on("job:event", handler);
    return () => electron.ipcRenderer.removeListener("job:event", handler);
  }
};
electron.contextBridge.exposeInMainWorld("gologin", api);
