import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { placementWatcherScript, parsePlacementWatcherResult, watchAndPlaceProfileWindows, calculateWindowProfilePlacementPlan } from "./core/windowArrangerService.js";
import type { WindowProfilePlacementResult } from "./core/windowArrangerService.js";

// Execute the production PowerShell watcher with only its OS boundary replaced.
// No browser or desktop window is opened or changed by these fixtures.
function watchFixture(options: {
  identity?: string;
  reuseAfterQuery?: boolean;
  width?: number;
  height?: number;
  minWidth?: number;
  maxWidth?: number;
  maxHeight?: number;
  delayedLimits?: boolean;
  duplicateWindow?: boolean;
  moveFails?: boolean;
  queryFails?: boolean;
}) {
  const profileName = "fixture-placement";
  const plan = Buffer.from(JSON.stringify({ slots: [{
    profileName, processIdentity: options.identity, index: 0, left: 0, top: 0, width: options.width ?? 640, height: options.height ?? 1032
  }] })).toString("base64");
  const boundary = `
Add-Type -TypeDefinition @'
using System;
public static class GlaRegistrationWindowPlacement {
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  public struct POINT { public int X; public int Y; }
  public struct MINMAXINFO { public POINT Reserved; public POINT MaxSize; public POINT MaxPosition; public POINT MinTrackSize; public POINT MaxTrackSize; }
  public static int moves = 0;
  public static long lastTarget = 0;
  static bool replaced = false;
  public static bool Owns(IntPtr h, string identity) {
    return !replaced && h.ToInt64() == 1 && identity == "42:638000000000000000";
  }
  static bool queryFails = ${options.queryFails ? "true" : "false"};
  static bool moveFails = ${options.moveFails ? "true" : "false"};
  static bool delayedLimits = ${options.delayedLimits ? "true" : "false"};
  static int maxWidth = ${options.maxWidth ?? 1200};
  static int maxHeight = ${options.maxHeight ?? 990};
  static RECT actual = new RECT { Left = 50, Top = 50, Right = 850, Bottom = 650 };
  public static IntPtr SendMessageTimeout(IntPtr h, uint msg, IntPtr w, ref MINMAXINFO info, uint flags, uint timeout, out IntPtr result) {
    replaced = ${options.reuseAfterQuery ? "true" : "false"};
    result = IntPtr.Zero;
    if (queryFails) return IntPtr.Zero;
    info.MinTrackSize.X = ${options.minWidth ?? 100};
    info.MinTrackSize.Y = 100;
    if (!delayedLimits || moves > 0) {
      info.MaxTrackSize.X = maxWidth;
      info.MaxTrackSize.Y = maxHeight;
    }
    return new IntPtr(1);
  }
  public static bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int width, int height, uint flags) {
    moves++; lastTarget = h.ToInt64();
    if (moveFails) return false;
    width = Math.Max(width, ${options.minWidth ?? 100});
    if (maxWidth > 0) width = Math.Min(width, maxWidth);
    if (maxHeight > 0) height = Math.Min(height, maxHeight);
    actual = new RECT { Left = x, Top = y, Right = x + width, Bottom = y + height };
    return true;
  }
  public static bool ShowWindow(IntPtr h, int command) { return true; }
  public static bool IsIconic(IntPtr h) { return false; }
  public static bool IsZoomed(IntPtr h) { return false; }
  public static bool GetWindowRect(IntPtr h, out RECT rect) { rect = actual; return true; }
}
'@ | Out-Null
function Get-Process {
  param($Name, $ErrorAction)
  [pscustomobject]@{ MainWindowHandle = 1; MainWindowTitle = '${profileName} - Local fixture' }
  ${options.duplicateWindow ? `[pscustomobject]@{ MainWindowHandle = 2; MainWindowTitle = '${profileName} - Duplicate fixture' }` : ""}
}
`;
  const script = placementWatcherScript(plan, 1000, 100, true)
    .replace(/Add-Type -TypeDefinition @'[\s\S]*?'@ \| Out-Null/, boundary)
    + "\r\n[Console]::Out.WriteLine('EFFECT:' + [GlaRegistrationWindowPlacement]::moves + ':' + [GlaRegistrationWindowPlacement]::lastTarget)";
  assert.ok(script.includes("function Get-Process"), "replace only the OS boundary");
  const output = execFileSync("powershell.exe", [
    "-NoProfile", "-NonInteractive", "-OutputFormat", "Text", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")
  ], { encoding: "utf8", windowsHide: true, timeout: 15_000, stdio: ["ignore", "pipe", "pipe"] });
  const lines = output.trim().split(/\r?\n/);
  return {
    effect: lines.find(line => line.startsWith("EFFECT:")),
    result: parsePlacementWatcherResult(output),
    events: lines.filter(line => line.startsWith("GLA_PLACED:")).map(line => JSON.parse(line.slice("GLA_PLACED:".length)))
  };
}

for (const maxHeight of [990, 872]) test(`placement respects a browser maximum height of ${maxHeight} before releasing its exact profile`, { skip: process.platform !== "win32" }, () => {
  const { result, events } = watchFixture({ maxHeight });
  assert.equal(result.ok, true);
  assert.equal(result.slots[0]?.placed, true);
  assert.equal(result.slots[0]?.actual?.height, maxHeight);
  assert.equal(result.slots[0]?.target?.height, maxHeight);
  assert.equal(result.slots[0]?.sizeConstrained, true);
  assert.equal(result.slots[0]?.moveCount, 1);
  assert.deepEqual(events, [{ placed: true, profileName: "fixture-placement" }]);
});

test("placement refreshes constraints that become available after the first resize", { skip: process.platform !== "win32" }, () => {
  const { result, events } = watchFixture({ delayedLimits: true });
  assert.equal(result.ok, true);
  assert.equal(result.slots[0]?.actual?.height, 990);
  assert.equal(result.slots[0]?.moveCount, 1);
  assert.equal(events.length, 1);
});

test("minimum width and maximum width are both respected", { skip: process.platform !== "win32" }, () => {
  for (const [options, expected] of [
    [{ width: 480, minWidth: 640 }, 640],
    [{ width: 1400, maxWidth: 1100 }, 1100]
  ] as const) {
    const { result } = watchFixture(options);
    assert.equal(result.ok, true);
    assert.equal(result.slots[0]?.actual?.width, expected);
    assert.equal(result.slots[0]?.sizeConstrained, true);
  }
});

test("unspecified maximum dimensions preserve the planned size", { skip: process.platform !== "win32" }, () => {
  const { result } = watchFixture({ maxWidth: 0, maxHeight: 0 });
  assert.equal(result.ok, true);
  assert.equal(result.slots[0]?.actual?.height, 1032);
  assert.equal(result.slots[0]?.sizeConstrained, false);
});

test("ambiguous windows, failed moves and unverified constraints never release a profile", { skip: process.platform !== "win32" }, () => {
  for (const options of [{ duplicateWindow: true }, { moveFails: true }, { queryFails: true }]) {
    const { result, events } = watchFixture(options);
    assert.equal(result.ok, false);
    assert.equal(result.slots[0]?.placed, false);
    assert.deepEqual(events, []);
  }
});

test("owned placement moves only the validated target and refuses PID or HWND reuse", () => {
  const identity = "42:638000000000000000";
  for (const options of [
    { identity: "43:638000000000000000" },
    { identity: "42:638000000000000010" },
    { identity, reuseAfterQuery: true },
    { identity, duplicateWindow: true }
  ]) {
    const denied = watchFixture(options);
    assert.equal(denied.effect, "EFFECT:0:0");
    assert.deepEqual(denied.events, []);
    assert.equal(denied.result.ok, false);
  }
  const placed = watchFixture({ identity });
  assert.equal(placed.effect, "EFFECT:1:1");
  assert.equal(placed.result.ok, true);
  assert.equal(placed.events.length, 1);
});

test("owned placement refuses missing or malformed identities before invoking the OS", async () => {
  const area = { left: 0, top: 0, width: 100, height: 100 };
  const plan = calculateWindowProfilePlacementPlan(["fixture"], 1,
    [{ deviceName: "fixture", primary: true, bounds: area, workingArea: area }]);
  for (const processIdentities of [new Map<string,string>(), new Map([["fixture", "42"]])]) {
    await assert.rejects(watchAndPlaceProfileWindows(plan, { processIdentities }), /identity unconfirmed/);
  }
});
