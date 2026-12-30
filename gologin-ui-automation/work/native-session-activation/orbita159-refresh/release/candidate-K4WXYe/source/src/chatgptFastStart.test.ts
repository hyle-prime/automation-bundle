import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import {
  chatGptLoginWindowColumns,
  dispatchProfileStartRequests,
  shouldRetryProfileStartDispatch
} from "./core/chatgptLoginBatchService.js";
import type { ProfileStartDispatch } from "./gologin/profileRuntime.js";
import { EXPECTED_CHATGPT_HELPER_VERSION } from "./core/chatgptExtensionBridge.js";

test("ChatGPT login window grid uses three columns through nine profiles and four above nine", () => {
  assert.equal(chatGptLoginWindowColumns(1), 3);
  assert.equal(chatGptLoginWindowColumns(9), 3);
  assert.equal(chatGptLoginWindowColumns(10), 4);
  assert.equal(chatGptLoginWindowColumns(16), 4);
  assert.throws(() => chatGptLoginWindowColumns(0), /At least one/);
});

test("ChatGPT login places exact-profile windows before login admission independently of the global background-arrange pause", async () => {
  const source = await readFile(join(process.cwd(), "src", "core", "chatgptLoginBatchService.ts"), "utf8");
  assert.match(source, /calculateWindowProfilePlacementPlan/);
  assert.match(source, /watchAndPlaceProfileWindows/);
  assert.match(source, /phase: "before_login_admission"/);
  assert.match(source, /independentOfGlobalAutoArrangePause: true/);
  assert.doesNotMatch(source, /autoWindowArrangeControl\.run/);
});

test("profile Run dispatch continues after an earlier profile fails", async () => {
  const requested: string[] = [];
  const results = await dispatchProfileStartRequests({
    items: ["profile-001", "profile-002", "profile-003"],
    request: async (profile) => {
      requested.push(profile);
      if (profile === "profile-001") throw new Error("planned Run failure");
      return `${profile}:clicked`;
    }
  });

  assert.deepEqual(requested, ["profile-001", "profile-002", "profile-003"]);
  assert.deepEqual(results.map((result) => result.status), ["rejected", "fulfilled", "fulfilled"]);
  assert.equal(results[1]?.value, "profile-002:clicked");
  assert.equal(results[2]?.value, "profile-003:clicked");
});

test("every profile receives a first Run attempt before a transient virtual-table miss is retried", async () => {
  const order: string[] = [];
  const attempts = new Map<string, number>();
  const results = await dispatchProfileStartRequests<string, ProfileStartDispatch>({
    items: ["profile-001", "profile-002", "profile-003"],
    retryWindowMs: 10_000,
    maxRetryRounds: 3,
    shouldRetry: shouldRetryProfileStartDispatch,
    request: async (profile) => {
      const attempt = (attempts.get(profile) ?? 0) + 1;
      attempts.set(profile, attempt);
      order.push(`${profile}#${attempt}`);
      if (profile === "profile-001" && attempt === 1) {
        return {
          profile,
          status: "unavailable",
          errorCode: "PROFILE_ROW_DISCONNECTED",
          retryable: true
        };
      }
      return { profile, profileId: "a".repeat(24), status: "requested" };
    }
  });

  assert.deepEqual(order, [
    "profile-001#1",
    "profile-002#1",
    "profile-003#1",
    "profile-001#2"
  ]);
  assert.ok(results.every((result) => result.status === "fulfilled" && result.value?.status === "requested"));
});

test("hard exact-name duplicate failure is never retried or converted into a click", async () => {
  let attempts = 0;
  const duplicate = Object.assign(new Error("duplicate exact profile name"), {
    code: "DUPLICATE_PROFILE_NAME_DETECTED"
  });
  const results = await dispatchProfileStartRequests<string, ProfileStartDispatch>({
    items: ["profile-001"],
    retryWindowMs: 10_000,
    maxRetryRounds: 5,
    shouldRetry: shouldRetryProfileStartDispatch,
    request: async () => {
      attempts += 1;
      throw duplicate;
    }
  });

  assert.equal(attempts, 1);
  assert.equal(results[0]?.status, "rejected");
  assert.equal(results[0]?.reason, duplicate);
});

test("ChatGPT batch uses click-only start dispatch instead of waiting for running state", async () => {
  const source = await readFile(join(process.cwd(), "src", "core", "chatgptLoginBatchService.ts"), "utf8");
  assert.match(source, /const rowWaitMs = attemptNumber > 1 \? Math\.min\(1000, settings\.timeoutMs\) : 0/);
  assert.match(source, /requestProfileStart\(goLoginPage, pair\.profile\.name, rowWaitMs, \{/);
  assert.doesNotMatch(
    source,
    /withGoLoginUi\(\(\) => startProfile\(goLoginPage, profile\.name, 90_000\)\)/
  );
  assert.match(source, /shouldRetry:\s*shouldRetryProfileStartDispatch/);
  assert.match(source, /reconciledAfterVirtualTableRefresh:\s*attemptNumber > 1/);
  assert.match(source, /const startSearchMemo = createProfileSearchMemo\(\)/);
  assert.match(source, /searchMemo:\s*startSearchMemo/);
  assert.match(source, /searchSkipReason:\s*dispatch\.searchResolution\?\.reason/);
  assert.match(source, /dispatchElapsedMs:\s*dispatch\.lookupElapsedMs/);
});

test("fresh-row Run guard reuses the same Search memo without removing exact identity verification", async () => {
  const source = await readFile(join(process.cwd(), "src", "gologin", "profileRuntime.ts"), "utf8");
  const start = source.indexOf("export async function requestProfileStart");
  assert.notEqual(start, -1);
  const body = source.slice(start);
  assert.match(body, /searchMemo:\s*options\.searchMemo/);
  assert.match(body, /searchDetectionTimeoutMs: 0/);
  assert.doesNotMatch(body, /await freshVerifiedRow\(/);
  assert.match(body, /validateFreshProfileRowSnapshots/);
  assert.match(body, /const checkRunControl = \(element: Element\) => \{/);
  assert.match(body, /let clickReady = await run\.evaluate\(checkRunControl\)/);
  assert.match(body, /document\.elementFromPoint\(x, y\)/);
  assert.match(body, /await run\.click\(\{ force: true, timeout: 2_000, noWaitAfter: true \}\)/);
  assert.doesNotMatch(body, /button\.click\(\)/);
  assert.doesNotMatch(body, /run\.click\(\{ timeout: 2000 \}\)/);
});

test("registration Run dispatch uses the confirmed profile ID fast path and one batch memo", async () => {
  const [registrationService, profileRuntime, selectors] = await Promise.all([
    readFile(join(process.cwd(), "src", "core", "chatgptRegistrationService.ts"), "utf8"),
    readFile(join(process.cwd(), "src", "gologin", "profileRuntime.ts"), "utf8"),
    readFile(join(process.cwd(), "src", "gologin", "selectors.ts"), "utf8")
  ]);
  assert.match(registrationService, /const startSearchMemo = createProfileSearchMemo\(\)/);
  assert.match(registrationService, /profileId: item\.identity\.profileId/);
  assert.match(registrationService, /searchMemo: startSearchMemo/);
  assert.match(profileRuntime, /expectedId: options\.expectedProfileId/);
  assert.match(profileRuntime, /options\.expectedProfileId\s*\n\s*\)/);
  assert.match(selectors, /data-status-cell-id=/);
  assert.match(selectors, /validateFreshProfileRowSnapshots\(/);
  assert.match(registrationService, /latest = await withGoLoginUi\(request\)/);
  assert.match(registrationService, /GoLogin drops simultaneous Run clicks/);
  assert.match(profileRuntime, /fresh: \{ row: Locator; identity: VerifiedProfileIdentity \} = \{ row, identity: initialIdentity \}/);
});

test("click-only Run path skips repeated global settle waits when already on the profile list", async () => {
  const source = await readFile(join(process.cwd(), "src", "gologin", "profileRuntime.ts"), "utf8");
  const start = source.indexOf("export async function requestProfileStart");
  assert.notEqual(start, -1);
  const body = source.slice(start);
  assert.match(body, /if \(!\/#\\\/profileList\/\.test\(page\.url\(\)\)\) await goToProfileList\(page\)/);
  assert.doesNotMatch(body, /\{\s*await goToProfileList\(page\);/);
});

test("creation reconciliation also reuses the current profile-list route instead of settling it again", async () => {
  const source = await readFile(join(process.cwd(), "src", "gologin", "verifier.ts"), "utf8");
  const conditionalNavigations = source.match(
    /if \(!\/#\\\/profileList\/\.test\(page\.url\(\)\)\) await goToProfileList\(page\);/g
  ) ?? [];
  assert.equal(conditionalNavigations.length, 2);
  assert.doesNotMatch(source, /^\s*await goToProfileList\(page\);$/m);
});

test("profile creation submits a visible drawer form even when GoLogin keeps the profile-list route", async () => {
  const source = await readFile(join(process.cwd(), "src", "gologin", "profiles.ts"), "utf8");
  const start = source.indexOf("submitOnce: async () => {");
  const end = source.indexOf("confirm: async () => {", start);
  assert.ok(start >= 0 && end > start);
  const submit = source.slice(start, end);
  assert.doesNotMatch(submit, /profileList.*return false/);
  assert.match(submit, /page\.getByRole\("button", \{ name: uiText\.createProfile, exact: true \}\)/);
  assert.match(submit, /await waitForEnabled\(create, config\.timeoutMs, signal\)/);
  assert.match(submit, /await create\.click\(\)/);
});

test("direct profile creation actively commits the checked GoLogin radio before submit", async () => {
  const source = await readFile(join(process.cwd(), "src", "gologin", "proxySettings.ts"), "utf8");
  const start = source.indexOf("export async function configureProfileProxy");
  const end = source.indexOf("export async function verifyProxyOnCreateForm", start);
  assert.ok(start >= 0 && end > start);
  const configure = source.slice(start, end);
  assert.match(configure, /if \(await direct\.isChecked\(\)\.catch\(\(\) => false\)\) \{\s*const custom/);
  assert.match(configure, /input\[type="radio"\]\[value="custom"\]/);
  assert.match(configure, /await customLabel\.click/);
  assert.match(configure, /await directLabel\.click/);
  assert.match(configure, /const directSelected = await direct\.isChecked/);
  assert.match(configure, /if \(!directSelected\) throw new Error/);
});

test("login detector prioritizes a rendered password form over promotional payment copy", async () => {
  const source = await readFile(join(
    process.cwd(),
    "extensions",
    "chatgpt-login-helper",
    "content.js"
  ), "utf8");
  const challengesStart = source.indexOf("  const HARD_MANUAL_CHALLENGES = [");
  const challengesEnd = source.indexOf("\n  ];", challengesStart) + "\n  ];".length;
  const detectorStart = source.indexOf("  function detectState() {");
  const detectorEnd = source.indexOf("\n  function renderedMatches", detectorStart);
  assert.ok(challengesStart >= 0 && challengesEnd > challengesStart);
  assert.ok(detectorStart >= 0 && detectorEnd > detectorStart);

  const selectors = {
    totpInput: ["totp"],
    passwordInput: ["password"],
    emailInput: ["email"],
    loggedOutHome: ["logged-out-home"],
    loggedInPositive: ["logged-in"],
    loggedInNegative: ["logged-out"]
  };
  const detect = (text: string) => runInNewContext([
    source.slice(challengesStart, challengesEnd),
    source.slice(detectorStart, detectorEnd),
    "detectState();"
  ].join("\n"), {
    SELECTORS: selectors,
    location: { href: "https://auth.openai.com/log-in/password" },
    urlKind: () => "auth",
    visibleText: () => text,
    hasRendered(requested: string[]) {
      return requested === selectors.passwordInput;
    },
    hasVisible: () => false,
    buttonByText: () => null,
    isClaimOfferPageLikely: () => false,
    hasLoginFormRendered: () => true,
    INVALID_TOTP: /$a/,
    INVALID_CREDENTIALS: /$a/,
    ALTERNATE_AUTH_METHOD: /$a/,
    lastManualActionReason: ""
  });

  assert.equal(detect("Enter your password. Subscribe to ChatGPT Plus."), "password_step");
  assert.equal(detect("Verify you are human before continuing."), "manual_action_required");
});

test("production helper never converts a transient missing login control into a terminal unknown result", async () => {
  const source = await readFile(join(
    process.cwd(),
    "extensions",
    "chatgpt-login-helper",
    "content.js"
  ), "utf8");
  assert.ok(source.includes(`const HELPER_VERSION = "${EXPECTED_CHATGPT_HELPER_VERSION}"`));
  assert.doesNotMatch(source, /sendResult\(config,\s*"unknown"/);
  assert.match(source, /sendState\(config,\s*"unknown",\s*`\$\{state\}_retrying`\)/);
  assert.match(source, /response\?\.terminal === true/);
  assert.match(source, /kind: "pending"/);
  assert.match(source, /kind: "retrying"/);
  assert.match(source, /kind: "terminal"/);
  assert.match(source, /kind: "job_unavailable"/);
  assert.match(source, /kind: "unavailable"/);
  assert.match(source, /registration_otp_submitted/);
  assert.match(source, /waiting_for_bridge_or_nonce/);
  assert.match(source, /response\?\.preserveConfig !== true/);
  assert.match(source, /manual_reopen_recovery_ready/);
  assert.match(source, /login_result_not_accepted:/);
  const registrationRuntime = source.slice(
    source.indexOf("async function runRegistration"),
    source.indexOf("async function runLogin")
  );
  assert.match(registrationRuntime, /let state = registrationStateForPhase\(phase\);/);
  assert.match(source, /\[aria-label\*=\\"mở menu hồ sơ\\" i\]/);
  assert.match(source, /Settings\|Cài đặt\|การตั้งค่า/);
  assert.match(source, /data-testid=\\"security-tab\\"/);
  assert.match(source, /Security\|Bảo mật và đăng nhập\|ความปลอดภัยและการเข้าสู่ระบบ/);
  assert.match(source, /function activateRegistrationMenuTrigger/);
  assert.match(source, /new PointerEvent\("pointerdown"/);
  assert.match(source, /await activateRegistrationMenuTrigger\(profileMenu\)/);
  assert.doesNotMatch(source, /location\.hash = "settings\/Security"/);
  assert.match(source, /mfa_toggle_post_auth_ms_/);
  assert.match(source, /function registrationMfaAuthenticatorToggle/);
  assert.match(source, /getAttribute\?\.\("aria-labelledby"\)/);
  assert.match(source, /button\[role=\\"switch\\"\]/);
  assert.match(source, /#totp_otp/);
  assert.match(source, /requestRegistrationMfaEnrollment/);
  assert.match(source, /completeRegistrationMfaEnrollment/);
  const mfaSetupRuntime = source.slice(
    source.indexOf("async function submitRegistrationMfaSetup"),
    source.indexOf("function registrationKeyEvent")
  );
  assert.match(mfaSetupRuntime, /mfa_totp_ready/);
  assert.match(mfaSetupRuntime, /mfa_totp_entered/);
  assert.match(mfaSetupRuntime, /mfa_totp_submitted/);
  assert.match(source, /พบปัญหาในการสแกนใช่ไหม/);
  assert.match(mfaSetupRuntime, /registrationMfaSecretRevealControl\(currentRoot, diagnostic\)/);
  assert.match(mfaSetupRuntime, /Verify\|Xác minh\|ตรวจสอบ/);
  assert.match(mfaSetupRuntime, /registrationSubmitIn\(currentInput\?\.form \|\| currentInput\?\.closest\?\.\("form"\) \|\| currentRoot\)/);
  assert.match(mfaSetupRuntime, /const setupInputGone = !registrationMfaSetupInput\(\)/);
  assert.match(mfaSetupRuntime, /stableVerifiedChecks >= 3/);
  assert.ok(
    mfaSetupRuntime.indexOf("await fillRegistrationInput(input, enrollment.code, {")
      < mfaSetupRuntime.indexOf("const verify = currentVerify();")
  );
  assert.ok(
    mfaSetupRuntime.indexOf("const verify = currentVerify();")
      < mfaSetupRuntime.indexOf("const setupInputGone = !registrationMfaSetupInput()")
  );
  assert.ok(
    mfaSetupRuntime.indexOf("const setupInputGone = !registrationMfaSetupInput()")
      < mfaSetupRuntime.lastIndexOf("await completeRegistrationMfaEnrollment(config)")
  );
  assert.ok(
    mfaSetupRuntime.lastIndexOf("await completeRegistrationMfaEnrollment(config)")
      < mfaSetupRuntime.lastIndexOf("await sendRegistrationSuccess(config, completion.accountRecordPersisted)")
  );
  assert.match(source, /accountRecordPersisted:\s*response\?\.accountRecordPersisted === true/);
  assert.match(source, /restoreRegistrationSuccessBanner\(\);/);
  assert.match(source, /const REGISTRATION_CHARACTER_DELAY_RANGE_MS = \[158, 355\]/);
  assert.match(source, /const REGISTRATION_FIELD_SETTLE_DELAY_RANGE_MS = \[1223, 2000\]/);
  assert.match(source, /const REGISTRATION_BUTTON_DELAY_RANGE_MS = \[11000, 18000\]/);
  assert.match(source, /const REGISTRATION_PRE_EMAIL_BUTTON_DELAY_MS = 0/);
  assert.match(source, /const REGISTRATION_MFA_CHARACTER_DELAY_RANGE_MS = \[300, 650\]/);
  assert.match(source, /const REGISTRATION_MFA_FIELD_SETTLE_DELAY_RANGE_MS = \[4000, 6500\]/);
  assert.match(source, /const REGISTRATION_MFA_BUTTON_DELAY_RANGE_MS = \[4000, 6500\]/);
  assert.match(source, /registrationEmailInput:\s*\[\s*"input\[name=\\"login_hint\\"\]",\s*"input\[name=\\"email\\"\]",\s*"input\[type=\\"email\\"\]"/);
  assert.match(source, /location\.hash = "#settings\/Security"/);
  assert.match(source, /REGISTRATION_MFA_ENTRY_TIMEOUT_MS = 30_000/);
  assert.match(source, /mfaEntry === "onboarding"/);
  assert.match(source, /mfaEntry === "complete"/);
  assert.match(source, /mfa_verified_after_onboarding_interruption/);
  assert.match(source, /phase\.startsWith\("registration_mfa_verifying"\) && !registrationMfaSetupInput\(\)/);
  assert.match(mfaSetupRuntime, /registrationOnboardingContinue\(\)/);
  assert.match(mfaSetupRuntime, /return "onboarding"/);
  assert.match(source, /GLA_REGISTRATION_DOM_V3/);
  assert.match(source, /inputValuesRead: false/);
  assert.match(source, /async function fillRegistrationInput/);
  assert.match(source, /async function focusProfileBrowserWindowOnce\(config\)/);
  assert.match(source, /action: "activate_once"/);
  assert.match(source, /post_password_focus_once/);
  assert.match(source, /dismissLoginCookieConsent\(config, recovery\)/);
  const loginEmailRuntime = source.slice(
    source.indexOf("async function fillEmailStep"),
    source.indexOf("async function fillPasswordStep")
  );
  const loginPasswordRuntime = source.slice(
    source.indexOf("async function fillPasswordStep"),
    source.indexOf("async function fillTotpStep")
  );
  const loginTotpRuntime = source.slice(
    source.indexOf("async function fillTotpStep"),
    source.indexOf("async function waitForRegistrationState")
  );
  assert.doesNotMatch(loginEmailRuntime, /focusProfileBrowserWindowOnce|activateProfileBrowserWindow/);
  assert.doesNotMatch(loginTotpRuntime, /focusProfileBrowserWindowOnce|activateProfileBrowserWindow/);
  assert.ok(
    loginPasswordRuntime.indexOf('submitClaimedLoginStep(config, passwordInput, "password_step")')
      < loginPasswordRuntime.indexOf('sendAutomationSubmitReceipt(config, "password_step")')
  );
  assert.ok(
    loginPasswordRuntime.indexOf('sendAutomationSubmitReceipt(config, "password_step")')
      < loginPasswordRuntime.indexOf("focusProfileBrowserWindowOnce(config)")
  );
  assert.equal((source.match(/focusProfileBrowserWindowOnce\(config\)/g) ?? []).length, 2);
  assert.doesNotMatch(source, /waiting_focus_lease|releaseProfileBrowserWindow|LOGIN_INTERACTION_LEASE/);
  assert.match(source, /new InputEvent\("beforeinput"/);
  assert.match(source, /inputType: "insertText"/);
  assert.match(registrationRuntime, /await fillRegistrationInput\(input, data\.email\)/);
  assert.match(registrationRuntime, /await fillInput\(input, password, \{\s*characterDelayMs: REGISTRATION_CHARACTER_DELAY_RANGE_MS,\s*fieldSettleDelayMs: REGISTRATION_FIELD_SETTLE_DELAY_RANGE_MS\s*\}\)/);
  assert.doesNotMatch(registrationRuntime, /await fillRegistrationInput\(input, password\)/);
  assert.doesNotMatch(registrationRuntime, /await activateRegistrationBrowserWindow\(config\)/);
  assert.ok(
    registrationRuntime.indexOf("await fillInput(input, password")
      < registrationRuntime.indexOf('beginRegistrationAction("password_submit")')
  );
  const passwordStepRuntime = registrationRuntime.slice(
    registrationRuntime.indexOf('if (state === "registration_password_step")'),
    registrationRuntime.indexOf('if (state === "registration_otp_step")')
  );
  assert.ok(
    passwordStepRuntime.indexOf('phase === "registration_password_submitted"')
      < passwordStepRuntime.indexOf("requestRegistrationData(config, state)")
  );
  assert.ok(
    passwordStepRuntime.indexOf("await fillInput(input, password")
      < passwordStepRuntime.indexOf("const refreshedInput = singleWritableBySelector(SELECTORS.registrationPasswordInput)")
  );
  assert.ok(
    passwordStepRuntime.indexOf("await sleepRandomDelay(REGISTRATION_BUTTON_DELAY_RANGE_MS)")
      < passwordStepRuntime.indexOf('beginRegistrationAction("password_submit")')
  );
  assert.ok(
    passwordStepRuntime.indexOf('beginRegistrationAction("password_submit")')
      < passwordStepRuntime.indexOf('submitCurrentStep(delayedInput, "password_step", false, passwordAction.id)')
  );
  assert.ok(
    passwordStepRuntime.indexOf('submitCurrentStep(delayedInput, "password_step", false, passwordAction.id)')
      < passwordStepRuntime.indexOf("markRegistrationActionDispatched(passwordAction)")
  );
  assert.ok(
    passwordStepRuntime.indexOf("markRegistrationActionDispatched(passwordAction)")
      < passwordStepRuntime.indexOf("reconcileRegistrationAction(config")
  );
  assert.match(passwordStepRuntime, /await submitCurrentStep\(delayedInput, "password_step", false, passwordAction\.id\)/);
  assert.doesNotMatch(passwordStepRuntime, /registration_email_submitted/);
  assert.doesNotMatch(passwordStepRuntime, /activateRegistrationElement/);
  const signupHomeRuntime = registrationRuntime.slice(
    registrationRuntime.indexOf('if (state === "registration_signup_home")'),
    registrationRuntime.indexOf('if (state === "registration_email_step")')
  );
  const emailStepRuntime = registrationRuntime.slice(
    registrationRuntime.indexOf('if (state === "registration_email_step")'),
    registrationRuntime.indexOf('if (state === "registration_password_choice")')
  );
  assert.match(
    signupHomeRuntime,
    /state = await activateRegistrationSignupEntry\(config\)/
  );
  assert.match(source, /function registrationCookieRejectControl\(\)/);
  assert.match(source, /async function dismissRegistrationCookieConsent\(\)/);
  assert.match(source, /remaining\.click\(\)/);
  assert.match(source, /async function activateRegistrationSignupEntry\(config\)/);
  assert.match(source, /signup\.click\(\)/);
  assert.match(source, /registration_signup_dom_fallback/);
  assert.match(source, /waitForRegistrationSignupEntry\(8_000\)/);
  assert.doesNotMatch(signupHomeRuntime, /waitForRegistrationState/);
  assert.match(emailStepRuntime, /await fillRegistrationInput\(input, data\.email\)/);
  assert.match(emailStepRuntime, /activateRegistrationElement\(\s*submit,\s*REGISTRATION_BUTTON_DELAY_RANGE_MS,/);
  assert.match(source, /async function activateRegistrationElement\([\s\S]*?buttonDelayMs = REGISTRATION_BUTTON_DELAY_RANGE_MS,[\s\S]*?await sleepRandomDelay\(buttonDelayMs\)/);
  assert.match(source, /async function activateRegistrationMenuTrigger\(element\)[\s\S]*?await sleepRandomDelay\(REGISTRATION_MFA_BUTTON_DELAY_RANGE_MS\)/);
  assert.doesNotMatch(registrationRuntime, /activateRegistrationElement\([^\n]*,\s*\d+/);
  assert.match(passwordStepRuntime, /registration_password_submit_no_transition/);
  assert.match(passwordStepRuntime, /registration_password_controls_changed_before_submit/);
  assert.match(passwordStepRuntime, /registration_password_submit_control_unavailable/);
  assert.match(source, /focusedBefore: document\.hasFocus\(\)/);
  assert.match(source, /let automationOwnershipLost = false/);
  assert.match(source, /\["tab_not_owner", "stale_login_attempt"\]\.includes\(String\(response\?\.reason/);
  assert.match(registrationRuntime, /while \(Date\.now\(\) < deadline && !automationOwnershipLost\)/);
  assert.match(registrationRuntime, /if \(automationOwnershipLost\) return/);
  assert.match(registrationRuntime, /await fillRegistrationInput\(input, otp\.code\)/);
  assert.match(registrationRuntime, /await fillRegistrationInput\(nameInput, data\.fullName\)/);
  assert.doesNotMatch(source, /mfa_enabled_recovery_code_unavailable/);
  assert.doesNotMatch(source, /recoveryCode/);
  assert.doesNotMatch(source, /mfa_enrollment_mapping_required/);
  assert.match(source, /registration_onboarding_detected_post_auth_ms_/);
  assert.match(source, /registration_onboarding_not_observed_post_auth_ms_/);
  assert.match(registrationRuntime, /const stabilityDeadline = Date\.now\(\) \+ REGISTRATION_ONBOARDING_STABILITY_MS/);
  assert.match(registrationRuntime, /await sleep\(100\)/);
  assert.match(source, /accountProfileCount >= 1\s*\|\| authenticatedConversationRoute\s*\|\| newChatCount >= 1/);
  assert.match(registrationRuntime, /onboardingClicks >= REGISTRATION_ONBOARDING_MAX_CLICKS/);
  assert.match(registrationRuntime, /REGISTRATION_ONBOARDING_DRAIN_MS/);
  assert.match(registrationRuntime, /const sameControlDeadline = Date\.now\(\) \+ 5_000/);
  assert.match(registrationRuntime, /onboardingContinue\.isConnected\s*&& rendered\(onboardingContinue\)/);
  assert.match(registrationRuntime, /registration_onboarding_click_not_committed/);
  assert.match(registrationRuntime, /const resumePhase = phase\.startsWith\("registration_mfa_"\)/);
  assert.match(source, /String\(phase \|\| ""\)\.startsWith\("registration_mfa_verifying"\)\s*&& registrationMfaToggleIsOn\(\)/);
  assert.match(registrationRuntime, /"registration_mfa_email_otp_step",\s*"registration_mfa_setup",\s*"logged_in"/);
  assert.doesNotMatch(registrationRuntime, /TIMEOUTS\.extensionBootMs/);
  assert.match(source, /button\.wm-app-signupButton/);
  assert.match(source, /narrowLoginEntryCount >= 1/);
  assert.match(source, /singleInteractableBySelector\(SELECTORS\.loggedOutHome\)/);
  assert.match(source, /Đăng ký miễn phí\|สร้างบัญชีฟรี/);
  assert.match(source, /button\[type=\\"submit\\"\]/);
  assert.match(source, /const associatedForm = input\.form \|\| input\.closest\?\.\("form"\)/);
  assert.match(source, /Continue with password\|Tiếp tục với mật khẩu\|ดำเนินการต่อด้วยรหัสผ่าน/);
  assert.match(source, /return registrationSubmitIn\(input\.ownerDocument\)/);
  assert.match(registrationRuntime, /let lastControlUnavailableState = ""/);
  assert.doesNotMatch(source, /filter\(Boolean\)\.join\(" "\)\.replace/);
  assert.match(source, /input\[placeholder=\\"Tuổi\\"\]/);
  assert.match(source, /input\[placeholder=\\"อายุ\\"\]/);
  assert.match(source, /Hoàn tất tạo tài khoản/);
  assert.match(source, /function formattedRegistrationAge/);
  assert.match(source, /registrationDateSegment:\s*\["\[role=\\"spinbutton\\"\]"\]/);
  assert.match(source, /day\|ngày\|วัน/);
  assert.match(source, /month\|tháng\|เดือน/);
  assert.match(source, /year\|năm\|ปี/);
  assert.match(source, /const year = Number\(match\[1\]\)/);
  assert.doesNotMatch(source, /gregorianYear \+ 543/);
  assert.match(source, /gla_chatgpt_registration_birthdate_input/);
  assert.match(source, /registrationSegmentValue\(refreshed\.year\) === Number\(values\.year\)/);
  assert.match(registrationRuntime, /await fillRegistrationSegmentedBirthdate\(config, data\.birthdate\)/);
  assert.match(source, /Bạn đã hoàn tất/);
  assert.match(source, /Đoạn chat mới\|Cuộc trò chuyện mới\|แชตใหม่/);
  assert.match(source, /registration_onboarding_submitted/);
  assert.match(source, /\["email_verification", "payment_confirmation"\]\.includes\(reason\)/);
  assert.match(registrationRuntime, /registration_unknown_dom:/);
  assert.match(source, /REGISTRATION_PASSWORD_ERROR_RECOVERY_DELAY_MS = 3_500/);
  assert.match(source, /REGISTRATION_PASSWORD_ERROR_MAX_RELOADS = 2/);
  assert.match(source, /phase === "registration_password_submitted"/);
  assert.match(source, /location\.pathname === "\/create-account\/password"/);
  assert.match(source, /REGISTRATION_PASSWORD_ERROR_TITLE\.test/);
  assert.match(source, /if \(isRegistrationPasswordErrorPage\(phase\)\) return "registration_password_error_page"/);
  assert.match(registrationRuntime, /"registration_password_error_page",\s*\n\s*"manual_action_required"/);
  assert.match(registrationRuntime, /registration_password_error_reload_/);
  assert.match(registrationRuntime, /location\.reload\(\)/);
  assert.match(registrationRuntime, /registration_password_error_page_repeated/);
  assert.match(registrationRuntime, /clearRegistrationPasswordErrorReloadCount\(\)/);

  const registrationService = await readFile(join(
    process.cwd(),
    "src",
    "core",
    "chatgptRegistrationService.ts"
  ), "utf8");
  assert.match(registrationService, /totpSecret:\s*mfaMaterial\.totpSecret/);
  assert.match(registrationService, /MFA_TOTP_SECRET_UNAVAILABLE/);
  assert.doesNotMatch(registrationService, /recoveryCode/);
  assert.match(registrationService, /dismissGoLoginSavePasswordPrompt\(profileName\)/);
  assert.match(registrationService, /createRegistrationSavePasswordPromptWatchGate\(\)/);
  assert.match(registrationService, /mfa_security_route_requested_post_auth_ms_\\d\+/);
  assert.match(registrationService, /registration:browser-save-password-prompt-mfa-entry/);
  assert.match(registrationService, /const autoArrangeProfileWindows = input\.autoArrangeProfileWindows !== false/);
  assert.doesNotMatch(registrationService, /input\.autoArrangeProfileWindows !== false && settings\.autoArrangeEnabled/);
  assert.match(registrationService, /calculateWindowProfilePlacementPlan/);
  assert.match(registrationService, /watchAndPlaceProfileWindows/);
  assert.match(registrationService, /independentOfGlobalAutoArrangePause: true/);

  const browserChromeUi = await readFile(join(
    process.cwd(),
    "src",
    "core",
    "goLoginBrowserChromeUi.ts"
  ), "utf8");
  assert.match(browserChromeUi, /Không, cảm ơn/);
  assert.match(browserChromeUi, /No thanks/);
  assert.match(browserChromeUi, /InvokePattern/);
  assert.match(browserChromeUi, /fillGoLoginRegistrationBirthdate/);
  assert.match(browserChromeUi, /activateGoLoginBrowserWindow/);
  assert.match(browserChromeUi, /withSpacedBrowserWindowActivation/);
  assert.match(browserChromeUi, /GetForegroundWindow/);
  assert.match(browserChromeUi, /AttachThreadInput/);
  assert.match(browserChromeUi, /BringWindowToTop/);
  assert.match(browserChromeUi, /BROWSER_WINDOW_ACTIVATION_HOLD_MS = 1_200/);
  assert.match(browserChromeUi, /withSerializedRegistrationBirthdateInput/);
  assert.match(browserChromeUi, /ControlType\]::Spinner/);
  assert.match(browserChromeUi, /SendKeys\]::SendWait/);
  assert.match(browserChromeUi, /\$Year =/);
  assert.doesNotMatch(browserChromeUi, /Stop-Process|\.Close\(\)/);
  assert.doesNotMatch(browserChromeUi, /password\s*=|SetValue/i);

  const registerUi = await readFile(join(
    process.cwd(),
    "src",
    "desktop",
    "renderer",
    "pages",
    "RegisterChatGpt.tsx"
  ), "utf8");
  assert.match(registerUi, /useState\(DEFAULT_CHATGPT_REGISTRATION_PASSWORD\)/);
  assert.match(registerUi, /useState\(DEFAULT_CHATGPT_REGISTRATION_FULL_NAME\)/);
  assert.match(registerUi, /useState<RegistrationEmailProviderId>\("otpgmail"\)/);
  assert.match(registerUi, /const selectedProvider = REGISTRATION_EMAIL_PROVIDERS\[emailProvider\]/);
  assert.match(registerUi, /const serviceCode = selectedProvider\.serviceCode/);
  assert.match(registerUi, /listRegistrationEmailServices\(emailProvider\)/);
  assert.match(registerUi, /const birthdate = DEFAULT_CHATGPT_REGISTRATION_BIRTHDATE/);
  assert.match(registerUi, /useState\(REGISTRATION_REAL_JOB_CONFIRMATION\)/);
  assert.match(registerUi, /setPassword\(DEFAULT_CHATGPT_REGISTRATION_PASSWORD\)/);
  assert.match(registerUi, /setConfirmation\(REGISTRATION_REAL_JOB_CONFIRMATION\)/);
  assert.match(registerUi, /const \[quantityInput, setQuantityInput\] = useState\("1"\)/);
  assert.match(registerUi, /const \[maxParallelInput, setMaxParallelInput\] = useState\("1"\)/);
  assert.match(registerUi, /parsedPastedProxy\.count >= quantity/);
  assert.match(registerUi, /maxParallelRegistrations,/);
  assert.match(registerUi, /autoArrangeProfileWindows: effectiveAutoArrangeProfileWindows/);
  assert.match(registerUi, /const effectiveAutoArrangeProfileWindows = autoArrangeProfileWindows/);
  assert.doesNotMatch(registerUi, /disabled=\{!settings\.autoArrangeEnabled\}/);
  assert.match(registerUi, /quantity > 9 \? 4 : 3/);

  const registrationTypes = await readFile(join(
    process.cwd(),
    "src",
    "core",
    "chatgptRegistrationTypes.ts"
  ), "utf8");
  assert.match(registrationTypes, /DEFAULT_CHATGPT_REGISTRATION_PASSWORD = "Elon_bacca_musk_3000"/);
  assert.match(registrationTypes, /DEFAULT_CHATGPT_REGISTRATION_FULL_NAME = "ElonMusk"/);
  assert.match(registrationTypes, /DEFAULT_CHATGPT_REGISTRATION_SERVICE_CODE = "dr"/);
  assert.match(registrationTypes, /DEFAULT_CHATGPT_REGISTRATION_BIRTHDATE = "2002-01-01"/);

  const helperManifest = JSON.parse(await readFile(join(
    process.cwd(),
    "extensions",
    "chatgpt-login-helper",
    "manifest.json"
  ), "utf8")) as { permissions?: string[] };
  assert.equal(helperManifest.permissions?.includes("debugger"), true);
  const helperServiceWorker = await readFile(join(
    process.cwd(),
    "extensions",
    "chatgpt-login-helper",
    "service_worker.js"
  ), "utf8");
  assert.match(helperServiceWorker, /importScripts\("trusted_input\.js\?build=20261130-native-pipeline"\)/);
  assert.match(helperServiceWorker, /GlaTrustedInput\.dispatch\(message\.payload, sender, authorizeTrustedInput, undefined, interaction\)/);
  assert.match(helperServiceWorker, /sender\?\.id !== chrome\.runtime\.id \|\| sender\.frameId !== 0/);
  assert.match(helperServiceWorker, /gla_chatgpt_registration_birthdate_input: "\/registration-birthdate-input"/);
  assert.match(helperServiceWorker, /gla_chatgpt_registration_window_activation: "\/registration-window-activation"/);
  assert.match(helperServiceWorker, /function activateSenderTab\(sender\)/);
  assert.match(helperServiceWorker, /chrome\.tabs\.update\(tabId, \{ active: true \}/);
  assert.match(helperServiceWorker, /chrome\.windows\.update\(windowId, \{ focused: true \}/);
  assert.match(helperServiceWorker, /function authorizeAutomationTab/);
  assert.match(helperServiceWorker, /automationOwnerTabId/);
  assert.match(helperServiceWorker, /enteringAuth/);
  assert.match(helperServiceWorker, /returningToChatGpt/);
  assert.match(helperServiceWorker, /registrationCanReturnToChatGpt/);
  assert.match(helperServiceWorker, /reason: "tab_not_owner"/);
  assert.match(helperServiceWorker, /chrome\.tabs\?\.onRemoved/);
  assert.ok(
    helperServiceWorker.indexOf("const ownership = authorizeAutomationTab(message, sender, allowPresenceTransfer)")
      < helperServiceWorker.indexOf("postBridgeWithFallback(route, message.payload || {})")
  );
  const helperContent = await readFile(join(
    process.cwd(),
    "extensions",
    "chatgpt-login-helper",
    "content.js"
  ), "utf8");
  assert.match(helperServiceWorker, /result\?\.status === "activated"/);
  assert.match(helperContent, /action: "activate_once"/);
  assert.doesNotMatch(helperContent, /action: "acquire"|action: "release"/);
  assert.match(helperContent, /sendAutomationSubmitReceipt/);
  assert.match(helperContent, /post_password_focus_once/);

  const canary = await readFile(join(
    process.cwd(),
    "scripts",
    "canary-registration-e2e.ts"
  ), "utf8");
  assert.match(canary, /password\.inputValue\(\) !== DEFAULT_CHATGPT_REGISTRATION_PASSWORD/);
  assert.match(canary, /fullName\.inputValue\(\) !== DEFAULT_CHATGPT_REGISTRATION_FULL_NAME/);
  assert.doesNotMatch(canary, /canaryPassword|Canary User|randomBytes/);
  assert.doesNotMatch(canary, /getByPlaceholder\("New account password"\)\.fill/);
  assert.doesNotMatch(canary, /getByPlaceholder\("Account profile name"\)\.fill/);

  const uiCanary = await readFile(join(
    process.cwd(),
    "scripts",
    "canary-registration-ui.ts"
  ), "utf8");
  assert.match(uiCanary, /inputValue\(\) !== DEFAULT_CHATGPT_REGISTRATION_PASSWORD/);
  assert.match(uiCanary, /inputValue\(\) !== DEFAULT_CHATGPT_REGISTRATION_FULL_NAME/);
  assert.doesNotMatch(uiCanary, /Canary-Only-Password|Canary User/);
  assert.doesNotMatch(uiCanary, /getByPlaceholder\("New account password"\)\.fill/);
  assert.doesNotMatch(uiCanary, /getByPlaceholder\("Account profile name"\)\.fill/);
});

test("registration password recovery only recognizes the explicit transient error page", async () => {
  const source = await readFile(join(
    process.cwd(),
    "extensions",
    "chatgpt-login-helper",
    "content.js"
  ), "utf8");
  const titleStart = source.indexOf("  const REGISTRATION_PASSWORD_ERROR_TITLE =");
  const titleEnd = source.indexOf("\n", titleStart);
  const detectorStart = source.indexOf("  function isRegistrationPasswordErrorPage(phase) {");
  const detectorEnd = source.indexOf("\n  function registrationDomSignature", detectorStart);
  assert.ok(titleStart >= 0 && titleEnd > titleStart);
  assert.ok(detectorStart >= 0 && detectorEnd > detectorStart);
  const detector = [
    source.slice(titleStart, titleEnd),
    source.slice(detectorStart, detectorEnd)
  ].join("\n");
  const context = {
    urlKind: () => "auth",
    location: { pathname: "/create-account/password" },
    document: { title: "Oops, an error occurred! - OpenAI" },
    SELECTORS: { registrationPasswordInput: ["input[name=\"new-password\"]"] },
    renderedMatches: () => []
  };

  assert.equal(runInNewContext(`${detector}\nisRegistrationPasswordErrorPage("registration_password_submitted");`, { ...context }), true);
  assert.equal(runInNewContext(`${detector}\nisRegistrationPasswordErrorPage("registration_email_submitted");`, { ...context }), false);
  assert.equal(runInNewContext(`${detector}\nisRegistrationPasswordErrorPage("registration_password_submitted");`, {
    ...context,
    renderedMatches: () => [{}]
  }), false);
});

test("MFA toggle detector resolves an off-viewport accessible name through aria-labelledby", async () => {
  const source = await readFile(join(
    process.cwd(),
    "extensions",
    "chatgpt-login-helper",
    "content.js"
  ), "utf8");
  const elementTextStart = source.indexOf("  function elementText(element) {");
  const elementTextEnd = source.indexOf("\n  function hasVisible", elementTextStart);
  const toggleStart = source.indexOf("  function registrationMfaAuthenticatorToggle() {");
  const toggleEnd = source.indexOf("\n  async function waitForRegistrationMfaToggle", toggleStart);
  assert.ok(elementTextStart >= 0 && elementTextEnd > elementTextStart);
  assert.ok(toggleStart >= 0 && toggleEnd > toggleStart);

  const labels = new Map([
    ["_r_9j_", { innerText: "Authenticator app", textContent: "Authenticator app" }],
    ["_r_9e_", { innerText: "Chế độ khóa", textContent: "Chế độ khóa" }]
  ]);
  const ownerDocument = {
    getElementById(id: string) {
      return labels.get(id) ?? null;
    }
  };
  const createSwitch = (labelledBy: string) => ({
    ownerDocument,
    innerText: "",
    textContent: "",
    getAttribute(name: string) {
      if (name === "aria-labelledby") return labelledBy;
      if (name === "role") return "switch";
      if (name === "aria-checked") return "false";
      return null;
    }
  });
  const authenticator = createSwitch("_r_9j_");
  const lockMode = createSwitch("_r_9e_");
  const detected = runInNewContext([
    source.slice(elementTextStart, elementTextEnd),
    source.slice(toggleStart, toggleEnd),
    "registrationMfaAuthenticatorToggle();"
  ].join("\n"), {
    MFA_AUTHENTICATOR_NAME: /^(?:Authenticator app|Authentication app|Ứng dụng xác thực)$/iu,
    rendered: () => true,
    interactable: () => false,
    renderedMatches(selectors: string[]) {
      return selectors.length > 1 ? [authenticator, lockMode] : [];
    }
  });

  assert.equal(detected, authenticator);
});

test("registration submit detector accepts the observed Thai Continue control", async () => {
  const source = await readFile(join(
    process.cwd(),
    "extensions",
    "chatgpt-login-helper",
    "content.js"
  ), "utf8");
  const submitStart = source.indexOf("  function registrationSubmitIn(root) {");
  const submitEnd = source.indexOf("\n  function registrationContinueButton", submitStart);
  assert.ok(submitStart >= 0 && submitEnd > submitStart);

  const thaiContinue = { textContent: "ดำเนินการต่อ" };
  const detected = runInNewContext([
    source.slice(submitStart, submitEnd),
    "registrationSubmitIn(root);"
  ].join("\n"), {
    root: { querySelectorAll() { return []; } },
    singleRenderedBySelector() {
      return null;
    },
    singleRenderedControlByText(pattern: RegExp) {
      return pattern.test(thaiContinue.textContent) ? thaiContinue : null;
    }
  });

  assert.equal(detected, thaiContinue);
});

test("registration state detector prioritizes the observed Thai password choice over the OTP input", async () => {
  const source = await readFile(join(
    process.cwd(),
    "extensions",
    "chatgpt-login-helper",
    "content.js"
  ), "utf8");
  const passwordChoiceStart = source.indexOf("  const REGISTRATION_PASSWORD_CHOICE =");
  const passwordChoiceEnd = source.indexOf("\n", passwordChoiceStart);
  const detectorStart = source.indexOf("  function detectRegistrationState(options = {}) {");
  const detectorEnd = source.indexOf("\n  function detectRegistrationMfaState", detectorStart);
  assert.ok(passwordChoiceStart >= 0 && passwordChoiceEnd > passwordChoiceStart);
  assert.ok(detectorStart >= 0 && detectorEnd > detectorStart);

  const selectors = {
    registrationOtpInput: ["registration-otp"],
    registrationProfileNameInput: ["registration-name"],
    registrationBirthdateInput: ["registration-birthdate"],
    registrationAgeInput: ["registration-age"],
    registrationPasswordInput: ["registration-password"],
    registrationLoginPasswordInput: ["registration-login-password"],
    registrationEmailInput: ["registration-email"],
    registrationSignup: ["registration-signup"],
    loggedOutHome: ["app-login", "sidebar-login"],
    loggedInNegative: ["logged-out"]
  };
  const thaiPasswordChoice = "ดำเนินการต่อด้วยรหัสผ่าน";
  const detected = runInNewContext([
    source.slice(passwordChoiceStart, passwordChoiceEnd),
    source.slice(detectorStart, detectorEnd),
    "detectRegistrationState();"
  ].join("\n"), {
    SELECTORS: selectors,
    location: { href: "https://auth.openai.com/email-verification", pathname: "/email-verification" },
    urlKind: () => "auth",
    visibleText: () => thaiPasswordChoice,
    visibleErrorText: () => "",
    renderedMatches(requested: string[]) {
      return requested === selectors.registrationOtpInput ? [{}] : [];
    },
    writableRenderedMatches(requested: string[]) {
      return requested === selectors.registrationOtpInput ? [{}] : [];
    },
    renderedControlsByText(pattern: RegExp) {
      return pattern.test(thaiPasswordChoice) ? [{}] : [];
    },
    registrationDateSegments: () => ({ complete: false, ambiguous: false }),
    REGISTRATION_OTP_EXPIRED: /$a/,
    INVALID_TOTP: /$a/,
    HARD_MANUAL_CHALLENGES: [],
    REGISTRATION_ACCOUNT_EXISTS: /$a/,
    REGISTRATION_INVALID_INPUT: /$a/,
    REGISTRATION_ALL_SET: /(?:You're all set|คุณพร้อมแล้ว)/iu,
    lastManualActionReason: ""
  });

  assert.equal(detected, "registration_password_choice");
});

test("registration ignores read-only fields and stops on an observed login password page", async () => {
  const source = await readFile(join(
    process.cwd(),
    "extensions",
    "chatgpt-login-helper",
    "content.js"
  ), "utf8");
  const writableStart = source.indexOf("  function writableInput(element) {");
  const writableEnd = source.indexOf("\n  function visible", writableStart);
  const passwordChoiceStart = source.indexOf("  const REGISTRATION_PASSWORD_CHOICE =");
  const passwordChoiceEnd = source.indexOf("\n", passwordChoiceStart);
  const detectorStart = source.indexOf("  function detectRegistrationState(options = {}) {");
  const detectorEnd = source.indexOf("\n  function detectRegistrationMfaState", detectorStart);
  assert.ok(writableStart >= 0 && writableEnd > writableStart);
  assert.ok(detectorStart >= 0 && detectorEnd > detectorStart);

  const writable = runInNewContext([
    source.slice(writableStart, writableEnd),
    "({",
    "  readOnly: writableInput({ isConnected: true, disabled: false, readOnly: true, getAttribute: () => null, closest: () => null }),",
    "  editable: writableInput({ isConnected: true, disabled: false, readOnly: false, getAttribute: () => null, closest: () => null })",
    "});"
  ].join("\n"), { rendered: () => true }) as { readOnly: boolean; editable: boolean };
  assert.equal(writable.readOnly, false);
  assert.equal(writable.editable, true);

  const selectors = {
    registrationOtpInput: ["registration-otp"],
    registrationProfileNameInput: ["registration-name"],
    registrationBirthdateInput: ["registration-birthdate"],
    registrationAgeInput: ["registration-age"],
    registrationPasswordInput: ["registration-new-password"],
    registrationLoginPasswordInput: ["registration-current-password"],
    registrationEmailInput: ["registration-email"],
    registrationSignup: ["registration-signup"],
    loggedOutHome: ["app-login", "sidebar-login"],
    loggedInNegative: ["logged-out"]
  };
  const context = {
    SELECTORS: selectors,
    location: { href: "https://auth.openai.com/log-in/password", pathname: "/log-in/password" },
    urlKind: () => "auth",
    visibleText: () => "Enter your password",
    visibleErrorText: () => "",
    renderedMatches: () => [],
    writableRenderedMatches(requested: string[]) {
      return requested === selectors.registrationLoginPasswordInput ? [{}] : [];
    },
    renderedControlsByText: () => [],
    registrationDateSegments: () => ({ complete: false, ambiguous: false }),
    REGISTRATION_OTP_EXPIRED: /$a/,
    INVALID_TOTP: /$a/,
    HARD_MANUAL_CHALLENGES: [],
    REGISTRATION_ACCOUNT_EXISTS: /$a/,
    REGISTRATION_INVALID_INPUT: /$a/,
    REGISTRATION_ALL_SET: /$a/,
    lastManualActionReason: ""
  };
  const detected = runInNewContext([
    source.slice(passwordChoiceStart, passwordChoiceEnd),
    source.slice(detectorStart, detectorEnd),
    "({ state: detectRegistrationState(), reason: lastManualActionReason });"
  ].join("\n"), context) as { state: string; reason: string };
  assert.equal(detected.state, "manual_action_required");
  assert.equal(detected.reason, "registration_login_password_page");
});

test("registration state detector accepts the narrow logged-out layout when Sign up is absent", async () => {
  const source = await readFile(join(
    process.cwd(),
    "extensions",
    "chatgpt-login-helper",
    "content.js"
  ), "utf8");
  const passwordChoiceStart = source.indexOf("  const REGISTRATION_PASSWORD_CHOICE =");
  const passwordChoiceEnd = source.indexOf("\n", passwordChoiceStart);
  const detectorStart = source.indexOf("  function detectRegistrationState(options = {}) {");
  const detectorEnd = source.indexOf("\n  function detectRegistrationMfaState", detectorStart);
  const selectors = {
    registrationOtpInput: ["registration-otp"],
    registrationProfileNameInput: ["registration-name"],
    registrationBirthdateInput: ["registration-birthdate"],
    registrationAgeInput: ["registration-age"],
    registrationPasswordInput: ["registration-password"],
    registrationLoginPasswordInput: ["registration-login-password"],
    registrationEmailInput: ["registration-email"],
    registrationSignup: ["registration-signup"],
    loggedOutHome: ["app-login", "sidebar-login"],
    loggedInNegative: ["logged-out"]
  };
  const detected = runInNewContext([
    source.slice(passwordChoiceStart, passwordChoiceEnd),
    source.slice(detectorStart, detectorEnd),
    "detectRegistrationState();"
  ].join("\n"), {
    SELECTORS: selectors,
    location: { href: "https://chatgpt.com/", pathname: "/" },
    urlKind: () => "chatgpt",
    visibleText: () => "",
    visibleErrorText: () => "",
    renderedMatches(requested: string[]) {
      return requested === selectors.loggedOutHome ? [{}, {}] : [];
    },
    writableRenderedMatches: () => [],
    renderedControlsByText: () => [],
    registrationDateSegments: () => ({ complete: false, ambiguous: false }),
    REGISTRATION_OTP_EXPIRED: /$a/,
    INVALID_TOTP: /$a/,
    HARD_MANUAL_CHALLENGES: [],
    REGISTRATION_ACCOUNT_EXISTS: /$a/,
    REGISTRATION_INVALID_INPUT: /$a/,
    REGISTRATION_ALL_SET: /(?:You're all set|คุณพร้อมแล้ว)/iu,
    lastManualActionReason: ""
  });

  assert.equal(detected, "registration_signup_home");
});

test("registration keeps the Thai public home logged out while its composer is visible", async () => {
  const source = await readFile(join(
    process.cwd(),
    "extensions",
    "chatgpt-login-helper",
    "content.js"
  ), "utf8");
  const detectorStart = source.indexOf("  function detectRegistrationState(options = {}) {");
  const detectorEnd = source.indexOf("\n  function detectRegistrationMfaState", detectorStart);
  const passwordChoiceStart = source.indexOf("  const REGISTRATION_PASSWORD_CHOICE =");
  const passwordChoiceEnd = source.indexOf("\n", passwordChoiceStart);
  const selectors = {
    registrationOtpInput: ["registration-otp"],
    registrationProfileNameInput: ["registration-name"],
    registrationBirthdateInput: ["registration-birthdate"],
    registrationAgeInput: ["registration-age"],
    registrationPasswordInput: ["registration-password"],
    registrationLoginPasswordInput: ["registration-login-password"],
    registrationEmailInput: ["registration-email"],
    registrationSignup: ["registration-signup"],
    loggedOutHome: ["app-login", "sidebar-login"],
    loggedInNegative: ["logged-out"]
  };
  const detected = runInNewContext([
    source.slice(passwordChoiceStart, passwordChoiceEnd),
    source.slice(detectorStart, detectorEnd),
    "detectRegistrationState();"
  ].join("\n"), {
    SELECTORS: selectors,
    location: { href: "https://chatgpt.com/", pathname: "/" },
    urlKind: () => "chatgpt",
    visibleText: () => "ลงชื่อเข้าใช้ สร้างบัญชีฟรี",
    visibleErrorText: () => "",
    renderedMatches(requested: string[]) {
      if (requested.includes("#prompt-textarea")) return [{}];
      if (requested.includes("[data-testid=\"accounts-profile-button\"]")) return [{}];
      return [];
    },
    writableRenderedMatches: () => [],
    renderedControlsByText(pattern: RegExp) {
      return ["ลงชื่อเข้าใช้", "สร้างบัญชีฟรี", "แชตใหม่"]
        .filter((label) => pattern.test(label))
        .map((label) => ({ textContent: label }));
    },
    registrationDateSegments: () => ({ complete: false, ambiguous: false }),
    REGISTRATION_OTP_EXPIRED: /$a/,
    INVALID_TOTP: /$a/,
    HARD_MANUAL_CHALLENGES: [],
    REGISTRATION_ACCOUNT_EXISTS: /$a/,
    REGISTRATION_INVALID_INPUT: /$a/,
    REGISTRATION_ALL_SET: /$a/,
    lastManualActionReason: ""
  });
  assert.equal(detected, "registration_signup_home");
});

test("MFA state detector is locale-independent for setup and email verification inputs", async () => {
  const source = await readFile(join(
    process.cwd(),
    "extensions",
    "chatgpt-login-helper",
    "content.js"
  ), "utf8");
  const detectorStart = source.indexOf("  function detectRegistrationMfaState() {");
  const detectorEnd = source.indexOf("\n  function registrationOnboardingContinue", detectorStart);
  assert.ok(detectorStart >= 0 && detectorEnd > detectorStart);
  const detector = source.slice(detectorStart, detectorEnd);
  const controlsStart = source.indexOf("  function registrationMfaSetupControls() {");
  const controlsEnd = source.indexOf("\n  function registrationMfaSetupInput", controlsStart);
  assert.ok(controlsStart >= 0 && controlsEnd > controlsStart);
  const controls = source.slice(controlsStart, controlsEnd);

  const setupState = runInNewContext([
    controls,
    detector,
    "detectRegistrationMfaState();"
  ].join("\n"), {
    renderedMatches(selectors: string[]) {
      return selectors.includes("#totp_otp") ? [{}] : [];
    }
  });
  const emailOtpState = runInNewContext([
    controls,
    detector,
    "detectRegistrationMfaState();"
  ].join("\n"), {
    renderedMatches(selectors: string[]) {
      return selectors.includes("input[name=\"code\"]") ? [{}] : [];
    }
  });

  assert.equal(setupState, "registration_mfa_setup");
  assert.equal(emailOtpState, "registration_mfa_email_otp_step");
});

test("fresh-account onboarding detection scopes Thai Continue to one all-set modal", async () => {
  const source = await readFile(join(
    process.cwd(),
    "extensions",
    "chatgpt-login-helper",
    "content.js"
  ), "utf8");
  const detectorStart = source.indexOf("  function registrationOnboardingContinue() {");
  const detectorEnd = source.indexOf("\n  function registrationStateForPhase", detectorStart);
  assert.ok(detectorStart >= 0 && detectorEnd > detectorStart);
  const dialog = { textContent: "You're all set" };
  const thaiContinue = { textContent: "ดำเนินการต่อ" };
  const detected = runInNewContext([
    source.slice(detectorStart, detectorEnd),
    "registrationOnboardingContinue();"
  ].join("\n"), {
    location: { href: "https://chatgpt.com/" },
    renderedMatches: () => [dialog],
    elementText: (element: { textContent?: string }) => element.textContent || "",
    visibleText: () => "You're all set ดำเนินการต่อ",
    REGISTRATION_ALL_SET: /(?:You're all set|คุณพร้อมแล้ว)/iu,
    renderedControlsByText(pattern: RegExp, _selector: string, root: unknown) {
      return root === dialog && pattern.test(thaiContinue.textContent) ? [thaiContinue] : [];
    }
  });

  assert.equal(detected, thaiContinue);

  const repeated = runInNewContext([
    source.slice(detectorStart, detectorEnd),
    "registrationOnboardingContinue();"
  ].join("\n"), {
    location: { href: "https://chatgpt.com/" },
    renderedMatches: () => [dialog],
    elementText: (element: { textContent?: string }) => element.textContent || "",
    visibleText: () => "You're all set ดำเนินการต่อ",
    REGISTRATION_ALL_SET: /(?:You're all set|คุณพร้อมแล้ว)/iu,
    renderedControlsByText(pattern: RegExp, _selector: string, root: unknown) {
      return root === dialog && pattern.test(thaiContinue.textContent) ? [thaiContinue] : [];
    }
  });
  assert.equal(repeated, thaiContinue);
});

test("registration recognizes an authenticated conversation route without a profile-menu button", async () => {
  const source = await readFile(join(
    process.cwd(),
    "extensions",
    "chatgpt-login-helper",
    "content.js"
  ), "utf8");
  const passwordChoiceStart = source.indexOf("  const REGISTRATION_PASSWORD_CHOICE =");
  const passwordChoiceEnd = source.indexOf("\n", passwordChoiceStart);
  const detectorStart = source.indexOf("  function detectRegistrationState(options = {}) {");
  const detectorEnd = source.indexOf("\n  function detectRegistrationMfaState", detectorStart);
  const selectors = {
    registrationOtpInput: ["registration-otp"],
    registrationProfileNameInput: ["registration-name"],
    registrationBirthdateInput: ["registration-birthdate"],
    registrationAgeInput: ["registration-age"],
    registrationPasswordInput: ["registration-password"],
    registrationLoginPasswordInput: ["registration-login-password"],
    registrationEmailInput: ["registration-email"],
    registrationSignup: ["registration-signup"],
    loggedInNegative: ["logged-out"]
  };
  const detected = runInNewContext([
    source.slice(passwordChoiceStart, passwordChoiceEnd),
    source.slice(detectorStart, detectorEnd),
    "detectRegistrationState();"
  ].join("\n"), {
    SELECTORS: selectors,
    location: { href: "https://chatgpt.com/c/example", pathname: "/c/example" },
    urlKind: () => "chatgpt",
    visibleText: () => "",
    visibleErrorText: () => "",
    renderedMatches(requested: string[]) {
      return requested.includes("#prompt-textarea") ? [{}] : [];
    },
    writableRenderedMatches: () => [],
    renderedControlsByText: () => [],
    registrationDateSegments: () => ({ complete: false, ambiguous: false }),
    REGISTRATION_OTP_EXPIRED: /$a/,
    INVALID_TOTP: /$a/,
    HARD_MANUAL_CHALLENGES: [],
    REGISTRATION_ACCOUNT_EXISTS: /$a/,
    REGISTRATION_INVALID_INPUT: /$a/,
    REGISTRATION_ALL_SET: /(?:You're all set|คุณพร้อมแล้ว)/iu,
    lastManualActionReason: ""
  });
  assert.equal(detected, "logged_in");
});

test("fresh post-registration phase accepts the authenticated root composer without weakening the generic detector", async () => {
  const source = await readFile(join(
    process.cwd(),
    "extensions",
    "chatgpt-login-helper",
    "content.js"
  ), "utf8");
  const detectorStart = source.indexOf("  function detectRegistrationState(options = {}) {");
  const detectorEnd = source.indexOf("\n  function detectRegistrationMfaState", detectorStart);
  const passwordChoiceStart = source.indexOf("  const REGISTRATION_PASSWORD_CHOICE =");
  const passwordChoiceEnd = source.indexOf("\n", passwordChoiceStart);
  const selectors = {
    registrationOtpInput: ["registration-otp"],
    registrationProfileNameInput: ["registration-name"],
    registrationBirthdateInput: ["registration-birthdate"],
    registrationAgeInput: ["registration-age"],
    registrationPasswordInput: ["registration-password"],
    registrationLoginPasswordInput: ["registration-login-password"],
    registrationEmailInput: ["registration-email"],
    registrationSignup: ["registration-signup"],
    loggedOutHome: ["app-login", "sidebar-login"],
    loggedInNegative: ["logged-out"]
  };
  const context = {
    SELECTORS: selectors,
    location: { href: "https://chatgpt.com/", pathname: "/" },
    urlKind: () => "chatgpt",
    visibleText: () => "",
    visibleErrorText: () => "",
    renderedMatches(requested: string[]) {
      return requested.includes("#prompt-textarea") ? [{}] : [];
    },
    writableRenderedMatches: () => [],
    renderedControlsByText: () => [],
    registrationDateSegments: () => ({ complete: false, ambiguous: false }),
    REGISTRATION_OTP_EXPIRED: /$a/,
    INVALID_TOTP: /$a/,
    HARD_MANUAL_CHALLENGES: [],
    REGISTRATION_ACCOUNT_EXISTS: /$a/,
    REGISTRATION_INVALID_INPUT: /$a/,
    REGISTRATION_ALL_SET: /(?:You're all set|คุณพร้อมแล้ว)/iu,
    lastManualActionReason: ""
  };
  const strict = runInNewContext([
    source.slice(passwordChoiceStart, passwordChoiceEnd),
    source.slice(detectorStart, detectorEnd),
    "detectRegistrationState();"
  ].join("\n"), { ...context });
  const fresh = runInNewContext([
    source.slice(passwordChoiceStart, passwordChoiceEnd),
    source.slice(detectorStart, detectorEnd),
    "detectRegistrationState({ allowFreshAuthenticatedShell: true });"
  ].join("\n"), { ...context });
  assert.equal(strict, "unknown");
  assert.equal(fresh, "logged_in");
});

test("registration unavailable-control diagnostics never read input values", async () => {
  const source = await readFile(join(
    process.cwd(),
    "extensions",
    "chatgpt-login-helper",
    "content.js"
  ), "utf8");
  const signatureStart = source.indexOf("  function registrationDomSignature() {");
  const signatureEnd = source.indexOf("\n  function sendRuntime", signatureStart);
  assert.ok(signatureStart >= 0 && signatureEnd > signatureStart);
  const signatureSource = source.slice(signatureStart, signatureEnd);
  assert.doesNotMatch(signatureSource, /\.value\b/);

  const input = {
    tagName: "INPUT",
    get value() {
      throw new Error("input value must not be read");
    },
    getAttribute(name: string) {
      const attributes: Record<string, string> = {
        name: "code",
        autocomplete: "one-time-code"
      };
      return attributes[name] ?? "";
    }
  };
  const signature = runInNewContext([
    signatureSource,
    "registrationDomSignature();"
  ].join("\n"), {
    location: { pathname: "/email-verification" },
    renderedMatches: () => [input]
  });

  assert.equal(signature, "path=/email-verification controls=INPUT:code:one-time-code");
});

test("registration DOM compatibility fallback emits one incremental input event per character", async () => {
  const source = await readFile(join(
    process.cwd(),
    "extensions",
    "chatgpt-login-helper",
    "content.js"
  ), "utf8");
  const setterStart = source.indexOf("  function setNativeInputValue(input, value) {");
  const setterEnd = source.indexOf("\n  function setNativeValue", setterStart);
  const delayStart = source.indexOf("  function hasDelay(rangeOrMs) {");
  const delayEnd = source.indexOf("\n  async function sessionGet", delayStart);
  const typingStart = source.indexOf("  function registrationKeyEvent(type, character) {");
  const typingEnd = source.indexOf("\n  function formattedRegistrationBirthdate", typingStart);
  const commitStart = source.indexOf("  async function waitForCommittedInputValue");
  const commitEnd = source.indexOf("\n  async function fillTrustedInput", commitStart);
  assert.ok(setterStart >= 0 && setterEnd > setterStart);
  assert.ok(delayStart >= 0 && delayEnd > delayStart);
  assert.ok(typingStart >= 0 && typingEnd > typingStart);
  assert.ok(commitStart >= 0 && commitEnd > commitStart);

  class FakeEvent {
    type: string;
    [key: string]: unknown;

    constructor(type: string, options: Record<string, unknown> = {}) {
      this.type = type;
      Object.assign(this, options);
    }
  }

  class FakeInput {
    private currentValue = "";
    readonly events: Array<Record<string, unknown>> = [];
    isConnected = true;

    get value() {
      return this.currentValue;
    }

    set value(value: string) {
      this.currentValue = String(value);
    }

    getAttribute(name: string) {
      return name === "type" ? "text" : null;
    }

    dispatchEvent(event: FakeEvent) {
      this.events.push({
        type: event.type,
        data: event.data,
        inputType: event.inputType,
        key: event.key,
        value: this.value
      });
      return true;
    }

    focus() {
      return undefined;
    }

    scrollIntoView() {
      return undefined;
    }
  }

  class FakeTextArea extends FakeInput {}
  const result = await runInNewContext([
    source.slice(setterStart, setterEnd),
    source.slice(delayStart, delayEnd),
    source.slice(commitStart, commitEnd),
    source.slice(typingStart, typingEnd),
    "(async () => {",
    "  const input = new HTMLInputElement();",
    "  const ok = await fillRegistrationInput(input, 'Ab_3');",
    "  return { ok, value: input.value, events: input.events };",
    "})();"
  ].join("\n"), {
    HTMLInputElement: FakeInput,
    HTMLTextAreaElement: FakeTextArea,
    KeyboardEvent: FakeEvent,
    InputEvent: FakeEvent,
    Event: FakeEvent,
    FocusEvent: FakeEvent,
    REGISTRATION_CHARACTER_DELAY_RANGE_MS: [0, 0],
    REGISTRATION_FIELD_SETTLE_DELAY_RANGE_MS: [0, 0],
    fillTrustedInput: async () => null,
    rendered: () => true,
    writableInput: () => true,
    sleep: async () => undefined
  }) as {
    ok: boolean;
    value: string;
    events: Array<Record<string, unknown>>;
  };

  assert.equal(result.ok, true);
  assert.equal(result.value, "Ab_3");
  assert.deepEqual(
    result.events
      .filter((event) => event.type === "input" && event.inputType === "insertText")
      .map((event) => event.value),
    ["A", "Ab", "Ab_", "Ab_3"]
  );
  assert.equal(
    result.events.some((event) => event.inputType === "insertFromPaste"),
    false
  );
});

test("registration DOM compatibility fallback keeps configured random ranges", async () => {
  const source = await readFile(join(
    process.cwd(),
    "extensions",
    "chatgpt-login-helper",
    "content.js"
  ), "utf8");
  const setterStart = source.indexOf("  function setNativeInputValue(input, value) {");
  const setterEnd = source.indexOf("\n  function setNativeValue", setterStart);
  const delayStart = source.indexOf("  function hasDelay(rangeOrMs) {");
  const delayEnd = source.indexOf("\n  async function sessionGet", delayStart);
  const typingStart = source.indexOf("  function registrationKeyEvent(type, character) {");
  const typingEnd = source.indexOf("\n  function formattedRegistrationBirthdate", typingStart);
  const commitStart = source.indexOf("  async function waitForCommittedInputValue");
  const commitEnd = source.indexOf("\n  async function fillTrustedInput", commitStart);
  const timingStart = source.indexOf("  const REGISTRATION_CHARACTER_DELAY_RANGE_MS = ");
  const timingEnd = source.indexOf("\n  function sleep", timingStart);
  assert.ok(setterStart >= 0 && setterEnd > setterStart);
  assert.ok(delayStart >= 0 && delayEnd > delayStart);
  assert.ok(typingStart >= 0 && typingEnd > typingStart);
  assert.ok(commitStart >= 0 && commitEnd > commitStart);
  assert.ok(timingStart >= 0 && timingEnd > timingStart);

  class FakeEvent {
    type: string;
    [key: string]: unknown;

    constructor(type: string, options: Record<string, unknown> = {}) {
      this.type = type;
      Object.assign(this, options);
    }
  }

  class FakeInput {
    private currentValue = "";
    isConnected = true;

    get value() {
      return this.currentValue;
    }

    set value(value: string) {
      this.currentValue = String(value);
    }

    getAttribute(name: string) {
      return name === "type" ? "text" : null;
    }

    dispatchEvent() {
      return true;
    }

    focus() {
      return undefined;
    }

    scrollIntoView() {
      return undefined;
    }
  }

  class FakeTextArea extends FakeInput {}
  const sleeps: number[] = [];
  const randomValues = [0, 0.999999, 0, 0.999999, 0, 0.999999];
  const result = await runInNewContext([
    source.slice(timingStart, timingEnd),
    source.slice(setterStart, setterEnd),
    source.slice(delayStart, delayEnd),
    source.slice(commitStart, commitEnd),
    source.slice(typingStart, typingEnd),
    "(async () => {",
    "  const firstInput = new HTMLInputElement();",
    "  const secondInput = new HTMLInputElement();",
    "  const firstOk = await fillRegistrationInput(firstInput, 'Hi');",
    "  const secondOk = await fillRegistrationInput(secondInput, 'Ok');",
    "  return { ok: firstOk && secondOk, values: [firstInput.value, secondInput.value] };",
    "})();"
  ].join("\n"), {
    HTMLInputElement: FakeInput,
    HTMLTextAreaElement: FakeTextArea,
    KeyboardEvent: FakeEvent,
    InputEvent: FakeEvent,
    Event: FakeEvent,
    FocusEvent: FakeEvent,
    fillTrustedInput: async () => null,
    Math: {
      max: Math.max,
      floor: Math.floor,
      random: () => {
        assert.ok(randomValues.length > 0, "unexpected extra random delay");
        return randomValues.shift()!;
      }
    },
    rendered: () => true,
    writableInput: () => true,
    sleep: async (delayMs: number) => {
      sleeps.push(delayMs);
    }
  }) as {
    ok: boolean;
    values: string[];
  };

  assert.equal(result.ok, true);
  assert.equal(result.values[0], "Hi");
  assert.equal(result.values[1], "Ok");
  assert.deepEqual(sleeps, [158, 355, 0, 1223, 355, 158, 0, 2000]);
  assert.equal(randomValues.length, 0, "each character and field samples its own delay");
});

test("registration button activation samples a fresh random delay before every click", async () => {
  const source = await readFile(join(
    process.cwd(),
    "extensions",
    "chatgpt-login-helper",
    "content.js"
  ), "utf8");
  const delayStart = source.indexOf("  function hasDelay(rangeOrMs) {");
  const delayEnd = source.indexOf("\n  async function sessionGet", delayStart);
  const activationStart = source.indexOf("  async function activateRegistrationElement(");
  const activationEnd = source.indexOf("\n  async function waitForSingleRegistrationControl", activationStart);
  assert.ok(delayStart >= 0 && delayEnd > delayStart);
  assert.ok(activationStart >= 0 && activationEnd > activationStart);

  const sleeps: number[] = [];
  let clicks = 0;
  const randomValues = [0, 0.999999];
  class FakeButton {
    disabled = false;

    getAttribute() {
      return null;
    }

    scrollIntoView() {
      return undefined;
    }

    focus() {
      return undefined;
    }

    click() {
      clicks += 1;
    }
  }

  const result = await runInNewContext([
    source.slice(delayStart, delayEnd),
    source.slice(activationStart, activationEnd),
    "(async () => {",
    "  const first = await activateRegistrationElement(new FakeButton());",
    "  const second = await activateRegistrationElement(new FakeButton());",
    "  return { first, second };",
    "})();"
  ].join("\n"), {
    FakeButton,
    activateTrustedElement: async () => null,
    REGISTRATION_BUTTON_DELAY_RANGE_MS: [4000, 6500],
    rendered: () => true,
    sleep: async (delayMs: number) => {
      sleeps.push(delayMs);
    },
    Math: {
      max: Math.max,
      floor: Math.floor,
      random: () => randomValues.shift() ?? 0
    }
  }) as {
    first: boolean;
    second: boolean;
  };

  assert.equal(result.first, true);
  assert.equal(result.second, true);
  assert.equal(clicks, 2);
  assert.deepEqual(sleeps, [4000, 6500]);
});

test("registration activation re-queries a control replaced during its configured delay", async () => {
  const source = await readFile(join(
    process.cwd(),
    "extensions",
    "chatgpt-login-helper",
    "content.js"
  ), "utf8");
  const delayStart = source.indexOf("  function hasDelay(rangeOrMs) {");
  const delayEnd = source.indexOf("\n  async function sessionGet", delayStart);
  const activationStart = source.indexOf("  async function activateRegistrationElement(");
  const activationEnd = source.indexOf("\n  async function waitForSingleRegistrationControl", activationStart);
  let originalClicks = 0, replacementClicks = 0;
  const original = {
    isConnected: true, disabled: false, getAttribute: () => null,
    scrollIntoView() {}, focus() {}, click() { originalClicks += 1; }
  };
  const replacement = {
    isConnected: true, disabled: false, getAttribute: () => null,
    scrollIntoView() {}, focus() {}, click() { replacementClicks += 1; }
  };
  const activated = await runInNewContext([
    source.slice(delayStart, delayEnd),
    source.slice(activationStart, activationEnd),
    "activateRegistrationElement(original, [1, 1], () => replacement);"
  ].join("\n"), {
    original,
    replacement,
    REGISTRATION_BUTTON_DELAY_RANGE_MS: [1, 1],
    activateTrustedElement: async () => null,
    rendered: () => true,
    sleep: async () => { original.isConnected = false; }
  });
  assert.equal(activated, true);
  assert.equal(originalClicks, 0);
  assert.equal(replacementClicks, 1);
});

test("production helper clears an unknown or expired stored nonce and stops retrying it", async () => {
  const source = await readFile(join(
    process.cwd(),
    "extensions",
    "chatgpt-login-helper",
    "content.js"
  ), "utf8");
  const marker = { id: "", textContent: "", style: { cssText: "" } };
  const elements = new Map<string, typeof marker>();
  const removed = new Set<string>();
  const historyPaths: string[] = [];
  let bridgeRequests = 0;
  const intervals: Array<() => void> = [];
  const observedNonces: unknown[] = [];
  const sessionValues = new Map<string, unknown>();
  const location = {
    href: "https://chatgpt.com/?gla_job=stale-nonce&gla_port=38476",
    hostname: "chatgpt.com",
    pathname: "/",
    search: "?gla_job=stale-nonce&gla_port=38476",
    hash: ""
  };
  const documentElement = {
    appendChild(element: typeof marker) {
      elements.set(element.id, element);
    }
  };
  const document = {
    body: documentElement,
    documentElement,
    hidden: false,
    getElementById(id: string) {
      return elements.get(id) ?? null;
    },
    createElement() {
      return marker;
    },
    addEventListener() {
      return undefined;
    },
    querySelectorAll() {
      return [];
    }
  };
  const history = {
    pushState() {
      return undefined;
    },
    replaceState(_state: unknown, _title: string, path: string) {
      historyPaths.push(path);
      return undefined;
    }
  };
  const window = {
    addEventListener() {
      return undefined;
    }
  } as Record<string, unknown>;
  const chrome = {
    storage: {
      session: {
        async set(values: Record<string, unknown>) {
          for (const [key, value] of Object.entries(values)) sessionValues.set(key, value);
        },
        async get(key: string) {
          return { [key]: sessionValues.get(key) };
        },
        async remove(key: string) {
          removed.add(key);
          sessionValues.delete(key);
        }
      }
    },
    runtime: {
      lastError: null,
      sendMessage(
        message: { type?: string; payload?: Record<string, unknown> },
        callback: (response: Record<string, unknown>) => void
      ) {
        if (message.type === "gla_chatgpt_extension_event") {
          bridgeRequests += 1;
          if (message.payload?.type === "presence") observedNonces.push(message.payload?.nonce);
          callback(message.payload?.nonce === "stale-nonce"
            ? { ok: false, reason: "unknown_or_expired_nonce" }
            : { ok: true });
          return;
        }
        if (message.type?.endsWith("_remove")) {
          callback({ ok: true });
          return;
        }
        callback({ ok: true });
      }
    }
  };
  class MutationObserver {
    constructor(_callback: () => void) {}
    observe() {
      return undefined;
    }
  }

  // The production scheduler is debounced. Run exactly one turn per trigger,
  // even when a slow CI host would coalesce both 120ms and 350ms timers.
  const timers = new Map<number, () => void>();
  let sequence = 0;
  async function flushScheduledRun() {
    await new Promise<void>(resolve => setImmediate(resolve));
    const jobs = [...timers];
    assert.ok(jobs.length);
    for (const [id, run] of jobs) if (timers.delete(id)) run();
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  runInNewContext(source, {
    window,
    document,
    location,
    history,
    chrome,
    MutationObserver,
    URL,
    URLSearchParams,
    crypto: { randomUUID: () => "11111111-1111-4111-8111-111111111111" },
    setTimeout(callback: () => void) { timers.set(++sequence, callback); return sequence; },
    clearTimeout(id: number) { timers.delete(id); },
    setInterval: (callback: () => void) => { intervals.push(callback); return intervals.length; },
    console
  });
  await flushScheduledRun();

  assert.equal(bridgeRequests, 1);
  assert.match(historyPaths[0] ?? "", /#gla_job=stale-nonce&gla_port=38476$/);
  assert.doesNotMatch(historyPaths.at(-1) ?? "", /gla_job|gla_port/);
  assert.ok(removed.has("gla_chatgpt_helper_nonce"));
  assert.ok(removed.has("gla_chatgpt_helper_port"));
  assert.ok(removed.has("gla_chatgpt_helper_phase"));
  assert.match(marker.textContent, /nonce=no/);
  assert.match(marker.textContent, /bridge=idle/);
  assert.match(marker.textContent, /state=idle/);
  assert.match(marker.textContent, /reason=stale_nonce_cleared/);

  location.href = "https://chatgpt.com/?gla_job=fresh-job-nonce&gla_port=38476";
  location.search = "?gla_job=fresh-job-nonce&gla_port=38476";
  intervals[0](); intervals[0]();
  await flushScheduledRun();

  assert.equal(observedNonces.filter((nonce) => nonce === "fresh-job-nonce").length, 1);
});
