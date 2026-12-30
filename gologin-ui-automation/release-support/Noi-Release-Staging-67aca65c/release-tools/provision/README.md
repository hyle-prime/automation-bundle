# Provision one installation identity (release source, not an installer)

Do not run this on production as part of building the release. There is no CLI,
startup hook, renderer IPC, registry action, or development-mode fallback.

After a separate authorization for the target Windows account, a trusted,
explicit provisioning action in the **packaged Electron main process**, after
`await app.whenReady()`, may call:

```js
const { provisionNoiNativeInstallation } = require('./provision.cjs');
const { publicSpki, fingerprintSha256 } =
  await provisionNoiNativeInstallation({ authorized: true, systemPowerShellSha256: reviewedSystemPowerShellSha256 });
// Use these PUBLIC values in a trusted release/configuration transfer.
// They do not contain or export the private key.
```

The application chooses the path via its current `app.getPath('userData')`.
The module checks a fixed local drive, canonical non-reparse paths, trusted
owners, and conservative Windows DACL rules. Unsupported ACL/reparse states or
unsupported hard-link publication fail closed. It never edits an ACL. Windows
PowerShell verifies metadata only and receives literal paths as data. The direct packaged installer passes an independently reviewed exact System32 PowerShell SHA-256; no environment-derived executable can provide the ACL result.

The gateway-compatible file is `noi-native-identity-v1/private.dpapi` below
`userData`. Plaintext exists only in process memory while creating P-256
PKCS#8 and calling Electron `safeStorage.encryptString()`. Only DPAPI
ciphertext is written. The file is published by atomic create-only hard link,
never rename-overwrite. Existing key files, including invalid ones, are not
modified. No GoLogin/Orbita storage or manual pairing vault is read.

Independently match the public SHA-256 fingerprint when transferring the public
SPKI to both pinned builds. Do not learn the pin from the network or from a
native reply. DPAPI does not protect against a hostile process already
controlling the same Windows user. Rotation is not wired: provision a new
explicitly versioned identity alongside the old key in a coordinated release,
update and verify both pins, and retire the previous identity only as a
separately approved operation. Never delete the old key just to retry setup.

Offline validation: `node --test provision.test.cjs` uses a fake authenticated
cipher and temporary files, including parallel no-overwrite and signature
checks. It does not prove Windows ACL behavior, NTFS publication, Electron
main-process behavior, or DPAPI. Validate these in an authorized isolated
Windows setup before any real provisioning.

## Separately approved, one-shot Windows sidecar template (not deployment)

`provision-main.cjs` is a separate Electron main, deliberately disabled by a
null compile-time release public pin. It is NOT an action to add to the normal
app startup, an IPC binding, or a CLI that can be pointed at arbitrary paths.
See the policy/stub tests in `guarded-provision.test.cjs`. Later, after explicit
approval for the specific Windows account and user-data location:

1. Have an independent operator verify the Windows account (`DOMAIN\User`
   and protected token SID), actual existing default roaming userData path
   for `gologin-ui-automation`, clean metadata (never application settings),
   protected directory ownership / ACLs, and exact system PowerShell hash.
   No alternate Windows account, elevation for DPAPI, automatic initialization,
   registry action, or expectation of an existing installer is authorized by
   this template.
2. Create a separate ASAR-fused + reviewed Authenticode Windows package, with
   the *same* app `name` and no distinct `productName`, `main` set to
   `provision-main.cjs`, and physical executable name
   `NoiIdentityProvision.exe`, not the actual GoLogin automation executable.
   Include only these 3 CJS sources. Insert only the independently verified
   **public** approval signer SPKI in the isolated source. Keep it separate
   from actual app files and actual userData. Prepare already existing,
   protected and canonical directories `provision-runtime/{session,logs,crash}`
   beside the sidecar. No userData path override. Validate on an isolated
   Windows account first, watching filesystem changes from process creation to
   exit; the three redirected runtime paths alone do not prove Electron will
   never touch the normal app directory. This wrapper does not implement
   Authenticode validation itself or attest Windows power/ACL behavior.
3. After the exact final PE and ASAR hashes and location are verified, an
   authorized offline signer creates detached
   `resources/noi-provision-consent.json`. This is **not** the ultimate native
   activation receipt (that later app already needs the public identity being
   generated). Canonical UTF-8 JSON has outer keys exactly `v:1`, `body`
   (base64url without padding), `signature` (exact 128 lowercase hex chars).
   Its body canonical insertion order is `v:1, approvalId, notBefore,
   expiresAt, sid, windowsName, userData, exe, exeSha256, asarSha256,
   systemPowerShellSha256, challengeSha256`. `approvalId` is random 16 bytes
   hex. Time bounds are Unix milliseconds with an interval at most 30 minutes.
   The challenge is separately communicated random 16 bytes lowercase hex;
   `challengeSha256` hashes those 32 ASCII characters, not the decoded bytes.
   Sign `noi-provision-consent-v1` followed by NUL and the exact body bytes,
   using P-256/SHA-256 IEEE-P1363. This repository intentionally has no real
   approval signer, tokens or active package.
4. Only the approved operator, under the intended regular account with the
   actual app closed, may start that exact sidecar executable with the one
   approved argument `--confirm-noi=<operator challenge>`. The app validates
   path, account, matching approval, protected files, EXE and ASAR; the local
   OS dialog names the exact account/location and defaults to Cancel. Only
   confirm if both independently match the operator's intent. The challenge
   is non-secret and may be visible locally: local possession never substitutes
   for a valid signed consent, account validation, and affirmative confirmation.
   Immediately after confirmation the same authorization and artifact checks
   repeat. Existing identity or any ambiguous result is a stop, never overwrite
   or retry as elevated. The main uses no browser window, proxy, registry or
   GoLogin settings. It returns only the public key + fingerprint in a modal;
   independently transfer/verify those public values for Phase 2. If interrupted
   after creation before seeing the public values, do not delete the identity;
   separately review a narrowly scoped authorized recovery workflow.

Without these conditions and the Windows isolated test, do not package an
operational wrapper or launch it on the normal account. Wrong owner/ACL or
unknown OS inspector leaves manual proxy behavior as-is; this wrapper never
modifies ACLs. DPAPI does not defend against an attacker already running as
the account.

### Offline sidecar compiler

From the reviewed tool directory, use the adjacent locked tooling and cached
official Electron Windows x64 runtime. No C# compiler is needed for this
standalone Electron sidecar. The native helper is a different release step.

    node --test provision.test.cjs guarded-provision.test.cjs
    node pack-provision.mjs --smoke
    node pack-provision.mjs --build <canonical-absolute-approval-public.json>

The last input contains only canonical compact JSON
`{"approvalSpki":"<unpadded P-256 public DER SPKI in base64url>"}` (optional
trailing LF). Never export the private authority key or put it in this record.
The packer does not accept app/Windows path or launch arguments. It creates
exclusive scratch under `ProvisionPack-*`, leaves all previous output alone,
checks the reviewed CJS digests, PE integrity, fuses and exact ASAR contents,
and emits `UNSIGNED-BUILD-REPORT.json`. The GUI executable name is
`NoiIdentityProvision.exe`; the logical app name stays `gologin-ui-automation`.
Do not use an unsigned draft digest after any signing, rename that violates
consent, or replacement. After the Windows isolation gate, reassess exact
physical PE/ASAR hashes and authorized account before issuing detached consent.
