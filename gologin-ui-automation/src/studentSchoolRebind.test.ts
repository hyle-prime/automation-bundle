import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createContext, runInContext } from 'node:vm';

const source = (await readFile(new URL('../extensions/chatgpt-login-helper/student_content.js', import.meta.url), 'utf8')).replace(/\r\n/g, '\n');
function between(start: string, end: string) {
  const first = source.indexOf(start);
  const last = source.indexOf(end, first + start.length);
  assert.ok(first >= 0 && last > first, 'production extraction boundaries must exist');
  return source.slice(first, last);
}
const helpers = between('  const visible =', '  const normalize =')
  + between('  const inputReasons =', '  const one =');
const recovery = between('    const originalFormAvailable =', '    const id =')
  + between('    const validateReboundSchoolInput =', '    const guard =');
const cleanup = between('      for (const [owned,original] of markers)', '\n    }\n  }\n  const set =');
const allowed = { reason: 'student_dom_transport', inputDispatched: false, fallbackAllowed: true };
const marker = 'data-gla-trusted-target';

function harness(formless = false) {
  const form = { isConnected: true };
  const document = {
    activeElement: undefined as Input | undefined,
    querySelectorAll: (selector: string) => { assert.equal(selector, '#sid-college-name'); return candidates; },
    elementFromPoint: (_x: number, _y: number): unknown => hit ?? candidates[0]
  };
  class Input {
    isConnected = true;
    form: typeof form | null = formless ? null : form;
    type = 'text';
    value = 'sample';
    disabled = false;
    readOnly = false;
    inert = false;
    rendered = true;
    hidden = false;
    focuses = 0;
    onFocus = () => {};
    attributes = new Map<string, string>();
    getAttribute(name: string) { return this.attributes.get(name) ?? null; }
    hasAttribute(name: string) { return this.attributes.has(name); }
    setAttribute(name: string, value: string) { this.attributes.set(name, value); }
    removeAttribute(name: string) { this.attributes.delete(name); }
    closest(selector: string) { assert.equal(selector, '[inert]'); return this.inert ? {} : null; }
    getClientRects() { return this.rendered ? [{}] : []; }
    getBoundingClientRect() { return { left: 0, top: 0, width: 20, height: 20 }; }
    contains(other: unknown) { return other === this; }
    focus(options: unknown) {
      assert.equal(JSON.stringify(options), '{"preventScroll":true}');
      this.focuses++; document.activeElement = this; this.onFocus();
    }
  }
  const old = new Input(); old.isConnected = false; old.setAttribute(marker, 'local-token');
  const candidate = new Input();
  let candidates = [candidate];
  let hit: unknown;
  const calls: any[] = [];
  const traces: string[] = [];
  const state = {
    action: 'fill', field: 'school', element: old,
    target: { element: old, transport: 'dom', focusChanged: false, sessionId: 'local-session' },
    rebindCount: 0, originalForm: formless ? null : form, originalType: 'text', submitted: false,
    fillSessionId: 'local-session', payload: { sessionId: 'local-session', value: 'sample' },
    id: { verificationId: 'verification', programId: 'program' },
    currentIdentity: { verificationId: 'verification', programId: 'program' } as object | null,
    markers: new Map<Input, string | null>([[old, null]]), attribute: marker, token: 'local-token',
    HTMLInputElement: Input, document,
    getComputedStyle: (input: Input) => ({ visibility: input.hidden ? 'hidden' : 'visible' }),
    identity: (): object | null => state.currentIdentity,
    trace: (event: string) => traces.push(event),
    authorize: async (): Promise<object> => allowed,
    chrome: { runtime: { sendMessage: async (message: any) => { calls.push(message); return state.authorize(); } } },
    recover: undefined as unknown as (old: Input, expected: string | null) => Promise<Input>,
    validate: undefined as unknown as (candidate: Input) => void
  };
  const context = createContext(state);
  runInContext(helpers + recovery + '\nglobalThis.recover = recoverSchoolInput; globalThis.validate = validateReboundSchoolInput;', context);
  return { state, old, candidate, form, calls, traces, Input,
    candidates: (inputs: Input[]) => { candidates = inputs; },
    cover: () => { hit = {}; }, cleanup: () => runInContext(cleanup, context) };
}
type Harness = ReturnType<typeof harness>;
async function rejected(h: Harness, reason = 'student_input_target_changed', expected: string | null = 'sample') {
  await assert.rejects(h.state.recover(h.old, expected), (error: any) => error.inputReason === reason);
}
function untouched(h: Harness) {
  assert.equal(h.candidate.focuses, 0);
  assert.equal(h.state.element === h.old, true);
  assert.equal(h.state.target.element === h.old, true);
  assert.equal(h.state.rebindCount, 0);
  assert.equal(h.state.markers.size, 1);
  assert.equal(h.candidate.hasAttribute(marker), false);
  assert.equal(h.traces.length, 0);
}

test('school recovery adopts only the same-form replacement preserving the exact prefix', async () => {
  const h = harness();
  assert.equal(await h.state.recover(h.old, 'sample') === h.candidate, true);
  assert.equal(h.state.element === h.candidate, true);
  assert.equal(h.state.target.element === h.candidate, true);
  assert.equal(h.candidate.value === h.old.value, true);
  assert.equal(h.candidate.focuses, 1);
  assert.equal(h.candidate.getAttribute(marker) === h.state.token, true);
  assert.equal(h.state.rebindCount, 1);
  assert.deepEqual(h.traces, ['rebound']);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].namespace, 'operator.student.trustedFill');
  assert.equal(h.calls[0].payload.value, undefined);
});

test('school recovery adopts a unique form-less replacement preserving the exact prefix', async () => {
  const h = harness(true);
  assert.equal(h.old.form, null);
  assert.equal(h.candidate.form, null);
  assert.equal(await h.state.recover(h.old, 'sample') === h.candidate, true);
  assert.equal(h.state.element === h.candidate, true);
  assert.equal(h.state.target.element === h.candidate, true);
  assert.equal(h.candidate.value, 'sample');
  assert.equal(h.candidate.focuses, 1);
  assert.equal(h.candidate.getAttribute(marker), h.state.token);
  assert.equal(h.state.rebindCount, 1);
  assert.deepEqual(h.traces, ['rebound']);
  assert.equal(h.calls.length, 1);
});

test('form-less recovery rejects a replacement that enters a form context', async () => {
  const h = harness(true); h.candidate.form = h.form;
  await rejected(h); untouched(h); assert.equal(h.calls.length, 1);
});

test('school recovery permits at most two replacements', async () => {
  const h = harness();
  const first = await h.state.recover(h.old, 'sample'); first.isConnected = false;
  const second = new h.Input(); h.candidates([second]);
  assert.equal(await h.state.recover(first, 'sample') === second, true);
  second.isConnected = false;
  const third = new h.Input(); h.candidates([third]);
  await assert.rejects(h.state.recover(second, 'sample'), (error: any) => error.inputReason === 'student_input_target_changed');
  assert.equal(h.state.rebindCount, 2);
  assert.equal(h.calls.length, 2);
  assert.equal(third.focuses, 0);
  assert.equal(h.state.element === second, true);
});

const preflightCases: Array<[string, (h: Harness) => void]> = [
  ['old still connected', h => { h.old.isConnected = true; }],
  ['non-school field', h => { h.state.field = 'first_name'; }],
  ['click action', h => { h.state.action = 'click'; }],
  ['browser transport', h => { h.state.target.transport = 'browser'; }],
  ['focus changed', h => { h.state.target.focusChanged = true; }],
  ['submitted', h => { h.state.submitted = true; }],
  ['original form disconnected', h => { h.form.isConnected = false; }],
  ['session replaced', h => { h.state.fillSessionId = 'replacement-session'; }],
  ['verification changed', h => { h.state.currentIdentity = { verificationId: 'other', programId: 'program' }; }],
  ['program changed', h => { h.state.currentIdentity = { verificationId: 'verification', programId: 'other' }; }],
  ['identity absent', h => { h.state.currentIdentity = null; }]
];
for (const [name, mutate] of preflightCases) test(`recovery rejects ${name} before worker authorization`, async () => {
  const h = harness(); mutate(h); await rejected(h); untouched(h); assert.equal(h.calls.length, 0);
});

const candidateCases: Array<[string, (h: Harness) => void, string?]> = [
  ['wrong form', h => { h.candidate.form = { isConnected: true }; }],
  ['form removed', h => { h.candidate.form = null; }],
  ['wrong type', h => { h.candidate.type = 'email'; }],
  ['disconnected replacement', h => { h.candidate.isConnected = false; }],
  ['disabled', h => { h.candidate.disabled = true; }],
  ['readonly', h => { h.candidate.readOnly = true; }],
  ['aria disabled', h => { h.candidate.setAttribute('aria-disabled', 'true'); }],
  ['inert', h => { h.candidate.inert = true; }],
  ['unrendered', h => { h.candidate.rendered = false; }],
  ['hidden', h => { h.candidate.hidden = true; }],
  ['prefix mismatch', h => { h.candidate.value = 'different'; }],
  ['ambiguous', h => { h.candidates([h.candidate, new h.Input()]); }],
  ['missing', h => { h.candidates([]); }],
  ['covered', h => h.cover(), 'student_input_target_occluded']
];
for (const [name, mutate, reason] of candidateCases) test(`authorized recovery rejects ${name} without adoption or focus`, async () => {
  const h = harness(); mutate(h); await rejected(h, reason); untouched(h); assert.equal(h.calls.length, 1);
});

test('recovery rejects an already marked replacement', async () => {
  const h = harness(); h.candidate.setAttribute(marker, 'another-owner');
  await rejected(h); assert.equal(h.candidate.focuses, 0); assert.equal(h.state.element === h.old, true);
  assert.equal(h.candidate.getAttribute(marker) === 'another-owner', true);
});

test('empty expected prefix is exact, and null expected preserves the old value', async () => {
  const empty = harness(); await rejected(empty, undefined, ''); untouched(empty);
  empty.candidate.value = ''; assert.equal(await empty.state.recover(empty.old, '') === empty.candidate, true);
  const initial = harness(); assert.equal(await initial.state.recover(initial.old, null) === initial.candidate, true);
  const mismatch = harness(); mismatch.candidate.value = ''; await rejected(mismatch, undefined, null); untouched(mismatch);
});

test('worker scope rejection forbids focus and adoption', async () => {
  const h = harness(); h.state.authorize = async () => ({ reason: 'student_input_scope_rejected' });
  await rejected(h, 'student_input_scope_rejected'); untouched(h);
});
test('authorization channel failure forbids focus and adoption', async () => {
  const h = harness(); h.state.authorize = async () => { throw new Error('synthetic channel failure'); };
  await rejected(h, 'student_input_channel_failed'); untouched(h);
});
for (const response of [{ ...allowed, inputDispatched: true }, { ...allowed, fallbackAllowed: false }, {}]) {
  test(`recovery requires an explicit safe DOM authorization (${Object.keys(response).length}/${'inputDispatched' in response ? response.inputDispatched : 'absent'})`, async () => {
    const h = harness(); h.state.authorize = async () => response; await rejected(h); untouched(h);
  });
}

for (const [name, mutate] of [
  ...preflightCases.filter(([name]) => ['focus changed', 'submitted', 'session replaced', 'verification changed', 'program changed', 'identity absent'].includes(name)),
  ['original reconnects', (h: Harness) => { h.old.isConnected = true; }],
  ['replacement moves form', (h: Harness) => { h.candidate.form = { isConnected: true }; }],
  ['replacement loses form', (h: Harness) => { h.candidate.form = null; }]
] as Array<[string, (h: Harness) => void]>) {
  test(`pending authorization remains blocked when ${name}`, async () => {
    const h = harness(); let release!: (response: object) => void;
    h.state.authorize = () => new Promise(resolve => { release = resolve; });
    const pending = h.state.recover(h.old, 'sample');
    assert.equal(h.calls.length, 1); untouched(h); mutate(h); release(allowed);
    await assert.rejects(pending, (error: any) => error.inputReason === 'student_input_target_changed'); untouched(h);
  });
}

test('focus callback moving the adopted candidate to another form rejects before rebound receipt', async () => {
  const h = harness(); h.candidate.onFocus = () => { h.candidate.form = { isConnected: true }; };
  await rejected(h); assert.equal(h.candidate.focuses, 1); assert.equal(h.traces.length, 0);
  assert.throws(() => h.state.validate(h.candidate), (error: any) => error.inputReason === 'student_input_target_changed');
  h.cleanup(); assert.equal(h.candidate.hasAttribute(marker), false);
});

test('form-less focus callback entering a form rejects before rebound receipt', async () => {
  const h = harness(true); h.candidate.onFocus = () => { h.candidate.form = h.form; };
  await rejected(h); assert.equal(h.candidate.focuses, 1); assert.equal(h.traces.length, 0);
  assert.throws(() => h.state.validate(h.candidate), (error: any) => error.inputReason === 'student_input_target_changed');
  h.cleanup(); assert.equal(h.candidate.hasAttribute(marker), false);
});

test('pending form-less authorization rejects a replacement that enters a form context', async () => {
  const h = harness(true); let release!: (response: object) => void;
  h.state.authorize = () => new Promise(resolve => { release = resolve; });
  const pending = h.state.recover(h.old, 'sample');
  assert.equal(h.calls.length, 1); untouched(h); h.candidate.form = h.form; release(allowed);
  await assert.rejects(pending, (error: any) => error.inputReason === 'student_input_target_changed'); untouched(h);
});

test('form-less rebound validation rejects a later form owner', async () => {
  const h = harness(true); await h.state.recover(h.old, 'sample'); h.candidate.form = h.form;
  assert.throws(() => h.state.validate(h.candidate), (error: any) => error.inputReason === 'student_input_target_changed');
});

for (const [name, mutate] of [
  ...preflightCases.filter(([name]) => ['focus changed', 'submitted', 'original form disconnected', 'session replaced', 'verification changed', 'program changed', 'identity absent'].includes(name)),
  ['replacement moves form', (h: Harness) => { h.candidate.form = { isConnected: true }; }],
  ['replacement loses form', (h: Harness) => { h.candidate.form = null; }],
  ['replacement changes type', (h: Harness) => { h.candidate.type = 'email'; }],
  ['marker removed', (h: Harness) => { h.candidate.removeAttribute(marker); }],
  ['closure target replaced', (h: Harness) => { h.state.target.element = new h.Input(); }]
] as Array<[string, (h: Harness) => void]>) test(`rebound validation rejects ${name}`, async () => {
  const h = harness(); await h.state.recover(h.old, 'sample'); mutate(h);
  assert.throws(() => h.state.validate(h.candidate), (error: any) => error.inputReason === 'student_input_target_changed');
});

test('production marker cleanup restores prior markers, removes owned markers, and preserves changed ownership', async () => {
  const h = harness(); h.state.markers.set(h.old, 'prior-marker');
  await h.state.recover(h.old, 'sample'); h.cleanup();
  assert.equal(h.old.getAttribute(marker) === 'prior-marker', true);
  assert.equal(h.candidate.hasAttribute(marker), false);
  const changed = harness(); await changed.state.recover(changed.old, 'sample');
  changed.candidate.setAttribute(marker, 'replacement-owner'); changed.cleanup();
  assert.equal(changed.old.hasAttribute(marker), false);
  assert.equal(changed.candidate.getAttribute(marker) === 'replacement-owner', true);
});
