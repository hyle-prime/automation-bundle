# Source-only handoff: exact Windows production private-vault wiring

Reviewed source and SHA-256 only, for a subsequent authorized scratch build.
No keys, executable, production receipt, signer, installer, or experimental
external 30 API. App native defaults to disabled until separately authorized
compile-time trust is supplied.

Current Windows scratch IPC already has the reviewed disabled merge
10a9723c89b0daf27af6efa6c6890eb6111c147972f747e3e25df826a5f79968.
Remove only userData:app.getPath("userData"), from options of
startNoiNativeCandidate. Do not alter actual app userData, bridge storage,
the restore call, decrypt callback, app.isPackaged, trusted IPC handlers
or close sequence. Do not copy a wholesale IPC file.
Run node merge-ipc.mjs <scratch-ipc.ts> to preview without writes;
--emit writes stdout. Expected final digest:
f9debff0556c046121847f2de8311cbf70dc999ed2b8d0a5da19abb4fb8a6622.

Use existing verified tools and vendor runtime; no dependency installation
by this handoff. Config phase two binds the exact vault root, production
extension ID and independent installation public SPKI in compiled app trust.
No fixture keys. The signed receipt covers the compiled ASAR; the vault is
separate from program files and from unchanged app data. App packaging
self-test: node side-by-side-build/pack/pack-app.mjs --self-test.
The reviewed packaging path for activated source is --build-activation with
the app-only directory, inventory, helper, Orbita executable and activation
review arguments; it does not install or sign.

Independently gate final physical EXE/ASAR/helper/Orbita hashes, signed
receipt, unchanged logical userData, production private-vault ACL/DPAPI and
exact installation public proof. In only the approved cold Profile 9, verify
the existing load path/runtime ID and fresh authenticated /v1/ready
(installation signature and paired signed epoch). No /v1/start, real proxy
write, provider call, benchmark or other profile launch. Legacy
noi.fetchAndApply remains one candidate; no external rank API.
