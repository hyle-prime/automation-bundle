(() => {
  "use strict";

  const MARKER = "GLA_CHATGPT_LOGIN_DOM_DIAGNOSTIC_V1:";
  const API_NAME = "__GLA_CHATGPT_LOGIN_DOM_DIAGNOSTIC__";
  const MAX_CONTROLS = 40;
  const MAX_INPUTS = 20;
  const SAFETY = Object.freeze({
    cookiesRead: false,
    storageRead: false,
    networkRead: false,
    inputValuesRead: false,
    htmlSerialized: false,
    urlQueryOrHashIncluded: false,
    secretLikeTextRedacted: true,
    automaticClicks: false,
    backgroundRecording: false
  });

  const LOGIN_CONTROL_SELECTOR = "button,[role=\"button\"],[role=\"link\"],a[href]";
  const INPUT_SELECTOR = [
    "input[name=\"login_hint\"]",
    "input[name=\"email\"]",
    "input[type=\"email\"]",
    "input[autocomplete=\"username\"]",
    "input[type=\"text\"]",
    "input[autocomplete=\"email\"]",
    "input[aria-label=\"Email address\"]",
    "input[placeholder=\"Email address\"]",
    "#email"
  ].join(",");
  const SUBMIT_SELECTOR = [
    "button[type=\"submit\"]",
    "button[name=\"intent\"]",
    "[role=\"button\"][data-testid*=\"continue\"]",
    "[role=\"button\"][data-testid*=\"login\"]"
  ].join(",");
  const DIALOG_SELECTOR = "dialog[open],[role=\"dialog\"],[role=\"alertdialog\"],[aria-modal=\"true\"]";
  const LOGIN_TEXT = /(?:^|\s)(?:log[ -]?in|sign[ -]?in|ลงชื่อเข้าใช้|เข้าสู่ระบบ|đăng nhập|iniciar sesi[oó]n|connexion|anmelden|accedi|\u30ed\u30b0\u30a4\u30f3|\ub85c\uadf8\uc778)(?:$|\s)/iu;
  const AUTH_ROUTE = /\/(?:log[ -]?in|sign[ -]?in|auth)(?:\/|$)/iu;
  const AUTH_ATTRIBUTE = /(?:login|log-in|signin|sign-in|auth)/iu;
  const KNOWN_SELECTOR_GROUPS = Object.freeze({
    loginEntry: [
      "button.wm-app-loginButton",
      "button.wm-sidebar-loginButton",
      "[data-testid=\"login-button\"]",
      "a[href*=\"log-in\"]",
      "a[href*=\"login\"]",
      "a[href*=\"sign-in\"]",
      "a[href*=\"signin\"]"
    ],
    email: INPUT_SELECTOR.split(","),
    submit: SUBMIT_SELECTOR.split(","),
    loggedInPositive: [
      "[data-testid=\"accounts-profile-button\"]",
      "[data-testid=\"profile-button\"]",
      "#prompt-textarea",
      "[data-testid=\"composer-input\"]",
      "[role=\"textbox\"][aria-label=\"Chat with ChatGPT\"]",
      "div.ProseMirror[contenteditable=\"true\"]",
      "form[data-type=\"unified-composer\"]",
      "[data-testid=\"create-new-chat-button\"]",
      "[data-testid=\"model-switcher-dropdown-button\"]"
    ],
    loggedInNegative: [
      "button.wm-app-loginButton",
      "button.wm-sidebar-loginButton",
      "[data-testid=\"login-button\"]",
      "[data-testid=\"signup-button\"]",
      "a[href*=\"log-in\"]",
      "a[href*=\"login\"]",
      "a[href*=\"sign-in\"]",
      "a[href*=\"signin\"]"
    ]
  });

  function redactText(value, limit = 180) {
    let text = String(value == null ? "" : value);
    text = text.replace(/(?:https?|wss?):\/\/[^\s]+/giu, (url) => {
      const boundary = url.search(/[?#]/u);
      return boundary < 0 ? url : `${url.slice(0, boundary)}<REDACTED_URL_SUFFIX>`;
    });
    text = text.replace(/\b(?:password|passcode|pin|otp|totp|secret|token|api[ _-]?key|authorization|bearer|cookie|session|code)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/giu, "<REDACTED_SENSITIVE_VALUE>");
    text = text.replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/giu, "<REDACTED_EMAIL>");
    text = text.replace(/\b[A-Z2-7]{16,}\b/giu, "<REDACTED_BASE32>");
    text = text.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/gu, "<REDACTED_JWT>");
    // Keep hyphenated test IDs and classes useful; long unbroken opaque values are redacted.
    text = text.replace(/\b[A-Za-z0-9]{32,}\b/gu, "<REDACTED_OPAQUE>");
    text = text.replace(/(?<![A-Za-z0-9])\d{4,12}(?![A-Za-z0-9])/gu, "<REDACTED_DIGITS>");
    return text.replace(/\s+/gu, " ").trim().slice(0, limit);
  }

  function safeAttribute(element, name, limit = 120) {
    if (!element || !element.hasAttribute || !element.hasAttribute(name)) return null;
    return redactText(element.getAttribute(name), limit) || null;
  }

  function safeClassTokens(element) {
    if (!element || !element.classList) return [];
    return Array.from(element.classList)
      .slice(0, 8)
      .map((token) => redactText(token, 72))
      .filter(Boolean);
  }

  function bounds(element) {
    const rect = element.getBoundingClientRect();
    const round = (value) => Number.isFinite(value) ? Math.round(value) : null;
    return {
      x: round(rect.x),
      y: round(rect.y),
      width: round(rect.width),
      height: round(rect.height)
    };
  }

  function rendered(element) {
    if (!element || !element.getBoundingClientRect) return false;
    const style = getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    return style.display !== "none"
      && style.visibility !== "hidden"
      && Number(style.opacity || "1") > 0
      && rect.width > 0
      && rect.height > 0;
  }

  function visible(element) {
    if (!rendered(element)) return false;
    const rect = element.getBoundingClientRect();
    return rect.right > 0
      && rect.bottom > 0
      && rect.left < window.innerWidth
      && rect.top < window.innerHeight;
  }

  function hitTest(element) {
    if (!visible(element)) return { checked: false, hitSelfOrDescendant: false };
    const rect = element.getBoundingClientRect();
    const x = Math.max(0, Math.min(window.innerWidth - 1, rect.left + (rect.width / 2)));
    const y = Math.max(0, Math.min(window.innerHeight - 1, rect.top + (rect.height / 2)));
    const hit = document.elementFromPoint(x, y);
    return {
      checked: true,
      hitSelfOrDescendant: Boolean(hit && (hit === element || element.contains(hit)))
    };
  }

  function routeMetadata(element) {
    const raw = element?.getAttribute?.("href");
    if (!raw) return null;
    try {
      const route = new URL(raw, window.location.origin === "null" ? undefined : window.location.origin);
      return {
        origin: redactText(route.origin, 120),
        pathname: redactText(route.pathname, 180)
      };
    } catch {
      return null;
    }
  }

  function controlText(element) {
    const tag = String(element?.tagName || "").toLowerCase();
    if (tag === "input" || tag === "textarea" || element.isContentEditable
      || element.querySelector?.("input,textarea,[contenteditable],canvas,img,svg[data-qr]")) return null;
    return redactText([
      element.getAttribute?.("aria-label") || "",
      element.getAttribute?.("title") || "",
      element.textContent || ""
    ].filter(Boolean).join(" "), 180) || null;
  }

  function controlMetadata(element) {
    const tag = String(element.tagName || "").toLowerCase();
    const isInput = tag === "input" || tag === "textarea";
    const metadata = {
      tag,
      role: safeAttribute(element, "role"),
      text: controlText(element),
      stableAttributes: {
        id: safeAttribute(element, "id"),
        "data-testid": safeAttribute(element, "data-testid"),
        "aria-label": safeAttribute(element, "aria-label"),
        title: safeAttribute(element, "title"),
        name: safeAttribute(element, "name"),
        type: safeAttribute(element, "type"),
        autocomplete: safeAttribute(element, "autocomplete"),
        placeholder: safeAttribute(element, "placeholder")
      },
      classTokens: safeClassTokens(element),
      rendered: rendered(element),
      visible: visible(element),
      hitTest: hitTest(element),
      disabled: Boolean(element.disabled) || element.getAttribute?.("aria-disabled") === "true",
      readOnly: Boolean(element.readOnly),
      inert: Boolean(element.closest?.("[inert]")),
      bounds: bounds(element),
      formIndex: element.closest?.("form")
        ? Array.from(document.forms).indexOf(element.closest("form")) : null,
      inDialog: Boolean(element.closest?.(DIALOG_SELECTOR)),
      hrefRoute: tag === "a" ? routeMetadata(element) : null,
      input: isInput ? {
        tag,
        type: safeAttribute(element, "type"),
        name: safeAttribute(element, "name"),
        autocomplete: safeAttribute(element, "autocomplete"),
        placeholder: safeAttribute(element, "placeholder"),
        ariaLabel: safeAttribute(element, "aria-label"),
        valueRead: false
      } : null
    };
    return metadata;
  }

  function allUnique(selectors) {
    const items = new Set();
    for (const selector of selectors) {
      try {
        for (const element of document.querySelectorAll(selector)) items.add(element);
      } catch {
        // A malformed selector must not make a diagnostic fail.
      }
    }
    return [...items];
  }

  function selectorStats(selector) {
    try {
      const matches = Array.from(document.querySelectorAll(selector));
      return {
        selector,
        matched: matches.length,
        rendered: matches.filter(rendered).length,
        visible: matches.filter(visible).length,
        hitTestable: matches.filter((element) => hitTest(element).hitSelfOrDescendant).length
      };
    } catch {
      return { selector, matched: 0, rendered: 0, visible: 0, hitTestable: 0, invalidSelector: true };
    }
  }

  function hasKnownLoginSelector(element) {
    return KNOWN_SELECTOR_GROUPS.loginEntry.some((selector) => {
      try {
        return element.matches(selector);
      } catch {
        return false;
      }
    });
  }

  function isLikelyLoginControl(element) {
    if (!rendered(element)) return false;
    const text = controlText(element) || "";
    const route = routeMetadata(element);
    const attributes = [
      safeAttribute(element, "aria-label") || "",
      safeAttribute(element, "title") || "",
      safeAttribute(element, "data-testid") || "",
      safeClassTokens(element).join(" ")
    ].join(" ");
    return hasKnownLoginSelector(element)
      || LOGIN_TEXT.test(text)
      || AUTH_ROUTE.test(route?.pathname || "")
      || AUTH_ATTRIBUTE.test(attributes);
  }

  function isLikelySubmitControl(element) {
    if (!rendered(element)) return false;
    const text = controlText(element) || "";
    const attributes = [
      safeAttribute(element, "type") || "",
      safeAttribute(element, "name") || "",
      safeAttribute(element, "data-testid") || ""
    ].join(" ");
    return /^submit$/iu.test(safeAttribute(element, "type") || "")
      || /(?:intent|continue|login|sign-in|signin)/iu.test(attributes)
      || /(?:continue|log[ -]?in|sign[ -]?in|đăng nhập)/iu.test(text);
  }

  function helperMetadata() {
    const marker = document.getElementById("gla-chatgpt-helper-marker");
    if (!marker) return { present: false };
    const markerText = String(marker.textContent || "");
    const field = (name) => {
      const match = markerText.match(new RegExp(`(?:^|\\s)${name}=([^\\s]+)`, "iu"));
      return match ? redactText(match[1], 96) || null : null;
    };
    const version = markerText.match(/GLA ChatGPT Helper\s+(.+?)(?:\s+nonce=|$)/iu);
    return {
      present: true,
      helperVersion: version ? redactText(version[1], 160) || null : null,
      noncePresent: /(?:^|\s)nonce=yes(?:\s|$)/iu.test(markerText),
      bridge: field("bridge"),
      state: field("state"),
      reason: field("reason")
    };
  }

  function snapshot(label = "manual") {
    const inputCandidates = allUnique(INPUT_SELECTOR.split(","))
      .filter((element) => rendered(element))
      .slice(0, MAX_INPUTS)
      .map(controlMetadata);
    const loginControls = Array.from(document.querySelectorAll(LOGIN_CONTROL_SELECTOR))
      .filter(isLikelyLoginControl)
      .slice(0, MAX_CONTROLS)
      .map(controlMetadata);
    const submitControls = allUnique(SUBMIT_SELECTOR.split(","))
      .concat(Array.from(document.querySelectorAll(LOGIN_CONTROL_SELECTOR)).filter(isLikelySubmitControl))
      .filter((element, index, values) => values.indexOf(element) === index)
      .slice(0, MAX_CONTROLS)
      .map(controlMetadata);
    const renderedDialogs = Array.from(document.querySelectorAll(DIALOG_SELECTOR)).filter(rendered);
    const inertRoots = Array.from(document.querySelectorAll("[inert]")).filter(rendered);

    return {
      capture: "GLA_CHATGPT_LOGIN_DOM_DIAGNOSTIC_V1",
      collectorRevision: "20260916-thai-login",
      label: redactText(label, 80) || "manual",
      capturedAt: new Date().toISOString(),
      safety: SAFETY,
      limitations: [
        "This is a read-only page-DOM snapshot; browser chrome and cross-origin iframe contents are not inspected.",
        "Input values, cookies, storage, and network traffic are never read. URL queries and fragments are excluded."
      ],
      page: {
        origin: redactText(window.location.origin, 120),
        pathname: redactText(window.location.pathname, 180),
        language: redactText(document.documentElement.lang || navigator.language || "", 40),
        viewport: {
          width: Math.round(window.innerWidth),
          height: Math.round(window.innerHeight),
          devicePixelRatio: Number(window.devicePixelRatio || 1),
          documentHasFocus: document.hasFocus()
        }
      },
      helper: helperMetadata(),
      blockers: {
        renderedDialogs: renderedDialogs.length,
        renderedModalDialogs: renderedDialogs.filter((element) => element.getAttribute("aria-modal") === "true" || element.matches("dialog[open]")).length,
        renderedInertRoots: inertRoots.length,
        dialogs: Array.from(document.querySelectorAll(DIALOG_SELECTOR)).slice(0, 8).map((element) => ({
          tag: element.tagName.toLowerCase(),
          role: safeAttribute(element, "role"),
          nativeModal: element.matches(":modal"),
          cookieConsent: element.hasAttribute("data-cookie-consent"),
          rendered: rendered(element),
          visible: visible(element),
          display: getComputedStyle(element).display,
          visibility: getComputedStyle(element).visibility,
          bounds: bounds(element)
        }))
      },
      selectorResults: Object.fromEntries(
        Object.entries(KNOWN_SELECTOR_GROUPS).map(([group, selectors]) => [group, selectors.map(selectorStats)])
      ),
      loginControls,
      emailInputs: inputCandidates,
      submitControls
    };
  }

  function capture(label = "manual") {
    const report = snapshot(label);
    console.log(`${MARKER}${JSON.stringify(report)}`);
    return report;
  }

  globalThis[API_NAME] = Object.freeze({ snapshot, capture });
  console.log(`${MARKER}READY: use copy(JSON.stringify(${API_NAME}.snapshot('home'))) in DevTools`);
})();
