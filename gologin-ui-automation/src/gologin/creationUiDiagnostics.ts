import { randomUUID } from "node:crypto";
import type { Frame, Page } from "playwright";
import type { Logger } from "../utils/logger.js";

export type CreationUiPhase = "creating" | "post_creation" | "login" | "finished";
export type CreationUiIntent = "profile_prepare" | "native_batch_menu";
interface BrowserRecorder {
  setPhase(phase: CreationUiPhase): void;
  intent(intent: CreationUiIntent): void;
  checkRoute(): void;
  dispose(): Promise<void>;
}
const recorders = new WeakMap<Page, { key: string; updatePhase(phase: CreationUiPhase): void }>();

/** Host timer: page evaluation and protocol cleanup have no inherent deadline. */
async function boundedDiagnostic(operation: () => Promise<unknown>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.resolve().then(operation).catch(() => undefined),
      new Promise<void>(resolve => { timer = setTimeout(resolve, 100); })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Passive diagnostics for the current GoLogin SPA document; no init scripts survive a job. */
export async function startCreationUiDiagnostics(page: Page, logger: Pick<Logger, "write">, requested: number) {
  const key = `__gla_creation_${randomUUID().replaceAll("-", "")}`;
  const bindingName = `${key}_emit`;
  let active = true;
  let records = 0;
  const budget = Math.min(500, Math.max(100, Math.ceil(requested * 6 + 20)));
  let coverageLost = false;
  let latest = { phase: "creating" as CreationUiPhase, routeEnum: "other", addClickCount: 0 };
  const writes = new Set<Promise<void>>();
  const writeEvent = (details: Record<string, unknown>, warning: boolean) => {
    try {
      const write = logger.write({ action: "gologin:creation-ui-event", status: warning ? "warning" : "success", details });
      writes.add(write);
      void write.catch(() => undefined).finally(() => writes.delete(write));
    } catch { /* A diagnostic sink must never change UI behavior. */ }
  };
  const binding = await page.exposeBinding(bindingName, (source, raw: unknown) => {
    if (!active || source.frame !== page.mainFrame() || records >= budget || !raw || typeof raw !== "object") return;
    const data = raw as Record<string, unknown>;
    // Copy only fixed enums/primitive diagnostics; never forward arbitrary page data.
    if (!["click", "route", "form_shown", "form_hidden", "coverage_lost"].includes(String(data.kind)) ||
        !["add_profile", "native_batch_menu", "none"].includes(String(data.control)) ||
        !["creating", "post_creation", "login", "finished"].includes(String(data.phase)) ||
        !["new_profile", "profile_list", "other"].includes(String(data.routeEnum)) ||
        !["profile_prepare", "native_batch_menu", "unknown"].includes(String(data.source)) ||
        typeof data.isTrusted !== "boolean" || typeof data.unexpected !== "boolean" ||
        !Number.isSafeInteger(data.addClickCount) || Number(data.addClickCount) < 0) return;
    records++;
    latest = { phase: data.phase as CreationUiPhase, routeEnum: String(data.routeEnum), addClickCount: Number(data.addClickCount) };
    if (data.kind === "coverage_lost") coverageLost = true;
    const details = {
      kind: data.kind, control: data.control, source: data.source, isTrusted: data.isTrusted,
      phase: data.phase, routeEnum: data.routeEnum, addClickCount: data.addClickCount,
      requested, unexpected: data.unexpected,
      ...(typeof data.blankName === "boolean" ? { blankName: data.blankName } : {}),
      ...(data.kind === "coverage_lost" ? { reason: "event_limit" } : {})
    };
    writeEvent(details, data.unexpected === true || data.kind === "coverage_lost");
    // Resolve the browser binding independently of disk/sink completion.
  });
  try {
    const install = ({ key, bindingName, requested, budget }: { key: string; bindingName: string; requested: number; budget: number }) => {
      const globals = window as unknown as Record<string, unknown>;
      const emitBinding = globals[bindingName] as (data: unknown) => Promise<void>;
      let phase: CreationUiPhase = "creating";
      let intent: CreationUiIntent | "unknown" = "unknown";
      let count = 0;
      let emitted = 0;
      let disposed = false;
      let previousRoute = "";
      let formVisible = false;
      const pending = new Set<Promise<void>>();
      const route = () => location.hash === "#/newProfile" ? "new_profile" : location.hash === "#/profileList" ? "profile_list" : "other";
      const emit = (kind: string, control = "none", isTrusted = false, source = "unknown", blankName?: boolean) => {
        if (disposed || emitted >= budget) return;
        if (emitted === budget - 1) {
          kind = "coverage_lost"; control = "none"; source = "unknown"; isTrusted = false; blankName = undefined;
          detach();
        }
        emitted++;
        const unexpected = (control === "add_profile" && (count > requested || phase !== "creating")) ||
          ((kind === "route" || kind === "form_shown") && phase !== "creating");
        const promise = emitBinding({ kind, control, isTrusted, source, phase, routeEnum: route(), addClickCount: count, requested, unexpected,
          ...(blankName === undefined ? {} : { blankName }) }).catch(() => undefined);
        pending.add(promise);
        void promise.finally(() => pending.delete(promise));
      };
      const label = (button: Element) => (button.getAttribute("aria-label") || button.textContent || "").replace(/\s+/g, " ").trim();
      const onClick = (event: MouseEvent) => {
        if (disposed) return;
        const button = event.composedPath().find(item => item instanceof Element && item.matches('button,[role="button"]')) as Element | undefined;
        if (!button) return;
        let control: string;
        if (label(button) === "Add profile") control = "add_profile";
        else {
          const siblings = button.parentElement ? Array.from(button.parentElement.querySelectorAll('button,[role="button"]')) : [];
          if (siblings.length !== 2 || siblings[1] !== button || label(siblings[0]) !== "Add profile") return;
          control = "native_batch_menu";
        }
        if (control === "add_profile") count++;
        const source = intent;
        intent = "unknown";
        emit("click", control, event.isTrusted, source);
      };
      const checkRoute = () => {
        if (disposed) return;
        const current = route();
        if (current !== previousRoute && current === "new_profile") emit("route");
        previousRoute = current;
      };
      const checkForm = () => {
        if (disposed) return;
        const visible = Array.from(document.querySelectorAll('button,[role="button"]')).some(button =>
          label(button) === "Create Profile" && button.getClientRects().length > 0 && getComputedStyle(button).visibility !== "hidden");
        if (visible === formVisible) return;
        formVisible = visible;
        const name = document.querySelector<HTMLInputElement>('input[placeholder="Profile Name"]');
        emit(visible ? "form_shown" : "form_hidden", "none", false, "unknown", name ? name.value.trim().length === 0 : undefined);
      };
      const observer = new MutationObserver(() => { checkRoute(); checkForm(); });
      const detach = () => {
        disposed = true;
        document.removeEventListener("click", onClick, true);
        window.removeEventListener("hashchange", checkRoute);
        window.removeEventListener("popstate", checkRoute);
        observer.disconnect();
      };
      document.addEventListener("click", onClick, true);
      window.addEventListener("hashchange", checkRoute);
      window.addEventListener("popstate", checkRoute);
      observer.observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ["style", "class", "hidden", "aria-label"] });
      globals[key] = {
        setPhase(next: CreationUiPhase) { phase = next; intent = "unknown"; },
        intent(next: CreationUiIntent) { intent = next; },
        checkRoute,
        async dispose() {
          detach();
          delete globals[key];
          // Flush already dispatched binding calls only briefly, never wait on logging.
          await Promise.race([Promise.allSettled(pending), new Promise(resolve => setTimeout(resolve, 100))]);
        }
      };
      checkRoute(); checkForm();
    };
    // tsx preserves function names with __name; keep that helper local to this
    // evaluated closure instead of installing or modifying any page global.
    await page.evaluate(`((__name) => (${install.toString()})(${JSON.stringify({ key, bindingName, requested, budget })}))((value) => value)`);
  } catch (error) {
    active = false;
    await boundedDiagnostic(() => binding.dispose());
    throw error;
  }
  recorders.set(page, { key, updatePhase: phase => { latest.phase = phase; } });
  const onNavigation = (frame: Frame) => {
    if (frame !== page.mainFrame() || !active || coverageLost) return;
    void page.evaluate(key => {
      const recorder = (window as unknown as Record<string, BrowserRecorder>)[key];
      recorder?.checkRoute();
      return Boolean(recorder);
    }, key).then(installed => {
      if (installed || !active || coverageLost || records >= budget) return;
      coverageLost = true;
      records++;
      writeEvent({ kind: "coverage_lost", control: "none", source: "unknown", isTrusted: false,
        ...latest, requested, unexpected: true, reason: "document_replaced" }, true);
    }).catch(() => undefined);
  };
  page.on("framenavigated", onNavigation);
  return {
    async setPhase(phase: CreationUiPhase) {
      latest.phase = phase;
      if (active) await boundedDiagnostic(() => page.evaluate(({ key, phase }) => (window as unknown as Record<string, BrowserRecorder>)[key]?.setPhase(phase), { key, phase }));
    },
    async dispose() {
      if (!active) return;
      page.off("framenavigated", onNavigation);
      await boundedDiagnostic(() => page.evaluate(async key => { await (window as unknown as Record<string, BrowserRecorder>)[key]?.dispose(); }, key));
      active = false;
      if (recorders.get(page)?.key === key) recorders.delete(page);
      await boundedDiagnostic(() => binding.dispose());
      await boundedDiagnostic(() => Promise.allSettled(writes));
    }
  };
}

export async function recordCreationUiIntent(page: Page, intent: CreationUiIntent): Promise<void> {
  const key = recorders.get(page)?.key;
  if (key) await boundedDiagnostic(() => page.evaluate(({ key, intent }) => (window as unknown as Record<string, BrowserRecorder>)[key]?.intent(intent), { key, intent }));
}

export async function setCreationUiPhase(page: Page, phase: CreationUiPhase): Promise<void> {
  const recorder = recorders.get(page);
  recorder?.updatePhase(phase);
  const key = recorder?.key;
  if (key) await boundedDiagnostic(() => page.evaluate(({ key, phase }) => (window as unknown as Record<string, BrowserRecorder>)[key]?.setPhase(phase), { key, phase }));
}
