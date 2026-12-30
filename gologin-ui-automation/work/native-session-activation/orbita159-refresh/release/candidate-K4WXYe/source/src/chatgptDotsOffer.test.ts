import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { chromium } from "playwright";

const button = '<button type="button" class="no-drag cursor-interaction items-center select-none disabled:cursor-default aria-disabled:cursor-default focus:outline-hidden disabled:opacity-40 aria-disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-0 whitespace-nowrap flex border gap-0.75 rounded-lg border-transparent bg-transparent text-text-header-upgrade not-disabled:not-aria-disabled:hover:bg-background-header-upgrade-hover focus-visible:bg-background-header-upgrade-hover data-[state=open]:bg-background-header-upgrade-hover h-8.5 px-3 py-0 text-sm leading-5 font-medium pointer-coarse:h-10 h-8.5 gap-0.75 rounded-lg border border-transparent px-3 py-0 text-sm leading-5 font-medium pointer-coarse:h-10"><img alt="" aria-hidden="true" width="32" height="32" class="pointer-events-none -ms-1.25 block shrink-0" src="/cdn/assets/startup-v2/optimized/assets/holiday-blossie.ccfbed63e6.webp" style="">Try dots for free</button>';

// Use the actual detector, offer gate and handoff. Only external effects are stubbed.
test("after TOTP Auto Create detects Try dots for free while the composer is still loading", async () => {
  const source = await readFile("extensions/chatgpt-login-helper/content.js", "utf8");
  const instrumented = source.replace("  main();", `
    window.probeDots = async (variant, html) => {
      history.replaceState(null, "", variant === "wrong-route" ? "/other" : "/");
      document.body.innerHTML = "<header>" + html + "</header>";
      const header = document.querySelector("header button");
      if (!["public", "composer-only"].includes(variant)) {
        document.body.insertAdjacentHTML("beforeend", '<button data-testid="accounts-profile-button">Profile</button>');
      }
      if (["normal", "composer-only"].includes(variant)) {
        document.body.insertAdjacentHTML("beforeend", '<textarea id="prompt-textarea"></textarea>');
      }
      if (variant === "disabled") header.disabled = true;
      if (variant === "aria-disabled") header.setAttribute("aria-disabled", "true");
      if (variant === "hidden") header.hidden = true;
      if (variant === "duplicate") header.after(header.cloneNode(true));
      if (variant === "other") header.lastChild.textContent = "Try something else for free";
      if (variant === "upgrade") header.lastChild.textContent = "Upgrade";
      if (variant === "unrelated-control") { header.className = ""; header.lastChild.textContent = "Settings"; }
      if (variant === "login") document.body.insertAdjacentHTML("beforeend", '<button>Log in</button>');
      if (variant === "mfa") document.body.insertAdjacentHTML("beforeend", '<input autocomplete="one-time-code">');
      if (variant === "password") document.body.insertAdjacentHTML("beforeend", '<input type="password">');
      const trace = [];
      activeConfig = { mode: "login", nonce: "fixture", loginAttemptId: "test",
        loginUrlAfterTotp: !["public", "composer-only", "gate-off"].includes(variant),
        autoCreateOfferGate: variant !== "gate-off", loginExpiresAt: Date.now() + (variant === "expired" ? -1 : 60000) };
      authorizeUntilStoppedAction = async () => true;
      sessionGet = async key => key === SESSION_PHASE_KEY ? "totp_step" : 4;
      sessionRemove = async () => {
        if (variant === "disappears") header.remove();
        if (variant === "lost-profile") document.querySelector("[data-testid]").remove();
      };
      sendRuntimeBounded = async () => ({ok:true, code:"NONE"});
      sendResult = async (config, state, reason) => { trace.push(state); return {ok:true,terminal:true}; };
      sendState = async () => ({ok:true});
      updateMarker = () => {};
      window.chrome.runtime = {sendMessage: async m => {
        trace.push(m.type);
        return {ok:true,code:"created",requestId:variant === "bad-ack" ? "wrong" : m.payload.requestId, runId:"stub"};
      }};
      const state = detectState();
      if (["profile-only", "normal", "lost-profile", "other", "disappears", "bad-ack"].includes(variant)) {
        await finishLoggedIn(activeConfig);
      } else {
        // Verify handoff rejection directly without waiting for the offer
        // observer deadline on a page where login has already succeeded.
        await requestAutoCreateCtrlShift9(activeConfig);
      }
      return {state, trace};
    };
  `);
  assert.notEqual(source, instrumented);
  const browser = await chromium.launch({ headless: true,
    executablePath: process.env.GLA_CANARY_CHROMIUM || "C:/Program Files/Google/Chrome/Application/chrome.exe",
    args: ["--disable-background-networking", "--disable-extensions"] });
  try {
    const context = await browser.newContext({ offline: true, serviceWorkers: "block" });
    await context.route("**/*", route => route.request().url() === "https://chatgpt.com/"
      ? route.fulfill({contentType: "text/html", body: "<!doctype html><body></body>"}) : route.abort());
    const page = await context.newPage();
    await page.goto("https://chatgpt.com/");
    await page.evaluate(instrumented);
    const probe = (variant: string) => page.evaluate(
      ([id, html]) => (window as any).probeDots(id, html), [variant, button]);
    for (const variant of ["profile-only", "normal", "lost-profile", "other"]) {
      const result = await probe(variant);
      assert.deepEqual(result.trace, ["gla_verified_handoff", "logged_in"], variant);
    }
    for (const variant of ["public", "composer-only", "wrong-route", "gate-off", "expired", "duplicate",
      "disabled", "aria-disabled", "hidden", "login", "password", "mfa", "upgrade", "unrelated-control"]) {
      const result = await probe(variant);
      assert.deepEqual(result.trace, [], variant);
    }
    for (const variant of ["disappears"]) {
      assert.deepEqual((await probe(variant)).trace, ["manual_action_required"], variant);
    }
    assert.deepEqual((await probe("bad-ack")).trace, ["gla_verified_handoff", "manual_action_required"]);
  } finally { await browser.close(); }
});
