import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { StudentBrowser } from './studentVerificationService.js';
import type { StudentRecord } from './studentVerificationData.js';
import { STUDENT_EXTENSION_ERROR_CODES, STUDENT_DIAGNOSTIC_FIELDS } from './studentVerificationDiagnostics.js';

type Method = 'openForm' | 'resumeSession' | 'fill' | 'submit' | 'status' | 'openEmailLink' | 'uploadDocuments' | 'authorizeGmail';
export interface StudentExtensionBrowser extends StudentBrowser {
  readonly signal: AbortSignal;
  authorizeGmail(url: string, signal?: AbortSignal): Promise<void>;
}
export interface StudentExtensionBridgeOptions {
  start: (browser: StudentExtensionBrowser, clientId: string, resumeJobId?: string) => Promise<{ jobId: string }>;
  jobStatus?: (jobId: string) => Promise<string | undefined>;
  jobProgress?: (jobId: string) => Promise<{ flowRunCount: number; flowRunLimit: number; message: string } | undefined>;
  commandTimeoutMs?: number;
  transportTtlMs?: number;
  tombstoneTtlMs?: number;
  maxActiveTransports?: number;
  maxTombstones?: number;
  now?: () => number;
}
export interface StudentExtensionCommand { commandId: string; method: Method; args: Record<string, unknown> }
export type StudentStartupError = 'student_selection_required' | 'student_records_busy' | 'gmail_setup_required' | 'gmail_authorization_failed' | 'already_running' | 'student_data_changed' | 'outlook_pool_unavailable' | 'outlook_pool_invalid' | 'outlook_account_missing' | 'outlook_account_conflict' | 'outlook_authorization_failed' | 'outlook_mailbox_mismatch' | 'outlook_graph_failed';
const startupErrors = new Set<StudentStartupError>(['student_selection_required', 'student_records_busy', 'gmail_setup_required', 'gmail_authorization_failed', 'already_running', 'student_data_changed','outlook_pool_unavailable','outlook_pool_invalid','outlook_account_missing','outlook_account_conflict','outlook_authorization_failed','outlook_mailbox_mismatch','outlook_graph_failed']);
const jobTerminalStates = new Set(['verified', 'rejected', 'manual_required', 'unknown', 'cancelled', 'failed']);
interface Pending { command: StudentExtensionCommand; delivered: boolean; resolve(value: any): void; reject(error: Error): void; dispose(): void }
interface Transport {
  transportId: string; capability: string; clientId: string; requestId: string; state: 'starting' | 'running' | 'stopped' | 'failed';
  jobId?: string; pending?: Pending; completed: Map<string, string>; expiresAt: number;
  verificationId?: string; programId?: string;
  reason?: StudentStartupError;
  controller: AbortController;
  terminalAt?: number;
}
function object(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value); }
function exact(value: Record<string, unknown>, allowed: string[]) { if (Object.keys(value).some(key => !allowed.includes(key))) throw new Error('invalid_student_request'); }
function id(value: unknown): value is string { return typeof value === 'string' && /^[a-zA-Z0-9_-]{8,128}$/.test(value); }
function safeResult(method: Method, value: unknown): any {
  if (!object(value)) throw new Error('invalid_student_reply');
  if (method === 'openForm') {
    exact(value, ['verificationId', 'programId']);
    if (!id(value.verificationId) || !id(value.programId)) throw new Error('invalid_student_reply');
    return value;
  }
  if (method === 'status') {
    exact(value, ['step', 'errorIds', 'verified', 'offerGranted', 'restartRequired', 'documentRetryAllowed']);
    if (typeof value.step !== 'string' || !/^[a-zA-Z_]{1,80}$/.test(value.step) || !Array.isArray(value.errorIds) || value.errorIds.length > 10 || !value.errorIds.every(item => typeof item === 'string' && /^[a-zA-Z_]{1,80}$/.test(item)) || typeof value.verified !== 'boolean' || typeof value.offerGranted !== 'boolean') throw new Error('invalid_student_reply');
    if (value.restartRequired !== undefined && typeof value.restartRequired !== 'boolean') throw new Error('invalid_student_reply');
    if (value.documentRetryAllowed !== undefined && (typeof value.documentRetryAllowed !== 'boolean' || value.documentRetryAllowed && (value.step !== 'docUpload' || value.errorIds.length))) throw new Error('invalid_student_reply');
    return value;
  }
  exact(value, ['completed']);
  if (value.completed !== true) throw new Error('invalid_student_reply');
  return value;
}

/** Native-authenticated, typed RPC only. Never re-delivers a claimed command. */
export class StudentVerificationExtensionBridge {
  private transports = new Map<string, Transport>();
  private clients = new Map<string, string>();
  private readonly commandTimeoutMs: number;
  private readonly transportTtlMs: number;
  private readonly tombstoneTtlMs: number;
  private readonly maxActiveTransports: number;
  private readonly maxTombstones: number;
  private readonly now: () => number;
  constructor(private options: StudentExtensionBridgeOptions) {
    this.commandTimeoutMs = options.commandTimeoutMs ?? 60_000;
    this.transportTtlMs = options.transportTtlMs ?? 60 * 60_000;
    this.tombstoneTtlMs = options.tombstoneTtlMs ?? 60 * 60_000;
    this.maxActiveTransports = options.maxActiveTransports ?? 100;
    this.maxTombstones = options.maxTombstones ?? 1000;
    this.now = options.now ?? Date.now;
  }

  /** Retain terminal replay receipts for one hour, up to the latest 1000 transports. */
  private cleanup(): void {
    const now = this.now();
    for (const transport of this.transports.values()) {
      if (transport.terminalAt === undefined && now >= transport.expiresAt) this.cancel(transport, 'failed');
    }
    const tombstones = [...this.transports.values()].filter(transport => transport.terminalAt !== undefined).sort((a, b) => a.terminalAt! - b.terminalAt!);
    const excess = Math.max(0, tombstones.length - this.maxTombstones);
    tombstones.forEach((transport, index) => {
      if (index < excess || now - transport.terminalAt! >= this.tombstoneTtlMs) {
        this.transports.delete(transport.transportId);
        if (this.clients.get(transport.clientId) === transport.transportId) this.clients.delete(transport.clientId);
      }
    });
  }

  async handle(input: unknown): Promise<Record<string, unknown>> {
    if (!object(input) || Buffer.byteLength(JSON.stringify(input)) > 16_384) throw new Error('invalid_student_request');
    this.cleanup();
    if (input.action === 'start') {
      exact(input, ['action', 'clientId', 'requestId', 'resumeJobId']);
      if (!id(input.clientId) || !id(input.requestId)) throw new Error('invalid_student_request');
      if (input.resumeJobId !== undefined && !id(input.resumeJobId)) throw new Error('invalid_student_request');
      const priorRequest = [...this.transports.values()].find(transport => transport.clientId === input.clientId && transport.requestId === input.requestId);
      if (priorRequest) return this.startEnvelope(priorRequest);
      const existing = this.transports.get(this.clients.get(input.clientId) ?? '');
      if (existing) {
        if (existing.requestId === input.requestId) return this.startEnvelope(existing);
        const previousJobState = existing.jobId ? await this.options.jobStatus?.(existing.jobId) : undefined;
        if (this.clients.get(input.clientId) !== existing.transportId) return this.handle(input);
        const ended = previousJobState ? jobTerminalStates.has(previousJobState) : ['failed', 'stopped'].includes(existing.state);
        if (!ended || existing.pending) throw new Error('student_client_already_started');
        this.cancel(existing, 'stopped');
      }
      this.cleanup();
      if ([...this.transports.values()].filter(transport => transport.terminalAt === undefined).length >= this.maxActiveTransports) throw new Error('student_transport_busy');
      const transport: Transport = { transportId: randomUUID(), capability: randomBytes(32).toString('base64url'), clientId: input.clientId, requestId: input.requestId, state: 'starting', completed: new Map(), expiresAt: this.now() + this.transportTtlMs, controller: new AbortController() };
      this.transports.set(transport.transportId, transport); this.clients.set(transport.clientId, transport.transportId);
      void Promise.resolve().then(() => this.options.start(this.browser(transport), transport.clientId,input.resumeJobId as string | undefined)).then(result => {
        transport.jobId = result.jobId;
        if (transport.state === 'stopped' || transport.state === 'failed') return;
        transport.state = 'running';
      }).catch(error => {
        const code = error instanceof Error ? error.message : '';
        if (startupErrors.has(code as StudentStartupError)) transport.reason = code as StudentStartupError;
        this.cancel(transport, 'failed');
      });
      return this.startEnvelope(transport);
    }
    if (!['poll', 'reply', 'cancel'].includes(String(input.action))) throw new Error('invalid_student_request');
    exact(input, input.action === 'reply' ? ['action', 'transportId', 'capability', 'commandId', 'ok', 'result', 'error', 'errorCode', 'field'] : ['action', 'transportId', 'capability']);
    const transport = this.authorize(input);
    if (input.action === 'cancel') { this.cancel(transport, 'stopped'); return { ok: true, terminal: true, state: transport.state }; }
    if (input.action === 'poll') {
      // Authenticated polling keeps a long document review alive; abandoned clients still expire.
      if (transport.terminalAt === undefined) transport.expiresAt = this.now() + this.transportTtlMs;
      const jobState = transport.jobId ? await this.options.jobStatus?.(transport.jobId) : undefined;
      const jobTerminal = !!jobState && jobTerminalStates.has(jobState);
      if (jobTerminal) this.cancel(transport, 'stopped');
      const progress = transport.jobId ? await this.options.jobProgress?.(transport.jobId) : undefined;
      // Cancellation or timeout can occur while either callback is awaiting.
      // Claim only a command that is still pending after those callbacks finish.
      const pending = transport.pending;
      const stopped = ['stopped', 'failed'].includes(transport.state);
      const envelope: Record<string, unknown> = { ok: true, terminal: jobTerminal || stopped, state: jobTerminal ? jobState : stopped ? transport.state : jobState ?? transport.state, jobId: transport.jobId };
      if (progress && Number.isInteger(progress.flowRunCount) && Number.isInteger(progress.flowRunLimit) && progress.flowRunCount >= 1 && progress.flowRunCount <= progress.flowRunLimit && progress.flowRunLimit <= 1001) {
        envelope.flowRunCount = progress.flowRunCount; envelope.flowRunLimit = progress.flowRunLimit;
        if (typeof progress.message === 'string') envelope.message = progress.message.slice(0,1000);
      }
      if (transport.reason) envelope.reason = transport.reason;
      if (pending && !pending.delivered && !envelope.terminal) { pending.delivered = true; envelope.command = pending.command; }
      return envelope;
    }
    if (!id(input.commandId) || typeof input.ok !== 'boolean' || (input.error !== undefined && (typeof input.error !== 'string' || input.error.length > 160))) throw new Error('invalid_student_reply');
    if (input.errorCode !== undefined && (input.ok || !STUDENT_EXTENSION_ERROR_CODES.includes(input.errorCode as any))) throw new Error('invalid_student_reply');
    if (input.field !== undefined && (!input.errorCode || !STUDENT_DIAGNOSTIC_FIELDS.includes(input.field as any))) throw new Error('invalid_student_reply');
    const signature = JSON.stringify({ ok: input.ok, result: input.result, error: input.error, errorCode: input.errorCode, field: input.field });
    const previous = transport.completed.get(input.commandId);
    if (previous) { if (previous !== signature) throw new Error('conflicting_student_reply'); return { ok: true, acknowledged: true }; }
    const pending = transport.pending;
    if (!pending || pending.command.commandId !== input.commandId || !pending.delivered || ['stopped', 'failed'].includes(transport.state)) throw new Error('stale_student_reply');
    const result = input.ok ? safeResult(pending.command.method, input.result) : undefined;
    if (input.ok && pending.command.method === 'openForm') {
      transport.verificationId = result.verificationId; transport.programId = result.programId;
    }
    transport.completed.set(input.commandId, signature);
    if (transport.completed.size > 1000) transport.completed.delete(transport.completed.keys().next().value!);
    transport.pending = undefined; pending.dispose();
    if (input.ok) pending.resolve(result); else pending.reject(Object.assign(new Error('Student extension could not complete the command.'), { code: input.errorCode ?? 'student_command_failed', command: pending.command.method, field: input.field }));
    return { ok: true, acknowledged: true };
  }
  private startEnvelope(transport: Transport) { return { ok: true, transportId: transport.transportId, capability: transport.capability, state: transport.state, jobId: transport.jobId, terminal: ['stopped', 'failed'].includes(transport.state), ...(transport.reason ? { reason: transport.reason } : {}) }; }
  private authorize(input: Record<string, unknown>) {
    if (!id(input.transportId) || typeof input.capability !== 'string') throw new Error('invalid_student_capability');
    const transport = this.transports.get(input.transportId);
    if (!transport || Buffer.byteLength(input.capability) !== Buffer.byteLength(transport.capability) || !timingSafeEqual(Buffer.from(input.capability), Buffer.from(transport.capability))) throw new Error('invalid_student_capability');
    if (this.now() >= transport.expiresAt) { this.cancel(transport, 'failed'); throw new Error('expired_student_transport'); }
    return transport;
  }
  private cancel(transport: Transport, state: 'stopped' | 'failed', timedOut = false) {
    transport.state = state;
    transport.terminalAt ??= this.now();
    if (transport.pending) { const pending = transport.pending; transport.pending = undefined; pending.dispose(); pending.reject(Object.assign(new Error('Student transport stopped; effect outcome may be unknown.'), { code: timedOut ? 'student_command_timeout' : 'student_message_delivery_failed', command: pending.command.method })); }
    transport.controller.abort();
  }
  stop(): void { for (const transport of this.transports.values()) this.cancel(transport, 'stopped'); }
  private command(transport: Transport, method: Method, args: Record<string, unknown>, signal?: AbortSignal): Promise<any> {
    signal = signal ? AbortSignal.any([signal, transport.controller.signal]) : transport.controller.signal;
    signal?.throwIfAborted();
    if (['stopped', 'failed'].includes(transport.state) || this.now() >= transport.expiresAt || transport.pending) return Promise.reject(new Error('Student transport unavailable.'));
    return new Promise((resolve, reject) => {
      const abort = () => this.cancel(transport, 'stopped');
      // Opening and cadenced filling end on a receipt or explicit cancellation,
      // not a total-duration timer. Other commands keep their limits.
      const timeout = ['authorizeGmail', 'uploadDocuments'].includes(method) ? Math.max(240_000, this.commandTimeoutMs) : this.commandTimeoutMs;
      const timer = ['openForm','fill'].includes(method) ? undefined : setTimeout(() => this.cancel(transport, 'failed', true), timeout);
      signal?.addEventListener('abort', abort, { once: true });
      transport.pending = { command: { commandId: randomUUID(), method, args }, delivered: false, resolve, reject, dispose: () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); } };
      if (signal?.aborted) abort();
    });
  }
  private browser(transport: Transport): StudentExtensionBrowser {
    return {
      signal: transport.controller.signal,
      attach: async (clientId, signal) => { signal?.throwIfAborted(); if (clientId !== transport.clientId || ['stopped', 'failed'].includes(transport.state)) throw new Error('Wrong extension transport.'); },
      accountEmail: async () => { throw new Error('Account inspection is disabled for extension workflows.'); },
      openForm: (_expected, signal) => this.command(transport, 'openForm', {}, signal),
      resumeSession: async (verificationId,programId,signal) => {
        if (!id(verificationId) || !id(programId)) throw new Error('Invalid recovery session.');
        await this.command(transport,'resumeSession',{ verificationId,programId },signal);
        transport.verificationId = verificationId; transport.programId = programId;
      },
      fill: (record: StudentRecord, signal) => this.command(transport, 'fill', { record }, signal),
      submit: signal => this.command(transport, 'submit', {}, signal),
      uploadDocuments: (record, signal) => this.command(transport, 'uploadDocuments', { record }, signal),
      status: signal => this.command(transport, 'status', {}, signal),
      openEmailLink: (value, signal) => {
        const url = new URL(value);
        if (url.protocol !== 'https:' || !['services.sheerid.com', 'verify.sheerid.com'].includes(url.hostname) || url.username || url.password || (url.port && url.port !== '443') ||
          !transport.programId || !transport.verificationId || ![`/verify/${transport.programId}`, `/verify/${transport.programId}/`].includes(url.pathname) ||
          url.searchParams.getAll('verificationId').length !== 1 || url.searchParams.get('verificationId') !== transport.verificationId) return Promise.reject(new Error('Verification link does not match the bound session.'));
        return this.command(transport, 'openEmailLink', { url: value }, signal);
      },
      authorizeGmail: (value, signal) => {
        const url = new URL(value);
        const redirect = new URL(url.searchParams.get('redirect_uri') ?? '');
        if (url.origin !== 'https://accounts.google.com' || url.pathname !== '/o/oauth2/v2/auth' || url.username || url.password || url.hash ||
          ['scope', 'response_type', 'code_challenge_method', 'state', 'code_challenge', 'redirect_uri', 'client_id'].some(key => url.searchParams.getAll(key).length !== 1) ||
          url.searchParams.get('scope') !== 'https://www.googleapis.com/auth/gmail.readonly' ||
          url.searchParams.get('response_type') !== 'code' || url.searchParams.get('code_challenge_method') !== 'S256' ||
          !url.searchParams.get('state') || !url.searchParams.get('code_challenge') ||
          redirect.protocol !== 'http:' || redirect.hostname !== '127.0.0.1' || !redirect.port || redirect.pathname !== '/oauth2callback' || redirect.username || redirect.password || redirect.search || redirect.hash) return Promise.reject(new Error('Invalid Gmail authorization URL.'));
        return this.command(transport, 'authorizeGmail', { url: value }, signal);
      },
      disconnect: async () => this.cancel(transport, 'stopped')
    };
  }
}
