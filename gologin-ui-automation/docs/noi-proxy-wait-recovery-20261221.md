# Nối proxy confirmation recovery

## Changes

- Helper v0.1.206 uses the same build identifier in the content script, bootstrap worker and Operator bridge.
- Both bootstrap pages release a missing extension reply after a bounded wait and retry observation using the same document identity.
- Bootstrap confirmation expires after 180 seconds. Operator then revokes the attempt, stops polling and uses the existing profile cleanup path.
- A late APPLIED observation cannot start connectivity checks or login after the deadline.
- Initial bridge observation is limited to 15 seconds. Pending observations retain bootstrap diagnostics.

## Verification

- TypeScript checking passed.
- Production UI build passed.
- 675 tests passed across 49 related test files.
- Three additional trial suites could not load their fixtures from an external noi-helper-integration-trial directory. They were excluded from the successful run and were not counted as passing.
- All 51 helper files were copied to and hash-verified in 114 existing installation directories.
- Operator was restarted normally after confirming that no Chrome or Orbita browser processes were running.

## Remaining verification

A successful live account login has not been observed during this verification. The page, worker and bridge integration tests simulate native proxy responses.

## Local evidence

- tmp/proxy-wait-final-regression.log
- tmp/proxy-wait-build.log
- tmp/proxy-wait-deployment.json
- tmp/proxy-wait-ui-restart.json
- tmp/proxy-wait-fix-backup
