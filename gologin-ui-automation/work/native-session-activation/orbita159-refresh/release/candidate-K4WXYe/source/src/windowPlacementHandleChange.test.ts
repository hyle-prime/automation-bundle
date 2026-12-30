import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { calculateWindowProfilePlacementPlan, parsePlacementWatcherResult, placementWatcherScript } from "./core/windowArrangerService.js";

function run(replaceAt: number, streaming: boolean) {
  const area = { left: -1920, top: 0, width: 1920, height: 1080 };
  const { slots } = calculateWindowProfilePlacementPlan(
    Array.from({ length: 9 }, (_, i) => "slot" + i), 3,
    [{ deviceName: "fixture", primary: true, bounds: area, workingArea: area }], 0, 3);
  const plan = Buffer.from(JSON.stringify({ slots })).toString("base64");
  // Use the watcher loop itself with a deterministic clock, synthetic handles
  // and exact rectangles. Slot 8 changes HWND without any intervening gap.
  const fake = `
$clock = @{ ElapsedMilliseconds = 0 }
function Start-Sleep($Milliseconds) { $clock.ElapsedMilliseconds += $Milliseconds }
function Get-Process($Name, $ErrorAction) {
  foreach ($s in $plan.slots) {
    $id = 1 + $s.index
    if ($id -eq 9 -and $clock.ElapsedMilliseconds -ge ${replaceAt}) { $id = 10 }
    [pscustomobject]@{ MainWindowHandle = $id; MainWindowTitle = $s.profileName + ' - fixture' }
  }
}
function Read-GlaRect($handle) { $plan.slots[[Math]::Min(8, ([int]$handle - 1))] }
function Get-GlaTarget($slot, $handle) { $slot }
`;
  const script = placementWatcherScript(plan, 1000, 300, streaming)
    .replace(/Add-Type -TypeDefinition @'[\s\S]*?'@ \| Out-Null/, "")
    .replace(/function Read-GlaRect[\s\S]*?(?=function Test-GlaRect)/, () => fake)
    .replace(/    if \(\[GlaRegistrationWindowPlacement\]::IsIconic.*$/m, "");
  assert.ok(script.includes("function Get-Process") && !script.includes("Add-Type"));
  const output = execFileSync("powershell.exe", [
    "-NoProfile", "-NonInteractive", "-OutputFormat", "Text", "-EncodedCommand",
    Buffer.from(script, "utf16le").toString("base64")
  ], { encoding: "utf8", windowsHide: true, timeout: 15000, stdio: ["ignore", "pipe", "pipe"] });
  const events = output.split(/\r?\n/).filter(line => line.startsWith("GLA_PLACED:"))
    .map(line => JSON.parse(line.slice("GLA_PLACED:".length)).profileName);
  return { result: parsePlacementWatcherResult(output), events };
}

for (const streaming of [false, true]) {
  test("3x3 placement waits for the replacement handle within the original deadline, streaming=" + streaming, () => {
    const { result, events } = run(225, streaming);
    assert.equal(result.elapsedMs, 525);
    assert.equal(result.stableForMs, 300);
    assert.equal(result.ok, true);
    assert.equal(result.slots[8]?.hwnd, "0xA");
    assert.equal(result.slots.length, 9);
    for (const [index, slot] of result.slots.entries()) {
      assert.equal(slot.placed, true);
      assert.equal(slot.actual?.left, -1920 + index % 3 * 640);
      assert.equal(slot.actual?.top, Math.floor(index / 3) * 360);
    }
    assert.deepEqual(events, streaming ? result.slots.map(slot => slot.profileName) : []);
  });
}

test("unchanged grid completes without extra polling", () => {
  const { result } = run(1200, false);
  assert.equal(result.elapsedMs, 300);
  assert.equal(result.ok, true);
});
