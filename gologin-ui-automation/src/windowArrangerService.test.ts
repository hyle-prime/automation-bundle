import assert from "node:assert/strict";
import test from "node:test";
import { existsSync } from "node:fs";
import { chromium } from "playwright";
import type { WindowArrangeResult } from "./core/types.js";
import { profileWindowSignature } from "./core/windowArrangePolicy.js";
import {
  arrangeScannedWindowProfiles,
  calculateWindowProfilePlacementPlan,
  watchAndPlaceProfileWindows
} from "./core/windowArrangerService.js";

test("window signature is stable regardless of scan order and handle casing", () => {
  const windows = [
    { hwnd: "0xb", pid: 11 },
    { hwnd: "0xA", pid: 10 }
  ] as WindowArrangeResult["windows"];
  assert.equal(profileWindowSignature({ windows }), "0XA:10|0XB:11");
});

test("arranging an empty scan returns immediately without launching the arranger", async () => {
  const scan: WindowArrangeResult = {
    ok: true,
    mode: "Scan",
    keyword: "",
    columns: 3,
    maxPrimary: 200,
    debugLogPath: "",
    summary: { windowCount: 0, primaryCount: 0, secondaryCount: 0, movedCount: 0, skippedCount: 0 },
    monitors: [],
    windows: [],
    movedWindows: []
  };
  assert.equal(await arrangeScannedWindowProfiles(scan), scan);
});

test("registration placement precomputes final three-column slots on the primary work area", () => {
  const plan = calculateWindowProfilePlacementPlan(
    ["TH-1", "TH-2", "TH-3"],
    3,
    [
      {
        deviceName: "DISPLAY2",
        primary: false,
        bounds: { left: -1920, top: 0, width: 1920, height: 1080 },
        workingArea: { left: -1920, top: 0, width: 1920, height: 1032 }
      },
      {
        deviceName: "DISPLAY1",
        primary: true,
        bounds: { left: 0, top: 0, width: 1920, height: 1080 },
        workingArea: { left: 0, top: 0, width: 1920, height: 1032 }
      }
    ]
  );
  assert.equal(plan.columns, 3);
  assert.equal(plan.rows, 1);
  assert.deepEqual(plan.slots.map(({ profileName, left, top, width, height }) => ({
    profileName,
    left,
    top,
    width,
    height
  })), [
    { profileName: "TH-1", left: 0, top: 0, width: 640, height: 1032 },
    { profileName: "TH-2", left: 640, top: 0, width: 640, height: 1032 },
    { profileName: "TH-3", left: 1280, top: 0, width: 640, height: 1032 }
  ]);
});

test("registration placement uses four columns and enough rows above nine profiles", () => {
  const plan = calculateWindowProfilePlacementPlan(
    Array.from({ length: 10 }, (_, index) => `TH-${index + 1}`),
    4,
    [{
      deviceName: "DISPLAY1",
      primary: true,
      bounds: { left: 0, top: 0, width: 1920, height: 1080 },
      workingArea: { left: 0, top: 0, width: 1920, height: 1032 }
    }]
  );
  assert.equal(plan.columns, 4);
  assert.equal(plan.rows, 3);
  assert.deepEqual(plan.slots[9], {
    profileName: "TH-10",
    index: 9,
    left: 480,
    top: 688,
    width: 480,
    height: 344
  });
});

test("Auto Create keeps fixed three-by-three cells while slots fill", () => {
  const plan = calculateWindowProfilePlacementPlan(["TH-1", "TH-2"], 3, [{
    deviceName: "DISPLAY1", primary: true,
    bounds: { left: 0, top: 0, width: 1920, height: 1080 },
    workingArea: { left: 0, top: 0, width: 1920, height: 1032 }
  }], 0, 3);
  assert.equal(plan.columns, 3);
  assert.equal(plan.rows, 3);
  assert.deepEqual(plan.slots.map(({ left, top, width, height }) => ({ left, top, width, height })), [
    { left: 0, top: 0, width: 640, height: 344 },
    { left: 640, top: 0, width: 640, height: 344 }
  ]);
});

test("Auto Create uses the reserved grid cell even when the other names are unavailable", () => {
  const monitors = [{
    deviceName: "DISPLAY1", primary: true,
    bounds: { left: 0, top: 0, width: 1920, height: 1080 },
    workingArea: { left: 0, top: 0, width: 1920, height: 1032 }
  }];
  const placements = Array.from({ length: 9 }, (_, index) => {
    const name = `profile-${index + 1}`;
    return calculateWindowProfilePlacementPlan([name], 3, monitors, 0, 3, { [name]: index }).slots[0]!;
  });
  assert.equal(new Set(placements.map((slot) => `${slot.left},${slot.top}`)).size, 9);
  const replacement = calculateWindowProfilePlacementPlan(["replacement"], 3, monitors, 0, 3,
    { replacement: 4 }).slots[0]!;
  assert.deepEqual([replacement.left, replacement.top, replacement.width, replacement.height],
    [placements[4]!.left, placements[4]!.top, placements[4]!.width, placements[4]!.height]);
  assert.throws(() => calculateWindowProfilePlacementPlan(["a", "b"], 3, monitors, 0, 3, { a: 1, b: 1 }), /unique/);
  assert.throws(() => calculateWindowProfilePlacementPlan(["a"], 3, monitors, 0, 3, { a: 9 }), /exceeds/);
});

test("stable exact window streams readiness before a missing sibling reaches timeout", {timeout:20000}, async () => {
  const executablePath = [chromium.executablePath(), "C:/Program Files/Google/Chrome/Application/chrome.exe"].find(existsSync);
  assert.ok(executablePath);
  const browser = await chromium.launch({executablePath,headless:false});
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    const name = `gla-placement-${Date.now()}`;
    await page.setContent(`<title>${name} - Fixture</title><p>Local window placement fixture</p>`);
    const plan = calculateWindowProfilePlacementPlan([name,`${name}-missing`],2,[{
      deviceName:"fixture",primary:true,bounds:{left:0,top:0,width:1280,height:800},
      workingArea:{left:0,top:0,width:1280,height:800}
    }]);
    const events: Array<{name:string;time:number}> = [];
    let completed = false;
    const result = await watchAndPlaceProfileWindows(plan,{timeoutMs:3000,stableForMs:200,onPlaced:profileName=>{
      assert.equal(completed,false);
      events.push({name:profileName,time:Date.now()});
    }});
    completed=true;
    assert.deepEqual(events.map(event=>event.name),[name]);
    assert.ok(Date.now()-events[0]!.time>500,"healthy window must be released before missing sibling timeout");
    assert.equal(result.slots.find(slot=>slot.profileName===name)?.placed,true);
    assert.equal(result.slots.find(slot=>slot.profileName===`${name}-missing`)?.placed,false);
  } finally { await browser.close(); }
});
