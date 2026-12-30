(() => {
const DOCUMENT_BRIDGE_HOST = "com.local.document_bridge";

function decodeBase64(value) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function makeRequestId() {
  if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (value) =>
    value.toString(16).padStart(2, "0"),
  ).join("");
}

/**
 * Requests validated PDF files from the public native bridge protocol in memory.
 * Call this from the extension background/service worker, not a content script.
 */
function requestDocuments(input, expectedFiles, { timeoutMs = 240_000, onRequestId, signal } = {}) {
  const transcriptOnly = expectedFiles === 'transcript';
  const maxFiles = transcriptOnly ? 2 : expectedFiles;
  return new Promise((resolve, reject) => {
    const requestId = makeRequestId();
    let port;
    const pendingChunks = new Map();
    let pendingSize = 0;
    let metadata = null;
    let states = null;
    let settled = false;
    let finishing = false;
    let transcriptIndex;

    const timer = setTimeout(() => {
      fail(new Error("Timed out while waiting for the PDF bridge."),'native_timeout');
    }, timeoutMs);

    function cleanup() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      port?.onMessage.removeListener(onMessage);
      port?.onDisconnect.removeListener(onDisconnect);
      try {
        port?.disconnect();
      } catch (_) {
        // The native port may already be closed.
      }
    }

    function fail(error, reason = 'native_protocol') {
      if (settled) return;
      settled = true;
      cleanup();
      error.requestId = requestId;
      error.documentReason = error.documentReason || reason;
      reject(error);
    }

    function onAbort() { fail(new Error('Document request cancelled; check request_id before retrying.'),'native_cancelled'); }

    async function finishIfReady() {
      if (!metadata || settled || finishing || states.some(state => state && state.received !== state.chunks.length)) return;
      finishing = true;
      try {
        const files = [];
        for (let fileIndex = 0; fileIndex < metadata.length; fileIndex++) {
          if (transcriptOnly && fileIndex !== transcriptIndex) continue;
          const meta = metadata[fileIndex];
          const bytes = new Uint8Array(meta.byte_count);
          let offset = 0;
          for (const chunk of states[fileIndex].chunks) {
            if (!(chunk instanceof Uint8Array)) {
              throw new Error("The PDF bridge returned an incomplete chunk set.");
            }
            bytes.set(chunk, offset);
            offset += chunk.length;
          }
          if (offset !== meta.byte_count) {
            throw new Error("The PDF byte count does not match the bridge metadata.");
          }
          if (
            meta.content_type !== "application/pdf" ||
            bytes.length < 5 ||
            String.fromCharCode(...bytes.subarray(0, 5)) !== "%PDF-"
          ) {
            throw new Error("The document bridge did not return a valid PDF header.");
          }
          const actualHash = await sha256Hex(bytes);
          if (actualHash !== meta.sha256) {
            throw Object.assign(new Error("The PDF integrity check failed."),{documentReason:'native_integrity'});
          }
          files.push({
            kind: meta.kind,
            filename: meta.filename,
            contentType: meta.content_type,
            pages: meta.pages,
            sha256: meta.sha256,
            bytes,
            blob: new Blob([bytes], { type: meta.content_type }),
          });
        }
        if (settled) { for (const file of files) file.bytes.fill(0); return; }
        settled = true;
        cleanup();
        resolve(expectedFiles === 1 || transcriptOnly ? { requestId, ...files[0] } : { requestId, files });
      } catch (error) {
        fail(error);
      }
    }

    function acceptChunk(message) {
      const fileIndex = (expectedFiles === 1 || transcriptOnly) && message.file_index === undefined ? 0 : message.file_index;
      if (!Number.isInteger(fileIndex) || fileIndex < 0 || fileIndex >= maxFiles || !Number.isInteger(message.chunk_index) || message.chunk_index < 0 || message.chunk_index >= 128 || typeof message.data !== 'string' || !message.data.length || message.data.length > 1024 * 1024) {
        throw new Error("The PDF bridge returned an invalid chunk.");
      }
      if (!metadata) {
        const key = `${fileIndex}:${message.chunk_index}`;
        if (pendingChunks.has(key) || pendingChunks.size >= maxFiles * 128 || pendingSize + message.data.length > maxFiles * 24 * 1024 * 1024) throw new Error('Invalid pending PDF chunks.');
        pendingChunks.set(key, message);
        pendingSize += message.data.length;
        return;
      }
      if (fileIndex >= metadata.length) throw new Error('Invalid PDF file index.');
      if (transcriptOnly && fileIndex !== transcriptIndex) return;
      const state = states[fileIndex];
      if (
        message.chunk_index >= state.chunks.length ||
        state.chunks[message.chunk_index]
      ) {
        throw new Error("The PDF bridge returned an invalid chunk index.");
      }
      const bytes = decodeBase64(message.data);
      state.byteCount += bytes.length;
      if (!bytes.length || state.byteCount > metadata[fileIndex].byte_count) throw new Error('PDF chunks exceed the declared size.');
      state.chunks[message.chunk_index] = bytes;
      state.received += 1;
    }

    function onMessage(message) {
      if (message?.request_id !== requestId || settled) return;
      try {
        if (message.status === "error") {
          fail(new Error("The PDF bridge reported an error; reconcile request_id."),'native_host_error');
          return;
        }
        if (message.status === "complete") {
          const files = transcriptOnly ? (Array.isArray(message.files) ? message.files : [message]) : expectedFiles === 1 ? [message] : message.files;
          if (metadata || !Array.isArray(files) || (transcriptOnly ? files.length < 1 || files.length > maxFiles : files.length !== expectedFiles) || files.some(file =>
            !file || !Number.isInteger(file.chunk_count) || file.chunk_count < 1 || file.chunk_count > 128 ||
            !Number.isInteger(file.byte_count) || file.byte_count < 5 || file.byte_count > 16 * 1024 * 1024 ||
            file.content_type !== 'application/pdf' || typeof file.filename !== 'string' || !/^[^\\/:*?"<>|\r\n]{1,120}\.pdf$/i.test(file.filename) ||
            typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(file.sha256)) ||
            new Set(files.map(file => file.filename)).size !== files.length) {
            throw Object.assign(new Error("The PDF bridge returned invalid metadata."),{documentReason:'native_metadata'});
          }
          if (transcriptOnly) {
            const indices = files.flatMap((file,index) => file.kind === 'transcript' ? [index] : []);
            if (indices.length !== 1) throw Object.assign(new Error('The bridge must identify exactly one transcript PDF.'),{documentReason:'native_metadata'});
            transcriptIndex = indices[0];
          }
          metadata = files;
          states = files.map((file,index) => transcriptOnly && index !== transcriptIndex ? null : ({ chunks: new Array(file.chunk_count), received: 0, byteCount: 0 }));
          for (const chunk of pendingChunks.values()) acceptChunk(chunk);
          pendingChunks.clear();
          pendingSize = 0;
          void finishIfReady();
          return;
        }
        if (message.status === "pdf_chunk") {
          acceptChunk(message);
          void finishIfReady();
        }
      } catch (error) {
        fail(error);
      }
    }

    function onDisconnect() {
      // Read lastError inside the callback even when local validation can finish.
      const disconnected = chrome.runtime.lastError?.message;
      if (settled || finishing) return;
      fail(new Error("The PDF bridge disconnected before completion."),'native_disconnected');
    }

    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) { onAbort(); return; }
    Promise.resolve().then(() => onRequestId?.(requestId)).then(() => {
      if (settled) return;
      port = chrome.runtime.connectNative(DOCUMENT_BRIDGE_HOST);
      port.onMessage.addListener(onMessage);
      port.onDisconnect.addListener(onDisconnect);
      port.postMessage({ action: "request_pdf", request_id: requestId, input });
    }).catch(fail);
  });
}

// Both methods use the same public host protocol. The pair is atomic: neither
// file is returned until both independent chunk sets and hashes are valid.
const requestPdf = (input, options) => requestDocuments(input, 1, options);
const requestPdfs = (input, options) => requestDocuments(input, 2, options);
// Select by explicit host metadata, never by file order or an assumed filename.
const requestTranscript = (input, options) => requestDocuments(input, 'transcript', options);
globalThis.DocumentPdfBridge = Object.freeze({ requestPdf, requestPdfs, requestTranscript });
})();
