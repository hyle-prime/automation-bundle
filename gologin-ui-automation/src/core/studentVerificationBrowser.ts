import { chromium, type Browser, type Frame, type Page, type Locator, type Response } from 'playwright';
import type { GpmApiClient } from '../gpm/apiClient.js';
import { resolveExistingRuntime, type ExistingRuntime } from '../mcp/profileOwnership.js';
import type { StudentRecord } from './studentVerificationData.js';

export interface StudentBrowserStatus { step: string; errorIds: string[]; verified: boolean; offerGranted: boolean; restartRequired?: boolean }
export const STUDENT_ORIGINS = ['https://services.sheerid.com', 'https://my.sheerid.com', 'https://verify.sheerid.com'];
export function officialStudentUrl(value: string): URL {
  const url = new URL(value);
  if (!STUDENT_ORIGINS.includes(url.origin) || url.username || url.password) throw new Error('Untrusted verification URL.');
  return url;
}
export function verificationIdentity(value: string): { verificationId: string; programId: string } {
  const url = officialStudentUrl(value);
  const programId = /^\/verify\/([a-f0-9]{24})(?:\/|$)/i.exec(url.pathname)?.[1];
  const verificationId = url.searchParams.get('verificationId');
  if (!programId || !verificationId || !/^[a-f0-9]{24}$/i.test(verificationId)) throw new Error('Verification iframe has no valid session identity.');
  return { verificationId, programId };
}
export function parseStudentStatus(data: unknown, expectedId: string): StudentBrowserStatus | null {
  if (!data || typeof data !== 'object') return null;
  const row = data as Record<string, unknown>;
  if (row.verificationId !== expectedId || typeof row.currentStep !== 'string' || !Array.isArray(row.errorIds) || !row.errorIds.every(v => typeof v === 'string')) return null;
  const errorIds = row.errorIds as string[];
  return { step: row.currentStep, errorIds, verified: row.currentStep === 'success' && !errorIds.length, offerGranted: false };
}
export function sameRuntime(a: ExistingRuntime, b: ExistingRuntime): boolean {
  return a.endpoint === b.endpoint && a.browserIdentity === b.browserIdentity && a.browserPid === b.browserPid && a.processStartedAt === b.processStartedAt && a.profileDirectory.toLowerCase() === b.profileDirectory.toLowerCase();
}
async function unique(locator: Locator): Promise<Locator> {
  await locator.waitFor({ state: 'visible', timeout: 15_000 });
  if (await locator.count() !== 1 || !await locator.isVisible()) throw new Error('Missing or ambiguous visible verification control.');
  return locator;
}
const months = ['January','February','March','April','May','June','July','August','September','October','November','December'];
export async function fillStudentFrame(frame: Frame, record: StudentRecord): Promise<void> {
  const school = await unique(frame.locator('#sid-college-name'));
  await school.fill(record.schoolName);
  const option = await unique(frame.getByRole('option', { name: record.schoolName, exact: true }));
  await option.click();
  if ((await school.inputValue()).trim().toLowerCase() !== record.schoolName.trim().toLowerCase()) throw new Error('School selection did not match the record.');
  for (const [selector, value] of [['#sid-first-name',record.firstName], ['#sid-last-name',record.lastName], ['#sid-birthdate-day',String(record.birthDay)], ['#sid-birthdate-year',String(record.birthYear)], ['#sid-email',record.email]]) {
    const input = await unique(frame.locator(selector));
    await input.fill(value);
    if (await input.inputValue() !== value) throw new Error('Verification field readback failed.');
  }
  const monthName = months[record.birthMonth - 1];
  if (!monthName) throw new Error('Invalid birth month.');
  const month = await unique(frame.locator('#sid-birthdate__month'));
  await month.click();
  await (await unique(frame.getByRole('option', { name: monthName, exact: true }))).click();
  if (await month.inputValue() !== monthName) throw new Error('Birth month readback failed.');
}

/** Caller owns the shared automationCoordinator lock for the complete job. Never starts/stops a profile. */
export class StudentVerificationBrowser {
  private browser?: Browser;
  private page?: Page;
  private emailPage?: Page;
  private frame?: Frame;
  private identity?: { verificationId: string; programId: string };
  private expectedAccount = '';
  private submitted = false;
  private filled = false;
  private current: StudentBrowserStatus = { step: 'unknown', errorIds: [], verified: false, offerGranted: false };
  private listening = new Set<Page>();
  private observer = (response: Response) => { void this.observe(response).catch(() => {}); };
  constructor(private readonly gpm: GpmApiClient) {}
  private check(signal?: AbortSignal): void { signal?.throwIfAborted(); if (!this.browser) throw new Error('Verification browser is not attached.'); }
  async attach(profileId: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.browser) throw new Error('Browser already attached.');
    const profile = await this.gpm.getProfile(profileId, signal);
    const before = await resolveExistingRuntime(profile);
    const browser = await chromium.connectOverCDP(before.browserIdentity, { timeout: 15_000 });
    try {
      const after = await resolveExistingRuntime(await this.gpm.getProfile(profileId, signal));
      if (!sameRuntime(before, after)) throw new Error('Profile ownership changed during attachment.');
      signal?.throwIfAborted();
      this.browser = browser;
      for (const context of browser.contexts()) {
        for (const page of context.pages()) this.listen(page);
        context.on('page', this.listen);
      }
    } catch (error) { await browser.close(); throw error; }
  }
  private listen = (page: Page): void => { this.listening.add(page); page.on('response', this.observer); };
  private async observe(response: Response): Promise<void> {
    if (!this.identity) return;
    // A different tab can carry stale verification traffic for the same account.
    const sourcePage = response.frame().page();
    if (sourcePage !== this.page && sourcePage !== this.emailPage) return;
    const expectedId = this.identity.verificationId;
    const url = new URL(response.url());
    const verificationPath = `/rest/v2/verification/${expectedId}`;
    const method = response.request().method();
    const supported = method === 'GET' && url.pathname === verificationPath || method === 'POST' && url.pathname === `${verificationPath}/step/collectStudentPersonalInfo`;
    if (STUDENT_ORIGINS.includes(url.origin) && supported && response.status() === 200) {
      const parsed = parseStudentStatus(await response.json(), expectedId);
      if (parsed && this.identity?.verificationId === expectedId) this.current = parsed;
    }
    // ChatGPT verification_status alone is not evidence that an offer was granted.
    // offerGranted stays false until a versioned entitlement contract is verified.
  }
  private chatPage(): Page {
    const pages = this.browser!.contexts().flatMap(context => context.pages()).filter(page => { try { return new URL(page.url()).origin === 'https://chatgpt.com'; } catch { return false; } });
    const studentPages = pages.filter(page => new URL(page.url()).pathname.startsWith('/students/'));
    if (studentPages.length === 1) return studentPages[0]!;
    if (pages.length === 1) return pages[0]!;
    throw new Error('Choose exactly one ChatGPT student tab in this profile.');
  }
  async accountEmail(): Promise<string> {
    this.check();
    const page = this.page ?? this.chatPage();
    const email = await page.evaluate(async () => {
      const response = await fetch('/api/auth/session', { credentials: 'same-origin' });
      if (!response.ok) throw new Error('Cannot read signed-in ChatGPT account.');
      const data = await response.json();
      return data?.user?.email;
    });
    if (typeof email !== 'string' || !email.includes('@')) throw new Error('ChatGPT account is not signed in.');
    return email;
  }
  private async assertAccount(): Promise<void> {
    if ((await this.accountEmail()).toLowerCase() !== this.expectedAccount.toLowerCase()) throw new Error('ChatGPT account changed.');
  }
  private async errorVisible(frame: Frame): Promise<boolean> {
    return await frame.getByRole('heading', { name: "We couldn't continue your verification", exact: true }).isVisible().catch(() => false);
  }
  private findFrame(): Frame | undefined {
    const frames = this.page!.frames().filter(frame => { try { verificationIdentity(frame.url()); return true; } catch { return false; } });
    if (frames.length > 1) throw new Error('Ambiguous student verification frames.');
    return frames[0];
  }
  async openForm(expectedAccountEmail: string, signal?: AbortSignal): Promise<{ verificationId: string; programId: string }> {
    this.check(signal); this.expectedAccount = expectedAccountEmail;
    if (this.emailPage && !this.emailPage.isClosed()) await this.emailPage.close();
    this.emailPage = undefined; this.submitted = false; this.filled = false;
    this.page = this.chatPage();
    await this.assertAccount();
    let frame = this.findFrame();
    if (!frame) {
      await this.page.goto('https://chatgpt.com/students/2026/', { waitUntil: 'domcontentloaded', timeout: 30_000 });
      this.check(signal);
      // Names are read from current DOM; no positional click or hidden control.
      const entry = this.page.getByRole('button', { name: /^(Claim offer|Claim now|Get started|Verify student status)$/i });
      await (await unique(entry)).click();
      await this.page.waitForFunction(() => Array.from(document.querySelectorAll('iframe')).some(el => el.src.includes('services.sheerid.com/verify/') && el.src.includes('verificationId=')), undefined, { timeout: 20_000 });
      frame = this.findFrame();
    }
    if (!frame) throw new Error('Official verification frame was not found.');
    this.frame = frame; this.identity = verificationIdentity(frame.url());
    this.filled = false;
    this.current = { step: 'unknown', errorIds: [], verified: false, offerGranted: false };
    if (await this.errorVisible(frame)) throw new Error('Existing verification is rejected. Stop and use official support; no automatic new session.');
    // A fresh unsubmitted entry gate may offer one Try again; never retry a terminal error.
    if (!await frame.locator('#sid-first-name').isVisible()) {
      const retry = frame.getByRole('button', { name: 'Try again', exact: true });
      if (await retry.count() === 1 && await retry.isVisible() && !await this.errorVisible(frame)) {
        await retry.click();
        this.check(signal);
        frame = this.findFrame();
        if (!frame) throw new Error('Verification frame disappeared after the entry gate.');
      }
    }
    await unique(frame.locator('#sid-first-name'));
    this.frame = frame;
    this.identity = verificationIdentity(frame.url());
    if (await this.errorVisible(frame)) throw new Error('Verification was rejected after the entry gate.');
    this.current.step = 'collectStudentPersonalInfo';
    return this.identity;
  }
  async fill(record: StudentRecord, signal?: AbortSignal): Promise<void> {
    this.check(signal); await this.assertAccount();
    if (!this.frame || this.submitted || this.current.step !== 'collectStudentPersonalInfo') throw new Error('Form is not ready for a new submission.');
    await fillStudentFrame(this.frame, record); this.check(signal); this.filled = true;
  }
  async submit(signal?: AbortSignal): Promise<void> {
    this.check(signal); await this.assertAccount();
    if (!this.frame || !this.identity || !this.filled || this.submitted || await this.errorVisible(this.frame)) throw new Error('Submission is not permitted in this state.');
    const button = await unique(this.frame.locator('#sid-submit-wrapper__collect-info'));
    if (!await button.isEnabled()) throw new Error('Verification form is incomplete.');
    this.submitted = true; // Set before the click; ambiguous effects must never be repeated.
    const responsePromise = this.page!.waitForResponse(response => {
      const url = new URL(response.url());
      return STUDENT_ORIGINS.includes(url.origin) && url.pathname === `/rest/v2/verification/${this.identity!.verificationId}/step/collectStudentPersonalInfo` && response.request().method() === 'POST';
    }, { timeout: 30_000 });
    const [response] = await Promise.all([responsePromise, button.click()]);
    this.check(signal);
    if (!response.ok()) throw new Error(`Verification submit returned HTTP ${response.status()}; reconcile before any further action.`);
    const parsed = parseStudentStatus(await response.json(), this.identity.verificationId);
    if (!parsed) throw new Error('Submission response did not match this verification session.');
    this.current = parsed;
  }
  async status(signal?: AbortSignal): Promise<StudentBrowserStatus> {
    this.check(signal);
    if (this.frame && await this.errorVisible(this.frame) && this.current.step !== 'error') return { ...this.current, step: 'error', verified: false, errorIds: ['unclassified_ui_error'], ...(this.emailPage ? { restartRequired: true } : {}) };
    return { ...this.current, errorIds: [...this.current.errorIds] };
  }
  async openEmailLink(value: string, signal?: AbortSignal): Promise<void> {
    this.check(signal); await this.assertAccount();
    const url = officialStudentUrl(value);
    const ids = [url.searchParams.get('verificationId'), ...url.pathname.split('/')];
    if (!this.identity || !ids.includes(this.identity.verificationId) || this.current.step === 'error') throw new Error('Email link does not match this active verification session.');
    const context = this.page!.context();
    const page = await context.newPage();
    this.emailPage = page;
    await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    this.frame = page.mainFrame(); this.check(signal);
  }
  async disconnect(): Promise<void> {
    for (const page of this.listening) page.off('response', this.observer);
    for (const context of this.browser?.contexts() ?? []) context.off('page', this.listen);
    this.listening.clear();
    await this.browser?.close(); // CDP-connected Browser.close disconnects; does not stop the owned browser.
    this.browser = undefined; this.page = undefined; this.emailPage = undefined; this.frame = undefined;
  }
}
