import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import ts from "typescript";
import { chromium, type Page } from "playwright";

const source = await readFile("extensions/chatgpt-login-helper/content.js", "utf8");
const ast = ts.createSourceFile("content.js", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const functions = new Map<string, string>();
const constants = new Map<string, string>();

function collect(node: ts.Node): void {
  if (ts.isFunctionDeclaration(node) && node.name) functions.set(node.name.text, node.getText(ast));
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
    constants.set(node.name.text, `const ${node.getText(ast)};`);
  }
  ts.forEachChild(node, collect);
}

collect(ast);

const requiredConstants = [
  "MFA_AUTHENTICATOR_NAME",
  "MFA_PROMOTION_TEXT",
  "MFA_PROMOTION_DISMISS_LABEL",
  "MFA_PROMOTION_DISMISS_TEST_IDS",
  "REGISTRATION_MFA_OVERLAY_RECOVERY_ATTEMPTS",
  "REGISTRATION_PRE_EMAIL_BUTTON_DELAY_MS",
  "REGISTRATION_MFA_BUTTON_DELAY_RANGE_MS"
];
const requiredFunctions = [
  "rendered",
  "elementText",
  "renderedMatches",
  "singleRenderedBySelector",
  "renderedControlsByText",
  "singleRenderedControlByText",
  "activateRegistrationElement",
  "registrationMfaSecurityControl",
  "registrationMfaBlockingDialogs",
  "registrationMfaDialogContains",
  "registrationMfaPromotionHasEvidence",
  "registrationMfaPromotionDismissControl",
  "registrationMfaOverlaySnapshot",
  "dismissRegistrationMfaPromotionOverlay",
  "ensureRegistrationMfaOverlayClear",
  "waitForRegistrationMfaControlCommit",
  "activateRegistrationMfaControl",
  "registrationMfaAuthenticatorToggle"
];

const bundle = [
  ...requiredConstants.map((name) => {
    assert.ok(constants.has(name), `Missing constant ${name}`);
    return constants.get(name)!;
  }),
  ...requiredFunctions.map((name) => {
    assert.ok(functions.has(name), `Missing function ${name}`);
    return functions.get(name)!;
  })
].join("\n");

const fixture = `<!doctype html>
<style>
  body { margin: 0; font-family: sans-serif; }
  [role="dialog"], [aria-modal="true"] { display: block; min-width: 180px; min-height: 80px; }
  #settings-outer { position: relative; padding: 20px; }
  #promotion, #unknown { position: fixed; inset: 10px; z-index: 20; background: white; }
  #image-promotion { position: fixed; inset: 0; z-index: 50; pointer-events: auto; display: grid; place-items: center; background: rgba(0, 0, 0, 0.35); }
  #image-promotion-dialog { width: min(480px, calc(100vw - 20px)); min-height: 120px; padding: 18px; background: white; }
  button { width: 140px; height: 36px; }
</style>
<div id="root"></div>`;

async function install(page: Page): Promise<void> {
  await page.evaluate(`${bundle}
    const sleep = ms => new Promise(resolve => setTimeout(resolve, Math.min(10, Math.max(0, ms))));
    const sentStates = [];
    const sendState = async (_config, state, reason) => { sentStates.push({state, reason}); };
    let delayMountPending = false;
    let commitThenReportFalse = false;
    const sleepRandomDelay = async () => {
      if (delayMountPending) {
        delayMountPending = false;
        window.mountKnownPromotion();
      }
    };
    const activateTrustedElement = async element => {
      element.click();
      return commitThenReportFalse ? false : true;
    };

    function settingsMarkup(nested) {
      const toggle = '<button id="authenticator" role="switch" aria-label="Authenticator app" aria-checked="false">Authenticator app</button>';
      return nested
        ? '<div id="settings-outer" role="dialog"><div id="settings-inner" aria-modal="true">' + toggle + '</div></div>'
        : '<div id="settings-outer" role="dialog">' + toggle + '</div>';
    }

    window.mountKnownPromotion = () => {
      if (document.querySelector('#promotion')) return;
      const promotion = document.createElement('div');
      promotion.id = 'promotion';
      promotion.setAttribute('role', 'dialog');
      promotion.setAttribute('aria-modal', 'true');
      promotion.innerHTML = '<div data-testid="pricing-modal-plan-grid">Try Plus free</div><button id="dismiss-promotion" aria-label="Close">Close</button>';
      promotion.querySelector('#dismiss-promotion').addEventListener('click', () => {
        window.promotionDismissClicks += 1;
        promotion.remove();
      });
      document.body.append(promotion);
    };

    window.mountImagePromotion = () => {
      if (document.querySelector('#image-promotion')) return;
      const wrapper = document.createElement('div');
      wrapper.id = 'image-promotion';
      wrapper.className = 'fixed inset-0 z-50 pointer-events-auto';
      wrapper.setAttribute('data-state', 'open');
      wrapper.innerHTML = '<div id="image-promotion-dialog" role="dialog" data-state="open"><p>Image creation got a major upgrade</p><p>Higher-quality results, faster generation, and smarter creative tools</p><button id="dismiss-image-promotion" data-testid="close-button" aria-label="Close">Close</button><button id="try-image-promotion">Try it</button></div>';
      wrapper.querySelector('#dismiss-image-promotion').addEventListener('click', () => {
        window.imagePromotionCloseClicks += 1;
        window.activationOrder.push('image-promotion-close');
        wrapper.remove();
      });
      wrapper.querySelector('#try-image-promotion').addEventListener('click', () => {
        window.imagePromotionTryClicks += 1;
        window.activationOrder.push('image-promotion-try');
      });
      document.body.append(wrapper);
    };

    window.configureMfaCanary = scenario => {
      window.promotionDismissClicks = 0;
      window.imagePromotionCloseClicks = 0;
      window.imagePromotionTryClicks = 0;
      window.activationOrder = [];
      window.toggleClicks = 0;
      sentStates.length = 0;
      delayMountPending = scenario === 'promotion-during-delay';
      commitThenReportFalse = scenario === 'commit-then-false';
      document.querySelector('#root').innerHTML = settingsMarkup(scenario === 'nested-settings-promotion');
      document.querySelector('#authenticator').addEventListener('click', event => {
        window.toggleClicks += 1;
        window.activationOrder.push('toggle');
        event.currentTarget.setAttribute('aria-checked', 'true');
      });
      document.querySelectorAll('#promotion,#image-promotion,#unknown').forEach(element => element.remove());
      if (scenario === 'known-promotion' || scenario === 'nested-settings-promotion') {
        window.mountKnownPromotion();
      }
      if (scenario.startsWith('image-promotion-')) {
        window.mountImagePromotion();
      }
      if (scenario === 'unknown-dialog') {
        const unknown = document.createElement('div');
        unknown.id = 'unknown';
        unknown.setAttribute('role', 'dialog');
        unknown.setAttribute('aria-modal', 'true');
        unknown.innerHTML = '<p>Security review</p><button>Continue</button>';
        document.body.append(unknown);
      }
    };

    window.runMfaCanary = async () => {
      const result = await activateRegistrationMfaControl({}, {
        resolveCurrent: registrationMfaAuthenticatorToggle,
        isCommitted: () => registrationMfaAuthenticatorToggle()?.getAttribute('aria-checked') === 'true'
      });
      return {
        result,
        promotionDismissClicks: window.promotionDismissClicks,
        imagePromotionCloseClicks: window.imagePromotionCloseClicks,
        imagePromotionTryClicks: window.imagePromotionTryClicks,
        toggleClicks: window.toggleClicks,
        toggleOn: document.querySelector('#authenticator')?.getAttribute('aria-checked') === 'true',
        promotionPresent: Boolean(document.querySelector('#promotion')),
        imagePromotionPresent: Boolean(document.querySelector('#image-promotion')),
        unknownPresent: Boolean(document.querySelector('#unknown')),
        activationOrder: window.activationOrder,
        sentStates
      };
    };
  `);
}

async function canaryChromiumPath(): Promise<string> {
  const candidates = [
    process.env.GLA_CANARY_CHROMIUM,
    chromium.executablePath(),
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"
  ].filter((value): value is string => Boolean(value));
  for (const candidate of candidates) {
    try {
      await access(candidate);
      return candidate;
    } catch {
      // Try the next local browser without downloading or changing the host.
    }
  }
  throw new Error("No local Chromium executable is available for the MFA overlay canary.");
}

const browser = await chromium.launch({ executablePath: await canaryChromiumPath(), headless: true });
const results: Array<Record<string, unknown>> = [];
try {
  const scenarios = [
    { name: "normal", viewport: { width: 500, height: 170 } },
    { name: "known-promotion", viewport: { width: 500, height: 170 } },
    { name: "promotion-during-delay", viewport: { width: 500, height: 170 } },
    { name: "nested-settings-promotion", viewport: { width: 500, height: 170 } },
    { name: "unknown-dialog", viewport: { width: 500, height: 170 } },
    { name: "commit-then-false", viewport: { width: 500, height: 170 } },
    { name: "image-promotion-500x193", viewport: { width: 500, height: 193 } },
    { name: "image-promotion-500x249", viewport: { width: 500, height: 249 } },
    { name: "image-promotion-150x249", viewport: { width: 150, height: 249 } }
  ];
  for (const { name: scenario, viewport } of scenarios) {
    const context = await browser.newContext({ viewport });
    try {
      await context.route("**/*", (route) => route.fulfill({ contentType: "text/html", body: fixture }));
      const page = await context.newPage();
      await page.goto("https://chatgpt.com/__mfa_overlay_fixture__", { waitUntil: "domcontentloaded" });
      await install(page);
      await page.evaluate((value) => (window as any).configureMfaCanary(value), scenario);
      const observed = await page.evaluate(() => (window as any).runMfaCanary());

      if (scenario === "unknown-dialog") {
        assert.equal(observed.result.ok, false);
        assert.equal(observed.result.reason, "mfa_overlay_unknown_blocking_dialog");
        assert.equal(observed.toggleClicks, 0);
        assert.equal(observed.unknownPresent, true);
      } else {
        assert.equal(observed.result.ok, true, scenario);
        assert.equal(observed.toggleOn, true, scenario);
        assert.equal(observed.toggleClicks, 1, `${scenario} must never double-toggle`);
        const expectsPromotion = ["known-promotion", "promotion-during-delay", "nested-settings-promotion"].includes(scenario);
        const expectsImagePromotion = scenario.startsWith("image-promotion-");
        assert.equal(observed.promotionDismissClicks, expectsPromotion ? 1 : 0, scenario);
        assert.equal(observed.promotionPresent, false, scenario);
        assert.equal(observed.imagePromotionCloseClicks, expectsImagePromotion ? 1 : 0, scenario);
        assert.equal(observed.imagePromotionTryClicks, 0, scenario);
        assert.equal(observed.imagePromotionPresent, false, scenario);
        if (expectsImagePromotion) {
          assert.deepEqual(observed.activationOrder, ["image-promotion-close", "toggle"], scenario);
        }
      }
      results.push({ scenario, status: "pass", ...observed });
    } finally {
      await context.close();
    }
  }
  console.log(JSON.stringify({ ok: true, results }, null, 2));
} catch (error) {
  console.log(JSON.stringify({
    ok: false,
    error: error instanceof Error ? error.message : String(error),
    results
  }, null, 2));
  process.exitCode = 1;
} finally {
  await browser.close();
}
