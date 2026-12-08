#!/usr/bin/env node
import "dotenv/config";
import { Command } from "commander";
import { JobRunner } from "../core/jobRunner.js";
import {
  DEFAULT_RUNTIME_SETTINGS,
  type AutomationCommand,
  type JobRequest,
  type RuntimeSettings
} from "../core/types.js";
import { sessionManager } from "../core/session.js";

interface CommonOptions {
  appPath?: string;
  port: string;
  timeout: string;
  noRestart?: boolean;
  execute?: boolean;
}

function addCommonOptions(command: Command, includeExecute = false): Command {
  command
    .option("--app-path <path>", "Path to GoLogin.exe")
    .option("--port <port>", "Local CDP port", process.env.GOLOGIN_DEBUG_PORT || "9223")
    .option("--timeout <ms>", "UI timeout in milliseconds", process.env.GOLOGIN_TIMEOUT_MS || "15000")
    .option("--no-restart", "Do not restart GoLogin if it is running without CDP");
  if (includeExecute) command.option("--execute", "Allow UI changes after an exact dry-run", false);
  return command;
}

function settings(options: CommonOptions): RuntimeSettings {
  return {
    ...DEFAULT_RUNTIME_SETTINGS,
    appPath: options.appPath,
    debugPort: Number(options.port),
    timeoutMs: Number(options.timeout),
    restartIfNeeded: !options.noRestart
  };
}

async function run(
  command: AutomationCommand,
  options: CommonOptions,
  input: Pick<JobRequest, "configPath" | "extension"> = {}
) {
  const runner = new JobRunner();
  try {
    const result = await runner.run({
      command,
      settings: settings(options),
      execute: Boolean(options.execute),
      confirmation: options.execute ? "RUN REAL JOB" : undefined,
      ...input
    });
    console.log(JSON.stringify(result, null, 2));
    if (result.status !== "success") process.exitCode = result.status === "stopped" ? 130 : 1;
  } finally {
    await sessionManager.close();
  }
}

const program = new Command()
  .name("gologin-ui-automation")
  .description("GoLogin Desktop UI automation without direct API/token usage")
  .version("0.2.0");

addCommonOptions(program.command("discover").description("Inspect GoLogin without changing profiles"))
  .action((options: CommonOptions) => run("discover", options));

addCommonOptions(
  program.command("dry-run").description("Validate config and print an execution plan").requiredOption("--config <path>")
).action((options: CommonOptions & { config: string }) => run("dry-run", options, { configPath: options.config }));

for (const [name, description, command] of [
  ["apply-defaults", "Apply default profile settings", "apply-defaults"],
  ["create-profiles", "Create profiles from CSV/JSON", "create-profiles"],
  ["edit-profiles", "Edit existing profile Advanced settings", "edit-profiles"],
  ["bulk-edit", "Use native GoLogin bulk actions", "bulk-edit"]
] as const) {
  addCommonOptions(
    program.command(name).description(description).requiredOption("--config <path>"),
    true
  ).action((options: CommonOptions & { config: string }) =>
    run(command, options, { configPath: options.config })
  );
}

addCommonOptions(
  program.command("remove-extension").description("Plan or remove an extension").requiredOption("--extension <name>"),
  true
).action((options: CommonOptions & { extension: string }) =>
  run("remove-extension", options, { extension: options.extension })
);

program.parseAsync().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
