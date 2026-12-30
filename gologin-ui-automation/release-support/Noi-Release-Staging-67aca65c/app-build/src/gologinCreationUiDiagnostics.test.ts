import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { chromium, type Page } from "playwright";
import { recordCreationUiIntent, setCreationUiPhase, startCreationUiDiagnostics } from "./gologin/creationUiDiagnostics.js";
import type { LogEvent } from "./utils/logger.js";

const executablePath = [process.env.GLA_CANARY_CHROMIUM, chromium.executablePath(), "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"]
  .find((path): path is string => Boolean(path && existsSync(path)));
type Event = Omit<LogEvent, "command">;
type Detail = { kind: string; control: string; source: string; addClickCount: number; unexpected: boolean; isTrusted: boolean; blankName?: boolean; phase: string };
async function fixture(run: (page: Page, events: Event[]) => Promise<void>) {
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage();
    await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: `<!doctype html><body>
      <div><button id="add"><span>Add profile</span></button><button id="menu">Private menu label</button></div>
      <button id="other">Unrelated private text</button><main></main><script>
      globalThis.clickCount = 0;
      add.onclick = () => { globalThis.clickCount++; location.hash = '#/newProfile'; };
      </script></body>` }));
    await page.goto("http://diagnostic-fixture.test/#/profileList");
    await run(page, []);
  } finally { await browser.close(); }
}
const details = (events: Event[]) => events.map(event => event.details as Detail);

test("passive Add diagnostics preserve clicks, count excess, and consume intent once", { skip: !executablePath }, async () => {
  await fixture(async (page, events) => {
    const trace = await startCreationUiDiagnostics(page, { write: async event => { events.push(event); } }, 1);
    await recordCreationUiIntent(page, "profile_prepare");
    await page.locator("#add span").click();
    await page.waitForFunction(() => location.hash === "#/newProfile");
    await page.locator("#add").click();
    await page.locator("#other").click();
    await trace.dispose();
    const clicks = details(events).filter(event => event.kind === "click");
    assert.equal(clicks.length, 2);
    assert.deepEqual(clicks.map(event => [event.source, event.addClickCount, event.unexpected, event.isTrusted]),
      [["profile_prepare", 1, false, true], ["unknown", 2, true, true]]);
    assert.equal(details(events).filter(event => event.kind === "route").length, 1);
    assert.equal(await page.evaluate(() => (globalThis as unknown as { clickCount: number }).clickCount), 2);
    assert.match(page.url(), /#\/newProfile$/);
    assert.ok(events.every(event => event.action === "gologin:creation-ui-event"));
  });
});

test("post-creation Add, sibling menu, and route entry are recorded without blocking", { skip: !executablePath }, async () => {
  await fixture(async (page, events) => {
    const trace = await startCreationUiDiagnostics(page, { write: async event => { events.push(event); } }, 12);
    await trace.setPhase("login");
    await recordCreationUiIntent(page, "native_batch_menu");
    await page.locator("#menu").click();
    await page.locator("#add").click();
    await page.waitForFunction(() => location.hash === "#/newProfile");
    await trace.dispose();
    const records = details(events);
    assert.equal(records.find(event => event.control === "native_batch_menu")?.source, "native_batch_menu");
    assert.equal(records.find(event => event.control === "add_profile")?.unexpected, true);
    assert.equal(records.find(event => event.kind === "route")?.unexpected, true);
    assert.equal(await page.evaluate(() => (globalThis as unknown as { clickCount: number }).clickCount), 1);
  });
});

test("form visibility transitions report blank boolean and omit private contents", { skip: !executablePath }, async () => {
  await fixture(async (page, events) => {
    const trace = await startCreationUiDiagnostics(page, { write: async event => { events.push(event); } }, 12);
    await setCreationUiPhase(page, "post_creation");
    await page.locator("main").evaluate(main => { main.innerHTML = '<input placeholder="Profile Name" value=""><button>Create Profile</button>'; });
    await page.waitForFunction(() => document.querySelector('input[placeholder="Profile Name"]'));
    await page.locator("main").evaluate(main => { main.querySelector("input")!.value = "sensitive-profile-name@example.test"; main.querySelector("button")!.style.display = "none"; });
    await trace.dispose();
    const shown = details(events).find(event => event.kind === "form_shown");
    const hidden = details(events).find(event => event.kind === "form_hidden");
    assert.equal(shown?.blankName, true);
    assert.equal(shown?.unexpected, true);
    assert.equal(hidden?.blankName, false);
    assert.doesNotMatch(JSON.stringify(events), /sensitive|example\.test|Private menu|http:|__gla/);
  });
});

test("document replacement does not reinstall recording, and cleanup remains safe", { skip: !executablePath }, async () => {
  await fixture(async (page, events) => {
    const trace = await startCreationUiDiagnostics(page, { write: async event => { events.push(event); } }, 1);
    await page.reload();
    await trace.setPhase("finished");
    await setCreationUiPhase(page, "finished");
    await recordCreationUiIntent(page, "profile_prepare");
    await page.locator("#add").click();
    await trace.dispose();
    assert.equal(events.length, 1);
    assert.equal(details(events)[0].kind, "coverage_lost");
    assert.equal((events[0].details as { reason: string }).reason, "document_replaced");
    assert.equal(events[0].status, "warning");
    assert.equal(await page.evaluate(() => Object.keys(window).filter(key => key.startsWith("__gla_creation_")).length), 0);
    await trace.setPhase("login");
    await trace.dispose();
  });
});

test("records are bounded and dispose removes listeners and bindings", { skip: !executablePath }, async () => {
  await fixture(async (page, events) => {
    const trace = await startCreationUiDiagnostics(page, { write: async event => { events.push(event); } }, 12);
    await page.evaluate(() => { for (let i = 0; i < 120; i++) document.querySelector<HTMLButtonElement>("#menu")!.click(); });
    await trace.dispose();
    assert.equal(events.length, 100);
    assert.equal(details(events).at(-1)?.kind, "coverage_lost");
    assert.equal((events.at(-1)!.details as { reason: string }).reason, "event_limit");
    assert.equal(events.at(-1)?.status, "warning");
    assert.ok(details(events).every(event => event.isTrusted === false && event.source === "unknown"));
    await page.locator("#add").click();
    await recordCreationUiIntent(page, "profile_prepare");
    assert.equal(events.length, 100);
    assert.equal(await page.evaluate(() => Object.keys(window).filter(key => key.startsWith("__gla_creation_")).length), 0);
    const second = await startCreationUiDiagnostics(page, { write: async event => { events.push(event); } }, 1);
    await second.dispose();
    assert.equal(events.length, 101); // Initial new-profile route is captured by the new job only.
  });
});

test("unresolved logger cannot hold cleanup or intercept later clicks", { skip: !executablePath }, async () => {
  await fixture(async (page, events) => {
    const trace = await startCreationUiDiagnostics(page, { write: event => {
      events.push(event);
      return new Promise<void>(() => undefined);
    } }, 1);
    await page.locator("#menu").click();
    const started = performance.now();
    await trace.dispose();
    assert.ok(performance.now() - started < 1000, "cleanup must finish in under one second despite an unresolved logger");
    assert.equal(events.length, 1);
    await page.locator("#add").click();
    assert.equal(await page.evaluate(() => (globalThis as unknown as { clickCount: number }).clickCount), 1);
    assert.equal(events.length, 1);
    assert.equal(await page.evaluate(() => Object.keys(window).filter(key => key.startsWith("__gla_creation_")).length), 0);
  });
});

test("sixty-profile budget retains coverage beyond one hundred events", { skip: !executablePath }, async () => {
  await fixture(async (page, events) => {
    const trace = await startCreationUiDiagnostics(page, { write: async event => { events.push(event); } }, 60);
    await page.evaluate(() => { for (let i = 0; i < 300; i++) document.querySelector<HTMLButtonElement>("#menu")!.click(); });
    await trace.dispose();
    assert.equal(events.length, 300);
    assert.ok(details(events).every(event => event.kind === "click"));
  });
});

test("host deadlines bound finish when renderer evaluation and binding disposal both hang", async () => {
  let evaluations = 0;
  let removals = 0;
  let detached = false;
  const page = {
    exposeBinding: async () => ({ dispose: () => { removals++; return new Promise<void>(() => undefined); } }),
    evaluate: () => {
      evaluations++;
      return evaluations === 1 ? Promise.resolve() : new Promise<void>(() => undefined);
    },
    on: () => undefined,
    off: () => { detached = true; }
  } as unknown as Page;
  const trace = await startCreationUiDiagnostics(page, { write: async () => undefined }, 1);
  const started = performance.now();
  await trace.setPhase("finished");
  await trace.dispose();
  assert.ok(performance.now() - started < 1000, "finish must return with an unresponsive renderer and protocol cleanup");
  assert.equal(detached, true);
  assert.equal(removals, 1);
  const afterDispose = evaluations;
  await setCreationUiPhase(page, "login");
  await recordCreationUiIntent(page, "profile_prepare");
  await trace.dispose();
  assert.equal(evaluations, afterDispose, "host recorder registry is cleared even if renderer cleanup is unconfirmed");
});
