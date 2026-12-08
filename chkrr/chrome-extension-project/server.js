// ============================================================
// server.js — Local HTTP server
//
// Usage:   node server.js
// Listens: http://localhost:3000
//
// Endpoints:
//   POST /save   — append one result line to results.txt
//   GET  /        — health check (returns total saved count)
// ============================================================

'use strict';

const http = require('http');
const fs   = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const BUNDLE_ROOT = path.resolve(__dirname, '..', '..');
const PORT = Number(process.env.CHKRR_PORT || 3000);

if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  throw new Error(`Invalid CHKRR_PORT: ${process.env.CHKRR_PORT}`);
}

function resolveBundleOverride(value, fallback) {
  const configured = String(value || '').trim();
  if (!configured) return fallback;
  return path.resolve(BUNDLE_ROOT, configured);
}

const RESULTS_FILE = resolveBundleOverride(
  process.env.SAF_RESULTS_CARD_FILE,
  path.join(__dirname, 'results.txt'),
);

function pythonCandidates() {
  const configured = resolvePythonExecutable(process.env.SAF_PYTHON_EXE);
  if (configured) return [{ executable: configured, args: [] }];
  return process.platform === 'win32'
    ? [
        { executable: 'py', args: ['-3'] },
        { executable: 'python', args: [] },
      ]
    : [
        { executable: 'python3', args: [] },
        { executable: 'python', args: [] },
      ];
}

function resolvePythonExecutable(value) {
  const configured = String(value || '').trim();
  if (!configured || path.isAbsolute(configured)) return configured;
  if (configured.includes('/') || configured.includes('\\')) {
    return path.resolve(BUNDLE_ROOT, configured);
  }
  return configured;
}

function runPythonScript(scriptPath, callback, candidateIndex = 0, failures = []) {
  const candidates = pythonCandidates();
  const candidate = candidates[candidateIndex];
  if (!candidate) {
    const detail = failures.filter(Boolean).join('; ') || 'no Python candidate was available';
    callback(new Error(detail), '', '');
    return;
  }

  execFile(
    candidate.executable,
    [...candidate.args, '-B', scriptPath],
    {
      cwd: path.dirname(scriptPath),
      windowsHide: true,
      env: {
        ...process.env,
        PYTHONIOENCODING: 'utf-8',
        PYTHONUTF8: '1',
        PYTHONDONTWRITEBYTECODE: '1',
      },
    },
    (error, stdout, stderr) => {
      if (!error) {
        callback(null, stdout, stderr);
        return;
      }
      failures.push(`${candidate.executable}: ${stderr.trim() || error.message}`);
      runPythonScript(scriptPath, callback, candidateIndex + 1, failures);
    },
  );
}

// In-memory mirror for reporting. The file is still the source of truth.
const savedSet = new Set();

function syncSavedSet(lines) {
  savedSet.clear();
  lines.forEach((l) => savedSet.add(l));
}

function readResultsFileState() {
  if (!fs.existsSync(RESULTS_FILE)) {
    fs.writeFileSync(RESULTS_FILE, '', 'utf8');
    return { lines: [], needsLeadingNewline: false };
  }

  const text = fs.readFileSync(RESULTS_FILE, 'utf8');
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  return {
    lines,
    needsLeadingNewline: text.length > 0 && !text.endsWith('\n'),
  };
}

// ── Load existing results for dedup ─────────────────────────────────────────

function loadExisting() {
  try {
    const state = readResultsFileState();
    syncSavedSet(state.lines);
    console.log(`[Server] Loaded ${savedSet.size} existing result(s) from ${RESULTS_FILE}`);
  } catch (e) {
    console.error('[Server] Could not read existing results:', e.message);
  }
}

// ── Append one result line ───────────────────────────────────────────────────

function appendResult(raw) {
  const entry = String(raw || '').trim();

  if (!entry) {
    return { saved: false, reason: 'empty' };
  }

  let state;
  try {
    // Re-read before every append so edits/deletes of results.txt while the
    // server is running cannot leave the duplicate cache ahead of the file.
    state = readResultsFileState();
    syncSavedSet(state.lines);
  } catch (e) {
    console.error('[Server] Read error before write:', e.message);
    return { saved: false, reason: 'read_error', error: e.message };
  }

  if (savedSet.has(entry)) {
    console.log(`[Server] ⚠  Duplicate skipped: ${entry}`);
    return { saved: false, duplicate: true, reason: 'duplicate' };
  }

  try {
    const prefix = state.needsLeadingNewline ? '\n' : '';
    fs.appendFileSync(RESULTS_FILE, prefix + entry + '\n', 'utf8');
    savedSet.add(entry);
    console.log(`[Server] ✅ Saved (total ${savedSet.size}): ${entry}`);
    return { saved: true };
  } catch (e) {
    console.error('[Server] ❌ Write error:', e.message);
    return { saved: false, reason: 'write_error', error: e.message };
  }
}

// ── HTTP request handler ─────────────────────────────────────────────────────

const server = http.createServer((req, res) => {

  // CORS headers — required for Chrome Extensions (origin: chrome-extension://<id>)
  res.setHeader('Access-Control-Allow-Origin',  '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  // Pre-flight
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  // ── POST /save ─────────────────────────────────────────────────────────────
  if (req.method === 'POST' && req.url === '/save') {
    let body = '';
    const MAX_BODY = 1 * 1024 * 1024; // 1 MB guard
    let bodyTooLarge = false;

    // Guard against client disconnecting mid-stream (e.g. extension unloaded)
    req.on('error', (e) => {
      console.error('[Server] Request stream error:', e.message);
    });

    req.on('data', (chunk) => {
      body += chunk.toString('utf8');
      if (body.length > MAX_BODY) {
        bodyTooLarge = true;
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Request body too large' }));
        req.destroy();
      }
    });

    req.on('end', () => {
      if (bodyTooLarge) return;
      try {
        let result = '';
        const ct = (req.headers['content-type'] || '').toLowerCase();

        if (ct.includes('application/json')) {
          let json;
          try {
            json = JSON.parse(body);
          } catch (_) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'Invalid JSON' }));
            return;
          }
          // Accept { "result": "..." } or { "data": "..." }
          result = json.result || json.data || '';
          if (typeof result !== 'string') result = JSON.stringify(result);
        } else {
          // text/plain or any other content-type
          result = body.trim();
        }

        if (!result) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'Empty result' }));
          return;
        }

        const outcome = appendResult(result);
        if (outcome.saved || outcome.duplicate) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, ...outcome }));
        } else {
          const status = outcome.reason === 'empty' ? 400 : 500;
          res.writeHead(status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, ...outcome }));
        }

      } catch (e) {
        console.error('[Server] Request handling error:', e.message);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    });

    return;
  }

  // ── GET / — health check ───────────────────────────────────────────────────
  if (req.method === 'GET' && req.url === '/') {
    try {
      const state = readResultsFileState();
      syncSavedSet(state.lines);
    } catch (e) {
      console.error('[Server] Could not refresh results count:', e.message);
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ service: 'chkrr', status: 'running', totalSaved: savedSet.size }));
    return;
  }

  // ── GET /generate-python ───────────────────────────────────────────────────
  if (req.method === 'GET' && req.url === '/generate-python') {
    // Để tránh việc 5 tab cùng chạy hàm gọi Python viết đè vào 1 file text cùng một lúc (race condition)
    // Server sẽ đẩy vào hàng đợi (queue) thay vì thực thi ngay lập tức.
    if (!global.pythonQueue) {
      global.pythonQueue = [];
      global.isPythonRunning = false;
    }
    
    global.pythonQueue.push({ req, res });
    
    function processPythonQueue() {
      if (global.isPythonRunning || global.pythonQueue.length === 0) return;
      global.isPythonRunning = true;
      const task = global.pythonQueue.shift();

      const pythonScript = resolveBundleOverride(
        process.env.SAF_UZBEKISTAN_SCRIPT,
        path.join(BUNDLE_ROOT, 'Uzebekistan', 'UZBEKISTAN.py'),
      );
      const cardsFile = path.join(path.dirname(pythonScript), 'UZBEKISTAN_card.txt');
      
      runPythonScript(pythonScript, (error, stdout, stderr) => {
        if (error) {
          console.error(`[Server] Lỗi khi chạy Python: ${error.message}`);
          task.res.writeHead(500, { 'Content-Type': 'application/json' });
          task.res.end(JSON.stringify({ ok: false, error: 'Cannot run python script.' }));
        } else {
          fs.readFile(cardsFile, 'utf8', (err, data) => {
            if (err) {
              console.error(`[Server] Lỗi đọc file kết quả: ${err.message}`);
              task.res.writeHead(500, { 'Content-Type': 'application/json' });
              task.res.end(JSON.stringify({ ok: false, error: 'Cannot read output txt file.' }));
            } else {
              task.res.writeHead(200, { 'Content-Type': 'application/json' });
              task.res.end(JSON.stringify({ ok: true, cards: data }));
              console.log(`[Server] Đã cấp bộ thẻ ngẫu nhiên cho một tab yêu cầu.`);
            }
            
            global.isPythonRunning = false;
            processPythonQueue(); // gọi hàm chạy tiếp cho tab tiếp theo
          });
          return; // kết thúc callback
        }
        
        global.isPythonRunning = false;
        processPythonQueue(); // gọi hàm chạy tiếp cho tab theo
      });
    }

    processPythonQueue();
    return;
  }

  // 404 fallback
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: false, error: 'Not found' }));
});

// ── Start ────────────────────────────────────────────────────────────────────

if (require.main === module) {
  loadExisting();

  server.listen(PORT, '127.0.0.1', () => {
    console.log(`[Server] Running at http://localhost:${PORT}`);
    console.log(`[Server] Results file : ${RESULTS_FILE}`);
    console.log(`[Server] Endpoint     : POST http://localhost:${PORT}/save`);
    console.log(`[Server]               body: { "result": "cardnumber|mm/yy|cvv" }`);
    console.log(`[Server] Health check : GET  http://localhost:${PORT}/`);
  });
}

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error(
      `[Server] ❌ Port ${PORT} is already in use.\n` +
      `         Kill the other process or change PORT in server.js and serverUrl in config.js.`
    );
  } else {
    console.error('[Server] ❌ Fatal error:', e.message);
  }
  process.exit(1);
});

module.exports = {
  BUNDLE_ROOT,
  resolveBundleOverride,
  resolvePythonExecutable,
};
