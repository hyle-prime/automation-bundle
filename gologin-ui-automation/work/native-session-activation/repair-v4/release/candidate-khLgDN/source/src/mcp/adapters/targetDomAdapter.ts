import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import { BrowserActionError, guardCdpEndpoint } from "./cdpAdapter.js";

type Options = { allowedOrigins: string[]; fixtureNonce?: string; timeoutMs?: number; fullControl?: boolean; enableTrustedInput?: boolean };
type TargetInfo = { targetId: string; type: string; url: string; title?: string };
type Tab = { targetId: string; owned: boolean; sessionId?: string; blocked: boolean; objectId?: string; snapshotId?: string };
type Pending = { resolve: (value: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> };
// CDP Frame.url excludes the fragment; same-document navigation exposes it separately.
const frameUrl = (frame: { url: string; urlFragment?: string }): string => frame.url + (frame.urlFragment ?? "");

// Fixed program runs in a verified target isolated world. Existing pages require explicit
// fullControl opt-in; it never sets reference attributes or executes caller-provided code.
const DOM_PROGRAM = String.raw`function(operation, payload, expectedOrigin, nonce) {
  if (location.origin !== expectedOrigin) throw new Error('Origin changed');
  if (nonce !== null && document.body?.dataset.mcpFixture !== nonce) throw new Error('Fixture nonce mismatch');
  if (operation === 'probe') return { ready: document.readyState !== 'loading', url:location.href };
  if (operation === 'verify') return { text: !payload.text || (document.body?.innerText || '').includes(payload.text), url: location.href };
  if (operation === 'scroll') { const before = scrollY; scrollBy(0, payload.deltaY); return { verified: scrollY !== before || payload.deltaY === 0 }; }
  if (operation === 'keypress') {
    const modifiers = payload.modifiers;
    // One keydown only: extension content hotkeys may react to either keydown
    // or keyup. A second event can become a duplicate operation.
    document.dispatchEvent(new KeyboardEvent('keydown', { key:payload.key, code:payload.code, ctrlKey:Boolean(modifiers & 2), shiftKey:Boolean(modifiers & 8), altKey:Boolean(modifiers & 1), metaKey:Boolean(modifiers & 4), bubbles:true, composed:true, cancelable:true, repeat:false }));
    return { verified:false, transport:'dom', trusted:false };
  }
  if (this.document !== document) throw new Error('Stale document');
  const fingerprint = node => JSON.stringify([node.tagName, node.getAttribute('type'), node.id, node.getAttribute('name'), node.getAttribute('href'), node.getAttribute('aria-label'), node.getAttribute('placeholder'), node.getAttribute('role'), node.getAttribute('disabled'), node.getAttribute('readonly')]);
  if (operation === 'snapshot') {
    this.nodes.clear(); this.snapshotId = payload.snapshotId;
    const elements = [];
    const nodes = [...document.querySelectorAll('button,a[href],input:not([type=hidden]),select,textarea,[role],[contenteditable=true]')];
    for (const node of nodes) {
      if (elements.length >= 200) break;
      if (!node.getClientRects().length || getComputedStyle(node).visibility === 'hidden') continue;
      const tag = node.tagName.toLowerCase(); const type = node.getAttribute('type') || undefined;
      const role = node.getAttribute('role') || ({button:'button',a:'link',select:'combobox',textarea:'textbox'})[tag] || (tag === 'input' ? ({checkbox:'checkbox',radio:'radio',submit:'button',button:'button'})[type] || 'textbox' : tag);
      const name = (node.getAttribute('aria-label') || node.labels?.[0]?.textContent || node.getAttribute('placeholder') || (['input','textarea'].includes(tag) || node.isContentEditable ? '' : node.textContent) || '').trim().slice(0,200);
      const ref = payload.snapshotId + ':' + elements.length;
      this.nodes.set(ref, {node, fingerprint:fingerprint(node), name});
      elements.push({ref,role:String(role).slice(0,100),name,tag,type:type?.slice(0,100)});
    }
    const texts = []; let length = 0;
    const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode()) && length < 16000) {
      const parent = node.parentElement;
      if (parent && !parent.closest('input,textarea,script,style,[contenteditable=true]') && parent.getClientRects().length && getComputedStyle(parent).visibility !== 'hidden') { const value = node.textContent || ''; texts.push(value); length += value.length; }
    }
    return { elements, text:texts.join(' ').replace(/\s+/g,' ').slice(0,16000) };
  }
  if (payload.snapshotId !== this.snapshotId) throw new Error('Stale snapshot');
  const entry = this.nodes.get(payload.ref);
  if (!entry || !entry.node.isConnected || entry.node.ownerDocument !== document || fingerprint(entry.node) !== entry.fingerprint) throw new Error('Stale target');
  const node = entry.node;
  const tag = node.tagName.toLowerCase();
  const currentName = (node.getAttribute('aria-label') || node.labels?.[0]?.textContent || node.getAttribute('placeholder') || (['input','textarea'].includes(tag) || node.isContentEditable ? '' : node.textContent) || '').trim().slice(0,200);
  if (currentName !== entry.name || !node.getClientRects().length || node.disabled || node.readOnly) throw new Error('Target is not actionable');
  if (operation === 'validate') return { tag, href:node.getAttribute('href') };
  if (operation === 'fill') {
    if (!['input','textarea'].includes(tag)) throw new Error('Unsupported fill target');
    const prototype = tag === 'input' ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(prototype, 'value').set;
    setter.call(node, payload.value);
    node.dispatchEvent(new Event('input',{bubbles:true})); node.dispatchEvent(new Event('change',{bubbles:true}));
    return {verified:node.value === payload.value};
  }
  if (operation === 'select') {
    if (tag !== 'select' || ![...node.options].some(option => option.value === payload.value)) throw new Error('Unsupported selection');
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(node,payload.value);
    node.dispatchEvent(new Event('input',{bubbles:true})); node.dispatchEvent(new Event('change',{bubbles:true}));
    return {verified:node.value === payload.value};
  }
  if (operation === 'click') { node.click(); return {verified:false}; }
  throw new Error('Unsupported DOM operation');
}`;

function parseKeypress(raw: unknown): { key: string; code: string; windowsVirtualKeyCode: number; modifiers: number } {
  if (typeof raw !== "string" || raw.length > 80) throw new Error("Invalid keypress");
  const parts = raw.split("+");
  const modifiersByName: Record<string, number> = { Alt: 1, Ctrl: 2, Meta: 4, Shift: 8 };
  let modifiers = 0;
  for (const modifier of parts.slice(0, -1)) {
    const flag = modifiersByName[modifier];
    if (!flag || (modifiers & flag)) throw new Error("Invalid keypress modifier");
    modifiers |= flag;
  }
  const name = parts.at(-1)!;
  const named: Record<string, [string, string, number]> = {
    Enter: ["Enter", "Enter", 13], Tab: ["Tab", "Tab", 9], Escape: ["Escape", "Escape", 27],
    Backspace: ["Backspace", "Backspace", 8], Delete: ["Delete", "Delete", 46], Space: [" ", "Space", 32],
    ArrowLeft: ["ArrowLeft", "ArrowLeft", 37], ArrowUp: ["ArrowUp", "ArrowUp", 38],
    ArrowRight: ["ArrowRight", "ArrowRight", 39], ArrowDown: ["ArrowDown", "ArrowDown", 40],
    Home: ["Home", "Home", 36], End: ["End", "End", 35], PageUp: ["PageUp", "PageUp", 33], PageDown: ["PageDown", "PageDown", 34]
  };
  let value = named[name];
  if (/^[A-Za-z]$/.test(name)) value = [modifiers & 8 ? name.toUpperCase() : name.toLowerCase(), `Key${name.toUpperCase()}`, name.toUpperCase().charCodeAt(0)];
  if (/^[0-9]$/.test(name)) value = [modifiers & 8 ? ")!@#$%^&*("[Number(name)] : name, `Digit${name}`, name.charCodeAt(0)];
  if (/^F([1-9]|1[0-2])$/.test(name)) value = [name, name, 111 + Number(name.slice(1))];
  if (!value) throw new Error("Unsupported keypress key");
  return { key: value[0], code: value[1], windowsVirtualKeyCode: value[2], modifiers };
}

export class TargetDomAdapter {
  readonly capability: string;
  private socket?: WebSocket;
  private sequence = 0;
  private readonly pending = new Map<number, Pending>();
  private readonly tabsById = new Map<string, Tab>();
  private readonly secretValues = new Set<string>();
  private readonly origins: Set<string>;
  private readonly timeout: number;
  constructor(private readonly options: Options) {
    this.capability = options.fullControl ? "session-target-cdp-dom" : "owned-target-cdp-dom";
    if (!Array.isArray(options.allowedOrigins)) throw new Error("Target DOM adapter requires an origin allowlist");
    this.origins = new Set(options.allowedOrigins.map(raw => {
      const url = new URL(raw);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.origin !== raw) throw new Error("Allowlist entries must be exact HTTP origins");
      if (!options.fullControl && ["chatgpt.com", "openai.com"].some(domain => url.hostname === domain || url.hostname.endsWith(`.${domain}`))) throw new Error("Protected origin cannot be allowlisted");
      return url.origin;
    }));
    this.timeout = options.timeoutMs ?? 10_000;
    if (!Number.isFinite(this.timeout) || this.timeout < 100 || this.timeout > 60_000) throw new Error("Invalid target DOM timeout");
  }
  private guard(raw: string): URL {
    const url = new URL(raw);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || (!this.options.fullControl && !this.origins.has(url.origin))) throw new Error("Target origin is not allowed");
    return url;
  }
  private redact(value: string) { for (const secret of this.secretValues) if (secret) value = value.split(secret).join("[redacted]"); return value.replace(/\bBearer\s+[\w.\-]+/gi, "Bearer [redacted]"); }
  private safeUrl(raw: string) { try { const url = new URL(raw); url.username = ""; url.password = ""; url.search = ""; url.hash = ""; return this.redact(url.href); } catch { return "<unavailable>"; } }
  private command(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<any> {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return Promise.reject(new Error("CDP transport is disconnected"));
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error("CDP command timeout")); }, this.timeout);
      this.pending.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }), error => {
        if (error) { clearTimeout(timer); this.pending.delete(id); reject(new Error("CDP send failed")); }
      });
    });
  }
  async connect(endpoint: string): Promise<void> {
    if (this.socket) throw new Error("Target DOM adapter already connected");
    const endpointUrl = guardCdpEndpoint(endpoint);
    const metadataUrl = new URL("/json/version", endpointUrl);
    metadataUrl.protocol = ["https:", "wss:"].includes(endpointUrl.protocol) ? "https:" : "http:";
    const response = await fetch(metadataUrl, { redirect: "error", signal: AbortSignal.timeout(this.timeout) });
    if (!response.ok) throw new Error("CDP browser metadata is unavailable");
    const metadata = await response.json();
    const websocket = guardCdpEndpoint(String(metadata.webSocketDebuggerUrl));
    if (!["ws:", "wss:"].includes(websocket.protocol) || websocket.port !== endpointUrl.port || !/^\/devtools\/browser\/[^/]+$/.test(websocket.pathname) || websocket.search || websocket.hash) throw new Error("Invalid CDP browser websocket identity");
    const socket = new WebSocket(websocket.href, { handshakeTimeout: this.timeout, followRedirects: false, maxPayload: 2 * 1024 * 1024 });
    this.socket = socket;
    socket.on("message", raw => {
      let message: any; try { message = JSON.parse(raw.toString()); } catch { return; }
      const pending = this.pending.get(message.id); if (!pending) return;
      clearTimeout(pending.timer); this.pending.delete(message.id);
      if (message.error) pending.reject(new Error("CDP command rejected")); else pending.resolve(message.result);
    });
    socket.on("close", () => { for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(new Error("CDP transport closed")); } this.pending.clear(); });
    socket.on("error", () => {});
    try {
      await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", () => reject(new Error("CDP websocket connection failed"))); });
      await this.tabs();
    } catch { await this.disconnect(); throw new Error("Target DOM connection failed"); }
  }
  async tabs(): Promise<Array<{ tabId: string; url: string; title: string; owned: boolean }>> {
    const result = await this.command("Target.getTargets");
    const entries = [];
    for (const target of result.targetInfos as TargetInfo[]) {
      if (target.type !== "page") continue;
      let entry = Array.from(this.tabsById.entries()).find(([, tab]) => tab.targetId === target.targetId);
      if (!entry) { entry = [randomUUID(), { targetId: target.targetId, owned: false, blocked: false }]; this.tabsById.set(...entry); }
      entries.push({ tabId: entry[0], url: this.safeUrl(target.url), title: this.redact(String(target.title ?? "").slice(0, 500)), owned: entry[1].owned });
    }
    return entries;
  }
  private actionable(tabId: string): Tab { const tab = this.tabsById.get(tabId); if (!tab || tab.blocked || (!tab.owned && !this.options.fullControl)) throw new Error("Only owned, allowed targets are actionable unless full control is enabled"); return tab; }
  private owned(tabId: string): Tab { const tab = this.tabsById.get(tabId); if (!tab?.owned || tab.blocked) throw new Error("Only owned, allowed targets are actionable"); return tab; }
  private async info(tab: Tab): Promise<TargetInfo> { return (await this.command("Target.getTargetInfo", { targetId: tab.targetId })).targetInfo; }
  private async block(tab: Tab) {
    tab.blocked = true; tab.objectId = undefined; tab.snapshotId = undefined;
    if (tab.sessionId) { const sessionId = tab.sessionId; tab.sessionId = undefined; await this.command("Target.detachFromTarget", { sessionId }).catch(() => {}); }
  }
  private async prepare(tab: Tab): Promise<{ contextId: number; origin: string; url: string }> {
    const metadata = await this.info(tab);
    let url: URL;
    try { if (metadata.type !== "page" || metadata.targetId !== tab.targetId) throw new Error("Unexpected target identity"); url = this.guard(metadata.url); }
    catch { await this.block(tab); throw new Error("Owned target left the allowed origin"); }
    if (!tab.sessionId) tab.sessionId = (await this.command("Target.attachToTarget", { targetId: tab.targetId, flatten: true })).sessionId;
    const tree = (await this.command("Page.getFrameTree", {}, tab.sessionId)).frameTree;
    const frames = [tree];
    try {
      // Only the main document is instrumented. Opaque or cross-origin child
      // frames must not disable main-document control in full mode.
      if (this.options.fullControl) this.guard(tree.frame.url);
      else while (frames.length) { const current = frames.pop(); this.guard(current.frame.url); for (const child of current.childFrames ?? []) frames.push(child); }
      if (new URL(tree.frame.url).origin !== url.origin) throw new Error("Main frame changed origin");
    } catch { await this.block(tab); throw new Error("Owned target has an unapproved frame"); }
    // Re-check metadata immediately before creating the isolated execution world.
    const latest = await this.info(tab);
    if (latest.url !== metadata.url) throw new Error("Target navigated during verification");
    const world = await this.command("Page.createIsolatedWorld", { frameId: tree.frame.id, worldName: "gpm-mcp-owned-target" }, tab.sessionId);
    return { contextId: world.executionContextId, origin: url.origin, url: metadata.url };
  }
  private async dom(tab: Tab, operation: string, payload: Record<string, unknown> = {}, registry = false): Promise<any> {
    const prepared = await this.prepare(tab);
    if (registry && !tab.objectId) throw new Error("Observe before referencing a target");
    const result = await this.command("Runtime.callFunctionOn", {
      functionDeclaration: DOM_PROGRAM,
      arguments: [{ value: operation }, { value: payload }, { value: prepared.origin }, { value: this.options.fixtureNonce ?? null }],
      returnByValue: true,
      ...(registry ? { objectId: tab.objectId } : { executionContextId: prepared.contextId })
    }, tab.sessionId);
    if (result.exceptionDetails) throw new Error("Owned DOM verification rejected");
    return result.result?.value;
  }
  private async clear(tab: Tab) {
    const objectId = tab.objectId; tab.objectId = undefined; tab.snapshotId = undefined;
    if (objectId && tab.sessionId) {
      try { this.guard((await this.info(tab)).url); }
      catch { await this.block(tab); return; }
      await this.command("Runtime.releaseObject", { objectId }, tab.sessionId).catch(() => {});
    }
  }
  private async ready(tab: Tab, navigation?: { url: string; frameId: string; loaderId: string }) {
    const deadline = Date.now() + this.timeout;
    while (Date.now() < deadline) {
      const metadata = await this.info(tab);
      if (metadata.url !== "about:blank" && metadata.url !== "") {
        try { this.guard(metadata.url); } catch { await this.block(tab); throw new Error("Owned target left the allowed origin"); }
        if (navigation) {
          if (metadata.url !== navigation.url || !tab.sessionId) {
            await new Promise(resolve => setTimeout(resolve, Math.min(100, Math.max(1, deadline - Date.now()))));
            continue;
          }
          const frame = (await this.command("Page.getFrameTree", {}, tab.sessionId)).frameTree.frame;
          // A same-document navigation omits loaderId in Page.navigate. Its loader
          // must remain the pre-navigation loader; a new document must match the reply.
          if (frame.id !== navigation.frameId || frame.loaderId !== navigation.loaderId || frameUrl(frame) !== navigation.url) {
            await new Promise(resolve => setTimeout(resolve, Math.min(100, Math.max(1, deadline - Date.now()))));
            continue;
          }
        }
        try {
          const probe = await this.dom(tab, "probe");
          if (probe?.ready && (!navigation || probe.url === navigation.url)) {
            if (navigation) {
              const frame = (await this.command("Page.getFrameTree", {}, tab.sessionId)).frameTree.frame;
              if (frame.id !== navigation.frameId || frame.loaderId !== navigation.loaderId || frameUrl(frame) !== navigation.url) continue;
            }
            return;
          }
        }
        catch { if (tab.blocked) throw new Error("Owned target is blocked"); }
      }
      await new Promise(resolve => setTimeout(resolve, Math.min(100, Math.max(1, deadline - Date.now()))));
    }
    throw new Error("Owned target readiness timeout");
  }
  async createTab(url?: string): Promise<{ tabId: string }> {
    if (!url) throw new Error("Owned target creation requires an allowed URL");
    this.guard(url);
    let tab: Tab | undefined;
    try {
      const created = await this.command("Target.createTarget", { url });
      const tabId = randomUUID(); tab = { targetId: created.targetId, owned: true, blocked: false }; this.tabsById.set(tabId, tab);
      await this.ready(tab);
      return { tabId };
    } catch { throw new BrowserActionError("Owned target creation dispatched; outcome unconfirmed", true); }
  }
  async closeTab(tabId: string): Promise<void> {
    const tab = this.owned(tabId);
    await this.dom(tab, "probe"); // Includes current metadata, every frame and nonce before close.
    try {
      const result = await this.command("Target.closeTarget", { targetId: tab.targetId });
      if (!result.success) throw new Error("Owned target close was not confirmed");
      this.tabsById.delete(tabId);
    } catch { throw new BrowserActionError("Owned target close dispatched; outcome unconfirmed", true); }
  }
  async diagnosticsTarget(tabId: string): Promise<{ targetId: string; url: string }> {
    if (!this.options.fullControl) throw new Error("Diagnostics on existing targets requires full control");
    const tab = this.actionable(tabId);
    const metadata = await this.info(tab);
    if (metadata.type !== "page" || metadata.targetId !== tab.targetId) throw new Error("Unexpected target identity");
    this.guard(metadata.url);
    return { targetId: metadata.targetId, url: metadata.url };
  }
  async snapshot(tabId: string) {
    const tab = this.actionable(tabId); await this.clear(tab);
    const prepared = await this.prepare(tab);
    const registry = await this.command("Runtime.evaluate", {
      expression: `(() => { if (location.origin !== ${JSON.stringify(prepared.origin)}) throw new Error('Origin changed'); if (${JSON.stringify(this.options.fixtureNonce ?? null)} !== null && document.body?.dataset.mcpFixture !== ${JSON.stringify(this.options.fixtureNonce ?? null)}) throw new Error('Fixture nonce mismatch'); return { document, nodes:new Map(), snapshotId:null }; })()`,
      contextId: prepared.contextId, returnByValue: false
    }, tab.sessionId);
    if (registry.exceptionDetails || !registry.result?.objectId) throw new Error("Owned snapshot context rejected");
    tab.objectId = registry.result.objectId;
    const snapshotId = randomUUID();
    try {
      const observed = await this.dom(tab, "snapshot", { snapshotId }, true); tab.snapshotId = snapshotId;
      return { snapshotId, url: this.safeUrl((await this.info(tab)).url), text: this.redact(observed.text), elements: observed.elements.map((element: any) => ({ ...element, name: this.redact(element.name) })) };
    } catch { await this.clear(tab); throw new Error("Owned snapshot verification failed"); }
  }
  private async verify(tab: Tab, expect: { text?: string; url?: string }, timeoutMs: number) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const observed = await this.dom(tab, "verify", { text: expect.text });
      if (observed.text && (!expect.url || observed.url === expect.url)) return;
      await new Promise(resolve => setTimeout(resolve, Math.min(100, Math.max(1, deadline - Date.now()))));
    }
    throw new Error("Owned DOM postcondition timeout");
  }
  async action(tabId: string, action: any, snapshotId?: string): Promise<Record<string, unknown>> {
    let dispatched = false; let tab: Tab | undefined;
    try {
      tab = this.actionable(tabId);
      let verified = false;
      switch (action.type) {
        case "navigate": {
          const destination = this.guard(action.url).href; await this.dom(tab, "probe"); await this.clear(tab);
          const previous = (await this.command("Page.getFrameTree", {}, tab.sessionId)).frameTree.frame;
          dispatched = true;
          const result = await this.command("Page.navigate", { url: destination }, tab.sessionId);
          if (result.errorText || !result.frameId || result.isDownload) throw new Error("Navigation rejected");
          const loaderId = result.loaderId ?? previous.loaderId;
          if (!loaderId || result.frameId !== previous.id) throw new Error("Navigation identity unconfirmed");
          await this.ready(tab, { url: destination, frameId: result.frameId, loaderId }); verified = true; break;
        }
        case "fill": case "select": case "click": {
          if (!snapshotId || tab.snapshotId !== snapshotId) throw new Error("Stale snapshot");
          const payload = { ref: action.ref, value: action.value, snapshotId };
          const target = await this.dom(tab, "validate", payload, true);
          if (action.type === "click" && target.href) this.guard(new URL(target.href, (await this.info(tab)).url).href);
          if (action.expect?.url) this.guard(action.expect.url);
          if (action.type === "fill") this.secretValues.add(String(action.value));
          dispatched = true;
          const result = await this.dom(tab, action.type, payload, true);
          verified = Boolean(result?.verified);
          await this.clear(tab);
          if (action.type === "click" && (action.expect?.text || action.expect?.url)) { await this.verify(tab, action.expect, this.timeout); verified = true; }
          break;
        }
        case "keypress": {
          if (!this.options.fullControl) throw new Error("Keyboard input requires full control");
          const transport = action.transport ?? "trusted";
          if (!["dom", "trusted"].includes(transport)) throw new Error("Unsupported keyboard transport");
          if (transport === "trusted" && !this.options.enableTrustedInput) throw new Error("Trusted input is disabled");
          const key = parseKeypress(action.key);
          await this.dom(tab, "probe"); await this.clear(tab);
          if (action.expect?.url) this.guard(action.expect.url);
          dispatched = true;
          if (transport === "dom") await this.dom(tab, "keypress", key);
          else {
            await this.command("Input.dispatchKeyEvent", { type: "rawKeyDown", ...key }, tab.sessionId);
            await this.command("Input.dispatchKeyEvent", { type: "keyUp", ...key }, tab.sessionId);
          }
          // Dispatch alone cannot prove an extension command or browser shortcut ran.
          if (action.expect?.text || action.expect?.url) { await this.verify(tab, action.expect, this.timeout); verified = true; }
          break;
        }
        case "scroll":
          if (!Number.isFinite(action.deltaY) || Math.abs(action.deltaY) > 10_000) throw new Error("Invalid scroll delta");
          await this.dom(tab, "probe"); dispatched = true; verified = Boolean((await this.dom(tab, "scroll", { deltaY: action.deltaY }))?.verified); await this.clear(tab); break;
        case "wait":
          if (typeof action.text !== "string" || !action.text || action.text.length > 500) throw new Error("Invalid wait text");
          await this.verify(tab, { text: action.text }, Math.min(this.timeout, action.timeoutMs ?? this.timeout)); verified = true; break;
        default: throw new Error("Unsupported owned DOM action");
      }
      await this.dom(tab, "probe");
      return { verified, dispatched, postcondition: verified ? "confirmed" : "unconfirmed", url: this.safeUrl((await this.info(tab)).url), capability: this.capability };
    } catch { if (dispatched && tab) await this.clear(tab); throw new BrowserActionError(dispatched ? "Owned DOM action dispatched; outcome unconfirmed" : "Owned DOM action rejected before dispatch", dispatched); }
  }
  async disconnect(): Promise<void> {
    for (const tab of this.tabsById.values()) if (tab.sessionId) {
      const sessionId = tab.sessionId; tab.sessionId = undefined;
      await this.command("Target.detachFromTarget", { sessionId }).catch(() => {});
    }
    this.tabsById.clear();
    const socket = this.socket; this.socket = undefined;
    if (socket) { socket.close(); if (socket.readyState !== WebSocket.CLOSED) await new Promise<void>(resolve => { const timer = setTimeout(() => { socket.terminate(); resolve(); }, 1000); socket.once("close", () => { clearTimeout(timer); resolve(); }); }); }
  }
}
