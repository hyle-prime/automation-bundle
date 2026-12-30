import { isBrowserIdentity } from "./autoCreateProcessOwnership.js";
import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type {
  WindowArrangeMonitor,
  WindowArrangeOptions,
  WindowArrangeRectangle,
  WindowArrangeResult
} from "./types.js";

const execFileAsync = promisify(execFile);

// This external installation must retain the GPM path/title classifier;
// windowArrangerGpm.test.ts checks its contract after local script updates.
const DEFAULT_ARRANGER_DIR = "C:\\New_folder\\Code\\python\\Uzebekistan\\window-arranger";
const ARRANGER_SCRIPT = "arrange-orbita-gui.ps1";
const ARRANGER_LAUNCHER = "Open Window Arranger.vbs";

export interface WindowProfilePlacementSlot extends WindowArrangeRectangle {
  profileName: string;
  index: number;
}

export interface WindowProfilePlacementPlan {
  columns: number;
  rows: number;
  monitor: WindowArrangeMonitor;
  slots: WindowProfilePlacementSlot[];
}

export interface WindowProfilePlacementOutcome extends WindowProfilePlacementSlot {
  placed: boolean;
  hwnd?: string;
  title?: string;
  firstPlacedAtMs?: number;
  actual?: WindowArrangeRectangle;
  target?: WindowArrangeRectangle;
  sizeConstrained?: boolean;
  moveCount?: number;
}

export interface WindowProfilePlacementResult {
  ok: boolean;
  elapsedMs: number;
  stableForMs: number;
  slots: WindowProfilePlacementOutcome[];
}
function arrangerDir(): string {
  return resolve(process.env.WINDOW_ARRANGER_DIR ?? DEFAULT_ARRANGER_DIR);
}

async function requirePath(path: string, label: string): Promise<string> {
  await access(path);
  return path;
}

function intOption(value: unknown, label: string, min: number, max: number): number {
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new Error(`${label} must be an integer between ${min} and ${max}.`);
  }
  return number;
}

function normalizeOptions(input: Partial<WindowArrangeOptions> = {}): WindowArrangeOptions {
  return {
    keyword: String(input.keyword ?? "").trim(),
    columns: intOption(input.columns ?? 3, "Columns", 1, 12),
    autoColumns: input.autoColumns ?? false,
    maxPrimary: intOption(input.maxPrimary ?? 6, "Max primary windows", 1, 200),
    gap: intOption(input.gap ?? 0, "Gap", 0, 120),
    marginLeft: intOption(input.marginLeft ?? 0, "Left margin", 0, 800),
    marginTop: intOption(input.marginTop ?? 0, "Top margin", 0, 800),
    marginRight: intOption(input.marginRight ?? 0, "Right margin", 0, 800),
    marginBottom: intOption(input.marginBottom ?? 0, "Bottom margin", 0, 800),
    sort: input.sort ?? true,
    restore: input.restore ?? true,
    timeoutMs: intOption(input.timeoutMs ?? 30000, "Timeout", 1000, 120000)
  };
}

function parseResult(stdout: string): WindowArrangeResult {
  const output = stdout.trim();
  if (!output) throw new Error("Window arranger returned no output.");
  try {
    return JSON.parse(output) as WindowArrangeResult;
  } catch (error) {
    return {
      ok: false,
      mode: "Scan",
      keyword: "",
      columns: 0,
      maxPrimary: 0,
      debugLogPath: "",
      summary: { windowCount: 0, primaryCount: 0, secondaryCount: 0, movedCount: 0, skippedCount: 0 },
      monitors: [],
      windows: [],
      movedWindows: [],
      error: error instanceof Error ? error.message : String(error),
      rawOutput: output
    };
  }
}

export function calculateWindowProfilePlacementPlan(
  profileNames: string[],
  columns: number,
  monitors: WindowArrangeMonitor[],
  gap = 0,
  fixedRows?: number,
  fixedIndices?: Readonly<Record<string, number>>
): WindowProfilePlacementPlan {
  const normalizedColumns = intOption(columns, "Columns", 1, 12);
  const normalizedGap = intOption(gap, "Gap", 0, 120);
  if (!profileNames.length) throw new Error("At least one profile is required for a window placement plan.");
  if (new Set(profileNames).size !== profileNames.length) {
    throw new Error("Window placement profile names must be unique.");
  }
  const monitor = monitors.find((candidate) => candidate.primary) ?? monitors[0];
  if (!monitor) throw new Error("No display working area was available for window placement.");
  const indices = profileNames.map((name, position) => {
    if (!fixedIndices) return position;
    const index = fixedIndices[name];
    if (!Number.isInteger(index) || index! < 0 || index! >= normalizedColumns * 12) {
      throw new Error("Window placement indices must identify valid grid cells.");
    }
    return index!;
  });
  if (new Set(indices).size !== indices.length) throw new Error("Window placement indices must be unique.");
  const minimumRows = Math.ceil((Math.max(...indices) + 1) / normalizedColumns);
  if (fixedRows !== undefined && fixedIndices && minimumRows > fixedRows) {
    throw new Error("Window placement index exceeds the fixed grid.");
  }
  const rows = fixedRows === undefined
    ? minimumRows
    : Math.max(minimumRows, intOption(fixedRows, "Rows", 1, 12));
  const { left, top, width, height } = monitor.workingArea;
  const cellWidth = Math.floor((width - ((normalizedColumns - 1) * normalizedGap)) / normalizedColumns);
  const cellHeight = Math.floor((height - ((rows - 1) * normalizedGap)) / rows);
  if (cellWidth < 1 || cellHeight < 1) throw new Error("Calculated window placement cells are invalid.");
  return {
    columns: normalizedColumns,
    rows,
    monitor,
    slots: profileNames.map((profileName, position) => {
      const index = indices[position]!;
      const row = Math.floor(index / normalizedColumns);
      const column = index % normalizedColumns;
      return {
        profileName,
        index,
        left: left + (column * (cellWidth + normalizedGap)),
        top: top + (row * (cellHeight + normalizedGap)),
        width: cellWidth,
        height: cellHeight
      };
    })
  };
}

export function placementWatcherScript(planBase64: string, timeoutMs: number, stableForMs: number, streamPlaced = false): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -TypeDefinition @'",
    "using System;",
    "using System.Runtime.InteropServices;",
    "public static class GlaRegistrationWindowPlacement {",
    '  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint id);',
    // Win32_Process.CreationDate has microsecond precision, StartTime has 100 ns ticks.
    "  public static bool Owns(IntPtr h, string expected) {",
    "    uint id; if(GetWindowThreadProcessId(h,out id)==0) return false;",
    "    try { using(var p=System.Diagnostics.Process.GetProcessById((int)id)) {",
    "      long t=p.StartTime.ToUniversalTime().Ticks;",
    '      return expected==id+":"+(t-t%10) && p.MainWindowHandle==h && !p.HasExited;',
    "    }} catch(System.ComponentModel.Win32Exception){return false;}",
    "    catch(ArgumentException){return false;} catch(InvalidOperationException){return false;}",
    "  }",
    "  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }",
    "  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }",
    "  [StructLayout(LayoutKind.Sequential)] public struct MINMAXINFO { public POINT Reserved; public POINT MaxSize; public POINT MaxPosition; public POINT MinTrackSize; public POINT MaxTrackSize; }",
    "  [DllImport(\"user32.dll\", SetLastError=true)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint msg, IntPtr wParam, ref MINMAXINFO info, uint flags, uint timeout, out IntPtr result);",
    "  [DllImport(\"user32.dll\", SetLastError=true)] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int width, int height, uint flags);",
    "  [DllImport(\"user32.dll\")] public static extern bool ShowWindow(IntPtr hWnd, int command);",
    "  [DllImport(\"user32.dll\")] public static extern bool IsIconic(IntPtr hWnd);",
    "  [DllImport(\"user32.dll\")] public static extern bool IsZoomed(IntPtr hWnd);",
    "  [DllImport(\"user32.dll\", SetLastError=true)] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);",
    "}",
    "'@ | Out-Null",
    `$plan = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${planBase64}')) | ConvertFrom-Json`,
    `$timeoutMs = ${timeoutMs}`,
    `$requiredStableMs = ${stableForMs}`,
    "$clock = [Diagnostics.Stopwatch]::StartNew()",
    "$firstPlaced = @{}",
    "$targets = @{}; $moves = @{}",
    "$slotStable = @{}; $announced = @{}",
    `$streamPlaced = $${streamPlaced ? "true" : "false"}`,
    "$stableSince = $null",
    "function Test-GlaStable($key, $identity) {",
    "  $state = $slotStable[$key]",
    "  $observedMs = [Math]::Min([long]$timeoutMs, [long]$clock.ElapsedMilliseconds)",
    "  return $null -ne $state -and $state.handle -eq $identity -and ($observedMs - $state.since) -ge $requiredStableMs",
    "}",
    "function Owns($s,$h) { return $null -eq $s.processIdentity -or [GlaRegistrationWindowPlacement]::Owns($h,$s.processIdentity) }",
    "function Read-GlaRect([IntPtr]$handle) {",
    "  $rect = New-Object GlaRegistrationWindowPlacement+RECT",
    "  if (-not [GlaRegistrationWindowPlacement]::GetWindowRect($handle, [ref]$rect)) { return $null }",
    "  return [pscustomobject]@{ left = $rect.Left; top = $rect.Top; width = $rect.Right - $rect.Left; height = $rect.Bottom - $rect.Top }",
    "}",
    "function Get-GlaTarget($slot, [IntPtr]$handle) {",
    "  if (!(Owns $slot $handle)) { throw 'Placement identity changed' }",
    "  $key = [string]$handle",
    "  if ($targets.ContainsKey($key)) { return $targets[$key] }",
    "  $info = New-Object GlaRegistrationWindowPlacement+MINMAXINFO; $result = [IntPtr]::Zero",
    "  $queried = [GlaRegistrationWindowPlacement]::SendMessageTimeout($handle, 0x24, [IntPtr]::Zero, [ref]$info, 2, 200, [ref]$result)",
    "  if ($queried -eq [IntPtr]::Zero) { return $slot }",
    "  $width = [Math]::Max([int]$slot.width, $info.MinTrackSize.X); $height = [Math]::Max([int]$slot.height, $info.MinTrackSize.Y)",
    // Browser windows can also cap their dimensions below the display work area.
    // Zero maximums mean unspecified; inconsistent limits cannot reduce the minimum.
    "  if ($info.MaxTrackSize.X -gt 0 -and $info.MaxTrackSize.X -ge $info.MinTrackSize.X) { $width = [Math]::Min($width, $info.MaxTrackSize.X) }",
    "  if ($info.MaxTrackSize.Y -gt 0 -and $info.MaxTrackSize.Y -ge $info.MinTrackSize.Y) { $height = [Math]::Min($height, $info.MaxTrackSize.Y) }",
    "  $target = [pscustomobject]@{ left = [int]$slot.left; top = [int]$slot.top; width = $width; height = $height }",
    "  $targets[$key] = $target; return $target",
    "}",
    "function Test-GlaRect($actual, $target) {",
    "  return $actual -and $actual.left -eq $target.left -and $actual.top -eq $target.top -and $actual.width -eq $target.width -and $actual.height -eq $target.height",
    "}",
    ":watch while ($clock.ElapsedMilliseconds -lt $timeoutMs) {",
    "  $processes = @(Get-Process -Name chrome -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 })",
    "  $allReady = $true",
    "  foreach ($slot in @($plan.slots)) {",
    "    $prefix = [string]$slot.profileName + ' - '",
    "    $matches = @($processes | Where-Object { $_.MainWindowTitle.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) })",
    "    if ($matches.Count -ne 1) { $slotStable.Remove([string]$slot.profileName); $allReady = $false; continue }",
    "    $process = $matches[0]",
    "    $handle = [IntPtr]$process.MainWindowHandle",
    "    if (!(Owns $slot $handle)) { $invalid=$true; break watch }",
    // Once login has been released, do not move its live window again.
    "    if ($streamPlaced -and $announced[[string]$slot.profileName] -eq [string]$handle) { continue }",
    "    if ([GlaRegistrationWindowPlacement]::IsIconic($handle) -or [GlaRegistrationWindowPlacement]::IsZoomed($handle)) { if (!(Owns $slot $handle)) { $invalid=$true; break watch }; [void][GlaRegistrationWindowPlacement]::ShowWindow($handle, 9) }",
    "    $target = Get-GlaTarget $slot $handle",
    "    $actual = Read-GlaRect $handle",
    "    $exact = Test-GlaRect $actual $target",
    "    if (-not $exact) {",
    // A corrective move starts a new period of uninterrupted placement.
    "      $slotStable.Remove([string]$slot.profileName)",
    // SWP_NOACTIVATE | SWP_NOZORDER: arranging normal windows must not steal input focus.
    "      if (!(Owns $slot $handle)) { $invalid=$true; break watch }",
    "      $moved = [GlaRegistrationWindowPlacement]::SetWindowPos($handle, [IntPtr]::Zero, $target.left, $target.top, $target.width, $target.height, 0x14)",
    "      $moves[[string]$slot.profileName] = 1 + [int]$moves[[string]$slot.profileName]",
    "      Start-Sleep -Milliseconds 20",
    "      $actual = Read-GlaRect $handle",
    "      $exact = $moved -and (Test-GlaRect $actual $target)",
    // Limits may hydrate after the browser's initial window is created. Requery
    // them after a clamped resize instead of retrying an impossible cached size.
    "      if ($moved -and $actual -and -not $exact) {",
    "        $targets.Remove([string]$handle)",
    "        $target = Get-GlaTarget $slot $handle",
    "        $exact = Test-GlaRect $actual $target",
    "      }",
    "    }",
    "    if (!(Owns $slot $handle)) { $invalid=$true; break watch }",
    "    if (-not $exact) { $slotStable.Remove([string]$slot.profileName); $allReady = $false; continue }",
    "    if (-not $firstPlaced.ContainsKey([string]$slot.profileName)) { $firstPlaced[[string]$slot.profileName] = [int]$clock.ElapsedMilliseconds }",
    "    $key = [string]$slot.profileName; $identity = [string]$handle",
    "    if (-not $slotStable.ContainsKey($key) -or $slotStable[$key].handle -ne $identity) { $stableSince = $null; $slotStable[$key] = @{ handle = $identity; since = [int]$clock.ElapsedMilliseconds } }",
    "    if ($streamPlaced -and (Test-GlaStable $key $identity) -and $announced[$key] -ne $identity) {",
    "      $announced[$key] = $identity",
    "      [Console]::Out.WriteLine('GLA_PLACED:' + (@{ profileName = $key; placed = $true } | ConvertTo-Json -Compress)); [Console]::Out.Flush()",
    "    }",
    "  }",
    "  if ($allReady) {",
    "    if ($null -eq $stableSince) { $stableSince = [int]$clock.ElapsedMilliseconds }",
    "    if (($clock.ElapsedMilliseconds - $stableSince) -ge $requiredStableMs) { break }",
    "  } else { $stableSince = $null }",
    "  Start-Sleep -Milliseconds 75",
    "}",
    "$processes = @(Get-Process -Name chrome -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 })",
    "$outcomes = foreach ($slot in @($plan.slots)) {",
    "  $prefix = [string]$slot.profileName + ' - '",
    "  $matches = @($processes | Where-Object { $_.MainWindowTitle.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) })",
    "  $actual = $null; $target = $null; $hwnd = $null; $title = $null; $placed = $false; $constrained = $false",
    "  if (!$invalid -and $matches.Count -eq 1 -and (Owns $slot $matches[0].MainWindowHandle)) {",
    "    $process = $matches[0]; $hwnd = ('0x{0:X}' -f [Int64]$process.MainWindowHandle); $title = $process.MainWindowTitle",
    "    $actual = Read-GlaRect ([IntPtr]$process.MainWindowHandle)",
    "    $target = Get-GlaTarget $slot ([IntPtr]$process.MainWindowHandle)",
    "    $placed = (Test-GlaRect $actual $target) -and (Owns $slot $process.MainWindowHandle) -and (Test-GlaStable ([string]$slot.profileName) ([string]$process.MainWindowHandle))",
    "    $constrained = $target.width -ne [int]$slot.width -or $target.height -ne [int]$slot.height",
    "  }",
    "  [pscustomobject]@{ profileName = [string]$slot.profileName; index = [int]$slot.index; left = [int]$slot.left; top = [int]$slot.top; width = [int]$slot.width; height = [int]$slot.height; placed = [bool]$placed; hwnd = $hwnd; title = $title; firstPlacedAtMs = $firstPlaced[[string]$slot.profileName]; actual = $actual; target = $target; sizeConstrained = $constrained; moveCount = [int]$moves[[string]$slot.profileName] }",
    "}",
    "$stableElapsed = if ($null -eq $stableSince) { 0 } else { [Math]::Max(0, [int]$clock.ElapsedMilliseconds - [int]$stableSince) }",
    "$result = [pscustomobject]@{ ok = @($outcomes | Where-Object { -not $_.placed }).Count -eq 0; elapsedMs = [int]$clock.ElapsedMilliseconds; stableForMs = [int]$stableElapsed; slots = @($outcomes) }",
    "$json = $result | ConvertTo-Json -Compress -Depth 6",
    "[Console]::Out.WriteLine('GLA_RESULT:' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json))); [Console]::Out.Flush()"
  ].join("\r\n");
}

export async function watchAndPlaceProfileWindows(
  plan: WindowProfilePlacementPlan,
  options: { processIdentities?: ReadonlyMap<string, string>; timeoutMs?: number; stableForMs?: number; signal?: AbortSignal; onPlaced?: (profileName: string) => void } = {}
): Promise<WindowProfilePlacementResult> {
  const timeoutMs = intOption(options.timeoutMs ?? 45_000, "Placement timeout", 1_000, 120_000);
  const stableForMs = intOption(options.stableForMs ?? 1_500, "Placement stability", 100, 10_000);
  options.signal?.throwIfAborted();
  const identities = options.processIdentities;
  const slots = identities === undefined ? plan.slots : plan.slots.map(slot => {
    const processIdentity = identities.get(slot.profileName);
    if (!isBrowserIdentity(processIdentity)) throw new Error("Window placement identity unconfirmed.");
    return { ...slot, processIdentity };
  });
  if (identities && (identities.size !== slots.length || new Set(identities.values()).size !== slots.length)) {
    throw new Error("Window placement identity ambiguous.");
  }
  const planBase64 = Buffer.from(JSON.stringify({ slots }), "utf8").toString("base64");
  const encodedCommand = Buffer.from(
    placementWatcherScript(planBase64, timeoutMs, stableForMs, Boolean(options.onPlaced)),
    "utf16le"
  ).toString("base64");
  const execution = execFileAsync("powershell.exe", [
    "-NoProfile",
    "-ExecutionPolicy",
    "Bypass",
    "-STA",
    "-EncodedCommand",
    encodedCommand
  ], {
    windowsHide: true,
    timeout: timeoutMs + 5_000,
    maxBuffer: 1024 * 1024 * 4,
    signal: options.signal
  });
  let buffered = "";
  const announced = new Set<string>();
  let progressError: unknown;
  const consume = (line: string) => {
    if (options.signal?.aborted || !line.startsWith("GLA_PLACED:")) return;
    try {
      const event = JSON.parse(line.slice("GLA_PLACED:".length));
      if (event.placed !== true || !plan.slots.some(slot => slot.profileName === event.profileName)) throw new Error("Unexpected window placement progress identity");
      if (announced.has(event.profileName)) return;
      announced.add(event.profileName);
      options.onPlaced?.(event.profileName);
    } catch (error) { progressError ??= error; }
  };
  execution.child.stdout?.on("data", (chunk: Buffer | string) => {
    buffered += chunk.toString();
    const lines = buffered.split(/\r?\n/);
    buffered = lines.pop() ?? "";
    for (const line of lines) consume(line);
  });
  const { stdout } = await execution.catch(error => {
    if (identities) throw new Error("Owned window placement unconfirmed.");
    throw error;
  });
  options.signal?.throwIfAborted();
  if (buffered) consume(buffered);
  if (progressError) throw progressError;
  return parsePlacementWatcherResult(stdout);
}

/** Final output bypasses PowerShell's host formatter, which can wrap JSON
 * strings. Decode the single complete frame, never repair malformed JSON. */
export function parsePlacementWatcherResult(stdout: string): WindowProfilePlacementResult {
  const frames = stdout.split(/\r?\n/).filter(line => line.startsWith("GLA_RESULT:"));
  if (frames.length !== 1) throw new Error("Window placement watcher requires exactly one result frame.");
  const payload = frames[0]!.slice("GLA_RESULT:".length);
  if (!payload || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(payload)) {
    throw new Error("Window placement watcher returned an invalid result frame.");
  }
  const result = JSON.parse(Buffer.from(payload, "base64").toString("utf8")) as WindowProfilePlacementResult;
  if (!result || typeof result.ok !== "boolean" || !Array.isArray(result.slots)
    || !Number.isFinite(result.elapsedMs) || !Number.isFinite(result.stableForMs)) {
    throw new Error("Window placement watcher returned an invalid result.");
  }
  return result;
}

async function runArranger(mode: "Scan" | "Arrange", input?: Partial<WindowArrangeOptions>): Promise<WindowArrangeResult> {
  const options = normalizeOptions(input);
  const scriptPath = await requirePath(join(arrangerDir(), ARRANGER_SCRIPT), "Window arranger script");
  const keyword = options.keyword;
  const args = [
    "-NoProfile",
    "-ExecutionPolicy",
    "Bypass",
    "-STA",
    "-File",
    scriptPath,
    "-Mode",
    mode,
    "-Keyword",
    keyword,
    "-Columns",
    String(options.columns),
    "-MaxPrimary",
    String(options.maxPrimary),
    "-Gap",
    String(options.gap),
    "-MarginLeft",
    String(options.marginLeft),
    "-MarginTop",
    String(options.marginTop),
    "-MarginRight",
    String(options.marginRight),
    "-MarginBottom",
    String(options.marginBottom),
    "-Json",
    "-FramedJson"
  ];

  if (!options.sort) args.push("-NoSort");
  if (!options.restore) args.push("-NoRestore");
  if (options.autoColumns) args.push("-AutoColumns");

  try {
    const { stdout, stderr } = await execFileAsync("powershell.exe", args, {
      windowsHide: true,
      timeout: options.timeoutMs,
      maxBuffer: 1024 * 1024 * 4
    });
    const result = parseResult(decodeArrangerFrame(stdout));
    if (!result.ok) throw new Error(result.error ?? "Window arranger failed.");
    if (stderr.trim()) result.rawOutput = stderr.trim();
    return result;
  } catch (error) {
    const processError = error as Error & { stdout?: string; stderr?: string };
    if (processError.stdout) {
      const result = parseResult(decodeArrangerFrame(processError.stdout));
      throw new Error(result.error ?? processError.stderr ?? processError.message);
    }
    throw error;
  }
}

export function decodeArrangerFrame(stdout: string): string {
  const frames = stdout.split(/\r?\n/).filter(line => line.startsWith("GLA_ARRANGER_RESULT:"));
  if (frames.length !== 1) throw new Error("Window arranger requires exactly one result frame.");
  const value = frames[0]!.slice("GLA_ARRANGER_RESULT:".length);
  if (!value || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) throw new Error("Window arranger result frame is invalid.");
  return Buffer.from(value, "base64").toString("utf8");
}

export function scanWindowProfiles(options?: Partial<WindowArrangeOptions>): Promise<WindowArrangeResult> {
  return runArranger("Scan", options);
}

export function arrangeWindowProfiles(options?: Partial<WindowArrangeOptions>): Promise<WindowArrangeResult> {
  return runArranger("Arrange", options);
}

export function arrangeScannedWindowProfiles(
  scan: WindowArrangeResult,
  options?: Partial<WindowArrangeOptions>
): Promise<WindowArrangeResult> {
  const count = scan.summary.windowCount || scan.windows.length;
  if (count < 1) return Promise.resolve(scan);
  return arrangeWindowProfiles({
    ...options,
    keyword: options?.keyword ?? "",
    autoColumns: true,
    maxPrimary: options?.maxPrimary ?? Math.min(200, count)
  });
}

export async function autoArrangeWindowProfiles(options?: Partial<WindowArrangeOptions>): Promise<WindowArrangeResult> {
  return arrangeWindowProfiles({
    ...options,
    keyword: options?.keyword ?? "",
    autoColumns: true,
    maxPrimary: options?.maxPrimary ?? 200
  });
}

export async function openWindowArranger(): Promise<{ ok: true; launcherPath: string }> {
  const launcherPath = await requirePath(join(arrangerDir(), ARRANGER_LAUNCHER), "Window arranger launcher");
  await execFileAsync("wscript.exe", [launcherPath], { windowsHide: true, timeout: 5000 });
  return { ok: true, launcherPath };
}
