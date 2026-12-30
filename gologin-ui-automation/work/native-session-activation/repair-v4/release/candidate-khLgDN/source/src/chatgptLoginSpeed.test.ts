import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { chromium, type Page } from "playwright";

const content = readFileSync("extensions/chatgpt-login-helper/content.js", "utf8");
// Full content runtime, isolated dummy forms, no real bridge or credentials.
const install = content.replace("  main();", `
  const pauses = [];
  sleep = async ms => { pauses.push(ms); await new Promise(r => setTimeout(r, ms)); };
  activeConfig = { mode: "login", nonce: "local-fixture", loginUntilStopped: false };
  sessionGet = async key => key === SESSION_KEY ? "local-fixture" : "dom";
  authorizeUntilStoppedAction = async () => !automationOwnershipLost;
  window.speedFixture = {
    pauses, config: activeConfig,
    fill: (input, value) => fillInput(input, value, { fieldSettleDelayMs: 0 }),
    submit: input => submitClaimedLoginStep(activeConfig, input, "email_step"),
    activate: button => activateElement(button),
    prepare: prepareLoginSubmitControl,
    waitState: waitForState,
    stop: () => { automationOwnershipLost = true; document.body.dataset.stopped = "true"; }
  };
`);

async function setup(page: Page, html: string) {
  await page.setContent(`<style>input,button{display:block;width:240px;height:32px;margin:4px}</style>${html}`);
  await page.addScriptTag({ content: install });
}

test("fast login waits for late enable and submits each field once without artificial pauses", async () => {
  const browser = await chromium.launch({ channel: "msedge", headless: true });
  try {
    const page = await browser.newPage();
    await setup(page, '<form onsubmit="event.preventDefault();window.submits=(window.submits||0)+1"><input type=email><button disabled>Continue</button></form>');
    const result = await page.evaluate(async () => {
      const f = (window as any).speedFixture;
      const input = document.querySelector("input")!;
      const button = document.querySelector("button")!;
      let enabledAt = 0, clickedAt = 0;
      button.addEventListener("click", () => { clickedAt = performance.now(); });
      assertBrowser(await f.fill(input, "fixture@example.invalid"), "field must commit");
      setTimeout(() => { enabledAt = performance.now(); button.disabled = false; }, 120);
      const sent = await f.submit(input);
      const repeated = await f.submit(input);
      return { sent, repeated, submits: (window as any).submits, pauses: f.pauses, value: input.value, readyToClickMs: clickedAt - enabledAt };
      function assertBrowser(value: boolean, message: string) { if (!value) throw new Error(message); }
    });
    assert.equal(result.sent, true);
    assert.equal(result.repeated, false);
    assert.equal(result.submits, 1);
    assert.equal(result.value, "fixture@example.invalid");
    assert(result.readyToClickMs >= 0 && result.readyToClickMs < 400, JSON.stringify(result));
    assert.deepEqual(result.pauses, [0], "only the controlled-input event-loop yield remains");
  } finally { await browser.close(); }
});

test("fast login keeps controlled-input rollback, stale form, overlay and Stop guards", async () => {
  const browser = await chromium.launch({ channel: "msedge", headless: true });
  try {
    for (const kind of ["rollback", "changed", "replaced", "overlay", "stop"]) {
      const page = await browser.newPage();
      await setup(page, '<form onsubmit="event.preventDefault();window.submits=(window.submits||0)+1"><input type=email><button disabled>Continue</button></form>');
      const result = await page.evaluate(async kind => {
        const f = (window as any).speedFixture, input = document.querySelector("input")!, button = document.querySelector("button")!;
        if (kind === "rollback") input.addEventListener("input", () => setTimeout(() => { input.value = ""; }, 0));
        const filled = await f.fill(input, "fixture@example.invalid");
        if (kind === "rollback") return { filled, sent: false, submits: (window as any).submits || 0 };
        if (kind === "overlay") {
          button.disabled = false;
          const cover = document.createElement("div"); cover.style.cssText = "position:fixed;inset:0;z-index:9999"; document.body.append(cover);
          return { filled, sent: Boolean(await f.prepare(input, 50)), submits: (window as any).submits || 0 };
        }
        setTimeout(() => {
          if (kind === "replaced") input.replaceWith(input.cloneNode());
          else if (kind === "changed") { input.value = "changed@example.invalid"; button.disabled = false; }
          else f.stop();
        }, 60);
        const sent = await f.submit(input);
        return { filled, sent, submits: (window as any).submits || 0, claimed: f.config.loginSubmittedControls?.has(input) || false };
      }, kind);
      assert.equal(result.sent, false, kind);
      assert.equal(result.submits, 0, kind);
      if (kind === "changed") assert.equal(result.claimed, false, "changed field must not consume its submit claim");
      if (kind === "rollback") assert.equal(result.filled, false);
      await page.close();
    }
  } finally { await browser.close(); }
});

test("login page-state wait wakes on a DOM transition, registration retains its pacing", async () => {
  const browser = await chromium.launch({ channel: "msedge", headless: true });
  try {
    const page = await browser.newPage();
    await setup(page, "<div>Loading</div>");
    const result = await page.evaluate(async () => {
      const f = (window as any).speedFixture;
      const start = performance.now();
      setTimeout(() => {
        document.body.innerHTML = '<form><input type="email" name="email"><button>Continue</button></form>';
      }, 75);
      const state = await f.waitState(["email_step"], 3000);
      return { state, elapsedMs: performance.now() - start, pauses: f.pauses };
    });
    assert.equal(result.state, "email_step");
    assert(result.elapsedMs < 400, JSON.stringify(result));
    assert.deepEqual(result.pauses, []);
    // Registration constants and default activation path are unchanged by the
    // immediate option; exercise that path on a new independent document.
    await page.reload();
    await setup(page, '<button onclick="window.clicks=(window.clicks||0)+1">Continue</button>');
    const registration = await page.evaluate(async () => {
      const f = (window as any).speedFixture;
      f.config.mode = "registration";
      const clicked = await f.activate(document.querySelector("button"));
      return { clicked, pauses: f.pauses, count: (window as any).clicks };
    });
    assert.equal(registration.clicked, true);
    assert.equal(registration.count, 1);
    assert.deepEqual(registration.pauses, [100, 750]);
  } finally { await browser.close(); }
});
