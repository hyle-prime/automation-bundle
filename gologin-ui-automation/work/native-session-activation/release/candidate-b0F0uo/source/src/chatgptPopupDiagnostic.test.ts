import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { chromium } from "playwright";

const marker = "GLA_MFA_POPUP_DIAGNOSTIC_V1:";
const chromePath = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const source = await readFile(
  new URL("../scripts/capture-chatgpt-popup-dom.js", import.meta.url),
  "utf8"
);

type Report = Record<string, any>;

function parseReport(message: string): Report {
  assert.ok(message.startsWith(marker), "expected a marked diagnostic report");
  return JSON.parse(message.slice(marker.length)) as Report;
}

test("popup diagnostic source stays read-only and exposes the required safety contract", () => {
  for (const required of [
    "GLA_MFA_POPUP_DIAGNOSTIC_V1:",
    "MAX_CAPTURES = 12",
    "AUTO_STOP_MS = 120000",
    "MutationObserver",
    "cookiesRead: false",
    "storageRead: false",
    "networkRead: false",
    "inputValuesRead: false",
    "qrDataRead: false",
    "htmlSerialized: false",
    "secretLikeTextRedacted: true",
    "__GLA_MFA_POPUP_DIAGNOSTIC__",
    "Cross-origin iframe contents cannot be inspected"
  ]) assert.ok(source.includes(required), `missing ${required}`);

  for (const [label, pattern] of [
    ["cookie", /\bdocument\s*\.\s*cookie\b/i],
    ["storage", /\b(?:localStorage|sessionStorage)\b/],
    ["input value", /\.\s*value\b/],
    ["serialized markup", /\b(?:innerHTML|outerHTML)\b/i],
    ["network", /\b(?:fetch|XMLHttpRequest|WebSocket|sendBeacon)\b/],
    ["resource timing", /\bperformance\s*\.\s*getEntries/i],
    ["location query/hash", /\blocation\s*\.\s*(?:href|search|hash)\b/i],
    ["DOM actions", /\.\s*(?:click|focus|blur|dispatchEvent|setAttribute|removeAttribute|appendChild|append|remove|replaceWith|insertAdjacentHTML)\s*\(/]
  ] as Array<[string, RegExp]>) {
    assert.doesNotMatch(source, pattern, `diagnostic must not access ${label}`);
  }
});

test("local fixture gates mutation captures and reports a late portal overlay safely", {
  skip: !existsSync(chromePath),
  timeout: 30000
}, async () => {
  const browser = await chromium.launch({ executablePath: chromePath, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
    const reports: Report[] = [];
    page.on("console", (message) => {
      const text = message.text();
      if (text.startsWith(marker)) reports.push(parseReport(text));
    });
    const waitForReports = async (count: number) => {
      await page.waitForFunction((expected) => (window as Window & { __reports?: number }).__reports! >= expected, count, { timeout: 5000 });
    };

    await page.setContent(`
      <html lang="en"><head><title>Security 654321 fixture.person@example.com</title>
      <style>
        #mfa { position:absolute; left:360px; top:280px; z-index:1; }
        #semantic { position:fixed; left:20px; top:20px; width:220px; z-index:5; background:white; }
        #late-portal { position:fixed; inset:0; z-index:99; pointer-events:auto; background:rgba(0,0,0,.2); }
      </style></head><body>
        <main id="mfa"><span id="auth-label">Authenticator app</span><button role="switch" aria-labelledby="auth-label">Off</button></main>
        <section id="safe-popup" role="dialog" aria-modal="true"><div role="dialog"><button>Continue</button><button type="button" data-testid="close-popup-button" aria-label="Close popup" aria-describedby="close-description" title="Close security dialog"><svg role="img" aria-label="Close icon" title="Close graphic" data-testid="close-popup-icon" class="icon close-icon" width="16" height="16"><path d="M3 3L21 21M21 3L3 21"></path></svg></button><span id="close-description">Dismiss this popup</span><input type="text" name="verification-code" autocomplete="one-time-code" placeholder="Enter code" value="input-secret-value-987654"></div></section>
        <section id="fixture.person@example.com" role="dialog">Email fixture.person@example.com code 654321 secret=JBSWY3DPEHPK3PXP</section>
      </body></html>
    `);
    await page.evaluate(() => {
      for (let index = 0; index < 10050; index += 1) {
        const node = document.createElement("div");
        node.textContent = `decoy-${index}`;
        document.body.appendChild(node);
      }
      (window as Window & { __reports?: number }).__reports = 0;
    });
    page.on("console", (message) => {
      if (message.text().startsWith(marker)) {
        const state = page.evaluate(() => {
          const windowWithReports = window as Window & { __reports?: number };
          windowWithReports.__reports = (windowWithReports.__reports ?? 0) + 1;
        });
        void state;
      }
    });
    await page.addScriptTag({ content: source });
    await page.waitForTimeout(100);
    assert.equal(reports.length, 1, "expected the immediate capture");

    const first = reports[0];
    assert.deepEqual(first.safety, {
      cookiesRead: false,
      storageRead: false,
      networkRead: false,
      inputValuesRead: false,
      qrDataRead: false,
      htmlSerialized: false,
      secretLikeTextRedacted: true
    });
    assert.equal(typeof first.page.origin, "string");
    assert.equal(typeof first.page.pathname, "string");
    assert.equal(first.page.language, "en");
    assert.equal(first.page.title.includes("fixture.person@example.com"), false);
    assert.equal(first.page.title.includes("654321"), false);
    assert.ok(first.limitations.some((item: string) => item.includes("Browser-native UI")));
    assert.ok(first.limitations.some((item: string) => item.includes("Cross-origin iframe")));
    const semantic = first.popupCandidates.find((candidate: any) => candidate.stableAttributes.id === "safe-popup");
    assert.ok(semantic, "safe semantic id should be preserved");
    const sensitiveId = first.popupCandidates.find((candidate: any) => candidate.stableAttributes.id === "<REDACTED_EMAIL>");
    assert.ok(sensitiveId);
    assert.equal(JSON.stringify(sensitiveId).includes("fixture.person@example.com"), false);
    const input = semantic.controls.find((control: any) => control.tag === "input");
    assert.deepEqual(input.input, {
      tag: "input",
      type: "text",
      name: "verification-code",
      autocomplete: "one-time-code",
      placeholder: "Enter code",
      value: "<NOT_READ>"
    });
    const closeButton = semantic.controls.find((control: any) => control.stableAttributes["data-testid"] === "close-popup-button");
    assert.ok(closeButton, "icon-only close button should be captured");
    assert.equal(closeButton.stableAttributes.title, "Close security dialog");
    assert.equal(closeButton.stableAttributes["aria-describedby"], "close-description");
    assert.equal(closeButton.stableAttributes.type, "button");
    assert.equal(closeButton.descendantSvgCount, 1);
    assert.deepEqual(closeButton.descendantSvgs, [{
      tag: "svg",
      role: "img",
      stableAttributes: {
        "aria-label": "Close icon",
        title: "Close graphic",
        "data-testid": "close-popup-icon"
      },
      classTokens: ["icon", "close-icon"],
      bounds: closeButton.descendantSvgs[0].bounds
    }]);
    assert.equal(semantic.renderedButtonCount, 2);
    assert.equal(semantic.renderedInputCount, 1);
    assert.equal(semantic.descendantSvgCount, 1);
    assert.equal(semantic.descendantSvgs.length, 1);
    assert.equal(JSON.stringify(first).includes("input-secret-value-987654"), false);
    assert.equal(JSON.stringify(first).includes("M3 3L21 21"), false, "SVG path data must not be serialized");

    await page.evaluate(() => {
      const churn = document.createElement("div");
      churn.textContent = "unrelated churn";
      document.body.appendChild(churn);
    });
    await page.waitForTimeout(700);
    assert.equal(reports.length, 1, "unrelated DOM churn must not consume a capture");

    await page.evaluate(() => {
      const portal = document.createElement("div");
      portal.id = "late-portal";
      portal.setAttribute("aria-label", "Late Authenticator popup");
      portal.textContent = "token=abcdefghijklmnopqrstuvwxyz0123456789";
      document.body.appendChild(portal);
    });
    await page.waitForTimeout(700);
    assert.equal(reports.length, 2, "late overlay must cause one structural mutation capture");
    const late = reports[1].popupCandidates.find((candidate: any) => candidate.stableAttributes.id === "late-portal");
    assert.ok(late, "tail portal must be discovered after more than 10,000 decoys");
    assert.equal(late.coversControlCenter, true);
    assert.equal(late.intersectsControl, true);
    assert.equal(late.containsControl, false);
    assert.equal(JSON.stringify(late).includes("abcdefghijklmnopqrstuvwxyz0123456789"), false);

    await page.evaluate(() => (window as Window & { __GLA_MFA_POPUP_DIAGNOSTIC__?: { capture: () => unknown } }).__GLA_MFA_POPUP_DIAGNOSTIC__?.capture());
    await page.waitForTimeout(100);
    assert.equal(reports.length, 3, "manual capture must emit even when the signature is unchanged");
    for (let index = 0; index < 20; index += 1) {
      await page.evaluate(() => (window as Window & { __GLA_MFA_POPUP_DIAGNOSTIC__?: { capture: () => unknown } }).__GLA_MFA_POPUP_DIAGNOSTIC__?.capture());
    }
    await page.waitForTimeout(100);
    assert.equal(reports.length, 12, "capture count must remain bounded");
  } finally {
    await browser.close();
  }
});
