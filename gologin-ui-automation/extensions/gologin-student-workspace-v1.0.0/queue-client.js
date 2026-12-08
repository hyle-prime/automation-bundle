const HOST = 'com.local.student_queue_bridge';
export class QueueClient {
  constructor(runtime = chrome.runtime, timeout = 35000) { this.runtime = runtime; this.timeout = timeout; this.port = null; this.pending = null; }
  connect() {
    if (this.port) return;
    const port = this.runtime.connectNative(HOST);
    this.port = port;
    port.onMessage.addListener(message => {
      if (!this.pending || message?.request_id !== this.pending.id) { this.fail('QUEUE_PROTOCOL_ERROR'); return; }
      const pending = this.pending;
      clearTimeout(pending.timer); this.pending = null;
      if (message.ok === true) pending.resolve(message);
      else pending.reject(new Error(/^[A-Z_]+$/.test(message.error?.code) ? message.error.code : 'QUEUE_ERROR'));
    });
    port.onDisconnect.addListener(() => {
      void this.runtime.lastError;
      if (this.port === port) { this.port = null; this.fail('QUEUE_DISCONNECTED'); }
    });
  }
  fail(code) {
    const pending = this.pending; this.pending = null;
    if (pending) { clearTimeout(pending.timer); pending.reject(new Error(code)); }
    const port = this.port; this.port = null;
    if (port) port.disconnect();
  }
  request(action, identity, extra = {}) {
    if (this.pending) return Promise.reject(new Error('QUEUE_BUSY'));
    try { this.connect(); } catch { return Promise.reject(new Error('QUEUE_DISCONNECTED')); }
    const request_id = crypto.randomUUID();
    return new Promise((resolve,reject) => {
      const timer = setTimeout(() => this.fail('QUEUE_TIMEOUT'), this.timeout);
      this.pending = {id:request_id,resolve,reject,timer};
      try { this.port.postMessage({action,request_id,...identity,...extra}); }
      catch { this.fail('QUEUE_DISCONNECTED'); }
    });
  }
}
