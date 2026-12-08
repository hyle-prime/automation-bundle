(() => {
  "use strict";

  const MARKER = "GLA_MFA_POPUP_DIAGNOSTIC_V1:";
  const MAX_CAPTURES = 12;
  const AUTO_STOP_MS = 120000;
  const MUTATION_DEBOUNCE_MS = 350;
  const MAX_CANDIDATES = 40;
  const MAX_CONTROLS_PER_CANDIDATE = 20;
  const MAX_COUNTED_DESCENDANTS = 50;
  const MAX_SVG_METADATA = 3;
  const MAX_EDGE_SCANNED_ELEMENTS = 1200;
  const MAX_SEMANTIC_CANDIDATES = 80;
  const SEMANTIC_POPUP_SELECTOR = [
    "dialog",
    '[role="dialog"]',
    '[role="alertdialog"]',
    '[aria-modal="true"]',
    "[popover]",
    '[role="menu"]',
    '[role="listbox"]',
    '[role="tooltip"]'
  ].join(",");
  const CONTROL_SELECTOR = [
    "button",
    '[role="button"]',
    "a[href]",
    '[role="switch"]',
    "input",
    "textarea"
  ].join(",");
  const MFA_CONTROL_SELECTOR = [
    "button",
    '[role="button"]',
    '[role="switch"]',
    '[aria-checked]',
    'input[type="checkbox"]'
  ].join(",");
  const MFA_PATTERN = /\b(?:authenticator|authentication app|mfa|two[ -]?factor|2fa|multi[ -]?factor|otp|totp|security key)\b/i;
  const SAFETY = Object.freeze({
    cookiesRead: false,
    storageRead: false,
    networkRead: false,
    inputValuesRead: false,
    qrDataRead: false,
    htmlSerialized: false,
    secretLikeTextRedacted: true
  });
  const LIMITATIONS = Object.freeze([
    "Browser-native UI and browser chrome are outside the page DOM and cannot be inspected.",
    "Cross-origin iframe contents cannot be inspected."
  ]);

  let captureCount = 0;
  let stopped = false;
  let mutationTimer = null;
  let autoStopTimer = null;
  let observer = null;
  let lastStructuralSignature = null;

  function redactText(value, limit) {
    let text = String(value == null ? "" : value);
    text = text.replace(/(?:https?|wss?):\/\/[^\s]+/gi, (url) => {
      const suffixIndex = url.search(/[?#]/);
      return suffixIndex < 0 ? url : `${url.slice(0, suffixIndex)}<REDACTED_URL_SUFFIX>`;
    });
    text = text.replace(/\b(?:password|passcode|pin|otp|totp|secret|token|api[ _-]?key|authorization|bearer|cookie|session|code)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, "<REDACTED_SENSITIVE_VALUE>");
    text = text.replace(/\b(?:password|passcode|pin|otp|totp|secret|token|api[ _-]?key|authorization|bearer|cookie|session)(?:[._:-][A-Za-z0-9]+)+\b/gi, "<REDACTED_SENSITIVE_IDENTIFIER>");
    text = text.replace(/([?&])[^=&\s#]{1,64}=[^&#\s]*/g, "$1<REDACTED_URL_PARAM>");
    text = text.replace(/#[^\s]+/g, "#<REDACTED_URL_FRAGMENT>");
    text = text.replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "<REDACTED_EMAIL>");
    text = text.replace(/(?<![A-Za-z0-9])\d{4,12}(?![A-Za-z0-9])/g, "<REDACTED_DIGITS>");
    text = text.replace(/\b[A-Z2-7]{16,}\b/gi, "<REDACTED_BASE32>");
    text = text.replace(/\b[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\b/gi, "<REDACTED_UUID>");
    text = text.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "<REDACTED_JWT>");
    text = text.replace(/\b[A-Za-z0-9_-]{24,}\b/g, "<REDACTED_OPAQUE>");
    return text.replace(/\s+/g, " ").trim().slice(0, limit);
  }

  function safeAttribute(element, name) {
    return element.hasAttribute(name) ? redactText(element.getAttribute(name), 120) : null;
  }

  function stableAttributes(element) {
    return {
      "aria-label": safeAttribute(element, "aria-label"),
      "aria-labelledby": safeAttribute(element, "aria-labelledby"),
      "aria-describedby": safeAttribute(element, "aria-describedby"),
      "aria-modal": safeAttribute(element, "aria-modal"),
      "aria-live": safeAttribute(element, "aria-live"),
      title: safeAttribute(element, "title"),
      "data-testid": safeAttribute(element, "data-testid"),
      "data-state": safeAttribute(element, "data-state"),
      id: safeAttribute(element, "id"),
      type: safeAttribute(element, "type")
    };
  }

  function bounds(element) {
    const rect = element.getBoundingClientRect();
    const rounded = (number) => Number.isFinite(number) ? Math.round(number) : null;
    return {
      x: rounded(rect.x),
      y: rounded(rect.y),
      width: rounded(rect.width),
      height: rounded(rect.height)
    };
  }

  function isRendered(element) {
    if (!(element instanceof Element)) return false;
    const style = getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    const opacity = Number.parseFloat(style.opacity || "1");
    return style.display !== "none"
      && style.visibility !== "hidden"
      && (Number.isNaN(opacity) || opacity > 0)
      && rect.width > 0
      && rect.height > 0;
  }

  function intersectsViewport(element) {
    const rect = element.getBoundingClientRect();
    return rect.right > 0 && rect.bottom > 0 && rect.left < window.innerWidth && rect.top < window.innerHeight;
  }

  function isTextInput(element) {
    const tag = element.tagName.toLowerCase();
    return tag === "input" || tag === "textarea";
  }

  function textBelongsToExcludedSubtree(element, boundary) {
    let current = element;
    while (current) {
      const tag = current.tagName.toLowerCase();
      if (isTextInput(current) || tag === "svg") return true;
      if (current === boundary) return false;
      current = current.parentElement;
    }
    return false;
  }

  function safeText(element, limit) {
    if (isTextInput(element)) return "";
    const rawLimit = Math.max(limit * 4, 800);
    let text = "";
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    let textNode = walker.nextNode();
    while (textNode && text.length < rawLimit) {
      const parent = textNode.parentElement;
      if (parent && !textBelongsToExcludedSubtree(parent, element) && isRendered(parent)) {
        text += ` ${textNode.nodeValue || ""}`;
      }
      textNode = walker.nextNode();
    }
    return redactText(text, limit);
  }

  function labelledText(element) {
    const labelledBy = element.getAttribute("aria-labelledby") || "";
    return labelledBy
      .split(/\s+/)
      .filter(Boolean)
      .map((identifier) => document.getElementById(identifier))
      .filter((label) => label instanceof Element)
      .map((label) => safeText(label, 160))
      .join(" ");
  }

  function accessibleText(element) {
    return redactText([
      element.getAttribute("aria-label") || "",
      labelledText(element),
      safeText(element, 180)
    ].filter(Boolean).join(" "), 240);
  }

  function svgMetadata(svg) {
    return {
      tag: "svg",
      role: safeAttribute(svg, "role"),
      stableAttributes: {
        "aria-label": safeAttribute(svg, "aria-label"),
        title: safeAttribute(svg, "title"),
        "data-testid": safeAttribute(svg, "data-testid")
      },
      classTokens: Array.from(svg.classList).slice(0, 6).map((token) => redactText(token, 60)),
      bounds: bounds(svg)
    };
  }

  function descendantSvgMetadata(element) {
    const renderedSvgs = Array.from(element.querySelectorAll("svg")).filter(isRendered);
    return {
      descendantSvgCount: Math.min(renderedSvgs.length, MAX_COUNTED_DESCENDANTS),
      descendantSvgs: renderedSvgs.slice(0, MAX_SVG_METADATA).map(svgMetadata)
    };
  }

  function renderedDescendantCount(element, selector) {
    const descendants = [];
    if (element.matches(selector)) descendants.push(element);
    for (const descendant of element.querySelectorAll(selector)) descendants.push(descendant);
    return Math.min(
      descendants.filter((descendant, index) => descendants.indexOf(descendant) === index && isRendered(descendant)).length,
      MAX_COUNTED_DESCENDANTS
    );
  }

  function elementMetadata(element) {
    const tag = element.tagName.toLowerCase();
    const svgSummary = descendantSvgMetadata(element);
    const metadata = {
      tag,
      role: safeAttribute(element, "role"),
      stableAttributes: stableAttributes(element),
      classTokens: Array.from(element.classList).slice(0, 6).map((token) => redactText(token, 60)),
      bounds: bounds(element),
      accessibleText: accessibleText(element),
      descendantSvgCount: svgSummary.descendantSvgCount,
      descendantSvgs: svgSummary.descendantSvgs
    };
    if (tag === "input" || tag === "textarea") {
      metadata.input = {
        tag,
        type: safeAttribute(element, "type"),
        name: safeAttribute(element, "name"),
        autocomplete: safeAttribute(element, "autocomplete"),
        placeholder: safeAttribute(element, "placeholder"),
        value: "<NOT_READ>"
      };
    }
    return metadata;
  }

  function ancestorMetadata(element) {
    const ancestors = [];
    let current = element.parentElement;
    while (current && ancestors.length < 3) {
      ancestors.push(elementMetadata(current));
      current = current.parentElement;
    }
    return ancestors;
  }

  function computedMetadata(element) {
    const style = getComputedStyle(element);
    return {
      display: redactText(style.display, 40),
      visibility: redactText(style.visibility, 40),
      opacity: redactText(style.opacity, 40),
      position: redactText(style.position, 40),
      zIndex: String(style.zIndex || "auto").slice(0, 40),
      pointerEvents: redactText(style.pointerEvents, 40)
    };
  }

  function controlsInside(element) {
    const controls = [];
    if (element.matches(CONTROL_SELECTOR)) controls.push(element);
    for (const control of element.querySelectorAll(CONTROL_SELECTOR)) controls.push(control);
    return controls
      .filter((control, index) => controls.indexOf(control) === index && isRendered(control))
      .slice(0, MAX_CONTROLS_PER_CANDIDATE)
      .map((control) => elementMetadata(control));
  }

  function rectanglesIntersect(first, second) {
    return first.left < second.right
      && first.right > second.left
      && first.top < second.bottom
      && first.bottom > second.top;
  }

  function rectangleCoversPoint(rect, point) {
    return rect.left <= point.x && rect.right >= point.x && rect.top <= point.y && rect.bottom >= point.y;
  }

  function candidateRelation(element, mfaContext) {
    if (!mfaContext) {
      return {
        containsControl: false,
        intersectsControl: false,
        coversControlCenter: false
      };
    }
    const rect = element.getBoundingClientRect();
    return {
      containsControl: element.contains(mfaContext.control),
      intersectsControl: rectanglesIntersect(rect, mfaContext.rect),
      coversControlCenter: rectangleCoversPoint(rect, mfaContext.center)
    };
  }

  function candidateMetadata(element, kinds, mfaContext) {
    const relation = candidateRelation(element, mfaContext);
    const svgSummary = descendantSvgMetadata(element);
    return {
      kinds,
      tag: element.tagName.toLowerCase(),
      role: safeAttribute(element, "role"),
      stableAttributes: stableAttributes(element),
      classTokens: Array.from(element.classList).slice(0, 6).map((token) => redactText(token, 60)),
      computed: computedMetadata(element),
      bounds: bounds(element),
      textExcerpt: safeText(element, 360),
      ancestors: ancestorMetadata(element),
      controls: controlsInside(element),
      renderedButtonCount: renderedDescendantCount(element, 'button,[role="button"]'),
      renderedInputCount: renderedDescendantCount(element, "input,textarea"),
      descendantSvgCount: svgSummary.descendantSvgCount,
      descendantSvgs: svgSummary.descendantSvgs,
      containsControl: relation.containsControl,
      intersectsControl: relation.intersectsControl,
      coversControlCenter: relation.coversControlCenter
    };
  }

  function candidateRank(candidate) {
    const zIndex = Number.parseFloat(candidate.computed.zIndex);
    return [
      Number(candidate.coversControlCenter),
      Number(candidate.containsControl),
      Number(candidate.intersectsControl),
      Number(candidate.kinds.includes("semantic-popup")),
      Number(candidate.kinds.includes("hit-test-path")),
      Number.isFinite(zIndex) ? zIndex : -1
    ];
  }

  function compareCandidates(first, second) {
    const firstRank = candidateRank(first);
    const secondRank = candidateRank(second);
    for (let index = 0; index < firstRank.length; index += 1) {
      if (firstRank[index] !== secondRank[index]) return secondRank[index] - firstRank[index];
    }
    return 0;
  }

  function collectCandidates(mfaContext, viewportCenter) {
    const candidates = new Map();
    const include = (element, kind) => {
      if (!isRendered(element)) return;
      const kinds = candidates.get(element) || [];
      if (!kinds.includes(kind)) kinds.push(kind);
      candidates.set(element, kinds);
    };

    const includeFixedOrSemantic = (element, fromHitTest) => {
      if (element.matches(SEMANTIC_POPUP_SELECTOR)) include(element, "semantic-popup");
      const position = getComputedStyle(element).position;
      if (position === "fixed" || position === "sticky") {
        include(element, "fixed-or-sticky-overlay");
        if (fromHitTest) include(element, "hit-test-path");
      }
    };

    for (const element of Array.from(document.querySelectorAll(SEMANTIC_POPUP_SELECTOR)).slice(0, MAX_SEMANTIC_CANDIDATES)) {
      include(element, "semantic-popup");
    }
    const allElements = document.querySelectorAll("*");
    const inspectEdge = (start, end) => {
      for (let index = start; index < end; index += 1) {
        includeFixedOrSemantic(allElements[index], false);
      }
    };
    const edgeSize = Math.min(MAX_EDGE_SCANNED_ELEMENTS, allElements.length);
    inspectEdge(0, edgeSize);
    inspectEdge(Math.max(edgeSize, allElements.length - edgeSize), allElements.length);

    const hitPoints = [viewportCenter, mfaContext?.center].filter(Boolean);
    for (const point of hitPoints) {
      for (const element of document.elementsFromPoint(point.x, point.y)) {
        includeFixedOrSemantic(element, true);
      }
    }
    return Array.from(candidates.entries())
      .map(([element, kinds]) => candidateMetadata(element, kinds, mfaContext))
      .sort(compareCandidates)
      .slice(0, MAX_CANDIDATES);
  }

  function likelyMfaControl() {
    return Array.from(document.querySelectorAll(MFA_CONTROL_SELECTOR))
      .filter((element) => isRendered(element) && intersectsViewport(element))
      .find((element) => {
        const nearbyText = element.parentElement ? safeText(element.parentElement, 180) : "";
        return MFA_PATTERN.test(`${accessibleText(element)} ${nearbyText}`);
      }) || null;
  }

  function mfaControlContext() {
    const control = likelyMfaControl();
    if (!control) return null;
    const rect = control.getBoundingClientRect();
    return {
      control,
      rect,
      center: {
        x: Math.round(rect.left + (rect.width / 2)),
        y: Math.round(rect.top + (rect.height / 2))
      }
    };
  }

  function pointHitTest(x, y) {
    return document.elementsFromPoint(x, y)
      .slice(0, 8)
      .map((element) => elementMetadata(element));
  }

  function mfaControlSnapshot(mfaContext) {
    if (!mfaContext) return null;
    return {
      control: elementMetadata(mfaContext.control),
      center: mfaContext.center,
      elementsFromPoint: pointHitTest(mfaContext.center.x, mfaContext.center.y)
    };
  }

  function structuralControlMetadata(metadata) {
    return {
      tag: metadata.tag,
      role: metadata.role,
      stableAttributes: metadata.stableAttributes,
      bounds: metadata.bounds,
      input: metadata.input || null,
      descendantSvgCount: metadata.descendantSvgCount,
      descendantSvgs: metadata.descendantSvgs
    };
  }

  function structuralSignature(candidates, mfaContext) {
    return JSON.stringify({
      candidates: candidates.map((candidate) => ({
        kinds: candidate.kinds,
        tag: candidate.tag,
        role: candidate.role,
        stableAttributes: candidate.stableAttributes,
        computed: candidate.computed,
        bounds: candidate.bounds,
        containsControl: candidate.containsControl,
        intersectsControl: candidate.intersectsControl,
        coversControlCenter: candidate.coversControlCenter,
        controls: candidate.controls.map(structuralControlMetadata),
        renderedButtonCount: candidate.renderedButtonCount,
        renderedInputCount: candidate.renderedInputCount,
        descendantSvgCount: candidate.descendantSvgCount,
        descendantSvgs: candidate.descendantSvgs
      })),
      mfaControl: mfaContext ? structuralControlMetadata(elementMetadata(mfaContext.control)) : null
    });
  }

  function pageMetadata() {
    return {
      origin: redactText(window.location.origin, 180),
      pathname: redactText(window.location.pathname, 180),
      title: redactText(document.title, 240),
      language: redactText(document.documentElement.lang || "", 40)
    };
  }

  function capture(reason) {
    if (stopped || captureCount >= MAX_CAPTURES) {
      if (captureCount >= MAX_CAPTURES) stop();
      return null;
    }
    const viewportCenter = {
      x: Math.round(window.innerWidth / 2),
      y: Math.round(window.innerHeight / 2)
    };
    const mfaContext = mfaControlContext();
    const popupCandidates = collectCandidates(mfaContext, viewportCenter);
    const signature = structuralSignature(popupCandidates, mfaContext);
    if (reason === "mutation" && signature === lastStructuralSignature) return null;
    captureCount += 1;
    const active = document.activeElement;
    const report = {
      version: "GLA_MFA_POPUP_DIAGNOSTIC_V1",
      captureNumber: captureCount,
      reason,
      capturedAt: new Date().toISOString(),
      safety: SAFETY,
      limitations: LIMITATIONS,
      page: pageMetadata(),
      viewport: {
        width: Math.round(window.innerWidth),
        height: Math.round(window.innerHeight),
        center: viewportCenter,
        centerElementsFromPoint: pointHitTest(viewportCenter.x, viewportCenter.y)
      },
      popupCandidates,
      likelyAuthenticatorMfaControl: mfaControlSnapshot(mfaContext),
      activeElement: active instanceof Element ? elementMetadata(active) : null
    };
    console.log(MARKER + JSON.stringify(report));
    lastStructuralSignature = signature;
    if (captureCount >= MAX_CAPTURES) stop();
    return report;
  }

  function scheduleMutationCapture() {
    if (stopped || captureCount >= MAX_CAPTURES) return;
    if (mutationTimer !== null) window.clearTimeout(mutationTimer);
    mutationTimer = window.setTimeout(() => {
      mutationTimer = null;
      capture("mutation");
    }, MUTATION_DEBOUNCE_MS);
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    if (mutationTimer !== null) window.clearTimeout(mutationTimer);
    if (autoStopTimer !== null) window.clearTimeout(autoStopTimer);
    if (observer) observer.disconnect();
  }

  observer = new MutationObserver(scheduleMutationCapture);
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["class", "style", "role", "aria-modal", "aria-live", "aria-label", "aria-labelledby", "data-state"]
  });
  autoStopTimer = window.setTimeout(stop, AUTO_STOP_MS);
  window.__GLA_MFA_POPUP_DIAGNOSTIC__ = {
    capture: () => capture("manual"),
    stop
  };
  capture("immediate");
})();
