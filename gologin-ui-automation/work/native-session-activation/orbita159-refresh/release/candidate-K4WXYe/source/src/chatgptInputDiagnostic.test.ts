import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";

const source = await readFile(
  new URL("../extensions/chatgpt-login-helper/input_diagnostic.js", import.meta.url),
  "utf8"
);

type Stored = Map<string, unknown>;

function documentContext(urlText: string, sessionId: string, stored: Stored, navigation?: () => unknown[]) {
  const url = new URL(urlText);
  const logs: string[] = [];
  const listeners = new Map<string, Array<(event: Record<string, unknown>) => void>>();
  const context: Record<string, unknown> = {
    URL,
    URLSearchParams,
    location: {
      href: url.href,
      origin: url.origin,
      pathname: url.pathname,
      search: url.search,
      hash: url.hash
    },
    navigator: { language: "en-US" },
    performance: { now: () => 10, getEntriesByType: navigation },
    crypto: { randomUUID: () => sessionId },
    console: { log: (value: unknown) => logs.push(String(value)) },
    setTimeout,
    clearTimeout,
    Element: class {},
    getComputedStyle: () => ({ display: "block", visibility: "visible" }),
    document: {
      title: "Fixture",
      documentElement: { lang: "en-US" },
      visibilityState: "visible",
      activeElement: null,
      body: { innerText: "" },
      hasFocus: () => true,
      querySelectorAll: () => [],
      addEventListener: (type: string, listener: (event: Record<string, unknown>) => void) => {
        listeners.set(type, [...(listeners.get(type) ?? []), listener]);
      }
    },
    chrome: {
      storage: {
        local: {
          async get(key: string | null) {
            if (key === null) return Object.fromEntries(stored);
            return stored.has(key) ? { [key]: stored.get(key) } : {};
          },
          async set(values: Record<string, unknown>) {
            for (const [key, value] of Object.entries(values)) stored.set(key, value);
          },
          async remove(keys: string | string[]) {
            for (const key of Array.isArray(keys) ? keys : [keys]) stored.delete(key);
          }
        }
      }
    }
  };
  Object.assign(context, {
    innerWidth: 1280,
    innerHeight: 720,
    devicePixelRatio: 1,
    addEventListener(type: string, listener: (event: Record<string, unknown>) => void) {
      listeners.set(type, [...(listeners.get(type) ?? []), listener]);
    },
    postMessage() {}
  });
  context.dispatchWindowMessage = (event: Record<string, unknown>) => {
    for (const listener of listeners.get("message") ?? []) listener(event);
  };
  context.window = context;
  runInNewContext(source, context);
  return { context, logs, listeners };
}

async function settle(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

test("browser diagnostic isolates each automation run while retaining redirects for the same job", async () => {
  const stored: Stored = new Map();
  documentContext("https://chatgpt.com/?gla_job=nonce-alpha", "session-a", stored);
  await settle();
  documentContext("https://auth.openai.com/authorize#gla_job=nonce-alpha", "unused-session", stored);
  await settle();

  const firstConfig = stored.get("gla_input_automation_diag_v2") as { sessionId: string; jobMarker: string };
  assert.equal(firstConfig.sessionId, "session-a");
  assert.equal(firstConfig.jobMarker, "nonce-alpha");
  assert.equal([...stored.keys()].filter((key) => key.startsWith("gla_input_automation_diag_v2_record:")).length, 2);

  const latest = documentContext("https://chatgpt.com/?gla_job=nonce-beta", "session-b", stored);
  await settle();
  const secondConfig = stored.get("gla_input_automation_diag_v2") as { sessionId: string; jobMarker: string };
  assert.equal(secondConfig.sessionId, "session-b");
  assert.equal(secondConfig.jobMarker, "nonce-beta");
  assert.equal([...stored.keys()].filter((key) => key.startsWith("gla_input_automation_diag_v2_record:")).length, 1);

  runInNewContext(`dispatchWindowMessage({
    source: window,
    origin: "https://chatgpt.com",
    data: { source: "GLA_INPUT_AUTOMATION_DIAG_CONTROL_V2", action: "export" }
  })`, latest.context);
  await settle();
  const exported = latest.logs.find((line) => line.startsWith("GLA_INPUT_AUTOMATION_DIAG_V2:EXPORT:"));
  assert.ok(exported);
  const payload = JSON.parse(exported.slice("GLA_INPUT_AUTOMATION_DIAG_V2:EXPORT:".length));
  assert.equal(payload.diagnosticSessionId, "session-b");
  assert.equal(payload.documents.length, 1);
  assert.equal(JSON.stringify(payload).includes("nonce-alpha"), false);
  assert.equal(JSON.stringify(payload).includes("nonce-beta"), false);
  assert.equal(payload.safety.inputValuesRead, false);
  assert.equal(payload.safety.keyValuesRead, false);
});

test("navigation diagnostics distinguish reload from navigation in the same session without copying entries", async () => {
  const stored: Stored = new Map();
  for (const type of ["navigate", "reload", "back_forward"] as const) {
    const page = documentContext("https://chatgpt.com/?gla_job=same-job", type, stored,
      () => [{ type, name: "private-url-marker", serverTiming: ["private-server-marker"] }]);
    await settle();
    const record = stored.get("gla_input_automation_diag_v2_record:navigate:" + type) as { navigationType: string };
    assert.equal(record.navigationType, type);
    assert.equal(page.logs.join("").includes("private-"), false);
    assert.equal(JSON.stringify(record).includes("private-"), false);
  }
});

test("unsupported, absent or throwing navigation timing leaves the diagnostic usable", async () => {
  for (const nav of [undefined, () => [], () => [{ type: "private-marker" }], () => { throw Error("private-marker"); }]) {
    const stored: Stored = new Map();
    const page = documentContext("https://chatgpt.com/?gla_job=synthetic", "fallback", stored, nav);
    await settle();
    const record = stored.get("gla_input_automation_diag_v2_record:fallback:fallback") as { navigationType: string };
    assert.equal(record.navigationType, "unknown");
    assert.equal(page.logs.join("").includes("private-marker"), false);
  }
});
