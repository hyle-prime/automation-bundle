import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { parsePlacementWatcherResult, placementWatcherScript } from "./core/windowArrangerService.js";

test("placement requires enough time on the final handle for each slot before timeout", () => {
  const slots = ["early", "late", "replaced", "boundary"].map((profileName, index) => ({
    profileName, index, left: 0, top: 0, width: 640, height: 480
  }));
  const plan = Buffer.from(JSON.stringify({ slots })).toString("base64");
  // Poll at 0, 75, ... 975 ms. The final read at 1050 must not extend the deadline.
  const fake = `
$clock = @{ ElapsedMilliseconds = 0 }
function Start-Sleep($Milliseconds) { $clock.ElapsedMilliseconds += $Milliseconds }
function Get-Process($Name, $ErrorAction) {
  [pscustomobject]@{ MainWindowHandle = 1; MainWindowTitle = 'early - fixture' }
  if ($clock.ElapsedMilliseconds -ge 300) {
    [pscustomobject]@{ MainWindowHandle = 2; MainWindowTitle = 'late - fixture' }
  }
  $id = if ($clock.ElapsedMilliseconds -ge 1000) { 5 } else { 3 }
  [pscustomobject]@{ MainWindowHandle = $id; MainWindowTitle = 'replaced - fixture' }
  if ($clock.ElapsedMilliseconds -ge 225) {
    [pscustomobject]@{ MainWindowHandle = 4; MainWindowTitle = 'boundary - fixture' }
  }
}
function Read-GlaRect($handle) { $plan.slots[0] }
function Get-GlaTarget($slot, $handle) { $slot }
`;
  const script = placementWatcherScript(plan, 1000, 775)
    .replace(/Add-Type -TypeDefinition @'[\s\S]*?'@ \| Out-Null/, "")
    .replace(/function Read-GlaRect[\s\S]*?(?=function Test-GlaRect)/, () => fake)
    .replace(/    if \(\[GlaRegistrationWindowPlacement\]::IsIconic.*$/m, "");
  assert.ok(script.includes("function Get-Process") && !script.includes("Add-Type"));
  const output = execFileSync("powershell.exe", [
    "-NoProfile", "-NonInteractive", "-OutputFormat", "Text", "-EncodedCommand",
    Buffer.from(script, "utf16le").toString("base64")
  ], { encoding: "utf8", windowsHide: true, timeout: 15000, stdio: ["ignore", "pipe", "pipe"] });
  const result = parsePlacementWatcherResult(output);
  assert.deepEqual(result.slots.map(slot => slot.placed), [true, false, false, true]);
  assert.equal(result.ok, false);
});
