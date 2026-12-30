import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { chromium } from "playwright";

test("real content-script world resolves the supplied MFA dialog and reaches offline enrollment boundary", { timeout: 60000 }, async () => {
  const temporary = await mkdtemp(join(tmpdir(), "gla-mfa-isolated-"));
  const extension = join(temporary, "extension");
  let context;
  try {
    await cp(resolve("extensions/chatgpt-login-helper"), extension, { recursive: true,
      filter: path => !path.includes("native-host") });
    const content = (await readFile(join(extension, "content.js"), "utf8")).replace(/\r\n/g, "\n");
    const entry = "  main();\n})();";
    assert.equal(content.split(entry).length, 2);
    await writeFile(join(extension, "content.js"), content.replace(entry, `
      const fixtureResults = [];
      sendState = async () => ({ok:true});
      sendResult = async (_config, state, notes) => {fixtureResults.push({state,notes});return {ok:true,terminal:true};};
      requestRegistrationMfaEnrollment = async () => {throw new Error("offline_enrollment_boundary");};
      globalThis.__mfaIsolatedFixture = {
        prepare: async () => {
          activeConfig = {mode:"registration",nonce:"offline-mfa-fixture"};
          await sessionSet(SESSION_KEY, activeConfig.nonce);
        },
        inspect: () => {
          const input = registrationMfaSetupInput();
          const root = registrationMfaSetupRoot(input);
          return {state:detectRegistrationMfaState(),hasInput:!!input,
            headingCount:renderedControlsByText(/^Connect your authenticator app$/iu,"h1,h2,h3,[role=heading]",root).length,
            hasReveal:!!registrationMfaSecretRevealControl(root)};
        },
        run: async () => {
          try {const result=await submitRegistrationMfaSetup({...activeConfig,registrationExpiresAt:Date.now()+30000});return {result,fixtureResults};}
          catch(error){return {boundary:error.message==="offline_enrollment_boundary",fixtureResults};}
        }
      };
    })();`));
    context = await chromium.launchPersistentContext("", {
      executablePath: process.env.TRUSTED_INPUT_TEST_BROWSER || "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
      headless: true, ignoreDefaultArgs: ["--disable-extensions"],
      args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`, "--no-proxy-server"]
    });
    await (context.serviceWorkers()[0] || context.waitForEvent("serviceworker"));
    const page = await context.newPage();
    const telemetry: unknown[] = [];
    page.on("console", message => {
      if (message.text().startsWith("GLA_TRUSTED_INPUT_V1:")) telemetry.push(JSON.parse(message.text().split("GLA_TRUSTED_INPUT_V1:")[1]!));
    });
    await page.route("https://chatgpt.com/**", route => route.fulfill({ contentType: "text/html", body: `
      <div role="dialog"><h2>Connect your authenticator app</h2><div><form>
      <fieldset><div><label>Code<input name="verification-code" autocomplete="one-time-code" maxlength="6"></label></div></fieldset>
      <button id="manual" type="button">Can’t scan? Enter the code manually</button>
      <button type="button">Cancel</button><button type="submit" disabled>Verify</button></form></div></div>
      <script>window.fixtureClicks=0;document.getElementById('manual').onclick=()=>{
        window.fixtureClicks++;const code=document.createElement('code');code.textContent='GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
        document.querySelector('form').appendChild(code);
      };</script>` }));
    const cdp = await context.newCDPSession(page);
    const contexts: number[] = [];
    cdp.on("Runtime.executionContextCreated", ({ context }) => contexts.push(context.id));
    await cdp.send("Runtime.enable");
    await page.goto("https://chatgpt.com/settings/security");
    let contextId = 0;
    for (const id of contexts) {
      const result = await cdp.send("Runtime.evaluate", { contextId: id,
        expression: "typeof globalThis.__mfaIsolatedFixture==='object'", returnByValue: true }).catch(() => null);
      if (result?.result.value === true) { assert.equal(contextId, 0); contextId = id; }
    }
    assert.ok(contextId, "The extension's isolated world must be present");
    const call = async (method: string) => {
      const result = await cdp.send("Runtime.evaluate", { contextId,
        expression: `globalThis.__mfaIsolatedFixture.${method}()`, awaitPromise: true, returnByValue: true });
      assert.equal(result.exceptionDetails, undefined);
      return result.result.value;
    };
    await call("prepare");
    assert.deepEqual(await call("inspect"), {state:"registration_mfa_setup",hasInput:true,headingCount:1,hasReveal:true});
    const result = await call("run");
    assert.deepEqual(result, {boundary:true,fixtureResults:[]}, JSON.stringify({result,telemetry}));
    assert.equal(await page.evaluate("window.fixtureClicks"), 1);
    // SPA hydration may expose the OTP field before its help control is ready.
    // The exported user trace was captured after the failed attempt, so this
    // fixture covers that earlier unobserved boundary without clicking twice.
    await page.evaluate(() => {
      document.querySelector('code')!.remove();
      const button = document.getElementById('manual') as HTMLButtonElement;
      button.disabled = true;
      button.style.display = 'none';
      setTimeout(() => { button.disabled = false; button.style.display = ''; }, 800);
    });
    const delayedResult = await call("run");
    assert.deepEqual(delayedResult, {boundary:true,fixtureResults:[]}, JSON.stringify({delayedResult,telemetry}));
    assert.equal(await page.evaluate("window.fixtureClicks"), 2);
  } finally {
    await context?.close();
    await rm(temporary, {recursive:true,force:true});
  }
});
