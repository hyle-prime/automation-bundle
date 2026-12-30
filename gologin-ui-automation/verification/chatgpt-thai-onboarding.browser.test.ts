import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { chromium } from "playwright";

test("registration recognizes the Thai all-set onboarding seen in the GPM screenshot", {timeout:30000}, async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.TRUSTED_INPUT_TEST_BROWSER || "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    headless: true, args: ["--no-proxy-server"]
  });
  try {
    const page = await browser.newPage();
    const source = (await readFile("extensions/chatgpt-login-helper/content.js", "utf8")).replace(/\r\n/g,"\n");
    const entry = "  main();\n})();";
    assert.equal(source.split(entry).length,2);
    const fixtureSource = source.replace(entry, `
      globalThis.__onboardingFixture = {
        state: () => detectRegistrationState(),
        phaseState: () => registrationStateForPhase("registration_profile_submitted"),
        continueId: () => registrationOnboardingContinue()?.id || null
      };
    })();`);
    const screen = async (body: string, path="/") => {
      await page.route("https://chatgpt.com/**", route => route.fulfill({ contentType:"text/html; charset=utf-8", body:`<!doctype html><meta charset="utf-8">${body}` }));
      await page.goto(`https://chatgpt.com${path}`);
      await page.addScriptTag({content:fixtureSource});
      return page.evaluate(`({state:__onboardingFixture.state(),phaseState:__onboardingFixture.phaseState(),continueId:__onboardingFixture.continueId()})`);
    };
    const thai = '<h2>เรียบร้อยแล้ว</h2><p>ChatGPT อาจทำผิดพลาดได้</p><button id="onboarding-continue">ดำเนินการต่อ</button>';
    await t.test("exact screenshot label is an onboarding step", async () => {
      assert.deepEqual(await screen(`<section role="dialog" aria-modal="true">${thai}</section>`), {
        state:"registration_onboarding_step",phaseState:"registration_onboarding_step",continueId:"onboarding-continue"
      });
    });
    await t.test("onboarding takes precedence over authenticated shell behind the dialog", async () => {
      const result = await screen(`<button data-testid="accounts-profile-button">Profile</button>
        <textarea id="prompt-textarea"></textarea><section role="dialog">${thai}</section>`);
      assert.equal(result.phaseState,"registration_onboarding_step");
      assert.equal(result.continueId,"onboarding-continue");
    });
    await t.test("Thai heading supplied through aria-labelledby is recognized", async () => {
      const result = await screen('<section role="dialog" aria-labelledby="thai-title"><h2 id="thai-title">เรียบร้อยแล้ว</h2><button id="labelled-continue">ดำเนินการต่อ</button></section>');
      assert.equal(result.phaseState,"registration_onboarding_step");
      assert.equal(result.continueId,"labelled-continue");
    });
    await t.test("a background Continue cannot replace the exact dialog action", async () => {
      const result = await screen(`<button id="background">ดำเนินการต่อ</button><section role="dialog">${thai}</section>`);
      assert.equal(result.phaseState,"registration_onboarding_step");
      assert.equal(result.continueId,"onboarding-continue");
    });
    await t.test("duplicate Continue controls in the same all-set dialog remain ambiguous", async () => {
      const result = await screen(`<section role="dialog">${thai}<button>ดำเนินการต่อ</button></section>`);
      assert.equal(result.continueId,null);
    });
    await t.test("an unrelated MFA introduction Continue is not all-set onboarding", async () => {
      const result = await screen('<section role="dialog"><h2>Set up an authenticator app</h2><button id="mfa-intro">Continue</button></section>',"/settings/security");
      assert.equal(result.continueId,null);
      assert.notEqual(result.state,"registration_onboarding_step");
    });
    await t.test("English, Vietnamese and previous Thai labels remain supported", async () => {
      for (const heading of ["You're all set","You’re all set","Bạn đã hoàn tất","คุณพร้อมแล้ว"]) {
        const result = await screen(`<section role="dialog"><h2>${heading}</h2><button id="previous">Continue</button></section>`);
        assert.equal(result.phaseState,"registration_onboarding_step",heading);
        assert.equal(result.continueId,"previous");
      }
    });
    // This is recognition QA only: never accept terms or submit the live page.
  } finally { await browser.close(); }
});
