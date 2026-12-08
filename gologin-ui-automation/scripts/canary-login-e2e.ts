import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { _electron as electron, type ElectronApplication, type Page } from "playwright";

const projectRoot = resolve(import.meta.dirname, "..");
const allowedTerminalStates = new Set(["login_success", "already_logged_in"]);

if (process.env.RUN_REAL_LOGIN_CANARY !== "1") {
  throw new Error("Set RUN_REAL_LOGIN_CANARY=1 to authorize one real direct-mode login canary.");
}

function maskEmails(value: string): string {
  return value.replace(
    /\b([a-z0-9])[a-z0-9._%+-]*@([a-z0-9.-]+\.[a-z]{2,})\b/gi,
    (_match, first: string, domain: string) => `${first}***@${domain}`
  );
}

async function sanitizePage(page: Page): Promise<void> {
  await page.evaluate(() => {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node: Node | null;
    while ((node = walker.nextNode())) {
      node.nodeValue = (node.nodeValue || "").replace(
        /\b([a-z0-9])[a-z0-9._%+-]*@([a-z0-9.-]+\.[a-z]{2,})\b/gi,
        "$1***@$2"
      );
    }
    for (const input of document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input, textarea")) {
      if (input instanceof HTMLInputElement && input.type === "password") input.value = "";
      if (input.id === "chatgpt-accounts" || input.id === "pasted-proxies") input.value = "";
    }
  });
}

async function saveSanitizedScreenshot(page: Page, suffix: string): Promise<string> {
  await sanitizePage(page);
  const artifactFolder = resolve(projectRoot, "artifacts");
  await mkdir(artifactFolder, { recursive: true });
  const path = resolve(artifactFolder, `canary-login-e2e-${suffix}.png`);
  await page.screenshot({ path, fullPage: true, animations: "disabled" });
  return path;
}

async function configureDirectLoginCanary(page: Page): Promise<void> {
  const navigation = page.getByRole("navigation", { name: "Primary navigation" });
  await navigation.getByRole("button", { name: "Create", exact: true }).click();
  await page.getByRole("heading", { name: "Quick Create", exact: true }).waitFor();

  await page.locator("#quick-create-quantity").fill("1");
  await page.getByRole("button", { name: /^Without proxy\b/ }).click();

  const autoLogin = page.getByRole("checkbox", { name: "ChatGPT Auto Login", exact: true });
  if (!(await autoLogin.isChecked())) await autoLogin.check();
  const accountFile = process.env.LOGIN_CANARY_ACCOUNT_FILE?.trim();
  const accountInput = accountFile ? (await readFile(resolve(accountFile), "utf8")).trim() : "";
  if (accountFile && !accountInput) throw new Error("LOGIN_CANARY_ACCOUNT_FILE is empty.");
  await page.locator("#chatgpt-accounts").fill(accountInput);
  await page.locator("#chatgpt-max-parallel").fill("1");
  if (!accountFile) {
    await page.getByText("Accounts box is empty, so Create will use the first valid line(s) from `test.txt`.", {
      exact: true
    }).waitFor();
  }
}

async function runCanary(page: Page): Promise<string> {
  await configureDirectLoginCanary(page);
  const start = page.locator("main").getByRole("button", { name: "Create", exact: true });
  if (!(await start.isEnabled())) throw new Error("Login canary Create action is disabled after valid direct-mode setup.");

  await start.click();
  await start.waitFor({ state: "visible" });
  await page.waitForFunction(
    () => Array.from(document.querySelectorAll<HTMLButtonElement>("main button"))
      .find((button) => button.textContent?.trim() === "Create")?.disabled === true,
    undefined,
    { timeout: 30_000 }
  );
  await page.waitForFunction(
    () => Array.from(document.querySelectorAll<HTMLButtonElement>("main button"))
      .find((button) => button.textContent?.trim() === "Create")?.disabled === false,
    undefined,
    { timeout: 12 * 60_000 }
  );

  const table = page.getByRole("table", { name: "ChatGPT auto-login status", exact: true });
  await table.waitFor({ state: "visible", timeout: 30_000 });
  const rows = table.locator("tbody tr");
  if (await rows.count() !== 1) throw new Error(`Expected one login status row, observed ${await rows.count()}.`);
  const state = (await rows.first().locator("td").nth(5).innerText()).trim();
  if (!allowedTerminalStates.has(state)) {
    const note = maskEmails((await rows.first().locator("td").nth(6).innerText()).trim());
    throw new Error(`Login canary ended in '${state || "empty"}': ${note.slice(0, 500)}`);
  }
  return state;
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
  page.setDefaultTimeout(30_000);
  page.on("pageerror", (error) => rendererErrors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") rendererErrors.push(message.text());
  });
  await page.waitForLoadState("domcontentloaded");
  const state = await runCanary(page);
  const screenshot = await saveSanitizedScreenshot(page, "passed");
  process.stdout.write(`Login canary passed with terminal state '${state}'. Profile browser was left open. Screenshot: ${screenshot}\n`);
} catch (error) {
  if (page) {
    const screenshot = await saveSanitizedScreenshot(page, "failed").catch(() => "unavailable");
    process.stderr.write(`Renderer errors: ${JSON.stringify(rendererErrors.slice(0, 20))}\n`);
    process.stderr.write(`Sanitized failure screenshot: ${screenshot}\n`);
  }
  throw error;
} finally {
  await app?.close().catch(() => undefined);
}
