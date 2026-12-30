import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { atomicWriteFile } from "./utils/atomicFile.js";
import { AutomationCoordinator } from "./core/automationCoordinator.js";
import { DEFAULT_STUDENT_AUTOMATIC_RESTART_LIMIT, STUDENT_DOCUMENT_REVIEW_WAIT_MS, StudentVerificationService, studentAutomaticRestartLimit, type StudentBrowser, type StudentStartRequest } from "./core/studentVerificationService.js";
import type { GmailOAuthClient } from "./core/studentGmail.js";
import { parseStudentRecords, recordFingerprint, serializeStudentRecords } from "./core/studentVerificationData.js";

const record = { schoolName: "Test University", firstName: "Demo", lastName: "Student", birthMonth: 2, birthDay: 14, birthYear: 2005, email: "demo@school.example.edu" };
async function fixture(mode: "success" | "reject" | "ambiguous") {
  const root = await mkdtemp(join(tmpdir(), "student-fixture-"));
  const path = join(root, "Student_info.txt"), state = join(root, "jobs.json");
  await atomicWriteFile(path, serializeStudentRecords([record]));
  let submits = 0, opened = 0;
  const browser: StudentBrowser = {
    attach: async () => {}, accountEmail: async () => "demo@example.com",
    openForm: async () => ({ verificationId: "session-1", programId: "program-1" }), fill: async () => {},
    submit: async () => {
      submits++;
      const persisted = JSON.parse(await readFile(state, "utf8"));
      assert.equal(persisted.at(-1).state, "submit_intent");
      if (mode === "ambiguous") throw new Error("Connection lost after click");
    },
    status: async () => mode === "reject" ? { step: "error", errorIds: ["fraudRulesReject"], verified: false, offerGranted: false } : opened ? { step: "success", errorIds: [], verified: true, offerGranted: true } : { step: "emailLoop", errorIds: [], verified: false, offerGranted: false },
    openEmailLink: async () => { const persisted = JSON.parse(await readFile(state, "utf8")); assert.equal(persisted.at(-1).state, "open_link_intent"); opened++; }, disconnect: async () => {}
  };
  const mail = { status: async () => ({ connected: true, email: "inbox@example.com" }), findVerificationMessage: async (query: { email: string; recipientEmail: string }) => {
    assert.equal(query.email, "inbox@example.com");
    assert.equal(query.recipientEmail, record.email);
    return { messageId: "mail-1", url: "https://services.sheerid.com/verify/program-1/?verificationId=session-1" };
  } } as unknown as GmailOAuthClient;
  const service = new StudentVerificationService(state, () => browser, async () => mail, async () => {}, 1000, new AutomationCoordinator(join(root, "automation.lock")));
  const input: StudentStartRequest = { path, recordIndex: 0, expectedFingerprint: recordFingerprint(record), profileId: "profile-1", accountEmail: "demo@example.com", mailboxEmail: "inbox@example.com", mailRouteConfirmed: true };
  return { service, browser, input, path, state, counts: () => ({ submits, opened }) };
}
async function finished(service: StudentVerificationService) {
  for (let i = 0; i < 100; i++) {
    const jobs = await service.status();
    if (["verified", "rejected", "unknown", "failed", "manual_required", "cancelled"].includes(jobs.at(-1)?.state ?? "")) { await service.stop(); return (await service.status()).at(-1)!; }
    await new Promise(r => setTimeout(r, 10));
  }
  throw new Error("Fixture did not complete");
}

for (const limit of [1, 3]) test(`explicit flow limit ${limit} bounds persistent rate limits to exactly that many full runs`, async () => {
  const f = await fixture('success'); let forms = 0;
  f.browser.openForm = async () => ({ verificationId: `session-${++forms}`, programId: 'program-1' });
  f.browser.status = async () => ({ step: 'rateLimit', errorIds: [], verified: false, offerGranted: false });
  await f.service.start({ ...f.input, automaticRestartLimit: 50, flowRunLimit: limit });
  const result = await finished(f.service);
  assert.equal(result.state, 'manual_required'); assert.equal(forms, limit);
  assert.equal(f.counts().submits, limit); assert.equal(result.flowRunCount, limit); assert.equal(result.flowRunLimit, limit);
  assert.equal(result.restartCount ?? 0, limit - 1); assert.match(result.message, new RegExp(String(limit)));
});

for (const successAt of [1, 2, 3]) test(`explicit flow limit stops early at successful run ${successAt}`, async () => {
  const f = await fixture('success'); let forms = 0;
  f.browser.openForm = async () => ({ verificationId: `session-${++forms}`, programId: 'program-1' });
  f.browser.status = async () => ({ step: forms === successAt ? 'success' : 'rateLimit', errorIds: [], verified: forms === successAt, offerGranted: false });
  await f.service.start({ ...f.input, automaticRestartLimit: 0, flowRunLimit: 3 });
  const result = await finished(f.service);
  assert.equal(result.state, 'verified'); assert.equal(forms, successAt); assert.equal(result.flowRunCount, successAt);
  assert.equal(result.flowRunLimit, 3); assert.equal(f.counts().submits, successAt);
});

test('flow counter remains on the completed run during retry delay and advances at the next openForm', async () => {
  const f = await fixture('success'); let forms = 0, release!: () => void, entered!: () => void;
  const delayed = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const mail = { status: async () => ({ connected: true, email: 'inbox@example.com' }) } as unknown as GmailOAuthClient;
  const service = new StudentVerificationService(f.state, () => f.browser, async () => mail, async () => { entered(); await gate; }, 1000, new AutomationCoordinator(join(f.path, '..', 'counter.lock')));
  f.browser.openForm = async () => { forms++; assert.equal((await service.status())[0].flowRunCount, forms); return { verificationId: `session-${forms}`, programId: 'program-1' }; };
  f.browser.status = async () => ({ step: forms === 1 ? 'rateLimit' : 'success', errorIds: [], verified: forms > 1, offerGranted: false });
  await service.start({ ...f.input, flowRunLimit: 3 }); await delayed;
  assert.equal(forms, 1); assert.equal((await service.status())[0].flowRunCount, 1);
  release(); const result = await finished(service); assert.equal(result.flowRunCount, 2); assert.equal(result.state, 'verified');
});

for (const [phase, code] of [['openForm', 'student_form_not_ready'], ['openForm', 'student_entry_service_unavailable'], ['fill', 'student_control_missing'], ['fill', 'student_field_readback_timeout']] as const) test(`safe ${phase} ${code} retries within the explicit run cap before submission`, async () => {
  const f = await fixture('success'); let forms = 0, fills = 0;
  f.browser.openForm = async () => { forms++; if (phase === 'openForm' && forms === 1) throw Object.assign(new Error('private page text'), { code, command: phase }); return { verificationId: `session-${forms}`, programId: 'program-1' }; };
  f.browser.fill = async () => { if (++fills === 1 && phase === 'fill') throw Object.assign(new Error('private page text'), { code, command: phase, field: 'first_name' }); };
  f.browser.status = async () => ({ step: 'success', errorIds: [], verified: true, offerGranted: false });
  await f.service.start({ ...f.input, flowRunLimit: 3 }); const result = await finished(f.service);
  assert.equal(result.state, 'verified'); assert.equal(forms, 2); assert.equal(result.flowRunCount, 2);
  assert.equal(f.counts().submits, 1); assert.doesNotMatch(await readFile(f.state, 'utf8'), /private page text/);
});

test('ambiguous submit preserves explicit counters through recovery and never opens or submits a new run', async () => {
  const f = await fixture('ambiguous'); let forms = 0;
  f.browser.openForm = async () => { forms++; return { verificationId: 'session-1', programId: 'program-1' }; };
  await f.service.start({ ...f.input, flowRunLimit: 3 }); const uncertain = await finished(f.service);
  assert.equal(uncertain.flowRunCount, 1); assert.equal(uncertain.flowRunLimit, 3);
  f.browser.resumeSession = async () => {};
  f.browser.status = async () => ({ step: 'success', errorIds: [], verified: true, offerGranted: false });
  await f.service.startFromQueue({ ...f.input, flowRunLimit: 1 }, f.browser, uncertain.id);
  const result = await finished(f.service); assert.equal(result.state, 'verified'); assert.equal(result.flowRunCount, 1);
  assert.equal(result.flowRunLimit, 3); assert.equal(forms, 1); assert.equal(f.counts().submits, 1);
});

test('reused unsubmitted session preserves the original fill failure and never repeats effects', async () => {
  const f = await fixture('success');
  let forms = 0, fills = 0;
  f.browser.openForm = async () => { forms++; return { verificationId: 'session-1', programId: 'program-1' }; };
  f.browser.fill = async () => {
    fills++;
    throw Object.assign(new Error('private fixture error'), {
      code: 'student_field_readback_timeout', command: 'fill', field: 'first_name'
    });
  };
  await f.service.start({ ...f.input, flowRunLimit: 3 });
  const result = await finished(f.service);
  assert.equal(result.state, 'manual_required');
  assert.equal(result.flowRunCount, 2);
  assert.equal(forms, 2);
  assert.equal(fills, 1);
  assert.equal(f.counts().submits, 0);
  assert.deepEqual(result.lastRestartFailure, {
    code: 'student_field_readback_timeout', command: 'fill', field: 'first_name'
  });
  assert.deepEqual(result.failure, result.lastRestartFailure);
  assert.match(result.message, /cùng phiên chưa gửi/);
  assert.match(result.message, /student_field_readback_timeout/);
  assert.doesNotMatch(await readFile(f.state, 'utf8'), /private fixture error/);
});
test("fixture end-to-end: journal before effects, exact mail, terminal success consumes only fields", async () => {
  const f = await fixture("success"); await f.service.start(f.input);
  const result = await finished(f.service); assert.equal(result.state, "verified"); assert.equal(result.sheerIdVerified, true); assert.equal(result.offerGranted, true);
  assert.deepEqual(f.counts(), { submits: 1, opened: 1 }); assert.equal(await readFile(f.path, "utf8"), "");
  assert.ok(result.consumed); assert.ok(await readFile(`${f.path}.${result.id}.used.bak`, "utf8"));
});

test('fill failure journals the safe command and field without the raw page error', async () => {
  const f = await fixture('success');
  f.browser.fill = async () => { throw Object.assign(new Error('secret person secret@email.test'),{ code: 'student_field_readback_timeout',command: 'fill',field: 'first_name' }); };
  await f.service.start({ ...f.input, flowRunLimit: 1 }); const result = await finished(f.service);
  assert.equal(result.state,'manual_required'); assert.deepEqual(result.failure,{ code: 'student_field_readback_timeout',command: 'fill',field: 'first_name' });
  assert.doesNotMatch(await readFile(f.state,'utf8'),/secret person|secret@email/);
  assert.equal(f.counts().submits,0); assert.equal(await readFile(f.path,'utf8'),serializeStudentRecords([record]));
});

test('mail errors retain the exact reservation and record a finite diagnostic without private error text or link replay', async () => {
  const f = await fixture('success');
  const mail = {status: async()=>({connected:true,email:'inbox@example.com'}),findVerificationMessage:async()=>{throw new TypeError('secret token secret-person@example.com');}} as unknown as GmailOAuthClient;
  const service = new StudentVerificationService(f.state,()=>f.browser,async()=>mail,async()=>{},1000,new AutomationCoordinator(join(f.path,'..','mail.lock')));
  await service.start(f.input); const result = await finished(service);
  assert.equal(result.state,'unknown'); assert.deepEqual(result.mailFailure,{code:'gmail_network_error'});
  assert.deepEqual(f.counts(),{submits:1,opened:0}); assert.equal(await readFile(f.path,'utf8'),'');
  assert.ok(await readFile(`${f.path}.${result.id}.reserved.bak`,'utf8'));
  assert.doesNotMatch(await readFile(f.state,'utf8'),/secret token|secret-person/);
});
test("fraud rejection stops after one submit, never opens mail or advances identities", async () => {
  const f = await fixture("reject"); await f.service.start(f.input);
  assert.equal((await finished(f.service)).state, "rejected"); assert.deepEqual(f.counts(), { submits: 1, opened: 0 });
  await atomicWriteFile(f.path, serializeStudentRecords([record]));
  await f.service.start(f.input);
  assert.equal((await finished(f.service)).state, "manual_required");
  assert.equal(f.counts().submits, 1);
});
test("uncertain dispatched submit is not consumed or replayed after restart", async () => {
  const f = await fixture("ambiguous"); await f.service.start(f.input);
  const result = await finished(f.service);
  assert.equal(result.state, "unknown"); assert.equal(await readFile(f.path, "utf8"), "");
  assert.ok(await readFile(`${f.path}.${result.id}.reserved.bak`, "utf8"));
  await assert.rejects(f.service.startFromQueue({ ...f.input, profileId: "profile-2" }, f.browser), /student_selection_required/);
  assert.equal(f.counts().submits, 1);
});

test('submission in one attempt cannot falsely block a different unsubmitted attempt of an inactive job', async () => {
  const f = await fixture('success');
  await atomicWriteFile(f.state,JSON.stringify([{ id: 'older-job',profileId: 'old-profile',state: 'unknown',message: 'Stopped',updatedAt: new Date().toISOString(),fingerprint: 'old-student',path: f.path,verificationId: 'session-1',attemptedVerificationIds: ['old-session','session-1'],submittedAt: 1000,submissionIntents: { 'old-session': 1000 },sheerIdVerified: false,offerGranted: false }]));
  await f.service.start(f.input); const result = await finished(f.service);
  assert.equal(result.state,'verified'); assert.equal(f.counts().submits,1);
  assert.equal(result.submissionIntents?.['session-1'],result.submittedAt);
});

test('fraud rejection wins over a generic post-email restart hint', async () => {
  const f = await fixture('success'); let opened = false, forms = 0;
  f.browser.openForm = async () => { forms++; return { verificationId: 'session-1',programId: 'program-1' }; };
  f.browser.openEmailLink = async () => { opened = true; };
  f.browser.status = async () => opened ? { step: 'error',errorIds: ['fraudRulesReject'],verified: false,offerGranted: false,restartRequired: true } : { step: 'emailLoop',errorIds: [],verified: false,offerGranted: false };
  await f.service.start(f.input); const result = await finished(f.service);
  assert.equal(result.state,'rejected'); assert.equal(forms,1); assert.equal(f.counts().submits,1);
});

test('recovery reads the same uncertain session and Gmail without reserving a new student or resubmitting', async () => {
  const f = await fixture('ambiguous'); await f.service.start(f.input); const uncertain = await finished(f.service);
  await atomicWriteFile(f.path,serializeStudentRecords([{ ...record,firstName: 'Next student' }]));
  let resumed = 0;
  f.browser.resumeSession = async (verificationId,programId) => { assert.equal(verificationId,uncertain.verificationId); assert.equal(programId,uncertain.programId); resumed++; };
  await f.service.startFromQueue(f.input,f.browser,uncertain.id); const recovered = await finished(f.service);
  assert.equal(recovered.id,uncertain.id); assert.equal(recovered.state,'verified'); assert.equal(resumed,1);
  assert.deepEqual(f.counts(),{ submits: 1,opened: 1 });
  assert.equal((await f.service.status()).length,1);
  assert.equal(parseStudentRecords(await readFile(f.path,'utf8'))[0].firstName,'Next student');
});

test('recovery cannot switch profiles and never repeats an ambiguous submission on a collecting form', async () => {
  const f = await fixture('ambiguous'); await f.service.start(f.input); const uncertain = await finished(f.service);
  f.browser.resumeSession = async () => {};
  await assert.rejects(f.service.startFromQueue({ ...f.input,profileId: 'other-profile' },f.browser,uncertain.id),/đối chiếu/);
  f.browser.status = async () => ({ step: 'collectStudentPersonalInfo',errorIds: [],verified: false,offerGranted: false });
  await f.service.startFromQueue(f.input,f.browser,uncertain.id); const result = await finished(f.service);
  assert.equal(result.state,'manual_required'); assert.equal(f.counts().submits,1);
});

test('ambiguous HTTP and transport failures preserve the reservation without restarting', async () => {
  for (const step of ['httpError','transportError']) {
    const f = await fixture('success'); let forms = 0;
    f.browser.openForm = async () => { forms++; return {verificationId:'session-1',programId:'program-1'}; };
    f.browser.status = async () => ({step,errorIds:[],verified:false,offerGranted:false,restartRequired:true});
    await f.service.start(f.input); const result = await finished(f.service);
    assert.equal(result.state,'unknown'); assert.equal(forms,1); assert.equal(f.counts().submits,1);
    assert.equal(result.consumed,undefined); assert.ok(await readFile(`${f.path}.${result.id}.reserved.bak`,'utf8'));
    assert.equal(result.failure?.code,'student_verification_http_error');
  }
});

test('rate limit before email restarts with the reserved student and fresh session IDs', async () => {
  const f = await fixture('success'); let forms = 0; const filled: unknown[] = [];
  const next = { ...record,firstName: 'Next student' };
  await atomicWriteFile(f.path,serializeStudentRecords([record,next]));
  f.browser.openForm = async () => ({ verificationId: `session-${++forms}`,programId: 'program-1' });
  f.browser.fill = async selected => { filled.push(selected); };
  f.browser.status = async () => forms === 1
    ? { step: 'rateLimit',errorIds: [],verified: false,offerGranted: false }
    : { step: 'success',errorIds: [],verified: true,offerGranted: false };
  await f.service.start({ ...f.input,automaticRestartLimit: 2 }); const result = await finished(f.service);
  assert.equal(result.state,'verified'); assert.equal(result.restartCount,1); assert.equal(forms,2);
  assert.deepEqual(result.attemptedVerificationIds,['session-1','session-2']);
  assert.deepEqual(filled,[record,record]); assert.deepEqual(f.counts(),{ submits: 2,opened: 0 });
  assert.deepEqual(parseStudentRecords(await readFile(f.path,'utf8')),[next]);
  assert.equal((await f.service.status()).length,1); assert.ok(result.consumed);
});

for (const automaticRestartLimit of [0,2]) test(`persistent rate limit respects restart limit ${automaticRestartLimit}`, async () => {
  const f = await fixture('success'); let forms = 0;
  f.browser.openForm = async () => ({ verificationId: `session-${++forms}`,programId: 'program-1' });
  f.browser.status = async () => ({ step: 'rateLimit',errorIds: [],verified: false,offerGranted: false,restartRequired: true });
  await f.service.start({ ...f.input,automaticRestartLimit }); const result = await finished(f.service);
  assert.equal(result.state,'manual_required'); assert.equal(result.restartCount ?? 0,automaticRestartLimit);
  assert.equal(forms,automaticRestartLimit + 1); assert.equal(f.counts().submits,forms); assert.equal(f.counts().opened,0);
  assert.equal(result.consumed,undefined); assert.ok(await readFile(`${f.path}.${result.id}.reserved.bak`,'utf8'));
  assert.equal(result.failure?.code,'student_verification_rate_limited');
});

for (const command of ['openForm','fill','submit'] as const) test(`typed rate limit from ${command} restarts the full workflow`, async () => {
  const f = await fixture('success'); let forms = 0, attempts = 0;
  const original = f.browser[command];
  f.browser.openForm = async () => ({ verificationId: `session-${++forms}`,programId: 'program-1' });
  if (command === 'openForm') f.browser.openForm = async () => {
    forms++; if (++attempts === 1) throw Object.assign(new Error('HTTP 429'),{ code: 'student_verification_rate_limited',command });
    return { verificationId: `session-${forms}`,programId: 'program-1' };
  };
  else if (command === 'fill') f.browser.fill = async selected => {
    assert.deepEqual(selected,record); if (++attempts === 1) throw Object.assign(new Error('HTTP 429'),{ code: 'student_verification_rate_limited',command });
  };
  else f.browser.submit = async signal => {
    if (++attempts === 1) throw Object.assign(new Error('HTTP 429'),{ code: 'student_verification_rate_limited',command });
    await (original as StudentBrowser['submit'])(signal);
  };
  f.browser.status = async () => ({ step: 'success',errorIds: [],verified: true,offerGranted: false });
  await f.service.start({ ...f.input,automaticRestartLimit: 2 }); const result = await finished(f.service);
  assert.equal(result.state,'verified'); assert.equal(result.restartCount,1); assert.equal(forms,2); assert.equal(attempts,2);
  assert.equal(result.verificationId,'session-2'); assert.equal(f.counts().opened,0); assert.ok(result.consumed);
});

test('cancelling the rate-limit retry wait prevents opening another form', async () => {
  const f = await fixture('success'); let forms = 0; let entered!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  f.browser.openForm = async () => ({ verificationId: `session-${++forms}`,programId: 'program-1' });
  f.browser.status = async () => ({ step: 'rateLimit',errorIds: [],verified: false,offerGranted: false });
  const service = new StudentVerificationService(f.state,()=>f.browser,async()=>({ status: async()=>({connected:true,email:'inbox@example.com'}) } as unknown as GmailOAuthClient),async (ms,signal) => {
    assert.equal(ms,2500); entered();
    await new Promise<void>((_resolve,reject) => {
      const abort = () => reject(new Error('Cancelled'));
      signal?.addEventListener('abort',abort,{ once: true }); if (signal?.aborted) abort();
    });
  },1000,new AutomationCoordinator(join(f.path,'..','retry.lock')));
  await service.start({ ...f.input,automaticRestartLimit: 2 }); await waiting; await service.stop(f.input.profileId);
  const result = (await service.status()).at(-1)!;
  assert.equal(forms,1); assert.equal(f.counts().submits,1); assert.equal(f.counts().opened,0);
  assert.equal(result.state,'unknown'); assert.equal(result.consumed,undefined);
  assert.ok(await readFile(`${f.path}.${result.id}.reserved.bak`,'utf8'));
});

test('post-email rejection and rate limit spend the same automatic restart budget', async () => {
  const f = await fixture('success'); let forms = 0, linked = false;
  f.browser.openForm = async () => ({ verificationId: `session-${++forms}`,programId: 'program-1' });
  f.browser.openEmailLink = async () => { linked = true; };
  f.browser.status = async () => forms === 1
    ? linked ? { step: 'error',errorIds: ['unclassified_ui_error'],verified: false,offerGranted: false,restartRequired: true }
      : { step: 'emailLoop',errorIds: [],verified: false,offerGranted: false }
    : { step: 'rateLimit',errorIds: [],verified: false,offerGranted: false };
  await f.service.start({ ...f.input,automaticRestartLimit: 2 }); const result = await finished(f.service);
  assert.equal(result.state,'manual_required'); assert.equal(result.restartCount,2); assert.equal(forms,3);
  assert.equal(f.counts().submits,3); assert.equal(linked,true);
  assert.deepEqual(result.attemptedVerificationIds,['session-1','session-2','session-3']);
  assert.equal(result.failure?.code,'student_verification_rate_limited'); assert.equal(result.consumed,undefined);
  assert.equal(await readFile(f.path,'utf8'),''); assert.ok(await readFile(`${f.path}.${result.id}.reserved.bak`,'utf8'));
});

test('typed document-upload rate limit restarts with the same student on a fresh session', async () => {
  const f = await fixture('success'); let forms = 0, uploads = 0; const filled: unknown[] = [];
  f.browser.openForm = async () => ({ verificationId: `session-${++forms}`,programId: 'program-1' });
  f.browser.fill = async selected => { filled.push(selected); };
  f.browser.uploadDocuments = async selected => {
    assert.deepEqual(selected,record); uploads++;
    throw Object.assign(new Error('HTTP 429'),{ code: 'student_verification_rate_limited',command: 'uploadDocuments' });
  };
  f.browser.status = async () => ({ step: forms === 1 ? 'docUpload' : 'success',errorIds: [],verified: forms > 1,offerGranted: false });
  await f.service.start({ ...f.input,automaticRestartLimit: 2 }); const result = await finished(f.service);
  assert.equal(result.state,'verified'); assert.equal(result.restartCount,1); assert.equal(forms,2); assert.equal(uploads,1);
  assert.deepEqual(filled,[record,record]); assert.equal(f.counts().submits,2); assert.ok(result.consumed);
  assert.equal(result.documentUploadAttempts?.['session-1'],1); assert.equal(result.documentUploadAttempts?.['session-2'],undefined);
});
test("modified record after preview cannot submit a different student", async () => {
  const f = await fixture("success");
  await atomicWriteFile(f.path, serializeStudentRecords([{ ...record, firstName: "Other" }]));
  await assert.rejects(f.service.start(f.input), /TXT đã thay đổi/);
  assert.deepEqual(f.counts(), { submits: 0, opened: 0 });
});
test("duplicate TXT records are rejected before any profile can claim the same identity", async () => {
  const f = await fixture("success");
  await atomicWriteFile(f.path, serializeStudentRecords([record, record]));
  await assert.rejects(f.service.startFromQueue(f.input, f.browser), /hồ sơ trùng hoàn toàn/);
  assert.equal(parseStudentRecords(await readFile(f.path, "utf8")).length, 2);
  assert.deepEqual(f.counts(), { submits: 0, opened: 0 });
});
test("extension flow never inspects account identity or auth session", async () => {
  const f = await fixture("success");
  f.browser.accountEmail = async () => { throw new Error("Account inspection forbidden"); };
  const { accountEmail: _unused, ...input } = f.input;
  await f.service.start(input, f.browser);
  const result = await finished(f.service);
  assert.equal(result.state, "verified"); assert.equal(result.accountEmail, undefined);
  assert.deepEqual(f.counts(), { submits: 1, opened: 1 });
});
test("SheerID verification is terminal even when ChatGPT entitlement cannot be confirmed", async () => {
  const f = await fixture("success");
  f.browser.status = async () => ({ step: "success", errorIds: [], verified: true, offerGranted: false });
  await f.service.start(f.input);
  const result = await finished(f.service);
  assert.equal(result.state, "verified"); assert.equal(result.sheerIdVerified, true); assert.equal(result.offerGranted, false);
  assert.match(result.message, /chưa xác nhận quyền lợi/); assert.ok(result.consumed);
  assert.equal(await readFile(f.path, "utf8"), "");
});
test("document upload is requested once for the active session after the personal form submits", async () => {
  const f = await fixture("success");
  let uploads = 0;
  f.browser.uploadDocuments = async selected => { assert.deepEqual(selected, record); uploads++; };
  f.browser.status = async () => uploads ? { step: "success", errorIds: [], verified: true, offerGranted: false } : { step: "docUpload", errorIds: [], verified: false, offerGranted: false };
  await f.service.start(f.input, f.browser);
  const result = await finished(f.service);
  assert.equal(result.state, "verified");
  assert.equal(uploads, 1);
  assert.deepEqual(result.documentUploadAttemptedIds, ["session-1"]);
  assert.equal(f.counts().submits, 1);
});

test('document reviews remain active for minutes, request the same student three times and stop without a fourth upload or new session', async t => {
  const f = await fixture('success');
  let now = Date.now(), uploads = 0, reads = 0, forms = 0;
  t.mock.method(Date, 'now', () => now);
  f.browser.openForm = async () => { forms++; return { verificationId: 'a'.repeat(24), programId: 'b'.repeat(24) }; };
  f.browser.uploadDocuments = async selected => {
    assert.deepEqual(selected, record); uploads++; reads = 0;
    const journal = JSON.parse(await readFile(f.state, 'utf8')).at(-1);
    assert.equal(journal.state, 'document_upload_intent');
    assert.equal(journal.documentUploadAttempts['a'.repeat(24)], uploads);
  };
  f.browser.status = async () => {
    const pending = uploads && ++reads <= 2;
    if (uploads) {
      const journal = JSON.parse(await readFile(f.state, 'utf8')).at(-1);
      assert.equal(journal.state, 'checking_document');
      assert.equal(journal.sheerIdVerified, false);
    }
    now += 5 * 60_000;
    return { step: pending ? 'pending' : 'docUpload', errorIds: [], verified: false, offerGranted: false };
  };
  // Give the initial form enough fixture time; each review has its own 30-minute budget.
  now -= 5 * 60_000;
  await f.service.start(f.input, f.browser);
  const result = await finished(f.service);
  assert.equal(result.state, 'manual_required'); assert.match(result.message, /3 lần upload/);
  assert.equal(uploads, 3); assert.equal(forms, 1); assert.equal(f.counts().submits, 1);
  assert.equal(result.documentUploadAttempts?.['a'.repeat(24)], 3);
  assert.equal(STUDENT_DOCUMENT_REVIEW_WAIT_MS, 30 * 60_000);
});

test('document limit is terminal even if an error page requests restart', async () => {
  const f = await fixture('success');
  let uploads = 0, forms = 0;
  f.browser.openForm = async () => { forms++; return { verificationId: 'a'.repeat(24), programId: 'b'.repeat(24) }; };
  f.browser.uploadDocuments = async () => { uploads++; };
  f.browser.status = async () => uploads
    ? { step: 'docReviewLimitExceeded', errorIds: ['docReviewLimitExceeded'], verified: false, offerGranted: false, restartRequired: true }
    : { step: 'docUpload', errorIds: [], verified: false, offerGranted: false };
  await f.service.start(f.input, f.browser);
  const result = await finished(f.service);
  assert.equal(result.state, 'manual_required'); assert.match(result.message, /giới hạn/);
  assert.equal(uploads, 1); assert.equal(forms, 1); assert.equal(result.restartCount ?? 0, 0);
});

test('stale upload page cannot trigger another PDF request before review returns', async () => {
  const f = await fixture('success');
  let uploads = 0, reads = 0;
  f.browser.uploadDocuments = async () => { uploads++; };
  f.browser.status = async () => ++reads < 6
    ? { step: 'docUpload', errorIds: [], verified: false, offerGranted: false }
    : { step: 'success', errorIds: [], verified: true, offerGranted: false };
  await f.service.start(f.input, f.browser);
  assert.equal((await finished(f.service)).state, 'verified'); assert.equal(uploads, 1);
});

async function restartFixture(automaticRestartLimit: number, successfulAttempt?: number) {
  const root = await mkdtemp(join(tmpdir(), "student-restart-"));
  const path = join(root, "Student_info.txt"), state = join(root, "jobs.json");
  await atomicWriteFile(path, serializeStudentRecords([record]));
  let attempt = 0, openedAttempt = 0, submits = 0, links = 0;
  const browser: StudentBrowser = {
    attach: async () => {}, accountEmail: async () => "demo@example.com",
    openForm: async () => ({ verificationId: `session-${++attempt}`, programId: "program-1" }),
    fill: async () => {}, submit: async () => { submits++; },
    status: async () => openedAttempt === attempt
      ? successfulAttempt === attempt
        ? { step: "success", errorIds: [], verified: true, offerGranted: false }
        : { step: "error", errorIds: ["unclassified_ui_error"], verified: false, offerGranted: false, restartRequired: true }
      : { step: "emailLoop", errorIds: [], verified: false, offerGranted: false },
    openEmailLink: async url => { assert.equal(new URL(url).searchParams.get("verificationId"), `session-${attempt}`); openedAttempt = attempt; links++; },
    disconnect: async () => {}
  };
  const mail = { status: async () => ({ connected: true, email: "inbox@example.com" }), findVerificationMessage: async (query: { verificationId: string; usedMessageIds: string[] }) => {
    const messageId = `mail-${query.verificationId}`; assert.ok(!query.usedMessageIds.includes(messageId));
    return { messageId, url: `https://services.sheerid.com/verify/program-1/?verificationId=${query.verificationId}` };
  } } as unknown as GmailOAuthClient;
  const service = new StudentVerificationService(state, () => browser, async () => mail, async () => {}, 1000, new AutomationCoordinator(join(root, "automation.lock")));
  await service.start({ path, recordIndex: 0, expectedFingerprint: recordFingerprint(record), profileId: "profile-1", accountEmail: "demo@example.com", mailboxEmail: "inbox@example.com", mailRouteConfirmed: true, automaticRestartLimit }, browser);
  return { service, path, result: await finished(service), counts: { attempts: attempt, submits, links } };
}
test("post-email rejection restarts the full flow with the same TXT record and a fresh verification session", async () => {
  const f = await restartFixture(50,2);
  assert.equal(f.result.state,"verified"); assert.equal(f.result.restartCount,1);
  assert.deepEqual(f.result.attemptedVerificationIds,["session-1","session-2"]);
  assert.deepEqual(f.result.messageIds,["mail-session-1","mail-session-2"]);
  assert.deepEqual(f.counts,{ attempts: 2,submits: 2,links: 2 });
  assert.equal(await readFile(f.path,"utf8"),"");
});
test("configured automatic restart limit bounds repeated post-email rejection and keeps the submitted record out of TXT", async () => {
  const f = await restartFixture(2);
  assert.equal(f.result.state,"manual_required"); assert.equal(f.result.restartCount,2); assert.equal(f.result.automaticRestartLimit,2);
  assert.deepEqual(f.counts,{ attempts: 3,submits: 3,links: 3 });
  assert.equal(await readFile(f.path,"utf8"),"");
  assert.ok(await readFile(`${f.path}.${f.result.id}.reserved.bak`,"utf8"));
});
test("automatic restart limit defaults to 50 and rejects unsafe configuration", () => {
  assert.equal(studentAutomaticRestartLimit(undefined),DEFAULT_STUDENT_AUTOMATIC_RESTART_LIMIT);
  assert.equal(DEFAULT_STUDENT_AUTOMATIC_RESTART_LIMIT,50);
  for (const value of [-1,1.5,1001,"50"]) assert.throws(() => studentAutomaticRestartLimit(value));
});

async function concurrentFixture(count: number, cancelOne = false, rejectOne = false) {
  const root = await mkdtemp(join(tmpdir(), "student-concurrent-"));
  const path = join(root, "Student_info.txt"), state = join(root, "jobs.json");
  const records = Array.from({ length: count }, (_, i) => ({ ...record, firstName: `Student ${i}`, email: `student${i}@school.example.edu` }));
  await atomicWriteFile(path, serializeStudentRecords(records));
  const used = new Map<string, string>(); const submissions = new Map<string, number>();
  let arrived = 0, release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const mail = { status: async () => ({ connected: true, email: "inbox@example.com" }), findVerificationMessage: async (query: { email: string; recipientEmail: string; verificationId: string; usedMessageIds: string[] }) => {
    assert.equal(query.email, "inbox@example.com");
    const filledFingerprint = used.get(`profile-${query.verificationId.replace("session-", "")}`);
    assert.ok(filledFingerprint);
    assert.equal(query.recipientEmail, records.find(candidate => recordFingerprint(candidate) === filledFingerprint)?.email);
    const messageId = `mail-${query.verificationId}`;
    assert.ok(!query.usedMessageIds.includes(messageId));
    return { messageId, url: `https://services.sheerid.com/verify/program-1/?verificationId=${query.verificationId}` };
  } } as unknown as GmailOAuthClient;
  const service = new StudentVerificationService(state, () => { throw new Error("Legacy browser forbidden"); }, async () => mail, async () => {}, 5000, new AutomationCoordinator(join(root, "automation.lock")));
  function browser(index: number): StudentBrowser {
    let opened = false, crossed = false;
    const session = `session-${index}`;
    return {
      attach: async () => {}, accountEmail: async () => { throw new Error("Account lookup forbidden"); },
      openForm: async () => ({ verificationId: session, programId: "program-1" }),
      fill: async filled => { used.set(`profile-${index}`, recordFingerprint(filled)); },
      submit: async () => { submissions.set(session, (submissions.get(session) ?? 0) + 1); },
      status: async signal => {
        if (!crossed) {
          crossed = true; arrived++; if (arrived === count) release();
          await barrier;
          if (cancelOne && index === 0) await new Promise<void>((_resolve, reject) => {
            const fail = () => reject(new Error("Cancelled"));
            signal?.addEventListener("abort", fail, { once: true }); if (signal?.aborted) fail();
          });
        }
        if (rejectOne && index === 0) return { step: "error", errorIds: ["fraudRulesReject"], verified: false, offerGranted: false };
        return opened ? { step: "success", errorIds: [], verified: true, offerGranted: false } : { step: "emailLoop", errorIds: [], verified: false, offerGranted: false };
      },
      openEmailLink: async url => { assert.equal(new URL(url).searchParams.get("verificationId"), session); opened = true; },
      disconnect: async () => {}
    };
  }
  const input = { path, mailboxEmail: "inbox@example.com", mailRouteConfirmed: true };
  const startTime = performance.now();
  const pendingStarts = Array.from({ length: count }, (_, index) => service.startFromQueue({ ...input, profileId: `profile-${index}` }, browser(index)));
  await Promise.all(pendingStarts);
  const deadline = Date.now() + 5000;
  while (arrived !== count && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(arrived, count, "all profile executions must overlap at status barrier");
  assert.equal(parseStudentRecords(await readFile(path, "utf8")).length, 0, "every claimed record must leave the shared queue before browser work continues");
  if (cancelOne) await service.stop("profile-0");
  while ((await service.status()).some(job => !["verified", "rejected", "unknown"].includes(job.state)) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  // Join without cancelling completed consume work.
  while ((await service.status()).some(job => job.state !== "unknown" && !job.consumed) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  await service.stop();
  return { service, root, path, state, records, used, submissions, duration: performance.now() - startTime, input, browser };
}
for (const count of [2, 8, 32]) test(`${count} independent extension profiles overlap, reserve unique records and consume without lost updates`, async () => {
  const f = await concurrentFixture(count);
  const jobs = await f.service.status();
  assert.equal(jobs.length, count); assert.equal(new Set(f.used.values()).size, count);
  assert.ok(jobs.every(job => job.state === "verified" && job.consumed && !job.accountEmail));
  assert.equal(new Set(jobs.map(job => job.verificationId)).size, count);
  assert.equal(new Set(jobs.map(job => job.messageId)).size, count);
  assert.ok([...f.submissions.values()].every(value => value === 1));
  assert.equal(JSON.parse(await readFile(f.state, "utf8")).length, count);
  assert.equal(await readFile(f.path, "utf8"), "");
  console.log(`Concurrent fixture ${count} profiles: ${f.duration.toFixed(1)}ms`);
});
test("cancelling one profile after submit leaves others verified and keeps its uncertain record out of the queue", async () => {
  const f = await concurrentFixture(8, true);
  const jobs = await f.service.status();
  assert.equal(jobs.filter(job => job.state === "verified").length, 7);
  assert.equal(jobs.find(job => job.profileId === "profile-0")?.state, "unknown");
  assert.equal(parseStudentRecords(await readFile(f.path, "utf8")).length, 0);
  const restarted = new StudentVerificationService(f.state, () => f.browser(0), async () => ({ status: async () => ({ connected: true, email: "inbox@example.com" }) } as unknown as GmailOAuthClient));
  await assert.rejects(restarted.startFromQueue({ ...f.input, profileId: "new-profile" }, f.browser(9)), /student_selection_required/);
  assert.equal(f.submissions.get("session-9"), undefined);
});
test("one rejected profile does not start another identity while other profiles complete", async () => {
  const f = await concurrentFixture(8, false, true);
  const jobs = await f.service.status();
  assert.equal(jobs.filter(job => job.state === "verified").length, 7);
  assert.equal(jobs.filter(job => job.state === "rejected").length, 1);
  assert.equal([...f.submissions.values()].reduce((sum, count) => sum + count, 0), 8);
});
test("same profile claims synchronously and active fingerprint is rejected across profiles", async () => {
  const f = await fixture("ambiguous");
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  f.browser.fill = async () => gate;
  const first = f.service.start(f.input, f.browser);
  await assert.rejects(f.service.start(f.input, f.browser), /profile này/);
  await first;
  await assert.rejects(f.service.start({ ...f.input, profileId: "other-profile" }, f.browser), /đang được một lần chạy khác/);
  release();
  await finished(f.service);
});
test("external TXT changes made during browser work are preserved when consuming selected fingerprint", async () => {
  const f = await fixture("success");
  const added = { ...record, firstName: "Added outside", email: "added@school.example.edu" };
  const originalSubmit = f.browser.submit;
  f.browser.submit = async signal => {
    await originalSubmit(signal);
    await atomicWriteFile(f.path, serializeStudentRecords([record, added]));
  };
  await f.service.start(f.input, f.browser); await finished(f.service);
  assert.deepEqual(parseStudentRecords(await readFile(f.path, "utf8")), [added]);
});
test("restart marks unfinished journal unknown and never replays its submitted session", async () => {
  const f = await fixture("ambiguous"); await f.service.start(f.input, f.browser); await finished(f.service);
  const jobs = JSON.parse(await readFile(f.state, "utf8")); jobs[0].state = "submit_intent";
  await atomicWriteFile(f.state, JSON.stringify(jobs));
  const restarted = new StudentVerificationService(f.state, () => f.browser, async () => ({ status: async () => ({ connected: true, email: "inbox@example.com" }) } as unknown as GmailOAuthClient));
  assert.equal((await restarted.status())[0].state, "unknown");
  await assert.rejects(restarted.startFromQueue({ path: f.path, profileId: "restarted-profile", mailboxEmail: "inbox@example.com", mailRouteConfirmed: true }, f.browser), /student_selection_required/);
  assert.equal(f.counts().submits, 1);
});

test("a pre-submit form failure releases the record and same session for the next hotkey run", async () => {
  const f = await fixture("success");
  let fills = 0;
  f.browser.fill = async () => { if (++fills === 1) throw new Error("Form not ready"); };
  await f.service.startFromQueue(f.input, f.browser);
  const first = await finished(f.service);
  assert.equal(first.state, "manual_required"); assert.equal(first.submittedAt, undefined);
  assert.equal(f.counts().submits, 0);
  await f.service.startFromQueue(f.input, f.browser);
  const next = await finished(f.service);
  assert.equal(next.state, "verified"); assert.equal(next.verificationId, first.verificationId);
  assert.equal(fills, 2); assert.equal(f.counts().submits, 1);
  const history = await f.service.status();
  assert.equal(history.length, 2); assert.deepEqual(history[0], first);
});

test("cancelling during fill releases the record and same pre-submit session", async () => {
  const f = await fixture("success");
  let entered!: () => void;
  const filling = new Promise<void>(resolve => { entered = resolve; });
  f.browser.fill = async (_record, signal) => {
    entered();
    await new Promise<void>((_resolve, reject) => {
      const stop = () => reject(new Error("Stopped"));
      signal?.addEventListener("abort", stop, { once: true }); if (signal?.aborted) stop();
    });
  };
  await f.service.startFromQueue(f.input, f.browser); await filling;
  const reserved = (await f.service.status())[0];
  assert.equal(await readFile(f.path, "utf8"), "");
  assert.ok(await readFile(`${f.path}.${reserved.id}.reserved.bak`, "utf8"));
  await f.service.stop(f.input.profileId);
  const first = (await f.service.status())[0];
  assert.equal(first.state, "cancelled"); assert.equal(first.submittedAt, undefined);
  assert.deepEqual(parseStudentRecords(await readFile(f.path, "utf8")), [record]);
  await assert.rejects(readFile(`${f.path}.${reserved.id}.reserved.bak`, "utf8"), (error: NodeJS.ErrnoException) => error.code === "ENOENT");
  f.browser.fill = async () => {};
  await f.service.startFromQueue(f.input, f.browser);
  assert.equal((await finished(f.service)).state, "verified"); assert.equal(f.counts().submits, 1);
});

test("restart releases an interrupted pre-submit job without deleting history", async () => {
  const f = await fixture("success");
  f.browser.fill = async () => { throw new Error("Form not ready"); };
  await f.service.startFromQueue(f.input, f.browser); await finished(f.service);
  const history = JSON.parse(await readFile(f.state, "utf8")); history[0].state = "form_ready";
  await atomicWriteFile(f.state, JSON.stringify(history));
  const restarted = new StudentVerificationService(f.state, () => f.browser, async () => ({ status: async () => ({ connected: true, email: "inbox@example.com" }) } as unknown as GmailOAuthClient), async () => {}, 1000);
  assert.equal((await restarted.status())[0].state, "unknown");
  f.browser.fill = async () => {};
  f.browser.status = async () => ({ step: "success", errorIds: [], verified: true, offerGranted: false });
  await restarted.startFromQueue(f.input, f.browser);
  assert.equal((await finished(restarted)).state, "verified"); assert.equal(f.counts().submits, 1);
  assert.equal((await restarted.status()).length, 2);
});

test("one TXT record is allocated atomically and remains busy through terminal consumption", async () => {
  const f = await fixture("success");
  let reached!: () => void, release!: () => void;
  const consuming = new Promise<void>(resolve => { reached = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const instrumented = f.service as unknown as { consume(job: unknown): Promise<void> };
  const originalConsume = instrumented.consume.bind(f.service);
  instrumented.consume = async job => { reached(); await gate; await originalConsume(job); };
  const starts = await Promise.allSettled([
    f.service.startFromQueue(f.input, f.browser),
    f.service.startFromQueue({ ...f.input, profileId: "profile-2" }, f.browser)
  ]);
  assert.equal(starts.filter(result => result.status === "fulfilled").length, 1);
  const busy = starts.find(result => result.status === "rejected") as PromiseRejectedResult;
  assert.match(busy.reason.message, /student_records_busy/);
  await consuming;
  assert.equal((await f.service.status())[0].state, "verified");
  await assert.rejects(f.service.startFromQueue({ ...f.input, profileId: "profile-3" }, f.browser), /student_records_busy/);
  release(); await finished(f.service);
  await assert.rejects(f.service.startFromQueue(f.input, f.browser), /student_selection_required/);
  assert.equal(f.counts().submits, 1);
});

for (const prior of [{ state: "verified" }, { state: "rejected" }, { state: "unknown", consumed: true }]) test(`legacy ${prior.state}${prior.consumed ? " consumed" : ""} session cannot replay even without submittedAt`, async () => {
  const f = await fixture("success");
  f.browser.fill = async () => { throw new Error("Form not ready"); };
  await f.service.startFromQueue(f.input, f.browser); await finished(f.service);
  const history = JSON.parse(await readFile(f.state, "utf8"));
  Object.assign(history[0], prior);
  assert.equal(history[0].submittedAt, undefined);
  await atomicWriteFile(f.state, JSON.stringify(history));
  const restarted = new StudentVerificationService(f.state, () => f.browser, async () => ({ status: async () => ({ connected: true, email: "inbox@example.com" }) } as unknown as GmailOAuthClient));
  f.browser.fill = async () => {};
  await restarted.startFromQueue(f.input, f.browser);
  const next = await finished(restarted);
  assert.equal(next.state, "manual_required"); assert.match(next.message, /đã được gửi/);
  assert.equal(f.counts().submits, 0);
  assert.equal((await restarted.status()).length, 2);
});

test("consume failure preserves the terminal result and keeps the submitted record outside the queue", async () => {
  const f = await fixture("success");
  let fills = 0, failConsume = true;
  f.browser.fill = async () => { fills++; };
  f.browser.status = async () => ({ step: "success", errorIds: [], verified: true, offerGranted: false });
  const instrumented = f.service as unknown as { consume(job: unknown): Promise<void> };
  const originalConsume = instrumented.consume.bind(f.service);
  instrumented.consume = async job => {
    if (failConsume) { failConsume = false; throw new Error("TXT write unavailable"); }
    await originalConsume(job);
  };
  await f.service.startFromQueue(f.input, f.browser);
  const first = await finished(f.service);
  assert.equal(first.state, "verified"); assert.equal(first.consumed, undefined);
  assert.ok(first.submittedAt); assert.match(first.message, /giữ ngoài hàng đợi TXT/);
  assert.equal(await readFile(f.path, "utf8"), "");
  assert.ok(await readFile(`${f.path}.${first.id}.reserved.bak`, "utf8"));
  assert.equal(fills, 1); assert.equal(f.counts().submits, 1);

  await assert.rejects(f.service.startFromQueue(f.input, f.browser), /student_selection_required/);
  assert.equal(fills, 1); assert.equal(f.counts().submits, 1);
  assert.equal(await readFile(f.path, "utf8"), "");
  const history = await f.service.status();
  assert.equal(history.length, 1); assert.deepEqual(history[0], first);
});
