(() => {
  "use strict";

  if (globalThis.__GLA_INPUT_DIAGNOSTIC_EXTENSION__) return;
  globalThis.__GLA_INPUT_DIAGNOSTIC_EXTENSION__ = true;

  const CAPTURE = "GLA_INPUT_AUTOMATION_DIAG_V2";
  const CONTROL_SOURCE = "GLA_INPUT_AUTOMATION_DIAG_CONTROL_V2";
  const STATUS_SOURCE = "GLA_INPUT_AUTOMATION_DIAG_STATUS_V2";
  const STORAGE_KEY = "gla_input_automation_diag_v2";
  const RECORD_PREFIX = "gla_input_automation_diag_v2_record:";
  const DEFAULT_TTL_MINUTES = 180;
  const MAX_TTL_MINUTES = 360;
  const MAX_EVENTS = 600;
  const MAX_CONTROLS = 120;
  const IDLE_SNAPSHOT_MS = 2500;
  const CONTROL_SELECTOR = [
    "input",
    "textarea",
    "select",
    "button",
    "a",
    "form",
    '[role="button"]',
    '[role="switch"]',
    '[contenteditable="true"]'
  ].join(",");
  const EVENT_TYPES = [
    "focusin",
    "focusout",
    "keydown",
    "keypress",
    "beforeinput",
    "input",
    "change",
    "keyup",
    "pointerdown",
    "mousedown",
    "pointerup",
    "mouseup",
    "click",
    "submit"
  ];

  const documentId =
    typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const startedAt = new Date().toISOString();
  const startedPerf = performance.now();
  let lastEventPerf = startedPerf;
  let activeConfig = null;
  let droppedEvents = 0;
  let lastPrintedEventCount = -1;
  let idleTimer = null;
  const events = [];
  const counts = new Map();

  function round(value) {
    return Math.round(value * 10) / 10;
  }

  function redactText(value, maxLength = 180) {
    if (typeof value !== "string") return "";
    return value
      .replace(/\s+/g, " ")
      .trim()
      .replace(
        /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi,
        "<REDACTED_EMAIL>"
      )
      .replace(/\b\d{4,12}\b/g, "<REDACTED_CODE>")
      .replace(/\b[A-Za-z0-9_\-=+/]{24,}\b/g, "<REDACTED_TOKEN>")
      .slice(0, maxLength);
  }

  function safeAttribute(element, name) {
    return redactText(element.getAttribute(name) || "", 100);
  }

  function isRendered(element) {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return (
      rect.width > 0 &&
      rect.height > 0 &&
      style.display !== "none" &&
      style.visibility !== "hidden"
    );
  }

  function describeControl(element) {
    const rect = element.getBoundingClientRect();
    return {
      tag: element.tagName.toLowerCase(),
      type: safeAttribute(element, "type") || null,
      name: safeAttribute(element, "name") || null,
      role: safeAttribute(element, "role") || null,
      id: safeAttribute(element, "id") || null,
      ariaLabel: safeAttribute(element, "aria-label") || null,
      placeholder: safeAttribute(element, "placeholder") || null,
      autocomplete: safeAttribute(element, "autocomplete") || null,
      inputMode: safeAttribute(element, "inputmode") || null,
      dataTestid: safeAttribute(element, "data-testid") || null,
      disabled: "disabled" in element ? Boolean(element.disabled) : undefined,
      rendered: isRendered(element),
      active: document.activeElement === element,
      rect: {
        x: round(rect.x),
        y: round(rect.y),
        width: round(rect.width),
        height: round(rect.height)
      }
    };
  }

  function findControl(event) {
    const path =
      typeof event.composedPath === "function" ? event.composedPath() : [];
    const fromPath = path.find(
      (node) => node instanceof Element && node.matches(CONTROL_SELECTOR)
    );
    if (fromPath) return fromPath;
    return event.target instanceof Element
      ? event.target.closest(CONTROL_SELECTOR)
      : null;
  }

  function parameterNames(raw) {
    return raw
      .replace(/^[?#]/, "")
      .split("&")
      .map((part) => part.split("=", 1)[0])
      .filter(Boolean)
      .map((name) => {
        try {
          return redactText(decodeURIComponent(name), 80);
        } catch {
          return redactText(name, 80);
        }
      });
  }

  function automationJobMarker() {
    try {
      const url = new URL(location.href);
      const queryMarker = url.searchParams.get("gla_job");
      if (queryMarker) return queryMarker.slice(0, 256);
      const hash = url.hash.startsWith("#") ? url.hash.slice(1) : url.hash;
      const hashMarker = new URLSearchParams(hash).get("gla_job");
      return hashMarker ? hashMarker.slice(0, 256) : "";
    } catch {
      return "";
    }
  }

  function describePage() {
    return {
      origin: location.origin,
      pathname: location.pathname,
      queryParameterNames: parameterNames(location.search),
      hashParameterNames: parameterNames(location.hash),
      title: redactText(document.title, 120),
      language: document.documentElement.lang || navigator.language || null,
      visibilityState: document.visibilityState,
      documentHasFocus: document.hasFocus(),
      viewport: {
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        devicePixelRatio: window.devicePixelRatio
      }
    };
  }

  function visibleControlText(element) {
    if (element.matches("input, textarea, select, [contenteditable='true']")) {
      return "";
    }
    return redactText(
      [
        element.getAttribute("aria-label"),
        element.getAttribute("title"),
        element.textContent
      ]
        .filter(Boolean)
        .join(" "),
      160
    );
  }

  function collectControls() {
    return Array.from(document.querySelectorAll(CONTROL_SELECTOR))
      .slice(0, MAX_CONTROLS)
      .map((element) => ({
        ...describeControl(element),
        text: visibleControlText(element) || null
      }));
  }

  function collectOfferSignals() {
    const offerPattern =
      /\b(claim|offer|free|trial|plus|upgrade|promotion|promo)\b/i;
    const bodyText = document.body ? document.body.innerText || "" : "";
    const candidates = Array.from(
      document.querySelectorAll('button, a, [role="button"]')
    )
      .map((element) => ({ element, text: visibleControlText(element) }))
      .filter(
        ({ element, text }) =>
          text && offerPattern.test(text) && isRendered(element)
      )
      .slice(0, 40)
      .map(({ element, text }) => ({
        text,
        control: describeControl(element)
      }));
    return {
      routeLooksOfferRelated: /offer|promo|pricing|upgrade|subscription/i.test(
        `${location.pathname}${location.search}${location.hash}`
      ),
      pageTextLooksOfferRelated: offerPattern.test(bodyText),
      candidateControls: candidates
    };
  }

  // Navigation Timing describes the document, not who requested a reload.
  // Never copy the entry itself (it may contain a URL and server metadata).
  function navigationType() {
    try {
      const type = performance.getEntriesByType?.("navigation")?.[0]?.type;
      if (type === "reload" || type === "navigate" || type === "back_forward") return type;
    } catch { /* Timing may be unavailable in this document. */ }
    return "unknown";
  }

  function buildSnapshot(label) {
    const summary = Object.fromEntries(
      Array.from(counts.entries()).sort(([a], [b]) => a.localeCompare(b))
    );
    return {
      capture: CAPTURE,
      label: redactText(String(label || "automatic"), 80),
      capturedAt: new Date().toISOString(),
      startedAt,
      diagnosticSessionId: activeConfig?.sessionId || null,
      documentId,
      navigationType: navigationType(),
      safety: {
        cookiesRead: false,
        pageStorageRead: false,
        networkRead: false,
        inputValuesRead: false,
        keyValuesRead: false,
        secretLikeTextRedacted: true,
        extensionDiagnosticFlagUsed: true
      },
      page: describePage(),
      eventSummary: {
        recorded: events.length,
        dropped: droppedEvents,
        trusted: events.filter((event) => event.isTrusted).length,
        untrusted: events.filter((event) => !event.isTrusted).length,
        byTypeAndTrust: summary
      },
      events: events.slice(),
      controls: collectControls(),
      offerSignals: collectOfferSignals()
    };
  }

  function printSnapshot(label, force = false) {
    if (!activeConfig) return null;
    if (!force && events.length === lastPrintedEventCount) return null;
    const payload = buildSnapshot(label);
    lastPrintedEventCount = events.length;
    console.log(`${CAPTURE}:${JSON.stringify(payload)}`);
    void persistSnapshot(payload);
    return payload;
  }

  async function persistSnapshot(payload) {
    const sessionId = payload.diagnosticSessionId;
    if (!sessionId) return;
    const key = `${RECORD_PREFIX}${sessionId}:${documentId}`;
    try {
      await chrome.storage.local.set({ [key]: payload });
    } catch {
      console.log(`${CAPTURE}:ERROR:snapshot_storage_failed`);
    }
  }

  async function removeOtherSessionRecords(sessionId) {
    const stored = await chrome.storage.local.get(null);
    const currentPrefix = `${RECORD_PREFIX}${sessionId}:`;
    const oldKeys = Object.keys(stored).filter(
      (key) => key.startsWith(RECORD_PREFIX) && !key.startsWith(currentPrefix)
    );
    if (oldKeys.length) await chrome.storage.local.remove(oldKeys);
  }

  async function exportSnapshots() {
    try {
      const stored = await chrome.storage.local.get(null);
      const allRecords = Object.entries(stored)
        .filter(
          ([key, value]) =>
            key.startsWith(RECORD_PREFIX) && value?.capture === CAPTURE
        )
        .map(([, value]) => value);
      const preferredSession = activeConfig?.sessionId || null;
      const newestRecord = allRecords
        .slice()
        .sort((a, b) => String(b.capturedAt).localeCompare(String(a.capturedAt)))[0];
      const sessionId = preferredSession || newestRecord?.diagnosticSessionId || null;
      const records = allRecords
        .filter((record) => record.diagnosticSessionId === sessionId)
        .sort((a, b) => String(a.startedAt).localeCompare(String(b.startedAt)));
      console.log(
        `${CAPTURE}:EXPORT:${JSON.stringify({
          capture: CAPTURE,
          exportedAt: new Date().toISOString(),
          diagnosticSessionId: sessionId,
          safety: {
            cookiesRead: false,
            pageStorageRead: false,
            networkRead: false,
            inputValuesRead: false,
            keyValuesRead: false,
            secretLikeTextRedacted: true,
            extensionDiagnosticRecordsUsed: true
          },
          documents: records
        })}`
      );
      postStatus(records.length ? "export-printed" : "export-empty");
    } catch {
      console.log(`${CAPTURE}:ERROR:export_failed`);
      postStatus("export-failed");
    }
  }

  function scheduleIdleSnapshot() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => printSnapshot("interaction-idle"), IDLE_SNAPSHOT_MS);
  }

  function recordEvent(event) {
    if (!activeConfig) return;
    const control = findControl(event);
    if (!control) return;
    const now = performance.now();
    const trust = event.isTrusted ? "trusted" : "untrusted";
    const countKey = `${event.type}:${trust}`;
    counts.set(countKey, (counts.get(countKey) || 0) + 1);
    const entry = {
      index: events.length + droppedEvents + 1,
      elapsedMs: round(now - startedPerf),
      deltaMs: round(now - lastEventPerf),
      type: event.type,
      isTrusted: event.isTrusted,
      defaultPrevented: event.defaultPrevented,
      inputType:
        typeof event.inputType === "string" ? event.inputType || null : null,
      documentHasFocus: document.hasFocus(),
      visibilityState: document.visibilityState,
      target: describeControl(control)
    };
    lastEventPerf = now;
    if (events.length < MAX_EVENTS) events.push(entry);
    else droppedEvents += 1;
    scheduleIdleSnapshot();
  }

  function postStatus(status) {
    window.postMessage(
      { source: STATUS_SOURCE, status, capture: CAPTURE, documentId },
      location.origin
    );
  }

  async function enableCapture(ttlMinutes) {
    const normalizedTtl = Math.min(
      MAX_TTL_MINUTES,
      Math.max(1, Math.floor(Number(ttlMinutes) || DEFAULT_TTL_MINUTES))
    );
    const sessionId =
      typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    activeConfig = {
      enabled: true,
      expiresAt: Date.now() + normalizedTtl * 60 * 1000,
      sessionId,
      jobMarker: null
    };
    await chrome.storage.local.set({ [STORAGE_KEY]: activeConfig });
    await removeOtherSessionRecords(activeConfig.sessionId);
    console.log(`${CAPTURE}:ACTIVE:started`);
    printSnapshot("capture-started", true);
    postStatus("started");
  }

  async function enableCaptureForAutomationJob(jobMarker) {
    const provisionalConfig = {
      enabled: true,
      expiresAt: Date.now() + DEFAULT_TTL_MINUTES * 60 * 1000,
      jobMarker,
      sessionId:
        typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : `${Date.now()}-${Math.random().toString(16).slice(2)}`
    };

    // Arm synchronously so content.js cannot perform its first interaction
    // before this document starts recording events.
    activeConfig = provisionalConfig;
    try {
      const stored = await chrome.storage.local.get(STORAGE_KEY);
      const existing = stored?.[STORAGE_KEY];
      if (
        existing?.enabled
        && Number(existing.expiresAt) > Date.now()
        && existing.jobMarker === jobMarker
      ) {
        activeConfig = existing;
      } else {
        await chrome.storage.local.set({ [STORAGE_KEY]: provisionalConfig });
        await removeOtherSessionRecords(provisionalConfig.sessionId);
      }
      console.log(`${CAPTURE}:ACTIVE:job-auto-start`);
      printSnapshot("job-auto-start", true);
      postStatus("job-auto-started");
    } catch {
      console.log(`${CAPTURE}:ERROR:diagnostic_flag_unavailable`);
      printSnapshot("job-auto-start-storage-error", true);
    }
  }

  async function disableCapture() {
    if (activeConfig) printSnapshot("capture-stopped", true);
    activeConfig = null;
    clearTimeout(idleTimer);
    await chrome.storage.local.remove(STORAGE_KEY);
    console.log(`${CAPTURE}:STOPPED`);
    postStatus("stopped");
  }

  async function resumeCapture() {
    try {
      const stored = await chrome.storage.local.get(STORAGE_KEY);
      const config = stored?.[STORAGE_KEY];
      if (!config?.enabled || Number(config.expiresAt) <= Date.now()) {
        if (config) await chrome.storage.local.remove(STORAGE_KEY);
        return;
      }
      activeConfig = config;
      console.log(`${CAPTURE}:ACTIVE:resumed`);
      printSnapshot("capture-resumed", true);
      postStatus("resumed");
    } catch {
      console.log(`${CAPTURE}:ERROR:diagnostic_flag_unavailable`);
    }
  }

  function handleControlMessage(event) {
    if (event.source !== window || event.origin !== location.origin) return;
    const message = event.data;
    if (!message || message.source !== CONTROL_SOURCE) return;
    if (message.action === "start") {
      void enableCapture(message.ttlMinutes);
    } else if (message.action === "snapshot") {
      printSnapshot("manual-request", true);
      postStatus("snapshot-printed");
    } else if (message.action === "export") {
      void exportSnapshots();
    } else if (message.action === "stop") {
      void disableCapture();
    }
  }

  EVENT_TYPES.forEach((type) =>
    document.addEventListener(type, recordEvent, true)
  );
  window.addEventListener("message", handleControlMessage, true);
  window.addEventListener(
    "pagehide",
    () => printSnapshot("pagehide", true),
    true
  );
  document.addEventListener(
    "DOMContentLoaded",
    () => {
      if (activeConfig) {
        setTimeout(() => printSnapshot("document-ready", true), 2000);
      }
    },
    { once: true }
  );

  const jobMarker = automationJobMarker();
  if (jobMarker) void enableCaptureForAutomationJob(jobMarker);
  else void resumeCapture();
})();
