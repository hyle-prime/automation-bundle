import assert from "node:assert/strict";
import test from "node:test";
import { chromium, type Locator, type Page } from "playwright";
import { existsSync } from "node:fs";
import { ProfileStartClickError, requestProfileStart, stopOwnedVerifiedProfile, uncoverRunFromObservedFooter } from "./gologin/profileRuntime.js";
import { dispatchProfileStartRequests, shouldRetryProfileStartDispatch } from "./core/chatgptLoginBatchService.js";

const id = "1234567890abcdef12345678";
const name = "run-actionability-fixture";
function fixture(reason: "ready" | "inert" | "disabled" | "hidden" | "offscreen" | "clipped" | "occluded" | "detached" | "missing" | "ambiguous", cancelAtGuard?: AbortController, clickError?: Error) {
  let clicks = 0;
  let hitTests = 0;
  const rect = { left: 100, top: reason === "offscreen" ? 1200 : 900, width: 46, height: 24 };
  const parent = { parentElement: null, getBoundingClientRect: () => ({ left: 0, right: 1920, top: 0, bottom: reason === "clipped" ? 850 : 1032 }) };
  const element = { isConnected: reason !== "detached", disabled: reason === "disabled", parentElement: parent,
    getAttribute: () => null, closest: () => reason === "inert" ? parent : null, getBoundingClientRect: () => rect, contains: () => false };
  const control = {
    filter: () => control, count: async () => reason === "missing" ? 0 : reason === "ambiguous" ? 2 : 1,
    evaluate: async (callback: (el: unknown) => unknown) => {
      const originals = new Map<string, PropertyDescriptor | undefined>();
      const values = { innerWidth: 1920, innerHeight: 1032,
        getComputedStyle: (el: unknown) => el === parent ? { overflowX: "visible", overflowY: "auto" }
          : { display: reason === "hidden" ? "none" : "block", visibility: "visible" },
        document: { querySelectorAll: () => [], elementFromPoint: () => { hitTests++; return reason === "occluded" ? { closest: () => null } : element; } }
      };
      for (const [key, value] of Object.entries(values)) {
        originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
        Object.defineProperty(globalThis, key, { value, configurable: true });
      }
      try { const result = callback(element); cancelAtGuard?.abort(new Error("cancelled before click")); return result; }
      finally { for (const [key, descriptor] of originals) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key);
      } }
    }, click: async () => { clicks++; if (clickError) throw clickError; }
  } as unknown as Locator;
  const row = { first: () => row, nth: () => row, filter: () => row, count: async () => 1,
    isVisible: async () => true, getByRole: () => control, getByText: () => control,
    evaluate: async () => ({ connected: true, renderedText: `${name}\nRun`, rowText: `${name}\nRun`, cellTexts: [],
      html: `<div data-status-cell-id="${id}"></div>` }) } as unknown as Locator;
  const empty = { count: async () => 0 } as unknown as Locator;
  const page = { url: () => "http://localhost/#/profileList", locator: (selector: string) => selector === "div.gologin-table-row" ? row : empty } as unknown as Page;
  return { page, clicks: () => clicks, hitTests: () => hitTests };
}

for (const reason of ["disabled", "hidden", "offscreen", "clipped", "occluded", "detached", "missing", "ambiguous"] as const) {
  test(`exact Run refuses ${reason} with a fixed safe reason`, async () => {
    const f = fixture(reason);
    const result = await requestProfileStart(f.page, name, 0, { expectedProfileId: id });
    assert.equal(result.errorCode, "RUN_CONTROL_UNAVAILABLE");
    assert.equal(result.runControlReason, reason);
    assert.equal(f.clicks(), 0);
    if (reason === "clipped" || reason === "offscreen") assert.equal(f.hitTests(), 0);
  });
}
test("exact Run dispatches only an unobstructed enabled button", async () => {
  const f = fixture("ready");
  assert.equal((await requestProfileStart(f.page, name, 0, { expectedProfileId: id })).status, "requested");
  assert.equal(f.clicks(), 1);
});

test("a Run timeout after dispatch retains the exact identity and cause for reconciliation", async () => {
  const timeout = new Error("click acknowledgement timed out after the browser opened");
  const f = fixture("ready", undefined, timeout);
  await assert.rejects(requestProfileStart(f.page, name, 0, { expectedProfileId: id }), error => {
    assert(error instanceof ProfileStartClickError);
    assert.equal(error.profileId, id);
    assert.equal(error.profileName, name);
    assert.equal(error.cause, timeout);
    return true;
  });
  assert.equal(f.clicks(), 1, "uncertain Run must not be sent twice");
});
test("cancellation after actionability check prevents Run", async () => {
  const controller = new AbortController();
  const f = fixture("ready", controller);
  await assert.rejects(requestProfileStart(f.page, name, 0, { expectedProfileId: id, signal: controller.signal }), /cancelled before click/);
  assert.equal(f.clicks(), 0);
});

test("inert Run control is refused even when visible and enabled", async () => {
  const f = fixture("inert");
  const result = await requestProfileStart(f.page, name, 0, { expectedProfileId: id });
  assert.equal(result.runControlReason, "disabled");
  assert.equal(f.clicks(), 0);
});

type FooterCase = { modal?: boolean; unknownOverlay?: boolean; remainsOccluded?: boolean; changeId?: boolean; becomeRunning?: boolean;
  disabled?: boolean; inert?: boolean; bodyOnly?: boolean; wrongFooterPosition?: boolean; unrelatedFooter?: boolean; offscreen?: boolean; wrongList?: boolean; cancelBeforeScroll?: boolean; cancelAfterScroll?: boolean };
function footerFixture(options: FooterCase = {}) {
  let scrollMutations = 0;
  let scrollValue = 100;
  let clicks = 0;
  let oldLocatorClicks = 0;
  const controller = new AbortController();
  const bounds = { left: 255, right: 1888, top: 150, bottom: 984, width: 1633, height: 834 };
  const body = { parentElement: null, scrollTop: 0, scrollLeft: 0, getBoundingClientRect: () => ({ left: 0, right: 1920, top: 0, bottom: 1032 }) };
  const container = { parentElement: body, clientTop: 0, clientHeight: 834, scrollHeight: 3000, scrollLeft: 11,
    classList: { contains: () => !options.wrongList }, querySelectorAll: () => [footer],
    getBoundingClientRect: () => bounds, contains: (el: unknown) => el === footer && !options.unrelatedFooter,
    get scrollTop() { return scrollValue; },
    set scrollTop(value: number) { scrollValue = value; scrollMutations++; if (options.cancelAfterScroll) controller.abort(new Error("cancelled after scroll")); }
  };
  const rowElement = { parentElement: options.bodyOnly ? body : container, closest: () => null, getBoundingClientRect: () => bounds,
    get innerText() { return `${name}\n${scrollMutations && options.becomeRunning ? "Stop running" : "Run ready"}`; },
    querySelector: (selector: string) => selector.includes(id) && !(scrollMutations && options.changeId) ? {} : null
  };
  const footer = { getBoundingClientRect: () => ({ left: 255, right: 1888, top: 906, bottom: 984, width: 1633, height: 78 }),
    closest: (selector: string) => selector === ".e14xlxkr4" ? footer : null };
  const modal = { getBoundingClientRect: () => ({ width: 100, height: 100 }) };
  const buttonElement = { isConnected: true, disabled: options.disabled,
    parentElement: rowElement,
    getAttribute: () => null, contains: () => false,
    closest: (selector: string) => selector === "[inert]" ? options.inert ? rowElement : null : selector === "div.gologin-table-row" ? rowElement : null,
    getBoundingClientRect: () => ({ left: 522, right: 568, top: (options.offscreen ? 1091 : 935) - (scrollValue - 100), bottom: (options.offscreen ? 1115 : 959) - (scrollValue - 100), width: 46, height: 24 })
  };
  function runControl(generation: number): Locator {
    const control = { filter: () => control, count: async () => 1,
      evaluate: async (callback: (el: Element, arg: never) => unknown, arg: never) => {
        const originals = new Map<string, PropertyDescriptor | undefined>();
        const values = { innerWidth: 1920, innerHeight: 1032,
          getComputedStyle: (el: unknown) => ({ display: "block", visibility: "visible", overflowX: "visible", overflowY: el === container ? "auto" : "visible", position: el === footer && !options.wrongFooterPosition ? "sticky" : "static" }),
          document: { body, documentElement: body, scrollingElement: body,
            querySelectorAll: (selector: string) => selector === "div.gologin-table-row" ? [rowElement] : options.modal ? [modal] : [],
            elementFromPoint: () => options.unknownOverlay ? { closest: () => null }
              : scrollMutations && !options.remainsOccluded ? buttonElement : footer
          }
        };
        for (const [key, value] of Object.entries(values)) {
          originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
          Object.defineProperty(globalThis, key, { value, configurable: true });
        }
        try {
          const result = callback(buttonElement as unknown as Element, arg);
          if (options.cancelBeforeScroll && !arg) controller.abort(new Error("cancelled before scroll"));
          return result;
        } finally { for (const [key, descriptor] of originals) {
          if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key);
        } }
      },
      click: async (options: { noWaitAfter?: boolean }) => {
        assert.equal(options.noWaitAfter, true, "click-only dispatch must not wait on GoLogin navigation");
        if (generation === 0) oldLocatorClicks++;
        clicks++;
      }
    } as unknown as Locator;
    return control;
  }
  function rowControl(): Locator {
    const run = runControl(scrollMutations);
    const row = { first: () => row, nth: () => row, filter: () => row, count: async () => 1, isVisible: async () => true,
      getByRole: () => run, getByText: () => run,
      evaluate: async () => ({ connected: true, renderedText: rowElement.innerText, rowText: rowElement.innerText, cellTexts: [],
        html: `<div data-status-cell-id="${scrollMutations && options.changeId ? "abcdef1234567890abcdef12" : id}"></div>` })
    } as unknown as Locator;
    return row;
  }
  const empty = { count: async () => 0 } as unknown as Locator;
  const page = { url: () => "http://localhost/#/profileList", locator: (selector: string) => selector === "div.gologin-table-row" ? rowControl() : empty } as unknown as Page;
  return { page, controller, body, container, scrollMutations: () => scrollMutations, clicks: () => clicks, oldLocatorClicks: () => oldLocatorClicks };
}

test("observed footer recovery moves one table container 49px and clicks a freshly verified Run", async () => {
  const f = footerFixture();
  const result = await requestProfileStart(f.page, name, 0, { expectedProfileId: id });
  assert.equal(result.status, "requested");
  assert.equal(f.scrollMutations(), 1);
  assert.equal(f.container.scrollTop, 149);
  assert.equal(f.container.scrollLeft, 11);
  assert.equal(f.body.scrollTop, 0);
  assert.equal(f.body.scrollLeft, 0);
  assert.equal(f.clicks(), 1);
  assert.equal(f.oldLocatorClicks(), 0);
});
for (const options of [{ modal: true }, { unknownOverlay: true }, { disabled: true }, { inert: true }, { bodyOnly: true }, { wrongFooterPosition: true }, { unrelatedFooter: true }]) {
  test(`footer recovery refuses unsafe target without scrolling/click: ${JSON.stringify(options)}`, async () => {
    const f = footerFixture(options);
    const result = await requestProfileStart(f.page, name, 0, { expectedProfileId: id });
    assert.equal(result.status, "unavailable");
    assert.equal(f.scrollMutations(), 0);
    assert.equal(f.clicks(), 0);
  });
}
test("a changed profile ID after footer recovery forbids Run", async () => {
  const f = footerFixture({ changeId: true });
  await assert.rejects(requestProfileStart(f.page, name, 0, { expectedProfileId: id }), /Expected profile ID/);
  assert.equal(f.scrollMutations(), 1);
  assert.equal(f.clicks(), 0);
});
test("footer recovery which remains occluded is a bounded pre-dispatch retry and never clicks", async () => {
  const f = footerFixture({ remainsOccluded: true });
  const result = await requestProfileStart(f.page, name, 0, { expectedProfileId: id });
  assert.equal(result.runControlReason, "occluded");
  assert.equal(result.retryable, true);
  assert.equal(f.scrollMutations(), 1);
  assert.equal(f.clicks(), 0);
});

test("a late-rendered Run after footer recovery dispatches exactly once", async () => {
  const blocked = footerFixture({ remainsOccluded: true });
  const ready = fixture("ready");
  let attempts = 0;
  const results = await dispatchProfileStartRequests({ items: [name], retryWindowMs: 1000, maxRetryRounds: 2, retryDelayMs: 5,
    shouldRetry: shouldRetryProfileStartDispatch,
    request: async () => requestProfileStart(++attempts === 1 ? blocked.page : ready.page, name, 0, { expectedProfileId: id }) });
  assert.equal(results[0]?.value?.status, "requested");
  assert.equal(attempts, 2);
  assert.equal(blocked.clicks(), 0);
  assert.equal(ready.clicks(), 1);
});
test("a row which becomes running after recovery is not clicked again", async () => {
  const f = footerFixture({ becomeRunning: true });
  const result = await requestProfileStart(f.page, name, 0, { expectedProfileId: id });
  assert.equal(result.status, "already_running");
  assert.equal(f.clicks(), 0);
});
for (const boundary of ["cancelBeforeScroll", "cancelAfterScroll"] as const) {
  test(`${boundary} prevents further footer recovery effects`, async () => {
    const f = footerFixture({ [boundary]: true });
    await assert.rejects(requestProfileStart(f.page, name, 0, { expectedProfileId: id, signal: f.controller.signal }), /cancelled/);
    assert.equal(f.scrollMutations(), boundary === "cancelBeforeScroll" ? 0 : 1);
    assert.equal(f.clicks(), 0);
  });
}

const chromiumExecutable = process.env.GLA_CANARY_CHROMIUM || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
test("tsx-compiled footer callback serializes into a real isolated Playwright browser", { skip: !existsSync(chromiumExecutable) }, async () => {
  const browser = await chromium.launch({ executablePath: chromiumExecutable, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    await page.setContent(`<style>
      body{margin:0} #table{height:400px;width:700px;overflow-y:auto;overflow-x:hidden}
      #content{height:2000px;position:relative} .e14xlxkr4{position:sticky;top:330px;height:70px;background:white;z-index:20}
      .gologin-table-row{position:absolute;top:340px;left:20px;width:600px;height:60px}
      #run{width:46px;height:24px;padding:0}
    </style><div id="table"><div id="content"><div class="e14xlxkr4">Observed footer fixture</div>
      <div class="gologin-table-row"><div>${name}</div><span data-status-cell-id="${id}"></span><button id="run">Run</button></div>
    </div></div>`);
    const run = page.locator("#run");
    const before = await run.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return { selfHit: hit === el || Boolean(hit && el.contains(hit)), footerHit: Boolean(hit?.closest(".e14xlxkr4")) };
    });
    assert.deepEqual(before, { selfHit: false, footerHit: true });
    // Importing through tsx is intentional: source-only VM tests miss helpers
    // introduced by the compiler into browser-serialized functions.
    assert.equal(await run.evaluate(uncoverRunFromObservedFooter, { profileName: name, profileId: id }), true);
    const after = await run.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return { selfHit: hit === el || Boolean(hit && el.contains(hit)), tableScroll: document.querySelector("#table")!.scrollTop,
        bodyScroll: document.scrollingElement!.scrollTop };
    });
    assert.equal(after.selfHit, true);
    assert.ok(after.tableScroll > 0);
    assert.equal(after.bodyScroll, 0);
    await page.evaluate(() => {
      const table = document.querySelector("#table") as HTMLElement;
      table.className = "ReactVirtualized__Grid ReactVirtualized__List";
      table.scrollTop = 0;
      (document.querySelector(".gologin-table-row") as HTMLElement).style.top = "600px";
    });
    assert.equal(await run.evaluate(uncoverRunFromObservedFooter, { profileName: name, profileId: id }), true);
    assert.equal(await run.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return hit === el || Boolean(hit && el.contains(hit));
    }), true);
    await page.setContent(`<style>
      body{margin:0} .eiga44m7{height:400px;width:700px;overflow-y:auto;overflow-x:hidden}
      .ReactVirtualized__List{height:2000px;position:relative;overflow:visible}
      .e14xlxkr4{position:sticky;top:330px;height:70px;background:white;z-index:20}
      .gologin-table-row{position:absolute;top:600px;left:20px;width:600px;height:60px}
      #run{width:46px;height:24px;padding:0}
    </style><div class="eiga44m7"><div class="ReactVirtualized__Grid ReactVirtualized__List">
      <div class="e14xlxkr4">Observed footer fixture</div><div class="gologin-table-row"><div>${name}</div>
      <span data-status-cell-id="${id}"></span><button id="run">Run</button></div></div></div>`);
    assert.equal(await run.evaluate(uncoverRunFromObservedFooter, { profileName: name, profileId: id }), true);
    assert.equal(await run.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return hit === el || Boolean(hit && el.contains(hit));
    }), true);
    await page.evaluate(() => {
      const container = document.querySelector(".eiga44m7") as HTMLElement;
      container.scrollTop = 0;
      container.className = "unknown-scroller";
    });
    assert.equal(await run.evaluate(uncoverRunFromObservedFooter, { profileName: name, profileId: id }), false);
    assert.equal(await page.locator(".unknown-scroller").evaluate((el) => el.scrollTop), 0);
  } finally { await browser.close(); }
});

test("offscreen exact Run moves only the observed virtual list and rechecks before dispatch", async () => {
  const f = footerFixture({ offscreen: true });
  const result = await requestProfileStart(f.page, name, 0, { expectedProfileId: id });
  assert.equal(result.status, "requested");
  assert.equal(f.container.scrollTop, 305);
  assert.equal(f.scrollMutations(), 1);
  assert.equal(f.container.scrollLeft, 11);
  assert.equal(f.body.scrollTop, 0);
  assert.equal(f.oldLocatorClicks(), 0);
});
test("offscreen Run in an unobserved list cannot move or click", async () => {
  const f = footerFixture({ offscreen: true, wrongList: true });
  const result = await requestProfileStart(f.page, name, 0, { expectedProfileId: id });
  assert.equal(result.runControlReason, "offscreen");
  assert.equal(f.scrollMutations(), 0);
  assert.equal(f.clicks(), 0);
});

test("four visible Run controls dispatch without Search waits across row replacement", async () => {
  const executablePath = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
  if (!existsSync(executablePath)) return;
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage();
    await page.route("http://run-fixture.invalid/**", route => route.fulfill({
      contentType: "text/html", body: `<input placeholder="Search..." value="unchanged"><div id="rows"></div><script>
      window.runs=[];
      const names=['batch-one','batch-two','batch-three','batch-four'];
      function render(){document.querySelector('#rows').innerHTML=names.map((name,i)=>
        '<div class="gologin-table-row"><div>'+name+'</div><span data-status-cell-id="'+String(i+1).padStart(24,'0')+'"></span><button>'+ (window.runs.some(r=>r.name===name)?'Stop':'Run')+'</button></div>').join('');}
      document.addEventListener('click',e=>{if(e.target.tagName==='BUTTON'){window.runs.push({name:e.target.parentElement.firstChild.textContent,time:performance.now(),trusted:e.isTrusted});render();}});
      render();</script>`
    }));
    await page.goto("http://run-fixture.invalid/#/profileList");
    let searchCalls = 0;
    const started = Date.now();
    for (const profile of ["batch-one", "batch-two", "batch-three", "batch-four"]) {
      const result = await requestProfileStart(page, profile, 0, {
        onSearchResolution: () => { searchCalls++; }
      });
      assert.equal(result.status, "requested");
    }
    const runs = await page.evaluate(() => (window as any).runs as Array<{name:string;time:number;trusted:boolean}>);
    assert.deepEqual(runs.map(run => run.name), ["batch-one", "batch-two", "batch-three", "batch-four"]);
    assert.ok(runs.every(run => run.trusted));
    assert.equal(searchCalls, 0);
    assert.equal(await page.getByPlaceholder("Search...").inputValue(), "unchanged");
    console.log(JSON.stringify({ kind: "run-batch-no-search", elapsedMs: Date.now()-started,
      clickIntervalsMs: runs.slice(1).map((run,i)=>Math.round(run.time-runs[i]!.time)), searchCalls }));
  } finally { await browser.close(); }
});

test("Auto Create Stop is fenced by the exact profile ID and confirms the replacement row", { skip: !existsSync(chromiumExecutable) }, async () => {
  const browser = await chromium.launch({ executablePath: chromiumExecutable, headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`<div class="gologin-table-row"><div>${name}</div>
      <div data-status-cell-id="${id}"><button id="stop">Stop</button><span id="status">running</span></div></div>
      <script>document.querySelector('#stop').addEventListener('click',()=>{
        document.querySelector('#stop').textContent='Run'; document.querySelector('#status').textContent='ready';
      });</script>`);
    const operationToken = "owned-stop-operation";
    assert.equal(await stopOwnedVerifiedProfile(page, {
      identity: { profileName: name, profileId: id, status: "running" },
      operationToken, startedByOperation: true
    }, operationToken, 1_000), "stopped");
    assert.equal(await page.locator("#stop").textContent(), "Run");
  } finally { await browser.close(); }
});

test("Auto Create Stop rejects a mismatched operation token before touching the UI", async () => {
  const page = {} as Page;
  await assert.rejects(stopOwnedVerifiedProfile(page, {
    identity: { profileName: name, profileId: id, status: "running" },
    operationToken: "owner-a", startedByOperation: true
  }, "owner-b", 1_000), /ownership was not verified/);
});

test('Stop reports only proven pre-dispatch failures as retryable; lost post-click ACK stays uncertain', { skip: !existsSync(chromiumExecutable) }, async()=>{
  const browser=await chromium.launch({executablePath:chromiumExecutable,headless:true});
  try {
    const page=await browser.newPage();
    await page.setContent(`<div class="gologin-table-row"><div>${name}</div><div data-status-cell-id="${id}"><button id="stop">Stop</button><span>running</span></div></div>
      <script>window.stopCount=0;document.querySelector('#stop').onclick=()=>{window.stopCount++;};</script>`);
    const owner={identity:{profileName:name,profileId:id,status:'running' as const},operationToken:'owned-stop',startedByOperation:true as const};
    await assert.rejects(stopOwnedVerifiedProfile(page,owner,'owned-stop',1000,()=>true,async()=>false),{code:'AUTO_CREATE_STOP_NOT_DISPATCHED'});
    assert.equal(await page.evaluate(()=>(window as any).stopCount),0);
    await assert.rejects(stopOwnedVerifiedProfile(page,owner,'owned-stop',1000,()=>true,async()=>{throw Error('inventory unavailable');}),{code:'AUTO_CREATE_STOP_NOT_DISPATCHED'});
    assert.equal(await page.evaluate(()=>(window as any).stopCount),0);
    await assert.rejects(stopOwnedVerifiedProfile(page,owner,'owned-stop',1000,()=>true,async()=>{
      await page.locator('[data-status-cell-id]').evaluate(el=>el.setAttribute('data-status-cell-id','f'.repeat(24)));
      return true;
    }),{code:'AUTO_CREATE_STOP_NOT_DISPATCHED'});
    assert.equal(await page.evaluate(()=>(window as any).stopCount),0,'explicit renderer rejection did not click');
    await page.locator('[data-status-cell-id]').evaluate((el,id)=>el.setAttribute('data-status-cell-id',id),id);
    const ack=Error('synthetic lost Stop acknowledgement');
    const wait=page.waitForFunction.bind(page);
    page.waitForFunction=((fn:any,arg:any,options:any)=>arg?.name===name && arg?.id===id
      ? Promise.reject(ack) : wait(fn,arg,options)) as typeof page.waitForFunction;
    await assert.rejects(stopOwnedVerifiedProfile(page,owner,'owned-stop',1000,()=>true,async()=>true),e=>e===ack);
    assert.equal(await page.evaluate(()=>(window as any).stopCount),1);
  } finally {await browser.close();}
});
