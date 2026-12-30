import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { chromium } from "playwright";

test("MFA entry resolves the Thai Security controls observed through GPM MCP", {timeout:30000}, async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.TRUSTED_INPUT_TEST_BROWSER || "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    headless:true, args:["--no-proxy-server"]
  });
  try {
    const page = await browser.newPage();
    const content = (await readFile("extensions/chatgpt-login-helper/content.js","utf8")).replace(/\r\n/g,"\n");
    const entry = "  main();\n})();";
    assert.equal(content.split(entry).length,2);
    const fixture = content.replace(entry, `
      globalThis.__securityFixture = {
        toggleId: () => registrationMfaAuthenticatorToggle()?.id || null,
        securityId: () => registrationMfaSecurityControl()?.id || null
      };
    })();`);
    const inspect = async (body: string) => {
      await page.route("https://chatgpt.com/**", route => route.fulfill({
        contentType:"text/html; charset=utf-8",body:`<!doctype html><meta charset="utf-8">${body}`
      }));
      await page.goto("https://chatgpt.com/settings/security");
      await page.addScriptTag({content:fixture});
      return page.evaluate("({toggle:__securityFixture.toggleId(),security:__securityFixture.securityId()})");
    };
    const switchFor = (id: string, labelId: string, label: string) =>
      `<div id="${labelId}">${label}</div><button id="${id}" type="button" role="switch" aria-checked="false" data-state="unchecked" aria-labelledby="${labelId}"></button>`;
    await t.test("Thai authenticator is resolved through aria-labelledby among unrelated switches", async () => {
      const result = await inspect(switchFor("sms","sms-label","ข้อความ SMS")
        + switchFor("authenticator","auth-label","แอปยืนยันตัวตน")
        + switchFor("lockdown","lock-label","โหมดล็อกดาวน์"));
      assert.equal(result.toggle,"authenticator");
    });
    await t.test("the observed Thai Security navigation name is recognized", async () => {
      assert.equal((await inspect('<button id="security-tab" type="button">ความปลอดภัยและการลงชื่อเข้าใช้</button>')).security,"security-tab");
    });
    await t.test("changing generated label IDs does not change the target", async () => {
      assert.equal((await inspect(switchFor("authenticator","_r_new_-label","แอปยืนยันตัวตน"))).toggle,"authenticator");
    });
    await t.test("SMS alone cannot substitute for authenticator", async () => {
      assert.equal((await inspect(switchFor("sms","sms-label","ข้อความ SMS"))).toggle,null);
    });
    await t.test("duplicate authenticator switches are ambiguous", async () => {
      assert.equal((await inspect(switchFor("one","label1","แอปยืนยันตัวตน")
        + switchFor("two","label2","แอปยืนยันตัวตน"))).toggle,null);
    });
    await t.test("unlabelled switches are not selected by position", async () => {
      assert.equal((await inspect('<button role="switch" id="one"></button><button role="switch" id="two"></button>')).toggle,null);
    });
    await t.test("existing English and Vietnamese authenticator names remain supported", async () => {
      for (const label of ["Authenticator app","Authentication app","Ứng dụng xác thực"]) {
        assert.equal((await inspect(switchFor("authenticator","label",label))).toggle,"authenticator");
      }
    });
  } finally { await browser.close(); }
});
