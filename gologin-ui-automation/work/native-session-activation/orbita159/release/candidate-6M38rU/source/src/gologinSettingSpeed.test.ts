import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import { ProfileSchema } from "./config/schema.js";
import { setSwitchControl, setRadioNearLabel, openPolicyTab, switchNearLabel } from "./gologin/profilePolicyControls.js";
import { configureProfileProxy, verifyProxyOnCreateForm } from "./gologin/proxySettings.js";
import type { Logger } from "./utils/logger.js";

test("creation controls commit without animation frames and never click through an overlay", async () => {
  const browser = await chromium.launch({ executablePath: "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`<button role="tab" aria-selected="false">Advanced</button>
      <button role="switch" aria-checked="false" id="toggle">Toggle</button>
      <div><span>Canvas</span><label><input type="radio" value="noise">Noise</label></div>
      <script>
        window.requestAnimationFrame=()=>1;
        window.clicks=0;
        document.addEventListener('click',e=>{window.clicks++;
          if(e.target.id==='toggle')setTimeout(()=>e.target.setAttribute('aria-checked','true'),40);
          if(e.target.getAttribute('role')==='tab')e.target.setAttribute('aria-selected','true');
        });
      </script>`);
    assert.equal(await openPolicyTab(page,"Advanced"),true);
    assert.equal(await setSwitchControl(page.locator("#toggle"),true),"success");
    assert.equal(await setRadioNearLabel(page,"Canvas","noise"),"success");
    const clicks=await page.evaluate(()=> (window as any).clicks);
    await page.evaluate(()=>{const cover=document.createElement("div"); cover.id="cover"; cover.style.cssText="position:fixed;inset:0;z-index:9999;background:white";document.body.append(cover);});
    page.setDefaultTimeout(250);
    await assert.rejects(setSwitchControl(page.locator("#toggle"),false));
    assert.equal(await page.evaluate(()=> (window as any).clicks),clicks);
  } finally { await browser.close(); }
});

test("a clipped native settings switch changes in place and refuses overlay and disabled states", async () => {
  const browser = await chromium.launch({ executablePath: "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 640, height: 350 } });
    await page.setContent(`<style>body{overflow:hidden;height:100vh}</style><div id="pane" style="height:200px;overflow:auto">
      <div style="height:530px"></div><div><span>Enable System Extensions</span>
      <button type="button" role="switch" aria-checked="false" id="toggle">Switch</button></div></div>
      <script>
        window.activations=[];
        document.querySelector('#toggle').onclick=(event)=>{
          window.activations.push({trusted:event.isTrusted,detail:event.detail});
          event.currentTarget.setAttribute('aria-checked',event.currentTarget.getAttribute('aria-checked')==='false'?'true':'false');
        };
      </script>`);
    const times: number[] = [];
    for (let sample = 0; sample < 3; sample++) {
      const start = performance.now();
      for (let profile = 0; profile < 4; profile++) {
        await page.evaluate(() => {
          document.querySelector("#pane")!.scrollTop = 0;
          document.querySelector("#toggle")!.setAttribute("aria-checked", "false");
        });
        assert.equal(await setSwitchControl(await switchNearLabel(page, "Enable System Extensions"), true), "success");
      }
      times.push(Math.round(performance.now() - start));
    }
    const events = await page.evaluate(() => (window as unknown as { activations: Array<{ trusted: boolean; detail: number }> }).activations);
    console.log(JSON.stringify({ clippedSwitchFourProfilesMs: times, pointerActivations: events.filter(event => event.detail > 0).length }));
    assert.equal(await page.locator("#pane").evaluate(pane => pane.scrollTop), 0);
    assert.equal(events.length, 12);
    assert.ok(events.every(event => event.trusted && event.detail === 0));

    const toggle = page.locator("#toggle");
    await toggle.evaluate(button => { (button as HTMLButtonElement).disabled = true; });
    assert.equal(await setSwitchControl(toggle, false), "unknown");
    await toggle.evaluate(button => {
      (button as HTMLButtonElement).disabled = false;
      const cover = document.createElement("div");
      cover.style.cssText = "position:fixed;inset:0;z-index:9999;background:white";
      document.body.append(cover);
    });
    page.setDefaultTimeout(350);
    await assert.rejects(setSwitchControl(toggle, false));
    assert.equal(await toggle.getAttribute("aria-checked"), "true");
  } finally { await browser.close(); }
});

test("preparing a proxy activates only the selected form controls and verifies the entered values", async () => {
  const browser = await chromium.launch({ executablePath: "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", headless: true });
  try {
    const page = await browser.newPage();
    await page.route("http://create-fixture.invalid/**", route => route.fulfill({
      contentType: "text/html", body: `<button id="proxy-tab" role="tab" aria-selected="true">Proxy</button>
        <label><input type="radio" name="proxy" value="direct" checked>Without proxy</label>
        <label><input type="radio" name="proxy" value="custom">Your proxy</label>
        <div><div class="ant-select"><input role="combobox"><span class="ant-select-selection-item">HTTP Proxy</span></div>
        <input placeholder="IP Address"><input placeholder="port">
        <input placeholder="Proxy Username"><input placeholder="Proxy Password" type="password"></div>
        <script>
          window.proxyTabClicks = 0;
          document.querySelector('#proxy-tab').onclick = () => window.proxyTabClicks++;
        </script>`
    }));
    await page.goto("http://create-fixture.invalid/#/newProfile");
    const profile = ProfileSchema.parse({ name: "Fixture", proxy: {
      type: "http", host: "127.0.0.1", port: 8080, username: "fixture", password: "fixture-value"
    } });
    const logger = { write: async () => undefined } as unknown as Logger;
    await configureProfileProxy(page, profile.name, profile.proxy, logger);
    assert.equal(await verifyProxyOnCreateForm(page, profile, logger), "success");
    assert.equal(await page.evaluate(() => (window as unknown as { proxyTabClicks: number }).proxyTabClicks), 0);
  } finally { await browser.close(); }
});

test("a batch reads back the selected proxy on each create form without clicking its controls again", async () => {
  const browser = await chromium.launch({ executablePath: "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`<button role="tab" aria-selected="true">Proxy</button>
      <label><input type="radio" name="proxy" value="direct">Without proxy</label>
      <label><input type="radio" name="proxy" value="custom" checked>Your proxy</label>
      <input placeholder="IP Address" value="127.0.0.1"><input placeholder="port" value="8080">
      <input placeholder="Proxy Username" value="fixture"><input placeholder="Proxy Password" type="password" value="fixture-value">
      <script>window.proxyClicks=0;document.addEventListener('click',()=>window.proxyClicks++);</script>`);
    const logger = { write: async () => undefined } as unknown as Logger;
    const profile = ProfileSchema.parse({ name: "Fixture", proxy: {
      type: "http", host: "127.0.0.1", port: 8080, username: "fixture", password: "fixture-value"
    } });
    const samples: number[] = [];
    for (let run = 0; run < 3; run++) {
      const started = performance.now();
      for (let index = 0; index < 4; index++) assert.equal(await verifyProxyOnCreateForm(page, profile, logger), "success");
      samples.push(Math.round(performance.now() - started));
    }
    const clicks = await page.evaluate(() => (window as unknown as { proxyClicks: number }).proxyClicks);
    console.log(JSON.stringify({ proxyReadbackFourProfilesMs: samples, clicksAcrossTwelveReadbacks: clicks }));
    assert.equal(clicks, 0);
    await page.locator('input[placeholder="port"]').evaluate(input => {
      const duplicate = input.cloneNode() as HTMLInputElement;
      duplicate.id = "duplicate-port";
      input.after(duplicate);
    });
    assert.equal(await verifyProxyOnCreateForm(page, profile, logger), "unknown");
    await page.locator("#duplicate-port").evaluate(input => { (input as HTMLInputElement).hidden = true; });
    assert.equal(await verifyProxyOnCreateForm(page, profile, logger), "success");
    await page.getByPlaceholder("Proxy Password", { exact: true }).fill("");
    assert.equal(await verifyProxyOnCreateForm(page, profile, logger), "failed");
    await page.getByPlaceholder("Proxy Password", { exact: true }).fill("fixture-value");
    await page.getByPlaceholder("port", { exact: true }).filter({ visible: true }).fill("9090");
    assert.equal(await verifyProxyOnCreateForm(page, profile, logger), "failed");
    await page.locator('input[value="direct"]').check();
    assert.equal(await verifyProxyOnCreateForm(page, profile, logger), "unknown");
    assert.equal(await page.locator('input[value="direct"]').isChecked(), true);
  } finally { await browser.close(); }
});
