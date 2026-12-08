import { readFile } from "node:fs/promises";
import {
  AutomationConfigSchema,
  BulkConfigSchema,
  DefaultsSchema,
  type AutomationConfig,
  type BulkConfig,
  type Defaults
} from "./schema.js";

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, "utf8"));
}

export async function readAutomationJson(path: string): Promise<AutomationConfig> {
  return AutomationConfigSchema.parse(await readJson(path));
}

export async function readDefaultsJson(path: string): Promise<{ dryRun: boolean; defaults: Defaults }> {
  const data = await readJson(path);
  if (typeof data === "object" && data !== null && "defaults" in data) {
    const source = data as { dryRun?: boolean; defaults: unknown };
    return { dryRun: source.dryRun ?? true, defaults: DefaultsSchema.parse(source.defaults) };
  }
  return { dryRun: true, defaults: DefaultsSchema.parse(data) };
}

export async function readBulkJson(path: string): Promise<BulkConfig> {
  return BulkConfigSchema.parse(await readJson(path));
}
