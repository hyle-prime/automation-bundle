import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createContext, runInContext } from 'node:vm';

const source = await readFile(new URL('../scripts/student-school-dom-probe-snippet.js', import.meta.url), 'utf8');
const apiKey = '__GLA_SCHOOL_DOM_PROBE__';
type Metadata = Record<string, boolean | number | null>;
interface State {
  candidateCount: number;
  inputEvents: number;
  original: Metadata;
  candidates: Metadata[];
}
interface Report {
  capture: string;
  capturedAt: string;
  startedAt: string;
  stopped: boolean;
  maxObserveMs: number;
  maxRetainedRows: number;
  discardedRows: number;
  safety: Record<string, boolean>;
  limitations: string[];
  baseline: State;
  current: State;
  rows: (State & { event: string; at: string })[];
}
interface Probe {
  captureId: string;
  snapshot(): Report;
  capture(): Report;
  stop(): Report;
}
const plain = <T>(value: T): T => value === undefined ? value : JSON.parse(JSON.stringify(value));

function harness(options: { origin?: string; initialCount?: number; nonInput?: boolean; withCopy?: boolean } = {}) {
  const violations: string[] = [];
  const forbidden = (name: string): never => {
    violations.push(name);
    throw new Error(`Forbidden probe access: ${name}`);
  };
  const poison = (object: object, names: string[]) => {
    for (const name of names) Object.defineProperty(object, name, {
      get: () => forbidden(`read ${name}`), set: () => forbidden(`write ${name}`)
    });
  };
  const readonly = <T extends object>(object: T): T => new Proxy(object, {
    set: (_target, property) => forbidden(`write ${String(property)}`),
    defineProperty: (_target, property) => forbidden(`define ${String(property)}`),
    deleteProperty: (_target, property) => forbidden(`delete ${String(property)}`)
  });
  const methods = (object: object, names: string[]) => {
    for (const name of names) Object.defineProperty(object, name, { value: () => forbidden(`call ${name}`) });
  };
  function makeForm() {
    const state = { connected: true };
    const form = { get isConnected() { return state.connected; } };
    poison(form, ['value', 'textContent', 'innerHTML', 'elements']);
    methods(form, ['submit', 'requestSubmit', 'reset', 'setAttribute', 'removeAttribute']);
    return { form: readonly(form), state };
  }
  const originalForm = makeForm();
  const attributes = ['aria-disabled', 'data-gla-trusted-target'];
  interface NodeState {
    connected: boolean;
    form: typeof originalForm.form | null;
    id: string;
    disabled: boolean;
    readOnly: boolean;
    inert: boolean;
    marker: boolean;
    ariaDisabled: boolean;
    rects: boolean;
    display: string;
    visibility: string;
    opacity: string;
    left: number;
  }
  class Element {
    constructor(readonly state: NodeState) {}
    get isConnected() { return this.state.connected; }
    get form() { return this.state.form; }
    get id() { return this.state.id; }
    get disabled() { return this.state.disabled; }
    get readOnly() { return this.state.readOnly; }
    getAttribute(name: string) {
      assert.ok(attributes.includes(name), `Unexpected attribute read: ${name}`);
      return name === 'aria-disabled' && this.state.ariaDisabled ? 'true' : null;
    }
    hasAttribute(name: string) {
      assert.ok(attributes.includes(name), `Unexpected attribute presence read: ${name}`);
      return name === 'data-gla-trusted-target' && this.state.marker;
    }
    closest(selector: string) { assert.equal(selector, '[inert]'); return this.state.inert ? {} : null; }
    getClientRects() { return this.state.rects ? [{}] : []; }
    getBoundingClientRect() { return { left: this.state.left, top: 10, width: 100, height: 20 }; }
    contains(node: unknown) { return node === this || node === descendant; }
  }
  class Input extends Element {}
  poison(Element.prototype, ['value', 'textContent', 'innerHTML', 'outerHTML', 'innerText']);
  methods(Element.prototype, ['focus', 'blur', 'click', 'setAttribute', 'removeAttribute', 'dispatchEvent',
    'appendChild', 'remove', 'replaceWith', 'insertAdjacentHTML', 'scrollIntoView']);
  function makeNode(form: typeof originalForm.form | null = originalForm.form, nonInput = false) {
    const state: NodeState = {
      connected: true, form, id: 'sid-college-name', disabled: false, readOnly: false,
      inert: false, marker: false, ariaDisabled: false, rects: true, display: 'block',
      visibility: 'visible', opacity: '1', left: 10
    };
    return { node: readonly(nonInput ? new Element(state) : new Input(state)), state };
  }
  const first = makeNode(originalForm.form, options.nonInput);
  let candidates = Array.from({ length: options.initialCount ?? 1 }, (_unused, index) => index === 0 ? first.node : makeNode().node);
  let focused: Element | null = null;
  const descendant = {};
  let hit: unknown = first.node;
  type Listener = (event: { target: unknown }) => void;
  const listeners = new Set<Listener>();
  const listenerAdds: { type: string; options: unknown }[] = [];
  const listenerRemoves: { type: string; capture: unknown }[] = [];
  const root = readonly({});
  const document = {
    documentElement: root,
    get activeElement() { return focused; },
    querySelectorAll(selector: string) { assert.equal(selector, '#sid-college-name'); return [...candidates]; },
    elementFromPoint(x: number, y: number) { assert.ok(Number.isFinite(x) && Number.isFinite(y)); return hit; },
    addEventListener(type: string, listener: Listener, listenerOptions: unknown) {
      assert.equal(type, 'input');
      listenerAdds.push({ type, options: plain(listenerOptions) }); listeners.add(listener);
    },
    removeEventListener(type: string, listener: Listener, capture: unknown) {
      assert.equal(type, 'input'); listenerRemoves.push({ type, capture }); listeners.delete(listener);
    }
  };
  poison(document, ['cookie', 'textContent', 'innerHTML', 'body', 'URL']);
  methods(document, ['write', 'createElement', 'execCommand']);
  const observers: Observer[] = [];
  class Observer {
    connected = false;
    disconnects = 0;
    observed: unknown;
    options: unknown;
    constructor(readonly callback: () => void) { observers.push(this); }
    observe(target: unknown, observerOptions: unknown) {
      assert.equal(target, root); this.observed = target; this.options = plain(observerOptions); this.connected = true;
    }
    disconnect() { this.connected = false; this.disconnects++; }
    notify() { if (this.connected) this.callback(); }
  }
  let time = 0;
  let nextTimer = 0;
  const timers = new Map<number, { callback: () => void; at: number }>();
  const cleared: number[] = [];
  const output: { kind: string; text: string }[] = [];
  const copied: string[] = [];
  const location = { origin: options.origin ?? 'https://services.sheerid.com' };
  poison(location, ['href', 'search', 'hash', 'pathname']);
  const globals: Record<string, unknown> = {
    document: readonly(document), location: readonly(location), HTMLInputElement: Input, MutationObserver: Observer,
    innerWidth: 800, innerHeight: 600,
    getComputedStyle: (node: Element) => ({ display: node.state.display, visibility: node.state.visibility, opacity: node.state.opacity }),
    Date: class extends Date { constructor() { super(1_700_000_000_000 + time); } static now() { return 1_700_000_000_000 + time; } },
    setTimeout: (callback: () => void, delay: number) => {
      assert.equal(delay, 60_000); const id = ++nextTimer; timers.set(id, { callback, at: time + delay }); return id;
    },
    clearTimeout: (id: number) => { cleared.push(id); timers.delete(id); },
    console: Object.fromEntries(['info', 'warn', 'log', 'error', 'table'].map(kind => [kind,
      (...args: unknown[]) => { assert.equal(args.length, 1); assert.equal(typeof args[0], 'string'); output.push({ kind, text: args[0] as string }); }])),
    fetch: () => forbidden('fetch'), XMLHttpRequest: function () { forbidden('XMLHttpRequest'); },
    WebSocket: function () { forbidden('WebSocket'); }, EventSource: function () { forbidden('EventSource'); },
    setInterval: () => forbidden('setInterval')
  };
  poison(globals, ['localStorage', 'sessionStorage', 'indexedDB', 'chrome', 'navigator', 'parent', 'top']);
  if (options.withCopy !== false) globals.copy = (value: string) => copied.push(value);
  const context = createContext(globals);
  const run = () => plain(runInContext(source, context, { timeout: 1000 }) as Report | undefined);
  const emitInput = (target: unknown = first.node) => {
    const event = { target };
    poison(event, ['data', 'key', 'code', 'inputType']);
    methods(event, ['preventDefault', 'stopPropagation', 'stopImmediatePropagation']);
    for (const listener of [...listeners]) listener(event);
  };
  return {
    run, api: () => globals[apiKey] as Probe | undefined,
    snapshot: () => plain((globals[apiKey] as Probe).snapshot()),
    makeNode, makeForm, first, originalForm, observers, timers, cleared, listeners, listenerAdds, listenerRemoves,
    output, copied, violations, descendant,
    candidates: (nodes: Element[]) => { candidates = nodes; },
    focus: (node: Element | null) => { focused = node; }, hit: (node: unknown) => { hit = node; },
    mutate: () => { for (const observer of observers) observer.notify(); }, emitInput,
    advance: (milliseconds: number) => {
      time += milliseconds;
      for (const [id, timer] of [...timers]) if (timer.at <= time) { timers.delete(id); timer.callback(); }
    }
  };
}

function assertSafe(report: Report) {
  assert.equal(report.capture, 'GLA_SCHOOL_DOM_PROBE_V1');
  assert.ok(Number.isFinite(Date.parse(report.capturedAt)));
  assert.ok(Number.isFinite(Date.parse(report.startedAt)));
  for (const value of Object.values(report.safety)) assert.equal(value, false);
  for (const state of [report.baseline, report.current, ...report.rows]) {
    assert.ok(Number.isInteger(state.candidateCount) && state.candidateCount >= 0);
    assert.ok(Number.isInteger(state.inputEvents) && state.inputEvents >= 0);
    for (const item of [state.original, ...state.candidates]) {
      for (const [key, value] of Object.entries(item)) {
        if (key === 'nodeOrdinal' || key === 'formOrdinal') {
          assert.ok(value === null || (typeof value === 'number' && Number.isInteger(value) && value > 0));
        } else assert.equal(typeof value, 'boolean', key);
      }
    }
  }
  assert.ok(report.rows.length <= 80);
  for (const row of report.rows) {
    assert.ok(['start', 'input', 'mutation', 'expired', 'stop'].includes(row.event));
    assert.ok(Number.isFinite(Date.parse(row.at)));
  }
}

test('school DOM probe observes passively, exports finite metadata, and never accesses sensitive state or mutates DOM', () => {
  const h = harness();
  const initial = h.run()!;
  assert.deepEqual(initial.baseline, initial.current);
  assert.equal(initial.current.candidateCount, 1);
  assert.equal(initial.current.original.presentAtStart, true);
  assert.equal(initial.current.candidates[0].originalNode, true);
  assert.equal(initial.current.candidates[0].sameOriginalForm, true);
  assert.equal(initial.current.candidates[0].hitSelfOrDescendant, true);
  assert.deepEqual(h.listenerAdds, [{ type: 'input', options: { capture: true, passive: true } }]);
  const observerOptions = h.observers[0].options as { attributes: boolean; subtree: boolean; childList: boolean; attributeFilter: string[] };
  assert.equal(observerOptions.attributes, true);
  assert.equal(observerOptions.subtree, true);
  assert.equal(observerOptions.childList, true);
  assert.ok(!observerOptions.attributeFilter.includes('value'));
  h.emitInput(); h.first.state.disabled = true; h.mutate();
  const captured = plain(h.api()!.capture());
  assertSafe(captured);
  assert.equal(captured.current.inputEvents, 1);
  assert.equal(captured.current.candidates[0].disabled, true);
  assert.deepEqual(JSON.parse(h.copied[0]), captured);
  assert.deepEqual(JSON.parse(h.output.find(item => item.kind === 'log')!.text), captured);
  h.api()!.stop();
  assert.deepEqual(h.violations, []);
});

test('school DOM probe distinguishes same-form replacements and permanently disconnected original forms', () => {
  const h = harness(); h.run();
  const baseline = h.snapshot().baseline;
  h.first.state.connected = false; h.first.state.form = null;
  const second = h.makeNode(); h.candidates([second.node]); h.hit(second.node); h.mutate();
  const sameForm = h.snapshot();
  assert.equal(sameForm.current.original.connected, false);
  assert.equal(sameForm.current.original.originalFormConnected, true);
  assert.equal(sameForm.current.original.currentFormStillOriginal, false);
  assert.equal(sameForm.current.candidates[0].originalNode, false);
  assert.equal(sameForm.current.candidates[0].sameOriginalForm, true);
  assert.equal(sameForm.current.candidates[0].formOrdinal, baseline.original.formOrdinal);
  const third = h.makeNode(); second.state.connected = false;
  h.candidates([third.node]); h.hit(third.node); h.mutate();
  const next = h.snapshot();
  assert.notEqual(next.current.candidates[0].nodeOrdinal, sameForm.current.candidates[0].nodeOrdinal);
  assert.equal(next.rows.length, sameForm.rows.length + 1, 'identical-looking replacement must not be deduplicated');
  h.originalForm.state.connected = false;
  const differentForm = h.makeForm(); const fourth = h.makeNode(differentForm.form);
  h.candidates([fourth.node]); h.hit(fourth.node); h.mutate();
  const disconnected = h.snapshot();
  assert.equal(disconnected.current.original.originalFormConnected, false);
  assert.equal(disconnected.current.candidates[0].sameOriginalForm, false);
  assert.equal(disconnected.current.candidates[0].formConnected, true);
  assert.notEqual(disconnected.current.candidates[0].formOrdinal, baseline.original.formOrdinal);
  assert.deepEqual(disconnected.baseline, baseline);
  assertSafe(disconnected); assert.deepEqual(h.violations, []);
});

test('school DOM probe reports hidden, disabled, readonly, inert, unfocused, covered, and offscreen metadata accurately', () => {
  const h = harness(); h.run();
  for (const patch of [{ rects: false }, { display: 'none' }, { visibility: 'hidden' }, { visibility: 'collapse' }, { opacity: '0' }]) {
    Object.assign(h.first.state, { rects: true, display: 'block', visibility: 'visible', opacity: '1' }, patch);
    h.mutate();
    assert.equal(h.snapshot().current.candidates[0].rendered, false);
    assert.equal(h.snapshot().current.candidates[0].hitSelfOrDescendant, false);
  }
  Object.assign(h.first.state, { rects: true, display: 'block', visibility: 'visible', opacity: '1',
    disabled: true, readOnly: true, inert: true, marker: true, ariaDisabled: true });
  h.focus(h.first.node); h.hit(h.descendant); h.mutate();
  const metadata = h.snapshot().current.candidates[0];
  for (const key of ['rendered', 'focused', 'disabled', 'readOnly', 'inert', 'ariaDisabled', 'automationMarkerPresent', 'hitSelfOrDescendant']) assert.equal(metadata[key], true, key);
  h.focus(null); h.hit({}); h.mutate();
  assert.equal(h.snapshot().current.candidates[0].focused, false);
  assert.equal(h.snapshot().current.candidates[0].hitSelfOrDescendant, false);
  h.first.state.left = 900; h.mutate();
  assert.equal(h.snapshot().current.candidates[0].centerInViewport, false);
  assertSafe(h.snapshot()); assert.deepEqual(h.violations, []);
});

test('school DOM probe never selects an ambiguous, missing, or non-input initial baseline', () => {
  for (const options of [{ initialCount: 0 }, { initialCount: 2 }, { nonInput: true }]) {
    const h = harness(options); const report = h.run()!;
    assert.equal(report.baseline.original.presentAtStart, false);
    assert.equal(report.baseline.original.nodeOrdinal, null);
    assert.equal(report.baseline.original.formOrdinal, null);
    assert.equal(report.current.candidateCount, options.initialCount ?? 1);
    for (const node of report.current.candidates) {
      assert.equal(node.originalNode, false); assert.equal(node.sameOriginalForm, false);
    }
    const replacement = h.makeNode(); h.candidates([replacement.node]); h.mutate();
    assert.equal(h.snapshot().current.original.presentAtStart, false, 'a later unique candidate must not redefine the baseline');
    assertSafe(h.snapshot()); assert.deepEqual(h.violations, []);
  }
});

test('school DOM probe bounds candidates, deduplicates unchanged mutations, and filters unrelated input events', () => {
  const h = harness(); h.run(); h.mutate(); h.mutate();
  assert.equal(h.snapshot().rows.length, 1);
  const unrelated = h.makeNode(); unrelated.state.id = 'another-field';
  h.emitInput(unrelated.node); h.emitInput({ id: 'sid-college-name' });
  assert.equal(h.snapshot().current.inputEvents, 0);
  h.candidates(Array.from({ length: 8 }, () => h.makeNode().node)); h.mutate();
  assert.equal(h.snapshot().current.candidateCount, 8);
  assert.equal(h.snapshot().current.candidates.length, 5);
  h.candidates([]); h.mutate();
  assert.equal(h.snapshot().current.candidateCount, 0);
  assertSafe(h.snapshot()); assert.deepEqual(h.violations, []);
});

test('school DOM probe keeps node identity when its form disconnects and reports missing form without inventing a baseline', () => {
  const h = harness(); h.run();
  h.originalForm.state.connected = false; h.mutate();
  const disconnected = h.snapshot().current;
  assert.equal(disconnected.original.originalFormConnected, false);
  assert.equal(disconnected.candidates[0].originalNode, true);
  assert.equal(disconnected.candidates[0].sameOriginalForm, true);
  assert.equal(disconnected.candidates[0].formConnected, false);
  const noForm = harness(); noForm.first.state.form = null; noForm.run();
  const report = noForm.snapshot();
  assert.equal(report.baseline.original.presentAtStart, true);
  assert.equal(report.baseline.original.hadFormAtStart, false);
  assert.equal(report.baseline.original.formOrdinal, null);
  assert.equal(report.current.candidates[0].hasForm, false);
  assert.equal(report.current.candidates[0].formConnected, false);
  assert.equal(report.current.candidates[0].sameOriginalForm, false);
  assertSafe(report);
  assert.deepEqual(h.violations, []); assert.deepEqual(noForm.violations, []);
});

test('school DOM probe preserves baseline beyond 80 notifications and returns independent snapshots', () => {
  const h = harness(); h.run(); const baseline = h.snapshot().baseline;
  for (let i = 0; i < 100; i++) h.emitInput();
  const report = h.snapshot();
  assert.equal(report.rows.length, 80);
  assert.equal(report.maxRetainedRows, 80);
  assert.equal(report.discardedRows, 21);
  assert.equal(report.current.inputEvents, 100);
  assert.equal(report.rows[0].inputEvents, 21);
  assert.deepEqual(report.baseline, baseline);
  const writable = h.api()!.snapshot();
  writable.baseline.original.presentAtStart = false;
  writable.baseline.candidates[0].nodeOrdinal = 999;
  writable.baseline.candidates.splice(0);
  writable.rows[0].original.presentAtStart = false;
  writable.rows[0].candidates[0].connected = false;
  writable.rows.splice(0);
  writable.current.candidates[0].nodeOrdinal = 999;
  assert.deepEqual(h.snapshot(), report);
  h.api()!.stop();
  assert.equal(h.snapshot().discardedRows, 22);
  assert.deepEqual(h.snapshot().baseline, baseline);
  assertSafe(h.snapshot()); assert.deepEqual(h.violations, []);
});

test('school DOM probe stop disconnects and removes the exact listener, clears expiry, and is idempotent', () => {
  const h = harness(); h.run();
  const stopped = plain(h.api()!.stop());
  assert.equal(stopped.stopped, true);
  assert.equal(stopped.rows.at(-1)!.event, 'stop');
  assert.equal(h.observers[0].disconnects, 1);
  assert.equal(h.observers[0].connected, false);
  assert.equal(h.listeners.size, 0);
  assert.deepEqual(h.listenerRemoves, [{ type: 'input', capture: true }]);
  assert.equal(h.timers.size, 0); assert.deepEqual(h.cleared, [1]);
  h.emitInput(); h.mutate(); h.advance(60_000);
  assert.deepEqual(h.snapshot().rows, stopped.rows);
  assert.deepEqual(plain(h.api()!.stop()).rows, stopped.rows);
  assert.equal(h.observers[0].disconnects, 1);
  assert.equal(h.listenerRemoves.length, 1);
  assert.deepEqual(h.violations, []);
});

test('school DOM probe expires at exactly 60 seconds with expired and stop terminal rows', () => {
  const h = harness(); h.run(); h.advance(59_999);
  assert.equal(h.snapshot().stopped, false);
  assert.equal(h.observers[0].connected, true);
  h.advance(1);
  const report = h.snapshot();
  assert.equal(report.maxObserveMs, 60_000);
  assert.equal(report.stopped, true);
  assert.deepEqual(report.rows.map(row => row.event), ['start', 'expired', 'stop']);
  assert.equal(Date.parse(report.rows[1].at) - Date.parse(report.startedAt), 60_000);
  assert.equal(h.observers[0].disconnects, 1);
  assert.equal(h.listeners.size, 0); assert.equal(h.timers.size, 0);
  assert.deepEqual(h.listenerRemoves, [{ type: 'input', capture: true }]);
  h.emitInput(); h.mutate(); h.advance(60_000);
  assert.deepEqual(h.snapshot().rows, report.rows);
  assertSafe(report); assert.deepEqual(h.violations, []);
});

test('school DOM probe duplicate invocation stops the prior instance and retains only one active observer', () => {
  const h = harness(); h.run(); const previous = h.api()!;
  h.emitInput(); h.advance(10_000);
  const replacement = h.makeNode(); h.first.state.connected = false;
  h.candidates([replacement.node]); h.run();
  assert.notEqual(h.api(), previous);
  assert.equal(previous.snapshot().stopped, true);
  assert.equal(previous.snapshot().rows.at(-1)!.event, 'stop');
  assert.equal(h.observers[0].disconnects, 1);
  assert.equal(h.observers[1].connected, true);
  assert.equal(h.listeners.size, 1); assert.equal(h.timers.size, 1);
  assert.equal(h.snapshot().baseline.original.presentAtStart, true);
  assert.equal(h.snapshot().baseline.candidates[0].originalNode, true);
  assert.equal(h.snapshot().current.inputEvents, 0);
  h.emitInput(replacement.node);
  assert.equal(h.snapshot().current.inputEvents, 1);
  assert.equal(previous.snapshot().current.inputEvents, 1);
  h.advance(50_000); assert.equal(h.snapshot().stopped, false);
  h.advance(10_000); assert.equal(h.snapshot().stopped, true);
  assert.equal(h.observers[1].disconnects, 1);
  assert.deepEqual(h.violations, []);
});

test('school DOM probe starts only in allowed origins and capture works without console copy', () => {
  for (const origin of ['https://chatgpt.com', 'https://services.sheerid.com.evil.invalid', 'http://services.sheerid.com']) {
    const h = harness({ origin }); h.run();
    assert.equal(h.api(), undefined); assert.equal(h.observers.length, 0);
    assert.equal(h.listeners.size, 0); assert.equal(h.timers.size, 0);
    assert.equal(h.output[0].kind, 'warn'); assert.deepEqual(h.violations, []);
  }
  for (const origin of ['https://services.sheerid.com', 'https://my.sheerid.com', 'https://verify.sheerid.com']) {
    const h = harness({ origin, withCopy: false }); h.run();
    assertSafe(plain(h.api()!.capture())); assert.equal(h.copied.length, 0);
    h.api()!.stop(); assert.deepEqual(h.violations, []);
  }
});
