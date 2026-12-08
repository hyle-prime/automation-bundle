import test from 'node:test';
import assert from 'node:assert/strict';
import type { Frame } from 'playwright';
import { fillStudentFrame, officialStudentUrl, verificationIdentity, parseStudentStatus, sameRuntime, StudentVerificationBrowser } from './core/studentVerificationBrowser.js';
import type { StudentRecord } from './core/studentVerificationData.js';
import type { GpmApiClient } from './gpm/apiClient.js';

const verificationId = '6aca6adcbdbd173fbb0af593';
const programId = '6a76567584533474d683fa03';
const record: StudentRecord = { schoolName: 'Example University', firstName: 'Test', lastName: 'Student', birthMonth: 7, birthDay: 3, birthYear: 2004, email: 'test@example.edu' };
function fixture(ambiguousSchool = false) {
  const values = new Map<string, string>(); const clicks: string[] = [];
  const locate = (selector: string, option = false) => ({
    async waitFor() {}, async count() { return option && ambiguousSchool && selector === record.schoolName ? 2 : 1; },
    async isVisible() { return true; }, async fill(value: string) { values.set(selector, value); },
    async inputValue() { return values.get(selector) ?? ''; }, async innerText() { return 'Must be your school-issued email address'; },
    async click() { clicks.push(selector); if (option) values.set(selector === record.schoolName ? '#sid-college-name' : '#sid-birthdate__month', selector); }
  });
  const frame = { locator: (selector: string) => locate(selector), getByRole: (_role: string, options: { name: string }) => locate(options.name, true) } as unknown as Frame;
  return { frame, values, clicks };
}
test('official URL rejects suffix tricks, credentials and bare program sessions', () => {
  assert.throws(() => officialStudentUrl('https://services.sheerid.com.evil.test/verify/'));
  assert.throws(() => officialStudentUrl('https://user@services.sheerid.com/verify/'));
  assert.throws(() => verificationIdentity(`https://services.sheerid.com/verify/${programId}/`));
  assert.deepEqual(verificationIdentity(`https://services.sheerid.com/verify/${programId}/?verificationId=${verificationId}`), { verificationId, programId });
});
test('HTTP response payload must match active ID and terminal error is not success', () => {
  assert.equal(parseStudentStatus({ verificationId: 'other', currentStep: 'success' }, verificationId), null);
  assert.deepEqual(parseStudentStatus({ verificationId, currentStep: 'error', errorIds: ['fraudRulesReject'] }, verificationId), { step: 'error', errorIds: ['fraudRulesReject'], verified: false, offerGranted: false });
  assert.equal(parseStudentStatus({ verificationId, currentStep: 'emailLoop', errorIds: [] }, verificationId)?.verified, false);
  assert.equal(parseStudentStatus({ verificationId, currentStep: 'success', errorIds: [] }, verificationId)?.verified, true);
});
test('school and birth month select exact official options and all field values are checked', async () => {
  const { frame, values, clicks } = fixture();
  await fillStudentFrame(frame, record);
  assert.ok(clicks.includes(record.schoolName)); assert.ok(clicks.includes('July'));
  assert.equal(values.get('#sid-first-name'), record.firstName); assert.equal(values.get('#sid-email'), record.email);
});
test('ambiguous school options stop, while any syntactically valid TXT email can be filled', async () => {
  await assert.rejects(fillStudentFrame(fixture(true).frame, record), /ambiguous/);
  const { frame, values } = fixture();
  await fillStudentFrame(frame, { ...record, email: 'person@gmail.com' });
  assert.equal(values.get('#sid-email'), 'person@gmail.com');
});
test('runtime attachment identity detects process replacement', () => {
  const runtime = { endpoint: 'http://127.0.0.1:1234', browserIdentity: 'ws://127.0.0.1:1234/devtools/browser/one', browserPid: 1, processStartedAt: '2026-10-11', profileDirectory: 'C:\\Profiles\\One' };
  assert.equal(sameRuntime(runtime, { ...runtime }), true);
  assert.equal(sameRuntime(runtime, { ...runtime, browserPid: 2 }), false);
});
test('rejected form and a repeated submit cannot click submit', async () => {
  const driver = new StudentVerificationBrowser({} as GpmApiClient);
  const state = driver as unknown as Record<string, unknown>;
  state.browser = {}; state.identity = { verificationId, programId }; state.expectedAccount = 'account@example.com';
  state.filled = true;
  state.accountEmail = async () => 'account@example.com';
  let clicks = 0;
  state.frame = { getByRole: () => ({ isVisible: async () => true }), locator: () => ({ click: async () => { clicks++; } }) };
  await assert.rejects(driver.submit(), /not permitted/); assert.equal(clicks, 0);
  state.submitted = true;
  await assert.rejects(driver.submit(), /not permitted/); assert.equal(clicks, 0);
});
test('existing direct form and one safe pre-submit entry gate are distinguished from rejection', async () => {
  for (const mode of ['direct', 'gate', 'rejected']) {
    const driver = new StudentVerificationBrowser({} as GpmApiClient);
    const state = driver as unknown as Record<string, unknown>;
    let ready = mode === 'direct'; let retries = 0;
    const frame = {
      url: () => `https://services.sheerid.com/verify/${programId}/?verificationId=${verificationId}`,
      locator: () => ({ isVisible: async () => ready, waitFor: async () => { assert.equal(ready, true); }, count: async () => 1 }),
      getByRole: (role: string) => ({ count: async () => 1, isVisible: async () => role === 'heading' ? mode === 'rejected' : mode === 'gate', click: async () => { retries++; ready = true; } })
    };
    state.browser = {}; state.chatPage = () => ({}); state.findFrame = () => frame;
    state.accountEmail = async () => 'account@example.com';
    if (mode === 'rejected') await assert.rejects(driver.openForm('account@example.com'), /rejected/);
    else assert.deepEqual(await driver.openForm('account@example.com'), { verificationId, programId });
    assert.equal(retries, mode === 'gate' ? 1 : 0);
  }
});
test('entry gate refreshes verification identity instead of returning the stale ID', async () => {
  const driver = new StudentVerificationBrowser({} as GpmApiClient);
  const state = driver as unknown as Record<string, unknown>;
  let ready = false; const replacementId = 'aaaaaaaaaaaaaaaaaaaaaaaa';
  const frame = {
    url: () => `https://services.sheerid.com/verify/${programId}/?verificationId=${ready ? replacementId : verificationId}`,
    locator: () => ({ isVisible: async () => ready, waitFor: async () => { assert.equal(ready, true); }, count: async () => 1 }),
    getByRole: (role: string) => ({ count: async () => 1, isVisible: async () => role !== 'heading', click: async () => { ready = true; } })
  };
  state.browser = {}; state.chatPage = () => ({}); state.findFrame = () => frame;
  state.accountEmail = async () => 'account@example.com';
  assert.deepEqual(await driver.openForm('account@example.com'), { verificationId: replacementId, programId });
});
test('cross-tab verification and enrollment responses cannot establish success or grant', async () => {
  const driver = new StudentVerificationBrowser({} as GpmApiClient);
  const state = driver as unknown as { identity: object; page: object; current: object; observe(response: unknown): Promise<void> };
  const parentPage = {}; const otherPage = {};
  state.identity = { verificationId, programId }; state.page = parentPage;
  const response = (page: object, url: string, data: object, method = 'GET') => ({ frame: () => ({ page: () => page }), url: () => url, status: () => 200, request: () => ({ method: () => method }), json: async () => data });
  const success = { verificationId, currentStep: 'success', errorIds: [] };
  await state.observe(response(otherPage, `https://my.sheerid.com/rest/v2/verification/${verificationId}`, success));
  assert.equal((state.current as { verified: boolean }).verified, false);
  await state.observe(response(parentPage, 'https://chatgpt.com/backend-api/students/refresh_enrollment_status', { verification_status: 'verified' }));
  assert.equal((state.current as { offerGranted: boolean }).offerGranted, false);
  await state.observe(response(parentPage, `https://my.sheerid.com/rest/v2/verification/${verificationId}`, success, 'DELETE'));
  assert.equal((state.current as { verified: boolean }).verified, false);
  await state.observe(response(parentPage, `https://my.sheerid.com/rest/v2/verification/${verificationId}`, success));
  assert.equal((state.current as { verified: boolean }).verified, true);
  assert.equal((state.current as { offerGranted: boolean }).offerGranted, false);
});
