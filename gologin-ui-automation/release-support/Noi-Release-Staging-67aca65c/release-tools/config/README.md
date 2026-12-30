# Compile-time public trust data (review only)

This tool emits public source fragments to stdout. It does not create or
load a private key, sign a receipt, discover or hash an installed file, write
production source, or touch Windows, registry, or browser configuration. The
ordinary build remains unprovisioned; printed source is not installation
authorization. No fictitious installation-ready build is provided.

## Phase 1: reviewed four paths and offline release key

Use exact JSON keys `spki, releaseId, extensionId, fixedPaths`, with exact
nested keys `browserPath, appPath, helperPath, asarPath`. Supply the **public**
release-signing P-256 SPKI (91 bytes DER, unpadded base64url), a unique
ASCII release ID, and the exact Nối ID `elnmieemjggoaagamjielppdhnobgcob`.
Do not enter an origin URL or a path using variables, UNC/NT device prefixes,
short names, relative components, streams, or case aliases for the same files.

The reviewed browser path ends in
`\.gologin\browser\orbita-browser-156\chrome.exe`. The app must be the
packaged executable, not generic Electron. Helper and ASAR are respectively
`resources\noi-native\NoiNativeHost.exe` and `resources\app.asar`
under the packaged app executable folder. The receipt
`noi-native-pins.json` is beside the helper; the native host manifest and
receipt itself are not among the four signed paths.

```text
node configure.mjs audit phase1.json
node configure.mjs helper phase1.json
```

Record `phase1Sha256` from audit output. In the reviewed **isolated source
copy only**, integrate the C# public constants and check that the exact compiled
helper Origin matches the phase 1 extension ID (including for fixtures).
Compile and sign the helper. Hash its final, exact bytes using the approved
release process. The helper fragment intentionally does not include its own
hash or the installation key, avoiding a hash cycle.

## Phase 2: final helper hash, system inspector pin and public admission key

Use exact JSON keys `phase1Sha256, installedHelperSha256, installationSpki,
systemPowerShellSha256`. The three digests are lowercase hex SHA-256. The
admission SPKI is a **different**
P-256 public key; it cannot be the release key. No DPAPI file or private key
belongs in the inputs. Use separate authorized provisioning and review the
public fingerprint before transferring the pin.

Obtain the `systemPowerShellSha256` from independent review of the actual
local Windows executable `C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`.
Never download or substitute an executable for this pin, nor select a path via
the environment. The packaged app must check the exact installed path and pin
before using the ACL inspector. A Windows update can legitimately change the
hash; on mismatch automatic enrollment looks unavailable and manual pairing
remains the fallback until the new binary and pin are reviewed and released.
The pin is emitted only in the app trust fragment, not in C# or the browser.

```text
node configure.mjs app phase1.json phase2.json
node configure.mjs browser phase1.json phase2.json
```

The app fragment exports `PACKAGED_RELEASE_TRUST`; the browser fragment is
the single public `installationSpki` declaration. Review and insert manually
in the intended exact isolated source copy, then package, fuse, and sign
through the authorized release process. No edits are applied by this tool.
Only after hashing the final files should a separate, trusted offline release
signer emit the external receipt. Read `../integrity/README.md` for the
signed receipt ABI and required runtime validation. Lexical path validation is
not a substitute for Windows filesystem, owner, signer, and ACL validation.

For disposable test fixtures only, prefix the CLI command arguments with
`--fixture`, use a `fixture-` release ID and a **different** extension ID.
Neither fixture config nor the static public points in the tests are release
trust anchors. Flagged fixture mode never accepts the production ID. To run
synthetic validation: `node --test configure.test.mjs`.
