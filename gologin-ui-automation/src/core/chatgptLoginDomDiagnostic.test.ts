import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { chromium } from "playwright";

const marker = "GLA_CHATGPT_LOGIN_DOM_DIAGNOSTIC_V1:";
const chromePath = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const source = await readFile(
  new URL("../../scripts/capture-chatgpt-login-dom.js", import.meta.url),
  "utf8"
);

test("login DOM collector has a narrowly read-only safety contract", () => {
  for (const required of [
    "GLA_CHATGPT_LOGIN_DOM_DIAGNOSTIC_V1:",
    "inputValuesRead: false",
    "urlQueryOrHashIncluded: false",
    "backgroundRecording: false",
    "__GLA_CHATGPT_LOGIN_DOM_DIAGNOSTIC__",
    "a[href]",
    "valueRead: false"
  ]) assert.ok(source.includes(required), `missing ${required}`);

  for (const [label, pattern] of [
    ["cookie", /\bdocument\s*\.\s*cookie\b/iu],
    ["storage", /\b(?:localStorage|sessionStorage)\b/u],
    ["input values", /\.\s*(?:value|defaultValue)\b/u],
    ["serialized markup", /\b(?:innerHTML|outerHTML)\b/iu],
    ["network", /\b(?:fetch|XMLHttpRequest|WebSocket|sendBeacon)\b/u],
    ["URL query/hash", /\blocation\s*\.\s*(?:href|search|hash)\b/u],
    ["DOM actions", /\.\s*(?:click|focus|blur|dispatchEvent|setAttribute|removeAttribute|appendChild|append|remove|replaceWith|insertAdjacentHTML)\s*\(/u]
  ] as Array<[string, RegExp]>) {
    assert.doesNotMatch(source, pattern, `collector must not access ${label}`);
  }
});

test("login DOM collector redacts secrets while preserving usable login and email metadata", {
  skip: !existsSync(chromePath),
  timeout: 30000
}, async () => {
  const browser = await chromium.launch({ executablePath: chromePath, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 900, height: 650 } });
    const consoleLines: string[] = [];
    page.on("console", (message) => consoleLines.push(message.text()));
    await page.setContent(`
      <html lang="en"><body>
        <div id="gla-chatgpt-helper-marker">GLA ChatGPT Helper v-test nonce=secret-nonce-abcdefghijklmnopqrstuvwxyz port=38476 bridge=ok state=unknown reason=login_entry_missing</div>
        <form role="dialog" aria-modal="true">
          <a data-testid="accounts-profile-button-login-entry" href="https://auth.openai.com/log-in?token=abcdefghijklmnopqrstuvwxyz0123456789#nonce=123456">Log in</a>
          <input name="email" type="email" autocomplete="email" placeholder="Email address" value="input-secret-value-987654">
          <button type="submit" aria-label="Continue fixture.person@example.com code=123456">Continue</button>
        </form>
        <div id="prompt-textarea">Anonymous composer is rendered</div>
      </body></html>
    `);
    await page.addScriptTag({ content: source });
    const report = await page.evaluate(() => (window as Window & {
      __GLA_CHATGPT_LOGIN_DOM_DIAGNOSTIC__?: { capture: (label: string) => unknown };
    }).__GLA_CHATGPT_LOGIN_DOM_DIAGNOSTIC__?.capture("fixture"));

    const serialized = JSON.stringify(report);
    assert.ok(serialized.startsWith("{\"capture\":\"GLA_CHATGPT_LOGIN_DOM_DIAGNOSTIC_V1\""));
    for (const secret of [
      "fixture.person@example.com",
      "secret-nonce-abcdefghijklmnopqrstuvwxyz",
      "abcdefghijklmnopqrstuvwxyz0123456789",
      "123456",
      "token="
    ]) assert.equal(serialized.includes(secret), false, `must redact ${secret}`);
    assert.equal(serialized.includes("<REDACTED_EMAIL>"), true);
    assert.equal(serialized.includes("input-secret"), false);
    assert.equal(serialized.includes("\"value\":"), false);
    assert.equal(serialized.includes("\"defaultValue\":"), false);
    for (const line of consoleLines) {
      assert.equal(line.includes("fixture.person@example.com"), false);
      assert.equal(line.includes("input-secret-value"), false);
    }

    const safe = report as { safety: Record<string, boolean>; loginControls: Array<Record<string, unknown>>; emailInputs: Array<Record<string, unknown>>; helper: Record<string, unknown> };
    assert.equal(safe.safety.inputValuesRead, false);
    assert.equal(safe.safety.urlQueryOrHashIncluded, false);
    assert.equal(safe.loginControls.length, 1);
    assert.equal(safe.loginControls[0]?.tag, "a");
    assert.deepEqual(safe.loginControls[0]?.hrefRoute, { origin: "https://auth.openai.com", pathname: "/log-in" });
    assert.equal((safe.loginControls[0]?.stableAttributes as Record<string, unknown>)["data-testid"], "accounts-profile-button-login-entry");
    assert.equal(safe.emailInputs.length, 1);
    assert.equal((safe.emailInputs[0]?.input as Record<string, unknown>).valueRead, false);
    assert.equal("value" in (safe.emailInputs[0]?.input as Record<string, unknown>), false);
    assert.equal(safe.helper.helperVersion, "v-test");
    assert.equal(safe.helper.state, "unknown");
    assert.equal(safe.helper.reason, "login_entry_missing");
    assert.equal(safe.loginControls[0]?.inDialog, true);
    assert.equal(safe.loginControls[0]?.formIndex, 0);
    assert.equal(consoleLines.some((line) => line.startsWith(marker)), true);
  } finally {
    await browser.close();
  }
});

test("collector retains offscreen login evidence and detects hidden modal without touching secrets", {
  skip: !existsSync(chromePath), timeout: 30000
}, async () => {
  const browser = await chromium.launch({ executablePath: chromePath, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 320, height: 120 } });
    await page.setContent(`
      <button data-testid="login-button" style="margin-top:900px">Log in</button>
      <input name="email" type="email" value="do-not-read">
      <div role="button" data-testid="login-container"><textarea>private-draft-do-not-export</textarea></div>
      <dialog data-cookie-consent style="visibility:hidden"><button>Reject non-essential</button></dialog>
    `);
    await page.evaluate(() => {
      document.querySelector("dialog")!.showModal();
      Object.defineProperty(HTMLInputElement.prototype, "value", { get() { throw new Error("input_read_forbidden"); } });
      Object.defineProperty(HTMLTextAreaElement.prototype, "value", { get() { throw new Error("draft_read_forbidden"); } });
      Object.defineProperty(document, "cookie", { get() { throw new Error("cookie_read_forbidden"); } });
      for (const key of ["localStorage", "sessionStorage"]) {
        Object.defineProperty(window, key, { get() { throw new Error("storage_read_forbidden"); } });
      }
    });
    await page.addScriptTag({ content: source });
    const report = await page.evaluate<any>("__GLA_CHATGPT_LOGIN_DOM_DIAGNOSTIC__.snapshot('fixture')");
    const login = report.loginControls.find((item: any) => item.stableAttributes["data-testid"] === "login-button");
    assert.ok(login);
    assert.equal(login.rendered, true);
    assert.equal(login.visible, false);
    assert.equal(login.hitTest.checked, false);
    assert.equal(report.blockers.dialogs[0].nativeModal, true);
    assert.equal(report.blockers.dialogs[0].rendered, false);
    assert.equal(report.blockers.dialogs[0].cookieConsent, true);
    assert.equal(JSON.stringify(report).includes("private-draft"), false);
    assert.equal(JSON.stringify(report).includes("do-not-read"), false);
  } finally {
    await browser.close();
  }
});

test("collector recognizes Thai Login labels without legacy classes or test IDs", {
  skip: !existsSync(chromePath), timeout: 30000
}, async () => {
  const browser = await chromium.launch({ executablePath: chromePath, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 391, height: 664 } });
    await page.setContent(`
      <html lang="th-TH"><body>
        <button class="x6t02aa">เข้าสู่ระบบ</button>
        <span role="link" tabindex="0" aria-label="ลงชื่อเข้าใช้">ลงชื่อเข้าใช้</span>
        <a href="/login" style="display:none">เข้าสู่ระบบ</a>
        <button>ยอมรับทั้งหมด</button>
        <button>ปฏิเสธส่วนที่ไม่สำคัญ</button>
      </body></html>
    `);
    await page.addScriptTag({ content: source });
    const report = await page.evaluate<any>("__GLA_CHATGPT_LOGIN_DOM_DIAGNOSTIC__.snapshot('after-cookie')");
    assert.equal(report.collectorRevision, "20260916-thai-login");
    assert.equal(report.loginControls.length, 2);
    assert.equal(report.loginControls[0].text, "เข้าสู่ระบบ");
    assert.equal(report.loginControls[1].role, "link");
    assert.ok(report.loginControls.every((item: { visible: boolean }) => item.visible));
    assert.equal(report.page.language, "th-TH");
  } finally {
    await browser.close();
  }
});

test("short Login control probe emits only known label names and no input or href data", {
  skip: !existsSync(chromePath), timeout: 30000
}, async () => {
  const probe = await readFile(new URL("../../scripts/capture-chatgpt-login-controls.js", import.meta.url), "utf8");
  const browser = await chromium.launch({ executablePath: chromePath, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 391, height: 664 } });
    await page.setContent(`
      <header><button aria-label="เข้าสู่ระบบ">เข้าสู่ระบบ</button></header>
      <a href="/login?token=fixture-private-token" style="display:none">ลงชื่อเข้าใช้</a>
      <button>Log in as private-person@example.invalid</button>
      <div role="button">Login<textarea>do-not-include-draft</textarea></div>
      <input type="password" value="do-not-include-password">
    `);
    const result = await page.evaluate(probe) as { capture: string; controls: Array<Record<string, unknown>> };
    assert.equal(result.capture, "GLA_LOGIN_CONTROLS_V1");
    assert.equal(result.controls.length, 3);
    assert.equal(result.controls[0]?.label, "เข้าสู่ระบบ");
    assert.equal(result.controls[0]?.header, true);
    assert.equal(result.controls[0]?.hit, true);
    assert.equal(result.controls[1]?.rendered, false);
    assert.equal(result.controls[2]?.exactName, false);
    for (const secret of ['fixture-private-token', 'private-person@', 'do-not-include']) {
      assert.equal(JSON.stringify(result).includes(secret), false);
    }
  } finally {
    await browser.close();
  }
});
