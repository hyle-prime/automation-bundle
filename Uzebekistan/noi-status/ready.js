// Free readiness only. A v1 reply or a different route never grants access.
(() => {
  "use strict";
  const id = "oeiofggfobphplhofdknonobekddbpgm";
  const target = "oelcilnmihgpeihnmngcabdaolmcfdpj";
  const page = "chrome-extension://" + id + "/noi-status/index.html";
  const exact = (r, keys) => Boolean(r) && typeof r === "object" && !Array.isArray(r) &&
    Object.keys(r).length === keys.length && keys.every(k => Object.hasOwn(r, k));
  function eligible() {
    return chrome?.runtime?.id === id && chrome?.extension?.inIncognitoContext === false &&
      location.href === page && document.URL === page &&
      typeof chrome.runtime.sendMessage === "function" && typeof crypto?.randomUUID === "function";
  }
  async function checkNoiReady() {
    if (!eligible()) return "unavailable";
    const requestId = crypto.randomUUID();
    const type = "noi.dual.ready";
    let timer;
    try {
      const r = await Promise.race([
        chrome.runtime.sendMessage(target, {v:2, type, requestId}),
        new Promise(resolve => { timer = setTimeout(resolve, 6_000); })
      ]);
      if (!eligible() || !exact(r, ["v","type","requestId","mode","native","rank"]) ||
          r.v !== 2 || r.type !== type || r.requestId !== requestId || r.mode !== "NO_SPEND" ||
          !["RECENT","UNCONFIRMED"].includes(r.native) || !["ALLOWED","NOT_ALLOWED"].includes(r.rank))
        return "unconfirmed";
      if (r.native !== "RECENT") return "appNotReady";
      return r.rank === "ALLOWED" ? "ready" : "locked";
    } catch {
      return "unconfirmed";
    } finally {
      clearTimeout(timer);
    }
  }
  Object.defineProperty(globalThis, "checkNoiReady", {value: checkNoiReady});
})();
