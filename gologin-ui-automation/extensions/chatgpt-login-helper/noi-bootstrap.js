(() => {
  "use strict";
  const status = document.getElementById("status");
  const params = new URLSearchParams(location.hash.replace(/^#/, ""));
  const nonce = String(params.get("gla_job") || "");
  const bootstrapAttemptId = String(params.get("gla_boot") || "");
  const glaPort = Number(params.get("gla_port"));
  const documentId = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const deadline = Date.now() + 480_000;
  let attempts = 0;
  let inFlight = false;
  let timer;
  const valid = nonce.length > 0 && bootstrapAttemptId.length > 0 && Number.isInteger(glaPort);
  const report = (text) => { if (status) status.textContent = text; };
  const send = () => {
    if (!valid || attempts >= 2400 || Date.now() >= deadline) {
      report(!valid ? "Bootstrap parameters are missing." : "Operator bootstrap could not be confirmed.");
      clearInterval(timer);
      return;
    }
    if (inFlight) return;
    attempts += 1;
    inFlight = true;
    let replyTimer;
    const reply = new Promise((resolve, reject) => {
      replyTimer = setTimeout(() => reject(new Error("Bootstrap reply timed out")), Math.min(90_000, deadline - Date.now()));
      try {
        Promise.resolve(chrome.runtime.sendMessage({
          type: "NOI_BOOTSTRAP_PRESENCE",
          nonce,
          bootstrapAttemptId,
          documentId,
          gla_port: glaPort
        })).then(resolve, reject);
      } catch (error) { reject(error); }
    });
    reply.then((reply) => {
      if (reply?.ok === true && reply?.proxyReady === true) {
        report("Connected to Operator.");
        clearInterval(timer);
      }
    }).catch(() => {
      // A later bounded poll can re-establish the bridge.
    }).finally(() => {
      clearTimeout(replyTimer);
      inFlight = false;
    });
  };
  report(valid ? "Connecting to Operator…" : "Bootstrap parameters are missing.");
  if (valid) {
    send();
    timer = setInterval(send, 500);
  }
})();
