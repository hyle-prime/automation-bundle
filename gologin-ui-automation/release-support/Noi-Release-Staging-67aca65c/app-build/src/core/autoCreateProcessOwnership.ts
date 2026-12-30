import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { win32 } from "node:path";

const execFileAsync = promisify(execFile);

export function userDataDirectoriesFromCommandLine(commandLine: string): string[] {
  const values: string[] = [];
  const pattern = /(?:^|\s)(?:"--user-data-dir=([^"]*)"|--user-data-dir(?:=|\s+)(?:"([^"]*)"|([^\s"]+)))/gi;
  for (const match of commandLine.matchAll(pattern)) {
    const value = (match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (value) values.push(win32.normalize(value));
  }
  return values;
}

/** A missing process is evidence only for the exact, expected profile directory. */
export async function inspectOwnedProfileProcess(
  profileId: string | undefined,
  profilesRoot: string,
  observedDirectory: string | undefined,
  signal: AbortSignal,
  usesDirectory = browserProcessUsesDirectory
): Promise<"running" | "stopped" | "unknown"> {
  if (!profileId || !/^[a-f0-9]{24}$/.test(profileId) || signal.aborted) return "unknown";
  try {
    const expectedDirectory = win32.resolve(profilesRoot, profileId);
    if (observedDirectory && win32.resolve(observedDirectory).toLowerCase() !== expectedDirectory.toLowerCase()) {
      return "unknown";
    }
    const present = await usesDirectory(expectedDirectory);
    if (signal.aborted) return "unknown";
    if (present) return "running";
    // profileId is the canonical GoLogin directory name. Once that exact ID
    // has been validated, the derived directory is sufficient to prove that
    // its browser process is absent even when older registry entries did not
    // persist localProfileDirectory.
    return "stopped";
  } catch {
    return "unknown";
  }
}

export async function browserProcessUsesDirectory(targetPath: string): Promise<boolean> {
  const target = win32.normalize(win32.resolve(targetPath)).toLocaleLowerCase();
  const encoded = Buffer.from(targetPath, "utf16le").toString("base64");
  const script = [
    "$ErrorActionPreference='Stop'",
    `$target=[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${encoded}'))`,
    "$target=[IO.Path]::GetFullPath($target).TrimEnd('\\').ToLowerInvariant()",
    "$used=$false",
    "Get-CimInstance Win32_Process -ErrorAction Stop | ForEach-Object {",
    "  $line=[string]$_.CommandLine",
    "  if(-not $line){if([string]$_.Name -match '(?i)orbita|chrome'){throw 'browser command line unavailable'};return}",
    "  $matches=[regex]::Matches($line,'(?i)(?:^|\\s)(?:\"--user-data-dir=([^\"]*)\"|--user-data-dir(?:=|\\s+)(?:\"([^\"]*)\"|([^\\s\"]+)))')",
    "  foreach($m in $matches){",
    "    $value=if($m.Groups[1].Success){$m.Groups[1].Value}elseif($m.Groups[2].Success){$m.Groups[2].Value}else{$m.Groups[3].Value}",
    "    if($value -and [IO.Path]::GetFullPath($value).TrimEnd('\\').ToLowerInvariant() -eq $target){$used=$true}",
    "  }",
    "}",
    "if($used){'true'}else{'false'}"
  ].join(";");
  const powershell = win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const { stdout } = await execFileAsync(powershell, ["-NoProfile", "-NonInteractive", "-Command", script], {
    windowsHide: true,
    timeout: 15_000,
    maxBuffer: 1024 * 1024,
    encoding: "utf8"
  });
  const value = stdout.trim().toLowerCase();
  if (value !== "true" && value !== "false") throw new Error("Browser process inventory returned an invalid result.");
  // Normalize locally as a defensive no-op that also rejects malformed input.
  if (!target) throw new Error("Browser process target path is invalid.");
  return value === "true";
}

export async function findRunningProfileDirectory(
  profileId: string,
  profilesRoot: string
): Promise<string | null> {
  if (!/^[a-f0-9]{24}$/.test(profileId)) throw new Error("Profile process lookup requires a confirmed 24-hex profile ID.");
  const root = win32.normalize(win32.resolve(profilesRoot)).replace(/[\\/]+$/, "");
  const encodedId = Buffer.from(profileId, "utf16le").toString("base64");
  const encodedRoot = Buffer.from(root, "utf16le").toString("base64");
  const script = [
    "$ErrorActionPreference='Stop'",
    `$id=[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${encodedId}'))`,
    `$root=[IO.Path]::GetFullPath([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${encodedRoot}'))).TrimEnd('\\')`,
    "$found=@()",
    "Get-CimInstance Win32_Process -ErrorAction Stop | ForEach-Object {",
    "  $line=[string]$_.CommandLine; if(-not $line){if([string]$_.Name -match '(?i)orbita|chrome'){throw 'browser command line unavailable'};return}",
    "  $matches=[regex]::Matches($line,'(?i)(?:^|\\s)(?:\"--user-data-dir=([^\"]*)\"|--user-data-dir(?:=|\\s+)(?:\"([^\"]*)\"|([^\\s\"]+)))')",
    "  foreach($m in $matches){",
    "    $value=if($m.Groups[1].Success){$m.Groups[1].Value}elseif($m.Groups[2].Success){$m.Groups[2].Value}else{$m.Groups[3].Value}",
    "    if(-not $value){continue}",
    "    $full=[IO.Path]::GetFullPath($value).TrimEnd('\\')",
    "    if([IO.Path]::GetDirectoryName($full).ToLowerInvariant() -eq $root.ToLowerInvariant() -and [IO.Path]::GetFileName($full).ToLowerInvariant() -eq $id.ToLowerInvariant()){$found+=$full}",
    "  }",
    "}",
    "$unique=@($found|Sort-Object -Unique)",
    "if($unique.Count -gt 1){throw 'ambiguous profile process directory'}",
    "if($unique.Count -eq 1){$unique[0]}"
  ].join(";");
  const powershell = win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const { stdout } = await execFileAsync(powershell, ["-NoProfile", "-NonInteractive", "-Command", script], {
    windowsHide: true, timeout: 15_000, maxBuffer: 1024 * 1024, encoding: "utf8"
  });
  const value = stdout.trim();
  if (!value) return null;
  const full = win32.normalize(win32.resolve(value));
  if (win32.dirname(full).toLocaleLowerCase() !== root.toLocaleLowerCase()
    || win32.basename(full).toLocaleLowerCase() !== profileId.toLocaleLowerCase()) {
    throw new Error("Observed browser profile directory escaped the expected root.");
  }
  return full;
}
