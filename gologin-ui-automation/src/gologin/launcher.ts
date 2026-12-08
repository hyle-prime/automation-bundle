import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { spawn } from "node:child_process";
import { retry } from "../utils/retry.js";

const execFileAsync = promisify(execFile);

export interface LaunchOptions {
  appPath?: string;
  host?: string;
  port?: number;
  timeoutMs?: number;
  restartIfNeeded?: boolean;
}

export interface LaunchResult {
  appPath: string;
  endpoint: string;
  restarted: boolean;
}

export async function findGoLoginExecutable(explicitPath?: string): Promise<string> {
  const candidates = [
    explicitPath,
    process.env.GOLOGIN_APP_PATH,
    join(homedir(), "AppData", "Local", "Programs", "GoLogin", "GoLogin.exe"),
    join(homedir(), "AppData", "Local", "Programs", "GoLogin", "Gologin.exe"),
    join(homedir(), "AppData", "Local", "GoLogin", "GoLogin.exe"),
    process.env.ProgramFiles ? join(process.env.ProgramFiles, "GoLogin", "GoLogin.exe") : undefined
  ].filter((candidate): candidate is string => Boolean(candidate));

  for (const candidate of candidates) {
    try {
      await access(candidate);
      return candidate;
    } catch {
      // Continue searching.
    }
  }
  throw new Error("GoLogin.exe was not found. Set GOLOGIN_APP_PATH or pass --app-path.");
}

async function endpointReady(endpoint: string): Promise<boolean> {
  try {
    const response = await fetch(`${endpoint}/json/version`, { signal: AbortSignal.timeout(1500) });
    return response.ok;
  } catch {
    return false;
  }
}

async function isRunning(): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync("tasklist", ["/FI", "IMAGENAME eq GoLogin.exe"]);
    return stdout.toLowerCase().includes("gologin.exe");
  } catch {
    return false;
  }
}

export function goLoginManagerStopScript(appPath: string): string {
  const encodedPath = Buffer.from(resolve(appPath), "utf8").toString("base64");
  return `
$ErrorActionPreference = 'Stop'
$appPath = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedPath}'))
$before = @(Get-CimInstance Win32_Process)
$managers = @($before | Where-Object { $_.Name -ieq 'GoLogin.exe' -and $_.ExecutablePath -ieq $appPath })
$otherManagers = @($before | Where-Object { $_.Name -ieq 'GoLogin.exe' -and $_.ExecutablePath -ine $appPath })
if ($otherManagers.Count) { throw 'A different GoLogin installation is running. Its process was left open.' }
$browsers = @($before | Where-Object { $_.Name -match '^(chrome|orbita).*\\.exe$' -and $_.CommandLine -notmatch '(?:^|\\s)--type=' })
$profiles = @($browsers | Where-Object { $_.Name -match '^orbita' -or $_.ExecutablePath -match '(?i)(orbita|gologin)' })
if ($profiles.Count) { throw 'GoLogin control port is unavailable while profile browsers are running. Finish those profiles and reopen GoLogin with remote debugging enabled.' }
# Stop only the verified manager executable. A recursive process-tree kill would
# also stop browser profiles launched from the manager.
if ($managers.Count) { Stop-Process -Id @($managers.ProcessId) -Force -ErrorAction Stop }
$remaining = @()
for ($attempt = 0; $attempt -lt 20; $attempt++) {
  $after = @(Get-CimInstance Win32_Process)
  $remaining = @($after | Where-Object { $_.Name -ieq 'GoLogin.exe' -and $_.ExecutablePath -ieq $appPath })
  if (-not $remaining.Count) { break }
  Start-Sleep -Milliseconds 100
}
if ($remaining.Count) { throw 'GoLogin manager processes are still stopping.' }
foreach ($browser in $browsers) {
  $preserved = @($after | Where-Object { $_.ProcessId -eq $browser.ProcessId -and $_.CreationDate -eq $browser.CreationDate })
  if ($preserved.Count -ne 1) { throw 'A browser process changed during GoLogin restart. Automatic startup was stopped.' }
}
`;
}

async function stopGoLogin(appPath: string): Promise<void> {
  const encoded = Buffer.from(goLoginManagerStopScript(appPath), "utf16le").toString("base64");
  await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-OutputFormat", "Text", "-EncodedCommand", encoded], {
    windowsHide: true,
    timeout: 15_000,
    maxBuffer: 1024 * 1024
  });
}

export async function ensureDebuggableGoLogin(options: LaunchOptions = {}): Promise<LaunchResult> {
  const host = options.host ?? process.env.GOLOGIN_DEBUG_HOST ?? "127.0.0.1";
  if (host !== "127.0.0.1") throw new Error("Remote debugging must bind to 127.0.0.1.");
  const port = options.port ?? Number(process.env.GOLOGIN_DEBUG_PORT || 9223);
  const timeoutMs = options.timeoutMs ?? Number(process.env.GOLOGIN_TIMEOUT_MS || 15000);
  const endpoint = `http://${host}:${port}`;
  const appPath = await findGoLoginExecutable(options.appPath);

  if (await endpointReady(endpoint)) return { appPath, endpoint, restarted: false };
  let restarted = false;
  if (await isRunning()) {
    if (options.restartIfNeeded === false) {
      throw new Error(`GoLogin is running without CDP on ${endpoint}. Re-run without --no-restart.`);
    }
    await stopGoLogin(appPath);
    restarted = true;
  }

  const child = spawn(
    appPath,
    [`--remote-debugging-address=${host}`, `--remote-debugging-port=${port}`],
    { detached: true, stdio: "ignore", windowsHide: true }
  );
  child.unref();

  const deadline = Date.now() + timeoutMs;
  await retry(async () => {
    if (Date.now() >= deadline) throw new Error(`GoLogin CDP did not start at ${endpoint}`);
    if (!(await endpointReady(endpoint))) throw new Error("CDP not ready");
  }, {
    attempts: Math.max(3, Math.ceil(timeoutMs / 250)),
    delayMs: 250,
    maxDelayMs: 250,
    jitterRatio: 0,
    maxElapsedMs: timeoutMs,
    shouldRetry: () => Date.now() < deadline
  });

  return { appPath, endpoint, restarted };
}
