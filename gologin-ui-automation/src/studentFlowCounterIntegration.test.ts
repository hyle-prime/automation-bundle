import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { atomicWriteFile } from './utils/atomicFile.js';
import { AutomationCoordinator } from './core/automationCoordinator.js';
import { StudentVerificationService } from './core/studentVerificationService.js';
import { StudentVerificationExtensionBridge } from './core/studentVerificationExtensionBridge.js';
import { serializeStudentRecords } from './core/studentVerificationData.js';
import type { GmailOAuthClient } from './core/studentGmail.js';

// The only simulated boundary is Chrome/the official page. Commands and receipts
// pass through the production bridge and service, rather than a scripted queue.
async function integratedFlow(limit: number, scenario: 'rateLimit' | 'safeFill' | 'ambiguousSubmit' | 'success', successAt = 2) {
  const root = await mkdtemp(join(tmpdir(), 'student-flow-integration-'));
  const path = join(root, 'Student_info.txt');
  await atomicWriteFile(path, serializeStudentRecords([{ schoolName: 'School', firstName: 'Demo', lastName: 'Student', birthMonth: 2, birthDay: 14, birthYear: 2005, email: 'demo@school.example.edu' }]));
  const mail = { status: async () => ({ connected: true, email: 'inbox@example.com' }) } as unknown as GmailOAuthClient;
  const service = new StudentVerificationService(join(root, 'jobs.json'), () => { throw new Error('Legacy browser forbidden'); }, async () => mail, async () => {}, 1000, new AutomationCoordinator(join(root, 'automation.lock')));
  const bridge = new StudentVerificationExtensionBridge({
    start: (browser, clientId, resumeJobId) => service.startFromQueue({ path, profileId: clientId, mailboxEmail: 'inbox@example.com', mailRouteConfirmed: true, flowRunLimit: limit }, browser, resumeJobId),
    jobStatus: async jobId => (await service.status()).find(job => job.id === jobId)?.state,
    jobProgress: async jobId => { const job = (await service.status()).find(job => job.id === jobId); return job && { flowRunCount: job.flowRunCount!, flowRunLimit: job.flowRunLimit!, message: job.message }; }
  });
  const session: Record<string, any> = {}, local: Record<string, any> = {};
  const receipts: any[] = []; const operations: string[] = []; const polls: any[] = [];
  let hotkey!: (command: string) => void, popup!: (...args: any[]) => void, forms = 0, fills = 0, submits = 0;
  const programId = 'bbbbbbbbbbbbbbbbbbbbbbbb';
  const verificationId = () => forms.toString(16).padStart(24, '0');
  const store = (data: Record<string, any>) => ({ get: async (key: string) => ({ [key]: data[key] }), set: async (values: object) => { Object.assign(data, structuredClone(values)); } });
  const chrome = {
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, setTitle: async () => {} },
    storage: { session: store(session), local: store(local) },
    commands: { onCommand: { addListener: (callback: typeof hotkey) => { hotkey = callback; } }, getAll: async () => [{ name: 'start-student-verification', shortcut: 'Ctrl+Shift+3' }] },
    runtime: { id: 'helper', getURL: (name: string) => `chrome-extension://helper/${name}`, onMessage: { addListener: (callback: typeof popup) => { popup = callback; } },
      sendNativeMessage: (_host: string, message: any, callback: any) => {
        if (message.payload.action === 'reply') receipts.push(structuredClone(message.payload));
        void bridge.handle(message.payload).then(value => { if (message.payload.action === 'poll') polls.push(value); callback(value); }, () => callback({ ok: false }));
      }
    },
    tabs: {
      create: async () => ({ id: ++forms }), remove: async () => {},
      get: async () => ({ status: 'complete', url: 'https://chatgpt.com/students/2026/' }),
      sendMessage: async (_tab: number, message: any) => {
        operations.push(message.operation);
        if (message.operation === 'probe') return { ok: true, result: { ready: true, verificationId: verificationId(), programId } };
        if (message.operation === 'fill' && ++fills === 1 && scenario === 'safeFill') return { ok: false, code: 'student_control_missing', field: 'first_name' };
        if (message.operation === 'submit') { submits++; if (scenario === 'ambiguousSubmit') throw new Error('The message port closed before a response was received.'); }
        if (message.operation === 'status') return { ok: true, result: { step: scenario === 'rateLimit' || scenario === 'success' && forms < successAt ? 'rateLimit' : 'success', errorIds: [], verified: scenario !== 'rateLimit' && (scenario !== 'success' || forms >= successAt), offerGranted: false } };
        return { ok: true, result: { completed: true } };
      }
    },
    webNavigation: { getAllFrames: async () => [{ frameId: 3, url: `https://services.sheerid.com/verify/${programId}/?verificationId=${verificationId()}` }] }
  };
  const source = await readFile(new URL('../extensions/chatgpt-login-helper/student_workflow.js', import.meta.url), 'utf8');
  runInNewContext(source, { chrome, crypto: { randomUUID }, URL, Date, AbortController, Uint8Array, btoa, setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms < 10000 ? 1 : ms), clearTimeout, console: { info() {}, log() {}, warn() {}, error() {} },
    SESSION_TRANSPORT_KEY: 'test.login.transport', storageGet: async () => 'dom' });
  await new Promise(resolve => setImmediate(resolve)); hotkey('start-student-verification');
  try {
    let visible: any;
    const deadline = Date.now() + 3000;
    do {
      visible = await new Promise<any>(resolve => popup({ namespace: 'operator.student.popup', action: 'status' }, { id: 'helper', url: 'chrome-extension://helper/student_popup.html' }, resolve));
      if (!visible.running && ['verified', 'manual_required', 'unknown', 'error'].includes(visible.state)) break;
      await new Promise(resolve => setTimeout(resolve, 5));
    } while (Date.now() < deadline);
    assert.equal(visible.running, false, 'worker must reach its terminal popup state');
    await service.stop();
    const job = (await service.status())[0]; assert.ok(job, 'hotkey must allocate a service job');
    return { visible, job, forms, fills, submits, receipts, operations, polls, local };
  } finally { bridge.stop(); await service.stop(); }
}

for (const limit of [1, 3]) test(`hotkey -> real bridge/service -> HTTP 429 -> exact ${limit} run cap -> terminal popup`, async () => {
  const f = await integratedFlow(limit, 'rateLimit');
  assert.equal(f.forms, limit); assert.equal(f.submits, limit); assert.equal(f.job.state, 'manual_required');
  assert.equal(f.visible.state, f.job.state); assert.equal(f.visible.flowRunCount, limit); assert.equal(f.visible.flowRunLimit, limit);
  assert.equal(f.visible.message, f.job.message); assert.ok(f.visible.message);
  assert.equal(f.receipts.filter(reply => reply.ok).length, limit * 4);
  assert.equal(f.polls.at(-1).terminal, true); assert.equal(f.polls.at(-1).flowRunCount, limit);
  assert.equal(f.local['operator.student.recovery'].flowRunCount, limit);
});

test('recoverable fill failure is acknowledged before a fresh openForm and successful early stop', async () => {
  const f = await integratedFlow(3, 'safeFill');
  assert.equal(f.forms, 2); assert.equal(f.fills, 2); assert.equal(f.submits, 1); assert.equal(f.job.state, 'verified');
  const failed = f.receipts.findIndex(reply => reply.ok === false);
  assert.equal(f.receipts[failed].errorCode, 'student_control_missing'); assert.equal(f.receipts[failed + 1].ok, true);
  assert.equal(f.visible.flowRunCount, 2); assert.equal(f.visible.flowRunLimit, 3); assert.equal(f.visible.message, f.job.message);
});

test('ambiguous submit receipt ends the real service flow without a second form or submit', async () => {
  const f = await integratedFlow(3, 'ambiguousSubmit');
  assert.equal(f.forms, 1); assert.equal(f.submits, 1); assert.equal(f.job.state, 'unknown');
  assert.equal(f.receipts.at(-1).ok, false); assert.equal(f.receipts.at(-1).errorCode, 'student_message_delivery_failed');
  assert.equal(f.visible.flowRunCount, 1); assert.equal(f.visible.flowRunLimit, 3);
});

test('full hotkey flow stops on success before its configured cap', async () => {
  const f = await integratedFlow(3, 'success', 2);
  assert.equal(f.forms, 2); assert.equal(f.submits, 2); assert.equal(f.job.state, 'verified');
  assert.equal(f.visible.flowRunCount, 2); assert.equal(f.visible.flowRunLimit, 3); assert.equal(f.visible.message, f.job.message);
});
