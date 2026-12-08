import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { buildWindowSetMonitorScript } from "./core/autoWindowArrangeWatcher.js";
import { resolveWindowArrangerDir } from "./core/windowArrangerService.js";

const externalScript = join(
  resolveWindowArrangerDir(process.cwd(), process.env.WINDOW_ARRANGER_DIR),
  "arrange-orbita-gui.ps1"
);

test("native arranger recognizes GPM browser paths without accepting ordinary Chrome", {
  skip: !existsSync(externalScript)
}, () => {
  const encodedPath = Buffer.from(externalScript, "utf8").toString("base64");
  const script = `
$path = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedPath}'))
$tokens = $null; $errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($path, [ref]$tokens, [ref]$errors)
if ($errors.Count -gt 0) { throw 'Native arranger script has parse errors.' }
$names = @('Test-IsProfileTitle', 'Test-IsNormalBrowserProcess', 'Test-IsOrbitaWindow')
$definitions = @($ast.FindAll({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $names -contains $node.Name }, $true))
if ($definitions.Count -ne 3) { throw 'Native arranger classification functions are missing.' }
foreach ($definition in $definitions) { Invoke-Expression $definition.Extent.Text }
$fixtures = @(
  @{ key = 'gpm4'; processName = 'chrome'; path = 'C:\\Users\\Test\\AppData\\Local\\Programs\\GPMLogin\\gpm_browser\\core_142\\chrome.exe'; title = 'profile-044 - ChatGPT - GPM-Browser' },
  @{ key = 'global5'; processName = 'chrome'; path = 'C:\\Users\\Test\\AppData\\Roaming\\GPMLoginGlobal\\Browsers\\ChromiumCore_v151\\chrome.exe'; title = 'profile-045 - ChatGPT - GPM-Browser' },
  @{ key = 'customGpmName'; processName = 'chrome'; path = 'C:\\Users\\Test\\AppData\\Local\\Programs\\GPMLogin\\gpm_browser\\core_142\\chrome.exe'; title = 'Team Alpha - ChatGPT - GPM-Browser' },
  @{ key = 'orbita'; processName = 'chrome'; path = 'C:\\Users\\Test\\AppData\\Local\\orbita\\chrome.exe'; title = 'profile-046 - ChatGPT' },
  @{ key = 'stockChrome'; processName = 'chrome'; path = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'; title = 'profile-047 - ChatGPT' },
  @{ key = 'stockChromeGpmTitle'; processName = 'chrome'; path = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'; title = 'Team Alpha - ChatGPT - GPM-Browser' },
  @{ key = 'nearMiss'; processName = 'chrome'; path = 'C:\\Tools\\fakegpmlogin\\gpm_browser\\chrome.exe'; title = 'profile-048 - ChatGPT' },
  @{ key = 'gpmManager'; processName = 'GPMLogin'; path = 'C:\\Users\\Test\\AppData\\Local\\Programs\\GPMLogin\\GPMLogin.exe'; title = 'profile-049' },
  @{ key = 'gpmPopup'; processName = 'chrome'; path = 'C:\\Users\\Test\\AppData\\Local\\Programs\\GPMLogin\\gpm_browser\\core_142\\chrome.exe'; title = 'Settings' }
)
$results = foreach ($fixture in $fixtures) {
  [pscustomobject]@{ key = $fixture.key; match = [bool](Test-IsOrbitaWindow -Window ([pscustomobject]@{ ProcessName = $fixture.processName; Path = $fixture.path; Title = $fixture.title })) }
}
@($results) | ConvertTo-Json -Compress
`;
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  const output = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], { encoding: "utf8", timeout: 15_000, stdio: ["ignore", "pipe", "ignore"] });
  const results = JSON.parse(output) as Array<{ key: string; match: boolean }>;
  assert.deepEqual(Object.fromEntries(results.map((result) => [result.key, result.match])), {
    gpm4: true,
    global5: true,
    customGpmName: true,
    orbita: true,
    stockChrome: false,
    stockChromeGpmTitle: false,
    nearMiss: false,
    gpmManager: false,
    gpmPopup: false
  });
});

test("automatic window monitor accepts GPM main windows but ignores GPM popups and stock Chrome", {
  skip: process.platform !== "win32"
}, () => {
  const encodedSource = Buffer.from(buildWindowSetMonitorScript(), "utf8").toString("base64");
  const script = `
$source = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedSource}'))
$tokens = $null; $errors = $null
$ast = [Management.Automation.Language.Parser]::ParseInput($source, [ref]$tokens, [ref]$errors)
if ($errors.Count -gt 0) { throw 'Automatic monitor script has parse errors.' }
$definition = @($ast.FindAll({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Test-ManagedBrowserWindow' }, $true))
if ($definition.Count -ne 1) { throw 'Automatic monitor classifier is missing.' }
Invoke-Expression $definition[0].Extent.Text
$fixtures = @(
  @{ key = 'gpm4'; path = 'C:\\Users\\Test\\AppData\\Local\\Programs\\GPMLogin\\gpm_browser\\core_142\\chrome.exe'; title = 'profile-044 - ChatGPT - GPM-Browser' },
  @{ key = 'global5'; path = 'C:\\Users\\Test\\AppData\\Roaming\\GPMLoginGlobal\\Browsers\\ChromiumCore_v151\\chrome.exe'; title = 'profile-045 - ChatGPT - GPM-Browser' },
  @{ key = 'customGpmName'; path = 'C:\\Users\\Test\\AppData\\Local\\Programs\\GPMLogin\\gpm_browser\\core_142\\chrome.exe'; title = 'Team Alpha - ChatGPT - GPM-Browser' },
  @{ key = 'gpmPopup'; path = 'C:\\Users\\Test\\AppData\\Local\\Programs\\GPMLogin\\gpm_browser\\core_142\\chrome.exe'; title = 'Settings' },
  @{ key = 'stockChrome'; path = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'; title = 'profile-047 - ChatGPT' },
  @{ key = 'nearMiss'; path = 'C:\\Tools\\fakegpmlogin\\gpm_browser\\chrome.exe'; title = 'profile-048 - ChatGPT' },
  @{ key = 'orbita'; path = 'C:\\Users\\Test\\AppData\\Local\\orbita\\chrome.exe'; title = 'profile-046 - ChatGPT' }
)
$results = foreach ($fixture in $fixtures) {
  [pscustomobject]@{ key = $fixture.key; match = [bool](Test-ManagedBrowserWindow ([pscustomobject]@{ Path = $fixture.path; MainWindowTitle = $fixture.title })) }
}
@($results) | ConvertTo-Json -Compress
`;
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  const output = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], { encoding: "utf8", timeout: 15_000, stdio: ["ignore", "pipe", "ignore"] });
  const results = JSON.parse(output) as Array<{ key: string; match: boolean }>;
  assert.deepEqual(Object.fromEntries(results.map((result) => [result.key, result.match])), {
    gpm4: true,
    global5: true,
    customGpmName: true,
    gpmPopup: false,
    stockChrome: false,
    nearMiss: false,
    orbita: true
  });
});
