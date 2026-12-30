import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { chromium } from "playwright";
import { startCreationActionTrace } from "./gologin/creationActionTrace.js";
import { switchNearLabel } from "./gologin/profilePolicyControls.js";

const executablePath = [process.env.GLA_CANARY_CHROMIUM, chromium.executablePath(),
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"].find((p): p is string => !!p && existsSync(p));
const label = "Enable Local Storage";
const text = `<span>${label}</span>`;
const control = '<button role="switch" aria-checked="true">Storage</button>';

test("new form groups ordinary field resolution without weakening label, control or live uniqueness", { skip: !executablePath }, async () => {
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage();
    const calls: string[] = [];
    const trace = startCreationActionTrace(page, { write: async e => {
      const d = e.details as { stage?: string; method?: string } | undefined;
      if (d?.stage === "start" && (d.method === "count" || d.method === "isVisible")) calls.push(d.method);
    } }, "locator-fixture");
    try {
      for (const creating of [false, true]) {
        await page.goto(creating ? "about:blank#/newProfile" : "about:blank#/update/fixture");
        await page.setContent(`<div>${text}${control}</div>`);
        calls.length = 0;
        const field = await switchNearLabel(trace.page, label);
        assert.ok(field);
        assert.deepEqual(calls, creating ? ["count"] : ["count", "isVisible", "count", "isVisible"]);
        assert.equal(await field.getAttribute("aria-checked"), "true");
        if (creating) {
          await page.locator("button").evaluate(el => el.parentElement!.append(el.cloneNode(true)));
          assert.equal(await field.count(), 0);
          assert.equal(await switchNearLabel(trace.page, label), null);
        }
      }
      for (const html of [
        `<div>${text}${text}${control}</div>`,
        `<div>${text}${control}<button hidden role="switch">Other</button></div>`,
        `<div>${text}${control}</div><div>${text}${control}</div>`,
        `<div>${text}<button hidden role="switch">Only hidden control</button></div>`
      ]) {
        await page.setContent(html);
        assert.equal(await switchNearLabel(trace.page, label), null);
      }
      for (const html of [
        `<div><span hidden>${label}</span>${text}${control}</div>`,
        `<div><h2>${label}</h2><div>${text}${control}</div><button role="switch">Other</button></div>`
      ]) {
        await page.setContent(html);
        const field = await switchNearLabel(trace.page, label);
        assert.equal(await field?.getAttribute("aria-checked"), "true");
      }
    } finally { await trace.dispose(); }
  } finally { await browser.close(); }
});
