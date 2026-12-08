#!/usr/bin/env node
import "dotenv/config";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseChatGptAccountLines, safeChatGptAccountPreview } from "../src/core/chatgptAccountParser.js";
import { isKnownCountry, normalizeCountryCode } from "../src/core/countries.js";
import type { ChatGptAccountInput } from "../src/core/chatgptLoginTypes.js";
import { runQuickCreate } from "../src/core/quickCreateService.js";
import { sessionManager } from "../src/core/session.js";
import { DEFAULT_RUNTIME_SETTINGS, type RuntimeSettings } from "../src/core/types.js";
import { Logger } from "../src/utils/logger.js";

type Scenario =
  | "normal"
  | "pricing-start"
  | "return-from-facebook"
  | "resume-password"
  | "resume-totp"
  | "stop-start-resume";

interface Options {
  accountsFile: string;
  count: number;
  maxParallel: number;
  proxyMode: "direct" | "novproxy";
  country: string;
  scenario: Scenario;
  appPath?: string;
  port: number;
  timeout: number;
  noRestart: boolean;
}

const SCENARIOS = new Set<Scenario>([
  "normal",
  "pricing-start",
  "return-from-facebook",
  "resume-password",
  "resume-totp",
  "stop-start-resume"
]);

const SCENARIO_START_URL: Record<Scenario, string> = {
  normal: "https://chatgpt.com/",
  "pricing-start": "https://chatgpt.com/?promo_campaign=plus-1-month-free#pricing",
  "return-from-facebook": "https://chatgpt.com/",
  "resume-password": "https://chatgpt.com/",
  "resume-totp": "https://chatgpt.com/",
  "stop-start-resume": "https://chatgpt.com/"
};

function parseArgs(argv: string[]): Options {
  const options: Options = {
    accountsFile: "test.txt",
    count: 1,
    maxParallel: 1,
    proxyMode: "direct",
    country: "US",
    scenario: "normal",
    port: Number(process.env.GOLOGIN_DEBUG_PORT || 9223),
    timeout: Number(process.env.GOLOGIN_TIMEOUT_MS || 90_000),
    noRestart: false
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--accounts-file") options.accountsFile = argv[++index] ?? options.accountsFile;
    else if (arg === "--count") options.count = Number(argv[++index] ?? options.count);
    else if (arg === "--max-parallel") options.maxParallel = Number(argv[++index] ?? options.maxParallel);
    else if (arg === "--proxy-mode") {
      const value = argv[++index];
      if (value !== "direct" && value !== "novproxy") throw new Error("--proxy-mode must be direct or novproxy.");
      options.proxyMode = value;
    }
    else if (arg === "--country") options.country = argv[++index] ?? options.country;
    else if (arg === "--scenario") {
      const value = argv[++index] as Scenario | undefined;
      if (!value || !SCENARIOS.has(value)) {
        throw new Error(`--scenario must be one of: ${Array.from(SCENARIOS).join(", ")}`);
      }
      options.scenario = value;
    }
    else if (arg === "--app-path") options.appPath = argv[++index];
    else if (arg === "--port") options.port = Number(argv[++index] ?? options.port);
    else if (arg === "--timeout") options.timeout = Number(argv[++index] ?? options.timeout);
    else if (arg === "--no-restart") options.noRestart = true;
    else throw new Error(`Unknown option: ${arg}`);
  }
  options.country = normalizeCountryCode(options.country);
  if (!isKnownCountry(options.country)) throw new Error(`Unsupported country: ${options.country}`);
  if (!Number.isInteger(options.count) || options.count < 1 || options.count > 6) {
    throw new Error("--count must be an integer from 1 to 6.");
  }
  if (!Number.isInteger(options.maxParallel) || options.maxParallel < 1) {
    throw new Error("--max-parallel must be a positive integer.");
  }
  return options;
}

function supportedScenarioStartUrl(scenario: Scenario): string {
  return SCENARIO_START_URL[scenario];
}

function isAcceptableScenarioStatus(status: string): boolean {
  return status === "login_success"
    || status === "already_logged_in"
    || status === "claim_offer_waiting_for_user"
    || status === "claim_offer_completed"
    || status === "manual_action_required";
}

async function loadFirstValidAccounts(path: string, count: number): Promise<ChatGptAccountInput[]> {
  const text = await readFile(path, "utf8");
  const accounts: ChatGptAccountInput[] = [];
  const lines = text.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    if (accounts.length >= count) break;
    if (!line.trim()) continue;
    try {
      const parsed = parseChatGptAccountLines(line);
      if (parsed[0]) accounts.push(parsed[0]);
    } catch (error) {
      throw new Error(`Account line ${index + 1} is invalid: ${error instanceof Error ? error.message : "parse failed"}`);
    }
  }
  if (accounts.length < count) {
    throw new Error(`Expected ${count} valid account lines, but found ${accounts.length}.`);
  }
  return accounts;
}

function accountsToText(accounts: ChatGptAccountInput[]): string {
  return accounts.map((account) => `${account.username}\t${account.password}\t${account.totpSecret}`).join("\n");
}

function scrub(accounts: ChatGptAccountInput[]): void {
  for (const account of accounts) {
    account.password = "";
    account.totpSecret = "";
  }
  accounts.length = 0;
}

function settings(options: Options): RuntimeSettings {
  return {
    ...DEFAULT_RUNTIME_SETTINGS,
    appPath: options.appPath,
    debugPort: options.port,
    timeoutMs: options.timeout,
    restartIfNeeded: !options.noRestart
  };
}

async function closeSessionWithTimeout(timeoutMs = 5000): Promise<void> {
  let timeout: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      sessionManager.close(),
      new Promise<void>((resolve) => {
        timeout = setTimeout(resolve, timeoutMs);
      })
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

const options = parseArgs(process.argv.slice(2));
const accountsPath = resolve(options.accountsFile);
let accounts: ChatGptAccountInput[] = [];
let accountsText = "";

try {
  accounts = await loadFirstValidAccounts(accountsPath, options.count);
  console.log(`accountsLoaded=${accounts.length}`);
  accounts.map(safeChatGptAccountPreview).forEach((account, index) => {
    console.log(`line${index + 1}=${account.username} password=${account.passwordMasked} totp=${account.totpSecretMasked}`);
  });

  accountsText = accountsToText(accounts);
  const logger = new Logger("validate-chatgpt-extension-login");
  console.log(`profileNetwork=${options.proxyMode === "direct" ? "direct-local-wifi" : `novproxy-${options.country}`}`);
  console.log(`scenario=${options.scenario}`);
  const startupUrlBase = supportedScenarioStartUrl(options.scenario);
  console.log(`startupUrlBase=${startupUrlBase}`);
  const result = await runQuickCreate(accounts.length, settings(options), logger, undefined, {
    ...(options.proxyMode === "novproxy"
      ? { proxyMode: "novproxy" as const, country: options.country }
      : { proxyMode: "direct" as const }),
    chatGptAutoLogin: {
      enabled: true,
      accountsText,
      maxParallelLogin: options.maxParallel,
      rotateProxyOnSlow: options.proxyMode === "novproxy",
      startupUrlBase,
      validationScenario: options.scenario
    }
  });
  const chatGptLogin = result.chatGptLogin;
  console.log(`profilesCreated=${result.result.success}`);
  console.log(`loginSuccess=${chatGptLogin?.success ?? 0}`);
  for (const login of chatGptLogin?.results ?? []) {
    console.log([
      `profile=${login.profile}`,
      `account=${login.username}`,
      `result=${login.status}`,
      `attempts=${login.attempts}`,
      `proxyRotateUsed=${login.proxyRotateUsed ? "yes" : "no"}`
    ].join(" "));
  }
  const acceptable = (chatGptLogin?.results ?? []).filter((login) => isAcceptableScenarioStatus(login.status)).length;
  console.log(`acceptableResults=${acceptable}`);
  if (acceptable < accounts.length) process.exitCode = 1;
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  accountsText = "";
  scrub(accounts);
  await closeSessionWithTimeout();
  process.exit(process.exitCode ?? 0);
}
