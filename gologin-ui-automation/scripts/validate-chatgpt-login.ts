#!/usr/bin/env node
import "dotenv/config";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseChatGptAccountLines, safeChatGptAccountPreview } from "../src/core/chatgptAccountParser.js";
import type { ChatGptAccountInput } from "../src/core/chatgptLoginTypes.js";
import { runQuickCreate } from "../src/core/quickCreateService.js";
import { sessionManager } from "../src/core/session.js";
import { DEFAULT_RUNTIME_SETTINGS, type RuntimeSettings } from "../src/core/types.js";
import { Logger } from "../src/utils/logger.js";

interface Options {
  accountsFile: string;
  count: number;
  maxParallel: number;
  dryRun: boolean;
  appPath?: string;
  port: number;
  timeout: number;
  noRestart: boolean;
}

function parseArgs(argv: string[]): Options {
  const options: Options = {
    accountsFile: "test.txt",
    count: 3,
    maxParallel: 2,
    dryRun: false,
    port: Number(process.env.GOLOGIN_DEBUG_PORT || 9223),
    timeout: Number(process.env.GOLOGIN_TIMEOUT_MS || 15_000),
    noRestart: false
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--no-restart") options.noRestart = true;
    else if (arg === "--accounts-file") options.accountsFile = argv[++index] ?? options.accountsFile;
    else if (arg === "--count") options.count = Number(argv[++index] ?? options.count);
    else if (arg === "--max-parallel") options.maxParallel = Number(argv[++index] ?? options.maxParallel);
    else if (arg === "--app-path") options.appPath = argv[++index];
    else if (arg === "--port") options.port = Number(argv[++index] ?? options.port);
    else if (arg === "--timeout") options.timeout = Number(argv[++index] ?? options.timeout);
    else throw new Error(`Unknown option: ${arg}`);
  }
  if (!Number.isInteger(options.count) || options.count < 1) throw new Error("--count must be a positive integer.");
  if (!Number.isInteger(options.maxParallel) || options.maxParallel < 1) throw new Error("--max-parallel must be a positive integer.");
  return options;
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

const options = parseArgs(process.argv.slice(2));
const accountsPath = resolve(options.accountsFile);
let accounts: ChatGptAccountInput[] = [];
let accountsText = "";

try {
  accounts = await loadFirstValidAccounts(accountsPath, options.count);
  if (accounts.length < Math.min(2, options.count)) {
    throw new Error(`At least ${Math.min(2, options.count)} valid account lines are required for validation.`);
  }

  console.log(`accountsLoaded=${accounts.length}`);
  accounts.map(safeChatGptAccountPreview).forEach((account, index) => {
    console.log(`line${index + 1}=${account.username} password=${account.passwordMasked} totp=${account.totpSecretMasked}`);
  });

  if (options.dryRun) {
    console.log("mode=dry-run");
  } else {
    accountsText = accountsToText(accounts);
    const logger = new Logger("validate-chatgpt-login");
    const result = await runQuickCreate(accounts.length, settings(options), logger, undefined, {
      proxyMode: "direct",
      chatGptAutoLogin: {
        enabled: true,
        accountsText,
        maxParallelLogin: options.maxParallel,
        rotateProxyOnSlow: true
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
    if ((chatGptLogin?.success ?? 0) < 2) process.exitCode = 1;
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  accountsText = "";
  scrub(accounts);
  await sessionManager.close();
}
