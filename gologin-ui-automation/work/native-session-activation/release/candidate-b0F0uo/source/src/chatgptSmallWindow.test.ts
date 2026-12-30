import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync("extensions/chatgpt-login-helper/content.js", "utf8");
const recovery = source.slice(source.indexOf("  function recoverHiddenCookieConsent()"), source.indexOf("  async function dismissLoginCookieConsent"));
const pattern = source.split("\n").find((line) => line.includes("const LOGIN_COOKIE_REJECT ="))!;

function fixture(options: { host?: string; dialogs?: number; visible?: boolean; buttons?: number; disabled?: boolean } = {}) {
  const properties = new Map<string, [string, string]>();
  let observerCallback = () => {};
  let disconnected = false;
  const dialog = {
    isConnected: true, modal: true,
    matches(selector: string) { assert.equal(selector, ":modal"); return this.modal; },
    querySelectorAll(selector: string) {
      assert.equal(selector, "button");
      return Array.from({ length: options.buttons ?? 1 }, () => ({ disabled: options.disabled, textContent: "Reject non-essential" }));
    },
    style: {
      getPropertyValue(name: string) { return properties.get(name)?.[0] || ""; },
      getPropertyPriority(name: string) { return properties.get(name)?.[1] || ""; },
      setProperty(name: string, value: string, priority: string) {
        properties.set(name, [value === "calc(100dvh - 8px)" ? "calc(-8px + 100dvh)" : value, priority]);
      },
      removeProperty(name: string) { properties.delete(name); }
    }
  };
  const context = {
    location: { hostname: options.host ?? "chatgpt.com" },
    document: { documentElement: {}, querySelectorAll(selector: string) {
      assert.equal(selector, "dialog[data-cookie-consent]:modal");
      return Array.from({ length: options.dialogs ?? 1 }, () => dialog);
    } },
    getComputedStyle: () => ({ visibility: options.visible || properties.has("visibility") ? "visible" : "hidden" }),
    MutationObserver: class {
      constructor(callback: () => void) { observerCallback = callback; }
      observe() {}
      disconnect() { disconnected = true; }
    },
    recoverHiddenCookieConsent: undefined as unknown as () => boolean
  };
  runInNewContext(`${pattern}\n${recovery}`, context);
  return { run: context.recoverHiddenCookieConsent, dialog, properties, changed: () => observerCallback(), disconnected: () => disconnected };
}

test("hidden mobile cookie modal is revealed, not dismissed, and CSS is restored after normal dismissal", () => {
  const testCase = fixture();
  testCase.properties.set("overflow", ["hidden", ""]);
  assert.equal(testCase.run(), true);
  assert.equal(testCase.dialog.modal, true);
  assert.equal(testCase.properties.get("visibility")?.[0], "visible");
  assert.equal(testCase.run(), false, "do not install repeated recovery observers");
  testCase.changed();
  assert.equal(testCase.disconnected(), false);
  testCase.dialog.modal = false;
  testCase.changed();
  assert.equal(testCase.disconnected(), true);
  assert.deepEqual([...testCase.properties], [["overflow", ["hidden", ""]]]);
});

test("cookie recovery never changes unknown/absent, ambiguous, disabled or already visible dialogs", () => {
  for (const options of [
    { host: "auth.openai.com" }, { host: "other.test" }, { dialogs: 0 }, { dialogs: 2 },
    { buttons: 0 }, { buttons: 2 }, { disabled: true }, { visible: true }
  ]) {
    const testCase = fixture(options);
    assert.equal(testCase.run(), false);
    assert.equal(testCase.properties.size, 0);
  }
});

test("recovery cleanup preserves subsequent site styles and also runs when consent DOM is removed", () => {
  const testCase = fixture();
  assert.equal(testCase.run(), true);
  testCase.properties.set("overflow", ["scroll", "important"]);
  testCase.dialog.isConnected = false;
  testCase.changed();
  assert.deepEqual([...testCase.properties], [["overflow", ["scroll", "important"]]]);
  assert.equal(testCase.disconnected(), true);
});

test("resumed email flow re-detects state after cookie dismissal before requesting credentials", async () => {
  const emailFlow = source.slice(source.indexOf("  async function fillEmailStep(config,"), source.indexOf("  async function fillPasswordStep(config,"));
  const order: string[] = [];
  const context = {
    loginCookieConsentDialogs: () => order.includes("cookie") ? [] : [{}],
    async dismissLoginCookieConsent() { order.push("cookie"); },
    detectState() { order.push("detect"); return "manual_action_required"; },
    async requestAccount() { throw new Error("must not request credentials"); },
    fillEmailStep: undefined as unknown as (config: unknown) => Promise<string>
  };
  runInNewContext(emailFlow, context);
  assert.equal(await context.fillEmailStep({}), "manual_action_required");
  assert.deepEqual(order, ["cookie", "detect"]);
});
