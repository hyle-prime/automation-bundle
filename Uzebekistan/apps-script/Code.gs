const CONFIG = Object.freeze({
  spreadsheetId: "1ZTVHjX_a75BuYgLQ0dN2ASCBonQezBWV_ajFt3JPQgo",
  sheetName: "KHO PLUS",
  headerRow: 1,
  emailHeader: "Gmail",
  statusHeader: "Trạng Thái",
  readyValue: "Sẵn sàng",
  statusAction: "update_google_sheet_status",
  counterAction: "increment_google_sheet_counter",
  counterCell: "I1",
  counterLockTimeoutMs: 4000,
  counterRequestHistoryProperty: "F9_COUNTER_REQUEST_HISTORY_V1",
  counterRequestHistoryLimit: 40
});

function doPost(e) {
  const startedAt = Date.now();
  const timing = {
    event: "kho_plus_timing",
    requestId: "",
    code: "invalid_request",
    totalMs: 0,
    authMs: 0,
    openMs: 0,
    headerReadMs: 0,
    emailReadMs: 0,
    emailScanMs: 0,
    rowsScanned: 0,
    statusReadMs: 0,
    statusWriteMs: 0,
    flushMs: 0,
    verifyReadMs: 0,
    counterLockWaitMs: 0,
    counterReadMs: 0,
    counterWriteMs: 0,
    counterFlushMs: 0,
    counterVerifyReadMs: 0,
    counterIncremented: false,
    counterDeduplicated: false,
    counterPreincremented: false,
    concurrencyMode: "counter_locked_status_lock_free"
  };
  let requestId = "";
  let counterResult = null;
  try {
    const request = parseRequest_(e);
    requestId = String(request.requestId ?? "").trim();
    const action = String(request.action ?? "").trim();
    timing.action = action;

    if (request.schemaVersion !== 1) {
      timing.code = "invalid_request";
      return errorResponse_("invalid_request", requestId, false);
    }
    if (action !== CONFIG.statusAction && action !== CONFIG.counterAction) {
      timing.code = "invalid_request";
      return errorResponse_("invalid_request", requestId, false);
    }

    const authStartedAt = Date.now();
    let authenticated = false;
    try {
      authenticated = authenticate_(request);
    } finally {
      timing.authMs = Date.now() - authStartedAt;
    }
    if (!authenticated) {
      timing.code = "invalid_secret";
      return errorResponse_("invalid_secret", requestId, false);
    }

    const validated = validateRequest_(request, action);
    requestId = validated.requestId;
    timing.requestId = requestId;
    timing.counterPreincremented = validated.counterPreincremented === true;

    // Only the shared I1 counter needs serialization. Status requests write the
    // same terminal value to an existing row and remain lock-free.
    let spreadsheet;
    const openStartedAt = Date.now();
    try {
      spreadsheet = SpreadsheetApp.openById(CONFIG.spreadsheetId);
    } catch (error) {
      throw codedError_("sheet_not_found");
    } finally {
      timing.openMs = Date.now() - openStartedAt;
    }

    const sheet = spreadsheet.getSheetByName(CONFIG.sheetName);
    if (!sheet) {
      throw codedError_("sheet_not_found");
    }

    if (action === CONFIG.counterAction) {
      counterResult = incrementCounterOnce_(sheet, requestId, timing);
      timing.counterIncremented = counterResult.incremented;
      timing.counterDeduplicated = counterResult.deduplicated;
      timing.code = counterResult.incremented
        ? "counter_incremented"
        : "counter_already_counted";
      return jsonResponse_({
        ok: true,
        code: timing.code,
        requestId,
        ...buildCounterResponseFields_(counterResult),
        retryable: false
      });
    }

    // New clients increment I1 before opening ChatGPT so a dead profile proxy
    // cannot prevent the activation from being counted. Older clients omit the
    // flag and retain the legacy increment-on-status behavior.
    if (!validated.counterPreincremented) {
      counterResult = incrementCounterOnce_(sheet, requestId, timing);
      timing.counterIncremented = counterResult.incremented;
      timing.counterDeduplicated = counterResult.deduplicated;
    }

    let columns;
    const headerStartedAt = Date.now();
    try {
      const lastColumn = sheet.getLastColumn();
      if (lastColumn < 1) {
        throw codedError_("header_not_found");
      }

      const headers = sheet
        .getRange(CONFIG.headerRow, 1, 1, lastColumn)
        .getDisplayValues()[0];
      columns = findHeaderColumns_(headers);
    } finally {
      timing.headerReadMs = Date.now() - headerStartedAt;
    }

    let emailValues = [];
    const emailReadStartedAt = Date.now();
    try {
      const lastRow = sheet.getLastRow();
      emailValues = lastRow > CONFIG.headerRow
        ? sheet
          .getRange(
            CONFIG.headerRow + 1,
            columns.emailColumn,
            lastRow - CONFIG.headerRow,
            1
          )
          .getDisplayValues()
        : [];
    } finally {
      timing.emailReadMs = Date.now() - emailReadStartedAt;
      timing.rowsScanned = emailValues.length;
    }

    let matchingRows;
    const emailScanStartedAt = Date.now();
    try {
      matchingRows = findMatchingRows_(
        emailValues,
        validated.email,
        CONFIG.headerRow + 1
      );
    } finally {
      timing.emailScanMs = Date.now() - emailScanStartedAt;
    }

    if (matchingRows.length === 0) {
      timing.code = "email_not_found";
      return errorResponse_(
        "email_not_found",
        requestId,
        false,
        buildCounterResponseFields_(counterResult)
      );
    }
    if (matchingRows.length > 1) {
      timing.code = "duplicate_email";
      return errorResponse_("duplicate_email", requestId, false, {
        matchCount: matchingRows.length,
        ...buildCounterResponseFields_(counterResult)
      });
    }

    const updateResult = updateReadyStatus_(
      sheet,
      matchingRows[0],
      columns.statusColumn,
      timing
    );
    timing.code = updateResult.code;
    return jsonResponse_({
      ok: true,
      code: updateResult.code,
      requestId,
      row: matchingRows[0],
      previousStatus: updateResult.previousStatus,
      currentStatus: updateResult.currentStatus,
      ...buildCounterResponseFields_(counterResult),
      retryable: false
    });
  } catch (error) {
    const code = error && error.code ? error.code : "invalid_request";
    timing.code = code;
    const retryable = code === "busy";
    return errorResponse_(
      code,
      requestId,
      retryable,
      buildCounterResponseFields_(counterResult)
    );
  } finally {
    timing.totalMs = Date.now() - startedAt;
    try {
      console.log(JSON.stringify(timing));
    } catch (error) {}
  }
}

function parseRequest_(e) {
  const contents = e && e.postData ? e.postData.contents : "";
  if (!contents) {
    throw codedError_("invalid_request");
  }

  let request;
  try {
    request = JSON.parse(contents);
  } catch (error) {
    throw codedError_("invalid_request");
  }
  if (!request || typeof request !== "object" || Array.isArray(request)) {
    throw codedError_("invalid_request");
  }
  return request;
}

function authenticate_(request) {
  const expectedSecret = PropertiesService
    .getScriptProperties()
    .getProperty("SHARED_SECRET");
  const suppliedSecret = String(request.secret ?? "");
  return Boolean(expectedSecret)
    && Boolean(suppliedSecret)
    && suppliedSecret === expectedSecret;
}

function validateRequest_(request, action) {
  const requestId = String(request.requestId ?? "").trim();
  if (!/^f9-[A-Za-z0-9._:-]{8,120}$/.test(requestId)) {
    throw codedError_("invalid_request");
  }

  if (action === CONFIG.counterAction) {
    return { requestId, counterPreincremented: false };
  }

  let counterPreincremented = false;
  if (Object.prototype.hasOwnProperty.call(request, "counterPreincremented")) {
    if (typeof request.counterPreincremented !== "boolean") {
      throw codedError_("invalid_request");
    }
    counterPreincremented = request.counterPreincremented;
  }

  const email = normalizeEmail_(request.email);
  if (!/^[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}$/i.test(email)) {
    throw codedError_("invalid_email");
  }
  return { requestId, email, counterPreincremented };
}

function normalizeEmail_(value) {
  return String(value ?? "").trim().toLowerCase();
}

function normalizeHeader_(value) {
  return String(value ?? "").trim().toLowerCase();
}

function findHeaderColumns_(headers) {
  const normalizedEmailHeader = normalizeHeader_(CONFIG.emailHeader);
  const normalizedStatusHeader = normalizeHeader_(CONFIG.statusHeader);
  const emailColumns = [];
  const statusColumns = [];

  (headers || []).forEach((header, index) => {
    const normalized = normalizeHeader_(header);
    if (normalized === normalizedEmailHeader) emailColumns.push(index + 1);
    if (normalized === normalizedStatusHeader) statusColumns.push(index + 1);
  });

  if (emailColumns.length === 0 || statusColumns.length === 0) {
    throw codedError_("header_not_found");
  }
  if (emailColumns.length > 1 || statusColumns.length > 1) {
    throw codedError_("duplicate_header");
  }
  return {
    emailColumn: emailColumns[0],
    statusColumn: statusColumns[0]
  };
}

function findMatchingRows_(emailValues, targetEmail, firstRow) {
  const normalizedTarget = normalizeEmail_(targetEmail);
  const startRow = Number(firstRow || 1);
  const matches = [];

  (emailValues || []).forEach((row, index) => {
    const value = Array.isArray(row) ? row[0] : row;
    if (normalizeEmail_(value) === normalizedTarget) {
      matches.push(startRow + index);
    }
  });
  return matches;
}

function readCounterRequestHistory_(properties) {
  const raw = properties.getProperty(CONFIG.counterRequestHistoryProperty);
  if (!raw) return [];

  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((value) => String(value || "").trim())
      .filter((value) => /^f9-[A-Za-z0-9._:-]{8,120}$/.test(value))
      .slice(-CONFIG.counterRequestHistoryLimit);
  } catch (error) {
    return [];
  }
}

function rememberCounterRequest_(properties, history, requestId) {
  const nextHistory = (history || [])
    .filter((value) => value !== requestId)
    .concat(requestId)
    .slice(-CONFIG.counterRequestHistoryLimit);
  properties.setProperty(
    CONFIG.counterRequestHistoryProperty,
    JSON.stringify(nextHistory)
  );
}

function readNumericCounter_(counterCell) {
  const formula = String(counterCell.getFormula() || "").trim();
  if (formula) {
    throw codedError_("invalid_counter");
  }

  const rawValue = counterCell.getValue();
  let value;
  if (typeof rawValue === "number") {
    value = rawValue;
  } else if (
    typeof rawValue === "string"
    && /^[+-]?\d+$/.test(rawValue.trim())
  ) {
    value = Number(rawValue.trim());
  } else {
    throw codedError_("invalid_counter");
  }

  if (!Number.isSafeInteger(value)) {
    throw codedError_("invalid_counter");
  }
  return value;
}

function incrementCounterOnce_(sheet, requestId, timing) {
  const metrics = timing || {};
  const lock = LockService.getScriptLock();
  let locked = false;

  const lockStartedAt = Date.now();
  try {
    locked = lock.tryLock(CONFIG.counterLockTimeoutMs);
  } finally {
    metrics.counterLockWaitMs = Date.now() - lockStartedAt;
  }
  if (!locked) {
    throw codedError_("busy");
  }

  try {
    const properties = PropertiesService.getScriptProperties();
    const history = readCounterRequestHistory_(properties);
    const counterCell = sheet.getRange(CONFIG.counterCell);
    let currentValue;

    const counterReadStartedAt = Date.now();
    try {
      currentValue = readNumericCounter_(counterCell);
    } finally {
      metrics.counterReadMs = Date.now() - counterReadStartedAt;
    }

    if (history.includes(requestId)) {
      return {
        incremented: false,
        deduplicated: true,
        value: currentValue
      };
    }

    const nextValue = currentValue + 1;
    if (!Number.isSafeInteger(nextValue)) {
      throw codedError_("invalid_counter");
    }

    const counterWriteStartedAt = Date.now();
    try {
      counterCell.setValue(nextValue);
    } finally {
      metrics.counterWriteMs = Date.now() - counterWriteStartedAt;
    }

    const counterFlushStartedAt = Date.now();
    try {
      SpreadsheetApp.flush();
    } finally {
      metrics.counterFlushMs = Date.now() - counterFlushStartedAt;
    }

    let verifiedValue;
    const counterVerifyStartedAt = Date.now();
    try {
      verifiedValue = readNumericCounter_(counterCell);
    } finally {
      metrics.counterVerifyReadMs = Date.now() - counterVerifyStartedAt;
    }
    if (verifiedValue !== nextValue) {
      throw codedError_("invalid_response");
    }

    rememberCounterRequest_(properties, history, requestId);
    return {
      incremented: true,
      deduplicated: false,
      value: verifiedValue
    };
  } finally {
    lock.releaseLock();
  }
}

function buildCounterResponseFields_(counterResult) {
  if (!counterResult) return {};
  return {
    counterCell: CONFIG.counterCell,
    counterValue: counterResult.value,
    counterIncremented: counterResult.incremented === true,
    counterDeduplicated: counterResult.deduplicated === true
  };
}

function updateReadyStatus_(sheet, row, statusColumn, timing) {
  const metrics = timing || {};
  const statusCell = sheet.getRange(row, statusColumn);
  let previousStatus;
  const statusReadStartedAt = Date.now();
  try {
    previousStatus = statusCell.getDisplayValue();
  } finally {
    metrics.statusReadMs = Date.now() - statusReadStartedAt;
  }
  if (previousStatus === CONFIG.readyValue) {
    return {
      code: "already_ready",
      previousStatus,
      currentStatus: previousStatus
    };
  }

  let currentStatus;
  try {
    const statusWriteStartedAt = Date.now();
    try {
      statusCell.setValue(CONFIG.readyValue);
    } finally {
      metrics.statusWriteMs = Date.now() - statusWriteStartedAt;
    }

    const flushStartedAt = Date.now();
    try {
      SpreadsheetApp.flush();
    } finally {
      metrics.flushMs = Date.now() - flushStartedAt;
    }

    const verifyReadStartedAt = Date.now();
    try {
      currentStatus = statusCell.getDisplayValue();
    } finally {
      metrics.verifyReadMs = Date.now() - verifyReadStartedAt;
    }
  } catch (error) {
    throw codedError_("invalid_response");
  }
  if (currentStatus !== CONFIG.readyValue) {
    throw codedError_("invalid_response");
  }
  return {
    code: "updated",
    previousStatus,
    currentStatus
  };
}

function jsonResponse_(payload) {
  const response = Object.assign({
    schemaVersion: 1,
    ok: false,
    code: "invalid_response",
    requestId: "",
    retryable: false
  }, payload || {});
  return ContentService
    .createTextOutput(JSON.stringify(response))
    .setMimeType(ContentService.MimeType.JSON);
}

function errorResponse_(code, requestId, retryable, extra) {
  return jsonResponse_(Object.assign({
    ok: false,
    code,
    requestId: requestId || "",
    retryable: retryable === true
  }, extra || {}));
}

function codedError_(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}
