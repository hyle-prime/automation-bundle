'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE_PATH = path.resolve(__dirname, '..', 'apps-script', 'Code.gs');

function createContext(options = {}) {
  let spreadsheetOpenCount = 0;
  let lockTryCount = 0;
  let lockReleaseCount = 0;
  const timingLogs = [];
  const scriptProperties = new Map(Object.entries({
    SHARED_SECRET: options.sharedSecret || 'expected-secret',
    ...(options.scriptProperties || {})
  }));
  const context = vm.createContext({
    console: {
      log(value) { timingLogs.push(String(value)); },
      error: console.error,
      warn: console.warn
    },
    PropertiesService: {
      getScriptProperties() {
        return {
          getProperty(key) {
            return scriptProperties.has(key) ? scriptProperties.get(key) : null;
          },
          setProperty(key, value) {
            scriptProperties.set(key, String(value));
            return this;
          }
        };
      }
    },
    SpreadsheetApp: {
      openById(spreadsheetId) {
        spreadsheetOpenCount += 1;
        if (options.spreadsheet) {
          assert.equal(spreadsheetId, '1ZTVHjX_a75BuYgLQ0dN2ASCBonQezBWV_ajFt3JPQgo');
          return options.spreadsheet;
        }
        throw new Error('must not open during invalid-secret test');
      },
      flush() { options.onFlush?.(); }
    },
    LockService: {
      getScriptLock() {
        return {
          tryLock(timeoutMs) {
            lockTryCount += 1;
            assert.equal(timeoutMs, 4000);
            options.onTryLock?.(timeoutMs);
            return options.lockAvailable !== false;
          },
          releaseLock() {
            lockReleaseCount += 1;
            options.onReleaseLock?.();
          }
        };
      }
    },
    ContentService: {
      MimeType: { JSON: 'application/json' },
      createTextOutput(text) {
        return {
          text,
          setMimeType() { return this; }
        };
      }
    }
  });
  new vm.Script(fs.readFileSync(SOURCE_PATH, 'utf8'), {
    filename: SOURCE_PATH
  }).runInContext(context);
  return {
    context,
    getSpreadsheetOpenCount: () => spreadsheetOpenCount,
    getTimingLogs: () => timingLogs.slice(),
    getLockTryCount: () => lockTryCount,
    getLockReleaseCount: () => lockReleaseCount,
    getScriptProperty: (key) => scriptProperties.get(key)
  };
}

function evaluate(context, expression) {
  return vm.runInContext(expression, context);
}

function createSheetFixture(options = {}) {
  const headers = options.headers || ['ID', 'Gmail', 'Trạng Thái'];
  const emails = options.emails || [];
  const statuses = (options.statuses || emails.map(() => 'Đang xử lý')).slice();
  let writes = 0;
  let counterWrites = 0;
  let counterValue = Object.prototype.hasOwnProperty.call(options, 'counterValue')
    ? options.counterValue
    : 0;
  const counterFormula = options.counterFormula || '';

  const sheet = {
    getLastColumn() { return headers.length; },
    getLastRow() { return Math.max(1, emails.length + 1); },
    getRange(row, column, rowCount, columnCount) {
      if (row === 'I1' && column === undefined) {
        return {
          getFormula() { return counterFormula; },
          getValue() { return counterValue; },
          setValue(value) {
            counterWrites += 1;
            counterValue = value;
            options.onCounterSet?.(value);
          }
        };
      }
      if (row === 1 && column === 1 && rowCount === 1 && columnCount === headers.length) {
        return { getDisplayValues() { return [headers.slice()]; } };
      }
      if (row === 2 && column === 2 && rowCount === emails.length && columnCount === 1) {
        return { getDisplayValues() { return emails.map((email) => [email]); } };
      }
      if (row >= 2 && column === 3 && rowCount === undefined && columnCount === undefined) {
        const index = row - 2;
        return {
          getDisplayValue() { return statuses[index]; },
          setValue(value) {
            writes += 1;
            statuses[index] = value;
          }
        };
      }
      throw new Error(`Unexpected range ${row},${column},${rowCount},${columnCount}`);
    }
  };

  return {
    spreadsheet: {
      getSheetByName(name) {
        assert.equal(name, 'KHO PLUS');
        return sheet;
      }
    },
    getWrites: () => writes,
    getStatuses: () => statuses.slice(),
    getCounterWrites: () => counterWrites,
    getCounterValue: () => counterValue
  };
}

function makeRequestEvent(
  email,
  requestId = 'f9-20260810T153500Z-perftest',
  options = {}
) {
  return {
    postData: {
      contents: JSON.stringify({
        schemaVersion: 1,
        action: 'update_google_sheet_status',
        requestId,
        email,
        ...(options.counterPreincremented === true ? { counterPreincremented: true } : {}),
        secret: 'expected-secret'
      })
    }
  };
}

function makeCounterRequestEvent(requestId = 'f9-20260810T153500Z-perftest') {
  return {
    postData: {
      contents: JSON.stringify({
        schemaVersion: 1,
        action: 'increment_google_sheet_counter',
        requestId,
        secret: 'expected-secret'
      })
    }
  };
}

function main() {
  const {
    context,
    getSpreadsheetOpenCount,
    getLockTryCount
  } = createContext();
  assert.equal(evaluate(context, 'normalizeEmail_(" ABC@GMAIL.COM ")'), 'abc@gmail.com');
  assert.equal(evaluate(context, 'normalizeHeader_(" Trạng Thái ")'), 'trạng thái');

  const columns = JSON.parse(evaluate(
    context,
    'JSON.stringify(findHeaderColumns_(["ID", " Gmail ", "Trạng Thái"]))'
  ));
  assert.deepEqual(columns, { emailColumn: 2, statusColumn: 3 });
  assert.equal(evaluate(
    context,
    '(() => { try { findHeaderColumns_(["Gmail", "gmail", "Trạng Thái"]); return ""; } catch (error) { return error.code; } })()'
  ), 'duplicate_header');
  assert.equal(evaluate(
    context,
    '(() => { try { findHeaderColumns_(["Gmail"]); return ""; } catch (error) { return error.code; } })()'
  ), 'header_not_found');

  const matches = JSON.parse(evaluate(
    context,
    'JSON.stringify(findMatchingRows_([[" ABC@GMAIL.COM "], ["abc+tag@gmail.com"], ["abc@gmail.com"]], "abc@gmail.com", 2))'
  ));
  assert.deepEqual(matches, [2, 4]);

  const alreadyReady = JSON.parse(evaluate(
    context,
    'JSON.stringify((() => { let writes = 0; const cell = { getDisplayValue() { return "Sẵn sàng"; }, setValue() { writes += 1; } }; const result = updateReadyStatus_({ getRange() { return cell; } }, 8, 3); return { result, writes }; })())'
  ));
  assert.equal(alreadyReady.result.code, 'already_ready');
  assert.equal(alreadyReady.writes, 0);

  const updated = JSON.parse(evaluate(
    context,
    'JSON.stringify((() => { let writes = 0; let value = "Đang xử lý"; const cell = { getDisplayValue() { return value; }, setValue(next) { writes += 1; value = next; } }; const result = updateReadyStatus_({ getRange() { return cell; } }, 8, 3); return { result, writes }; })())'
  ));
  assert.equal(updated.result.code, 'updated');
  assert.equal(updated.result.currentStatus, 'Sẵn sàng');
  assert.equal(updated.writes, 1);

  const invalidSecretEvent = JSON.stringify({
    postData: {
      contents: JSON.stringify({
        schemaVersion: 1,
        action: 'update_google_sheet_status',
        requestId: 'f9-20260716T191455Z-8f42d7',
        email: 'abc@gmail.com',
        secret: 'wrong-secret'
      })
    }
  });
  const response = JSON.parse(evaluate(
    context,
    `doPost(${invalidSecretEvent}).text`
  ));
  assert.equal(response.code, 'invalid_secret');
  assert.equal(getSpreadsheetOpenCount(), 0);
  assert.equal(getLockTryCount(), 0);

  let pretriggerFlushes = 0;
  const pretriggerFixture = createSheetFixture({
    emails: ['target@example.test'],
    statuses: ['Đang xử lý'],
    counterValue: 4
  });
  const pretriggerHarness = createContext({
    spreadsheet: pretriggerFixture.spreadsheet,
    onFlush() { pretriggerFlushes += 1; }
  });
  const pretriggerRequestId = 'f9-20260810T153459Z-pretrigger';
  const counterResponse = JSON.parse(pretriggerHarness.context.doPost(
    makeCounterRequestEvent(pretriggerRequestId)
  ).text);
  const reconciledStatusResponse = JSON.parse(pretriggerHarness.context.doPost(
    makeRequestEvent('target@example.test', pretriggerRequestId)
  ).text);
  const preincrementedStatusResponse = JSON.parse(pretriggerHarness.context.doPost(
    makeRequestEvent('target@example.test', pretriggerRequestId, {
      counterPreincremented: true
    })
  ).text);
  const counterRetryResponse = JSON.parse(pretriggerHarness.context.doPost(
    makeCounterRequestEvent(pretriggerRequestId)
  ).text);
  assert.equal(counterResponse.code, 'counter_incremented');
  assert.equal(counterResponse.ok, true);
  assert.equal(counterResponse.counterValue, 5);
  assert.equal(counterResponse.counterIncremented, true);
  assert.equal(reconciledStatusResponse.code, 'updated');
  assert.equal(reconciledStatusResponse.row, 2);
  assert.equal(reconciledStatusResponse.counterValue, 5);
  assert.equal(reconciledStatusResponse.counterIncremented, false);
  assert.equal(reconciledStatusResponse.counterDeduplicated, true);
  assert.equal(preincrementedStatusResponse.code, 'already_ready');
  assert.equal(preincrementedStatusResponse.counterValue, undefined);
  assert.equal(counterRetryResponse.code, 'counter_already_counted');
  assert.equal(counterRetryResponse.counterValue, 5);
  assert.equal(counterRetryResponse.counterIncremented, false);
  assert.equal(counterRetryResponse.counterDeduplicated, true);
  assert.equal(pretriggerFixture.getCounterValue(), 5);
  assert.equal(pretriggerFixture.getCounterWrites(), 1);
  assert.equal(pretriggerFixture.getWrites(), 1);
  assert.equal(pretriggerHarness.getLockTryCount(), 3);
  assert.equal(pretriggerHarness.getLockReleaseCount(), 3);
  assert.equal(pretriggerFlushes, 2);
  const pretriggerTimings = pretriggerHarness.getTimingLogs().map((entry) => JSON.parse(entry));
  assert.deepEqual(
    pretriggerTimings.map((entry) => entry.action),
    [
      'increment_google_sheet_counter',
      'update_google_sheet_status',
      'update_google_sheet_status',
      'increment_google_sheet_counter'
    ]
  );
  assert.equal(pretriggerTimings[1].counterPreincremented, false);
  assert.equal(pretriggerTimings[1].counterDeduplicated, true);
  assert.equal(pretriggerTimings[2].counterPreincremented, true);
  assert.equal(pretriggerTimings[2].counterIncremented, false);

  let flushes = 0;
  const successFixture = createSheetFixture({
    emails: ['other@example.test', ' TARGET@EXAMPLE.TEST '],
    statuses: ['Sẵn sàng', 'Đang xử lý'],
    counterValue: 10
  });
  const successHarness = createContext({
    spreadsheet: successFixture.spreadsheet,
    onFlush() { flushes += 1; }
  });
  const successEvent = makeRequestEvent('target@example.test');
  const firstUpdate = JSON.parse(successHarness.context.doPost(successEvent).text);
  const secondUpdate = JSON.parse(successHarness.context.doPost(successEvent).text);
  const thirdUpdate = JSON.parse(successHarness.context.doPost(makeRequestEvent(
    'target@example.test',
    'f9-20260810T153501Z-new-trigger'
  )).text);
  assert.equal(firstUpdate.code, 'updated');
  assert.equal(firstUpdate.row, 3);
  assert.equal(firstUpdate.currentStatus, 'Sẵn sàng');
  assert.equal(firstUpdate.counterCell, 'I1');
  assert.equal(firstUpdate.counterValue, 11);
  assert.equal(firstUpdate.counterIncremented, true);
  assert.equal(firstUpdate.counterDeduplicated, false);
  assert.equal(secondUpdate.code, 'already_ready');
  assert.equal(secondUpdate.counterValue, 11);
  assert.equal(secondUpdate.counterIncremented, false);
  assert.equal(secondUpdate.counterDeduplicated, true);
  assert.equal(thirdUpdate.code, 'already_ready');
  assert.equal(thirdUpdate.counterValue, 12);
  assert.equal(thirdUpdate.counterIncremented, true);
  assert.equal(thirdUpdate.counterDeduplicated, false);
  assert.equal(successFixture.getWrites(), 1);
  assert.equal(successFixture.getCounterWrites(), 2);
  assert.equal(successFixture.getCounterValue(), 12);
  assert.equal(flushes, 3);
  assert.deepEqual(successFixture.getStatuses(), ['Sẵn sàng', 'Sẵn sàng']);
  assert.equal(successHarness.getLockTryCount(), 3);
  assert.equal(successHarness.getLockReleaseCount(), 3);
  const storedCounterHistory = JSON.parse(successHarness.getScriptProperty(
    'F9_COUNTER_REQUEST_HISTORY_V1'
  ));
  assert.deepEqual(storedCounterHistory, [
    'f9-20260810T153500Z-perftest',
    'f9-20260810T153501Z-new-trigger'
  ]);

  const timingLogs = successHarness.getTimingLogs().map((entry) => JSON.parse(entry));
  assert.equal(timingLogs.length, 3);
  assert.equal(timingLogs[0].event, 'kho_plus_timing');
  assert.equal(timingLogs[0].code, 'updated');
  assert.equal(timingLogs[1].code, 'already_ready');
  assert.equal(timingLogs[2].code, 'already_ready');
  assert.equal(timingLogs[0].requestId, 'f9-20260810T153500Z-perftest');
  assert.equal(timingLogs[0].concurrencyMode, 'counter_locked_status_lock_free');
  assert.equal(timingLogs[0].counterIncremented, true);
  assert.equal(timingLogs[1].counterIncremented, false);
  assert.equal(timingLogs[1].counterDeduplicated, true);
  assert.equal(timingLogs[2].counterIncremented, true);
  assert.equal(timingLogs[0].rowsScanned, 2);
  [
    'totalMs',
    'authMs',
    'openMs',
    'headerReadMs',
    'emailReadMs',
    'emailScanMs',
    'statusReadMs',
    'statusWriteMs',
    'flushMs',
    'verifyReadMs',
    'counterLockWaitMs',
    'counterReadMs',
    'counterWriteMs',
    'counterFlushMs',
    'counterVerifyReadMs'
  ].forEach((field) => assert.ok(Number.isInteger(timingLogs[0][field]) && timingLogs[0][field] >= 0));
  assert.equal(JSON.stringify(timingLogs).includes('target@example.test'), false);
  assert.equal(JSON.stringify(timingLogs).includes('expected-secret'), false);

  const duplicateFixture = createSheetFixture({
    emails: ['target@example.test', ' TARGET@EXAMPLE.TEST '],
    counterValue: 20
  });
  const duplicateHarness = createContext({ spreadsheet: duplicateFixture.spreadsheet });
  const duplicateResponse = JSON.parse(duplicateHarness.context.doPost(successEvent).text);
  assert.equal(duplicateResponse.code, 'duplicate_email');
  assert.equal(duplicateResponse.matchCount, 2);
  assert.equal(duplicateResponse.counterValue, 21);
  assert.equal(duplicateResponse.counterIncremented, true);
  assert.equal(duplicateFixture.getWrites(), 0);
  assert.equal(duplicateFixture.getCounterWrites(), 1);

  const missingFixture = createSheetFixture({
    emails: ['other@example.test'],
    counterValue: 30
  });
  const missingHarness = createContext({ spreadsheet: missingFixture.spreadsheet });
  const missingResponse = JSON.parse(missingHarness.context.doPost(successEvent).text);
  const missingRetryResponse = JSON.parse(missingHarness.context.doPost(successEvent).text);
  assert.equal(missingResponse.code, 'email_not_found');
  assert.equal(missingResponse.counterValue, 31);
  assert.equal(missingResponse.counterIncremented, true);
  assert.equal(missingRetryResponse.code, 'email_not_found');
  assert.equal(missingRetryResponse.counterValue, 31);
  assert.equal(missingRetryResponse.counterIncremented, false);
  assert.equal(missingRetryResponse.counterDeduplicated, true);
  assert.equal(missingFixture.getWrites(), 0);
  assert.equal(missingFixture.getCounterWrites(), 1);

  const busyFixture = createSheetFixture({
    emails: ['target@example.test'],
    counterValue: 40
  });
  const busyHarness = createContext({
    spreadsheet: busyFixture.spreadsheet,
    lockAvailable: false
  });
  const busyResponse = JSON.parse(busyHarness.context.doPost(successEvent).text);
  assert.equal(busyResponse.code, 'busy');
  assert.equal(busyResponse.retryable, true);
  assert.equal(busyFixture.getCounterValue(), 40);
  assert.equal(busyFixture.getCounterWrites(), 0);
  assert.equal(busyFixture.getWrites(), 0);
  assert.equal(busyHarness.getLockTryCount(), 1);
  assert.equal(busyHarness.getLockReleaseCount(), 0);

  const invalidCounterFixture = createSheetFixture({
    emails: ['target@example.test'],
    counterValue: 'not-a-number'
  });
  const invalidCounterHarness = createContext({
    spreadsheet: invalidCounterFixture.spreadsheet
  });
  const invalidCounterResponse = JSON.parse(
    invalidCounterHarness.context.doPost(successEvent).text
  );
  assert.equal(invalidCounterResponse.code, 'invalid_counter');
  assert.equal(invalidCounterFixture.getCounterWrites(), 0);
  assert.equal(invalidCounterFixture.getWrites(), 0);
  assert.equal(invalidCounterHarness.getLockReleaseCount(), 1);

  const formulaCounterFixture = createSheetFixture({
    emails: ['target@example.test'],
    counterValue: 5,
    counterFormula: '=SUM(A1:A2)'
  });
  const formulaCounterHarness = createContext({
    spreadsheet: formulaCounterFixture.spreadsheet
  });
  const formulaCounterResponse = JSON.parse(
    formulaCounterHarness.context.doPost(successEvent).text
  );
  assert.equal(formulaCounterResponse.code, 'invalid_counter');
  assert.equal(formulaCounterFixture.getCounterValue(), 5);
  assert.equal(formulaCounterFixture.getCounterWrites(), 0);
  assert.equal(formulaCounterFixture.getWrites(), 0);

  console.log('PASS Apps Script counter, retry dedupe, lock scope, status update, timing, and auth ordering');
}

main();
