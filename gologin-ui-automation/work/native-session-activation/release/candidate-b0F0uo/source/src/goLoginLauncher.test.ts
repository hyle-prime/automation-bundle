import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { goLoginManagerStopScript } from "./gologin/launcher.js";

function stopManagerFixture(options: { activeProfiles?: boolean; differentInstallation?: boolean; lostBrowser?: boolean; stopFails?: boolean } = {}) {
  const appPath = "C:\\Fixture\\GoLogin\\GoLogin.exe";
  const script = `
$script:processes = @(
  [pscustomobject]@{ Name='Gologin.exe'; ExecutablePath='${appPath}'; ProcessId=10; ParentProcessId=1; CreationDate=100 },
  [pscustomobject]@{ Name='Gologin.exe'; ExecutablePath='${appPath}'; ProcessId=11; ParentProcessId=10; CreationDate=110 },
  [pscustomobject]@{ Name='cmd.exe'; ExecutablePath='C:\\Windows\\System32\\cmd.exe'; ProcessId=20; ParentProcessId=10; CreationDate=120 },
  ${options.activeProfiles ? "[pscustomobject]@{ Name='chrome.exe'; ExecutablePath='C:\\Orbita\\chrome.exe'; ProcessId=30; ParentProcessId=20; CreationDate=130 }," : ""}
  [pscustomobject]@{ Name='chrome.exe'; ExecutablePath='C:\\Chrome\\chrome.exe'; ProcessId=40; ParentProcessId=1; CreationDate=140 }
  ${options.differentInstallation ? ", [pscustomobject]@{ Name='Gologin.exe'; ExecutablePath='C:\\Other\\GoLogin.exe'; ProcessId=50; ParentProcessId=1; CreationDate=150 }" : ""}
)
$script:stopped = @()
function Get-CimInstance { param($ClassName); return $script:processes }
function Stop-Process {
  param($Id, [switch]$Force, $ErrorAction)
  ${options.stopFails ? "throw 'Fixture stop failed'" : ""}
  $script:stopped += @($Id)
  $script:processes = @($script:processes | Where-Object { $Id -notcontains $_.ProcessId })
  ${options.lostBrowser ? "$script:processes = @($script:processes | Where-Object { $_.ProcessId -ne 40 })" : ""}
}
$failure = $null
try {
  ${goLoginManagerStopScript(appPath)}
} catch { $failure = $_.Exception.Message }
@{ stopped = @($script:stopped); alive = @($script:processes.ProcessId); failure = $failure } | ConvertTo-Json -Compress
`;
  const output = execFileSync("powershell.exe", [
    "-NoProfile", "-NonInteractive", "-OutputFormat", "Text", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")
  ], { encoding: "utf8", windowsHide: true, timeout: 15_000, stdio: ["ignore", "pipe", "pipe"] });
  return JSON.parse(output) as { stopped: number[]; alive: number[]; failure: string | null };
}

test("restarting the verified GoLogin manager leaves ordinary Chrome running", { skip: process.platform !== "win32" }, () => {
  const result = stopManagerFixture();
  assert.equal(result.failure, null);
  assert.deepEqual(result.stopped, [10, 11]);
  assert.deepEqual(result.alive, [20, 40]);
});

test("active profile browsers block manager restart before any process is stopped", { skip: process.platform !== "win32" }, () => {
  const result = stopManagerFixture({ activeProfiles: true });
  assert.deepEqual(result.stopped, []);
  assert.ok(result.alive.includes(10));
  assert.ok(result.alive.includes(30));
  assert.match(result.failure ?? "", /control port is unavailable while profile browsers are running/);
});

test("a different GoLogin installation is left running", { skip: process.platform !== "win32" }, () => {
  const result = stopManagerFixture({ differentInstallation: true });
  assert.deepEqual(result.stopped, []);
  assert.match(result.failure ?? "", /different GoLogin installation/);
  assert.ok(result.alive.includes(50));
});

test("manager stop failures remain visible and preserve the browser processes", { skip: process.platform !== "win32" }, () => {
  const result = stopManagerFixture({ stopFails: true });
  assert.deepEqual(result.stopped, []);
  assert.match(result.failure ?? "", /Fixture stop failed/);
  assert.ok(result.alive.includes(40));
});

test("an unexpectedly changed browser blocks automatic startup", { skip: process.platform !== "win32" }, () => {
  assert.match(stopManagerFixture({ lostBrowser: true }).failure ?? "", /browser process changed/);
});
