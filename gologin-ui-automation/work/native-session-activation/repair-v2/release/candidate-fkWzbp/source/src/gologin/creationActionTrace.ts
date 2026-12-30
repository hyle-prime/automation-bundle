import { performance } from "node:perf_hooks";
import type { Page } from "playwright";
import type { Logger } from "../utils/logger.js";

export interface CreationActionContext { phase?: string; profile?: string; attemptId?: string }
const contexts = new WeakMap<Page, (context: CreationActionContext) => void>();
export function setCreationActionContext(page: Page, context: CreationActionContext): void { contexts.get(page)?.(context); }

const factories = new Set(["locator", "frameLocator", "getByRole", "getByText", "getByLabel", "getByPlaceholder", "getByTestId", "getByTitle", "getByAltText", "first", "last", "nth", "filter", "and", "or", "contentFrame", "owner", "describe"]);
const rawMethods = new Set(["mainFrame", "frame", "frames", "context", "browser", "on", "once", "off", "addListener", "removeListener", "removeAllListeners", "prependListener", "prependOnceListener", "listeners", "rawListeners", "listenerCount", "eventNames", "emit", "setMaxListeners", "getMaxListeners"]);
const labels = new Map([
  ["Add profile", "add_profile"], ["Create Profile", "create_profile"], ["Create profile", "create_profile"],
  ["Profile Name", "profile_name"], ["All profiles", "all_profiles"], ["Advanced", "advanced"], ["Overview", "overview"],
  ["Proxy", "proxy"], ["Extensions", "extensions"], ["Bookmarks", "bookmarks"], ["Timezone", "timezone"],
  ["WebRTC", "webrtc"], ["Geolocation", "geolocation"], ["Navigator", "navigator"], ["Save", "save"],
  ["Your proxy", "your_proxy"], ["Proxy Username", "proxy_username"], ["Proxy Password", "proxy_password"],
  ["IP Address", "ip_address"], ["port", "port"], ["No folder", "no_folder"], ["Run", "run"], ["Stop", "stop"]
]);
function source(): string {
  // Skip our stack frames even when the build bundles all modules into main.js.
  const line = new Error().stack?.split("\n").slice(3).find(line => /\.(?:ts|js):\d+:\d+/.test(line));
  const match = line?.match(/([^\\/\s():]+\.(?:ts|js)):(\d+):(\d+)/);
  return match ? `${match[1]}:${match[2]}:${match[3]}` : "unknown";
}
function errorCategory(error: unknown): string {
  if (error instanceof Error && error.name === "TimeoutError") return "timeout";
  if (error instanceof TypeError) return "type_error";
  return "operation_error";
}

/** Job-local facade. No mutation, listeners, page scripts, or Playwright internals. */
export function startCreationActionTrace(originalPage: Page, logger: Pick<Logger, "write">, jobId: string) {
  let active = true;
  let sequence = 0;
  let targetSequence = 0;
  let completed = 0;
  let errors = 0;
  let writeFailures = 0;
  let context: CreationActionContext = {};
  let disposal: Promise<void> | undefined;
  const pending = new Set<Promise<void>>();
  const originals = new WeakMap<object, object>();
  const wrappers = new WeakMap<object, object>();
  const emit = (details: Record<string, unknown>, warning = false, summary = false) => {
    // Invocation and completion are detached from the UI promise, including synchronous sink throws.
    try {
      const write = Promise.resolve(logger.write({ action: "gologin:create-action", jobId, level: warning ? "warn" : summary ? "info" : "debug", status: warning ? "warning" : details.errorCategory ? "failed" : details.stage === "start" ? "started" : "success",
        ...(summary ? { message: `Creation UI trace: ${sequence} operations, ${completed} completed, ${errors} errors, ${sequence - completed} incomplete, ${writeFailures} logging failures` } : {}), details: { diagnostic: true, ...details } }));
      const tracked = write.catch(() => { writeFailures++; }).finally(() => pending.delete(tracked));
      pending.add(tracked);
    } catch { writeFailures++; }
  };
  // Copy only argument branches containing our proxies. All other values keep their identity and shape.
  const unwrap = (value: unknown, seen = new Set<object>()): unknown => {
    if (!value || typeof value !== "object") return value;
    const original = originals.get(value);
    if (original) return original;
    if (seen.has(value)) return value;
    const proto = Object.getPrototypeOf(value);
    if (!Array.isArray(value) && proto !== Object.prototype && proto !== null) return value;
    seen.add(value);
    let copy: Record<string, unknown> | unknown[] | undefined;
    for (const key of Object.keys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
      if (!("value" in descriptor)) continue;
      const next = unwrap(descriptor.value, seen);
      if (next !== descriptor.value) {
        copy ??= Object.defineProperties(Array.isArray(value) ? [] : Object.create(proto), Object.getOwnPropertyDescriptors(value));
        Object.defineProperty(copy, key, { ...descriptor, value: next });
      }
    }
    seen.delete(value);
    return copy ?? value;
  };
  const wrap = <T extends object>(raw: T, target: string): T => {
    const existing = wrappers.get(raw);
    if (existing) return existing as T;
    const proxy = new Proxy(raw, {
      get(object, property) {
        const member: unknown = Reflect.get(object, property, object);
        if (property === "keyboard" || property === "mouse") return wrap(member as object, String(property));
        if (typeof member !== "function" || typeof property !== "string") return member;
        if (rawMethods.has(property)) return member.bind(object);
        return (...args: unknown[]) => {
          const callArgs = args.map(arg => unwrap(arg));
          if (factories.has(property)) {
            const result = Reflect.apply(member, object, callArgs) as object;
            const candidate = property === "getByRole" ? (args[1] as { name?: unknown } | undefined)?.name : args[0];
            const alias = typeof candidate === "string" ? labels.get(candidate) : undefined;
            return wrap(result, `${target}.${property}[${alias ?? ++targetSequence}]`);
          }
          if (!active) return Reflect.apply(member, object, callArgs);
          const start = performance.now();
          const details: Record<string, unknown> = { method: property, target, source: source(),
            ...(context.phase && ["creating", "post_creation", "deferred_confirmation", "login", "settings_readback", "finished", "A", "B", "C"].includes(context.phase) ? { phase: context.phase } : {}),
            ...(context.profile ? { profile: context.profile } : {}), ...(context.attemptId ? { attemptId: context.attemptId } : {}) };
          const options = callArgs.at(-1);
          if (options && typeof options === "object") {
            const timeout: unknown = Object.getOwnPropertyDescriptor(options, "timeout")?.value;
            const force: unknown = Object.getOwnPropertyDescriptor(options, "force")?.value;
            const state: unknown = Object.getOwnPropertyDescriptor(options, "state")?.value;
            if (typeof timeout === "number" && Number.isFinite(timeout) && timeout >= 0) details.timeout = timeout;
            if (typeof force === "boolean") details.force = force;
            if (typeof state === "string" && ["attached", "detached", "visible", "hidden"].includes(state)) details.state = state;
          }
          const finish = (result: unknown, error?: unknown, failed = false) => {
            if (!active) return;
            completed++;
            if (failed) errors++;
            emit({ ...details, stage: "end", outcome: failed ? "failed" : "success", durationMs: Math.max(0, performance.now() - start),
              ...(failed ? { errorCategory: errorCategory(error) } : typeof result === "boolean" || (property === "count" && typeof result === "number" && Number.isFinite(result)) ? { result } : {}) });
          };
          let result: unknown;
          try { result = Reflect.apply(member, object, callArgs); }
          catch (error) { details.operationId = ++sequence; emit({ ...details, stage: "start" }); finish(undefined, error, true); throw error; }
          if (!result || typeof (result as Promise<unknown>).then !== "function") return result;
          details.operationId = ++sequence;
          emit({ ...details, stage: "start" });
          // Return the original promise/value; observing a rejection never substitutes its exception.
          void (result as Promise<unknown>).then(value => finish(value), error => finish(undefined, error, true));
          if (property === "all") return (result as Promise<object[]>).then(values => values.map((value, index) => wrap(value, `${target}.all[${index}]`)));
          return result;
        };
      }
    });
    wrappers.set(raw, proxy);
    originals.set(proxy, raw);
    return proxy;
  };
  const page = wrap(originalPage, "page");
  const setContext = (update: CreationActionContext) => { if (active) context = { ...context, ...update }; };
  contexts.set(page, setContext);
  return { page, setContext, dispose(): Promise<void> {
    disposal ??= (async () => {
      active = false;
      contexts.delete(page);
      while (pending.size) await Promise.all([...pending]);
      emit({ stage: "summary", operations: sequence, completed, errors, incomplete: sequence - completed, writeFailures }, sequence !== completed, true);
      while (pending.size) await Promise.all([...pending]);
      if (writeFailures) {
        emit({ stage: "logging_failure", writeFailures }, true);
        while (pending.size) await Promise.all([...pending]);
      }
    })();
    return disposal;
  } };
}
