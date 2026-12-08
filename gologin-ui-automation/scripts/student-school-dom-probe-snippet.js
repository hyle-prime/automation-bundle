// Run in the services.sheerid.com iframe Console. This only observes the DOM.
(() => {
  'use strict';
  const MARKER = 'GLA_SCHOOL_DOM_PROBE_V1';
  const API = '__GLA_SCHOOL_DOM_PROBE__';
  const MAX_ROWS = 80;
  const MAX_OBSERVE_MS = 60000;
  if (!['https://services.sheerid.com', 'https://my.sheerid.com', 'https://verify.sheerid.com'].includes(location.origin)) {
    console.warn('Select the SheerID iframe in the Console context menu. No observer was started.');
    return;
  }
  const previous = globalThis[API];
  if (previous?.captureId === MARKER && typeof previous.stop === 'function') previous.stop();
  const initial = [...document.querySelectorAll('#sid-college-name')];
  const original = initial.length === 1 && initial[0] instanceof HTMLInputElement ? initial[0] : null;
  const originalForm = original?.form || null;
  const startedAt = new Date().toISOString();
  const rows = [];
  let stopped = false;
  let inputEvents = 0;
  let discardedRows = 0;
  const ordinals = new WeakMap();
  let nextOrdinal = 0;
  const ordinal = element => {
    if (!element) return null;
    if (!ordinals.has(element)) ordinals.set(element, ++nextOrdinal);
    return ordinals.get(element);
  };
  let lastState;
  let timer;
  let observer;
  const rendered = element => {
    if (!element?.isConnected || !element.getClientRects().length) return false;
    const style = getComputedStyle(element);
    return style.display !== 'none' && style.visibility !== 'hidden' && style.visibility !== 'collapse'
      && Number(style.opacity || '1') > 0;
  };
  const metadata = element => {
    const rect = element.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const inViewport = x >= 0 && y >= 0 && x < innerWidth && y < innerHeight;
    const hit = rendered(element) && inViewport ? document.elementFromPoint(x, y) : null;
    return {
      nodeOrdinal: ordinal(element),
      formOrdinal: ordinal(element.form),
      input: element instanceof HTMLInputElement,
      originalNode: element === original,
      connected: Boolean(element.isConnected),
      hasForm: Boolean(element.form),
      formConnected: Boolean(element.form?.isConnected),
      sameOriginalForm: Boolean(originalForm && element.form === originalForm),
      rendered: rendered(element),
      focused: document.activeElement === element,
      disabled: Boolean(element.disabled),
      readOnly: Boolean(element.readOnly),
      ariaDisabled: element.getAttribute('aria-disabled') === 'true',
      inert: Boolean(element.closest('[inert]')),
      automationMarkerPresent: element.hasAttribute('data-gla-trusted-target'),
      centerInViewport: inViewport,
      hitSelfOrDescendant: Boolean(hit && (hit === element || element.contains(hit)))
    };
  };
  const state = () => {
    const candidates = [...document.querySelectorAll('#sid-college-name')];
    return {
      candidateCount: candidates.length,
      inputEvents,
      original: {
        nodeOrdinal: ordinal(original),
        formOrdinal: ordinal(originalForm),
        presentAtStart: Boolean(original),
        connected: Boolean(original?.isConnected),
        hadFormAtStart: Boolean(originalForm),
        originalFormConnected: Boolean(originalForm?.isConnected),
        currentFormStillOriginal: Boolean(originalForm && original?.form === originalForm)
      },
      candidates: candidates.slice(0, 5).map(metadata)
    };
  };
  const baseline = state();
  const record = event => {
    if (stopped) return;
    const current = state();
    const signature = JSON.stringify(current);
    if (event === 'mutation' && signature === lastState) return;
    lastState = signature;
    rows.push({ event, at: new Date().toISOString(), ...current });
    if (rows.length > MAX_ROWS) { rows.shift(); discardedRows++; }
  };
  const onInput = event => {
    if (!(event.target instanceof HTMLInputElement) || event.target.id !== 'sid-college-name') return;
    // Never read event.data, keys, input values, text, or form content.
    inputEvents++;
    record('input');
  };
  const snapshot = () => ({
    capture: MARKER,
    capturedAt: new Date().toISOString(),
    startedAt,
    stopped,
    maxObserveMs: MAX_OBSERVE_MS,
    maxRetainedRows: MAX_ROWS,
    discardedRows,
    safety: {
      inputValuesRead: false, inputEventDataRead: false, textOrHtmlRead: false,
      cookiesOrStorageRead: false, networkRead: false, urlsIncluded: false,
      automaticInputOrClicks: false, formSubmission: false
    },
    limitations: [
      'Only this iframe is observed; parent-frame overlays are not inspected.',
      'No value or prefix comparison is made. DOM replacement alone does not establish its cause.',
      'The baseline is the node at probe start, not the node owned by a previous failed task.',
      'Mutations are batched; transient removal and reinsertion within one batch may be missed.'
    ],
    baseline: JSON.parse(JSON.stringify(baseline)),
    current: state(),
    rows: rows.map(row => ({ ...row, original: { ...row.original }, candidates: row.candidates.map(item => ({ ...item })) }))
  });
  const capture = () => {
    const result = snapshot();
    const output = JSON.stringify(result, null, 2);
    console.log(output);
    if (typeof copy === 'function') copy(output);
    return result;
  };
  const stop = () => {
    if (!stopped) {
      record('stop');
      stopped = true;
      observer?.disconnect();
      document.removeEventListener('input', onInput, true);
      clearTimeout(timer);
    }
    return snapshot();
  };
  record('start');
  observer = new MutationObserver(() => record('mutation'));
  observer.observe(document.documentElement, {
    subtree: true, childList: true, attributes: true,
    attributeFilter: ['disabled', 'readonly', 'aria-disabled', 'inert', 'style', 'class', 'hidden', 'form', 'data-gla-trusted-target']
  });
  document.addEventListener('input', onInput, { capture: true, passive: true });
  timer = setTimeout(() => {
    record('expired');
    stop();
  }, MAX_OBSERVE_MS);
  globalThis[API] = Object.freeze({ captureId: MARKER, snapshot, capture, stop });
  console.info(MARKER + ':READY. Read-only observer started for 60 seconds. Use ' + API + '.capture() to copy the report.');
  return snapshot();
})();
