# Create Login Diagnostic: 32 Profiles

## Scope

Snapshot of the two latest completed Create batches when this investigation began:

- `logs/2026-09-16T03-23-34-568Z-quick-create.jsonl`: profile-4845 through profile-4860.
- `logs/2026-09-16T03-39-04-496Z-quick-create.jsonl`: profile-4861 through profile-4876.

A later Create batch starting at 04:02 UTC was observed during the investigation. It is not substituted for the original 32-profile sample. No browser was started, stopped, refreshed, or submitted by this investigation. No account credentials, proxy credentials, tokens, or nonce values are included here.

## Findings

1. All 31 profiles that sent helper state entered the claim-offer branch. There are **zero** `login_activate_attempt_*` events and **zero** `logged_out_home` observations in this sample. The evidence indicates incorrect state routing before the Login click routine, not evidence of a dispatched Login click failing.
2. The old detector accepts a promotion URL, plans title, or marketing copy as `offer_prompt` without requiring authenticated UI. It also accepts any composer as authenticated when its old negative selectors are not detected. Anonymous ChatGPT can contain a composer. These are code defects; the logs alone cannot identify the current site's exact button markup or prove which ChatGPT release changed it.
3. Six profiles end with `extensionState=manual_action_required`, note `manual_action_after_claim_offer_click`, but action `chatgpt:claim_offer_completed`. None has an email/password/TOTP credential-request event. The bridge explicitly maps that manual note to completion. Completion consumes the job; opening an email form manually afterward does not revive it. A real security challenge must still remain manual, not be automatically bypassed.
4. Eight profiles end with `manual_login_observed_missing_automation_receipt:email_step`. Their logs include credential release and successful input telemetry, including later password/TOTP stages. This does **not** prove the user typed their email manually. A receipt sent after navigation-causing submission can be lost. Do not promote these to automated success without the required evidence.
5. Four additional profiles lack a conclusive terminal login event. They have different last observed stages and cannot all be classified as a Login-button/email-selector problem.

## Per-Profile Evidence

`email events` includes credential release and submit receipt, so 2 does not mean two login attempts. `login_success` confirms the logged outcome, not that the Login button was clicked without user help. `manual_login_observed` means automation attribution is incomplete.

| Profile | Last Login Event | Email Events | Notes |
|---|---|---:|---|
| profile-4845 | claim_offer_completed | 0 | Manual state incorrectly mapped to completion |
| profile-4846 | login_success | 2 | Offer branch preceded email |
| profile-4847 | login_success | 2 | Offer branch preceded email |
| profile-4848 | browser_started | 0 | No helper hello/state in this log |
| profile-4849 | claim_offer_completed | 0 | Manual state incorrectly mapped to completion |
| profile-4850 | login_success | 2 | Offer branch preceded email |
| profile-4851 | login_success | 2 | Offer branch preceded email |
| profile-4852 | chatgpt_tab_ready | 2 | Password submit receipt; no final outcome |
| profile-4853 | login_success | 2 | Offer branch preceded email |
| profile-4854 | login_success | 2 | Offer branch preceded email |
| profile-4855 | claim_offer_completed | 0 | Manual state incorrectly mapped to completion |
| profile-4856 | login_success | 2 | Offer branch preceded email |
| profile-4857 | manual_login_observed | 1 | Email receipt missing; fill/activate telemetry present |
| profile-4858 | manual_login_observed | 1 | Email receipt missing; fill/activate telemetry present |
| profile-4859 | manual_login_observed | 1 | Email receipt missing; fill/activate telemetry present |
| profile-4860 | filling_totp | 2 | TOTP submit receipt; no final outcome |
| profile-4861 | claim_offer_completed | 0 | Initial human verification; later manual state mapped to completion |
| profile-4862 | login_success | 2 | Offer branch preceded email |
| profile-4863 | manual_login_observed | 1 | Email receipt missing; fill/activate telemetry present |
| profile-4864 | login_success | 2 | Offer branch preceded email |
| profile-4865 | claim_offer_completed | 0 | Manual state incorrectly mapped to completion |
| profile-4866 | login_success | 2 | Offer branch preceded email |
| profile-4867 | manual_login_observed | 1 | Email receipt missing; fill/activate telemetry present |
| profile-4868 | login_success | 2 | Offer branch preceded email |
| profile-4869 | login_success | 2 | Offer branch preceded email |
| profile-4870 | filling_email | 2 | Email submit receipt; no next-state observation |
| profile-4871 | claim_offer_completed | 0 | Manual state incorrectly mapped to completion |
| profile-4872 | login_success | 2 | Offer branch preceded email |
| profile-4873 | login_success | 2 | Offer branch preceded email |
| profile-4874 | manual_login_observed | 1 | Email receipt missing; fill/activate telemetry present |
| profile-4875 | manual_login_observed | 1 | Email receipt missing; three fills and two activation telemetry events |
| profile-4876 | manual_login_observed | 1 | Email receipt missing; fill/activate telemetry present |

Totals: 14 login_success; 8 manual_login_observed; 6 incorrectly classified claim completions; 4 without a conclusive terminal login event.

## Example Timelines (UTC)

- profile-4845: 03:29:51 offer_prompt -> claim_offer_clicking; 03:30:10 manual_action_required -> logged as claim_offer_completed. No credential requests.
- profile-4857: 03:27:47 offer_prompt; 03:28:51 email_step; 03:28:52 credential request followed by successful input telemetry; navigation/boot before any email receipt; 03:29:19 manual_login_observed_missing_automation_receipt:email_step.
- profile-4862: 03:46:24 claim_offer_clicking; 03:47:31 email_step; complete email/password/TOTP receipts; 03:48:03 login_success. Logs do not prove who opened the email form.

## Verification Boundaries

- Baseline before this patch: npm test 449/450, existing failure in `src/noGoLoginScrolling.test.ts` because of `src/gologin/advancedSettings.ts`.
- Current live Login DOM is not available via an exposed Orbita CDP port. A read-only console collector is needed on the logged-out page and on a stalled email form.
- Do not count fixture/canary tests as a live ChatGPT login, silently resume completed jobs, or remove challenge/credential-ownership guards.
- Do not restart the Operator or overwrite loaded helper copies while the user's newer batch is active.

## Implemented Correction

Helper source version: `v0.1.113 build 20260916-login-auth-state-guard`.

- Generic login detection now requires an account/profile control plus a composer/control, no rendered login/signup action or credential form, and the exact ChatGPT hostname.
- An offer URL, title, or anonymous composer cannot enter the offer branch. An actual offer control is required after the authenticated shell is established. A leftover promo URL without an offer does not trap a logged-in user.
- Auth state is rechecked after asynchronous phase lookup and before terminal claim completion. Unknown/stale state returns to bounded observation; an email form opened during this observation can be handled without terminating the job.
- A security/manual result stays manual over both HTTP and WebSocket. Genuine challenges are not bypassed or automatically resumed. User-initiated reopen uses the existing limited manual-recovery policy.
- No submit receipt is synthesized from input telemetry. The eight missing-receipt cases remain explicitly unproven automation attribution.
- No proxy, profile-creation, Advanced, window-arrangement, or registration/MFA selector logic was changed.

## Checks

- Final `npm test`: 464/465 passed. The sole failure is the same pre-existing `noGoLoginScrolling` check seen before these edits; no new test failure remains.
- Browser canary `scripts/validate-login-routing.ts`: 21 checks passed across 320x120, 480x170, and 1280x720. All network requests were fulfilled by local fixtures; this is not live ChatGPT login validation.
- Collector tests: 3 passed, including input/cookie/storage getters that throw if accessed; query/fragment redaction; no private textarea export; offscreen controls and hidden native modal detection.
- `npm run build`: passed.
- `npm run ui:build`: passed, existing bundle-size warning.
- `npm audit --omit=dev`: one moderate `csv-parse` advisory; suggested major-version change was not applied as unrelated work.
- Running Operator/helper copies were not restarted or hot-replaced by this task. Restart/sync must wait until current user jobs are finished.

## Current DOM Still Needed

Open `scripts/capture-chatgpt-login-dom.js`, paste its contents into the Console of the affected profile, then run:

```js
copy(JSON.stringify(__GLA_CHATGPT_LOGIN_DOM_DIAGNOSTIC__.snapshot("home")))
```

For a stalled email form, install the collector again if the page navigated, then run:

```js
copy(JSON.stringify(__GLA_CHATGPT_LOGIN_DOM_DIAGNOSTIC__.snapshot("email-stuck")))
```

Only send these sanitized snapshots, not the entire Console/network log. The collector makes no clicks, submits, network requests, input-value reads, cookie reads, or storage reads. It exports DOM control metadata and excludes URL queries/fragments. It does not need account credentials or a screenshot.

The exact current Login selector, cause of the no-hello profile, and live recovery of a stalled email page remain unverified. Do not describe the whole issue as permanently resolved before inspecting this evidence and doing a controlled live check.

## Follow-Up DOM Evidence: 2026-09-16 04:40 UTC

The user clarified that this sample is from a manually created GoLogin profile outside Operator, solely to inspect the Login button. It is **not** a stalled job from the original 32-profile batch. Consequently `noncePresent=false`, `bridge=idle`, and `reason=no_active_login_job` are expected and must not be attributed as the cause of the batch failures. The loaded helper in this independent sample is v0.1.112.

Observed UI: `th-TH`, viewport 391x664; one visible native `dialog[data-cookie-consent]:modal` covers the viewport and an inert root exists. The exact Thai reject-nonessential control is enabled and hit-testable. Legacy Login selectors match zero controls; seven href-containing-login anchors exist but none is rendered. Email fields exist but are not rendered. This does not yet establish the post-consent Login control.

The read-only collector previously omitted Thai login labels. Revision `20260916-thai-login` includes them and role-link controls, with a regression test. The user has been asked to reject nonessential cookies normally and send an `after-cookie` capture from the same manual profile. No Operator job or credentials are necessary for that inspection.

Source inspection also found that Login consent dismissal is reached mainly after detecting Login or email, while an initial unknown page can be blocked by consent before either control is available. This is a separate bootstrap defect to reproduce and correct under an active, authorized Login job. Idle profiles must remain idle, unknown/security dialogs must remain untouched, and this sample alone cannot prove which original jobs encountered consent.

## Confirmed Thai Login Control

The subsequent `GLA_LOGIN_CONTROLS_V1` capture (manual profile, viewport 391x664, after rejecting cookies) contains:

- A button named exactly `ลงชื่อเข้าใช้` inside a header, visible, enabled, not inert, and hit-testable. Bounds x=276, y=16, width=99, height=44.
- Another exact-name button at x=-273, y=491, width=249, height=44: rendered but offscreen, inert, and not hit-testable.
- Several hidden dialog copies. None should be chosen by document order.

Together with the prior zero matches for `.wm-app-loginButton`, `.wm-sidebar-loginButton`, and `[data-testid="login-button"]`, this establishes the observed selector mismatch. The old detector lacked Thai text even though the old activation fallback included it; that fallback also considered rendered copies without excluding inert controls, resulting in ambiguity. This is distinct from the pre-consent modal and from the old premature offer-completion defect.

Source helper v0.1.114 now recognizes this exact Thai label during state detection, excludes disabled/inert candidates, and prioritizes a uniquely hit-testable header control. Ambiguous visible header controls return no target. The old-layout overlap fallback is retained only for its exact visible app control, not an off-canvas sidebar.

Active Login polling now checks the known native cookie modal before requiring a Login CTA, rejects only nonessential cookies, and confirms the modal closes. The same modal is not submitted repeatedly; replaced modals share a bounded two-attempt budget. No action is allowed for absent nonce, expired deadline, registration context, lost ownership, or an unknown/security dialog. Registration consent logic is unchanged.

Six real-Chromium local fixture tests cover the observed duplicates, known Thai consent, late consent, manual email appearance, idle/expired contexts, security overlays, ambiguity and nonclosing-modal behavior. This remains local verification, not a real credential login. A capture of the real email form is still requested; the manual profile's idle state is not evidence that any batch job lost its nonce.

Follow-up checks: `npm test` 471/473 (the existing Advanced no-scroll failure plus an arrange timing test under load). Full serial rerun `npx tsx --test --test-concurrency=1 src/**/*.test.ts`: 472/473, only the same pre-existing Advanced no-scroll failure. No assertions were relaxed for that failure. `npm run build` passed. The updated routing canary passed all three viewports, including refusing an off-canvas click before the fixture scrolls its control into view. `npm audit --omit=dev` still reports one pre-existing moderate csv-parse advisory. Loaded extensions were not forcibly synchronized or restarted during the user's active work.
