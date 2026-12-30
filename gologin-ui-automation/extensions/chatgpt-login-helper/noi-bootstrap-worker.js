(() => {
  "use strict";
  const LEGACY_HOST = "com.gla_chatgpt_login_bridge";
  const COMPANION_HOST = "com.gla_chatgpt_login_bridge_autocreate";
  const HELPER_VERSION = "v0.1.211 build 20261221-windows-readiness";
  function readinessFields(diagnostic) {
    const reportDiagnostic = {};
    if (diagnostic && typeof diagnostic === "object") {
      for (const [key, allowed] of Object.entries({
        readinessState: ["READY", "CHECKING", "WAIT_WINDOWS", "WAIT_PAIRING", "WAIT_PERMISSION", "REVOKED", "MISSING_NOI", "UNCONFIRMED", "EXPIRED", "UNAVAILABLE"],
        probeIssue: ["receiver_missing", "probe_timeout", "bad_reply", "transport_error"],
        probeNative: ["RECENT", "UNCONFIRMED"], probeRank: ["ALLOWED", "NOT_ALLOWED"],
        probeTrigger: ["startup", "installed", "alarm", "worker-wake"]
      })) if (allowed.includes(diagnostic[key])) reportDiagnostic[key] = diagnostic[key];
      for (const key of ["probeAgeMs", "nextProbeInMs", "probeFailures"]) {
        if (Number.isSafeInteger(diagnostic[key]) && diagnostic[key] >= 0 && diagnostic[key] <= (key === "probeFailures" ? 4 : 3600000)) reportDiagnostic[key] = diagnostic[key];
      }
    }
    return reportDiagnostic;
  }
  function validGrant(value, statusOnly) {
    const keys = statusOnly ? ["requestId", "profileId"] : ["requestId", "profileId", "region", "protocol"];
    if (!statusOnly && value?.dispatchId !== undefined) keys.push("dispatchId");
    return value && typeof value === "object" && !Array.isArray(value) &&
      Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)) &&
      typeof value.requestId === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value.requestId) &&
      typeof value.profileId === "string" && /^[a-f0-9]{24}$/.test(value.profileId) &&
      (statusOnly || (value.region === "TH" && value.protocol === "socks5"));
  }
  function safeResult(value, requestId) {
    const unknown = { requestId, code: "UNKNOWN", acceptance: "UNKNOWN", ok: false };
    if (!value) return { ...unknown, receiptIssue: "empty_reply" };
    if (value.requestId !== requestId) return { ...unknown, receiptIssue: "wrong_request" };
    if (value.historical !== undefined && value.historical !== false) return { ...unknown, receiptIssue: "historical_reply" };
    const acceptance = ["ACCEPTED", "UNKNOWN", "NOT_SENT", "REFUSED"].includes(value.acceptance) ? value.acceptance : "UNKNOWN";
    const known = ["APPLIED", "PENDING", "FAILED", "CANCELED", "UNKNOWN", "APP_NOT_READY", "BUSY", "NOT_PAIRED", "UNAVAILABLE"];
    const code = known.includes(value.code) ? value.code : ["NOT_SENT", "REFUSED"].includes(acceptance) ? "FAILED" : "UNKNOWN";
    if (code === "APPLIED" && (value.ok !== true || acceptance !== "ACCEPTED")) return { ...unknown, receiptIssue: "invalid_applied" };
    if (code === "UNKNOWN" && !known.includes(value.code)) return { ...unknown, acceptance, receiptIssue: "invalid_code" };
    return { requestId, code, acceptance, ok: code === "APPLIED" };
  }
  // Carry read diagnostics on the next presence only. Never send an
  // invalid status as a result or ask for another proxy change.
  const readIssues = new Map();
  function rememberRead(key, requestId, issue) {
    if (readIssues.size >= 64) readIssues.delete(readIssues.keys().next().value);
    readIssues.set(key, { statusIssue: issue, statusRequestId: requestId });
  }
  const transports = new Map([LEGACY_HOST, COMPANION_HOST].map(hostName => [hostName,
    globalThis.GlaNativeBridgeClient?.createNativeBridgeTransport?.({ runtime: chrome.runtime, hostName, maxPending: 64 })
  ]));
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type !== "NOI_BOOTSTRAP_PRESENCE") return false;
    const tabId = Number(sender?.tab?.id);
    const nonce = String(message.nonce || "");
    const bootstrapAttemptId = String(message.bootstrapAttemptId || "");
    const documentId = String(message.documentId || "");
    const glaPort = Number(message.gla_port);
    const transport = transports.get(glaPort === 38477 ? COMPANION_HOST : LEGACY_HOST);
    if (!transport || !Number.isSafeInteger(tabId) || tabId < 0 || !nonce || !bootstrapAttemptId ||
        !documentId || documentId.length > 128 || sender?.id !== chrome.runtime.id || sender?.frameId !== 0 ||
        typeof sender?.documentId !== "string" || !sender.documentId ||
        !Number.isInteger(glaPort) || glaPort < 1 || glaPort > 65535) {
      sendResponse({ ok: false, reason: "noi_bootstrap_message_invalid" });
      return true;
    }
    const documentStillCurrent = async () => {
      try {
        const frame = await chrome.webNavigation.getFrame({ tabId, frameId: 0 });
        return frame?.documentId === sender.documentId;
      } catch { return false; }
    };
    (async () => {
      if (!await documentStillCurrent()) {
        sendResponse({ ok: false, reason: "noi_bootstrap_document_changed" });
        return;
      }
      const key = JSON.stringify([tabId, sender.documentId, nonce, bootstrapAttemptId]);
      const previousIssue = readIssues.get(key);
      // Each presence still reaches the bridge for startup verification and
      // status reads. Never hold a grant while waiting on a future alarm.
      const preflight = typeof globalThis.NoiBootstrapReadiness === "function";
      let readiness;
      if (preflight) {
        try { readiness = readinessFields(await globalThis.NoiBootstrapReadiness()); } catch { /* fail closed */ }
        if (!readiness?.readinessState) readiness = { readinessState: "UNCONFIRMED" };
      }
      const reply = await transport.request("/extension-event", {
        type: "noi_bootstrap_presence",
        ...previousIssue,
        ...readiness,
        nonce,
        bootstrapAttemptId,
        helperVersion: HELPER_VERSION,
        tabId,
        documentId: sender.documentId,
        gla_port: glaPort
      });
      if (previousIssue && reply?.ok === true && readIssues.get(key) === previousIssue) readIssues.delete(key);
      const statusOnly = reply?.proxyStatusRequest !== undefined;
      const command = statusOnly ? reply.proxyStatusRequest : reply?.proxyCommand;
      if ((statusOnly && reply.proxyCommand !== undefined) ||
          (command !== undefined && (reply.ok !== true || !validGrant(command, statusOnly)))) {
        sendResponse({ ok: false, reason: "noi_bootstrap_command_invalid" });
        return;
      }
      let appliedOutcome;
      if (command) {
        if (!await documentStillCurrent()) {
          sendResponse({ ok: false, reason: "noi_bootstrap_document_changed" });
          return;
        }
        let result, readThrew = false;
        try {
          // A fresh bridge grant authorizes exactly one observation. A read
          // failure must never fall back to starting a new operation.
          if (statusOnly) {
            result = await globalThis.NoiProxy.getRequestStatus(command.requestId);
          } else {
            result = preflight && readiness.readinessState !== "READY"
              ? { requestId: command.requestId, code: "APP_NOT_READY", acceptance: "NOT_SENT", ok: false }
              : globalThis.NoiProxy?.requestProxy
              ? await globalThis.NoiProxy.requestProxy({ region: command.region, protocol: command.protocol, requestId: command.requestId }, preflight)
              : { requestId: command.requestId, code: "APP_NOT_READY", acceptance: "NOT_SENT", ok: false };
          }
        } catch {
          readThrew = true;
          result = { requestId: command.requestId, code: "UNKNOWN", acceptance: "UNKNOWN", ok: false };
        }
        const safe = safeResult(result, command.requestId);
        // A missing record can race the initial dispatch. Historical,
        // malformed or unavailable observations cannot supersede PENDING.
        if (statusOnly && !(safe.code === "APPLIED" ||
            (["PENDING", "FAILED", "CANCELED"].includes(safe.code) && result?.code === safe.code &&
             result.ok === false && ["ACCEPTED", "UNKNOWN"].includes(result.acceptance)))) {
          const issue = readThrew ? (typeof globalThis.NoiProxy?.getRequestStatus === "function" ? "read_exception" : "api_missing")
            : result?.code === "NOT_FOUND" && result.requestId === command.requestId && !result.historical ? "not_found"
            : safe.receiptIssue ?? ({
                UNKNOWN: "no_detail", BUSY: "busy", APP_NOT_READY: "app_not_ready",
                NOT_PAIRED: "not_paired", UNAVAILABLE: "unavailable"
              }[safe.code] || (result?.ok !== false ? "bad_flag" : "bad_acceptance"));
          rememberRead(key, command.requestId, issue);
          sendResponse({ ok: false, reason: "noi_bootstrap_status_unconfirmed" });
          return;
        }
        appliedOutcome = safe;
        let diagnostic;
        if (safe.code === "APP_NOT_READY") {
          try { diagnostic = await globalThis.NoiProxy?.getReadinessDiagnostic?.(); } catch { /* Diagnostic only. */ }
        }
        const reportDiagnostic = {};
        if (readThrew) reportDiagnostic.receiptIssue = "api_exception";
        else if (safe.receiptIssue) reportDiagnostic.receiptIssue = safe.receiptIssue;
        try {
          const requestDiagnostic = globalThis.NoiProxy?.getRequestDiagnostic?.(command.requestId);
          if (requestDiagnostic && typeof requestDiagnostic === "object") {
            const phases = ["queued", "lock", "records", "wait_ready", "session", "dispatch", "complete", "error"];
            for (const key of ["requestPhase", "failurePhase"]) if (phases.includes(requestDiagnostic[key])) reportDiagnostic[key] = requestDiagnostic[key];
            if (["worker_ineligible", "lock_unavailable", "lock_busy", "readiness_timeout", "session_unconfirmed", "dispatch_unconfirmed", "remote_unavailable", "exception"].includes(requestDiagnostic.requestFailure)) reportDiagnostic.requestFailure = requestDiagnostic.requestFailure;
            for (const key of ["queueWaitMs", "readyWaitMs", "sessionWaitMs", "dispatchWaitMs", "totalWaitMs"]) {
              if (Number.isSafeInteger(requestDiagnostic[key]) && requestDiagnostic[key] >= 0 && requestDiagnostic[key] <= 3600000) reportDiagnostic[key] = requestDiagnostic[key];
            }
          }
        } catch { /* Diagnostic only. */ }
        Object.assign(reportDiagnostic, readinessFields(diagnostic));
        // Preserve the initial effect receipt even across navigation. A
        // later read, however, must still belong to the active document.
        if (statusOnly && !await documentStillCurrent()) {
          sendResponse({ ok: false, reason: "noi_bootstrap_document_changed" });
          return;
        }
        const receipt = await transport.request("/extension-event", { type: "noi_bootstrap_proxy_result", nonce,
          tabId, documentId: sender.documentId,
          bootstrapAttemptId, profileId: command.profileId, requestId: safe.requestId, code: safe.code,
          acceptance: safe.acceptance, ok: safe.ok, ...reportDiagnostic,
          ...(!statusOnly && command.dispatchId ? { dispatchId: command.dispatchId } : {}) });
        if (receipt?.ok !== true) {
          rememberRead(key, command.requestId, statusOnly ? "status_ack" : "request_ack");
          sendResponse({ ok: false, reason: "noi_bootstrap_receipt_unconfirmed" });
          return;
        }
      }
      const proxyApplied = appliedOutcome?.code === "APPLIED" && appliedOutcome.acceptance === "ACCEPTED" && appliedOutcome.ok === true;
      // The effect receipt was reported above, but the original document may
      // no longer be the active recipient of an acknowledgement.
      if (!await documentStillCurrent()) {
        sendResponse({ ok: false, reason: "noi_bootstrap_document_changed" });
        return;
      }
      // The bootstrap page stops polling if it sees a command. Keep
      // grants private to the worker and signal readiness only after ACK.
      if (appliedOutcome) {
        sendResponse({ ok: true, proxyReady: proxyApplied, proxyApplied });
      } else {
        sendResponse(reply && typeof reply === "object" ? reply : { ok: false, reason: "noi_bootstrap_no_response" });
      }
    })()
      .catch(() => sendResponse({ ok: false, reason: "noi_bootstrap_bridge_error" }));
    return true;
  });
})();
