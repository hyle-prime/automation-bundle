import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { chromium, type Browser, type Page } from "playwright";
import { createServer } from "vite";
import {
  DEFAULT_CHATGPT_REGISTRATION_BIRTHDATE,
  DEFAULT_CHATGPT_REGISTRATION_FULL_NAME,
  DEFAULT_CHATGPT_REGISTRATION_PASSWORD,
  DEFAULT_CHATGPT_REGISTRATION_SERVICE_CODE
} from "../src/core/chatgptRegistrationTypes.js";

const projectRoot = resolve(import.meta.dirname, "..");
const rendererRoot = resolve(projectRoot, "src/desktop/renderer");
const canaryQuantity = 3;
const defaultServiceCodeJson = JSON.stringify(DEFAULT_CHATGPT_REGISTRATION_SERVICE_CODE);
const canaryProxies = Array.from(
  { length: canaryQuantity },
  (_, index) => `socks5://proxy-${index + 1}.test:${4401 + index}:user-${index + 1}:password-${index + 1}:canary-${index + 1}`
);
const artifactPath = resolve(projectRoot, "artifacts/canary-registration-ui-quantity-3.png");

const server = await createServer({
  configFile: false,
  root: rendererRoot,
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@": rendererRoot,
      "@core": resolve(projectRoot, "src/core")
    }
  },
  server: {
    host: "127.0.0.1",
    port: 0,
    strictPort: false
  }
});

let browser: Browser | undefined;
let page: Page | undefined;
const pageErrors: string[] = [];
try {
  await server.listen();
  const address = server.httpServer?.address();
  if (!address || typeof address === "string") throw new Error("Canary Vite server has no TCP address.");
  const url = `http://127.0.0.1:${address.port}`;
  browser = await chromium.launch({ channel: "chrome", headless: true });
  page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on("pageerror", (error) => pageErrors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") pageErrors.push(message.text());
  });
  await page.addInitScript({
    content: String.raw`
      (() => {
        const settings = {
          debugHost: "127.0.0.1",
          debugPort: 9223,
          screenshotFolder: "artifacts/screenshots",
          logFolder: "logs",
          timeoutMs: 15000,
          retryCount: 3,
          stopOnError: false,
          batchSize: "auto",
          restartIfNeeded: true,
          autoArrangeEnabled: true,
          novProxy: {
            startingPort: 443,
            state: "Random",
            city: "Random",
            protocol: "socks5",
            recentlyUsedCountries: []
          },
          cliproxy: {
            startingPort: 443,
            protocol: "socks5",
            recentlyUsedCountries: []
          }
        };
        Object.defineProperty(window, "__registrationCanaryRunCalls", {
          configurable: false,
          enumerable: false,
          writable: true,
          value: 0
        });
        Object.defineProperty(window, "gologin", {
          configurable: false,
          enumerable: false,
          value: {
            getSettings: async () => settings,
            getFingerprintRegistry: async () => ({ version: 1, entries: [] }),
            getAutoArrangeStatus: async () => ({
              enabled: true,
              monitorActive: false,
              arranging: false,
              activeAutomaticArranges: 0
            }),
            onJobEvent: () => () => undefined,
            getRunningProfiles: async () => [],
            inspectRegistrationProfile: async profileName => ({ profile: profileName, status: "stopped" }),
            listRegistrationProfiles: async () => [
              { profile: "registration-profile-001", status: "stopped" },
              { profile: "busy-profile", status: "running" }
            ],
            listOtpGmailServices: async () => ({
              configured: true,
              source: "env",
              services: [{ code: ${defaultServiceCodeJson}, name: "OpenAI canary", status: "available" }]
            }),
            listRegistrationEmailServices: async provider => ({
              configured: provider === "otpgmail",
              source: "env",
              services: provider === "otpgmail"
                ? [{ code: ${defaultServiceCodeJson}, name: "OpenAI canary", status: "available" }]
                : []
            }),
            runJob: async () => {
              window.__registrationCanaryRunCalls += 1;
              throw new Error("The read-only UI canary must not dispatch a real job.");
            }
          }
        });
      })();
    `
  });

  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "Register", exact: true }).click();
  await page.getByRole("heading", { name: "Register ChatGPT", exact: true }).waitFor();
  const directMode = page.getByRole("button", { name: /^Direct\b/ });
  if (await directMode.getAttribute("aria-pressed") !== "true") {
    throw new Error("Registration profile creation did not default to Direct mode.");
  }
  const quantityInput = page.getByRole("spinbutton", { name: /^Account quantity\b/ });
  const parallelInput = page.getByRole("spinbutton", { name: /^Parallel browsers\b/ });
  await quantityInput.fill(String(canaryQuantity));
  if (await quantityInput.inputValue() !== String(canaryQuantity)) {
    throw new Error(`Registration UI did not retain quantity ${canaryQuantity}.`);
  }
  if (await parallelInput.inputValue() !== String(canaryQuantity)) {
    throw new Error(`Registration UI did not default parallel browsers to ${canaryQuantity}.`);
  }
  await page.getByText("3 columns", { exact: true }).waitFor();
  await page.getByRole("button", { name: /^Paste proxy\b/ }).click();
  await page.locator("#registration-pasted-proxy").fill(canaryProxies.join("\n"));
  await page.getByText(`${canaryQuantity} parsed`, { exact: true }).waitFor();

  await page.getByRole("button", { name: "Check provider", exact: true }).click();
  await page.locator(`#otpgmail-service-options option[value="${DEFAULT_CHATGPT_REGISTRATION_SERVICE_CODE}"]`).waitFor({
    state: "attached"
  });
  if (await page.getByLabel("OtpGmail service code").inputValue() !== DEFAULT_CHATGPT_REGISTRATION_SERVICE_CODE) {
    throw new Error("Registration UI service code does not match the configured default.");
  }
  if (await page.getByPlaceholder("New account password").inputValue() !== DEFAULT_CHATGPT_REGISTRATION_PASSWORD) {
    throw new Error("Registration UI password does not match the configured default.");
  }
  if (await page.getByPlaceholder("Account profile name").inputValue() !== DEFAULT_CHATGPT_REGISTRATION_FULL_NAME) {
    throw new Error("Registration UI full name does not match the configured default.");
  }
  if (await page.locator('input[type="date"]').inputValue() !== DEFAULT_CHATGPT_REGISTRATION_BIRTHDATE) {
    throw new Error("Registration UI birthdate does not match the configured default.");
  }
  if (await page.getByPlaceholder("RUN REAL JOB").inputValue() !== "RUN REAL JOB") {
    throw new Error("Registration UI confirmation does not match the configured default.");
  }

  const start = page.getByRole("button", { name: `Start registration x${canaryQuantity}`, exact: true });
  if (!(await start.isEnabled())) {
    throw new Error(`Start registration did not enable for valid quantity-${canaryQuantity} canary input.`);
  }
  const runCalls = await page.evaluate(() =>
    (window as unknown as { __registrationCanaryRunCalls: number }).__registrationCanaryRunCalls
  );
  if (runCalls !== 0) throw new Error(`Read-only canary unexpectedly dispatched ${runCalls} jobs.`);

  await page.locator("main").evaluate((element) => element.scrollTo({ top: 0, left: 0 }));
  await mkdir(resolve(projectRoot, "artifacts"), { recursive: true });
  await page.screenshot({ path: artifactPath, fullPage: true, animations: "disabled" });
  process.stdout.write(`Registration UI canary passed. Screenshot: ${artifactPath}\n`);
} catch (error) {
  const failurePath = resolve(projectRoot, "artifacts/canary-registration-ui-failed.png");
  await mkdir(resolve(projectRoot, "artifacts"), { recursive: true });
  await page?.screenshot({ path: failurePath, fullPage: true, animations: "disabled" }).catch(() => undefined);
  const body = await page?.locator("body").innerText().catch(() => "") ?? "";
  process.stderr.write(
    `Registration UI canary failed. URL: ${page?.url() ?? "unavailable"}\n`
    + `Page errors: ${JSON.stringify(pageErrors.slice(0, 20))}\n`
    + `Visible text: ${body.slice(0, 3000)}\n`
    + `Screenshot: ${failurePath}\n`
  );
  throw error;
} finally {
  await browser?.close();
  await server.close();
}
