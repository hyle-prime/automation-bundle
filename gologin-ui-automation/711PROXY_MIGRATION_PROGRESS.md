# 711Proxy migration progress

## Status
IN_PROGRESS. No Git repository. Snapshot: .audit-snapshots\711proxy-20261227-023008.

Existing source already includes src/core/sevenElevenProxyService.ts, its tests, settings code and provider selection in src/desktop/ipc.ts. Do not assume that this means end-to-end support works.

No product source file changes were retained in this turn. A tentative bridge change was reviewed and reverted to the snapshot for these two files only, because transmitting authenticated session credentials before the extension supports authenticated apply could expose the password to previously paired clients or cause an unauthenticated route to appear successful. Earlier source changes were preserved.

## Verification
- npx tsx --test src/desktop/noiLatencyBridge.test.ts src/core/sevenElevenProxyService.test.ts src/desktop/sevenElevenSettings.test.ts: baseline 24 PASS, 0 FAIL, 0 SKIP.
- npm run typecheck: PASS.
- No real 711Proxy calls, profile updates, build or release performed.

## Verified gaps
- src/desktop/noiLatencyBridge.ts safeWinner only accepts an IPv4 winner and at most 30 total probes. The existing 711 service returns a hostname, authenticated session, HTTP protocol and up to 90 total probes. The bridge cannot deliver this result today.
- extensions/Noi-Proxy-1.2.0/Noi/rank-local.js poll also accepts only IPv4, original requested protocol and 30 total probes. worker.js applies endpoints without proxy auth, and model.js explicitly rejects embedded credentials. Changing the bridge alone is unsafe.
- worker.js prepareFetch / noi.fetchAndApply continues to call Cliproxy.fetchList directly. Investigate actual caller protocol, dispatch, response deadlines and permissions before routing through asynchronous paid ranking.
- The bridge cutoff is 75 seconds. Three rounds of 30 probes at six workers may exceed that, so the complete change needs a bounded deadline compatible with the retry budget and client lifetime.
- Existing 711 selection probes in HTTP mode. Real 711 HTTP compatibility with this account has not been verified. Current browser SOCKS5 authenticated-proxy behavior is unverified.
- Existing curl probe passes --proxy-user on its process command line. Avoid exposing credentials in logs and investigate OS process inspection exposure before shipping.
- Persist the winning province only after confirmed application of the exact authenticated session. Provide a read-only query only to authorized extensions, without disclosing credentials. Provider-requested geography is not independent verification of the actual IP location.

## NEXT_EXACT_ACTION
Read the actual callers of noi.fetchAndApply and their response deadlines, then design an authenticated, cancellation-safe request and completion protocol spanning src/desktop/noiLatencyBridge.ts and extensions/Noi-Proxy-1.2.0/Noi/{rank-local.js,worker.js,manifest.json}. Preserve the current control and pairing invariants, protect credentials in transit and storage, add fake-provider integration tests covering rollback, service-worker/browser restart and duplicate requests. Only then connect the existing rankSevenEleven implementation and change the deadline. Run the full relevant suite, typecheck, syntax checks and review the overall diff.

## Update — candidate discovered
The prior statements above referring to rank-local.js and worker.js under extensions/Noi-Proxy-1.2.0 describe that legacy tree only. The more relevant pre-existing candidate is work/proxy711-20261227-021224/noi-candidate/Noi, which includes native bridge, noi.dual protocol, proxy-context.js, 711 auth and a location query. It is not established that this candidate is installed or deployed. Review it before editing the legacy tree or asserting that authentication support is absent everywhere.

The actual trusted clients are extensions/chatgpt-login-helper/noi-proxy-worker-api.js and C:/New_folder/Code/python/Uzebekistan/noi-proxy-worker-api.js. Their v2 noi.dual session/start/status responses have strict schemas, fixed IPv4, original protocol and tested<=30 validation. Their send timeout is 6 seconds, with a separate status protocol. Candidate noi-dual.js responds asynchronously via that protocol. Both clients require coordinated changes without losing their durable deduplication and acceptance semantics.

## Retained change in this turn
- work/proxy711-20261227-021224/noi-candidate/Noi/rank-local.js validWinner permits up to 90 cumulative tests only for 711. Cliproxy remains limited to 30.
- Added work/proxy711-20261227-021224/noi-candidate/rank-winner.test.cjs with synthetic test data. It extracts the actual validator and mocks proxy-context winnerValid, so it is a focused unit test, not an end-to-end test.
- Candidate source snapshot before this change is under .audit-snapshots/711proxy-20261227-023008/work/proxy711-20261227-021224/noi-candidate/Noi/rank-local.js. Diff reviewed.
- Focused test 1 PASS, 0 FAIL, 0 SKIP. node --check on rank-local.js PASS.

## Current next exact action
Audit candidate proxy-context.js authentication and session lifecycle, rank-local.js/native transport, noi-dual.js strict output contract, and Operator src/desktop/noiLatencyBridge.ts safeWinner together. Coordinate support for authenticated hostname results, cumulative counts up to 90 and location metadata with both client validators and test exact session application, authorized access, cancellation, duplicates, recovery and crash boundaries. The 75-second Operator deadline must be reconciled with 90 probes. Do not release the candidate until full offline integration tests, diff review and real environment compatibility verification are complete.

## Update — bridge fix retained
src/desktop/noiLatencyBridge.ts safeWinner now validates the 711 result against the exact gateway hard-coded by the existing candidate, allows up to 90 cumulative probes, and delivers the exact measured username/password plus Thai province to the paired Nối peer. It rejects arbitrary gateways and malformed credential strings. Its cutoff was raised to 180 seconds to accommodate three rounds. This changes the confidential data in the signed status payload, so review the paired-peer authorization and transport assumptions carefully. The signed HTTP loopback payload is authenticated, not encrypted. Do not claim encryption or confidentiality against a local party able to inspect that transport or process memory. Curl command-line exposure is also unresolved. The bridge change supersedes the earlier statement that no product source changes were retained.

Added synthetic positive and negative tests in src/desktop/noiLatencyBridge.test.ts. Focused combined run: 25 PASS, 0 FAIL, 0 SKIP, plus candidate validator test: 1 PASS, 0 FAIL, 0 SKIP. npm run typecheck PASS. node --check candidate rank-local.js PASS. Snapshot-based diff reviewed for bridge, bridge tests and candidate validator. No end-to-end, restart, actual 711 or real profile test has passed in this turn.

Pending: both login helper and Uzbekistan client validators and their noi-status/view.js still reject 711 hostname, changed HTTP scheme, extra provider metadata and tested>30. They must be updated and tested without weakening existing exact-shape and receipt protections. The candidate is under work/ and deployment path is unconfirmed. Do not build/deploy or mark migration complete.

## Final safety correction
The immediately preceding "bridge fix retained" update has been superseded. Both src/desktop/noiLatencyBridge.ts and its test were restored byte-for-byte from the turn's snapshot. The candidate-only count fix and candidate test remain. Reason: extending an existing paired protocol to release long-lived provider credentials over authenticated but unencrypted HTTP, before all consumers and confidentiality guarantees are verified, would introduce an unreviewed secret exposure. The earlier 25-test result included a tentative bridge test that is no longer present. The pre-change baseline was 24 PASS and the retained candidate test is 1 PASS. Typecheck PASS was run with the tentative bridge change, and baseline typecheck also passed before the change.
