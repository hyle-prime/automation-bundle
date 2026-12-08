import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { _electron as electron, type ElectronApplication, type Page } from "playwright";
import {
  DEFAULT_CHATGPT_REGISTRATION_BIRTHDATE,
  DEFAULT_CHATGPT_REGISTRATION_FULL_NAME,
  DEFAULT_CHATGPT_REGISTRATION_PASSWORD,
  DEFAULT_CHATGPT_REGISTRATION_SERVICE_CODE
} from "../src/core/chatgptRegistrationTypes.js";

const projectRoot = resolve(import.meta.dirname, "..");
const runCount = Number(process.env.REGISTRATION_CANARY_RUNS ?? "1");
const accountQuantity = Number(process.env.REGISTRATION_CANARY_QUANTITY ?? "1");
const parallelBrowsers = Number(process.env.REGISTRATION_CANARY_PARALLEL ?? String(accountQuantity));
const proxyMode = String(process.env.REGISTRATION_CANARY_PROXY_MODE ?? "direct").trim().toLowerCase();
const proxyCountry = String(process.env.REGISTRATION_CANARY_COUNTRY ?? "TH").trim().toUpperCase();
const pastedProxyLines = String(process.env.REGISTRATION_CANARY_PASTED_PROXY ?? "")
  .split(/\r?\n/)
  .map((line) => line.trim().replace(/\\@/g, "@"))
  .filter(Boolean);
const registrationCanaryWaitTimeoutMs = 65 * 60_000;
if (process.env.RUN_REAL_REGISTRATION_CANARY !== "1") {
  throw new Error("Set RUN_REAL_REGISTRATION_CANARY=1 to authorize real registration canaries.");
}
if (!Number.isInteger(runCount) || runCount < 1 || runCount > 3) {
  throw new Error("REGISTRATION_CANARY_RUNS must be an integer from 1 to 3.");
}
if (!Number.isInteger(accountQuantity) || accountQuantity < 1 || accountQuantity > 3) {
  throw new Error("REGISTRATION_CANARY_QUANTITY must be an integer from 1 to 3.");
}
if (!Number.isInteger(parallelBrowsers) || parallelBrowsers < 1 || parallelBrowsers > accountQuantity) {
  throw new Error("REGISTRATION_CANARY_PARALLEL must be an integer from 1 to REGISTRATION_CANARY_QUANTITY.");
}
if (!new Set(["direct", "pasted", "cliproxy"]).has(proxyMode)) {
  throw new Error("REGISTRATION_CANARY_PROXY_MODE must be 'direct', 'pasted', or 'cliproxy'.");
}
if (!/^[A-Z]{2}$/.test(proxyCountry)) {
  throw new Error("REGISTRATION_CANARY_COUNTRY must be a two-letter country code.");
}

function maskEmails(value: string): string {
  return value.replace(
    /\b([a-z0-9])[a-z0-9._%+-]*@([a-z0-9.-]+\.[a-z]{2,})\b/gi,
    (_match, first: string, domain: string) => `${first}***@${domain}`
  );
}

async function chooseProviderService(page: Page): Promise<string> {
  const services = await page.evaluate(async () => {
    const result = await window.gologin.listOtpGmailServices();
    return result.services;
  });
  const candidates = services.filter((service) =>
    service.code?.trim().toLocaleLowerCase("en-US") === DEFAULT_CHATGPT_REGISTRATION_SERVICE_CODE
  );
  if (candidates.length !== 1) {
    throw new Error(`Expected exactly one default OtpGmail provider service '${DEFAULT_CHATGPT_REGISTRATION_SERVICE_CODE}', observed ${candidates.length}.`);
  }
  return DEFAULT_CHATGPT_REGISTRATION_SERVICE_CODE;
}

async function chooseProxy(page: Page, index: number): Promise<void> {
  if (proxyMode === "direct") {
    const direct = page.getByRole("button", { name: /^Direct\b/ });
    if (await direct.getAttribute("aria-pressed") !== "true") await direct.click();
    return;
  }

  if (proxyMode === "pasted") {
    const proxy = pastedProxyLines[index - 1];
    if (!proxy) throw new Error(`No pasted proxy is available for canary ${index}.`);
    const pasted = page.getByRole("button", { name: /^Paste proxy\b/ });
    if (await pasted.getAttribute("aria-pressed") !== "true") await pasted.click();
    await page.locator("#registration-pasted-proxy").fill(proxy);
    await page.getByText("1 parsed", { exact: true }).waitFor();
    return;
  }

  const cliproxy = page.getByRole("button", { name: /^Cliproxy\b/ });
  if (await cliproxy.getAttribute("aria-pressed") !== "true") await cliproxy.click();
  await page.getByText("Cliproxy key ready", { exact: true }).waitFor();
  const picker = page.locator("#registration-proxy-country");
  await picker.fill(proxyCountry);
  const pickerRoot = picker.locator("xpath=..");
  const option = pickerRoot.getByRole("button", {
    name: new RegExp(`^${proxyCountry}\\s+`)
  });
  if (await option.count() !== 1) {
    throw new Error(`Expected exactly one country option for ${proxyCountry}.`);
  }
  await option.click();
  const placeholder = await picker.getAttribute("placeholder");
  if (!placeholder?.startsWith(`${proxyCountry} - `)) {
    throw new Error(`Proxy country selection did not settle on ${proxyCountry}.`);
  }
}

async function fillRunInput(page: Page, serviceCode: string, index: number): Promise<void> {
  await chooseProxy(page, index);
  await page.getByLabel("Account quantity").fill(String(accountQuantity));
  await page.getByLabel("Parallel browsers").fill(String(parallelBrowsers));
  if (await page.getByLabel("OtpGmail service code").inputValue() !== serviceCode) {
    throw new Error("Registration canary service code does not match the configured UI default.");
  }
  const password = page.getByPlaceholder("New account password");
  const fullName = page.getByPlaceholder("Account profile name");
  if (await password.inputValue() !== DEFAULT_CHATGPT_REGISTRATION_PASSWORD) {
    throw new Error("Registration canary password does not match the configured UI default.");
  }
  if (await fullName.inputValue() !== DEFAULT_CHATGPT_REGISTRATION_FULL_NAME) {
    throw new Error("Registration canary full name does not match the configured UI default.");
  }
  if (await page.locator('input[type="date"]').inputValue() !== DEFAULT_CHATGPT_REGISTRATION_BIRTHDATE) {
    throw new Error("Registration canary birthdate does not match the configured UI default.");
  }
  if (await page.getByPlaceholder("RUN REAL JOB").inputValue() !== "RUN REAL JOB") {
    throw new Error("Registration canary confirmation does not match the configured UI default.");
  }
}

async function runOne(page: Page, serviceCode: string, index: number): Promise<void> {
  await fillRunInput(page, serviceCode, index);
  const start = page.getByRole("button", { name: /^Start registration(?: x\d+)?$/ });
  if (!(await start.isEnabled())) throw new Error(`Canary ${index}: Start registration is disabled.`);
  await start.click();
  await page.getByRole("button", { name: "Stop registration", exact: true }).waitFor({
    state: "visible",
    timeout: 30_000
  });
  // The product recovery lease is 60 minutes so slow proxies, delayed OTPs,
  // and MFA setup remain recoverable. The canary must not cut that lease short.
  await start.waitFor({ state: "visible", timeout: registrationCanaryWaitTimeoutMs });

  const resultPanel = page.locator("section").filter({
    has: page.getByRole("heading", { name: "Last registration", exact: true })
  });
  const text = await resultPanel.innerText();
  const succeeded = accountQuantity === 1
    ? /\bStatus\s+success\b/i.test(text) && /\bState\s+SUCCESS\b/.test(text)
    : /\bStatus\s+success\b/i.test(text)
      && new RegExp(`\\bTotal\\s+${accountQuantity}\\b`, "i").test(text)
      && new RegExp(`\\bSuccess\\s+${accountQuantity}\\b`, "i").test(text)
      && /\bFailed\s+0\b/i.test(text);
  if (!succeeded) {
    throw new Error(`Canary ${index} did not succeed: ${maskEmails(text).slice(0, 1200)}`);
  }
  process.stdout.write(`Registration canary ${index}/${runCount} passed (${accountQuantity} account(s), parallel=${parallelBrowsers}).\n`);
}

async function saveSanitizedScreenshot(page: Page, suffix: string): Promise<string> {
  await page.evaluate(() => {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node: Node | null;
    while ((node = walker.nextNode())) {
      node.nodeValue = (node.nodeValue || "").replace(
        /\b([a-z0-9])[a-z0-9._%+-]*@([a-z0-9.-]+\.[a-z]{2,})\b/gi,
        "$1***@$2"
      );
    }
    for (const input of document.querySelectorAll<HTMLInputElement>("input")) {
      if (input.type === "password") input.value = "";
    }
    const pastedProxy = document.querySelector<HTMLTextAreaElement>("#registration-pasted-proxy");
    if (pastedProxy) pastedProxy.value = "";
  });
  const path = resolve(projectRoot, "artifacts", `canary-registration-e2e-${suffix}.png`);
  await mkdir(resolve(projectRoot, "artifacts"), { recursive: true });
  await page.screenshot({ path, fullPage: true, animations: "disabled" });
  return path;
}

let app: ElectronApplication | undefined;
let page: Page | undefined;
const rendererErrors: string[] = [];
try {
  app = await electron.launch({
    args: [projectRoot],
    cwd: projectRoot,
    env: { ...process.env, NODE_ENV: "production" }
  });
  page = await app.firstWindow();
  page.on("pageerror", (error) => rendererErrors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") rendererErrors.push(message.text());
  });
  page.setDefaultTimeout(30_000);
  await page.waitForLoadState("domcontentloaded");
  await page.getByRole("button", { name: "Register", exact: true }).click();
  await page.getByRole("heading", { name: "Register ChatGPT", exact: true }).waitFor();
  await page.getByRole("button", { name: "Check provider", exact: true }).click();
  await page.getByText(/Configured \((?:env|env-local)\)/).waitFor({ timeout: 60_000 });
  const serviceCode = await chooseProviderService(page);
  process.stdout.write(`Registration canary proxy=${proxyMode} quantity=${accountQuantity} parallel=${parallelBrowsers}${proxyMode === "cliproxy" ? ` country=${proxyCountry}` : ""}.\n`);
  for (let index = 1; index <= runCount; index += 1) {
    await runOne(page, serviceCode, index);
  }
  const screenshot = await saveSanitizedScreenshot(page, "passed");
  process.stdout.write(`All ${runCount} registration canary run(s) passed. Screenshot: ${screenshot}\n`);
} catch (error) {
  if (page) {
    const diagnostics = {
      url: page.url(),
      title: await page.title().catch(() => "unavailable"),
      body: maskEmails((await page.locator("body").innerText().catch(() => ""))).slice(0, 2000),
      rendererErrors: rendererErrors.slice(0, 20)
    };
    process.stderr.write(`Renderer diagnostics: ${JSON.stringify(diagnostics)}\n`);
    const screenshot = await saveSanitizedScreenshot(page, "failed").catch(() => "unavailable");
    process.stderr.write(`Sanitized failure screenshot: ${screenshot}\n`);
  }
  throw error;
} finally {
  await app?.close().catch(() => undefined);
}
