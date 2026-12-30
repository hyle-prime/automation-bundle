// SDK lifecycle is owned by this service worker, independently of any popup.
importScripts("noi-integration.js");
if (!globalThis.__noiProxy && /^[a-p]{32}$/.test(chrome.runtime.id || "")) {
  globalThis.__noiProxy = NoiProxyIntegration.installNoiIntegration({
    chromeApi: chrome,
    namespace: "gla-noi",
    paidRequestsEnabled: false
  });
}
