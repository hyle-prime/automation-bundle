# Deploy Google Sheet status Web App

This deployment updates only the existing row whose normalized `Gmail` value exactly matches the ChatGPT account email. It never appends a row. Every accepted F9 trigger sends an authenticated `increment_google_sheet_counter` request before saving the card or opening ChatGPT, so a dead profile proxy cannot prevent `KHO PLUS!I1` from being counted. The later status request uses the same `requestId` and must not increment `I1` again.

## Initial deployment

1. Open the target Google Sheet: `1ZTVHjX_a75BuYgLQ0dN2ASCBonQezBWV_ajFt3JPQgo`.
2. Confirm `KHO PLUS!I1` contains a plain integer. It must not be blank, text, or a formula.
3. Select **Extensions → Apps Script**.
4. Replace the editor contents with `apps-script/Code.gs` and save.
5. Open **Project Settings**.
6. Under **Script Properties**, create a property named `SHARED_SECRET`.
7. Generate a long random secret (at least 32 random bytes using a password manager or cryptographic random generator) and store it as the property value. Do not commit or paste it into extension files.
8. Select **Deploy → New deployment**.
9. Choose **Web app** as the deployment type.
10. Set **Execute as** to **Me**.
11. Set **Who has access** to **Anyone**.
12. Deploy and complete Google's authorization prompt.
13. Copy the Web App URL ending in `/exec`.
14. In the native-host executable directory, copy `google_sheet_status_config.example.json` to `google_sheet_status_config.json`.
15. Put the `/exec` URL in `webAppUrl`.
16. Put the same `SHARED_SECRET` value in `sharedSecret`. Keep `timeoutSeconds: 10`, `maxRetries: 2`, and `retryDelaysMs: [500, 1500]` unchanged.
17. Build `stripe_autofill_native_host.exe` from the project root with the existing .NET Framework compiler:

   ```powershell
   & "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /target:exe /out:stripe_autofill_native_host.exe /reference:System.Net.Http.dll /reference:System.Web.Extensions.dll stripe_autofill_native_host.cs
   ```

18. Fully close and reopen Chrome/GoLogin/Orbita if the native host executable was in use, then reload the unpacked extension in every profile.
19. Run the canary checklist below with one email that exists exactly once in `KHO PLUS`.

`google_sheet_status_config.json` must stay beside `stripe_autofill_native_host.exe`. The native host resolves it with `AppContext.BaseDirectory`. Do not place the endpoint or secret in `background.js`, `popup.js`, `manifest.json`, or `Code.gs`.

## Updating Code.gs

1. Save the changed `Code.gs` in Apps Script.
2. Open **Deploy → Manage deployments**.
3. Edit the existing Web App deployment.
4. Select **New version**, then deploy.
5. Keep the existing `/exec` URL and `SHARED_SECRET` unless intentionally rotating them.
6. If rotating the secret, update both the Script Property and local `google_sheet_status_config.json`, then retry only after both sides match.

For the pre-navigation counter behavior, deploy in this order:

1. Deploy the new `Code.gs` first. It remains compatible with older extension versions.
2. Rebuild and replace `stripe_autofill_native_host.exe`; the new native action is not available in the old executable.
3. Reload extension `v1.0.26` in each profile and reopen the profile's active page.

Older extension versions continue using the legacy behavior and count only after an
email has been read. They therefore do not satisfy the dead-profile-proxy requirement.

`v1.0.26` sends the pre-navigation counter request without blocking the F9 workflow on
its acknowledgement. If that acknowledgement is delayed or lost, the later status
request omits `counterPreincremented`; `Code.gs` then reconciles the same `requestId`
under the counter lock, incrementing only if it was not already recorded. A timed-out
counter POST is not retried by the native host because its side effect is ambiguous.
Explicit `busy`, HTTP 429/5xx, and transport failures retain the existing retry policy.
The popup history records a separate `Done` entry for each confirmed F9 step: I1,
success-card save, ChatGPT Account navigation, email read, Sheet row update, and overall
workflow completion. Counter acknowledgement and status reconciliation share a one-time
notification guard, so the I1 success line is never duplicated.
The same F9 status entries are also delivered to the captured profile tab as isolated,
non-interactive toasts. They remain visible without opening the extension popup, are
limited to four at once, and automatically expire according to status severity.

## Latency and correctness canary

`Code.gs` uses a short global `ScriptLock` only around the read/increment/flush/verify
operation for `I1`. Gmail lookup and the idempotent status write remain outside that
lock, so unrelated profiles are not serialized for the full request. A bounded Script
Property history prevents the native host's retries for the same `requestId` from
incrementing `I1` again. The subsequent `update_google_sheet_status` request carries
`counterPreincremented: true` only after a confirmed counter acknowledgement. If the
acknowledgement is still pending or failed, the flag is false and `Code.gs` reconciles
the same request ID under the lock. The property is created automatically; do not
create or edit it manually.

1. In Apps Script, open **Executions** so the `kho_plus_timing` log entries are visible.
2. Record the current integer in `I1`. Run F9 for one row that is already `Sẵn sàng`.
   Confirm the response is `already_ready`, the row count is unchanged, and `I1`
   increases by exactly one.
3. Run F9 for one controlled row whose status is not ready. Confirm the response is
   `updated`, the exact matched row becomes `Sẵn sàng`, and `I1` increases by one.
4. Run one controlled request whose Gmail does not exist. Confirm the response is
   `email_not_found`, no status cell changes, and `I1` still increases by one. Repeat
   the same check for a duplicated Gmail if a controlled duplicate is available.
5. In one controlled profile, configure an intentionally unreachable profile proxy,
   record `I1`, and trigger F9 once. Confirm `I1` increases by exactly one before the
   workflow reports `navigation_failed` or `email_timeout`; no status row should change.
   Restore the profile proxy after the check.
6. Start with 2 concurrent profiles against controlled unique rows, then test 2
   concurrent requests for the same controlled row, and only then increase to 5 or
   the intended load. If there were `N` distinct F9 triggers, `I1` must increase by
   exactly `N`, every exact row must reach `Sẵn sàng`, and no row may be appended.
   Each timing entry must report `concurrencyMode: counter_locked_status_lock_free`.
7. Compare `totalMs`, `openMs`, `counterLockWaitMs`, `counterReadMs`,
   `counterWriteMs`, `counterFlushMs`, `counterVerifyReadMs`, `headerReadMs`,
   `emailReadMs`, `emailScanMs`,
   `statusReadMs`, `statusWriteMs`, `flushMs`, and `verifyReadMs`. The timing log
   contains no account email or shared secret. A successful F9 produces a counter
   action timing entry and a later status action timing entry. Each first attempt must
   complete in less than the native host's 10-second request budget.
   The extension's service-worker console also records the safe counter acknowledgement
   `code` and `elapsedMs`; it never includes the account email, card, or shared secret.
8. If the exact row, counter delta, response count, or timing is wrong, edit the existing deployment,
   select the previous known-good version, and deploy it again to keep the same URL.

Keep the native-host HTTP timeout and write verification unchanged until these live
phase timings identify another repeatable hotspot.
