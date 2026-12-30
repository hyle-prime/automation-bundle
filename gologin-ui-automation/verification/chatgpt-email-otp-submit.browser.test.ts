import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { chromium } from "playwright";

test("email OTP resolves Send code without selecting Resend email", { timeout: 30000 }, async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.TRUSTED_INPUT_TEST_BROWSER || "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    headless: true,
    args: ["--no-proxy-server"]
  });
  try {
    const page = await browser.newPage();
    const source = (await readFile("extensions/chatgpt-login-helper/content.js", "utf8")).replace(/\r\n/g, "\n");
    const entry = "  main();\n})();";
    assert.equal(source.split(entry).length, 2);
    const fixture = source.replace(entry, `
      globalThis.__otpSubmitFixture = {
        target: () => registrationContinueButton(document.getElementById("code"))?.id || null,
        activate: async () => {
          const resolve = () => registrationContinueButton(document.getElementById("code"));
          return activateRegistrationElement(resolve(), 0, resolve);
        }
      };
      activateTrustedElement = async () => null;
    })();`);
    const input = '<input id="code" name="code" autocomplete="one-time-code">';
    const screen = async (body: string, url = "https://auth.openai.com/email-verification") => {
      await page.unroute("**/*");
      await page.route("**/*", route => route.fulfill({
        contentType: "text/html; charset=utf-8",
        body: `<!doctype html><meta charset="utf-8">${body}`
      }));
      await page.goto(url);
      await page.addScriptTag({ content: fixture });
      return page.evaluate("globalThis.__otpSubmitFixture.target()");
    };

    await t.test("observed Thai primary and resend submits resolve the primary", async () => {
      assert.equal(await screen(`<form>${input}
        <button id="send" name="intent" type="submit">ส่งรหัส</button>
        <button id="resend" name="intent" type="submit">ส่งอีเมลซ้ำ</button></form>`), "send");
    });
    await t.test("English and Vietnamese forms retain primary resolution", async () => {
      for (const [send, resend] of [["Submit code", "Resend email"], ["Send code", "Resend email"], ["Gửi mã", "Gửi lại email"], ["Continue", "Resend email"]]) {
        assert.equal(await screen(`<form>${input}<button id="send" type="submit">${send}</button>
          <button id="resend" type="submit">${resend}</button></form>`), "send");
      }
    });
    await t.test("resend alone never substitutes for an unavailable primary", async () => {
      assert.equal(await screen(`<form>${input}<button id="resend" type="submit">ส่งอีเมลซ้ำ</button></form>`), null);
    });
    await t.test("resend text cannot be overridden by a primary aria-label", async () => {
      assert.equal(await screen(`<form>${input}<button id="resend" type="submit" aria-label="Send code">Resend email</button></form>`), null);
    });
    await t.test("a sole submit with an unknown label is never guessed", async () => {
      assert.equal(await screen(`<form>${input}<button id="unknown" type="submit">↻</button></form>`), null);
    });
    await t.test("two primary submits are ambiguous even with a background Continue", async () => {
      assert.equal(await screen(`<button type="submit">Continue</button><form>${input}
        <button type="submit">ส่งรหัส</button><button type="submit">ส่งรหัส</button></form>`), null);
    });
    await t.test("controls in another form cannot substitute for the associated form", async () => {
      assert.equal(await screen(`<form>${input}<button type="submit">Resend email</button></form>
        <form><button id="other" type="submit">Send code</button></form>`), null);
    });
    await t.test("a delayed primary is re-resolved and dispatched once", async () => {
      await screen(`<form onsubmit="event.preventDefault()">${input}
        <button id="send" name="intent" type="submit" disabled hidden>ส่งรหัส</button>
        <button id="resend" name="intent" type="submit">ส่งอีเมลซ้ำ</button></form>
        <script>window.sendClicks=0;window.resendClicks=0;
          document.getElementById('send').onclick=()=>window.sendClicks++;
          document.getElementById('resend').onclick=()=>window.resendClicks++;
        </script>`);
      assert.equal(await page.evaluate("globalThis.__otpSubmitFixture.target()"), null);
      await page.clock.install();
      await page.evaluate(() => {
        setTimeout(() => {
          const button = document.getElementById("send") as HTMLButtonElement;
          button.hidden = false;
          button.disabled = false;
        }, 120000);
      });
      await page.clock.fastForward(120000);
      assert.equal(await page.evaluate("globalThis.__otpSubmitFixture.target()"), "send");
      assert.equal(await page.evaluate("globalThis.__otpSubmitFixture.activate()"), true);
      assert.deepEqual(await page.evaluate("({send:window.sendClicks,resend:window.resendClicks})"), { send: 1, resend: 0 });
    });
    await t.test("disabled primary is never replaced by the enabled resend", async () => {
      assert.equal(await screen(`<form>${input}<button id="send" type="submit" disabled>ส่งรหัส</button>
        <button id="resend" type="submit">ส่งอีเมลซ้ำ</button></form>`), "send");
      assert.equal(await page.evaluate("globalThis.__otpSubmitFixture.activate()"), false);
    });
    await t.test("legacy unique submit on email verification remains supported", async () => {
      assert.equal(await screen(`<form>${input}<button id="legacy" type="submit">Confirm</button></form>`), "legacy");
    });
    await t.test("password and authenticator forms keep their existing resolver", async () => {
      assert.equal(await screen('<form><input id="code" name="new-password" type="password"><button id="password" type="submit">Continue</button></form>',
        "https://auth.openai.com/create-account/password"), "password");
      assert.equal(await screen('<form><input id="code" name="verification-code" autocomplete="one-time-code"><button id="verify" type="submit">Verify</button></form>',
        "https://chatgpt.com/settings/security"), "verify");
    });
  } finally {
    await browser.close();
  }
});
