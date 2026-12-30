import { randomUUID } from "node:crypto";
import { chromium, type Browser, type Page, type Locator, type ElementHandle, type JSHandle, type Route } from "playwright";

export class BrowserActionError extends Error {
  constructor(message: string, public readonly dispatched: boolean) { super(message); this.name = "BrowserActionError"; }
}

export function guardBrowserUrl(raw: string, legacyV3 = false, allowedOrigins?: string[]): URL {
  const url = new URL(raw);
  if (url.href === "about:blank") return url;
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("Unsupported browser URL");
  const host = url.hostname.toLowerCase();
  if (legacyV3 && ["chatgpt.com", "openai.com"].some(domain => host === domain || host.endsWith(`.${domain}`))) throw new Error("Legacy v3 protected domain");
  if (allowedOrigins && !allowedOrigins.includes(url.origin)) throw new Error("Browser origin is not allowed");
  return url;
}

export function guardCdpEndpoint(raw: string): URL {
  const url = new URL(raw.includes("://") ? raw : `http://${raw}`);
  if (!["http:", "https:", "ws:", "wss:"].includes(url.protocol) || url.username || url.password || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) throw new Error("CDP endpoint must be loopback");
  return url;
}

type Target = { locator: Locator; handle: ElementHandle; fingerprint: string };
type Observation = { id: string; url: string; document: JSHandle; targets: Map<string, Target> };
type Tab = { page: Page; owned: boolean; observation?: Observation; route: (route: Route) => Promise<void>; blocked: boolean };
type Options = { legacyV3?: boolean; allowedOrigins?: string[]; timeoutMs?: number };

export class CdpAdapter {
  private browser?: Browser;
  private readonly entries = new Map<string, Tab>();
  private readonly secrets = new Set<string>();
  constructor(private readonly options: Options = {}) {}
  private guard(url: string) { return guardBrowserUrl(url, this.options.legacyV3, this.options.allowedOrigins); }
  private redact(text: string): string {
    for (const secret of this.secrets) if (secret) text = text.split(secret).join("[redacted]");
    return text.replace(/\b(?:Bearer\s+)[\w.\-]+/gi, "Bearer [redacted]");
  }
  private safeUrl(raw: string): string { const url = new URL(raw); url.username = ""; url.password = ""; url.search = ""; url.hash = ""; return this.redact(url.href); }
  private async guardPage(tab: Tab) {
    if (tab.blocked) throw new Error("A browser destination was blocked; reconnect after reviewing tabs");
    for (const frame of tab.page.frames()) this.guard(frame.url());
  }
  private async register(page: Page, owned: boolean): Promise<string> {
    for (const [id, tab] of this.entries) if (tab.page === page) return id;
    const id = randomUUID();
    const tab: Tab = { page, owned, blocked: false, route: async route => {
      if (route.request().isNavigationRequest()) {
        try { this.guard(route.request().url()); } catch { tab.blocked = true; await route.abort("blockedbyclient"); return; }
      }
      await route.continue();
    } };
    await this.guardPage(tab);
    await page.route("**/*", tab.route);
    this.entries.set(id, tab);
    return id;
  }
  async connect(endpoint: string): Promise<void> {
    if (this.browser) throw new Error("Adapter already connected");
    const url = guardCdpEndpoint(endpoint);
    const discovery = new URL("/json/list", url); discovery.protocol = url.protocol === "wss:" || url.protocol === "https:" ? "https:" : "http:";
    const deadline = Date.now() + (this.options.timeoutMs ?? 10_000);
    let response: Response | undefined;
    while (Date.now() < deadline) {
      try {
        const candidate = await fetch(discovery, { redirect: "error", signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())) });
        if (candidate.ok) { response = candidate; break; }
        await candidate.body?.cancel();
      } catch (error) {
        const cause = error instanceof Error ? error.cause : undefined;
        if (cause instanceof Error && /redirect/i.test(cause.message)) throw new Error("CDP discovery redirect rejected");
      }
      const remaining = deadline - Date.now();
      if (remaining > 0) await new Promise(resolve => setTimeout(resolve, Math.min(100, remaining)));
    }
    if (!response) throw new Error("CDP readiness timeout");
    const targets: unknown = await response.json();
    if (!Array.isArray(targets)) throw new Error("Invalid CDP discovery response");
    for (const target of targets) if (target.type === "page" || target.type === "iframe") this.guard(String(target.url));
    if (Date.now() >= deadline) throw new Error("CDP readiness timeout");
    this.browser = await chromium.connectOverCDP(url.href, { timeout: Math.max(1, deadline - Date.now()) });
    try { for (const context of this.browser.contexts()) for (const page of context.pages()) await this.register(page, false); }
    catch (error) { await this.disconnect(); throw error; }
  }
  private tab(id: string): Tab { const tab = this.entries.get(id); if (!tab || tab.page.isClosed()) throw new Error("Unknown or closed tab"); return tab; }
  async tabs() {
    if (!this.browser) throw new Error("Adapter is not connected");
    for (const context of this.browser.contexts()) for (const page of context.pages()) await this.register(page, false);
    const result = [];
    for (const [tabId, tab] of this.entries) if (!tab.page.isClosed()) { await this.guardPage(tab); result.push({ tabId, url: this.safeUrl(tab.page.url()), title: this.redact((await tab.page.title()).slice(0, 500)), owned: tab.owned }); }
    return result;
  }
  async createTab(url = "about:blank") {
    this.guard(url);
    const contexts = this.browser?.contexts();
    if (!contexts || contexts.length !== 1) throw new Error("A single browser context is required to create tabs");
    let tabId: string | undefined;
    try {
      const page = await contexts[0].newPage();
      try { tabId = await this.register(page, true); }
      catch { await page.close().catch(() => {}); throw new BrowserActionError("Tab creation outcome unconfirmed", true); }
      if (url !== "about:blank") await this.action(tabId, { type: "navigate", url });
      return { tabId };
    } catch {
      if (tabId) await this.closeTab(tabId).catch(() => {});
      throw new BrowserActionError("Tab creation or navigation outcome unconfirmed", true);
    }
  }
  private async clearObservation(tab: Tab) {
    const old = tab.observation; tab.observation = undefined;
    if (old) await Promise.allSettled([old.document.dispose(), ...Array.from(old.targets.values(), target => target.handle.dispose())]);
  }
  async closeTab(tabId: string) {
    const tab = this.tab(tabId); if (!tab.owned) throw new Error("Only adapter-owned tabs may be closed");
    await this.clearObservation(tab);
    try { await tab.page.close(); this.entries.delete(tabId); }
    catch { throw new BrowserActionError("Tab close dispatched; outcome unconfirmed", true); }
  }
  async snapshot(tabId: string) {
    const tab = this.tab(tabId); await this.guardPage(tab); await this.clearObservation(tab);
    const page = tab.page;
    const document = await page.evaluateHandle(() => window.document);
    const observed = await page.evaluate(() => {
      const nodes = Array.from(window.document.querySelectorAll("button,a[href],input:not([type=hidden]),select,textarea,[role],[contenteditable=true]"));
      const elements = nodes.filter(node => node.getClientRects().length > 0).slice(0, 200).map(node => {
        const parts: string[] = [];
        for (let ancestor: Element | null = node; ancestor; ancestor = ancestor.parentElement) {
          const siblings: Element[] = ancestor.parentElement ? Array.from(ancestor.parentElement.children).filter(sibling => sibling.tagName === ancestor!.tagName) : [ancestor];
          parts.unshift(`${ancestor.tagName.toLowerCase()}:nth-of-type(${siblings.indexOf(ancestor) + 1})`);
        }
        const tag = node.tagName.toLowerCase();
        const name = (node.getAttribute("aria-label") || (node as HTMLInputElement).labels?.[0]?.textContent || node.getAttribute("placeholder") || (tag === "input" || tag === "textarea" || node.getAttribute("contenteditable") === "true" ? "" : node.textContent) || "").trim().slice(0, 200);
        const role = node.getAttribute("role") || ({ button: "button", a: "link", input: "textbox", select: "combobox", textarea: "textbox" } as Record<string, string>)[tag] || tag;
        const fingerprint = JSON.stringify([tag, node.getAttribute("type"), node.getAttribute("id"), node.getAttribute("name"), node.getAttribute("href"), node.getAttribute("aria-label"), name]);
        return { selector: parts.join(" > "), fingerprint, name, role, tag, type: node.getAttribute("type") || undefined };
      });
      // Read visible text without exposing form values or contenteditable contents.
      const walker = window.document.createTreeWalker(window.document.body || window.document.documentElement, NodeFilter.SHOW_TEXT);
      const texts: string[] = []; let node: Node | null;
      while ((node = walker.nextNode()) && texts.join(" ").length < 16_000) {
        const parent = node.parentElement;
        if (parent && !parent.closest("input,textarea,script,style,[contenteditable=true]") && parent.getClientRects().length) texts.push(node.textContent || "");
      }
      return { elements, text: texts.join(" ").replace(/\s+/g, " ").slice(0, 16_000) };
    });
    const targets = new Map<string, Target>(); const elements = [];
    for (const element of observed.elements) {
      const locator = page.locator(element.selector);
      if (await locator.count() !== 1) continue;
      const handle = await locator.elementHandle(); if (!handle) continue;
      const ref = randomUUID(); targets.set(ref, { locator, handle, fingerprint: element.fingerprint });
      elements.push({ ref, role: element.role, name: this.redact(element.name), tag: element.tag, type: element.type });
    }
    if (!await document.evaluate(doc => doc === window.document)) { await document.dispose(); throw new Error("Document changed during snapshot"); }
    const snapshotId = randomUUID(); tab.observation = { id: snapshotId, url: page.url(), document, targets };
    return { snapshotId, url: this.safeUrl(page.url()), text: this.redact(observed.text), elements };
  }
  private async target(tab: Tab, ref: string, snapshotId?: string): Promise<Locator> {
    const observation = tab.observation;
    if (!observation || observation.id !== snapshotId || observation.url !== tab.page.url() || !await observation.document.evaluate(doc => doc === window.document)) throw new Error("Stale snapshot; observe again");
    const target = observation.targets.get(ref);
    if (!target || await target.locator.count() !== 1 || !await target.locator.evaluate((element, original) => element === original && element.isConnected, target.handle)) throw new Error("Stale or ambiguous target");
    const fingerprint = await target.locator.evaluate(node => {
      const tag = node.tagName.toLowerCase();
      const name = (node.getAttribute("aria-label") || (node as HTMLInputElement).labels?.[0]?.textContent || node.getAttribute("placeholder") || (tag === "input" || tag === "textarea" || node.getAttribute("contenteditable") === "true" ? "" : node.textContent) || "").trim().slice(0, 200);
      return JSON.stringify([tag, node.getAttribute("type"), node.getAttribute("id"), node.getAttribute("name"), node.getAttribute("href"), node.getAttribute("aria-label"), name]);
    });
    if (fingerprint !== target.fingerprint) throw new Error("Target changed; observe again");
    return target.locator;
  }
  async action(tabId: string, action: any, snapshotId?: string): Promise<Record<string, unknown>> {
    let dispatched = false;
    try {
      const tab = this.tab(tabId); await this.guardPage(tab);
      const page = tab.page; const timeout = this.options.timeoutMs ?? 10_000;
      let verified = false;
      switch (action.type) {
        case "navigate": this.guard(action.url); dispatched = true; await page.goto(action.url, { timeout, waitUntil: "domcontentloaded" }); verified = true; break;
        case "fill": { const locator = await this.target(tab, action.ref, snapshotId); this.secrets.add(String(action.value)); dispatched = true; await locator.fill(action.value, { timeout }); verified = await locator.evaluate((node, expected) => node.getAttribute("contenteditable") === "true" ? node.textContent === expected : (node as HTMLInputElement).value === expected, action.value); break; }
        case "select": { const locator = await this.target(tab, action.ref, snapshotId); dispatched = true; await locator.selectOption(action.value, { timeout }); verified = await locator.inputValue({ timeout }).then(value => value === action.value); break; }
        case "click": {
          const locator = await this.target(tab, action.ref, snapshotId);
          const href = await locator.getAttribute("href"); if (href) this.guard(new URL(href, page.url()).href);
          if (action.expect?.url) this.guard(action.expect.url);
          dispatched = true; await locator.click({ timeout });
          if (action.expect?.text) await page.getByText(action.expect.text, { exact: false }).waitFor({ state: "visible", timeout });
          if (action.expect?.url) await page.waitForURL(action.expect.url, { timeout });
          verified = Boolean(action.expect?.text || action.expect?.url); break;
        }
        case "scroll": { if (!Number.isFinite(action.deltaY) || Math.abs(action.deltaY) > 100_000) throw new Error("Invalid scroll delta"); dispatched = true; const result = await page.evaluate(delta => { const before = window.scrollY; window.scrollBy(0, delta); return { before, after: window.scrollY }; }, action.deltaY as number); verified = result.before !== result.after || action.deltaY === 0; break; }
        case "wait": await page.getByText(action.text, { exact: false }).waitFor({ state: "visible", timeout: Math.min(action.timeoutMs ?? timeout, 60_000) }); verified = true; break;
        default: throw new Error("Unsupported browser action");
      }
      await this.guardPage(tab);
      if (dispatched) await this.clearObservation(tab);
      return { verified, dispatched, url: this.safeUrl(page.url()) };
    } catch (error) {
      if (dispatched) { const tab = this.entries.get(tabId); if (tab) await this.clearObservation(tab); }
      // Playwright errors can include entered secrets and full URLs; expose a bounded safe category.
      throw new BrowserActionError(dispatched ? "Browser action dispatched; outcome unconfirmed" : "Browser action rejected before dispatch", dispatched);
    }
  }
  async disconnect() {
    for (const tab of this.entries.values()) { await this.clearObservation(tab); if (!tab.page.isClosed()) await tab.page.unroute("**/*", tab.route).catch(() => {}); }
    this.entries.clear(); const browser = this.browser; this.browser = undefined;
    // Connected CDP Browser.close disconnects the client; no created BrowserContexts are closed.
    if (browser) await browser.close();
  }
}
