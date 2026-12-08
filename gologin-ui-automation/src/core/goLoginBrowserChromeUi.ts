import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { BrowserProvider } from "./browserProviders/types.js";

const execFileAsync = promisify(execFile);

export interface SavePasswordPromptDismissal {
  status: "dismissed" | "not_found" | "ambiguous" | "unsupported";
  elapsedMs: number;
}

export interface RegistrationBirthdateInputResult {
  status: "filled" | "not_found" | "ambiguous" | "mismatch" | "unsupported";
  elapsedMs: number;
}

export interface BrowserWindowActivationResult {
  status: "activated" | "not_activated" | "not_found" | "ambiguous" | "unsupported";
  elapsedMs: number;
}

let browserChromeUiTail = Promise.resolve();
const BROWSER_WINDOW_ACTIVATION_HOLD_MS = 1_200;
const browserProviderPathFilterPowerShell = String.raw`
function Test-GlaBrowserProvider($BrowserProcess) {
  $pathLower = ''
  try { $pathLower = ([string]$BrowserProcess.Path).ToLowerInvariant() } catch {}
  if ($BrowserProvider -eq 'gpm') {
    return $pathLower.Contains('\gpmlogin\gpm_browser\') -or
      $pathLower.Contains('/gpmlogin/gpm_browser/') -or
      $pathLower.Contains('\gpmloginglobal\browsers\') -or
      $pathLower.Contains('/gpmloginglobal/browsers/')
  }
  return $pathLower.Contains('orbita') -or
    $pathLower.Contains('.gologin\browser') -or
    $pathLower.Contains('.gologin/browser')
}
`;

function withSerializedBrowserChromeUi<T>(task: () => Promise<T>, holdMs = 0): Promise<T> {
  const previous = browserChromeUiTail.catch(() => undefined);
  let release!: () => void;
  browserChromeUiTail = previous.then(() => new Promise<void>((resolveRelease) => {
    release = resolveRelease;
  }));
  return previous.then(async () => {
    try {
      return await task();
    } finally {
      if (holdMs > 0) setTimeout(release, holdMs);
      else release();
    }
  });
}

function withSerializedRegistrationBirthdateInput<T>(task: () => Promise<T>): Promise<T> {
  return withSerializedBrowserChromeUi(task);
}

function withSpacedBrowserWindowActivation<T>(task: () => Promise<T>): Promise<T> {
  return withSerializedBrowserChromeUi(task, BROWSER_WINDOW_ACTIVATION_HOLD_MS);
}

function quotePowerShellLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function parseDismissal(stdout: string): SavePasswordPromptDismissal {
  const line = stdout.trim().split(/\r?\n/).filter(Boolean).at(-1);
  if (!line) throw new Error("Orbita chrome UI watcher returned no result.");
  const parsed = JSON.parse(line) as Partial<SavePasswordPromptDismissal>;
  if (
    !["dismissed", "not_found", "ambiguous", "unsupported"].includes(parsed.status ?? "")
    || !Number.isInteger(parsed.elapsedMs)
    || (parsed.elapsedMs ?? -1) < 0
  ) {
    throw new Error("Orbita chrome UI watcher returned an invalid result.");
  }
  return parsed as SavePasswordPromptDismissal;
}

function parseBirthdateInputResult(stdout: string): RegistrationBirthdateInputResult {
  const line = stdout.trim().split(/\r?\n/).filter(Boolean).at(-1);
  if (!line) throw new Error("Orbita birthdate input returned no result.");
  const parsed = JSON.parse(line) as Partial<RegistrationBirthdateInputResult>;
  if (
    !["filled", "not_found", "ambiguous", "mismatch", "unsupported"].includes(parsed.status ?? "")
    || !Number.isInteger(parsed.elapsedMs)
    || (parsed.elapsedMs ?? -1) < 0
  ) {
    throw new Error("Orbita birthdate input returned an invalid result.");
  }
  return parsed as RegistrationBirthdateInputResult;
}

function parseBrowserWindowActivation(stdout: string): BrowserWindowActivationResult {
  const line = stdout.trim().split(/\r?\n/).filter(Boolean).at(-1);
  if (!line) throw new Error("Orbita browser window activation returned no result.");
  const parsed = JSON.parse(line) as Partial<BrowserWindowActivationResult>;
  if (
    !["activated", "not_activated", "not_found", "ambiguous", "unsupported"].includes(parsed.status ?? "")
    || !Number.isInteger(parsed.elapsedMs)
    || (parsed.elapsedMs ?? -1) < 0
  ) {
    throw new Error("Orbita browser window activation returned an invalid result.");
  }
  return parsed as BrowserWindowActivationResult;
}

export async function activateGoLoginBrowserWindow(
  profileName: string,
  timeoutMs = 5_000,
  browserProvider: BrowserProvider = "gologin",
  canActivate?: () => boolean
): Promise<BrowserWindowActivationResult> {
  const normalizedProfile = profileName.trim();
  if (!normalizedProfile || normalizedProfile.length > 200 || /[\r\n\0]/.test(normalizedProfile)) {
    throw new Error("A valid exact GoLogin profile name is required for browser window activation.");
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 500 || timeoutMs > 30_000) {
    throw new Error("Browser window activation timeout must be between 500 and 30000 milliseconds.");
  }
  if (process.platform !== "win32") return { status: "unsupported", elapsedMs: 0 };

  return withSpacedBrowserWindowActivation(async () => {
    // Recheck after the native focus queue, not only when it was requested.
    if (canActivate && !canActivate()) return { status: "not_activated", elapsedMs: 0 };
    const script = `
$ErrorActionPreference = "Stop"
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class GlaBrowserWindowActivation {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, IntPtr processId);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint attachThread, uint attachToThread, bool attach);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr SetActiveWindow(IntPtr hWnd);
}
"@
$ProfileName = ${quotePowerShellLiteral(normalizedProfile)}
$BrowserProvider = ${quotePowerShellLiteral(browserProvider)}
$TimeoutMs = ${timeoutMs}
$StartedAt = [DateTime]::UtcNow
$Deadline = $StartedAt.AddMilliseconds($TimeoutMs)
${browserProviderPathFilterPowerShell}

function Write-GlaActivation([string]$Status) {
  [PSCustomObject]@{
    status = $Status
    elapsedMs = [Math]::Max(0, [int]([DateTime]::UtcNow - $StartedAt).TotalMilliseconds)
  } | ConvertTo-Json -Compress
}

do {
  $escaped = [Regex]::Escape($ProfileName)
  $windows = @(
    Get-Process -Name 'chrome','orbita','orbita-browser' -ErrorAction SilentlyContinue |
      Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -match "^$escaped(?:\\s+-|$)" -and (Test-GlaBrowserProvider $_) }
  )
  if ($windows.Count -gt 1) { Write-GlaActivation "ambiguous"; exit 0 }
  if ($windows.Count -eq 1) {
    $handle = [IntPtr]$windows[0].MainWindowHandle
    $foreground = [GlaBrowserWindowActivation]::GetForegroundWindow()
    $currentThread = [GlaBrowserWindowActivation]::GetCurrentThreadId()
    $foregroundThread = [GlaBrowserWindowActivation]::GetWindowThreadProcessId($foreground, [IntPtr]::Zero)
    $attached = $false
    try {
      if ($foregroundThread -ne 0 -and $foregroundThread -ne $currentThread) {
        $attached = [GlaBrowserWindowActivation]::AttachThreadInput($currentThread, $foregroundThread, $true)
      }
      [GlaBrowserWindowActivation]::ShowWindow($handle, 9) | Out-Null
      [GlaBrowserWindowActivation]::BringWindowToTop($handle) | Out-Null
      [GlaBrowserWindowActivation]::SetForegroundWindow($handle) | Out-Null
      [GlaBrowserWindowActivation]::SetActiveWindow($handle) | Out-Null
    } finally {
      if ($attached) {
        [GlaBrowserWindowActivation]::AttachThreadInput($currentThread, $foregroundThread, $false) | Out-Null
      }
    }
    Start-Sleep -Milliseconds 125
    $status = if ([GlaBrowserWindowActivation]::GetForegroundWindow() -eq $handle) {
      "activated"
    } else {
      "not_activated"
    }
    Write-GlaActivation $status
    exit 0
  }
  Start-Sleep -Milliseconds 100
} while ([DateTime]::UtcNow -lt $Deadline)
Write-GlaActivation "not_found"
`;
    const { stdout } = await execFileAsync("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-STA",
      "-Command",
      script
    ], {
      timeout: timeoutMs + 5_000,
      windowsHide: true,
      maxBuffer: 64 * 1024
    });
    return parseBrowserWindowActivation(stdout);
  });
}

export async function fillGoLoginRegistrationBirthdate(
  profileName: string,
  isoBirthdate: string,
  timeoutMs = 12_000,
  browserProvider: BrowserProvider = "gologin"
): Promise<RegistrationBirthdateInputResult> {
  const normalizedProfile = profileName.trim();
  if (!normalizedProfile || normalizedProfile.length > 200 || /[\r\n\0]/.test(normalizedProfile)) {
    throw new Error("A valid exact GoLogin profile name is required for birthdate input.");
  }
  const birthdateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoBirthdate);
  if (!birthdateMatch) throw new Error("Registration birthdate must use YYYY-MM-DD.");
  const date = new Date(`${isoBirthdate}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== isoBirthdate) {
    throw new Error("Registration birthdate is not a valid calendar date.");
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 60_000) {
    throw new Error("Birthdate input timeout must be between 1000 and 60000 milliseconds.");
  }
  if (process.platform !== "win32") return { status: "unsupported", elapsedMs: 0 };

  const [, year, month, day] = birthdateMatch;
  return withSerializedRegistrationBirthdateInput(async () => {
    const script = `
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class GlaBirthdateWindowFocus {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
}
"@
$ProfileName = ${quotePowerShellLiteral(normalizedProfile)}
$BrowserProvider = ${quotePowerShellLiteral(browserProvider)}
$Year = ${quotePowerShellLiteral(year!)}
$Month = ${quotePowerShellLiteral(String(Number(month)))}
$Day = ${quotePowerShellLiteral(String(Number(day)))}
$TimeoutMs = ${timeoutMs}
$StartedAt = [DateTime]::UtcNow
$Deadline = $StartedAt.AddMilliseconds($TimeoutMs)
${browserProviderPathFilterPowerShell}

function Write-GlaResult([string]$Status) {
  [PSCustomObject]@{
    status = $Status
    elapsedMs = [Math]::Max(0, [int]([DateTime]::UtcNow - $StartedAt).TotalMilliseconds)
  } | ConvertTo-Json -Compress
}

function Find-GlaWindow {
  $escaped = [Regex]::Escape($ProfileName)
  return @(
    Get-Process -Name 'chrome','orbita','orbita-browser' -ErrorAction SilentlyContinue |
      Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -match "^$escaped(?:\\s+-|$)" -and (Test-GlaBrowserProvider $_) }
  )
}

function Get-GlaSegments([IntPtr]$Handle) {
  $root = [System.Windows.Automation.AutomationElement]::FromHandle($Handle)
  $all = $root.FindAll(
    [System.Windows.Automation.TreeScope]::Descendants,
    [System.Windows.Automation.Condition]::TrueCondition
  )
  $segments = @{ day = @(); month = @(); year = @() }
  foreach ($item in $all) {
    if ($item.Current.ControlType -ne [System.Windows.Automation.ControlType]::Spinner) { continue }
    $name = ([string]$item.Current.Name).Trim().ToLowerInvariant()
    if ($name -match "(?:^|[^a-z])day(?:[^a-z]|$)|ngày|วัน") { $segments.day += $item; continue }
    if ($name -match "(?:^|[^a-z])month(?:[^a-z]|$)|tháng|เดือน") { $segments.month += $item; continue }
    if ($name -match "(?:^|[^a-z])year(?:[^a-z]|$)|năm|ปี") { $segments.year += $item; continue }
  }
  return $segments
}

function Get-GlaSegmentValue($Element) {
  try {
    $pattern = $Element.GetCurrentPattern([System.Windows.Automation.RangeValuePattern]::Pattern)
    return [int][Math]::Round([double]$pattern.Current.Value)
  } catch {
    return $null
  }
}

function Set-GlaSegment([IntPtr]$Handle, [string]$Kind, [string]$Digits, [int]$Expected) {
  for ($attempt = 0; $attempt -lt 2; $attempt++) {
    $segments = Get-GlaSegments $Handle
    if ($segments[$Kind].Count -ne 1) { return $false }
    $target = $segments[$Kind][0]
    if ((Get-GlaSegmentValue $target) -eq $Expected) { return $true }
    [GlaBirthdateWindowFocus]::ShowWindow($Handle, 9) | Out-Null
    [GlaBirthdateWindowFocus]::SetForegroundWindow($Handle) | Out-Null
    Start-Sleep -Milliseconds 100
    if ([GlaBirthdateWindowFocus]::GetForegroundWindow() -ne $Handle) { return $false }
    $target.SetFocus()
    Start-Sleep -Milliseconds 80
    if ([GlaBirthdateWindowFocus]::GetForegroundWindow() -ne $Handle) { return $false }
    [System.Windows.Forms.SendKeys]::SendWait($Digits)
    Start-Sleep -Milliseconds 160
    $refreshed = Get-GlaSegments $Handle
    if ($refreshed[$Kind].Count -eq 1 -and (Get-GlaSegmentValue $refreshed[$Kind][0]) -eq $Expected) {
      return $true
    }
  }
  return $false
}

do {
  $windows = Find-GlaWindow
  if ($windows.Count -gt 1) { Write-GlaResult "ambiguous"; exit 0 }
  if ($windows.Count -eq 1) {
    $handle = [IntPtr]$windows[0].MainWindowHandle
    $segments = Get-GlaSegments $handle
    if ($segments.day.Count -gt 1 -or $segments.month.Count -gt 1 -or $segments.year.Count -gt 1) {
      Write-GlaResult "ambiguous"; exit 0
    }
    if ($segments.day.Count -eq 1 -and $segments.month.Count -eq 1 -and $segments.year.Count -eq 1) {
      $monthOk = Set-GlaSegment $handle "month" $Month ([int]$Month)
      $dayOk = $monthOk -and (Set-GlaSegment $handle "day" $Day ([int]$Day))
      $yearOk = $dayOk -and (Set-GlaSegment $handle "year" $Year ([int]$Year))
      if ($monthOk -and $dayOk -and $yearOk) {
        $final = Get-GlaSegments $handle
        $matches = $final.day.Count -eq 1 -and $final.month.Count -eq 1 -and $final.year.Count -eq 1 -and
          (Get-GlaSegmentValue $final.day[0]) -eq ([int]$Day) -and
          (Get-GlaSegmentValue $final.month[0]) -eq ([int]$Month) -and
          (Get-GlaSegmentValue $final.year[0]) -eq ([int]$Year)
        Write-GlaResult $(if ($matches) { "filled" } else { "mismatch" })
        exit 0
      }
      Write-GlaResult "mismatch"
      exit 0
    }
  }
  Start-Sleep -Milliseconds 100
} while ([DateTime]::UtcNow -lt $Deadline)
Write-GlaResult "not_found"
`;
    const { stdout } = await execFileAsync("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-STA",
      "-Command",
      script
    ], {
      timeout: timeoutMs + 5_000,
      windowsHide: true,
      maxBuffer: 64 * 1024
    });
    return parseBirthdateInputResult(stdout);
  });
}

export async function dismissGoLoginSavePasswordPrompt(
  profileName: string,
  timeoutMs = 12_000
): Promise<SavePasswordPromptDismissal> {
  const normalizedProfile = profileName.trim();
  if (!normalizedProfile || normalizedProfile.length > 200 || /[\r\n\0]/.test(normalizedProfile)) {
    throw new Error("A valid exact GoLogin profile name is required for browser chrome UI automation.");
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 60_000) {
    throw new Error("Browser chrome UI watcher timeout must be between 100 and 60000 milliseconds.");
  }
  if (process.platform !== "win32") return { status: "unsupported", elapsedMs: 0 };

  const script = `
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName UIAutomationClient
$ProfileName = ${quotePowerShellLiteral(normalizedProfile)}
$BrowserProvider = 'gologin'
$TimeoutMs = ${timeoutMs}
$StartedAt = [DateTime]::UtcNow
$Deadline = $StartedAt.AddMilliseconds($TimeoutMs)
${browserProviderPathFilterPowerShell}
$WindowObserved = $false
do {
  $escaped = [Regex]::Escape($ProfileName)
  $windows = @(
    Get-Process -Name 'chrome','orbita','orbita-browser' -ErrorAction SilentlyContinue |
      Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -match "^$escaped(?:\\s+-|$)" -and (Test-GlaBrowserProvider $_) }
  )
  if ($windows.Count -gt 1) {
    [PSCustomObject]@{ status = "ambiguous"; elapsedMs = [Math]::Max(0, [int]([DateTime]::UtcNow - $StartedAt).TotalMilliseconds) } |
      ConvertTo-Json -Compress
    exit 0
  }
  if ($windows.Count -eq 1) {
    $WindowObserved = $true
    $root = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$windows[0].MainWindowHandle)
    $all = $root.FindAll(
      [System.Windows.Automation.TreeScope]::Descendants,
      [System.Windows.Automation.Condition]::TrueCondition
    )
    $buttons = @(
      foreach ($item in $all) {
        $name = [string]$item.Current.Name
        if (
          $item.Current.ControlType -eq [System.Windows.Automation.ControlType]::Button -and
          ($name -eq "Không, cảm ơn" -or $name -eq "No thanks")
        ) { $item }
      }
    )
    if ($buttons.Count -gt 1) {
      [PSCustomObject]@{ status = "ambiguous"; elapsedMs = [Math]::Max(0, [int]([DateTime]::UtcNow - $StartedAt).TotalMilliseconds) } |
        ConvertTo-Json -Compress
      exit 0
    }
    if ($buttons.Count -eq 1) {
      $invoke = $buttons[0].GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
      $invoke.Invoke()
      [PSCustomObject]@{ status = "dismissed"; elapsedMs = [Math]::Max(0, [int]([DateTime]::UtcNow - $StartedAt).TotalMilliseconds) } |
        ConvertTo-Json -Compress
      exit 0
    }
  }
  Start-Sleep -Milliseconds 100
} while ([DateTime]::UtcNow -lt $Deadline)
[PSCustomObject]@{ status = "not_found"; elapsedMs = [Math]::Max(0, [int]([DateTime]::UtcNow - $StartedAt).TotalMilliseconds) } |
  ConvertTo-Json -Compress
`;
  const { stdout } = await execFileAsync("powershell.exe", [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    script
  ], {
    timeout: timeoutMs + 5_000,
    windowsHide: true,
    maxBuffer: 64 * 1024
  });
  return parseDismissal(stdout);
}
