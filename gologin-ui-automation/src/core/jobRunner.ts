import { randomUUID } from "node:crypto";
import { Logger, type LogRecord } from "../utils/logger.js";
import { setScreenshotRoot } from "../utils/screenshots.js";
import { runAdvancedEdit } from "./advancedEditService.js";
import { runBulkAction } from "./bulkActionService.js";
import { runDefaultSettings } from "./defaultSettingsService.js";
import { runDiscovery } from "./discoveryService.js";
import { runDryRun } from "./dryRunService.js";
import { runExtensionCleanup } from "./extensionCleanupService.js";
import { runProfileCreation } from "./profileCreationService.js";
import { runQuickCreate } from "./quickCreateService.js";
import { runGpmQuickCreate } from "./gpmQuickCreateService.js";
import { retryGpmChatGptLogin } from "./gpmQuickCreateService.js";
import { runChatGptRegistration } from "./chatgptRegistrationService.js";
import { automationCoordinator, type AutomationCoordinator } from "./automationCoordinator.js";
import type {
  AutomationCommand,
  JobEvent,
  JobRequest,
  JobResult,
  JobStatus,
  ProfileRunStatus
} from "./types.js";

type JobListener = (event: JobEvent) => void;
type TerminalJobStatus = Extract<JobStatus, "success" | "partial" | "failed" | "stopped">;
export type JobDispatch = (request: JobRequest, logger: Logger, signal: AbortSignal) => Promise<unknown>;

export function jobStatusFromData(data: unknown): Exclude<TerminalJobStatus, "stopped"> {
  if (!data || typeof data !== "object" || !("status" in data)) return "success";
  const status = (data as { status?: unknown }).status;
  if (status === "success" || status === "partial" || status === "failed") return status;
  if (status === "unknown") return "failed";
  return "success";
}

export function profileStatus(record: LogRecord): ProfileRunStatus {
  if (record.status === "planned") return "pending";
  if (record.action === "registration:profile-terminal") {
    return record.status === "success" ? "success" : record.status === "partial" || record.status === "warning" ? "unknown" : "failed";
  }
  if (record.action === "registration:profile-left-open") {
    const terminalStatus = record.details && typeof record.details === "object" && "terminalStatus" in record.details
      ? String(record.details.terminalStatus)
      : "";
    return terminalStatus === "success" ? "success" : terminalStatus === "partial" ? "unknown" : terminalStatus === "failed" ? "failed" : "running";
  }
  if (record.status === "failed" || record.status === "error") return "failed";
  if (record.action === "create:complete" || record.action === "edit:complete") {
    return record.status === "success" ? "success" : record.status === "unknown" ? "unknown" : "failed";
  }
  if (
    record.action === "chatgpt:login_success"
    || record.action === "chatgpt:already_logged_in"
    || record.action === "chatgpt:claim_offer_waiting_for_user"
    || record.action === "chatgpt:claim_offer_completed"
  ) return "success";
  if (record.action.startsWith("chatgpt:")) {
    if (record.action === "chatgpt:manual_action_required" || record.action === "chatgpt:proxy_or_page_slow") return "unknown";
    return "running";
  }
  if (record.action.startsWith("registration:")) return "running";
  if (/verify/i.test(record.action)) return "verifying";
  if (record.action.startsWith("create:") || record.status === "started") return "creating";
  return "running";
}

export class JobRunner {
  private active?: {
    jobId: string;
    command: AutomationCommand;
    controller: AbortController;
    terminalStatus?: TerminalJobStatus;
  };
  private readonly listeners = new Set<JobListener>();

  constructor(
    private readonly allowUiExecutionWithDryRunFlag = false,
    private readonly dispatchOverride?: JobDispatch,
    private readonly coordinator: AutomationCoordinator = automationCoordinator
  ) {}

  subscribe(listener: JobListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: JobEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  private emitTerminalJob(status: TerminalJobStatus, message?: string): void {
    const active = this.active;
    if (!active || active.terminalStatus) return;
    active.terminalStatus = status;
    this.emit({ type: "job", jobId: active.jobId, command: active.command, status, message });
  }

  isRunning(): boolean {
    return Boolean(this.active);
  }

  stop(): boolean {
    if (!this.active) return false;
    this.active.controller.abort(new Error("Job stopped by user."));
    this.emitTerminalJob("stopped", "Job stopped by user; cancellable waits and workers are being interrupted.");
    return true;
  }

  async run(request: JobRequest): Promise<JobResult> {
    if (this.active) throw new Error(`Another job is already running: ${this.active.command}`);
    if (request.execute && !["quick-create", "retry-gpm-login"].includes(request.command) && request.confirmation !== "RUN REAL JOB") {
      throw new Error('Real jobs require the exact confirmation text "RUN REAL JOB".');
    }
    if (request.settings.debugHost !== "127.0.0.1") {
      throw new Error("Debug host must remain 127.0.0.1.");
    }

    const jobId = randomUUID();
    const startedAt = new Date().toISOString();
    const controller = new AbortController();
    setScreenshotRoot(request.settings.screenshotFolder);
    this.active = { jobId, command: request.command, controller };
    this.emit({ type: "job", jobId, command: request.command, status: "running" });

    const logger = new Logger(request.command, request.settings.logFolder, (record) => {
      // Detailed probes stay on disk; streaming every poll would evict useful
      // lifecycle events from the bounded renderer buffer.
      const diskOnly = record.action === "gologin:create-action" && record.level === "debug";
      if (!diskOnly) this.emit({ type: "log", jobId, record });
      const diagnostic = record.details && typeof record.details === "object"
        && "diagnostic" in record.details && record.details.diagnostic === true;
      if (record.profile && !diskOnly && !diagnostic && record.action !== "registration:profile-left-open") {
        this.emit({
          type: "profile",
          jobId,
          profile: record.profile,
          status: profileStatus(record),
          action: record.action,
          message: record.message,
          screenshotPath: record.screenshotPath
        });
      }
    }, { jobId });
    let terminalRecordWritten = false;
    const writeTerminalRecord = async (status: TerminalJobStatus, data?: unknown, error?: string) => {
      if (terminalRecordWritten) return;
      terminalRecordWritten = true;
      const summary = data && typeof data === "object" && "summary" in data
        ? (data as { summary?: unknown }).summary
        : undefined;
      await logger.write({
        action: "job:terminal",
        status: status === "success" ? "success" : status === "failed" ? "failed" : "warning",
        message: `Job finished with status ${status}`,
        details: {
          jobId,
          operationId: jobId,
          outcomeStatus: status,
          durationMs: Date.now() - Date.parse(startedAt),
          summary,
          errorCategory: error ? "operation_error" : undefined,
          errorMessage: error
        }
      }).catch(() => {
        console.error(`Failed to write terminal job record for job ${jobId}.`);
      });
    };

    let logOpened = false;
    let completedDispatch: { data: unknown } | undefined;
    try {
      await logger.write({ action: "job:log-start", status: "started",
        message: "Job log file opened", details: { logPath: logger.logPath } });
      logOpened = true;
      const data = await this.coordinator.runExclusive(
        `${request.command}:${jobId}`,
        async () => {
          const data = await this.dispatch(request, logger, controller.signal);
          completedDispatch = { data };
          return data;
        },
        { signal: controller.signal }
      );
      const status: TerminalJobStatus = controller.signal.aborted ? "stopped" : jobStatusFromData(data);
      const result: JobResult = {
        jobId,
        command: request.command,
        status,
        startedAt,
        finishedAt: new Date().toISOString(),
        logPath: logger.logPath,
        data
      };
      await writeTerminalRecord(status, data);
      this.emit({ type: "result", jobId, result });
      this.emitTerminalJob(status);
      return result;
    } catch (error) {
      const stopped = controller.signal.aborted;
      // Cancellation wins the coordinator race. Keep side effects already reported
      // in this turn without ever waiting on an unresponsive adapter.
      if (stopped && !completedDispatch) await new Promise<void>(resolve => setImmediate(resolve));
      const result: JobResult = {
        jobId,
        command: request.command,
        status: stopped ? "stopped" : "failed",
        ...(stopped && completedDispatch ? { data: completedDispatch.data } : {}),
        startedAt,
        finishedAt: new Date().toISOString(),
        logPath: logger.logPath,
        error: logOpened ? logger.publicError(error) : "Could not open the job log."
      };
      await writeTerminalRecord(result.status, undefined, result.error);
      this.emit({ type: "result", jobId, result });
      this.emitTerminalJob(result.status, result.error);
      return result;
    } finally {
      if (request.registration) {
        request.registration.password = "";
        if (request.registration.profileCreation) {
          request.registration.profileCreation.pastedProxyText = "";
        }
      }
      if (request.gpmRetry) {
        request.gpmRetry.account.password = "";
        request.gpmRetry.account.totpSecret = "";
      }
      this.active = undefined;
    }
  }

  private async dispatch(request: JobRequest, logger: Logger, signal: AbortSignal) {
    if (this.dispatchOverride) return this.dispatchOverride(request, logger, signal);
    const path = request.configPath;
    switch (request.command) {
      case "discover":
        return runDiscovery(request.settings, logger, signal);
      case "dry-run":
        if (!path) throw new Error("A config file is required.");
        return runDryRun(path, request.settings, logger, signal);
      case "apply-defaults":
        if (!path) throw new Error("A config file is required.");
        return runDefaultSettings(path, request.settings, logger, Boolean(request.execute), signal, this.allowUiExecutionWithDryRunFlag);
      case "quick-create":
        return (request.quickCreate?.browserProvider === "gpm" ? runGpmQuickCreate : runQuickCreate)(
          request.quantity ?? 0,
          request.settings,
          logger,
          signal,
          request.quickCreate,
          this.active?.jobId ?? "quick-create-untracked",
          { allowUnauthenticatedPastedProxies: true }
        );
      case "retry-gpm-login":
        if (!request.gpmRetry) throw new Error("GPM retry profile and account are required.");
        return retryGpmChatGptLogin(request.gpmRetry.profile, request.gpmRetry.account, request.settings, logger, signal);
      case "register-chatgpt":
        if (!request.registration) throw new Error("ChatGPT registration input is required.");
        return runChatGptRegistration(request.registration, request.settings, logger, signal);
      case "create-profiles":
        if (!path) throw new Error("A config file is required.");
        return runProfileCreation(path, request.settings, logger, Boolean(request.execute), signal, this.allowUiExecutionWithDryRunFlag);
      case "edit-profiles":
        if (!path) throw new Error("A config file is required.");
        return runAdvancedEdit(path, request.settings, logger, Boolean(request.execute), signal, this.allowUiExecutionWithDryRunFlag);
      case "bulk-edit":
        if (!path) throw new Error("A config file is required.");
        return runBulkAction(path, request.settings, logger, Boolean(request.execute), signal, this.allowUiExecutionWithDryRunFlag);
      case "remove-extension":
        return runExtensionCleanup(request.extension ?? "", request.settings, logger, Boolean(request.execute), signal);
    }
  }
}
