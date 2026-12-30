# Exact Nối in-place promotion (planning tool only)

The operator must use the observed GoLogin shared extension load path
`C:\Users\HuyHaySuy\.gologin\extensions\user-extensions\celrkbkzcefwwhvtcbqyhcbhruoquimg`
and the separately UI-observed extension runtime ID
`elnmieemjggoaagamjielppdhnobgcob`. The directory leaf is **not** the extension ID.
Do not rename or repoint the directory, reimport Nối, insert a manifest key,
change directory ACLs or touch other profile/app data. Approval covers these
code files, not a broader trust in the writable GoLogin directory against other
programs running under the same Windows account.

1. Check that the selected profile's extension Details displays the same
   runtime ID and path. Before publication, verify app/native readiness in
   their own separate gates; power on no rank or provider jobs. If other running
   Orbita/GoLogin contexts could reload the shared resources, pause this
   promotion until the operator confirms the extension files are quiescent;
   do not stop/reload other profiles on your own.
2. Preflight **each ancestor directory and all 15 literal code files** in the
   allowlist using `Get-Item -LiteralPath -Force` and reject Windows
   `FileAttributes.ReparsePoint`, non-local/redirected paths, nonordinary files,
   hard links (link count ≠ 1), and >512 KiB. Inspect no unrelated files.
   Copy only the allowlisted names from that exact source into a fresh,
   protected local scratch snapshot. Keep the installation public SPKI exported
   by the approved app-local provisioner as one base64url line in a separate
   scratch file. Never copy the DPAPI key. Independently compare its public
   SHA-256 to the provisioner's receipt, rather than trusting a file supplied
   by the same source being verified.
3. Run `node plan.mjs <reviewed-stage-dir> <scratch-snapshot-dir> <public-pin.txt>
   <fresh-output-dir> <exact-observed-load-path> <exact-observed-id>` on scratch
   only, with absolute canonical paths. A release file hash or exact legacy
   snapshot hash mismatch is a blocker: report the named file, compare and
   review; don't relax the allowlist on the fly. The script intentionally
   can't establish active runtime ID, Windows-only reparse details, ACLs,
   hard-link semantics or a quiescent browser; those are operator gates.
4. The scratch output contains `promote/`, `backup/` and `promotion.json`
   for exactly rank-local.js, rank-popup.js, worker.js, manifest.json.
   Compare all 15 live code hashes (ordinary check again) and all staged
   post/backup hashes immediately before any write. Record existing per-file
   security descriptors for comparison; no policy or ACL edits.
5. To promote, prepare each reviewed payload on the same NTFS volume in
   protected scratch. Recheck each destination's source hash immediately
   before writing; publish using atomic Windows `[IO.File]::Replace(source,
   destination, backupFile, false)` with unique same-volume paths, no
   metadata-error suppression or force-copy fallback. Use exactly receipt order:
   rank-local.js, rank-popup.js, worker.js, manifest.json last. Verify code
   and security descriptor after each file. If any check fails, stop and
   perform guarded rollback; do not launch a partially changed extension.
   Do not replace the directory or mutate GoLogin metadata.
6. Roll back with Orbita extension accesses quiescent, same path and
   file/reparse/ACL guards. In reverse order restore only touched files whose
   current hash equals exact `after` (exact `before` already clean); unexpected
   bytes are a conflict, do not overwrite. Verify restored bytes against the
   before hashes, all unchanged files against their fingerprints and the
   folder identity/ACL as before. Keep backup until successful verification.
7. Reload **only Profile 9** when that probe is authorized. Confirm the
   runtime ID and one ready-only native handshake, with no rank/start/status
   job or real proxy write. If native permission is prompted, leave Chrome's
   normal UI intact; do not change any other profile. No external 30 API:
   `noi.switch` and `noi.fetchAndApply` (one proxy) are preserved. The shared
   path means other profiles may receive the update on their own later reload;
   it does not require us to start them.

All write outputs of plan.mjs are isolated scratch. This tool is not an
installer and does not run Orbita, change registry/ACLs or call a provider.
