import { randomUUID } from "node:crypto";
import { readFile, unlink } from "node:fs/promises";
import { resolve } from "node:path";
import { atomicWriteFile, readJsonStrict } from "../utils/atomicFile.js";
import { automationCoordinator } from "./automationCoordinator.js";
import { parseStudentRecords, recordFingerprint, serializeStudentRecords, type StudentRecord } from "./studentVerificationData.js";
import { gmailMessageFailure, validGmailMessageFailure, type GmailMessageFailure } from "./studentGmail.js";
import { mailboxReadProgress, type StudentMailbox } from './studentOutlook.js';
import { studentCommandFailure, STUDENT_PRE_SUBMIT_RETRY_CODES, type StudentCommandFailure } from './studentVerificationDiagnostics.js';

export interface StudentStartRequest {
  path: string; recordIndex: number; expectedFingerprint: string; profileId: string; accountEmail?: string;
  mailboxEmail?: string; mailboxFromRecord?: boolean; mailRouteConfirmed: boolean; automaticRestartLimit?: number; flowRunLimit?: number;
}
export type StudentQueueStartRequest = Omit<StudentStartRequest, "recordIndex" | "expectedFingerprint">;
export interface StudentJob {
  id: string; state: string; message: string; updatedAt: string; profileId: string;
  accountEmail?: string; sheerIdVerified: boolean; offerGranted: boolean;
  fingerprint: string; path: string; verificationId?: string; programId?: string;
  submittedAt?: number; messageId?: string; consumed?: boolean;
  submissionIntents?: Record<string, number>;
  attemptedVerificationIds?: string[]; messageIds?: string[]; restartCount?: number; automaticRestartLimit?: number;
  flowRunCount?: number; flowRunLimit?: number;
  documentUploadAttemptedIds?: string[];
  documentUploadAttempts?: Record<string, number>;
  dequeued?: boolean; recordIndex?: number;
  failure?: StudentCommandFailure;
  lastRestartFailure?: StudentCommandFailure;
  mailFailure?: GmailMessageFailure;
}
export interface StudentBrowser {
  attach(profileId: string, signal?: AbortSignal): Promise<void>;
  accountEmail(): Promise<string>;
  openForm(accountEmail: string, signal?: AbortSignal): Promise<{ verificationId: string; programId: string }>;
  resumeSession?(verificationId: string, programId: string, signal?: AbortSignal): Promise<void>;
  fill(record: StudentRecord, signal?: AbortSignal): Promise<void>;
  submit(signal?: AbortSignal): Promise<void>;
  uploadDocuments?(record: StudentRecord, signal?: AbortSignal): Promise<void>;
  status(signal?: AbortSignal): Promise<{ step: string; errorIds: string[]; verified: boolean; offerGranted: boolean; restartRequired?: boolean; documentRetryAllowed?: boolean }>;
  openEmailLink(url: string, signal?: AbortSignal): Promise<void>;
  disconnect(): Promise<void>;
}
const terminal = new Set(["verified", "rejected", "manual_required", "unknown", "cancelled", "failed"]);
export const DEFAULT_STUDENT_AUTOMATIC_RESTART_LIMIT = 50;
export const MAX_STUDENT_AUTOMATIC_RESTART_LIMIT = 1000;
export const DEFAULT_STUDENT_FLOW_RUN_LIMIT = DEFAULT_STUDENT_AUTOMATIC_RESTART_LIMIT + 1;
export const MAX_STUDENT_FLOW_RUN_LIMIT = MAX_STUDENT_AUTOMATIC_RESTART_LIMIT + 1;
export function studentFlowRunLimit(value: unknown): number {
  if (value === undefined) return DEFAULT_STUDENT_FLOW_RUN_LIMIT;
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > MAX_STUDENT_FLOW_RUN_LIMIT) throw new Error(`Số lượt chạy phải là số nguyên từ 1 đến ${MAX_STUDENT_FLOW_RUN_LIMIT}.`);
  return value as number;
}
export const MAX_STUDENT_DOCUMENT_UPLOADS = 3;
export const STUDENT_DOCUMENT_REVIEW_WAIT_MS = 30 * 60_000;
export function studentAutomaticRestartLimit(value: unknown): number {
  if (value === undefined) return DEFAULT_STUDENT_AUTOMATIC_RESTART_LIMIT;
  if (!Number.isInteger(value) || (value as number) < 0 || (value as number) > MAX_STUDENT_AUTOMATIC_RESTART_LIMIT) throw new Error(`Giới hạn chạy lại phải là số nguyên từ 0 đến ${MAX_STUDENT_AUTOMATIC_RESTART_LIMIT}.`);
  return value as number;
}
function validJobs(value: unknown): value is StudentJob[] {
  return Array.isArray(value) && value.every((j: any) => j && typeof j.id === "string" && typeof j.state === "string" && typeof j.fingerprint === "string" && (j.accountEmail === undefined || typeof j.accountEmail === "string") && typeof j.path === "string" && typeof j.profileId === "string" &&
    (j.attemptedVerificationIds === undefined || Array.isArray(j.attemptedVerificationIds) && j.attemptedVerificationIds.every((id: unknown) => typeof id === "string")) &&
    (j.submissionIntents === undefined || j.submissionIntents && typeof j.submissionIntents === 'object' && !Array.isArray(j.submissionIntents) && Object.values(j.submissionIntents).every(time => typeof time === 'number' && Number.isFinite(time) && time > 0)) &&
    (j.messageIds === undefined || Array.isArray(j.messageIds) && j.messageIds.every((id: unknown) => typeof id === "string")) &&
    (j.documentUploadAttemptedIds === undefined || Array.isArray(j.documentUploadAttemptedIds) && j.documentUploadAttemptedIds.every((id: unknown) => typeof id === "string")) &&
    (j.documentUploadAttempts === undefined || j.documentUploadAttempts && typeof j.documentUploadAttempts === 'object' && !Array.isArray(j.documentUploadAttempts) && Object.entries(j.documentUploadAttempts).every(([id,count]) => /^[a-f0-9]{24}$/i.test(id) && Number.isInteger(count) && (count as number) >= 1 && (count as number) <= MAX_STUDENT_DOCUMENT_UPLOADS)) &&
    (j.restartCount === undefined || Number.isInteger(j.restartCount) && j.restartCount >= 0) &&
    (j.automaticRestartLimit === undefined || Number.isInteger(j.automaticRestartLimit) && j.automaticRestartLimit >= 0 && j.automaticRestartLimit <= MAX_STUDENT_AUTOMATIC_RESTART_LIMIT) &&
    (j.flowRunLimit === undefined || Number.isInteger(j.flowRunLimit) && j.flowRunLimit >= 1 && j.flowRunLimit <= MAX_STUDENT_FLOW_RUN_LIMIT) &&
    (j.flowRunCount === undefined || Number.isInteger(j.flowRunCount) && j.flowRunCount >= 1 && j.flowRunCount <= (j.flowRunLimit ?? MAX_STUDENT_FLOW_RUN_LIMIT)) &&
    (j.dequeued === undefined || typeof j.dequeued === "boolean") &&
    (j.recordIndex === undefined || Number.isInteger(j.recordIndex) && j.recordIndex >= 0) &&
    (j.failure === undefined || !!studentCommandFailure(j.failure)) &&
    (j.lastRestartFailure === undefined || !!studentCommandFailure(j.lastRestartFailure)) &&
    (j.mailFailure === undefined || validGmailMessageFailure(j.mailFailure)));
}
function delay(ms: number, signal: AbortSignal) {
  return new Promise<void>((ok, fail) => {
    signal.throwIfAborted();
    const abort = () => { clearTimeout(timer); fail(new Error("Stopped")); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", abort); ok(); }, ms);
    signal.addEventListener("abort", abort, { once: true });
  });
}

export class StudentVerificationService {
  private running = new Map<string, { controller: AbortController; promise: Promise<void> }>();
  private activeJobIds = new Set<string>();
  private mutationTail: Promise<void> = Promise.resolve();
  private jobs: StudentJob[] = [];
  private loaded = false;
  private loading?: Promise<void>;
  constructor(private statePath: string, private browserFactory: () => StudentBrowser, private gmail: (email?: string) => Promise<StudentMailbox>, private wait = delay, private timeoutMs = 180_000, private coordinator = automationCoordinator) {}

  private mutate<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.mutationTail.then(operation);
    this.mutationTail = result.then(() => undefined, () => undefined);
    return result;
  }

  private async load() {
    if (this.loaded) return;
    if (this.loading) return this.loading;
    this.loading = this.initialize().finally(() => { this.loading = undefined; });
    return this.loading;
  }
  private async initialize() {
    this.jobs = await readJsonStrict(this.statePath, validJobs) ?? [];
    for (const job of this.jobs) if (!job.submittedAt && !job.consumed) await this.restoreReservationLocked(job).catch(() => undefined);
    for (const job of this.jobs) if (!terminal.has(job.state)) {
      job.state = "unknown"; job.message = "Ứng dụng đã ngắt giữa tác vụ. Kiểm tra phiên hiện có; không tự gửi lại.";
    }
    await atomicWriteFile(this.statePath, JSON.stringify(this.jobs, null, 2));
    this.loaded = true;
  }
  async status(): Promise<StudentJob[]> { await this.load(); return structuredClone(this.jobs); }
  async preview(path: string) {
    await this.load();
    const records = parseStudentRecords(await readFile(resolve(path), "utf8"));
    return { records, fingerprints: records.map(recordFingerprint), jobs: await this.status(), gmail: await (await this.gmail()).status() };
  }
  private async save(job: StudentJob, state: string, message: string) {
    await this.mutate(() => this.saveLocked(job, state, message));
  }
  private async saveLocked(job: StudentJob, state: string, message: string) {
    job.state = state; job.message = message; job.updatedAt = new Date().toISOString();
    await atomicWriteFile(this.statePath, JSON.stringify(this.jobs, null, 2));
  }
  private reservationPath(job: StudentJob) { return `${job.path}.${job.id}.reserved.bak`; }
  private async restoreReservationLocked(job: StudentJob): Promise<boolean> {
    let backup: string;
    try { backup = await readFile(this.reservationPath(job), "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
    const reserved = parseStudentRecords(backup).find(candidate => recordFingerprint(candidate) === job.fingerprint);
    if (!reserved) throw new Error("Bản giữ chỗ không chứa đúng hồ sơ.");
    const currentText = await readFile(job.path, "utf8");
    const current = parseStudentRecords(currentText);
    if (!current.some(candidate => recordFingerprint(candidate) === job.fingerprint)) {
      const next = [...current, reserved];
      if (await readFile(job.path, "utf8") !== currentText) throw new Error("TXT thay đổi trong lúc hoàn trả hồ sơ.");
      await atomicWriteFile(job.path, serializeStudentRecords(next));
    }
    await unlink(this.reservationPath(job)).catch(error => { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; });
    job.dequeued = false;
    return true;
  }
  async start(input: StudentStartRequest, browserOverride?: StudentBrowser): Promise<{ jobId: string }> {
    if (!Number.isInteger(input?.recordIndex)) throw new Error("Cần chọn hồ sơ hợp lệ.");
    return this.begin(input, browserOverride, false);
  }
  async startFromQueue(input: StudentQueueStartRequest, browserOverride: StudentBrowser, resumeJobId?: string): Promise<{ jobId: string }> {
    if (!browserOverride) throw new Error("Queue cần transport extension.");
    return this.begin(input, browserOverride, true, resumeJobId);
  }
  private async begin(input: StudentStartRequest | StudentQueueStartRequest, browserOverride: StudentBrowser | undefined, queue: boolean, resumeJobId?: string): Promise<{ jobId: string }> {
    if (!input || typeof input.path !== "string" || !input.profileId || (input.accountEmail !== undefined && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.accountEmail)) || (!input.mailboxFromRecord && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.mailboxEmail ?? "")) || !input.mailRouteConfirmed) throw new Error("Cần chọn hồ sơ và xác nhận quyền truy cập tuyến nhận thư.");
    const flowRunLimit = input.flowRunLimit === undefined ? studentAutomaticRestartLimit(input.automaticRestartLimit) + 1 : studentFlowRunLimit(input.flowRunLimit);
    const automaticRestartLimit = flowRunLimit - 1;
    if (this.running.has(input.profileId)) throw new Error("Một tác vụ Verify đang chạy trong profile này.");
    if (!input.accountEmail && !browserOverride) throw new Error("Luồng không đọc tài khoản cần transport extension.");
    const controller = new AbortController();
    let complete!: () => void;
    const entry = { controller, promise: new Promise<void>(resolve => { complete = resolve; }) };
    this.running.set(input.profileId, entry);
    const transportSignal = (browserOverride as (StudentBrowser & { signal?: AbortSignal }) | undefined)?.signal;
    const signal = transportSignal ? AbortSignal.any([controller.signal, transportSignal]) : controller.signal;
    let allocatedJob: StudentJob | undefined;
    try {
      await this.load();
      let mail: StudentMailbox | undefined;
      if (!input.mailboxFromRecord) {
        mail = await this.gmail(); const connected = await mail.status();
        if (!connected.connected || connected.email?.toLowerCase() !== input.mailboxEmail!.toLowerCase()) throw new Error("Gmail chưa kết nối đúng hộp thư.");
      }
      const bindMailbox = async (record: StudentRecord) => {
        if (!input.mailboxFromRecord) return;
        mail = await this.gmail(record.email);
      };
      const { job, record } = await this.mutate(async () => {
        signal.throwIfAborted();
        const resolvedPath = resolve(input.path);
        if (resumeJobId) {
          const job = this.jobs.find(candidate => candidate.id === resumeJobId);
          if (!queue || !browserOverride?.resumeSession || !job || job.profileId !== input.profileId || job.path !== resolvedPath || job.state !== 'unknown' || job.consumed || !job.submittedAt || !job.verificationId || !job.programId || this.activeJobIds.has(job.id)) throw new Error('Không thể đối chiếu tác vụ cũ trong profile này.');
          const records = parseStudentRecords(await readFile(this.reservationPath(job),'utf8'));
          const record = records.find(candidate => recordFingerprint(candidate) === job.fingerprint);
          if (!record || this.jobs.some(candidate => this.activeJobIds.has(candidate.id) && candidate.fingerprint === job.fingerprint)) throw new Error('Không thể giữ đúng hồ sơ cho phiên cần đối chiếu.');
          await bindMailbox(record);
          allocatedJob = job; this.activeJobIds.add(job.id); delete job.failure; delete job.mailFailure;
          await this.saveLocked(job,'queued','Đang nối lại đúng phiên và hồ sơ cũ để đọc kết quả; không gửi lại form.');
          return { job,record };
        }
        const text = await readFile(resolvedPath, "utf8");
        const records = parseStudentRecords(text);
        const fingerprints = records.map(recordFingerprint);
        if (new Set(fingerprints).size !== fingerprints.length) throw new Error("Student_info.txt có hồ sơ trùng hoàn toàn. Xóa bản trùng trước khi chạy nhiều profile.");
        const reserved = new Set(this.jobs.filter(job => this.activeJobIds.has(job.id)).map(job => job.fingerprint));
        const selected = input as StudentStartRequest;
        const recordIndex = queue ? records.findIndex(record => !reserved.has(recordFingerprint(record))) : selected.recordIndex;
        const record = records[recordIndex];
        if (!record) {
          if (!queue && this.jobs.some(job => this.activeJobIds.has(job.id) && job.fingerprint === selected.expectedFingerprint)) {
            throw new Error("Hồ sơ đang được một lần chạy khác sử dụng. Chờ lần chạy đó kết thúc.");
          }
          const heldOnPath = this.jobs.some(job => this.activeJobIds.has(job.id) && job.path === resolvedPath);
          throw new Error(queue ? records.length || heldOnPath ? "student_records_busy" : "student_selection_required" : "Không tìm thấy hồ sơ ở vị trí đã chọn.");
        }
        const fingerprint = recordFingerprint(record);
        if (!queue && fingerprint !== selected.expectedFingerprint) throw new Error("TXT đã thay đổi sau khi xem trước; đọc lại trước khi chạy.");
        if (reserved.has(fingerprint)) throw new Error("Hồ sơ đang được một lần chạy khác sử dụng. Chờ lần chạy đó kết thúc.");
        await bindMailbox(record);
        signal.throwIfAborted();
        const job: StudentJob = { id: randomUUID(), state: "reserve_intent", message: "Đang lấy hồ sơ khỏi hàng đợi TXT và tạo bản giữ chỗ.", updatedAt: new Date().toISOString(), profileId: input.profileId, accountEmail: input.accountEmail, sheerIdVerified: false, offerGranted: false, fingerprint, path: resolvedPath, automaticRestartLimit, flowRunLimit, flowRunCount: 1, recordIndex };
        allocatedJob = job; this.activeJobIds.add(job.id);
        this.jobs.push(job); await this.saveLocked(job, "reserve_intent", job.message);
        await atomicWriteFile(this.reservationPath(job), serializeStudentRecords([record]));
        if (await readFile(job.path, "utf8") !== text) throw new Error("TXT thay đổi trong lúc cấp hồ sơ; chưa bắt đầu tác vụ.");
        job.dequeued = true;
        await atomicWriteFile(job.path, serializeStudentRecords(records.filter((_candidate, index) => index !== recordIndex)));
        await this.saveLocked(job, "queued", "Đã lấy hồ sơ khỏi TXT và giữ riêng cho profile; đang chờ transport.");
        return { job, record };
      });
      if(input.mailboxFromRecord) {
        const status=await mail!.status(signal);signal.throwIfAborted();
        if(!status.connected||status.email?.toLowerCase()!==record.email.toLowerCase())throw new Error('outlook_mailbox_mismatch');
      }
      const execute = () => this.execute(job, {...input,mailboxEmail:input.mailboxFromRecord?record.email:input.mailboxEmail}, record, mail!, signal, browserOverride,!!resumeJobId);
      const work = browserOverride ? execute() : this.coordinator.runExclusive(`student-verify:${job.id}`, execute, { timeoutMs: 1000, signal });
      void work.catch(async () => {
        if (!terminal.has(job.state)) await this.save(job, "failed", "Không lấy được quyền điều khiển hoặc không lưu được trạng thái; kiểm tra phiên trước khi thao tác tiếp.");
      }).catch(() => undefined).finally(() => { this.activeJobIds.delete(job.id); if (this.running.get(input.profileId) === entry) this.running.delete(input.profileId); complete(); });
      return { jobId: job.id };
    } catch (error) {
      let restored = false;
      if (allocatedJob && !allocatedJob.submittedAt) restored = await this.mutate(() => this.restoreReservationLocked(allocatedJob!)).catch(() => false);
      if (allocatedJob && !terminal.has(allocatedJob.state)) {
        await this.save(allocatedJob, allocatedJob.submittedAt?'unknown':signal.aborted ? "cancelled" : "failed", restored ? "Không thể bắt đầu tác vụ; hồ sơ đã được trả lại TXT." : "Không thể bắt đầu tác vụ; kiểm tra bản giữ chỗ trước khi chạy lại.").catch(() => undefined);
      }
      if (allocatedJob) this.activeJobIds.delete(allocatedJob.id); if (this.running.get(input.profileId) === entry) this.running.delete(input.profileId); complete(); throw error;
    }
  }
  async stop(profileId?: string): Promise<void> {
    const entries = profileId ? [this.running.get(profileId)].filter((entry): entry is { controller: AbortController; promise: Promise<void> } => !!entry) : [...this.running.values()];
    entries.forEach(entry => entry.controller.abort()); await Promise.all(entries.map(entry => entry.promise));
  }
  private async account(browser: StudentBrowser, expected?: string) {
    if (!expected) return;
    if ((await browser.accountEmail()).toLowerCase() !== expected.toLowerCase()) throw new Error("Tài khoản ChatGPT khác tài khoản đã chọn.");
  }
  private async consume(job: StudentJob) {
    await this.mutate(() => this.consumeLocked(job));
  }
  private async consumeLocked(job: StudentJob) {
    if (job.dequeued) {
      const backup = await readFile(this.reservationPath(job), "utf8");
      const currentText = await readFile(job.path, "utf8");
      const current = parseStudentRecords(currentText);
      const remaining = current.filter(record => recordFingerprint(record) !== job.fingerprint);
      await atomicWriteFile(`${job.path}.${job.id}.used.bak`, backup);
      if (remaining.length !== current.length) {
        if (await readFile(job.path, "utf8") !== currentText) { await this.saveLocked(job, job.state, `${job.message} TXT thay đổi trong lúc hoàn tất; hồ sơ vẫn được giữ ngoài hàng đợi.`); return; }
        await atomicWriteFile(job.path, serializeStudentRecords(remaining));
      }
      await unlink(this.reservationPath(job));
      job.consumed = true; await this.saveLocked(job, job.state, job.message); return;
    }
    const text = await readFile(job.path, "utf8");
    const records = parseStudentRecords(text);
    const index = records.findIndex(record => recordFingerprint(record) === job.fingerprint);
    if (index < 0) { await this.saveLocked(job, job.state, `${job.message} Hồ sơ không còn trong TXT; file được giữ nguyên.`); return; }
    const remaining = records.filter((_record, i) => i !== index);
    // Keep the execution's reservation through the entire TXT update and cleanup.
    await atomicWriteFile(`${job.path}.${job.id}.used.bak`, text);
    if (await readFile(job.path, "utf8") !== text) { await this.saveLocked(job, job.state, `${job.message} TXT thay đổi trong lúc xử lý; chưa xóa hồ sơ.`); return; }
    await atomicWriteFile(job.path, serializeStudentRecords(remaining));
    job.consumed = true; await this.saveLocked(job, job.state, job.message);
  }
  private async execute(job: StudentJob, input: StudentQueueStartRequest, record: StudentRecord, mail: StudentMailbox, signal: AbortSignal, browserOverride?: StudentBrowser, resume = false) {
    const browser = browserOverride ?? this.browserFactory(); let sent = resume, sessionBlocked = false;
    let reusedUnsubmittedSession = false;
    job.flowRunLimit ??= (job.automaticRestartLimit ?? DEFAULT_STUDENT_AUTOMATIC_RESTART_LIMIT) + 1;
    job.flowRunCount ??= (job.restartCount ?? 0) + 1;
    let nextRun = false;
    const requestRestart = async (reason: string, failure?: StudentCommandFailure) => {
      signal.throwIfAborted();
      const limit = job.flowRunLimit!;
      if (job.flowRunCount! >= limit) {
        job.failure = failure;
        let restored = false;
        if (!sent) restored = await this.mutate(() => this.restoreReservationLocked(job)).catch(() => false);
        await this.save(job, 'manual_required', `${reason} Đã chạy đủ ${job.flowRunCount}/${limit} lượt.${restored ? ' Hồ sơ đã được trả lại TXT.' : ' Hồ sơ được giữ để kiểm tra.'}`);
        return false;
      }
      delete job.failure;
      job.lastRestartFailure = failure;
      await this.save(job, 'restarting', `${reason} Đã chạy ${job.flowRunCount}/${limit} lượt; đang chờ chạy lượt ${job.flowRunCount! + 1}.`);
      await this.wait(2500, signal);
      signal.throwIfAborted();
      nextRun = true;
      return true;
    };
    try {
      await browser.attach(job.profileId, signal); await this.account(browser, job.accountEmail);
      while (true) {
        signal.throwIfAborted();
        try {
          if (nextRun) {
            job.flowRunCount!++; job.restartCount = job.flowRunCount! - 1; nextRun = false;
          }
          const restartCount = job.restartCount ?? 0;
          const resuming = resume; resume = false;
          let session: { verificationId: string; programId: string };
          if (resuming) {
            session = { verificationId: job.verificationId!,programId: job.programId! };
            await browser.resumeSession!(session.verificationId,session.programId,signal);
            await this.save(job,'checking','Đang đọc kết quả và tìm thư của đúng phiên cũ; không gửi lại form.');
          } else {
            await this.save(job, restartCount ? "restarting" : "opening", `Đang mở trang và chạy lượt ${job.flowRunCount}/${job.flowRunLimit}.`);
            session = await browser.openForm(job.accountEmail ?? "", signal);
            await this.mutate(async () => {
              const attempted = new Set(job.attemptedVerificationIds ?? []);
              const reusedByThisJob = attempted.has(session.verificationId);
              const usedByAnotherJob = this.jobs.some(j => j.id !== job.id && (j.verificationId === session.verificationId || j.attemptedVerificationIds?.includes(session.verificationId)) && (this.activeJobIds.has(j.id) || (j.submissionIntents ? j.submissionIntents[session.verificationId] !== undefined : j.submittedAt !== undefined) || j.consumed || j.state === "verified" || j.state === "rejected"));
              if (reusedByThisJob || usedByAnotherJob) {
                reusedUnsubmittedSession = reusedByThisJob && !usedByAnotherJob
                  && job.submissionIntents?.[session.verificationId] === undefined && job.submittedAt === undefined;
                sessionBlocked = true; throw new Error("Phiên xác minh đang chạy hoặc đã gửi trong journal.");
              }
              job.verificationId = session.verificationId; job.programId = session.programId;
              job.attemptedVerificationIds = [...attempted, session.verificationId];
              job.submissionIntents ??= {};
              delete job.messageId;
              await this.saveLocked(job, "form_ready", "Đang điền và đọc lại đủ các trường.");
            });
            await browser.fill(record, signal); await this.account(browser, job.accountEmail);
            signal.throwIfAborted(); job.submittedAt = Date.now();
            job.submissionIntents = { ...job.submissionIntents, [session.verificationId]: job.submittedAt };
            await this.save(job, "submit_intent", "Đã ghi ý định gửi; không tự gửi lại nếu kết quả không rõ.");
            sent = true; await browser.submit(signal);
            await this.save(job, "checking", "Đang chờ trạng thái từ phiên xác minh.");
          }
          let deadline = Date.now() + this.timeoutMs;
          let linkOpened = resuming && !!job.messageId, restartRequested = false, documentReviewObserved = false;
          let mailChecks=0;
          while (Date.now() < deadline) {
            signal.throwIfAborted();
            const status = await browser.status(signal);
            if (status.step === 'httpError' || status.step === 'transportError') {
              job.failure = { code: 'student_verification_http_error',command: 'status' };
              await this.save(job,'unknown','Yêu cầu xác minh bị lỗi HTTP hoặc ngắt kết nối. Kết quả gửi chưa rõ; giữ hồ sơ để đối chiếu, không tự gửi lại.'); return;
            }
            if (resuming && status.step === 'collectStudentPersonalInfo') {
              await this.save(job,'manual_required','Phiên cũ đang hiện form nhập lại nhưng lần gửi trước chưa rõ. Đã dừng để tránh gửi trùng.'); return;
            }
            const documentAttempts = job.documentUploadAttempts?.[session.verificationId] ?? ((job.documentUploadAttemptedIds ?? []).includes(session.verificationId) ? 1 : 0);
            if (status.step === 'docReviewLimitExceeded' || status.errorIds.includes('docReviewLimitExceeded')) {
              await this.save(job, 'manual_required', 'Trang đã giới hạn số lần gửi tài liệu. Đã dừng; không tạo phiên mới để gửi vượt giới hạn.'); return;
            }
            if (status.errorIds.includes('fraudRulesReject')) {
              await this.save(job, 'rejected', 'Backend từ chối chống gian lận. Tác vụ đã dừng.');
              await this.consume(job); return;
            }
            if (status.step === 'rateLimit') {
              if (!await requestRestart('SheerID báo Verification Limit Exceeded hoặc HTTP 429.', { code: 'student_verification_rate_limited',command: 'status' })) return;
              restartRequested = true; break;
            }
            if (status.restartRequired && linkOpened && !documentAttempts) {
              if (!await requestRestart('Liên kết email báo không thể tiếp tục.')) return;
              restartRequested = true; break;
            }
            if (status.errorIds.length || status.step === "error") {
              const fraud = status.errorIds.includes("fraudRulesReject");
              await this.save(job, "rejected", fraud ? "Backend từ chối chống gian lận. Tác vụ đã dừng." : "Phiên xác minh bị từ chối/lỗi. Tác vụ đã dừng.");
              await this.consume(job); return;
            }
            job.sheerIdVerified = status.verified; job.offerGranted = status.offerGranted;
            if (status.verified) {
              await this.save(job, "verified", status.offerGranted ? "SheerID đã xác minh; ChatGPT đã xác nhận quyền lợi." : "SheerID đã xác minh; chưa xác nhận quyền lợi trên ChatGPT.");
              await this.consume(job); return;
            }
            if (status.step === 'pending' && documentAttempts) documentReviewObserved = true;
            if (status.step === "docUpload") {
              if (!browser.uploadDocuments) {
                await this.save(job, "manual_required", "Trang yêu cầu tài liệu; transport hiện tại chưa hỗ trợ tải tài liệu."); return;
              }
              if (!documentAttempts || documentReviewObserved || status.documentRetryAllowed) {
                if (documentAttempts >= MAX_STUDENT_DOCUMENT_UPLOADS) {
                  await this.save(job, 'manual_required', 'Tài liệu chưa được chấp nhận sau 3 lần upload. Đã dừng và giữ nguyên phiên để kiểm tra.'); return;
                }
                job.documentUploadAttempts = { ...job.documentUploadAttempts, [session.verificationId]: documentAttempts + 1 };
                job.documentUploadAttemptedIds = [...new Set([...(job.documentUploadAttemptedIds ?? []), session.verificationId])];
                await this.save(job, "document_upload_intent", `Đang lấy PDF mới và gửi tài liệu (${documentAttempts + 1}/${MAX_STUDENT_DOCUMENT_UPLOADS}); không tự làm lại nếu mất kết nối.`);
                await browser.uploadDocuments(record, signal);
                documentReviewObserved = false;
                await this.save(job, "checking_document", `Đã gửi tài liệu (${documentAttempts + 1}/${MAX_STUDENT_DOCUMENT_UPLOADS}); đang chờ trang trả kết quả review, tối đa 30 phút mỗi lần.`);
                deadline = Date.now() + STUDENT_DOCUMENT_REVIEW_WAIT_MS;
              }
            }
            if (status.step === "emailLoop" && !linkOpened) {
              if(job.state!=='awaiting_email')await this.save(job, "awaiting_email", "Đang tìm thư xác minh khớp chính xác hộp thư và phiên.");
              let match: { messageId: string; url: string } | null;
              try {
                match = await mail.findVerificationMessage({ email: input.mailboxEmail!, recipientEmail: record.email, verificationId: session.verificationId, programId: session.programId, submittedAt: job.submittedAt!, usedMessageIds: this.jobs.flatMap(j => [...(j.messageIds ?? []), ...(j.messageId ? [j.messageId] : [])]), signal });
                mailChecks++;
            } catch (error) {
              job.mailFailure = gmailMessageFailure(error);
              await this.save(job,'unknown',`Không đọc được thư xác minh: ${job.mailFailure.code}${job.mailFailure.httpStatus ? ` (HTTP ${job.mailFailure.httpStatus})` : ''}. Giữ đúng phiên và hồ sơ để đối chiếu; không gửi lại form.`); return;
            }
            if (match) {
              await this.account(browser, job.accountEmail); signal.throwIfAborted(); job.messageId = match.messageId;
              job.messageIds = [...new Set([...(job.messageIds ?? []), match.messageId])];
              await this.save(job, "open_link_intent", "Đã ghi ý định mở thư xác minh; không tự mở lại nếu mất kết nối.");
              linkOpened = true; await browser.openEmailLink(match.url, signal);
              await this.save(job, "checking", "Đã mở đúng liên kết; đang kiểm tra kết quả.");
            } else {
              const progress=mailboxReadProgress(mail.readDiagnostics?.(session.verificationId));
              if(progress)await this.save(job,'awaiting_email',`${progress} Đã kiểm tra ${mailChecks} lần; đang chờ link của phiên hiện tại, chưa mở thư khác.`);
            }
          }
          if (!["emailLoop", "collectStudentPersonalInfo", "docUpload", "success", "verified", "pending"].includes(status.step)) {
            await this.save(job, "manual_required", "Trang yêu cầu bước khác hoặc trạng thái chưa hỗ trợ. Cần kiểm tra thủ công."); return;
          }
          await this.wait(2500, signal);
        }
        if (restartRequested) continue;
        const mailProgress=job.state==='awaiting_email'?mailboxReadProgress(mail.readDiagnostics?.(session.verificationId)):undefined;
        await this.save(job, "unknown", `Hết thời gian chờ.${mailProgress?` ${mailProgress} API chưa trả link mới có thể mở của phiên này.`:''} Hồ sơ được giữ ngoài TXT để đối chiếu và tránh gửi trùng.`); return;
        } catch (error) {
          const failure = studentCommandFailure(error);
          const rateLimited = failure?.code === 'student_verification_rate_limited';
          const safePreSubmit = failure && ['openForm','fill'].includes(failure.command) && STUDENT_PRE_SUBMIT_RETRY_CODES.includes(failure.code as any);
          if ((!rateLimited && !safePreSubmit) || signal.aborted) throw error;
          if (!await requestRestart(rateLimited ? 'SheerID báo Verification Limit Exceeded hoặc HTTP 429.' : `Form chưa hoàn tất (${failure!.code}).`, failure)) return;
        }
      }
    } catch (error) {
      if (terminal.has(job.state)) { await this.save(job, job.state, `${job.message} Chưa hoàn tất lưu trữ hồ sơ; hồ sơ vẫn được giữ ngoài hàng đợi TXT.`); return; }
      job.failure = studentCommandFailure(error) ?? (sessionBlocked ? job.lastRestartFailure : undefined);
      const blockedMessage = reusedUnsubmittedSession
        ? `Trang trả lại cùng phiên chưa gửi của lượt trước; không có phiên mới. Đã dừng trước khi điền hoặc gửi lại.${job.lastRestartFailure ? ` Lỗi lượt trước: ${job.lastRestartFailure.code} (${job.lastRestartFailure.command}).` : ''}`
        : "Phiên xác minh đang chạy hoặc đã được gửi. Chưa gửi lại form; mở phiên xác minh mới để chạy.";
      let restored = false;
      if (!sent) restored = await this.mutate(() => this.restoreReservationLocked(job)).catch(() => false);
      await this.save(job, sent ? "unknown" : signal.aborted ? "cancelled" : "manual_required", sent ? "Tác vụ ngắt sau khi gửi. Hồ sơ được giữ ngoài TXT để tránh gửi trùng." : sessionBlocked ? blockedMessage : !job.verificationId ? `Chưa vào được form xác minh. ${restored ? "Hồ sơ đã được trả lại TXT." : "Bản giữ chỗ được giữ để kiểm tra."}` : signal.aborted ? `Đã dừng trước khi gửi. ${restored ? "Hồ sơ đã được trả lại TXT." : "Bản giữ chỗ được giữ để kiểm tra."}` : `Không thể tiếp tục trước khi gửi. ${restored ? "Hồ sơ đã được trả lại TXT." : "Bản giữ chỗ được giữ để kiểm tra."}`);
    } finally { await browser.disconnect().catch(() => undefined); }
  }
}
