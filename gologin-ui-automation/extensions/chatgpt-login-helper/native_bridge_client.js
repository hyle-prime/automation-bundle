(function (root) {
  "use strict";

  const DEFAULT_CHANNELS = Object.freeze({
    control: { timeoutMs: 12_000, idleMs: 30_000 },
    slowUi: { timeoutMs: 30_000, idleMs: 30_000 },
    screenshot: { timeoutMs: 30_000, idleMs: 30_000 }
  });

  function channelForPath(path) {
    if (path === "/claim-screenshot") return "screenshot";
    if (path === "/registration-window-activation" || path === "/registration-birthdate-input") return "slowUi";
    return "control";
  }

  function nativeReason(prefix, value) {
    const detail = String(value || "error").replace(/\s+/g, " ").slice(0, 64);
    return { ok: false, reason: `native_${prefix}_${detail}` };
  }

  function createPersistentNativeClient(options) {
    const runtime = options.runtime;
    const hostName = options.hostName;
    const maxPending = Number.isInteger(options.maxPending) && options.maxPending > 0
      ? options.maxPending : 64;
    const channelSettings = { ...DEFAULT_CHANNELS, ...(options.channels || {}) };
    const setTimer = options.setTimeout || root.setTimeout.bind(root);
    const clearTimer = options.clearTimeout || root.clearTimeout.bind(root);
    const defer = options.defer || (callback => Promise.resolve().then(callback));
    const states = new Map();

    function stateFor(name) {
      let state = states.get(name);
      if (!state) {
        state = { name, generation: 0, port: null, active: null, queue: [], idleTimer: undefined };
        states.set(name, state);
      }
      return state;
    }

    function finishActive(state, response) {
      const active = state.active;
      if (!active) return;
      state.active = null;
      clearTimer(active.timer);
      active.resolve(response);
    }

    function invalidate(state, generation, response) {
      if (generation !== state.generation) return;
      const port = state.port;
      clearTimer(state.idleTimer);
      state.idleTimer = undefined;
      state.generation += 1;
      state.port = null;
      finishActive(state, response);
      try { port?.disconnect(); } catch {}
      defer(() => pump(state));
    }

    function connect(state) {
      clearTimer(state.idleTimer);
      state.idleTimer = undefined;
      const generation = state.generation + 1;
      const port = runtime.connectNative(hostName);
      state.generation = generation;
      state.port = port;
      port.onMessage.addListener((response) => {
        if (state.generation !== generation || state.port !== port || !state.active) return;
        finishActive(state, response || { ok: false, reason: "native_no_response" });
        defer(() => pump(state));
      });
      port.onDisconnect.addListener(() => {
        if (state.generation !== generation || state.port !== port) return;
        const message = runtime.lastError?.message;
        invalidate(state, generation, nativeReason("disconnected", message));
      });
      return port;
    }

    function scheduleIdleDisconnect(state) {
      if (!state.port || state.active || state.queue.length || state.idleTimer !== undefined) return;
      const generation = state.generation;
      const idleMs = Number(channelSettings[state.name]?.idleMs) || DEFAULT_CHANNELS.control.idleMs;
      state.idleTimer = setTimer(() => {
        state.idleTimer = undefined;
        if (state.generation === generation && state.port && !state.active && state.queue.length === 0) {
          invalidate(state, generation, { ok: false, reason: "native_idle_disconnect" });
        }
      }, idleMs);
    }

    function pump(state) {
      if (state.active) return;
      if (state.queue.length === 0) { scheduleIdleDisconnect(state); return; }
      clearTimer(state.idleTimer);
      state.idleTimer = undefined;
      const item = state.queue.shift();
      let port = state.port;
      try {
        if (!port) port = connect(state);
      } catch (error) {
        item.resolve(nativeReason("connect", error?.message));
        defer(() => pump(state));
        return;
      }

      const generation = state.generation;
      const timeoutMs = Number(channelSettings[state.name]?.timeoutMs) || DEFAULT_CHANNELS.control.timeoutMs;
      const active = { ...item, timer: undefined };
      state.active = active;
      active.timer = setTimer(() => {
        if (state.generation !== generation || state.active !== active) return;
        invalidate(state, generation, { ok: false, reason: "native_timeout" });
      }, timeoutMs);
      try {
        port.postMessage({ path: item.path, payload: item.payload });
      } catch (error) {
        invalidate(state, generation, nativeReason("post", error?.message));
      }
    }

    function request(path, payload) {
      const state = stateFor(channelForPath(path));
      if (state.queue.length + (state.active ? 1 : 0) >= maxPending) {
        return Promise.resolve({ ok: false, reason: "native_queue_full" });
      }
      return new Promise(resolve => {
        state.queue.push({ path, payload, resolve });
        pump(state);
      });
    }

    return { request, channelForPath };
  }

  function createNativeBridgeTransport(options) {
    const runtime = options.runtime;
    if (typeof runtime?.connectNative === "function") return createPersistentNativeClient(options);
    return {
      request(path, payload) {
        return new Promise(resolve => {
          if (typeof runtime?.sendNativeMessage !== "function") {
            resolve({ ok: false, reason: "native_unavailable" });
            return;
          }
          runtime.sendNativeMessage(options.hostName, { path, payload }, (response) => {
            const runtimeError = runtime.lastError;
            if (runtimeError) {
              resolve({ ok: false, reason: "native_" + String(runtimeError.message || "error").slice(0, 64) });
              return;
            }
            resolve(response || { ok: false, reason: "native_no_response" });
          });
        });
      },
      channelForPath
    };
  }

  root.GlaNativeBridgeClient = { createPersistentNativeClient, createNativeBridgeTransport, channelForPath };
})(globalThis);
