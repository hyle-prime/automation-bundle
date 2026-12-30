import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { chromium, type BrowserContext, type CDPSession, type Page } from "playwright";

const extensionSource = resolve("extensions/chatgpt-login-helper");
const executablePath = process.env.TRUSTED_INPUT_TEST_BROWSER
  || "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const fixtureUrl = "https://chatgpt.com/gla-trusted-input-fixture";
const html = `<!doctype html><html><body>
<form id="form"><input id="email" name="email" type="email" value="old@example.invalid">
<input id="password" name="new-password" type="password" value="old">
<input id="otp" name="code" maxlength="6"><input id="name" name="name">
<input id="age" name="age" type="number" value="99">
<input id="date" name="birthday" type="date"><button id="submit" type="submit">Continue</button></form>
<form id="controlled-form"><input id="controlled" name="controlled"><button id="controlled-submit" type="submit">Save</button></form>
<input id="other"><button id="menu" type="button" aria-haspopup="menu" aria-expanded="false">Profile</button>
<button id="toggle" type="button" role="switch" aria-checked="false">Authenticator app</button>
<script>
window.fixtureEvents=[]; window.submissions=0; window.controlledState=''; window.controlledPayloads=[];
for (const type of ['keydown','keypress','keyup','beforeinput','input','change','click','submit'])
 document.addEventListener(type, event => window.fixtureEvents.push({type, trusted:event.isTrusted, target:event.target.id,
 time:performance.timeOrigin+performance.now(), inputType:event.inputType || null}), true);
document.getElementById('form').addEventListener('submit', e=>{e.preventDefault();window.submissions++;document.getElementById('other').focus();});
document.getElementById('controlled').addEventListener('input',e=>{window.controlledState=e.currentTarget.value;queueMicrotask(()=>{e.currentTarget.value=window.controlledState;});});
document.getElementById('controlled-form').addEventListener('submit',e=>{e.preventDefault();window.controlledPayloads.push({state:window.controlledState,payload:new FormData(e.currentTarget).get('controlled')});});
document.getElementById('menu').addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();e.currentTarget.setAttribute('aria-expanded','true');}});
document.getElementById('toggle').addEventListener('click',e=>e.currentTarget.setAttribute('aria-checked',e.currentTarget.getAttribute('aria-checked')==='true'?'false':'true'));
</script></body></html>`;

interface Fixture {
  context: BrowserContext;
  page: Page;
  cdp: CDPSession;
  contextId: number;
  traces: Array<Record<string, unknown>>;
  workerTraces: Array<Record<string, unknown>>;
  call: (method: string, args?: unknown[]) => Promise<unknown>;
}

async function createFixture(extension: string): Promise<Fixture> {
  const context = await chromium.launchPersistentContext("", {
    executablePath, headless: process.env.TRUSTED_INPUT_TEST_HEADLESS !== "false", ignoreDefaultArgs: ["--disable-extensions"],
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`]
  });
  try {
    const worker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker", { timeout: 10000 });
    const workerTraces: Array<Record<string, unknown>> = [];
    worker.on("console", (message) => {
      if (message.text().startsWith("GLA_REGISTRATION_INPUT_TRANSPORT_V1:")) {
        workerTraces.push(JSON.parse(message.text().slice("GLA_REGISTRATION_INPUT_TRANSPORT_V1:".length)));
      }
    });
    await worker.evaluate("Boolean(chrome.debugger.attach)");
    const page = await context.newPage();
    const traces: Fixture["traces"] = [];
    page.on("console", (message) => {
      if (message.text().startsWith("GLA_TRUSTED_INPUT_V1:")) traces.push(JSON.parse(message.text().slice("GLA_TRUSTED_INPUT_V1:".length)));
    });
    await page.route("https://chatgpt.com/**", (route) => route.fulfill({ contentType: "text/html", body: html }));
    const cdp = await context.newCDPSession(page);
    const contexts: number[] = [];
    cdp.on("Runtime.executionContextCreated", ({ context: executionContext }) => contexts.push(executionContext.id));
    await cdp.send("Runtime.enable");
    await page.goto(fixtureUrl, { waitUntil: "load" });
    let contextId = 0;
    for (const id of contexts) {
      const result = await cdp.send("Runtime.evaluate", {
        contextId: id, expression: "typeof globalThis.__glaTrustedFixture === 'object'", returnByValue: true
      }).catch(() => null);
      if (result?.result.value === true) {
        assert.equal(contextId, 0, "Fixture API must resolve to exactly one extension world.");
        contextId = id;
      }
    }
    assert.ok(contextId, "The real extension content-script world did not load.");
    const call = async (method: string, args: unknown[] = []) => {
      const result = await cdp.send("Runtime.evaluate", {
        contextId, expression: `globalThis.__glaTrustedFixture[${JSON.stringify(method)}](...${JSON.stringify(args)})`,
        awaitPromise: true, returnByValue: true
      });
      assert.equal(result.exceptionDetails, undefined, `Fixture call ${method} failed.`);
      return result.result.value;
    };
    await call("prepare");
    return { context, page, cdp, contextId, traces, workerTraces, call };
  } catch (error) { await context.close(); throw error; }
}

test("real extension trusted input preserves values, one submit, guards and independent profile concurrency", { timeout: 120000 }, async (t) => {
  const temporary = await mkdtemp(join(tmpdir(), "gla-trusted-input-test-"));
  const extension = join(temporary, "extension");
  const fixtures: Fixture[] = [];
  try {
    await cp(extensionSource, extension, { recursive: true, filter: (path) => !path.includes("native-host") });
    const content = (await readFile(join(extension, "content.js"), "utf8")).replace(/\r\n/g, "\n");
    const entrypoint = "  main();\n})();";
    assert.equal(content.split(entrypoint).length, 2, "Test must replace only the production entrypoint, not helper implementations.");
    await writeFile(join(extension, "content.js"), content.replace(entrypoint, `
  globalThis.__glaTrustedFixture = {
    prepare: () => { activeConfig = { mode: "registration", nonce: "fixture-owned-nonce" }; return sessionSet(SESSION_KEY, "fixture-owned-nonce"); },
    fill: (id, value, keyboard = true, delay = 0) => (keyboard ? fillRegistrationInput : fillInput)(
      document.getElementById(id), value, { characterDelayMs: [delay, delay], fieldSettleDelayMs: [0, 0] }),
    activate: (id) => activateRegistrationElement(document.getElementById(id), 0),
    menu: () => activateRegistrationMenuTrigger(document.getElementById("menu")),
    raw: (id, action, params) => performTrustedInput(document.getElementById(id), action, params),
    legacyFill: async (id, value, delay) => {
      const original = performTrustedInput;
      performTrustedInput = async () => ({ fallbackAllowed: true });
      try { return await fillRegistrationInput(document.getElementById(id), value,
        { characterDelayMs: [delay, delay], fieldSettleDelayMs: [0, 0] }); }
      finally { performTrustedInput = original; }
    }
  };
})();`));
    fixtures.push(await createFixture(extension), await createFixture(extension));
    const [first, second] = fixtures as [Fixture, Fixture];

    await t.test("background login email input remains trusted with a different active tab", async () => {
      const covers = await Promise.all(fixtures.map(async ({ context }) => {
        const cover = await context.newPage();
        await cover.goto("about:blank");
        await cover.bringToFront();
        return cover;
      }));
      try {
        assert.deepEqual(await Promise.all([
          first.call("fill", ["email", "background-one@example.invalid", false, 0]),
          second.call("fill", ["email", "background-two@example.invalid", false, 0])
        ]), [true, true]);
        assert.equal(await first.page.locator("#email").inputValue(), "background-one@example.invalid");
        assert.equal(await second.page.locator("#email").inputValue(), "background-two@example.invalid");
        for (const { traces } of fixtures) {
          assert.equal(traces.at(-1)?.ok, true);
          assert.equal(traces.at(-1)?.untrusted, 0);
        }
      } finally {
        await Promise.all(covers.map(page => page.close()));
      }
    });

    await t.test("trusted email input overlaps in separate browser profiles without cross-typing", async () => {
      const results = await Promise.all([
        first.call("fill", ["email", "first@example.invalid", true, 20]),
        second.call("fill", ["email", "second@example.invalid", true, 20])
      ]);
      assert.deepEqual(results, [true, true]);
      assert.equal(await first.page.locator("#email").inputValue(), "first@example.invalid");
      assert.equal(await second.page.locator("#email").inputValue(), "second@example.invalid");
      const spans = await Promise.all(fixtures.map(async ({ page }) => page.evaluate(() => {
        const events = (window as unknown as { fixtureEvents: Array<{ type: string; trusted: boolean; time: number }> }).fixtureEvents;
        const inputs = events.filter((event) => event.type === "input");
        return { first: inputs[0]!.time, last: inputs.at(-1)!.time, allTrusted: inputs.every((event) => event.trusted) };
      })));
      assert.ok(spans.every((span) => span.allTrusted));
      assert.ok(Math.min(...spans.map((s) => s.last)) > Math.max(...spans.map((s) => s.first)), "Profile input spans must overlap, not serialize globally.");
    });

    await t.test("password, OTP, number, Unicode and punctuation retain exact values", async () => {
      for (const [id, value, keyboard, delay] of [
        ["password", "Dummy_password-3.+@#~", false, 1],
        ["otp", "123456", true, 0], ["age", "24", true, 0],
        ["name", "A_b-3.+@#~Ệ🙂", true, 0], ["password", "Atomic_dummy_7", false, 0]
      ] as const) {
        assert.equal(await first.call("fill", [id, value, keyboard, delay]), true, `${id} failed.`);
        assert.equal(await first.page.locator(`#${id}`).inputValue(), value);
        assert.equal(first.traces.at(-1)?.untrusted, 0);
        assert.equal(first.traces.at(-1)?.transport, "browser");
        assert.equal(first.workerTraces.at(-1)?.inputTransport, "cdp_debugger");
        assert.equal(first.workerTraces.at(-1)?.nativeHostUsedForInput, false);
      }
    });

    await t.test("controlled state and submitted payload retain the committed value", async () => {
      assert.equal(await first.call("fill", ["controlled", "Controlled_Value_7", true, 0]), true);
      assert.equal(await first.call("activate", ["controlled-submit"]), true);
      assert.deepEqual(await first.page.evaluate("window.controlledPayloads.at(-1)"), {
        state: "Controlled_Value_7",
        payload: "Controlled_Value_7"
      });
    });

    await t.test("Enter submits once even when the handler changes focus", async () => {
      assert.equal(await first.call("activate", ["submit"]), true);
      assert.equal(await first.page.evaluate("window.submissions"), 1);
      assert.equal(first.traces.at(-1)?.clicks, 1);
      assert.equal(first.traces.at(-1)?.untrusted, 0);
      assert.equal(first.traces.at(-1)?.ok, true);
      assert.equal(await first.page.locator("#other").inputValue(), "");
      assert.equal(await first.page.locator("[data-gla-trusted-target]").count(), 0);
    });

    await t.test("native semantic toggles retain exactly one activation", async () => {
      assert.equal(await first.call("activate", ["toggle"]), true);
      assert.equal(await first.page.locator("#toggle").getAttribute("aria-checked"), "true");
      assert.equal(first.traces.at(-1)?.clicks, 1);
      assert.equal(first.traces.at(-1)?.untrusted, 0);
      assert.equal(await first.call("raw", ["menu", "activate", { holdMs: 75 }]).then((r) => (r as { ok: boolean }).ok), true);
      assert.equal(await first.page.locator("#menu").getAttribute("aria-expanded"), "true");
    });

    await t.test("cancelled beforeinput is not overwritten by a DOM fallback", async () => {
      await first.page.locator("#name").evaluate((input) => input.addEventListener("beforeinput", (event) => {
        if ((event as InputEvent).data === "x") event.preventDefault();
      }));
      assert.equal(await first.call("fill", ["name", "AxB"]), false);
      assert.equal(await first.page.locator("#name").inputValue(), "A");
      assert.equal(first.traces.at(-1)?.transport, "browser");
      assert.equal(first.traces.at(-1)?.reason, "input_value_mismatch");
      assert.equal(await first.page.locator("[data-gla-trusted-target]").count(), 0);
    });

    await t.test("rerender/focus theft cannot send the remaining text to another control", async () => {
      await second.page.locator("#name").evaluate((input) => input.addEventListener("input", () => {
        if ((input as HTMLInputElement).value) {
          const replacement = document.createElement("input");
          replacement.id = "name";
          input.replaceWith(replacement);
          document.getElementById("other")!.focus();
        }
      }));
      assert.equal(await second.call("fill", ["name", "ShouldStop"]), false);
      assert.equal(await second.page.locator("#other").inputValue(), "");
      assert.equal(await second.page.locator("#name").inputValue(), "");
      assert.equal(second.traces.at(-1)?.transport, "browser");
    });

    await t.test("unsupported native date retains verified compatibility fallback", async () => {
      assert.equal(await first.call("fill", ["date", "2002-01-01"]), true);
      assert.equal(await first.page.locator("#date").inputValue(), "2002-01-01");
      assert.equal(first.traces.at(-1)?.reason, "unsupported_input_type");
      assert.equal(first.traces.at(-1)?.transport, "dom_fallback");
      assert.equal(first.workerTraces.at(-1)?.inputTransport, "dom_compatibility_fallback");
      assert.equal(first.workerTraces.at(-1)?.reason, "unsupported_input_type");
    });

    await t.test("before/after timings retain purposeful typing waits and equivalent output", async () => {
      const text = "Timing_Compare_1";
      const baselineAt = Date.now();
      assert.equal(await first.call("legacyFill", ["password", text, 30]), true);
      const baselineMs = Date.now() - baselineAt;
      const trustedAt = Date.now();
      assert.equal(await first.call("fill", ["password", text, true, 30]), true);
      const trustedMs = Date.now() - trustedAt;
      assert.equal(await first.page.locator("#password").inputValue(), text);
      const trace = first.traces.at(-1)!;
      assert.ok(Number(trace.waitMs) >= text.length * 30);
      console.log(JSON.stringify({ kind: "trusted-input-timing", baselineMs, trustedMs, trace }));
    });
    for (const { context } of fixtures) {
      const worker = context.serviceWorkers()[0]!;
      const attached = await worker.evaluate("chrome.debugger.getTargets().then(targets => targets.filter(target => target.attached && target.url.includes('gla-trusted-input-fixture')).length)");
      // Playwright owns its CDP connection; verify our attach/detach cycle by
      // successfully attaching and detaching again instead of assuming that
      // getTargets().attached refers only to this extension.
      await worker.evaluate(`(async () => {
        const tabs = await chrome.tabs.query({url: ${JSON.stringify(fixtureUrl)}});
        if (tabs.length !== 1) throw new Error("Fixture tab became ambiguous");
        await chrome.debugger.attach({tabId:tabs[0].id}, "1.3");
        await chrome.debugger.detach({tabId:tabs[0].id});
      })()`);
      console.log(JSON.stringify({ kind: "trusted-input-cleanup", existingCdpTargets: attached, reattachAndDetach: true }));
    }
  } finally {
    await Promise.all(fixtures.map(({ context }) => context.close()));
    await rm(temporary, { recursive: true, force: true });
  }
});
