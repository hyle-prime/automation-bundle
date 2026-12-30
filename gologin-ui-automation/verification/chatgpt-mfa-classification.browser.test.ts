import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { chromium } from "playwright";

test("MFA recognizes the observed authenticator dialog without requesting email OTP", { timeout: 30000 }, async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.TRUSTED_INPUT_TEST_BROWSER || "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    headless: true
  });
  try {
    const page = await browser.newPage();
    const content = (await readFile("extensions/chatgpt-login-helper/content.js", "utf8")).replace(/\r\n/g, "\n");
    const entry = "  main();\n})();";
    assert.equal(content.split(entry).length, 2);
    const fixtureSource = content.replace(entry, `
      globalThis.__mfaFixture = {
        state: () => detectRegistrationMfaState(),
        input: () => registrationMfaSetupInput()?.getAttribute("name") || null,
        reveal: () => registrationMfaSecretRevealControl(registrationMfaSetupRoot(registrationMfaSetupInput()))?.id || null,
        details: () => {
          const setup = registrationMfaSetupControls();
          return {
            stage: setup.stage,
            action: setup.action?.id || null,
            hasSecret: Boolean(setup.root && registrationMfaSecret(setup.root))
          };
        },
        context: () => ({href:location.href,toggle:Boolean(registrationMfaAuthenticatorToggle())})
      };
    })();`);
    const inspect = async (body: string, path = "/settings/security") => {
      await page.unroute("https://chatgpt.com/**");
      await page.route("https://chatgpt.com/**", route => route.fulfill({
        contentType: "text/html; charset=utf-8",
        body: `<!doctype html><meta charset="utf-8">${body}`
      }));
      await page.goto(`https://chatgpt.com${path}`);
      await page.addScriptTag({ content: fixtureSource });
      return page.evaluate(`({state: globalThis.__mfaFixture.state(), input: globalThis.__mfaFixture.input()})`);
    };
    const code = '<input name="verification-code" autocomplete="one-time-code">';
    const setup = (fields = code) => `<section role="dialog"><h2>Connect your authenticator app</h2>${fields}<button>Verify</button></section>`;
    const thaiSettingsContext = '<div id="auth-app-label">แอปยืนยันตัวตน</div><button role="switch" aria-labelledby="auth-app-label" aria-checked="false"></button>';

    await t.test("observed verification-code field belongs to authenticator setup", async () => {
      assert.deepEqual(await inspect(setup()), { state: "registration_mfa_setup", input: "verification-code" });
    });
    await t.test("actual email verification retains its separate routing", async () => {
      await page.unroute("https://auth.openai.com/**");
      await page.route("https://auth.openai.com/**", route => route.fulfill({
        contentType: "text/html",
        body: `<section role="dialog"><h2>Check your email</h2>${code}</section>`
      }));
      await page.goto("https://auth.openai.com/email-verification");
      await page.addScriptTag({ content: fixtureSource });
      assert.deepEqual(await page.evaluate(`({state: globalThis.__mfaFixture.state(), input: globalThis.__mfaFixture.input()})`), {
        state: "registration_mfa_email_otp_step", input: null
      });
    });
    await t.test("generic Enter the code on auth.openai.com remains email verification", async () => {
      await page.unroute("https://auth.openai.com/**");
      await page.route("https://auth.openai.com/**", route => route.fulfill({
        contentType: "text/html",
        body: `<section role="dialog"><h2>Enter the code</h2>${code}</section>`
      }));
      await page.goto("https://auth.openai.com/email-verification");
      await page.addScriptTag({ content: fixtureSource });
      assert.deepEqual(await page.evaluate(`({state: globalThis.__mfaFixture.state(), input: globalThis.__mfaFixture.input()})`), {
        state: "registration_mfa_email_otp_step", input: null
      });
    });
    await t.test("Thai multi-screen enrollment stages never fall through to email OTP", async () => {
      const screens = [
        {
          body: `${thaiSettingsContext}<section role="dialog"><h2>ตั้งค่าแอปยืนยันตัวตน</h2><button id="intro" type="submit">ดำเนินการต่อ</button></section>`,
          expected: { stage: "intro", action: "intro", hasSecret: false }
        },
        {
          body: `${thaiSettingsContext}<section role="dialog"><h2>เพิ่มบัญชีของคุณลงในแอป</h2>
            <button id="key">คีย์</button><button>คิวอาร์โค้ด</button>
            <span>GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ</span>
            <button id="method-continue" type="submit">ดำเนินการต่อ</button></section>`,
          expected: { stage: "method", action: "method-continue", hasSecret: true }
        },
        {
          body: `${thaiSettingsContext}<section role="dialog"><h2>ป้อนรหัส</h2>${code}<button type="submit">ดำเนินการต่อ</button></section>`,
          expected: { stage: "code", action: null, hasSecret: false }
        },
        {
          body: `${thaiSettingsContext}<section role="dialog"><h2>เพิ่มแอปยืนยันตัวตนแล้ว</h2><button id="finish" type="submit">เสร็จสิ้น</button></section>`,
          expected: { stage: "complete", action: "finish", hasSecret: false }
        },
        {
          body: `${thaiSettingsContext}<main><button>เพิ่มวิธีสำรอง</button><button id="backup-skip">ไว้ทีหลัง</button></main>`,
          expected: { stage: "backup", action: "backup-skip", hasSecret: false }
        }
      ];
      for (const screen of screens) {
        const result = await inspect(screen.body, "/");
        const details = await page.evaluate("globalThis.__mfaFixture.details()");
        const context = await page.evaluate("globalThis.__mfaFixture.context()");
        assert.equal(result.state, "registration_mfa_setup", JSON.stringify({expected:screen.expected,details,context}));
        assert.deepEqual(details, screen.expected);
      }
    });
    await t.test("Thai Key tab resolves only the scoped Key control", async () => {
      await inspect(`${thaiSettingsContext}<section role="dialog"><h2>เพิ่มบัญชีของคุณลงในแอป</h2>
        <button id="key-control">คีย์</button><button>คิวอาร์โค้ด</button>
        <button id="method-continue" type="submit">ดำเนินการต่อ</button></section>`, "/");
      assert.equal(await page.evaluate("globalThis.__mfaFixture.reveal()"), "key-control");
    });
    await t.test("live Thai first-variant manual-key label resolves inside its setup dialog", async () => {
      await inspect(`${thaiSettingsContext}<section role="dialog"><h2>เชื่อมต่อแอปยืนยันตัวตนของคุณ</h2>
        ${code}<button id="thai-manual">สแกนไม่ได้ใช่ไหม ป้อนโค้ดด้วยตนเอง</button>
        <button type="submit">ยืนยัน</button></section>`, "/");
      assert.equal(await page.evaluate("globalThis.__mfaFixture.state()"), "registration_mfa_setup");
      assert.equal(await page.evaluate("globalThis.__mfaFixture.reveal()"), "thai-manual");
    });
    await t.test("duplicate Thai enrollment dialogs fail closed", async () => {
      const dialog = '<section role="dialog"><h2>ตั้งค่าแอปยืนยันตัวตน</h2><button type="submit">ดำเนินการต่อ</button></section>';
      assert.deepEqual(await inspect(thaiSettingsContext + dialog + dialog, "/"), {
        state: "unknown", input: null
      });
    });
    await t.test("ambiguous setup fields never fall through to email OTP", async () => {
      assert.deepEqual(await inspect(setup(code + code)), { state: "unknown", input: null });
    });
    await t.test("two setup dialogs are ambiguous", async () => {
      assert.deepEqual(await inspect(setup() + setup()), { state: "unknown", input: null });
    });
    await t.test("setup field outside the expected route is not actionable", async () => {
      assert.deepEqual(await inspect(setup(), "/"), { state: "unknown", input: null });
    });
    await t.test("disabled setup field is not treated as an email challenge", async () => {
      assert.deepEqual(await inspect(setup('<input name="verification-code" autocomplete="one-time-code" disabled>')), {
        state: "unknown", input: null
      });
    });
    await t.test("unrelated OTP controls outside the setup dialog are ignored", async () => {
      assert.deepEqual(await inspect(setup() + '<input name="code" autocomplete="one-time-code">'), {
        state: "registration_mfa_setup", input: "verification-code"
      });
    });
    await t.test("legacy authenticator markup still works without heading dependency", async () => {
      assert.deepEqual(await inspect('<input id="totp_otp" name="totp_otp">'), {
        state: "registration_mfa_setup", input: "totp_otp"
      });
    });
    await t.test("a unique scan-help control in the observed dialog supports label changes", async () => {
      // The label below is fixture text; the live snapshot supplied its scan_help category.
      await inspect(setup(code + '<button id="scan-help">Need help scanning?</button>'));
      assert.equal(await page.evaluate("globalThis.__mfaFixture.reveal()"), "scan-help");
    });
    await t.test("exact supplied manual-entry label resolves inside a native dialog with a nested form", async () => {
      await inspect(`<dialog open aria-labelledby="mfa-heading">
        <h2 id="mfa-heading">Connect your authenticator app</h2>
        <div><form>${code}<button id="manual-entry" type="button">Can’t scan? Enter the code manually</button>
          <button type="button">Cancel</button><button type="submit" disabled>Verify</button></form></div>
      </dialog>`);
      assert.equal(await page.evaluate("globalThis.__mfaFixture.state()"), "registration_mfa_setup");
      assert.equal(await page.evaluate("globalThis.__mfaFixture.reveal()"), "manual-entry");
    });
    await t.test("straight-apostrophe manual-entry label also resolves in the observed context", async () => {
      await inspect(setup(code + '<button id="manual-entry" type="button">Can\'t scan? Enter the code manually</button>'));
      assert.equal(await page.evaluate("globalThis.__mfaFixture.reveal()"), "manual-entry");
    });
    await t.test("ambiguous scan-help controls are never chosen by position", async () => {
      await inspect(setup(code + '<button id="one">Scan help</button><button id="two">Scanning instructions</button>'));
      assert.equal(await page.evaluate("globalThis.__mfaFixture.reveal()"), null);
    });
    await t.test("scan-related background buttons cannot substitute for dialog controls", async () => {
      await inspect(setup() + '<button id="background">Scan help</button>');
      assert.equal(await page.evaluate("globalThis.__mfaFixture.reveal()"), null);
    });
    await t.test("scan-help in an email challenge is not authenticator setup", async () => {
      await inspect(`<section role="dialog"><h2>Check your email</h2>${code}<button id="other">Scan help</button></section>`);
      assert.equal(await page.evaluate("globalThis.__mfaFixture.reveal()"), null);
    });
    await t.test("Thai four-screen enrollment completes each action exactly once", async () => {
      const flowPage = await browser.newPage();
      try {
        const flowSource = content.replace(entry, `
          const fixtureResults = [];
          let successCount = 0;
          sessionSet = async () => undefined;
          sessionGet = async () => "";
          sleepRandomDelay = async () => undefined;
          activateTrustedElement = async () => null;
          sendState = async () => ({ok:true});
          sendResult = async (_config,state,notes) => {fixtureResults.push({state,notes});return {ok:true};};
          requestRegistrationMfaEnrollment = async () => ({code:"123456",validForMs:29000});
          fillRegistrationInput = async (input,value) => {input.value=value;return true;};
          completeRegistrationMfaEnrollment = async () => ({ok:true,accountRecordPersisted:true});
          sendRegistrationSuccess = async () => {successCount++;};
          globalThis.__mfaFlowFixture = {
            run: async () => {
              try {
                const result = await submitRegistrationMfaSetup({
                  mode:"registration",nonce:"fixture",registrationExpiresAt:Date.now()+30000
                });
                return {result,fixtureResults,successCount};
              } catch (error) {
                return {error:error.message,fixtureResults,successCount};
              }
            },
            state: () => detectRegistrationMfaState(),
            stage: () => registrationMfaSetupControls().stage
          };
        })();`);
        await flowPage.route("https://chatgpt.com/**", route => route.fulfill({
          contentType: "text/html; charset=utf-8",
          body: `<!doctype html><meta charset="utf-8">
            ${thaiSettingsContext}
            <section id="mfa-dialog" role="dialog">
              <h2>ตั้งค่าแอปยืนยันตัวตน</h2>
              <button id="intro" type="submit">ดำเนินการต่อ</button>
            </section>
            <script>
              window.fixtureClicks={intro:0,key:0,method:0,verify:0,finish:0};
              const dialog=document.getElementById("mfa-dialog");
              const bindMethod=()=>{
                document.getElementById("key").onclick=()=>{
                  window.fixtureClicks.key++;
                  const span=document.createElement("span");
                  span.id="setup-key";
                  span.textContent="GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
                  dialog.insertBefore(span,document.getElementById("method-continue"));
                };
                document.getElementById("method-continue").onclick=()=>{
                  window.fixtureClicks.method++;
                  dialog.innerHTML='<h2>ป้อนรหัส</h2><input name="verification-code" autocomplete="one-time-code"><button type="submit">ดำเนินการต่อ</button>';
                  dialog.querySelector('button[type="submit"]').onclick=()=>{
                    window.fixtureClicks.verify++;
                    document.querySelector('button[role="switch"]').setAttribute('aria-checked','true');
                    dialog.innerHTML='<h2>เพิ่มแอปยืนยันตัวตนแล้ว</h2><button id="finish" type="submit">เสร็จสิ้น</button>';
                    document.getElementById('finish').onclick=()=>{
                      window.fixtureClicks.finish++;
                      dialog.remove();
                    };
                  };
                };
              };
              document.getElementById("intro").onclick=()=>{
                window.fixtureClicks.intro++;
                dialog.innerHTML='<h2>เพิ่มบัญชีของคุณลงในแอป</h2><button id="key">คีย์</button><button>คิวอาร์โค้ด</button><button id="method-continue" type="submit">ดำเนินการต่อ</button>';
                bindMethod();
              };
            </script>`
        }));
        await flowPage.goto("https://chatgpt.com/");
        await flowPage.addScriptTag({content:flowSource});
        const result = await flowPage.evaluate("globalThis.__mfaFlowFixture.run()");
        assert.deepEqual(result, {result:true,fixtureResults:[],successCount:1});
        assert.deepEqual(await flowPage.evaluate("window.fixtureClicks"), {
          intro:1,key:1,method:1,verify:1,finish:1
        });
        assert.equal(await flowPage.locator("#mfa-dialog").count(), 0);
        assert.equal(await flowPage.locator('button[role="switch"]').getAttribute("aria-checked"), "true");
      } finally {
        await flowPage.close();
      }
    });
    await t.test("Thai first-variant setup waits for manual key and skips backup method once", async () => {
      const flowPage = await browser.newPage();
      try {
        const flowSource = content.replace(entry, `
          const fixtureResults = [];
          let successCount = 0;
          sessionSet = async () => undefined;
          sessionGet = async () => "";
          sleepRandomDelay = async () => undefined;
          activateTrustedElement = async () => null;
          sendState = async () => ({ok:true});
          sendResult = async (_config,state,notes) => {fixtureResults.push({state,notes});return {ok:true};};
          requestRegistrationMfaEnrollment = async () => ({code:"123456",validForMs:29000});
          fillRegistrationInput = async (input,value) => {input.value=value;return true;};
          completeRegistrationMfaEnrollment = async () => ({ok:true,accountRecordPersisted:true});
          sendRegistrationSuccess = async () => {successCount++;};
          globalThis.__mfaFirstVariantFixture = {
            run: async () => {
              try {
                const result = await submitRegistrationMfaSetup({
                  mode:"registration",nonce:"first-variant",registrationExpiresAt:Date.now()+30000
                });
                return {result,fixtureResults,successCount};
              } catch (error) {
                return {error:error.message,fixtureResults,successCount};
              }
            }
          };
        })();`);
        await flowPage.route("https://chatgpt.com/**", route => route.fulfill({
          contentType: "text/html; charset=utf-8",
          body: `<!doctype html><meta charset="utf-8"><main id="surface">
            ${thaiSettingsContext}
            <section id="first-dialog" role="dialog"><h2>เชื่อมต่อแอปยืนยันตัวตนของคุณ</h2>
              <button id="manual-key" type="button">สแกนไม่ได้ใช่ไหม ป้อนโค้ดด้วยตนเอง</button>
              <input name="verification-code" autocomplete="one-time-code">
              <button id="verify" type="submit">ยืนยัน</button>
            </section></main>
            <script>
              window.fixtureClicks={manual:0,verify:0,skip:0};
              const surface=document.getElementById('surface');
              const dialog=document.getElementById('first-dialog');
              document.getElementById('manual-key').onclick=()=>{
                window.fixtureClicks.manual++;
                const code=document.createElement('code');
                code.textContent='GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
                dialog.insertBefore(code,document.getElementById('verify'));
              };
              document.getElementById('verify').onclick=()=>{
                window.fixtureClicks.verify++;
                dialog.remove();
                surface.insertAdjacentHTML('beforeend','<button id="backup-add">เพิ่มวิธีสำรอง</button><button id="backup-skip">ไว้ทีหลัง</button>');
                document.getElementById('backup-skip').onclick=()=>{
                  window.fixtureClicks.skip++;
                  document.querySelector('button[role="switch"]').setAttribute('aria-checked','true');
                  document.getElementById('backup-add').remove();
                  document.getElementById('backup-skip').remove();
                };
              };
            </script>`
        }));
        await flowPage.goto("https://chatgpt.com/settings/security");
        await flowPage.addScriptTag({content:flowSource});
        const result = await flowPage.evaluate("globalThis.__mfaFirstVariantFixture.run()");
        assert.deepEqual(result, {result:true,fixtureResults:[],successCount:1});
        assert.deepEqual(await flowPage.evaluate("window.fixtureClicks"), {manual:1,verify:1,skip:1});
        assert.equal(await flowPage.locator('button[role="switch"]').getAttribute("aria-checked"), "true");
        assert.equal(await flowPage.locator("#backup-skip").count(), 0);
      } finally {
        await flowPage.close();
      }
    });
  } finally {
    await browser.close();
  }
});
