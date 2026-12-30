import { randomUUID } from "node:crypto";
import { freemem } from "node:os";
import { resolve } from "node:path";
import { GpmApiClient } from "../gpm/apiClient.js";
import type { GpmRuntime } from "../gpm/schemas.js";
import { CdpAdapter, BrowserActionError } from "./adapters/cdpAdapter.js";
import { TargetDomAdapter } from "./adapters/targetDomAdapter.js";
import { NetworkCapture } from "./adapters/networkCapture.js";
import { DevtoolsSession, DEVTOOLS_MUTATIONS } from "./adapters/devtoolsSession.js";
import { devtoolsSchema, evaluateSchema } from "./devtoolsContracts.js";
import { Scheduler, SchedulerCancelledError } from "./scheduler.js";
import { WorkspaceOwnership } from "./ownership.js";
import { JobJournal } from "./jobJournal.js";
import { verifyProfileStopped, resolveExistingRuntime } from "./profileOwnership.js";
import type { GpmProfile } from "../gpm/schemas.js";
import { actionSchema, jobSchema, profilesSchema, sessionSchema, snapshotSchema, tabsSchema, networkSchema, McpControlError, type ToolOutput, type WorkflowStep } from "./contracts.js";

export interface Adapter {
  connect(endpoint: string): Promise<void>;
  tabs(): Promise<Array<{ tabId: string; url: string; title: string; owned: boolean }>>;
  createTab(url?: string): Promise<{ tabId: string }>;
  closeTab(tabId: string): Promise<void>;
  snapshot(tabId: string): Promise<{ snapshotId: string; url: string; text: string; elements: Array<{ ref: string; role: string; name: string; tag: string; type?: string }> }>;
  action(tabId: string, action: unknown, snapshotId?: string): Promise<Record<string, unknown>>;
  disconnect(): Promise<void>;
  diagnosticsTarget?(tabId: string): Promise<{ targetId: string; url: string }>;
}
export interface DevtoolsAdapter {
  readonly alive: boolean;
  connect(endpoint: string, target: { targetId: string; url: string }, expectedBrowserIdentity?: string): Promise<void>;
  command(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>;
  events(after?: number, limit?: number): Record<string, unknown>;
  evaluate(expression: string, options?: { allowSideEffects?: boolean; awaitPromise?: boolean; timeoutMs?: number }): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}
interface Session {
  profileId: string; sessionId: string; runtimeGeneration: number; adapter: Adapter;
  owned: boolean; state: "ready" | "releasing" | "lost";
  lease: { release(): Promise<void> };
  endpoint?: string;
  browserIdentity?: string;
}
interface JobOutcome { profileId: string; sessionId: string; tabId: string; status: string; completedSteps: number; error?: string }
interface Job { jobId: string; requestId: string; status: string; controller: AbortController; outcomes: JobOutcome[]; done: Promise<void> }

export interface ControllerOptions {
  apiVersion?: "v1" | "v3"; port?: number; maxConcurrent?: number; maxSessions?: number; maxQueued?: number;
  minFreeMemoryMB?: number; journalPath?: string; lockPath?: string; checkBridge?: boolean;
  client?: GpmApiClient; adapterFactory?: () => Adapter;
  verifyStopped?: (profile: GpmProfile) => Promise<void>;
  resolveExisting?: (profile: GpmProfile) => Promise<{ endpoint: string; browserIdentity: string; browserPid?: number; processStartedAt?: string }>;
  allowedOrigins?: string[]; fixtureNonce?: string; allowBrowserLifecycle?: boolean;
  fullControl?: boolean; enableTrustedInput?: boolean;
  enableDevtools?: boolean; enableEvaluate?: boolean; enableDebuggerControl?: boolean;
  devtoolsFactory?: (options: { durationMs: number; maxEvents: number; maxBytes: number; onClose: () => void }) => DevtoolsAdapter;
}

export class GpmMcpController {
  readonly client: GpmApiClient;
  private readonly scheduler: Scheduler;
  private readonly lifecycle = new Scheduler({ maxConcurrent: 1, maxQueued: 20 });
  private readonly ownership: WorkspaceOwnership;
  private readonly journal: JobJournal;
  private readonly sessions = new Map<string, Session>();
  private readonly jobs = new Map<string, Job>();
  private generation = 0;
  private closed = false;
  private readonly maxSessions: number;
  private readonly minFreeMemoryMB: number;
  private readonly adapterFactory: () => Adapter;
  private readonly verifyStopped: (profile: GpmProfile) => Promise<void>;
  private readonly resolveExisting: NonNullable<ControllerOptions["resolveExisting"]>;
  private readonly attachedAdapterFactory: () => Adapter;
  private readonly allowBrowserLifecycle: boolean;
  private readonly fullControl: boolean;
  private readonly enableTrustedInput: boolean;
  private readonly captures = new Map<string, { sessionId: string; tabId: string; capture: NetworkCapture }>();
  private readonly enableDevtools: boolean;
  private readonly enableEvaluate: boolean;
  private readonly enableDebuggerControl: boolean;
  private readonly devtoolsFactory: NonNullable<ControllerOptions["devtoolsFactory"]>;
  private readonly diagnostics = new Map<string, { sessionId: string; tabId: string; connection: DevtoolsAdapter }>();
  private readonly diagnosticResults = new Map<string, { diagnosticId: string; value: ToolOutput }>();

  constructor(options: ControllerOptions = {}) {
    this.client = options.client ?? new GpmApiClient({ apiVersion: options.apiVersion ?? "v3", port: options.port ?? 19995 });
    this.scheduler = new Scheduler({ maxConcurrent: options.maxConcurrent ?? 1, maxQueued: options.maxQueued ?? 50 });
    this.ownership = new WorkspaceOwnership({ lockPath: options.lockPath, timeoutMs: 1000, checkBridge: options.checkBridge ?? true });
    this.journal = new JobJournal(options.journalPath ?? resolve("artifacts", "gpm-mcp-requests.json"));
    this.maxSessions = options.maxSessions ?? 2;
    this.minFreeMemoryMB = options.minFreeMemoryMB ?? 2048;
    if (!Number.isInteger(this.maxSessions) || this.maxSessions < 1 || this.maxSessions > 16 || !Number.isFinite(this.minFreeMemoryMB) || this.minFreeMemoryMB < 0) throw new Error("Invalid GPM MCP resource limits.");
    this.adapterFactory = options.adapterFactory ?? (() => new CdpAdapter({ legacyV3: this.client.apiVersion === "v3" }));
    this.verifyStopped = options.verifyStopped ?? verifyProfileStopped;
    this.resolveExisting = options.resolveExisting ?? resolveExistingRuntime;
    this.fullControl = options.fullControl ?? false;
    this.enableTrustedInput = options.enableTrustedInput ?? false;
    this.enableDevtools = options.enableDevtools ?? false;
    this.enableEvaluate = options.enableEvaluate ?? false;
    this.enableDebuggerControl = options.enableDebuggerControl ?? false;
    this.devtoolsFactory = options.devtoolsFactory ?? (settings => new DevtoolsSession(settings));
    this.attachedAdapterFactory = options.adapterFactory ?? (() => new TargetDomAdapter({ allowedOrigins: options.allowedOrigins ?? [], fixtureNonce: options.fixtureNonce, fullControl: this.fullControl, enableTrustedInput: this.enableTrustedInput }));
    this.allowBrowserLifecycle = options.allowBrowserLifecycle ?? false;
  }

  async call(name: string, input: unknown): Promise<ToolOutput> {
    if (this.closed) throw new McpControlError("closed", "MCP controller is shutting down.");
    if (name === "gpm_profiles") {
      const request = profilesSchema.parse(input);
      const profiles = (await this.client.listProfiles()).filter(p => !request.filter || p.name.toLowerCase().includes(request.filter.toLowerCase()));
      return { status: "success", total: profiles.length, profiles: profiles.slice(request.offset, request.offset + request.limit).map(p => ({ profileId: p.id, name: p.name, browserVersion: p.browser?.version ?? p.browser_version ?? "unknown", session: this.findProfile(p.id) ? this.describe(this.findProfile(p.id)!) : null })), nextOffset: request.offset + request.limit < profiles.length ? request.offset + request.limit : null };
    }
    if (name === "gpm_session") return this.sessionCall(input);
    if (name === "gpm_devtools" || name === "gpm_evaluate") return this.devtoolsCall(name, input);
    if (name === "gpm_network") {
      const request = networkSchema.parse(input);
      const session = this.requireSession(request);
      if (!this.fullControl || !session.endpoint || !session.adapter.diagnosticsTarget) throw new McpControlError("capability_disabled", "Network observation requires full-control mode and an attached verified profile.");
      if (request.operation === "start") {
        return this.journal.execute(this.requireRequestId(request.requestId), { name, request }, () => this.schedule(session, async () => {
          if (this.captures.size >= 10 || [...this.captures.values()].some(entry => entry.sessionId === session.sessionId && entry.tabId === request.tabId)) throw new McpControlError("capture_limit", "Stop the existing capture on this tab before starting another.");
          const target = await session.adapter.diagnosticsTarget!(request.tabId);
          const capture = new NetworkCapture(request);
          await capture.connect(session.endpoint!, target, session.browserIdentity);
          const captureId = randomUUID(); this.captures.set(captureId, { sessionId: session.sessionId, tabId: request.tabId, capture });
          return { status: "success", captureId, expiresInMs: request.durationMs, passive: true };
        }));
      }
      const entry = request.captureId ? this.captures.get(request.captureId) : undefined;
      if (!entry || entry.sessionId !== session.sessionId || entry.tabId !== request.tabId) throw new McpControlError("stale_capture", "Capture does not match this profile session and tab.");
      return this.schedule(session, async () => {
        if (request.operation === "stop") { await entry.capture.stop(); this.captures.delete(request.captureId!); }
        // Responses are memory-only. Do not journal network data.
        return { status: "success", captureId: request.captureId, capture: entry.capture.read() };
      });
    }
    if (name === "gpm_tabs") {
      const request = tabsSchema.parse(input);
      const session = this.requireSession(request);
      if (request.operation === "list") return this.schedule(session, async () => ({ status: "success", target: this.describe(session), tabs: await session.adapter.tabs() }));
      const requestId = this.requireRequestId(request.requestId);
      if (request.operation === "close" && !request.tabId) throw new McpControlError("invalid_target", "Closing a tab requires tabId.");
      return this.journal.execute(requestId, { name, request }, () => this.schedule(session, async () => {
        try {
          const result = request.operation === "create" ? await session.adapter.createTab(request.url) : (await session.adapter.closeTab(request.tabId!), { closed: true });
          return { status: "success", target: this.describe(session), result };
        } catch (error) { return this.actionFailure(session, error); }
      }));
    }
    if (name === "gpm_snapshot") {
      const request = snapshotSchema.parse(input);
      const session = this.requireSession(request);
      return this.schedule(session, async () => ({ status: "success", target: { ...this.describe(session), tabId: request.tabId }, snapshot: await session.adapter.snapshot(request.tabId) }));
    }
    if (name === "gpm_action") {
      const request = actionSchema.parse(input);
      const session = this.requireSession(request);
      return this.journal.execute(request.requestId, { name, request }, () => this.schedule(session, async () => {
        try {
          const result = await session.adapter.action(request.tabId, request.action, request.snapshotId);
          return { status: result.verified === true ? "success" : "uncertain", target: { ...this.describe(session), tabId: request.tabId }, result };
        } catch (error) { return this.actionFailure(session, error); }
      }));
    }
    if (name === "gpm_job") return this.jobCall(input);
    throw new McpControlError("unknown_tool", "Unknown GPM MCP tool.");
  }

  async ready(): Promise<void> { await this.journal.ready(); }

  private async sessionCall(input: unknown): Promise<ToolOutput> {
    const request = sessionSchema.parse(input);
    if (request.operation === "status" || (request.operation === "attach" && (request.sessionId || this.findProfile(request.profileId)))) {
      const session = request.sessionId ? this.requireSession(request) : this.findProfile(request.profileId);
      if (!session) throw new McpControlError("unverified_attach", "This profile has no verified MCP session. Attach by profileId with a requestId first.");
      return { status: "success", session: this.describe(session), scheduler: this.scheduler.stats(), ownership: "MCP holds the shared automation lock; release all sessions to allow Electron automation." };
    }
    const requestId = this.requireRequestId(request.requestId);
    return this.journal.execute(requestId, { name: "gpm_session", request }, () => this.lifecycle.run(request.profileId, async () => {
      if (this.closed) throw new McpControlError("closed", "Controller is shutting down.");
      if (request.operation === "release") {
        if (!request.sessionId) throw new McpControlError("invalid_target", "Release requires sessionId.");
        const session = this.requireSession(request);
        if (request.closeOwnedBrowser && (!this.allowBrowserLifecycle || !session.owned)) throw new McpControlError("lifecycle_disabled", "Closing browser profiles is disabled for attached sessions and in the default configuration.");
        session.state = "releasing";
        return this.scheduler.run(session.profileId, async () => {
          try {
            await this.stopCaptures(session.sessionId);
            await session.adapter.disconnect();
            if (request.closeOwnedBrowser) {
              if (!session.owned) throw new McpControlError("ownership", "Cannot close an attached user browser.");
              await this.client.stopProfile(session.profileId);
            }
            return { status: "success", released: true, profileId: session.profileId, browserClosed: request.closeOwnedBrowser };
          } finally { this.sessions.delete(session.sessionId); await session.lease.release(); }
        }).catch(error => { if (this.sessions.has(session.sessionId)) session.state = "ready"; throw error; });
      }
      if (this.findProfile(request.profileId)) throw new McpControlError("session_exists", "This profile already has an MCP session; use attach/status.");
      if (this.sessions.size >= this.maxSessions) throw new McpControlError("session_limit", "Maximum open MCP sessions reached; release a session first.");
      if (request.operation === "start" && !this.allowBrowserLifecycle) throw new McpControlError("lifecycle_disabled", "Profile start/stop is disabled by default. Attach to an existing verified browser instead.");
      if (request.operation === "start" && freemem() / 1048576 < this.minFreeMemoryMB) throw new McpControlError("memory_pressure", "Not enough available RAM for another profile under the configured reserve.");
      const adapter = request.operation === "attach" ? this.attachedAdapterFactory() : this.adapterFactory();
      const lease = await this.ownership.retain();
      let startDispatched = false;
      let endpoint: string | undefined;
      let browserIdentity: string | undefined;
      try {
        const profile = await this.client.getProfile(request.profileId);
        if (profile.id !== request.profileId) throw new McpControlError("identity", "GPM returned a different profile than requested.");
        if (request.operation === "attach") {
          const binding = await this.resolveExisting(profile);
          endpoint = binding.endpoint;
          browserIdentity = binding.browserIdentity;
          await adapter.connect(binding.endpoint);
          const after = await this.resolveExisting(profile);
          if (binding.endpoint !== after.endpoint || binding.browserIdentity !== after.browserIdentity || binding.browserPid !== after.browserPid || binding.processStartedAt !== after.processStartedAt) throw new McpControlError("identity_changed", "Browser identity changed while attaching; connection discarded.");
        } else {
          await this.verifyStopped(profile);
          startDispatched = true;
          const runtime = await this.client.startProfile(request.profileId);
          if (runtime.profile_id !== request.profileId) throw new McpControlError("identity", "GPM runtime profile ID does not match the request.");
          await adapter.connect(this.runtimeEndpoint(runtime));
        }
        const session: Session = { profileId: request.profileId, sessionId: randomUUID(), runtimeGeneration: ++this.generation, adapter, owned: request.operation === "start", state: "ready", lease, endpoint, browserIdentity };
        this.sessions.set(session.sessionId, session);
        return { status: "success", session: this.describe(session), ownership: "Exclusive workspace automation lock held until every session is released.", capabilities: { transport: request.operation === "attach" ? (this.fullControl ? "session-target-cdp-dom" : "owned-target-cdp-dom") : "cdp", existingTabControl: this.fullControl || request.operation !== "attach", allWebOrigins: this.fullControl, networkObservation: this.fullControl, trustedKeypress: this.fullControl && this.enableTrustedInput, devtools: this.fullControl && this.enableDevtools, screenshots: this.fullControl && this.enableDevtools, arbitraryEvaluate: this.fullControl && this.enableDevtools && this.enableEvaluate, debuggerControl: this.fullControl && this.enableDevtools && this.enableDebuggerControl, legacyGuard: !this.fullControl && this.client.apiVersion === "v3", workflowVersion: 1, profileLifecycleEnabled: this.allowBrowserLifecycle } };
      } catch (error) {
        await adapter.disconnect().catch(() => undefined);
        // Do not close a profile after ambiguous start: it may have been running already.
        await lease.release();
        return { status: startDispatched ? "uncertain" : "failed", profileId: request.profileId, error: this.safeError(error), ...(error instanceof McpControlError ? { detail: error.message } : {}), browserMayBeOpen: startDispatched || (error instanceof McpControlError && error.code === "profile_running") };
      }
    }));
  }

  private forgetDiagnostic(diagnosticId: string): void {
    this.diagnostics.delete(diagnosticId);
    for (const [id, entry] of this.diagnosticResults) if (entry.diagnosticId === diagnosticId) this.diagnosticResults.delete(id);
  }

  private async devtoolsCall(name: string, input: unknown): Promise<ToolOutput> {
    const request = name === "gpm_evaluate" ? evaluateSchema.parse(input) : devtoolsSchema.parse(input);
    const session = this.requireSession(request);
    if (!this.fullControl || !this.enableDevtools || !session.endpoint || !session.adapter.diagnosticsTarget) throw new McpControlError("capability_disabled", "DevTools requires its enabled capability and an attached verified HTTP(S) tab.");
    if (name === "gpm_evaluate" && !this.enableEvaluate) throw new McpControlError("capability_disabled", "Console evaluation is disabled.");
    if ("operation" in request && request.operation === "open") {
      const opened = await this.journal.execute(request.requestId, { name, request }, () => this.schedule(session, async () => {
        if (this.diagnostics.size >= 8 || [...this.diagnostics.values()].some(entry => entry.sessionId === session.sessionId && entry.tabId === request.tabId)) throw new McpControlError("diagnostic_limit", "Close the existing diagnostic on this tab before opening another.");
        const target = await session.adapter.diagnosticsTarget!(request.tabId);
        const diagnosticId = randomUUID();
        const connection = this.devtoolsFactory({ durationMs: request.durationMs, maxEvents: request.maxEvents, maxBytes: request.maxBytes, onClose: () => this.forgetDiagnostic(diagnosticId) });
        try { await connection.connect(session.endpoint!, target, session.browserIdentity); }
        catch (error) { await connection.close().catch(() => {}); throw error; }
        if (!connection.alive) { await connection.close(); throw new McpControlError("diagnostic_closed", "Diagnostic target disconnected while opening."); }
        this.diagnostics.set(diagnosticId, { sessionId: session.sessionId, tabId: request.tabId, connection });
        return { status: "success", diagnosticId, expiresInMs: request.durationMs, bounded: true, note: "Navigate/reload/expiry invalidates this diagnostic and its handles. Tracing is scoped to the verified browser profile; other reads are target-scoped." };
      }));
      if (opened.status === "success" && (typeof opened.diagnosticId !== "string" || !this.diagnostics.get(opened.diagnosticId)?.connection.alive)) {
        return { status: "failed", error: { code: "stale_diagnostic", message: "The previously opened diagnostic has expired or closed; this request was not dispatched again." }, retryAllowed: false };
      }
      return opened;
    }
    if (!("diagnosticId" in request)) throw new McpControlError("invalid_target", "A diagnostic handle is required.");
    const diagnosticId = request.diagnosticId;
    const entry = this.diagnostics.get(diagnosticId);
    if (!entry || entry.sessionId !== session.sessionId || entry.tabId !== request.tabId || !entry.connection.alive) throw new McpControlError("stale_diagnostic", "Diagnostic does not match this live profile session, tab and document.");
    if ("operation" in request && request.operation === "close") return this.schedule(session, async () => {
      await entry.connection.close(); this.forgetDiagnostic(diagnosticId);
      return { status: "success", diagnosticId, closed: true, browserClosed: false };
    });
    if ("operation" in request && request.operation === "events") return this.schedule(session, async () => {
      await session.adapter.diagnosticsTarget!(request.tabId);
      if (!entry.connection.alive) throw new McpControlError("stale_diagnostic", "Diagnostic expired or navigated.");
      return { status: "success", diagnosticId, result: entry.connection.events(request.after, request.limit) };
    });
    if ("operation" in request && request.operation === "command" && DEVTOOLS_MUTATIONS.has(request.method) && !this.enableDebuggerControl) throw new McpControlError("capability_disabled", "Debugger control is disabled.");
    if (!("requestId" in request)) throw new McpControlError("request_id", "Diagnostic command requires requestId.");
    // Journal only dispatch metadata. Browser source, console output and storage never enter the journal.
    const metadata = await this.journal.execute(request.requestId, { name, request }, () => this.schedule(session, async () => {
      await session.adapter.diagnosticsTarget!(request.tabId);
      if (!entry.connection.alive) throw new McpControlError("stale_diagnostic", "Diagnostic expired or navigated.");
      if (this.diagnosticResults.size >= 100) throw new McpControlError("diagnostic_result_limit", "Close diagnostics to release their retained results before running more commands.");
      const resultId = randomUUID();
      try {
        const result = "expression" in request
          ? await entry.connection.evaluate(request.expression, { allowSideEffects: request.allowSideEffects, awaitPromise: request.awaitPromise, timeoutMs: request.timeoutMs })
          : await entry.connection.command(request.method, request.params);
        const value: ToolOutput = { status: "success", diagnosticId, result };
        if (!entry.connection.alive) return { status: "uncertain", diagnosticId, error: "diagnostic_invalidated_during_dispatch", retryAllowed: false };
        this.diagnosticResults.set(resultId, { diagnosticId, value });
        return { status: "success", diagnosticId, resultId };
      } catch (error) {
        if (error instanceof BrowserActionError && error.dispatched) return { status: "uncertain", diagnosticId, error: "diagnostic_outcome_unknown", retryAllowed: false, note: "A transport timeout does not prove JavaScript stopped. Inspect before issuing a new request." };
        throw error;
      }
    }));
    if (typeof metadata.resultId !== "string") return metadata;
    const retained = this.diagnosticResults.get(metadata.resultId);
    if (!retained || retained.diagnosticId !== diagnosticId) return { status: "uncertain", diagnosticId, error: "diagnostic_result_unavailable", retryAllowed: false };
    return structuredClone(retained.value);
  }

  private async jobCall(input: unknown): Promise<ToolOutput> {
    const request = jobSchema.parse(input);
    if (request.operation !== "submit") {
      const job = request.jobId ? this.jobs.get(request.jobId) : undefined;
      if (!job) throw new McpControlError("unknown_job", "Job not found in this controller runtime.");
      if (request.operation === "cancel") job.controller.abort(new Error("Job cancelled."));
      return this.jobOutput(job);
    }
    if (!request.targets || !request.steps) throw new McpControlError("invalid_job", "Submit requires targets and steps.");
    if (this.jobs.size >= 100) throw new McpControlError("job_limit", "Job registry is full; restart after releasing sessions.");
    const requestId = this.requireRequestId(request.requestId);
    const sessions = request.targets.map(target => this.requireSession(target));
    if (new Set(request.targets.map(t => `${t.sessionId}:${t.tabId}`)).size !== request.targets.length) throw new McpControlError("duplicate_target", "Job targets must be unique.");
    return this.journal.execute(requestId, { name: "gpm_job", request }, async () => {
      const job: Job = { jobId: randomUUID(), requestId, status: "running", controller: new AbortController(), outcomes: [], done: Promise.resolve() };
      this.jobs.set(job.jobId, job);
      job.done = Promise.all(request.targets!.map((target, index) => {
        const outcome: JobOutcome = { profileId: target.profileId, sessionId: target.sessionId, tabId: target.tabId, status: "queued", completedSteps: 0 };
        job.outcomes.push(outcome);
        return this.scheduler.run(target.profileId, async signal => {
          const session = sessions[index]!;
          this.assertReady(session);
          outcome.status = "running";
          for (const step of request.steps!) {
            signal.throwIfAborted();
            this.assertReady(session);
            if (step.type === "snapshot") await session.adapter.snapshot(target.tabId);
            else {
              const result = await session.adapter.action(target.tabId, step as WorkflowStep);
              if (result.verified !== true) { outcome.status = "uncertain"; return; }
            }
            outcome.completedSteps++;
          }
          outcome.status = "success";
        }, job.controller.signal).catch(error => {
          outcome.status = (error instanceof BrowserActionError || error instanceof SchedulerCancelledError) && error.dispatched ? "uncertain" : job.controller.signal.aborted ? "cancelled" : "failed";
          outcome.error = this.safeError(error);
        });
      })).then(() => { job.status = job.outcomes.every(o => o.status === "success") ? "success" : job.outcomes.some(o => o.status === "uncertain") ? "uncertain" : job.controller.signal.aborted ? "cancelled" : "failed"; });
      return { status: "queued", jobId: job.jobId, workflowVersion: 1, note: "Navigate, wait and snapshot workflows supported; generic credential/submit workflows are not exposed." };
    });
  }

  private jobOutput(job: Job): ToolOutput { return { status: job.status, jobId: job.jobId, outcomes: job.outcomes.map(o => ({ ...o })), scheduler: this.scheduler.stats() }; }
  private schedule(session: Session, task: () => Promise<ToolOutput>): Promise<ToolOutput> { return this.scheduler.run(session.profileId, async () => { this.assertReady(session); return task(); }); }
  private requireRequestId(value?: string): string { if (!value) throw new McpControlError("request_id", "A requestId is required for mutations."); return value; }
  private findProfile(profileId: string): Session | undefined { return [...this.sessions.values()].find(s => s.profileId === profileId); }
  private requireSession(target: { profileId: string; sessionId?: string; runtimeGeneration?: number }): Session {
    const session = target.sessionId ? this.sessions.get(target.sessionId) : undefined;
    if (!session || session.profileId !== target.profileId || (target.runtimeGeneration !== undefined && session.runtimeGeneration !== target.runtimeGeneration)) throw new McpControlError("stale_session", "Profile/session/generation does not match the active runtime.");
    this.assertReady(session); return session;
  }
  private assertReady(session: Session): void { if (this.closed || session.state !== "ready" || !this.sessions.has(session.sessionId)) throw new McpControlError("session_unavailable", "Session is not available; observe current status before continuing."); }
  private describe(session: Session): Record<string, unknown> { return { profileId: session.profileId, sessionId: session.sessionId, runtimeGeneration: session.runtimeGeneration, state: session.state, openedBySession: session.owned }; }
  private safeError(error: unknown): string { return error instanceof McpControlError ? error.code : error instanceof BrowserActionError ? "browser_action_failed" : "operation_failed"; }
  private actionFailure(session: Session, error: unknown): ToolOutput { return { status: error instanceof BrowserActionError && error.dispatched ? "uncertain" : "failed", target: this.describe(session), error: this.safeError(error), retryAllowed: false }; }
  private runtimeEndpoint(runtime: GpmRuntime): string {
    if (runtime.remote_debugging_port) return `http://127.0.0.1:${runtime.remote_debugging_port}`;
    if (runtime.websocket_debugging_url) return runtime.websocket_debugging_url;
    throw new McpControlError("endpoint", "GPM did not return a browser debugging endpoint.");
  }
  async shutdown(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const job of this.jobs.values()) job.controller.abort(new Error("Controller shutdown."));
    await Promise.all([this.lifecycle.close(), this.scheduler.close()]);
    await Promise.all([...this.sessions.values()].map(async session => { try { await this.stopCaptures(session.sessionId); await session.adapter.disconnect(); } finally { await session.lease.release(); } }));
    this.sessions.clear();
    await this.journal.close();
  }
  private async stopCaptures(sessionId: string): Promise<void> {
    for (const [id, entry] of this.diagnostics) if (entry.sessionId === sessionId) { await entry.connection.close(); this.forgetDiagnostic(id); }
    for (const [id, entry] of this.captures) if (entry.sessionId === sessionId) { await entry.capture.stop(); this.captures.delete(id); }
  }
}
