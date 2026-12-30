/* Passive response observation only. No request replay or authentication calls. */
(() => {
  const valid = (url, method) => {
    try {
      const u = new URL(url, location.href);
      if (!['https://services.sheerid.com','https://my.sheerid.com','https://verify.sheerid.com'].includes(u.origin)) return null;
      const match = /^\/rest\/v2\/verification\/([a-f0-9]{24})(\/step\/(?:collectStudentPersonalInfo|docUpload|completeDocUpload))?$/i.exec(u.pathname);
      return match && ((method === 'GET' && !match[2]) || (method === 'POST' && match[2])) ? match[1] : null;
    } catch { return null; }
  };
  const publish = (id, data) => {
    if (!data || data.verificationId !== id || typeof data.currentStep !== 'string' || !Array.isArray(data.errorIds) || !data.errorIds.every(x => typeof x === 'string')) return;
    window.dispatchEvent(new CustomEvent('operator-student-response', { detail: JSON.stringify({ verificationId: id, step: data.currentStep, errorIds: data.errorIds, verified: data.currentStep === 'success' && data.errorIds.length === 0, offerGranted: false }) }));
  };
  const publishFailure = (id, step) => window.dispatchEvent(new CustomEvent('operator-student-response', { detail: JSON.stringify({ verificationId: id, step, errorIds: [], verified: false, offerGranted: false }) }));
  const originalFetch = window.fetch;
  window.fetch = async function(input, init) {
    const method = String(init?.method || input?.method || 'GET').toUpperCase();
    const id = valid(typeof input === 'string' || input instanceof URL ? String(input) : input.url, method);
    let response;
    try { response = await originalFetch.apply(this, arguments); }
    catch (error) { if (id && method === 'POST') publishFailure(id,'transportError'); throw error; }
    if (id && response.status === 200) void response.clone().json().then(data => publish(id, data)).catch(() => {});
    else if (id && response.status >= 400) publishFailure(id,response.status === 429 ? 'rateLimit' : 'httpError');
    return response;
  };
  const open = XMLHttpRequest.prototype.open;
  const send = XMLHttpRequest.prototype.send;
  const requests = new WeakMap();
  XMLHttpRequest.prototype.open = function(method, url) { requests.set(this, { id: valid(String(url), String(method).toUpperCase()), method: String(method).toUpperCase() }); return open.apply(this, arguments); };
  XMLHttpRequest.prototype.send = function() {
    const request = requests.get(this);
    if (request?.id) {
      this.addEventListener('load', () => {
        if (this.status === 200) {
          try { publish(request.id, this.responseType === 'json' ? this.response : JSON.parse(this.responseText)); } catch {}
        } else if (this.status >= 400) publishFailure(request.id,this.status === 429 ? 'rateLimit' : 'httpError');
      }, { once: true });
      if (request.method === 'POST') for (const event of ['error','timeout','abort']) this.addEventListener(event, () => publishFailure(request.id,'transportError'), { once: true });
    }
    return send.apply(this, arguments);
  };
})();
