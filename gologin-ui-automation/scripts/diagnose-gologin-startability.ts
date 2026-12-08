#!/usr/bin/env node
import "dotenv/config";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Page } from "playwright";
import { AutomationConfigSchema } from "../src/config/schema.js";
import { openExistingProfileSettings, saveExistingProfileSettings } from "../src/gologin/advancedSettings.js";
import { readProfileRuntime, startProfile, stopProfile } from "../src/gologin/profileRuntime.js";
import { sessionManager } from "../src/core/session.js";
import { DEFAULT_RUNTIME_SETTINGS, type RuntimeSettings } from "../src/core/types.js";

const execFileAsync = promisify(execFile);

interface Options {
  profile: string;
  fixDirect: boolean;
  timeoutMs: number;
}

interface RadioSummary {
  value: string;
  checked: boolean;
  label: string;
}

interface StartabilitySummary {
  profile: string;
  rowStatusBefore: string;
  rowErrorBefore: string;
  proxySummary: string;
  proxyRadios: RadioSummary[];
  proxyHostPresent: boolean;
  proxyPortPresent: boolean;
  proxyHostHasValue: boolean;
  proxyPortHasValue: boolean;
  locationSignals: string[];
  timezoneSignals: string[];
  geolocationSignals: string[];
  warningSignals: string[];
  fixed: boolean;
  startResult: string;
  browserWindowFound: boolean;
  rowStatusAfter: string;
  rowErrorAfter: string;
}

function parseArgs(argv: string[]): Options {
  const options: Options = {
    profile: "",
    fixDirect: false,
    timeoutMs: Number(process.env.GOLOGIN_TIMEOUT_MS || 60_000)
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--profile") options.profile = argv[++index] ?? "";
    else if (arg === "--fix-direct") options.fixDirect = true;
    else if (arg === "--timeout") options.timeoutMs = Number(argv[++index] ?? options.timeoutMs);
    else throw new Error(`Unknown option: ${arg}`);
  }
  options.profile = options.profile.trim();
  if (!options.profile) {
    throw new Error("Usage: npx tsx scripts/diagnose-gologin-startability.ts --profile <profile-name> [--fix-direct]");
  }
  return options;
}

function settings(options: Options): RuntimeSettings {
  return {
    ...DEFAULT_RUNTIME_SETTINGS,
    timeoutMs: options.timeoutMs
  };
}

function rowError(rowText: string | undefined): string {
  if (!rowText) return "";
  const lines = rowText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const errorIndex = lines.findIndex((line) => /^error$/i.test(line));
  if (errorIndex >= 0) return lines.slice(errorIndex + 1, errorIndex + 3).join(" | ");
  return lines.find((line) => /choose location or proxy/i.test(line)) ?? "";
}

function compactLines(text: string, pattern: RegExp, limit = 40): string[] {
  return [...new Set(
    text
      .split(/\r?\n/)
      .map((line) => line.trim().replace(/\s+/g, " "))
      .filter((line) => line && pattern.test(line))
  )].slice(0, limit);
}

async function visibleBody(page: Page): Promise<string> {
  return page.locator("body").innerText({ timeout: 3000 }).catch(() => "");
}

async function inspectProxyRadios(page: Page): Promise<RadioSummary[]> {
  return page.locator('input[type="radio"]').evaluateAll((items) => items.map((item) => {
    const input = item as HTMLInputElement;
    let label = "";
    let node = input.parentElement;
    for (let index = 0; index < 5 && node; index += 1) {
      label = `${label} ${node.textContent || ""}`.trim();
      node = node.parentElement;
    }
    return {
      value: input.getAttribute("value") ?? "",
      checked: input.checked,
      label: label.replace(/\s+/g, " ").slice(0, 180)
    };
  })).catch(() => []);
}

async function openProxyTab(page: Page): Promise<void> {
  const proxy = page.getByRole("tab", { name: "Proxy", exact: true })
    .or(page.getByText("Proxy", { exact: true }))
    .first();
  if (await proxy.isVisible().catch(() => false)) {
    await proxy.click().catch(() => undefined);
    await page.waitForTimeout(500);
  }
}

async function clickRadioValue(page: Page, value: string): Promise<boolean> {
  const radio = page.locator(`input[type="radio"][value="${value}"]`).first();
  if (!(await radio.count().catch(() => 0))) return false;
  if (await radio.isChecked().catch(() => false)) return true;
  const label = radio.locator("xpath=ancestor::label[1]");
  if (await label.isVisible().catch(() => false)) {
    await label.click().catch(async () => {
      await radio.evaluate((element) => (element as HTMLInputElement).click());
    });
  } else {
    await radio.evaluate((element) => (element as HTMLInputElement).click());
  }
  await page.waitForTimeout(500);
  return radio.isChecked().catch(() => false);
}

async function inspectSettings(page: Page, profile: string): Promise<Omit<StartabilitySummary, "rowStatusBefore" | "rowErrorBefore" | "fixed" | "startResult" | "browserWindowFound" | "rowStatusAfter" | "rowErrorAfter">> {
  const profileConfig = AutomationConfigSchema.parse({ profiles: [{ name: profile }] }).profiles[0]!;
  if (!(await openExistingProfileSettings(page, profileConfig))) {
    throw new Error(`Could not open settings for ${profile}.`);
  }
  const overviewText = await visibleBody(page);
  await openProxyTab(page);
  const proxyText = await visibleBody(page);
  const proxyRadios = await inspectProxyRadios(page);
  const host = page.getByPlaceholder("IP Address").first();
  const port = page.getByPlaceholder("port").first();
  return {
    profile,
    proxySummary: compactLines(proxyText, /^Proxy:/i, 5).join(" | "),
    proxyRadios,
    proxyHostPresent: await host.isVisible().catch(() => false),
    proxyPortPresent: await port.isVisible().catch(() => false),
    proxyHostHasValue: Boolean(await host.inputValue().catch(() => "")),
    proxyPortHasValue: Boolean(await port.inputValue().catch(() => "")),
    locationSignals: compactLines(`${overviewText}\n${proxyText}`, /location|country|choose location|region|city/i),
    timezoneSignals: compactLines(`${overviewText}\n${proxyText}`, /timezone|based on ip/i),
    geolocationSignals: compactLines(`${overviewText}\n${proxyText}`, /geolocation|prompt|allow|block/i),
    warningSignals: compactLines(`${overviewText}\n${proxyText}`, /error|warning|required|choose location or proxy|invalid/i)
  };
}

async function waitForProfileWindow(profile: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = await pageWindowExists(profile);
    if (found) return true;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return false;
}

async function pageWindowExists(profile: string): Promise<boolean> {
  const escaped = profile.replace(/'/g, "''");
  const script = [
    "$found = Get-Process | Where-Object {",
    `$_.MainWindowTitle -like '*${escaped}*'`,
    "};",
    "if ($found) { 'YES' }"
  ].join(" ");
  const { stdout } = await execFileAsync("powershell.exe", [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    script
  ], { timeout: 5000 }).catch(() => ({ stdout: "" }));
  return stdout.includes("YES");
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const runtime = settings(options);
  const { page } = await sessionManager.get(runtime);
  const before = await readProfileRuntime(page, options.profile).catch(() => null);
  const inspected = await inspectSettings(page, options.profile);
  let fixed = false;

  if (options.fixDirect) {
    await openProxyTab(page);
    const directChecked = await clickRadioValue(page, "direct");
    if (!directChecked) throw new Error("Could not select Without proxy/direct radio through GoLogin UI.");
    await saveExistingProfileSettings(page, runtime.timeoutMs)
      .then(() => {
        fixed = true;
      })
      .catch((error) => {
        if (!/Control remained disabled|Timeout/i.test(error instanceof Error ? error.message : String(error))) {
          throw error;
        }
      });
  }

  const startResult = await startProfile(page, options.profile, runtime.timeoutMs).catch((error) =>
    `error:${error instanceof Error ? error.message : String(error)}`
  );
  const immediateAfter = await readProfileRuntime(page, options.profile).catch(() => null);
  const shouldWaitForWindow = startResult === "running" || immediateAfter?.status === "running";
  const browserWindowFound = shouldWaitForWindow
    ? await waitForProfileWindow(options.profile, Math.min(60_000, runtime.timeoutMs))
    : false;
  const after = shouldWaitForWindow
    ? await readProfileRuntime(page, options.profile).catch(() => immediateAfter)
    : immediateAfter;
  if (browserWindowFound) {
    await stopProfile(page, options.profile, runtime.timeoutMs).catch(() => undefined);
  }

  const summary: StartabilitySummary = {
    ...inspected,
    rowStatusBefore: before?.status ?? "unknown",
    rowErrorBefore: rowError(before?.rowText),
    fixed,
    startResult,
    browserWindowFound,
    rowStatusAfter: after?.status ?? "unknown",
    rowErrorAfter: rowError(after?.rowText)
  };

  console.log(JSON.stringify(summary, null, 2));
  if (!browserWindowFound || after?.status !== "running") process.exitCode = 1;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}).finally(async () => {
  await sessionManager.close();
});
