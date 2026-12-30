# ChatGPT Login Helper

Dedicated local-only extension for `gologin-ui-automation`.

The student school search types one word at a time, preserving the existing
prefix. After each word it polls the observed suggestion menu and selects the
unique enabled option whose full school name matches the requested school.
It stops typing as soon as that exact option appears, then reads back the selected
school. Similar names, duplicate matches and disabled options are never selected.

Student documents use `DocumentPdfBridge.requestTranscript()` through the separate
`com.local.document_bridge` Native Messaging Host. One request sends the same
six student fields. The bridge may return two files via `complete.files` and indexed
`pdf_chunk.file_index` messages. Only the unique file with `kind: "transcript"`
is assembled and checked for PDF header, byte count and SHA-256. Enrollment
chunks are ignored and are never attached to the form. Each permitted retry
requests a fresh transcript; review waiting and the three-upload limit remain
unchanged. Missing or ambiguous transcript metadata stops
the upload. A disconnect never resends a document request automatically.
If the host closes after every selected chunk has arrived, local PDF integrity
validation finishes before resolving; an incomplete transfer still fails.
The popup and bounded diagnostics retain the PDF phase, finite failure reason
and request_id so host retrieval, form transfer and uncertain Submit are distinct.

Install this folder in GoLogin's extension/default-profile workflow:

```text
C:\Users\HuyHaySuy\Downloads\gologin-ui-automation\extensions\chatgpt-login-helper
```

Safety notes:

- Runs only on `https://chatgpt.com/*` and `https://auth.openai.com/*`.
- Reads only the `gla_job` nonce and `gla_port` bridge port from the URL query or hash.
- Keeps the nonce in the URL hash and extension-only storage only while a login or bounded manual-reopen recovery is active.
- Connects to the local bridge on `127.0.0.1:38476` by default, or the `gla_port` supplied by the profile startup URL.
- If browser HTTP to localhost is blocked by the profile proxy, the service worker falls back to the dedicated native host `com.gla_chatgpt_login_bridge`.
- The manifest includes a stable public key so the helper extension ID is `mkgohmbhiedjbkcaakpmfkpoffonapeb`; this ID must be allowed in the native host manifest.
- Editable text fields use tab-targeted browser input; native/accessible buttons use keyboard activation. The helper temporarily attaches `chrome.debugger` to its own top-level automation tab, then detaches in `finally`. It does not move the OS cursor, click coordinates, or bring a window forward for these actions.
- Login fills each field without a typing or settle pause, retaining an event-loop yield and readback for controlled inputs. GPM DOM login clicks ready controls without the former 100/750 ms pauses; readiness/state waits wake on page changes. Registration pacing is unchanged. Independent windows keep separate input queues, and an uncertain browser dispatch is never replayed as a DOM click.
- The native relay keeps separate persistent FIFO channels for control, native window actions, and screenshots. A timed-out or disconnected request is never replayed; later unsent requests reconnect on a fresh port. Global click ownership remains serialized. Password transitions are observed immediately; one native focus recovery is requested only if the password page remains stalled, without blocking the next state.
- The `debugger` permission can display Chrome's debugging notice. Opening DevTools or canceling debugging can interrupt an operation; such interruptions are reported rather than hidden by a second dispatch.
- `GLA_TRUSTED_INPUT_V1` logs contain action/event counts and phase timings, not input text or key values. Framework-generated events can still be untrusted; the helper does not patch or spoof `isTrusted`.
- If a payment, security, CAPTCHA, email/phone verification, passkey, or other human decision appears after Claim, the helper stops and reports manual action required.
- Does not read cookies, localStorage, sessionStorage, bearer tokens, or authorization headers.
- Does not store credentials in extension storage.
- A manual-action result keeps credentials only in the Electron main-process memory for up to 12 minutes so a user-initiated profile reopen can retry; success, expiry, or app exit clears them.
- Requests a one-time TOTP code only when the TOTP field is visible.
