// Profile-local Nối rotation lane. It is limited to the authenticated login
// tab and never accepts a proxy endpoint from the page.
(() => {
  "use strict";
  const SOURCE = "gla_chatgpt_helper";
  const SESSION_NONCE = "gla_chatgpt_helper_nonce";
  const SESSION_PORT = "gla_chatgpt_helper_port";
  const RECEIPT_KEY = "gla_noi_rotation_pending_v1";
  let tail = Promise.resolve();
  const unknown = () => ({ ok: false, code: "UNKNOWN", acceptance: "UNKNOWN" });
  const requestId = value => typeof value === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || message.source !== SOURCE || !["gla_noi_request_proxy", "gla_noi_ack_proxy", "gla_noi_rotation_receipt"].includes(message.type)) return false;
    const payload = message.payload;
    if (!sender?.tab || sender.frameId !== 0 || !payload || typeof payload.nonce !== "string"
      || typeof payload.loginAttemptId !== "string" || (message.type !== "gla_noi_rotation_receipt" && !requestId(payload.requestId))) {
      sendResponse({ ok: false, code: "INVALID_INPUT", acceptance: "NOT_SENT" });
      return false;
    }
    const task = async () => {
      const scopeKey = "gla_noi_scope:" + payload.nonce;
      let scope;
      const current = async () => {
        if (typeof globalThis.verifyNoiLoginAttempt !== "function"
          || !await globalThis.verifyNoiLoginAttempt(sender, { nonce: payload.nonce, loginAttemptId: payload.loginAttemptId })) return false;
        if (sender.id !== chrome.runtime.id || !sender.documentId || !chrome.webNavigation?.getFrame) return false;
        const frame = await chrome.webNavigation.getFrame({ tabId: sender.tab.id, frameId: 0 });
        if (frame?.documentId !== sender.documentId) return false;
        const stored = await chrome.storage.session.get([SESSION_NONCE, SESSION_PORT, scopeKey]);
        return (!scope || stored[scopeKey] === scope) && stored[SESSION_NONCE] === payload.nonce && stored[SESSION_PORT] === payload.bridgePort;
      };
      const stored = await chrome.storage.session.get([SESSION_NONCE, SESSION_PORT, scopeKey]);
      if (stored[SESSION_NONCE] !== payload.nonce || stored[SESSION_PORT] !== payload.bridgePort || !await current()) {
        return { ok: false, code: "STALE_SESSION", acceptance: "NOT_SENT" };
      }
      const api = globalThis.NoiProxy;
      if (!api?.requestProxy || !api.getRequestStatus) return { ok: false, code: "APP_NOT_READY", acceptance: "NOT_SENT" };
      const all = (await chrome.storage.local.get(RECEIPT_KEY))[RECEIPT_KEY] || {};
      if (!all || typeof all !== "object" || Array.isArray(all)) return unknown();
      const prior = all[payload.nonce];
      scope = stored[scopeKey];
      // Session proof disappears on browser shutdown. Never reconstruct it from local.
      if (prior && (!scope || prior.scope !== scope || prior.port !== payload.bridgePort
        || (prior.sourceDocumentId === sender.documentId && prior.attempt !== payload.loginAttemptId))) return unknown();
      const completed = prior?.completed ?? [];
      if (!Array.isArray(completed) || !completed.every(requestId)) return unknown();
      if (completed.includes(payload.requestId) && prior.requestId !== payload.requestId) return unknown();
      const counterKey = `gla_noi_offer_rotation_count_v1:${payload.nonce}`;
      const counter = (await chrome.storage.local.get(counterKey))[counterKey];
      if (counter === undefined) {
        const legacy = await chrome.storage.session.get([counterKey, "gla_noi_offer_rotation_count_v1"]);
        const old = legacy[counterKey] ?? legacy.gla_noi_offer_rotation_count_v1;
        if (old !== undefined && (typeof old !== "object" || !old || !old.nonce || old.nonce === payload.nonce)) return unknown();
      }
      const count = counter?.nonce === payload.nonce ? counter.count : 0;
      if (!await current()) return unknown();
      const validApplied = row => row?.currentVerified === true && row.code === "APPLIED" && row.counted === true
        && row.acceptance === "ACCEPTED" && row.sourceTabId === sender.tab.id
        && Number.isInteger(row.count) && row.count >= 1 && row.count <= 4
        && Number.isInteger(count) && count >= row.count && count <= 4;
      const appliedReceipt = row => ({ ok: true, code: "APPLIED", acceptance: "ACCEPTED",
        receiptRequestId: row.requestId, counterCommitted: true,
        receiptNeedsAcknowledgement: !row.consumed && typeof row.sourceDocumentId === "string"
          && row.sourceDocumentId !== sender.documentId });
      if (Object.entries(all).some(([nonce, row]) => nonce !== payload.nonce && row && !row.consumed && row.acceptance !== "NOT_SENT")) return unknown();
      if (!await current()) return { ok: false, code: "STALE_SESSION", acceptance: "NOT_SENT" };
      if (message.type === "gla_noi_rotation_receipt") {
        if (!prior || prior.acceptance === "NOT_SENT") return { ok: true, code: "NONE" };
        if (prior.code === "APPLIED") {
          if (!validApplied(prior)) return unknown();
          return prior.consumed ? { ok: true, code: "NONE" } : appliedReceipt(prior);
        }
        // An unresolved receipt is reconciled only by status. A query must
        // never fall through to a fresh request, including malformed records.
        if (prior.consumed || prior.sourceTabId !== sender.tab.id || !requestId(prior.requestId)
          || !["PREPARED", "UNKNOWN", "PENDING", "SESSION_ENDED", "UNKNOWN_EXPIRED", "NOT_FOUND"].includes(prior.code)
          || !["UNKNOWN", "ACCEPTED"].includes(prior.acceptance)) return unknown();
      }
      if (message.type === "gla_noi_ack_proxy") {
        if (!validApplied(prior) || prior.requestId !== payload.requestId
          || typeof prior.sourceDocumentId !== "string"
          || prior.sourceDocumentId === sender.documentId) return unknown();
        if (prior.consumed) return prior.ackDocumentId === sender.documentId
          ? { ok: true, code: "ACKNOWLEDGED" } : unknown();
        if (!await current()) return unknown();
        all[payload.nonce] = { ...prior, consumed: true, ackDocumentId: sender.documentId };
        await chrome.storage.local.set({ [RECEIPT_KEY]: all });
        return await current() ? { ok: true, code: "ACKNOWLEDGED" } : unknown();
      }
      if (prior?.code === "APPLIED") {
        if (!validApplied(prior)) return unknown();
        if (!prior.consumed) return appliedReceipt(prior);
        if (prior.requestId === payload.requestId) return unknown();
      }
      if (prior && !prior.consumed && prior.sourceTabId !== sender.tab.id) return unknown();
      if (!Number.isInteger(count) || count < 0 || count >= 4) return { ok: false, code: "SESSION_LIMIT", acceptance: "NOT_SENT" };
      const pending = prior && !prior.consumed && prior.acceptance !== "NOT_SENT";
      const id = pending ? prior.requestId : payload.requestId;
      if (!requestId(id)) return unknown();
      if (!pending) {
        // Commit uncertainty before dispatch. A restart in this gap isolates
        // this request rather than issuing it again.
        if (!scope) {
          scope = crypto.randomUUID();
          await chrome.storage.session.set({ [scopeKey]: scope });
          if (!await current()) return unknown();
        }
        all[payload.nonce] = { scope, completed, port: payload.bridgePort, attempt: payload.loginAttemptId,
          requestId: id, acceptance: "UNKNOWN", code: "PREPARED", sourceDocumentId: sender.documentId, sourceTabId: sender.tab.id };
        await chrome.storage.local.set({ [RECEIPT_KEY]: all });
      }
      if (!await current()) return unknown();
      let readingStatus = !!pending;
      let result = pending ? await api.getRequestStatus(id)
        : await api.requestProxy({ region: "TH", protocol: "socks5", requestId: id });
      // Return promptly so the content script can recheck ownership and its
      // deadline between read-only status requests for this same UUID.
      for (let poll = 0; poll < 1 && result?.code === "PENDING"; poll += 1) {
        await new Promise(resolve => setTimeout(resolve, 1000));
        if (!await current()) return unknown();
        readingStatus = true;
        result = await api.getRequestStatus(id);
      }
      if (!await current()) return unknown();
      if (result && result.requestId === id && typeof result.code === "string"
        && typeof result.acceptance === "string" && typeof result.ok === "boolean"
        && ["NOT_SENT", "ACCEPTED", "UNKNOWN", "REFUSED"].includes(result.acceptance)) {
        const applied = result.ok === true && result.code === "APPLIED" && result.acceptance === "ACCEPTED";
        if (result.code === "APPLIED" && !applied) return unknown();
        // A missing status cannot prove the original dispatch was never sent.
        if (readingStatus && result.acceptance === "NOT_SENT") return unknown();
        const currentVerified = result.historical === undefined || result.historical === false;
        all[payload.nonce] = { ...all[payload.nonce], currentVerified, requestId: id, code: result.code, acceptance: result.acceptance,
          sourceDocumentId: pending ? prior.sourceDocumentId : sender.documentId,
          sourceTabId: pending ? prior.sourceTabId : sender.tab.id };
        if (applied) Object.assign(all[payload.nonce], { counted: true, count: count + 1, completed: [...completed, id] });
        await chrome.storage.local.set({ [RECEIPT_KEY]: all,
          ...(applied ? { [counterKey]: { nonce: payload.nonce, count: count + 1 } } : {}) });
        if (!currentVerified || (message.type === "gla_noi_rotation_receipt" && !applied)) return unknown();
        return await current() ? { ...result, receiptRequestId: id,
          ...(applied ? { counterCommitted: true, receiptNeedsAcknowledgement:
            all[payload.nonce].sourceDocumentId !== sender.documentId } : {}) } : unknown();
      }
      return unknown();
    };
    const result = tail.catch(() => undefined).then(task);
    tail = result.then(() => undefined, () => undefined);
    void result.then(sendResponse, () => sendResponse(unknown()));
    return true;
  });
})();
