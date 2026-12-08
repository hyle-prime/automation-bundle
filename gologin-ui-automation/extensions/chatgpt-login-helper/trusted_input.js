(() => {
  "use strict";

  const BUILD = "20261117-signup-reliability";
  const CAPABILITIES = Object.freeze({ click: true, capturePublicLoginShell: true, publicBootstrapFocus: true, clickFocus: true, bootstrapTabReady: true, sharedClickLease: true });
  const TARGET_ATTRIBUTE = "data-gla-trusted-target";
  const queues = new Map();
  const sessions = new Map();
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function safeReason(value) {
    const reason = String(value || "").slice(0, 64);
    return /^[a-z0-9_:-]*$/i.test(reason) ? reason : "redacted_reason";
  }

  function logTransport(payload, result) {
    if (payload?.workflow !== "registration") return;
    const inputDispatched = result?.inputDispatched === true;
    const fallbackAllowed = result?.fallbackAllowed === true && !inputDispatched;
    const telemetry = {
      workflow: "registration",
      action: String(payload.action || "unknown").slice(0, 16),
      operationId: /^[a-f0-9-]{36}$/i.test(String(payload.operationId || ""))
        ? String(payload.operationId) : "",
      inputTransport: fallbackAllowed ? "dom_compatibility_fallback" : "cdp_debugger",
      nativeHostUsedForInput: false,
      ok: result?.ok === true,
      inputDispatched,
      fallbackAllowed,
      reason: safeReason(result?.reason)
    };
    try { console.info(`GLA_REGISTRATION_INPUT_TRANSPORT_V1:${JSON.stringify(telemetry)}`); }
    catch { /* Diagnostics must never affect input dispatch. */ }
  }

  // This function executes in the inspected document. The marker identifies
  // the exact element already selected by content.js, not a second selector.
  function inspectTarget(attribute, token, action, phase, expected) {
    const matches = document.querySelectorAll(`[${attribute}="${token}"]`);
    if (matches.length !== 1) return { ok: false, reason: "target_changed" };
    const element = matches[0];
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    if (!element.isConnected || !rect.width || !rect.height
      || style.display === "none" || style.visibility === "hidden"
      || element.disabled || element.getAttribute("aria-disabled") === "true"
      || element.closest("[inert]")) {
      return { ok: false, reason: "target_unavailable" };
    }
    const tag = element.tagName.toLowerCase();
    const type = (element.getAttribute("type") || "text").toLowerCase();
    const role = element.getAttribute("role") || "";
    if (action === "fill") {
      if (element.readOnly) return { ok: false, reason: "target_readonly" };
      if (!(tag === "textarea" || (tag === "input"
        && ["text", "password", "email", "search", "tel", "url", "number"].includes(type)))) {
        return { ok: false, reason: "unsupported_input_type", fallbackAllowed: true };
      }
    } else if (action === "activate" || action === "click") {
      const native = tag === "button" || (tag === "a" && element.hasAttribute("href"))
        || (tag === "input" && ["submit", "button", "reset", "checkbox", "radio"].includes(type));
      const semantic = ["button", "tab", "switch", "menuitem", "menuitemcheckbox", "menuitemradio"].includes(role);
      if (!native && !semantic) return { ok: false, reason: "unsupported_activation", fallbackAllowed: true };
    }
    if (action === "click") {
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height / 2;
      if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return { ok: false, reason: "target_offscreen" };
      const hit = document.elementFromPoint(x, y);
      if (!hit || (hit !== element && !element.contains(hit))) return { ok: false, reason: "target_occluded" };
      return { ok: true, x, y };
    }
    if (phase === "prepare") {
      element.focus({ preventScroll: true });
      if (action === "fill") element.select();
    }
    if (document.activeElement !== element) return { ok: false, reason: "target_focus_changed" };
    if (expected !== null && element.value !== expected) return { ok: false, reason: "input_value_mismatch" };
    return { ok: true, key: tag === "input" && ["checkbox", "radio"].includes(type) ? "Space" : "Enter" };
  }

  function inspectPublicLoginShell() {
    if (location.origin !== "https://chatgpt.com" || location.pathname !== "/") return { ok: false, reason: "public_shell_route_rejected" };
    // Fail closed for authentication/payment fields, private profile controls,
    // authenticated shells, dialogs, or a populated public composer.
    if (document.querySelector('input,select,[contenteditable="true"],[data-testid="profile-button"],[data-testid="user-menu-button"],[data-testid="conversation-turn"],[aria-label*="profile" i],[role="dialog"],iframe')) {
      return { ok: false, reason: "public_shell_private_state" };
    }
    if ([...document.querySelectorAll("textarea")].some((element) => Boolean(element.value))) return { ok: false, reason: "public_shell_private_state" };
    const publicLogin = [...document.querySelectorAll('button,a,[role="button"]')].some((element) => {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden"
        && /^(log in|sign up)$/i.test((element.textContent || "").trim());
    });
    return publicLogin ? { ok: true } : { ok: false, reason: "public_shell_unverified" };
  }

  function apiCall(invoke) {
    return new Promise((resolve, reject) => {
      try {
        invoke((result) => {
          const error = chrome.runtime.lastError;
          if (error) reject(new Error("debugger_command_failed"));
          else resolve(result);
        });
      } catch {
        reject(new Error("debugger_command_failed"));
      }
    });
  }

  function keyDescription(character) {
    if (character === "Enter") return { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" };
    if (character === "Space") return { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " };
    if (character === "Backspace") return { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 };
    if (/^[a-z]$/i.test(character)) return {
      key: character, code: `Key${character.toUpperCase()}`,
      windowsVirtualKeyCode: character.toUpperCase().charCodeAt(0), text: character,
      modifiers: character === character.toUpperCase() ? 8 : 0
    };
    if (/^[0-9]$/.test(character)) return {
      key: character, code: `Digit${character}`, windowsVirtualKeyCode: character.charCodeAt(0), text: character
    };
    const pairs = [
      ["` ~", "Backquote", 192],
      ["- _", "Minus", 189], ["= +", "Equal", 187],
      ["[ {", "BracketLeft", 219], ["] }", "BracketRight", 221],
      ["\\ |", "Backslash", 220], ["; :", "Semicolon", 186],
      ["' \"", "Quote", 222], [", <", "Comma", 188],
      [". >", "Period", 190], ["/ ?", "Slash", 191]
    ];
    if (character === " ") return { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " };
    const shiftedDigits = ")!@#$%^&*(";
    const digitIndex = shiftedDigits.indexOf(character);
    if (digitIndex >= 0) return { key: character, code: `Digit${digitIndex}`, windowsVirtualKeyCode: 48 + digitIndex, text: character, modifiers: 8 };
    for (const [pair, code, keyCode] of pairs) {
      if (character === pair[0] || character === pair[2]) return {
        key: character, code, windowsVirtualKeyCode: keyCode, text: character,
        modifiers: character === pair[2] ? 8 : 0
      };
    }
    return { key: character, code: "", windowsVirtualKeyCode: 0, text: character };
  }

  async function execute(payload, sender, authorize, queuedAt, targetInspector, interaction) {
    const startedAt = Date.now();
    const timings = { queueMs: startedAt - queuedAt, attachMs: 0, commandMs: 0, waitMs: 0, detachMs: 0,
      leaseAcquireMs: 0, leaseValidateMs: 0, leaseReleaseMs: 0 };
    const tabId = sender.tab.id;
    const target = { tabId };
    const session = { detached: false };
    let attached = false;
    let focusEnableAttempted = false;
    let focusCleanupFailed = false;
    let inputDispatched = false;
    let released = true;
    const clickInteraction = payload.action === "click" ? interaction : null;
    let interactionAcquired = false;
    const interactionCheck = async (method) => {
      const at = Date.now();
      try {
        const result = await clickInteraction[method]();
        return result && typeof result.ok === "boolean" ? result : { ok: false, reason: "login_input_lease_failed" };
      } catch { return { ok: false, reason: "login_input_lease_failed" }; }
      finally { timings[method === "acquire" ? "leaseAcquireMs" : "leaseValidateMs"] += Date.now() - at; }
    };
    let outcome = { ok: false, reason: "trusted_input_unavailable", fallbackAllowed: false };
    const command = async (method, params) => {
      if (session.detached) throw new Error("debugger_detached");
      const at = Date.now();
      try {
        return await apiCall((done) => chrome.debugger.sendCommand(target, method, params, done));
      } finally { timings.commandMs += Date.now() - at; }
    };
    const inspect = async (phase, expected = null) => {
      if (targetInspector) return targetInspector(payload, sender, phase, expected, command);
      const response = await command("Runtime.evaluate", {
        expression: `(${inspectTarget.toString()})(...${JSON.stringify([TARGET_ATTRIBUTE, payload.token, payload.action, phase, expected])})`,
        returnByValue: true
      });
      return response?.result?.value || { ok: false, reason: "target_inspection_failed" };
    };
    const press = async (key, holdMs = 0) => {
      const description = keyDescription(key);
      const { text, ...up } = description;
      inputDispatched = true;
      released = false;
      try {
        await command("Input.dispatchKeyEvent", {
          ...description, type: text ? "keyDown" : "rawKeyDown", unmodifiedText: text || ""
        });
        if (holdMs) { const at = Date.now(); await sleep(holdMs); timings.waitMs += Date.now() - at; }
      } finally {
        // Never replay a keyDown after an uncertain response. Only release it.
        await command("Input.dispatchKeyEvent", { ...up, type: "keyUp" });
        released = true;
      }
    };
    try {
      const ownership = await authorize(payload, sender);
      if (!ownership.ok) return { ...ownership, inputDispatched: false, fallbackAllowed: false, ...timings, elapsedMs: Date.now() - queuedAt };
      if (clickInteraction) {
        const acquisition = await interactionCheck("acquire");
        if (!acquisition.ok) return { ...acquisition, inputDispatched: false, fallbackAllowed: false, ...timings, elapsedMs: Date.now() - queuedAt };
        interactionAcquired = true;
        const currentOwner = await authorize(payload, sender);
        if (!currentOwner.ok) return { ...currentOwner, inputDispatched: false, fallbackAllowed: false, ...timings, elapsedMs: Date.now() - queuedAt };
      }
      if (!chrome.debugger?.attach || !chrome.debugger?.sendCommand) {
        outcome = { ok: false, reason: "debugger_unavailable", fallbackAllowed: true };
      } else {
        const attachAt = Date.now();
        try {
          await apiCall((done) => chrome.debugger.attach(target, "1.3", done));
          attached = true;
          sessions.set(tabId, session);
        } catch {
          outcome = { ok: false, reason: "debugger_attach_failed", fallbackAllowed: true };
        } finally { timings.attachMs = Date.now() - attachAt; }
        if (attached && payload.action === "capture") {
          const shell = await command("Runtime.evaluate", { expression: `(${inspectPublicLoginShell.toString()})()`, returnByValue: true });
          outcome = shell?.result?.value || { ok: false, reason: "public_shell_unverified" };
          if (outcome.ok) {
            const beforeCapture = await authorize(payload, sender);
            if (!beforeCapture.ok) outcome = beforeCapture;
            else {
              const screenshot = await command("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
              const afterCapture = await authorize(payload, sender);
              const afterShell = await command("Runtime.evaluate", { expression: `(${inspectPublicLoginShell.toString()})()`, returnByValue: true });
              outcome = afterCapture.ok && afterShell?.result?.value?.ok && typeof screenshot?.data === "string"
                ? { ok: true, screenshotBase64: screenshot.data } : { ok: false, reason: "public_shell_changed" };
            }
          }
        } else if (attached) {
          let bootstrapOwner = clickInteraction ? await interactionCheck("validate") : { ok: true };
          if (bootstrapOwner.ok && (payload.action === "click" || payload.action === "fill")) {
            // A lost acknowledgement may still have enabled emulation.
            // Background Orbita windows need tab-local focus emulation during
            // trusted typing; do not activate or bring the window to the front.
            focusEnableAttempted = true;
            await command("Emulation.setFocusEmulationEnabled", { enabled: true });
          }
          if (bootstrapOwner.ok && payload.action === "click" && payload.publicBootstrap === true) {
            // Only the authorized public-shell bootstrap may ready its tab.
            // Revalidate ownership after activation, then inspect fresh geometry.
            bootstrapOwner = clickInteraction ? await interactionCheck("validate") : bootstrapOwner;
            if (bootstrapOwner.ok) {
              await command("Page.bringToFront", {});
              bootstrapOwner = await authorize(payload, sender);
            }
          }
          const ready = bootstrapOwner.ok ? await inspect("prepare") : bootstrapOwner;
          outcome = ready;
          if (ready.ok && payload.action === "fill") {
            if (payload.startValue === undefined) await press("Backspace");
            let typed = payload.startValue ?? "";
            outcome = await inspect("check", typed);
            const remaining = payload.value.slice(typed.length);
            const chunks = payload.mode === "insert" ? [remaining] : Array.from(remaining);
            for (let index = 0; outcome.ok && index < chunks.length; index += 1) {
              outcome = await inspect("check", typed);
              if (!outcome.ok) break;
              const chunk = chunks[index];
              if (payload.mode === "keyboard") await press(chunk);
              else {
                inputDispatched = true;
                await command("Input.insertText", { text: chunk });
              }
              typed += chunk;
              outcome = await inspect("check", typed);
              if (!outcome.ok) break;
              const delayMs = targetInspector && payload.delayRange
                ? payload.delayRange[0] + Math.floor(Math.random() * (payload.delayRange[1] - payload.delayRange[0] + 1))
                : payload.delays[index] || 0;
              if (delayMs) { const at = Date.now(); await sleep(delayMs); timings.waitMs += Date.now() - at; }
            }
            if (outcome.ok) outcome = await inspect("check", payload.value);
          } else if (ready.ok && payload.action === "click") {
            const owner = await authorize(payload, sender);
            if (!owner.ok) outcome = owner;
            else {
              const fresh = await inspect("check");
              outcome = fresh;
              if (fresh.ok) {
                const leaseOwner = clickInteraction ? await interactionCheck("validate") : { ok: true };
                outcome = leaseOwner;
                if (leaseOwner.ok) {
                  inputDispatched = true;
                  released = false;
                  const coordinates = { x: fresh.x, y: fresh.y, button: "left", clickCount: 1 };
                  try { await command("Input.dispatchMouseEvent", { ...coordinates, type: "mousePressed" }); }
                  finally {
                    await command("Input.dispatchMouseEvent", { ...coordinates, type: "mouseReleased" });
                    released = true;
                  }
                  outcome = { ok: true };
                }
              }
            }
          } else if (ready.ok) {
            await press(payload.action === "enter" ? "Enter" : ready.key, payload.holdMs || 0);
            outcome = { ok: true };
          }
        }
      }
    } catch {
      outcome = { ok: false, reason: session.detached ? "debugger_detached" : "trusted_input_failed", fallbackAllowed: false };
    } finally {
      if (attached) {
        const detachAt = Date.now();
        if (focusEnableAttempted) {
          try { await command("Emulation.setFocusEmulationEnabled", { enabled: false }); }
          catch {
            focusCleanupFailed = true;
            outcome = { ...outcome, ok: false, reason: "focus_cleanup_failed", fallbackAllowed: false };
          }
        }
        try {
          if (!session.detached) await apiCall((done) => chrome.debugger.detach(target, done));
        } catch {
          outcome = { ...outcome, ok: false, reason: focusCleanupFailed ? "focus_cleanup_failed" : "debugger_detach_failed", fallbackAllowed: false };
        } finally {
          sessions.delete(tabId);
          timings.detachMs = Date.now() - detachAt;
        }
      }
      if (interactionAcquired) {
        const releaseAt = Date.now();
        try { await clickInteraction.release(); }
        catch { outcome = { ...outcome, ok: false, reason: "login_input_lease_release_failed", fallbackAllowed: false }; }
        finally { timings.leaseReleaseMs += Date.now() - releaseAt; }
      }
    }
    return {
      ...outcome, inputDispatched, released,
      fallbackAllowed: !["click", "capture"].includes(payload.action) && !inputDispatched && Boolean(outcome.fallbackAllowed),
      ...timings, elapsedMs: Date.now() - queuedAt
    };
  }

  function dispatch(payload, sender, authorize, targetInspector, interaction) {
    const tabId = sender?.tab?.id;
    const windowId = sender?.tab?.windowId;
    const invalid = (reason) => {
      const result = { ok: false, reason, build: BUILD, fallbackAllowed: false, inputDispatched: false };
      logTransport(payload, result);
      return Promise.resolve(result);
    };
    if (!Number.isInteger(tabId) || !Number.isInteger(windowId)) return invalid("invalid_sender");
    if (!["fill", "activate", "enter", "click", "capture"].includes(payload?.action)) return invalid("unsupported_action");
    if ((payload.publicBootstrap !== undefined && typeof payload.publicBootstrap !== "boolean")
      || (payload.publicBootstrap === true && payload.action !== "click")) return invalid("invalid_public_bootstrap");
    if (payload.action !== "capture" && !/^[a-f0-9-]{36}$/i.test(String(payload?.token || ""))) return invalid("invalid_token");
    if (payload.workflow !== undefined && !["login", "registration"].includes(payload.workflow)) return invalid("invalid_workflow");
    if (payload.operationId !== undefined && !/^[a-f0-9-]{36}$/i.test(String(payload.operationId))) return invalid("invalid_operation_id");
    if (!Number.isFinite(payload.holdMs || 0) || (payload.holdMs || 0) < 0 || (payload.holdMs || 0) > 75) return invalid("invalid_hold");
    if (payload.action === "fill") {
      const length = typeof payload.value === "string" ? Array.from(payload.value).length : 0;
      const valid = length > 0 && length <= 512 && !/[\r\n]/.test(payload.value)
        && ["insert", "characters", "keyboard"].includes(payload.mode)
        && Array.isArray(payload.delays)
        && payload.delays.length === (payload.mode === "insert" ? 1 : length)
        && payload.delays.every((ms) => Number.isFinite(ms) && ms >= 0 && ms <= 2000)
        && payload.delays.reduce((sum, ms) => sum + ms, 0) <= 120000
        && (!payload.delayRange || targetInspector && Array.isArray(payload.delayRange) && payload.delayRange.length === 2
          && payload.delayRange.every(ms => Number.isInteger(ms) && ms >= 0 && ms <= 2000)
          && payload.delayRange[0] <= payload.delayRange[1] && payload.delayRange[1] * length <= 120000);
      if (!valid) return invalid("invalid_fill");
      const validStart = payload.startValue === undefined || targetInspector && typeof payload.startValue === 'string'
        && payload.startValue.length > 0 && payload.startValue.length < payload.value.length && payload.value.startsWith(payload.startValue);
      if (!validStart) return invalid("invalid_fill");
    }
    const queuedAt = Date.now();
    // A queue belongs to one browser window only. Independent profile windows
    // never wait for each other's character/settle delays. Public bootstrap
    // alone may ready its already-authorized tab before inspecting its target.
    const previous = queues.get(windowId) || Promise.resolve();
    const work = previous.catch(() => undefined).then(async () => {
      const result = await execute(payload, sender, authorize, queuedAt, targetInspector, interaction);
      logTransport(payload, result);
      return result;
    });
    queues.set(windowId, work);
    void work.finally(() => { if (queues.get(windowId) === work) queues.delete(windowId); }).catch(() => undefined);
    return work;
  }

  chrome.debugger?.onDetach?.addListener((source) => {
    const session = sessions.get(source.tabId);
    if (session) session.detached = true;
  });
  globalThis.GlaTrustedInput = { build: BUILD, capabilities: CAPABILITIES, dispatch, logTransport,
    capturePublicLoginShell: (payload, sender, authorize) => dispatch({ ...payload, action: "capture" }, sender, authorize)
  };
})();
