import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rmdir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { chromium, type Page } from "playwright";
import { setCreationActionContext, startCreationActionTrace } from "./gologin/creationActionTrace.js";
import type { LogEvent } from "./utils/logger.js";
import { Logger } from "./utils/logger.js";
import { recordCreationUiIntent, startCreationUiDiagnostics } from "./gologin/creationUiDiagnostics.js";

const executablePath = [process.env.GLA_CANARY_CHROMIUM, chromium.executablePath(), "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"]
  .find((path): path is string => Boolean(path && existsSync(path)));
type Event = Omit<LogEvent, "command">;
async function fixture(run: (page: Page) => Promise<void>) {
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage();
    await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: `<!doctype html><body>
      <input placeholder="Profile Name"><button onclick="window.adds=(window.adds||0)+1">Add profile</button>
      <button onclick="window.creates=(window.creates||0)+1">Create profile</button>
      <section><span>private row text</span></section><section><span>other row</span></section>
      <iframe srcdoc="<button>Inner</button>"></iframe></body>` }));
    await page.goto("http://private-fixture.test/secret-path?token=private-token");
    await run(page);
  } finally { await browser.close(); }
}

test("real facade preserves fluent locators, inputs, frames and private query results", { skip: !executablePath }, async () => {
  await fixture(async raw => {
    const events: Event[] = [];
    const trace = startCreationActionTrace(raw, { write: async event => { events.push(event); } }, "job-one");
    const { page } = trace;
    trace.setContext({ phase: "creating" });
    assert.equal(page.mainFrame(), raw.mainFrame());
    const input = page.getByPlaceholder("Profile Name");
    await input.fill("credential-private-value");
    assert.equal(await input.inputValue(), "credential-private-value");
    await input.press("End");
    await page.keyboard.press("Home");
    await page.mouse.move(10, 10);
    const privateText = page.getByText("private row text", { exact: true });
    assert.equal(await page.locator("section").filter({ has: privateText }).count(), 1);
    assert.equal(await page.locator("section").filter({ hasNot: privateText }).count(), 1);
    assert.equal(await privateText.or(page.getByText("other row", { exact: true })).count(), 2);
    assert.equal(await privateText.and(page.locator("span")).isVisible(), true);
    for (const row of await page.locator("section").all()) assert.equal(await row.isVisible(), true);
    assert.equal(await page.frameLocator("iframe").getByRole("button", { name: "Inner" }).count(), 1);
    const args = { nested: [1, "evaluate-private-value"], regex: "literal" };
    assert.deepEqual(await page.evaluate(value => value, args), args);
    await page.getByRole("button", { name: "Add profile", exact: true }).click();
    await page.getByRole("button", { name: "Create profile", exact: true }).click();
    assert.deepEqual(await raw.evaluate(() => [(window as any).adds, (window as any).creates]), [1, 1]);
    await trace.dispose();
    const details = events.map(event => event.details as Record<string, unknown>);
    assert.ok(events.every(event => event.action === "gologin:create-action" && (event.level === "debug" || (event.details as any).stage === "summary")));
    assert.ok(details.some(detail => detail.method === "fill" && String(detail.target).includes("profile_name")));
    assert.ok(details.some(detail => detail.method === "count" && detail.result === 2));
    const starts = details.filter(detail => detail.stage === "start");
    assert.deepEqual(starts.map(detail => detail.operationId), starts.map((_, index) => index + 1));
    assert.equal(details.filter(detail => detail.stage === "end").length, starts.length);
    assert.doesNotMatch(JSON.stringify(events), /credential-private-value|evaluate-private-value|private row text|private-fixture|secret-path|private-token|http:/);
    const count = events.length;
    await input.fill("post-dispose-private");
    await trace.dispose();
    assert.equal(events.length, count);
    assert.equal(await raw.getByPlaceholder("Profile Name").inputValue(), "post-dispose-private");
  });
});

test("timeout and evaluate preserve original promise and exception identity", { skip: !executablePath }, async () => {
  await fixture(async raw => {
    let originalPromise: Promise<unknown> | undefined;
    let originalError: unknown;
    const observed = new Proxy(raw, { get(target, key) {
      const member = Reflect.get(target, key, target);
      if (key === "waitForSelector" || key === "evaluate") return (...args: unknown[]) => {
        originalPromise = Reflect.apply(member, target, args) as Promise<unknown>;
        void originalPromise.catch(error => { originalError = error; });
        return originalPromise;
      };
      return typeof member === "function" ? member.bind(target) : member;
    } });
    const events: Event[] = [];
    const trace = startCreationActionTrace(observed, { write: async event => { events.push(event); } }, "job-two");
    const result = trace.page.evaluate(() => ({ privateReturn: "hidden-return" }));
    assert.equal(result, originalPromise);
    assert.deepEqual(await result, { privateReturn: "hidden-return" });
    const failed = trace.page.waitForSelector("#private-missing", { timeout: 40 });
    assert.equal(failed, originalPromise);
    await assert.rejects(failed, error => error === originalError);
    await trace.dispose();
    assert.ok(events.some(event => (event.details as any).errorCategory === "timeout"));
    assert.ok(events.some(event => event.status === "failed" && (event.details as any).outcome === "failed"));
    assert.doesNotMatch(JSON.stringify(events), /private-missing|hidden-return|stack|TimeoutError/);
  });
});

test("passive Add diagnostics retain page identity through the detailed trace", { skip: !executablePath }, async () => {
  await fixture(async raw => {
    const events: Event[] = [];
    const logger = { write: async (event: Event) => { events.push(event); } };
    const trace = startCreationActionTrace(raw, logger, "passive-trace-job");
    const passive = await startCreationUiDiagnostics(trace.page, logger, 1);
    try {
      await recordCreationUiIntent(trace.page, "profile_prepare");
      await trace.page.getByRole("button", { name: "Add profile", exact: true }).click();
    } finally { await passive.dispose(); await trace.dispose(); }
    const click = events.find(event => event.action === "gologin:creation-ui-event" && (event.details as any).kind === "click");
    assert.equal((click?.details as any)?.source, "profile_prepare");
    assert.equal((click?.details as any)?.addClickCount, 1);
    assert.equal((click?.details as any)?.isTrusted, true);
  });
});

test("interleaved login probes keep the profile context captured at invocation", { skip: !executablePath }, async () => {
  await fixture(async raw => {
    const events: Event[] = [];
    const trace = startCreationActionTrace(raw, { write: async event => { events.push(event); } }, "login-trace-job");
    trace.setContext({ phase: "login", profile: "profile-A" });
    const first = trace.page.waitForTimeout(20);
    trace.setContext({ phase: "login", profile: "profile-B" });
    await trace.page.getByRole("button", { name: "Add profile", exact: true }).isVisible();
    trace.setContext({ phase: "login", profile: "profile-A" });
    assert.equal(await trace.page.locator(".missing").isVisible(), false);
    await first;
    await trace.dispose();
    const ends = events.map(event => event.details as Record<string, unknown>).filter(detail => detail.stage === "end");
    assert.deepEqual(ends.filter(detail => detail.method === "isVisible").map(detail => [detail.profile, detail.result]),
      [["profile-B", true], ["profile-A", false]]);
    assert.equal(ends.find(detail => detail.method === "waitForTimeout")?.profile, "profile-A");
  });
});

test("dispose reports unfinished operations and persisted JSONL is private", { skip: !executablePath }, async () => {
  await fixture(async raw => {
    const root = await mkdtemp(join(tmpdir(), "creation-action-trace-"));
    const logger = new Logger("trace-test", root);
    try {
      const trace = startCreationActionTrace(raw, logger, "job-persisted");
      const pending = trace.page.waitForSelector("#private-unfinished", { timeout: 150 });
      // Attach immediately, so a timeout while disposal drains cannot be unhandled.
      const failed = assert.rejects(pending);
      await trace.dispose();
      const before = await readFile(logger.logPath, "utf8");
      const events = before.trim().split("\n").map(line => JSON.parse(line));
      const summary = events.find(event => event.details.stage === "summary");
      assert.equal(summary.details.incomplete, 1);
      assert.equal(summary.details.errors, 0);
      assert.equal(summary.status, "warning");
      assert.match(summary.message, /1 incomplete/);
      await failed;
      assert.equal(await readFile(logger.logPath, "utf8"), before);
      assert.doesNotMatch(before, /private-unfinished|private-fixture|secret-path|private-token/);
      assert.equal(events[0].details.operationId, 1);
      assert.equal(events[0].status, "started");
    } finally { await unlink(logger.logPath).catch(() => undefined); await rmdir(root); }
  });
});

test("detached sink failures never repeat actions, drain on dispose and warn", { skip: !executablePath }, async () => {
  await fixture(async raw => {
    const events: Event[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const trace = startCreationActionTrace(raw, { write: async event => {
      events.push(event);
      if ((event.details as any).stage === "start") { await gate; throw new Error("sink-private-error"); }
    } }, "job-three");
    setCreationActionContext(trace.page, { phase: "settings_readback", profile: "test-profile", attemptId: "attempt-one" });
    await trace.page.getByRole("button", { name: "Add profile", exact: true }).click();
    await trace.page.getByRole("button", { name: "Create profile", exact: true }).click();
    assert.deepEqual(await raw.evaluate(() => [(window as any).adds, (window as any).creates]), [1, 1]);
    let disposed = false;
    const disposal = trace.dispose().then(() => { disposed = true; });
    await Promise.resolve();
    assert.equal(disposed, false);
    release();
    await disposal;
    const summary = events.find(event => (event.details as any).stage === "summary")!.details as any;
    assert.equal(summary.writeFailures, 2);
    assert.equal(summary.operations, 2);
    assert.equal(summary.completed, 2);
    assert.equal(summary.errors, 0);
    assert.ok(events.some(event => event.status === "warning" && (event.details as any).stage === "logging_failure"));
    assert.ok(events.some(event => (event.details as any).phase === "settings_readback"));
    assert.doesNotMatch(JSON.stringify(events), /sink-private-error/);
  });
});
