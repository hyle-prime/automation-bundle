import { randomUUID } from "node:crypto";
import { setCreationActionContext } from "./creationActionTrace.js";
import type { Page } from "playwright";
import type { AutomationConfig, ProfileConfig } from "../config/schema.js";
import type { VerificationMode } from "../core/types.js";
import type { Logger } from "../utils/logger.js";
import { capturePage } from "../utils/screenshots.js";
import { goToNewProfile, goToProfileList, openAddProfileMenu } from "./navigator.js";
import {
  createProfileSearchMemo,
  placeholders,
  ProfileRowSearchError,
  profileRows,
  uiText,
  type ProfileRowPollDiagnostics,
  type ProfileSearchResolutionDiagnostics
} from "./selectors.js";
import {
  applyAdvancedFields,
  mergedAdvanced,
  openExistingProfileSettings,
  verifyAdvancedFieldsOnOpenPage
} from "./advancedSettings.js";
import { fillIfVisible } from "./formControls.js";
import { applyLocationPolicyControls, enforceRequiredControl, openPolicyTab, setProfileOperatingSystem, uniqueVisibleControl, verifyProfileOperatingSystem, verifySettingsIdentity } from "./profilePolicyControls.js";
import { verifyExactProfileExists, verifyValue, type VerificationStatus } from "./verifier.js";
import { waitForEnabled } from "../utils/wait.js";
import { setCreationUiPhase } from "./creationUiDiagnostics.js";
import { bulkEdit } from "./bulkActions.js";
import type { SubmittedProfileCreationOwnership } from "./profileRuntime.js";
import { configureProfileProxy, consumeVerifiedProxySettingsHandoff, finalizeCreatedProfileProxyProtocol, verifyProxyOnCreateForm, verifyProxyOnOpenPage, type VerifiedProxySettingsHandoff } from "./proxySettings.js";
import {
  readProfileCreationAttempt,
  recordProfileCreationAttempt,
  withProfileCreationOperationLock,
  type ProfileCreationConfirmationStatus,
  type ProfileCreationLedgerEntry
} from "../core/profileCreationLedger.js";
import {
  needsAdvancedCreationTab,
  ProfileCreationRejectedError,
  runProfileCreationFlow,
  type ProfileCreationFlowOutcome
} from "./profileCreationFlow.js";

export interface BatchCapability {
  available: boolean;
  limit: number | null;
  reason?: string;
}

export interface ProfileCreationOutcome {
  name: string;
  status: VerificationStatus;
  attemptId?: string;
  errorCode?: string;
  retryable?: boolean;
  submissionPerformed?: boolean;
  profileMayExist?: boolean;
  rowConfirmed?: boolean;
  confirmedProfileId?: string;
  recovered?: boolean;
  confirmationSkipped?: boolean;
  settingsVerified?: VerificationStatus;
  batchFatal?: boolean;
}

export interface ProfileCreationResult {
  requested: number;
  success: number;
  failed: number;
  unknown: number;
  outcomes: ProfileCreationOutcome[];
}

export interface ProfileCreationOptions {
  verifyAfterCreate?: boolean;
  /** Reopen saved settings in every creation mode, including reconciled rows. */
  requireSettingsReadback?: boolean;
  applyAdvancedDuringCreate?: boolean;
  verificationMode?: VerificationMode;
  jobId?: string;
  creationLedgerPath?: string;
  creationLockPath?: string;
  reconciliationTimeoutMs?: number;
  /** Submit the whole batch first, then reconcile exact rows in a second pass. */
  deferConfirmationUntilBatchEnd?: boolean;
  /** Accept GoLogin's submit/route signal and never search the row afterward. */
  skipRowConfirmation?: boolean;
  /** Names were exhaustively read and confirmed absent under the batch coordinator. */
  freshNamesPrevalidatedAtBatchStart?: boolean;
  newId?: () => string;
  now?: () => Date;
}

export async function readBatchCapability(page: Page): Promise<BatchCapability> {
  await goToProfileList(page);
  await openAddProfileMenu(page);
  const body = await page.locator("body").innerText();
  const input = page.locator('input[type="number"][min="1"]').first();
  const max = await input.getAttribute("max").catch(() => null);
  await page.keyboard.press("Escape");
  if (/\bTrial\b|\bFree\b/i.test(body)) {
    return { available: false, limit: max ? Number(max) : null, reason: "paid-plan-required" };
  }
  return {
    available: false,
    limit: max ? Number(max) : null,
    reason: "native-batch-submit-is-not-safe-for-explicit-profile-names"
  };
}

async function configureCreateForm(
  page: Page,
  profile: ProfileConfig,
  logger: Logger,
  applyAdvancedDuringCreate: boolean,
  verificationMode: VerificationMode,
  signal?: AbortSignal
): Promise<void> {
  setCreationActionContext(page, { phase: "creating", profile: profile.name });
  await goToNewProfile(page, signal);
  const nameField = page.getByPlaceholder(placeholders.profileName).first();
  const nameFilled = await fillIfVisible(nameField, profile.name);
  const nameStatus = nameFilled ? await verifyValue(nameField, profile.name) : "failed";
  await logger.write({
    action: "create:name",
    profile: profile.name,
    status: nameStatus === "success" ? "success" : "failed",
    message: nameStatus === "success" ? "Profile name entered" : "Profile name could not be entered"
  });
  if (nameStatus !== "success") throw new Error("Profile name could not be entered.");
  if (profile.folder) {
    const folder = page.getByPlaceholder(placeholders.folder);
    await fillIfVisible(folder, profile.folder);
    const option = page.getByText(profile.folder, { exact: true }).last();
    if (await option.isVisible().catch(() => false)) await option.click();
    else await logger.write({ action: "create:folder", profile: profile.name, status: "warning", message: `Existing folder "${profile.folder}" was not found` });
  }
  if (profile.os) await setProfileOperatingSystem(page, profile.os);
  await configureProfileProxy(page, profile.name, profile.proxy, logger);
  if (verificationMode === "proxy-pre-submit") {
    const proxyStatus = await verifyProxyOnCreateForm(page, profile, logger);
    if (proxyStatus !== "success") {
      throw new Error("Proxy fields did not verify before Create submit.");
    }
  }
  const advanced = mergedAdvanced(profile);
  if (!applyAdvancedDuringCreate) return;
  await applyLocationPolicyControls(page, profile.name, advanced, logger);
  if (needsAdvancedCreationTab(advanced)) {
    enforceRequiredControl("Advanced tab", await openPolicyTab(page, "Advanced") ? "success" : "unknown");
    await applyAdvancedFields(page, profile.name, advanced, logger, true);
  }

}

function combinedStatus(statuses: VerificationStatus[]): VerificationStatus {
  if (statuses.includes("failed")) return "failed";
  if (statuses.includes("unknown")) return "unknown";
  return "success";
}

/** Never log a browser error message/stack: it may contain proxy credentials. */
export function safeReadbackErrorReason(error: unknown): string {
  if (!(error instanceof Error)) return "unexpected_error";
  if (error.name === "TimeoutError" || error.name === "UiTimeoutError") return "ui_timeout";
  if (error.name === "AbortError") return "aborted";
  if (error.name === "RequiredProfileCreationFieldError") return "required_setting_unavailable_or_mismatched";
  if (/is running; stop it before editing/.test(error.message)) return "running_profile_write_guard";
  return "unexpected_error";
}

// Only the post-create flow that just confirmed the exact row can skip its
// initial row read. A standalone finalizer capability alone is insufficient.
const exactRowSettingsHandoffs = new WeakSet<VerifiedProxySettingsHandoff>();

export async function verifyCreatedProfile(
  page: Page,
  profile: ProfileConfig,
  logger: Logger,
  confirmedProfileId?: string,
  handoff?: VerifiedProxySettingsHandoff
): Promise<VerificationStatus> {
  setCreationActionContext(page, { phase: "settings_readback", profile: profile.name });
  let stage = "visible_row";
  let listRestored = false;
  try {
    let reuseSettings = false;
    if (handoff) {
      const rowVerified = exactRowSettingsHandoffs.has(handoff);
      exactRowSettingsHandoffs.delete(handoff);
      reuseSettings = consumeVerifiedProxySettingsHandoff(handoff, page, profile.name, confirmedProfileId) && rowVerified;
      // Refuse invalid capabilities without reading or saving another entity.
      if (!reuseSettings) return "unknown";
    }
    if (!reuseSettings) {
      const visible = (await verifyExactProfileExists(page, profile.name, {
        expectedId: confirmedProfileId,
        preferExactSearch: Boolean(confirmedProfileId),
        preferCurrentViewport: Boolean(confirmedProfileId)
      })).status;
      await logger.write({
        action: "create:verify:visible",
        profile: profile.name,
        status: visible,
        message: visible === "success"
          ? "Profile appeared in the list and the name matched"
          : "Profile did not become visible in the list"
      });
      if (visible !== "success") return visible;

      stage = "open_settings";
      if (!(await openExistingProfileSettings(page, profile, { readOnly: true }))) {
        await logger.write({
          action: "create:verify:settings",
          profile: profile.name,
          status: "unknown",
          message: "Profile settings could not be reopened"
        });
        return "unknown";
      }
    }

    stage = "settings_identity";
    const identityStatus = await verifySettingsIdentity(page, profile.name, confirmedProfileId);
    await logger.write({ action: "create:verify:settingsIdentity", profile: profile.name, status: identityStatus, message: identityStatus === "success" ? "Exact saved profile model loaded for settings readback" : "Requested edit route/profile identity was not ready" });
    if (identityStatus !== "success") return identityStatus;
    const statuses: VerificationStatus[] = ["success"];
    stage = "operating_system";
    if (profile.os) {
      const osStatus = await verifyProfileOperatingSystem(page, profile.os);
      statuses.push(osStatus);
      await logger.write({ action: "create:verify:operatingSystem", profile: profile.name, status: osStatus, message: osStatus === "success" ? "Operating system selection matches after reopen" : "Operating system selection mismatched or unavailable after reopen" });
    }
    stage = "proxy";
    statuses.push(await verifyProxyOnOpenPage(page, profile, logger));

    stage = "advanced_settings";
    statuses.push(await verifyAdvancedFieldsOnOpenPage(page, {
      ...profile,
      advanced: mergedAdvanced(profile)
    }, logger));
    stage = "restore_list";
    await goToProfileList(page);
    listRestored = true;
    stage = "stable_row";
    const stable = (await verifyExactProfileExists(page, profile.name, {
      expectedId: confirmedProfileId,
      preferExactSearch: Boolean(confirmedProfileId),
      preferCurrentViewport: Boolean(confirmedProfileId)
    })).status;
    statuses.push(stable);
    await logger.write({
      action: "create:verify:stable",
      profile: profile.name,
      status: stable,
      message: stable === "success"
        ? "Profile remained visible after settings verification and sync"
        : "Profile was not stable in the list after settings verification"
    });
    return combinedStatus(statuses);
  } catch (error) {
    await logger.write({
      action: "create:verify:exception", profile: profile.name, status: "unknown",
      message: "Saved settings readback failed before completion",
      details: { stage, reason: safeReadbackErrorReason(error) }
    });
    throw error;
  } finally {
    if (!listRestored) {
      try {
        await goToProfileList(page);
      } catch (error) {
        // Keep the original verification failure; cleanup is separate evidence.
        await logger.write({
          action: "create:verify:restoreList", profile: profile.name, status: "warning",
          message: "Profile list could not be restored after settings readback",
          details: { stage: "restore_list", reason: safeReadbackErrorReason(error) }
        });
      }
    }
  }
}

async function setProfileNote(page: Page, profile: ProfileConfig, logger: Logger): Promise<void> {
  if (!profile.notes) return;
  await goToProfileList(page);
  const row = page.locator("div.gologin-table-row").filter({ has: page.getByText(profile.name, { exact: true }) }).first();
  const addNote = row.getByText("Add note", { exact: true });
  if (!(await addNote.isVisible().catch(() => false))) {
    await logger.write({ action: "create:note", profile: profile.name, status: "warning", message: "Inline note editor is unavailable" });
    return;
  }
  await addNote.click();
  const input = row.locator('input[type="text"]:not([placeholder="Search for location..."])').first();
  if (!(await input.isVisible().catch(() => false))) {
    await logger.write({ action: "create:note", profile: profile.name, status: "warning", message: "Inline note input was not found" });
    return;
  }
  await input.fill(profile.notes);
  await input.press("Enter");
  const verified = (await row.innerText()).includes(profile.notes);
  await logger.write({ action: "create:note", profile: profile.name, status: verified ? "success" : "unknown", message: verified ? "Note verified in row" : "Note could not be verified" });
}

class ProfileCreationSubmissionUnknownError extends Error {
  readonly code = "PROFILE_CREATION_SUBMISSION_UNKNOWN";
  readonly retryable = true;
  readonly submissionPerformed = true;
  readonly profileMayExist = true;
}

function safePageRoute(page: Page): string {
  try {
    const url = new URL(page.url());
    return url.hash || url.pathname;
  } catch {
    return "unknown";
  }
}

async function waitForCreateSubmission(
  page: Page,
  timeoutMs: number,
  signal?: AbortSignal,
  requireProfileListRoute = false
): Promise<void> {
  const deadline = Date.now() + Math.max(1000, timeoutMs);
  const rejection = page.getByText(
    /profile name.*(?:already|exists)|duplicate profile|could not create|failed to create|validation error|required field/i
  ).first();
  while (Date.now() <= deadline) {
    signal?.throwIfAborted();
    if (/#\/profileList/.test(page.url())) return;
    const success = page.getByText(/profile (was )?created|created successfully/i).first();
    if (await success.isVisible().catch(() => false) && !requireProfileListRoute) return;
    if (await rejection.isVisible().catch(() => false)) {
      throw new ProfileCreationRejectedError("GoLogin displayed an explicit profile creation rejection.");
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await page.waitForFunction(
      () => /#\/profileList/.test(location.hash),
      undefined,
      { timeout: Math.min(250, remaining), polling: 50 }
    ).catch(() => undefined);
  }
  throw new ProfileCreationSubmissionUnknownError(
    "Create Profile was clicked, but GoLogin did not expose an acceptance or rejection signal before the deadline."
  );
}

export function creationPollLogger(input: {
  logger: Logger;
  jobId: string;
  profileName: string;
  attemptId: string;
  startedAt: number;
}): (diagnostics: ProfileRowPollDiagnostics) => Promise<void> {
  let lastState = "";
  return async (diagnostics) => {
    const state = JSON.stringify({
      visibleRowCount: diagnostics.visibleRowCount,
      tableLoading: diagnostics.tableLoading,
      route: diagnostics.route,
      searchApplied: diagnostics.searchApplied,
      scrollPosition: diagnostics.scrollPosition,
      targetFound: diagnostics.targetFound
    });
    if (diagnostics.pollNumber !== 1 && !diagnostics.finalPoll && !diagnostics.targetFound && state === lastState) return;
    lastState = state;
    await input.logger.write({
      action: "profile:create-confirmation-poll",
      event: "profile:create-confirmation-poll",
      level: "debug",
      status: diagnostics.targetFound ? "success" : "unknown",
      profile: input.profileName,
      profileName: input.profileName,
      jobId: input.jobId,
      attemptId: input.attemptId,
      details: {
        ...diagnostics,
        elapsedMs: Math.max(diagnostics.elapsedMs, Date.now() - input.startedAt)
      }
    });
  };
}

function profileSearchResolutionLogger(input: {
  logger: Logger;
  jobId: string;
  profileName: string;
  attemptId: string;
  lookupPhase: "creation_reconcile" | "creation_confirmation" | "deferred_confirmation";
}): (diagnostics: ProfileSearchResolutionDiagnostics) => Promise<void> {
  return (diagnostics) => input.logger.write({
    action: "profile:search-resolution",
    event: "profile:search-resolution",
    level: diagnostics.outcome === "unavailable" ? "info" : "debug",
    status: diagnostics.outcome === "applied"
      ? "success"
      : diagnostics.outcome === "skipped" ? "planned" : "warning",
    profile: input.profileName,
    profileName: input.profileName,
    jobId: input.jobId,
    attemptId: input.attemptId,
    details: {
      lookupPhase: input.lookupPhase,
      ...diagnostics
    }
  });
}

export function profileCreationTerminalWriter(input: {
  logger: Logger;
  jobId: string;
  profileName: string;
  attemptId: string;
  startedAt: number;
}): (outcome: ProfileCreationOutcome, screenshotPath?: string) => Promise<void> {
  let written = false;
  return async (outcome, screenshotPath) => {
    if (written) throw new Error(`Duplicate profile:create-terminal event for attempt ${input.attemptId}.`);
    written = true;
    await input.logger.write({
      action: "profile:create-terminal",
      event: "profile:create-terminal",
      level: outcome.status === "failed" ? "error" : outcome.status === "unknown" ? "warn" : "info",
      status: outcome.status,
      profile: input.profileName,
      profileName: input.profileName,
      profileId: outcome.confirmedProfileId,
      jobId: input.jobId,
      attemptId: input.attemptId,
      screenshotPath,
      details: {
        errorCode: outcome.errorCode,
        retryable: outcome.retryable,
        submissionPerformed: outcome.submissionPerformed ?? false,
        rowConfirmed: outcome.rowConfirmed ?? false,
        profileMayExist: outcome.profileMayExist ?? false,
        confirmedProfileId: outcome.confirmedProfileId,
        recovered: outcome.recovered ?? false,
        confirmationSkipped: outcome.confirmationSkipped ?? false,
        settingsVerified: outcome.settingsVerified,
        batchFatal: outcome.batchFatal,
        durationMs: Math.max(0, Date.now() - input.startedAt)
      }
    });
  };
}

export async function createProfiles(
  page: Page,
  config: AutomationConfig,
  logger: Logger,
  execute: boolean,
  signal?: AbortSignal,
  options: ProfileCreationOptions = {}
): Promise<ProfileCreationResult> {
  // The accepted batch is fixed even if the caller changes its live form data.
  const plannedProfiles = structuredClone(config.profiles);
  const plannedNames = new Set(plannedProfiles.map(profile => profile.name.trim().toLocaleLowerCase("en-US")));
  if (plannedNames.size !== plannedProfiles.length) throw new Error("Creation batch requires unique profile names.");
  const outcomes: ProfileCreationOutcome[] = [];
  const verificationMode: VerificationMode = options.verificationMode
    ?? (options.verifyAfterCreate === false ? "fast-create" : "full-manual-debug");
  const applyAdvancedDuringCreate = options.applyAdvancedDuringCreate ?? true;
  const jobId = options.jobId ?? randomUUID();
  const newId = options.newId ?? randomUUID;
  const now = options.now ?? (() => new Date());
  // One memo per creation batch. It is intentionally not process-global:
  // starting a new batch always re-detects Search once.
  const searchMemo = createProfileSearchMemo();
  // Ledger jobId can be rewritten by recovery. Only actual Create dispatches
  // in this invocation grant ownership, never a recovered=true outcome.
  const submittedThisInvocation = new Map<string, string>();
  const attemptedSubmissions = new Set<string>();
  const openedCreateForms = new Set<string>();
  await logger.write({
    action: "create:batch-policy",
    status: "planned",
    message: "Creating the fixed profile plan sequentially; native batch menu probing is skipped",
    details: { requested: plannedProfiles.length }
  });

  for (const profile of plannedProfiles) {
    signal?.throwIfAborted();
    await logger.write({ action: "create:profile", profile: profile.name, status: execute ? "started" : "planned" });
    if (!execute) {
      outcomes.push({ name: profile.name, status: "unknown" });
      continue;
    }
    const attemptId = newId();
    setCreationActionContext(page, { phase: "creating", profile: profile.name, attemptId });
    const attemptStartedAt = Date.now();
    const writeTerminal = profileCreationTerminalWriter({ logger, jobId, profileName: profile.name, attemptId, startedAt: attemptStartedAt });
    let priorAttempt: ProfileCreationLedgerEntry | null = null;
    let priorSubmissionPerformed = false;
    let recoveredFromAttemptId: string | undefined;
    let submittedAt: string | undefined;
    let clickAttempted = false;
    let outcome: ProfileCreationOutcome;
    try {
      outcome = await withProfileCreationOperationLock(profile.name, async () => {
        priorAttempt = await readProfileCreationAttempt(profile.name, options.creationLedgerPath);
        priorSubmissionPerformed = priorAttempt?.submissionPerformed ?? false;
        recoveredFromAttemptId = priorAttempt?.attemptId;
        submittedAt = priorAttempt?.submittedAt;
        await logger.write({
          action: "profile:create-reconcile-start",
          event: "profile:create-reconcile-start",
          level: "info",
          status: "started",
          profile: profile.name,
          profileName: profile.name,
          jobId,
          attemptId,
          details: {
            priorAttemptId: priorAttempt?.attemptId,
            priorConfirmationStatus: priorAttempt?.confirmationStatus,
            priorSubmissionPerformed: priorAttempt?.submissionPerformed ?? false
          }
        });
        const pollLogger = creationPollLogger({ logger, jobId, profileName: profile.name, attemptId, startedAt: attemptStartedAt });
        const requestedReconciliationTimeout = options.reconciliationTimeoutMs === undefined
          ? Math.max(1000, priorAttempt?.submissionPerformed ? 5000 : 3000)
          : priorAttempt?.submissionPerformed
            ? Math.max(1000, options.reconciliationTimeoutMs)
            : Math.max(0, options.reconciliationTimeoutMs);
        const reconciliationTimeoutMs = Math.min(config.timeoutMs, requestedReconciliationTimeout);
        const flow = await runProfileCreationFlow({
          priorAttempt,
          deferConfirmation: options.deferConfirmationUntilBatchEnd,
          skipConfirmation: options.skipRowConfirmation,
          reconcile: async () => {
            if (!shouldReconcileCreationBeforeSubmit(
              priorAttempt,
              options.freshNamesPrevalidatedAtBatchStart ?? false
            )) {
              return { found: false };
            }
            const reconcileStartedAt = Date.now();
            const reconciled = await verifyExactProfileExists(page, profile.name, {
              timeoutMs: reconciliationTimeoutMs,
              expectedId: priorAttempt?.confirmedProfileId,
              preferExactSearch: true,
              searchMemo,
              onSearchResolution: profileSearchResolutionLogger({
                logger,
                jobId,
                profileName: profile.name,
                attemptId,
                lookupPhase: "creation_reconcile"
              }),
              signal,
              onPoll: pollLogger
            });
            await logger.write({
              action: "profile:create-reconcile-complete",
              event: "profile:create-reconcile-complete",
              level: "debug",
              status: reconciled.status === "success" ? "success" : "unknown",
              profile: profile.name,
              profileName: profile.name,
              profileId: reconciled.profileId,
              jobId,
              attemptId,
              details: {
                elapsedMs: Math.max(0, Date.now() - reconcileStartedAt),
                result: reconciled.status,
                exactRowFound: reconciled.status === "success"
              }
            });
            if (reconciled.status === "success") {
              await logger.write({
                action: "profile:create-reconcile-found",
                event: "profile:create-reconcile-found",
                level: "info",
                status: "success",
                profile: profile.name,
                profileName: profile.name,
                profileId: reconciled.profileId,
                jobId,
                attemptId,
                details: { recoveredFromAttemptId }
              });
              return { found: true, profileId: reconciled.profileId };
            }
            return { found: false };
          },
          prepare: async () => {
            signal?.throwIfAborted();
            if (!plannedNames.has(profile.name.trim().toLocaleLowerCase("en-US"))
              || openedCreateForms.has(profile.name) || openedCreateForms.size >= plannedProfiles.length) {
              throw new Error("All requested Add profile attempts have already been dispatched.");
            }
            await logger.write({ action: "profile:create-form-open-attempt", profile: profile.name,
              jobId, attemptId, status: "started", details: { requested: plannedProfiles.length, position: openedCreateForms.size + 1 } });
            signal?.throwIfAborted();
            openedCreateForms.add(profile.name);
            await configureCreateForm(page, profile, logger, applyAdvancedDuringCreate, verificationMode, signal);
            await logger.write({ action: "profile:create-form-prepared", profile: profile.name,
              jobId, attemptId, status: "success" });
          },
          submitOnce: async () => {
            signal?.throwIfAborted();
            const create = page.getByRole("button", { name: uiText.createProfile, exact: true });
            await waitForEnabled(create, config.timeoutMs, signal);
            const nameField = await uniqueVisibleControl(page.getByPlaceholder(placeholders.profileName));
            if (!nameField || await nameField.inputValue() !== profile.name) {
              throw new Error("Prepared Create form no longer matches the planned profile.");
            }
            signal?.throwIfAborted();
            if (attemptedSubmissions.has(profile.name) || attemptedSubmissions.size >= plannedProfiles.length) {
              throw new Error("The requested profile submissions have already been dispatched.");
            }
            await logger.write({
              action: "profile:create-submit-start",
              event: "profile:create-submit-start",
              level: "info",
              status: "started",
              profile: profile.name,
              profileName: profile.name,
              jobId,
              attemptId
            });
            submittedAt = now().toISOString();
            await recordProfileCreationAttempt({
              jobId,
              profileName: profile.name,
              attemptId,
              submissionPerformed: true,
              submittedAt,
              confirmationStatus: "pending",
              updatedAt: submittedAt
            }, options.creationLedgerPath);
            const freshNameField = await uniqueVisibleControl(page.getByPlaceholder(placeholders.profileName));
            if (!freshNameField || await freshNameField.inputValue() !== profile.name) {
              throw new Error("Prepared Create form changed before submission.");
            }
            signal?.throwIfAborted();
            // Keep attempted input separate from confirmed creation ownership.
            // Never release this slot after an ambiguous browser response.
            attemptedSubmissions.add(profile.name);
            clickAttempted = true;
            await create.click();
            submittedThisInvocation.set(profile.name, attemptId);
            await waitForCreateSubmission(
              page,
              config.timeoutMs,
              signal,
              Boolean(options.deferConfirmationUntilBatchEnd || options.skipRowConfirmation)
            );
            await logger.write({
              action: "profile:create-submit-confirmed",
              event: "profile:create-submit-confirmed",
              level: "info",
              status: "success",
              profile: profile.name,
              profileName: profile.name,
              jobId,
              attemptId,
              details: { submissionPerformed: true, route: safePageRoute(page) }
            });
            return true;
          },
          confirm: async () => {
            const confirmed = await verifyExactProfileExists(page, profile.name, {
              timeoutMs: config.timeoutMs,
              preferExactSearch: true,
              searchMemo,
              onSearchResolution: profileSearchResolutionLogger({
                logger,
                jobId,
                profileName: profile.name,
                attemptId,
                lookupPhase: "creation_confirmation"
              }),
              // Reconciliation above already performed its safe exact lookup.
              // The newly created row is normally rendered in the current
              // viewport, so do not sweep unrelated profiles.
              preferCurrentViewport: true,
              signal,
              onPoll: pollLogger
            });
            if (confirmed.status === "success") {
              await logger.write({
                action: "profile:create-row-found",
                event: "profile:create-row-found",
                level: "info",
                status: "success",
                profile: profile.name,
                profileName: profile.name,
                profileId: confirmed.profileId,
                jobId,
                attemptId
              });
              return { found: true, profileId: confirmed.profileId };
            }
            await logger.write({
              action: "profile:create-confirmation-timeout",
              event: "profile:create-confirmation-timeout",
              level: "warn",
              status: "unknown",
              profile: profile.name,
              profileName: profile.name,
              jobId,
              attemptId,
              details: {
                errorCode: "PROFILE_CREATION_CONFIRMATION_TIMEOUT",
                retryable: true,
                submissionPerformed: true,
                profileMayExist: true
              }
            });
            return { found: false };
          }
        });
        if (flow.errorCode === "DUPLICATE_PROFILE_NAME_DETECTED") {
          await logger.write({
            action: "profile:create-reconcile-duplicate",
            event: "profile:create-reconcile-duplicate",
            level: "error",
            status: "failed",
            profile: profile.name,
            profileName: profile.name,
            profileId: flow.confirmedProfileId,
            jobId,
            attemptId,
            details: { errorCode: flow.errorCode }
          });
        }
        return {
          name: profile.name,
          status: flow.status,
          attemptId,
          errorCode: flow.errorCode,
          retryable: flow.retryable,
          submissionPerformed: flow.submissionPerformed,
          profileMayExist: flow.profileMayExist,
          rowConfirmed: flow.rowConfirmed,
          confirmedProfileId: flow.confirmedProfileId,
          recovered: flow.recovered,
          confirmationSkipped: flow.confirmationSkipped
        };
      }, { path: options.creationLockPath, timeoutMs: config.timeoutMs, signal });
    } catch (error) {
      signal?.throwIfAborted();
      const code = error instanceof ProfileRowSearchError
        ? error.code
        : error && typeof error === "object" && "code" in error && typeof error.code === "string"
          ? error.code
          : "PROFILE_CREATION_FAILED";
      const unknown = clickAttempted || error instanceof ProfileCreationSubmissionUnknownError;
      await logger.write({
        action: "profile:create-failure",
        profile: profile.name,
        status: unknown ? "unknown" : "failed",
        message: error instanceof Error ? error.message : "Profile creation failed",
        details: { errorCode: code, submissionPerformed: clickAttempted }
      });
      outcome = {
        name: profile.name,
        status: unknown ? "unknown" : "failed",
        attemptId,
        errorCode: unknown ? "PROFILE_CREATION_SUBMISSION_UNKNOWN" : code,
        retryable: unknown || Boolean(error && typeof error === "object" && "retryable" in error && error.retryable),
        submissionPerformed: clickAttempted || Boolean(error && typeof error === "object" && "submissionPerformed" in error && error.submissionPerformed),
        profileMayExist: clickAttempted || error instanceof ProfileRowSearchError
          || Boolean(error && typeof error === "object" && "profileMayExist" in error && error.profileMayExist),
        rowConfirmed: false,
        recovered: false,
        batchFatal: Boolean(error && typeof error === "object" && "batchFatal" in error && error.batchFatal)
      };
      if (error instanceof ProfileRowSearchError) {
        await logger.write({
          action: "profile:create-reconcile-duplicate",
          event: "profile:create-reconcile-duplicate",
          level: "error",
          status: "failed",
          profile: profile.name,
          profileName: profile.name,
          jobId,
          attemptId,
          details: { errorCode: error.code, matchedProfileIds: error.profileIds }
        });
      }
    }

    if (outcome.status === "success" && (options.requireSettingsReadback
      || (verificationMode === "full-manual-debug" && !outcome.recovered))) {
      outcome = await verifyCreationSettingsOutcome(page, profile, logger, outcome, {
        jobId, submissionAttemptId: submittedThisInvocation.get(profile.name), ledgerPath: options.creationLedgerPath, signal
      });
      if (outcome.settingsVerified === "success" && verificationMode === "full-manual-debug" && !outcome.recovered) {
        try {
          if (profile.tags.length) {
            await bulkEdit(page, {
              dryRun: false,
              stopOnError: config.stopOnError,
              timeoutMs: config.timeoutMs,
              profiles: [profile.name],
              actions: { addTags: profile.tags }
            }, logger, true);
          }
          await setProfileNote(page, profile, logger);
        } catch {
          outcome = { ...outcome, status: "unknown", errorCode: "PROFILE_POST_CREATE_VERIFICATION_FAILED", retryable: false, profileMayExist: true };
        }
      }
    }

    const confirmationStatus: ProfileCreationConfirmationStatus = outcome.rowConfirmed
      ? "confirmed"
      : outcome.confirmationSkipped || outcome.status === "unknown" ? "unknown" : "failed";
    const updatedAt = now().toISOString();
    try {
      await recordProfileCreationAttempt({
        jobId,
        profileName: profile.name,
        attemptId,
        submissionPerformed: Boolean(outcome.submissionPerformed || priorSubmissionPerformed),
        submittedAt,
        confirmationStatus,
        confirmedProfileId: outcome.confirmedProfileId,
        recoveredFromAttemptId: outcome.recovered ? recoveredFromAttemptId : undefined,
        errorCode: outcome.errorCode,
        updatedAt
      }, options.creationLedgerPath);
    } catch (error) {
      outcome = {
        ...outcome,
        status: "failed",
        errorCode: "PROFILE_CREATION_LEDGER_FAILED",
        retryable: true
      };
    }

    const capture = outcome.status === "success"
      || outcome.errorCode === "PROFILE_CREATION_CONFIRMATION_DEFERRED"
      ? undefined
      : await capturePage(page, `create-${profile.name}`).catch(() => undefined);
    await writeTerminal(outcome, capture?.screenshotPath);
    outcomes.push(outcome);
    await logger.write({
      action: "create:complete",
      profile: profile.name,
      status: outcome.status,
      message: outcome.status === "success"
        ? outcome.settingsVerified === "success"
          ? "Exact profile identity and saved settings verified after reopen"
          : outcome.confirmationSkipped
          ? "GoLogin accepted the profile submission; row confirmation was intentionally skipped"
          : outcome.recovered
          ? "Existing exact profile row reconciled; Create was not submitted again"
          : verificationMode === "proxy-pre-submit"
            ? "Profile row is visible; proxy was verified before submit; post-create settings verification was skipped"
            : "Profile row is visible and exact identity was confirmed"
        : outcome.settingsVerified && outcome.settingsVerified !== "success"
          ? "Profile exists; saved settings verification is incomplete; Create will not be retried"
          : outcome.status === "unknown"
          ? "Profile submission may have succeeded, but exact row confirmation is pending"
          : "Profile creation was explicitly rejected or failed before confirmation",
      screenshotPath: capture?.screenshotPath,
      details: {
        errorCode: outcome.errorCode,
        retryable: outcome.retryable,
        submissionPerformed: outcome.submissionPerformed,
        profileMayExist: outcome.profileMayExist,
        confirmedProfileId: outcome.confirmedProfileId,
        confirmationSkipped: outcome.confirmationSkipped,
        settingsVerified: outcome.settingsVerified,
        batchFatal: outcome.batchFatal
      }
    });
    if (outcome.batchFatal || (config.stopOnError
      && outcome.status !== "success"
      && outcome.errorCode !== "PROFILE_CREATION_CONFIRMATION_DEFERRED")) {
      const failure = new Error(`${outcome.errorCode ?? "PROFILE_CREATION_FAILED"}: ${profile.name}`);
      Object.assign(failure, { code: outcome.errorCode, batchFatal: outcome.batchFatal, profileMayExist: outcome.profileMayExist, confirmedProfileId: outcome.confirmedProfileId, rowConfirmed: outcome.rowConfirmed, retryable: outcome.retryable, settingsVerified: outcome.settingsVerified, submissionPerformed: outcome.submissionPerformed });
      throw failure;
    }
    if (shouldSettleProfileListAfterCreation(
      options.deferConfirmationUntilBatchEnd ?? false,
      options.skipRowConfirmation ?? false
    )) {
      await goToProfileList(page).catch(() => undefined);
    }
  }

  await setCreationUiPhase(page, "post_creation");
  await logger.write({
    action: "create:submissions-complete",
    status: "success",
    message: options.deferConfirmationUntilBatchEnd
      ? "All planned creation attempts finished; only existing profiles will be reconciled or verified"
      : "All planned creation attempts finished",
    details: { requested: plannedProfiles.length, formOpenAttempts: openedCreateForms.size, dispatched: attemptedSubmissions.size }
  });
  if (options.deferConfirmationUntilBatchEnd) {
    for (let index = 0; index < outcomes.length; index += 1) {
      const pending = outcomes[index]!;
      if (pending.errorCode !== "PROFILE_CREATION_CONFIRMATION_DEFERRED") continue;
      signal?.throwIfAborted();
      const recoveryAttemptId = newId();
      setCreationActionContext(page, { phase: "deferred_confirmation", profile: pending.name, attemptId: recoveryAttemptId });
      const recoveryStartedAt = Date.now();
      const writeRecoveryTerminal = profileCreationTerminalWriter({
        logger,
        jobId,
        profileName: pending.name,
        attemptId: recoveryAttemptId,
        startedAt: recoveryStartedAt
      });
      await logger.write({
        action: "profile:create-reconcile-start",
        event: "profile:create-reconcile-start",
        level: "info",
        status: "started",
        profile: pending.name,
        profileName: pending.name,
        jobId,
        attemptId: recoveryAttemptId,
        details: {
          priorAttemptId: pending.attemptId,
          priorConfirmationStatus: "unknown",
          priorSubmissionPerformed: true,
          batchDeferred: true
        }
      });
      let recovered: ProfileCreationOutcome;
      try {
        const exact = await withProfileCreationOperationLock(pending.name, () => verifyExactProfileExists(page, pending.name, {
          timeoutMs: config.timeoutMs,
          preferExactSearch: true,
          searchMemo,
          onSearchResolution: profileSearchResolutionLogger({
            logger,
            jobId,
            profileName: pending.name,
            attemptId: recoveryAttemptId,
            lookupPhase: "deferred_confirmation"
          }),
          preferCurrentViewport: true,
          signal,
          onPoll: creationPollLogger({
            logger,
            jobId,
            profileName: pending.name,
            attemptId: recoveryAttemptId,
            startedAt: recoveryStartedAt
          })
        }), { path: options.creationLockPath, timeoutMs: config.timeoutMs, signal });
        if (exact.status === "success" && exact.profileId) {
          recovered = {
            name: pending.name,
            status: "success",
            attemptId: recoveryAttemptId,
            retryable: false,
            submissionPerformed: false,
            profileMayExist: true,
            rowConfirmed: true,
            confirmedProfileId: exact.profileId,
            recovered: true
          };
          await logger.write({
            action: "profile:create-reconcile-found",
            event: "profile:create-reconcile-found",
            level: "info",
            status: "success",
            profile: pending.name,
            profileName: pending.name,
            profileId: exact.profileId,
            jobId,
            attemptId: recoveryAttemptId,
            details: { recoveredFromAttemptId: pending.attemptId, batchDeferred: true }
          });
        } else {
          recovered = {
            name: pending.name,
            status: "unknown",
            attemptId: recoveryAttemptId,
            errorCode: "PROFILE_CREATION_CONFIRMATION_TIMEOUT",
            retryable: true,
            submissionPerformed: false,
            profileMayExist: true,
            rowConfirmed: false,
            recovered: false
          };
        }
      } catch (error) {
        recovered = {
          name: pending.name,
          status: "unknown",
          attemptId: recoveryAttemptId,
          errorCode: error && typeof error === "object" && "code" in error && typeof error.code === "string"
            ? error.code
            : "PROFILE_CREATION_CONFIRMATION_TIMEOUT",
          retryable: true,
          submissionPerformed: false,
          profileMayExist: true,
          rowConfirmed: false,
          recovered: false
        };
      }
      if (options.requireSettingsReadback && recovered.status === "success") {
        const desiredProfile = plannedProfiles.find((profile) => profile.name === pending.name)!;
        recovered = await verifyCreationSettingsOutcome(page, desiredProfile, logger, recovered, {
          jobId, submissionAttemptId: submittedThisInvocation.get(pending.name) === pending.attemptId
            ? pending.attemptId : undefined, ledgerPath: options.creationLedgerPath, signal
        });
      }
      const recoveredAt = now().toISOString();
      const submittedAttempt = await readProfileCreationAttempt(pending.name, options.creationLedgerPath);
      await recordProfileCreationAttempt({
        jobId,
        profileName: pending.name,
        attemptId: recoveryAttemptId,
        // The recovery attempt does not click Create, but the ledger must keep
        // the original lifecycle fact that this profile name was submitted.
        // Otherwise a later retry could misclassify the exact row as unrelated.
        submissionPerformed: true,
        submittedAt: submittedAttempt?.submittedAt,
        confirmationStatus: recovered.rowConfirmed ? "confirmed" : "unknown",
        confirmedProfileId: recovered.confirmedProfileId,
        recoveredFromAttemptId: pending.attemptId,
        errorCode: recovered.errorCode,
        updatedAt: recoveredAt
      }, options.creationLedgerPath);
      await writeRecoveryTerminal(recovered);
      outcomes[index] = recovered;
      await logger.write({
        action: "create:complete",
        profile: recovered.name,
        profileName: recovered.name,
        profileId: recovered.confirmedProfileId,
        jobId,
        attemptId: recoveryAttemptId,
        status: recovered.status,
        message: recovered.status === "success"
          ? "Deferred exact-row confirmation completed after all profile submissions"
          : "Deferred exact-row confirmation remains pending after all profile submissions",
        details: {
          batchDeferred: true,
          recoveredFromAttemptId: pending.attemptId,
          errorCode: recovered.errorCode,
          rowConfirmed: recovered.rowConfirmed,
          settingsVerified: recovered.settingsVerified
        }
      });
    }
  }
  return {
    requested: plannedProfiles.length,
    success: outcomes.filter((outcome) => outcome.status === "success").length,
    failed: outcomes.filter((outcome) => outcome.status === "failed").length,
    unknown: outcomes.filter((outcome) => outcome.status === "unknown").length,
    outcomes
  };
}

/** Settings failure never discards a confirmed identity or authorizes another Create. */
export function withSettingsVerification(
  outcome: ProfileCreationOutcome,
  verified: VerificationStatus
): ProfileCreationOutcome {
  return {
    ...outcome,
    settingsVerified: verified,
    status: verified,
    errorCode: verified === "success" ? undefined : "PROFILE_POST_CREATE_VERIFICATION_INCOMPLETE",
    retryable: false,
    profileMayExist: true
  };
}

/** Both in-memory dispatch evidence and matching ledger evidence are required. */
export function submittedCreationOwnership(
  ledger: ProfileCreationLedgerEntry | null,
  actual: { jobId: string; actualSubmissionAttemptId?: string; profileName: string; confirmedProfileId: string }
): SubmittedProfileCreationOwnership | undefined {
  if (!actual.actualSubmissionAttemptId || !ledger || !ledger.submissionPerformed
    || ledger.jobId !== actual.jobId || ledger.attemptId !== actual.actualSubmissionAttemptId
    || ledger.profileName !== actual.profileName
    || (ledger.confirmedProfileId && ledger.confirmedProfileId !== actual.confirmedProfileId)) return undefined;
  return { jobId: actual.jobId, attemptId: actual.actualSubmissionAttemptId,
    profileName: actual.profileName, confirmedProfileId: actual.confirmedProfileId, submissionPerformed: true };
}

export async function verifyCreationSettingsOutcome(
  page: Page,
  profile: ProfileConfig,
  logger: Logger,
  outcome: ProfileCreationOutcome,
  creationContext?: { jobId: string; submissionAttemptId?: string; ledgerPath?: string; signal?: AbortSignal }
): Promise<ProfileCreationOutcome> {
  setCreationActionContext(page, { phase: "settings_readback", profile: profile.name, attemptId: creationContext?.submissionAttemptId });
  let identified = outcome;
  let stage = "resolve_exact_row";
  try {
    // Row identity and settings are separate evidence. Resolve even when the
    // original quick path intentionally skipped row confirmation.
    const exact = await verifyExactProfileExists(page, profile.name, {
      expectedId: outcome.confirmedProfileId,
      preferExactSearch: true,
      preferCurrentViewport: true
    });
    if (exact.status !== "success" || !exact.profileId) {
      return withSettingsVerification(outcome, "unknown");
    }
    identified = { ...outcome, rowConfirmed: true, confirmedProfileId: exact.profileId, confirmationSkipped: false };
    stage = "finalize_proxy";
    const ledger = creationContext?.submissionAttemptId
      ? await readProfileCreationAttempt(profile.name, creationContext.ledgerPath) : null;
    const ownership = creationContext ? submittedCreationOwnership(ledger, {
      jobId: creationContext.jobId, actualSubmissionAttemptId: creationContext.submissionAttemptId,
      profileName: profile.name, confirmedProfileId: exact.profileId
    }) : undefined;
    const handoff = await finalizeCreatedProfileProxyProtocol(page, profile, logger, exact.profileId, ownership, creationContext?.signal, { handoff: true });
    // Finalization may leave read-only settings open. Cancellation in this gap
    // still belongs to this caller's cleanup, before the verifier takes over.
    creationContext?.signal?.throwIfAborted();
    if (handoff) exactRowSettingsHandoffs.add(handoff);
    stage = "saved_settings_readback";
    const verified = await verifyCreatedProfile(page, profile, logger, exact.profileId, handoff);
    return withSettingsVerification(identified, verified);
  } catch (error) {
    await logger.write({
      action: "create:verify:outcomeException", profile: profile.name, status: "unknown",
      message: "Post-create verification did not complete; confirmed identity retained",
      details: { stage, reason: safeReadbackErrorReason(error) }
    });
    return { ...withSettingsVerification(identified, "unknown"), errorCode: "PROFILE_POST_CREATE_VERIFICATION_FAILED" };
  } finally {
    // verifyCreatedProfile owns restoration once saved-settings readback starts.
    if (stage !== "saved_settings_readback") {
      try {
        await goToProfileList(page);
      } catch (error) {
        await logger.write({
          action: "create:verify:restoreList", profile: profile.name, status: "warning",
          message: "Profile list could not be restored before saved-settings readback",
          details: { stage: "restore_list", reason: safeReadbackErrorReason(error) }
        });
      }
    }
  }
}

export function shouldReconcileCreationBeforeSubmit(
  priorAttempt: ProfileCreationLedgerEntry | null,
  freshNamePrevalidatedAtBatchStart: boolean
): boolean {
  // A retry/pending ledger entry is never skipped. Only a brand-new name from
  // Quick Create's exhaustive initial list snapshot can take the zero-wait path.
  return Boolean(priorAttempt) || !freshNamePrevalidatedAtBatchStart;
}

export function shouldSettleProfileListAfterCreation(
  deferConfirmationUntilBatchEnd: boolean,
  skipRowConfirmation = false
): boolean {
  // Deferred Quick Create already requires waitForCreateSubmission to observe
  // #/profileList. Waiting for the whole virtual table to settle here delays
  // the next Add profile click without adding an identity guarantee.
  return !deferConfirmationUntilBatchEnd && !skipRowConfirmation;
}

export async function readAllProfileNames(page: Page): Promise<string[]> {
  await goToProfileList(page);
  const rows = profileRows(page);
  await rows.first().waitFor({ state: "visible", timeout: 10000 }).catch(() => undefined);
  const names = new Set<string>();
  for (const text of await rows.allInnerTexts()) {
    const name = text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean);
    if (name) names.add(name);
  }
  return [...names];
}

export function buildQuickProfileNames(existingNames: string[], quantity: number): string[] {
  const highest = existingNames.reduce((maximum, name) => {
    const parsed = Number(name.match(/^profile-(\d+)$/i)?.[1]);
    return Number.isSafeInteger(parsed) && parsed > maximum ? parsed : maximum;
  }, 0);
  return Array.from(
    { length: quantity },
    (_, index) => `profile-${(highest + index + 1).toString().padStart(3, "0")}`
  );
}

export function buildCountryProfileNames(existingNames: string[], country: string, quantity: number): string[] {
  const prefix = country.trim().toUpperCase();
  const pattern = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-(\\d+)$`, "i");
  const highest = existingNames.reduce((maximum, name) => {
    const parsed = Number(name.match(pattern)?.[1]);
    return Number.isSafeInteger(parsed) && parsed > maximum ? parsed : maximum;
  }, 0);
  return Array.from(
    { length: quantity },
    (_, index) => `${prefix}-${(highest + index + 1).toString().padStart(3, "0")}`
  );
}
