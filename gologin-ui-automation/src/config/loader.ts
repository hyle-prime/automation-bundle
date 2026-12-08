import { extname, resolve } from "node:path";
import { readCsvConfig } from "./csv.js";
import { readAutomationJson } from "./json.js";

export async function loadAutomationConfig(path: string) {
  const absolutePath = resolve(path);
  const extension = extname(absolutePath).toLowerCase();
  if (extension === ".csv") return { path: absolutePath, config: await readCsvConfig(absolutePath) };
  if (extension === ".json") return { path: absolutePath, config: await readAutomationJson(absolutePath) };
  throw new Error(`Unsupported config type: ${extension}. Use .csv or .json.`);
}
