import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { chromium, type Page } from "playwright";
import { clickSavedProxyOption, openSavedProxyDropdown } from "./gologin/proxySettings.js";

const executablePath = [process.env.GLA_CANARY_CHROMIUM, chromium.executablePath(), "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"]
  .find((path): path is string => Boolean(path && existsSync(path)));

async function fixture(run: (page: Page) => Promise<void>, options: {
  open?: boolean; controls?: string; missingOwned?: boolean; noExpansion?: boolean; duplicateOwned?: boolean;
} = {}) {
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage();
    await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: `<!doctype html><body>
      <div id="proxy" class="ant-select"><div class="ant-select-selector" style="width:200px;height:40px">
        <input role="combobox" aria-expanded="${Boolean(options.open)}" aria-controls="rc_select_276_list">
        <span class="ant-select-selection-item">HTTP Proxy</span>
      </div></div>
      <div id="owned" class="ant-select-dropdown" style="display:${options.open ? "block" : "none"}">
        ${options.missingOwned ? "" : '<div id="rc_select_276_list" style="width:1px;height:1px;overflow:hidden"></div>'}
        <div class="ant-select-item-option">HTTP Proxy</div>
        <div class="ant-select-item-option">Socks 4 Proxy</div>
        <div class="ant-select-item-option">Socks 5 Proxy</div>
      </div>
      <div id="unrelated" class="ant-select-dropdown"><div id="unrelated_list"></div><div class="ant-select-item-option">Socks 5 Proxy</div></div>
      ${options.duplicateOwned ? '<div class="ant-select-dropdown"><div id="rc_select_276_list"></div></div>' : ""}
      <script>
        globalThis.innerClicks = 0; globalThis.outerClicks = 0; globalThis.optionClicks = 0; globalThis.trustedOptionClicks = 0;
        const combo = document.querySelector('input[role="combobox"]');
        combo.setAttribute('aria-controls', ${JSON.stringify(options.controls ?? "rc_select_276_list")});
        document.querySelector('.ant-select-selector').onclick = event => {
          event.stopPropagation(); globalThis.innerClicks++;
          ${options.noExpansion ? "" : "combo.setAttribute('aria-expanded', String(combo.getAttribute('aria-expanded') !== 'true')); owned.style.display = combo.getAttribute('aria-expanded') === 'true' ? 'block' : 'none';"}
        };
        proxy.onclick = () => { globalThis.outerClicks++; };
        owned.querySelectorAll('.ant-select-item-option').forEach(option => option.onclick = event => {
          globalThis.optionClicks++; if (event.isTrusted) globalThis.trustedOptionClicks++;
          document.querySelector('.ant-select-selection-item').textContent = option.textContent;
          combo.setAttribute('aria-expanded', 'false'); owned.style.display = 'none';
        });
      </script></body>` }));
    await page.goto("http://proxy-dropdown-fixture.test/");
    await run(page);
  } finally { await browser.close(); }
}

async function clicks(page: Page) {
  return page.evaluate(() => ({ inner: (globalThis as any).innerClicks, outer: (globalThis as any).outerClicks }));
}

for (const open of [false, true]) {
  test(`saved proxy dropdown reuses exact owned popup (already open: ${open})`, { skip: !executablePath }, async () => {
    await fixture(async page => {
      const dropdown = await openSavedProxyDropdown(page, page.locator("#proxy"));
      assert.equal(await dropdown.getAttribute("id"), "owned");
      assert.deepEqual(await clicks(page), { inner: open ? 0 : 1, outer: 0 });
      // Repeated use is idempotent, even with another visible popup present.
      await openSavedProxyDropdown(page, page.locator("#proxy"));
      assert.deepEqual(await clicks(page), { inner: open ? 0 : 1, outer: 0 });
    }, { open });
  });
}

for (const controls of ["", "rc_select_276_list unrelated_list", 'bad"] [id="unrelated_list']) {
  test(`invalid dropdown ownership refuses input: ${JSON.stringify(controls)}`, { skip: !executablePath }, async () => {
    await fixture(async page => {
      await assert.rejects(openSavedProxyDropdown(page, page.locator("#proxy")), /ownership is missing or invalid/);
      assert.deepEqual(await clicks(page), { inner: 0, outer: 0 });
    }, { controls });
  });
}

test("the Create fast click opens only the owned proxy dropdown", { skip: !executablePath }, async () => {
  await fixture(async page => {
    const dropdown = await openSavedProxyDropdown(page, page.locator("#proxy"), undefined, true);
    assert.equal(await dropdown.getAttribute("id"), "owned");
    await openSavedProxyDropdown(page, page.locator("#proxy"), undefined, true);
    assert.deepEqual(await clicks(page), { inner: 1, outer: 0 });
  });
});

for (const options of [{ missingOwned: true }, { noExpansion: true }, { duplicateOwned: true }]) {
  test(`unavailable or ambiguous owned dropdown never retries clicks: ${JSON.stringify(options)}`, { skip: !executablePath }, async () => {
    await fixture(async page => {
      await assert.rejects(openSavedProxyDropdown(page, page.locator("#proxy")), /Timeout|strict mode|ambiguous/i);
      assert.deepEqual(await clicks(page), { inner: 1, outer: 0 });
    }, options);
  });
}

test("cancellation before input or after dropdown click prevents further action", { skip: !executablePath }, async () => {
  await fixture(async page => {
    const before = new AbortController();
    before.abort(new Error("Cancelled before input"));
    await assert.rejects(openSavedProxyDropdown(page, page.locator("#proxy"), before.signal), /Cancelled before input/);
    assert.deepEqual(await clicks(page), { inner: 0, outer: 0 });

    const after = new AbortController();
    await page.exposeFunction("cancelAfterClick", () => after.abort(new Error("Cancelled after click")));
    await page.evaluate(() => {
      document.querySelector('.ant-select-selector')!.addEventListener("click", () => (globalThis as any).cancelAfterClick());
    });
    await assert.rejects(openSavedProxyDropdown(page, page.locator("#proxy"), after.signal), /Cancelled after click/);
    assert.deepEqual(await clicks(page), { inner: 1, outer: 0 });
  });
});

test("native saved option click selects a continuously moving exposed option once", { skip: !executablePath, timeout: 15000 }, async () => {
  await fixture(async page => {
    const select = page.locator("#proxy");
    const dropdown = await openSavedProxyDropdown(page, select);
    const option = dropdown.locator('.ant-select-item-option').filter({ hasText: /^Socks 5 Proxy$/ });
    await page.addStyleTag({ content: `@keyframes drift { from { transform: translateX(0px); } to { transform: translateX(3px); } }
      #owned .ant-select-item-option { width:300px; height:30px; animation: drift 90ms infinite alternate linear; }` });
    await clickSavedProxyOption(page, select, dropdown, option);
    assert.equal(await select.locator('.ant-select-selection-item').innerText(), "Socks 5 Proxy");
    assert.deepEqual(await page.evaluate(() => [(globalThis as any).optionClicks, (globalThis as any).trustedOptionClicks]), [1, 1]);
  });
});

for (const boundary of ["overlay", "changed-owner", "unrelated-option", "disabled", "inert", "disabled-combobox", "before-input", "after-read"] as const) {
  test(`native saved option click refuses ${boundary} without input`, { skip: !executablePath }, async () => {
    await fixture(async page => {
      const select = page.locator("#proxy");
      const dropdown = await openSavedProxyDropdown(page, select);
      const option = (boundary === "unrelated-option" ? page.locator("#unrelated") : dropdown)
        .locator('.ant-select-item-option').filter({ hasText: /^Socks 5 Proxy$/ });
      const controller = new AbortController();
      if (boundary === "overlay") await page.evaluate(() => {
        const overlay = document.createElement("div");
        overlay.style.cssText = "position:fixed;inset:0;z-index:999;background:white";
        document.body.append(overlay);
      });
      if (boundary === "changed-owner") await select.locator('input[role="combobox"]').evaluate(element => element.setAttribute("aria-controls", "unrelated_list"));
      if (boundary === "disabled") await option.evaluate(element => element.setAttribute("aria-disabled", "true"));
      if (boundary === "inert") await dropdown.evaluate(element => element.setAttribute("inert", ""));
      if (boundary === "disabled-combobox") await select.locator('input[role="combobox"]').evaluate(element => element.setAttribute("disabled", ""));
      if (boundary === "before-input") controller.abort(new Error("Cancelled before input"));
      if (boundary === "after-read") {
        const evaluate = option.evaluate.bind(option);
        option.evaluate = (async (...args: Parameters<typeof option.evaluate>) => {
          const value = await evaluate(...args);
          controller.abort(new Error("Cancelled after read"));
          return value;
        }) as typeof option.evaluate;
      }
      let mouseClicks = 0;
      const nativeClick = page.mouse.click.bind(page.mouse);
      page.mouse.click = async (...args: Parameters<typeof page.mouse.click>) => { mouseClicks++; await nativeClick(...args); };
      await assert.rejects(clickSavedProxyOption(page, select, dropdown, option, controller.signal), /ownership or native hit target unavailable|Cancelled/);
      assert.equal(mouseClicks, 0);
      assert.equal(await page.evaluate(() => (globalThis as any).optionClicks), 0);
      assert.equal(await select.locator('.ant-select-selection-item').innerText(), "HTTP Proxy");
    });
  });
}
