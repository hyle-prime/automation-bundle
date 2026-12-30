import { readFile } from "node:fs/promises";
import { extname, resolve } from "node:path";
import Papa from "papaparse";
import { csvRowToProfile, type CsvRow } from "../config/csv.js";
import { loadAutomationConfig } from "../config/loader.js";
import { AutomationConfigSchema, ProfileSchema, type ProfileConfig } from "../config/schema.js";
import type { ConfigIssue, ConfigPreview, ConfigPreviewRow } from "./types.js";

const FINGERPRINT_FIELDS = new Set([
  "os",
  "userAgent",
  "resolution",
  "canvas",
  "webglImage",
  "webglMetadata",
  "cpuThreads",
  "ramGb"
]);

function maskSecrets(value: unknown, key = ""): unknown {
  if (/(password|token|cookie|session|authorization)/i.test(key)) return "***";
  if (Array.isArray(value)) return value.map((item) => maskSecrets(item));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([childKey, child]) => [childKey, maskSecrets(child, childKey)])
    );
  }
  return value;
}

function fingerprintWarnings(profile: ProfileConfig, row: number): ConfigIssue[] {
  const keys = [
    ...(profile.os ? ["os"] : []),
    ...Object.entries(profile.advanced)
      .filter(([, value]) => value !== undefined && (!Array.isArray(value) || value.length > 0))
      .map(([key]) => key)
  ].filter((field) => FINGERPRINT_FIELDS.has(field));
  return keys.length
    ? [{
        row,
        severity: "warning",
        field: keys.join(", "),
        message: "Fingerprint-sensitive fields should not be changed casually on established profiles."
      }]
    : [];
}

function rowFromProfile(profile: ProfileConfig, index: number, issues: ConfigIssue[]): ConfigPreviewRow {
  const errors = issues.filter((issue) => issue.severity === "error");
  return {
    index,
    name: profile.name || `Row ${index}`,
    status: errors.length ? "invalid" : issues.length ? "warning" : "valid",
    issues,
    data: maskSecrets(profile) as Record<string, unknown>
  };
}

function counts(rows: ConfigPreviewRow[]) {
  return {
    validCount: rows.filter((row) => row.status === "valid").length,
    warningCount: rows.filter((row) => row.status === "warning").length,
    invalidCount: rows.filter((row) => row.status === "invalid").length
  };
}

async function validateCsv(path: string): Promise<ConfigPreview> {
  const parsed = Papa.parse<CsvRow>(await readFile(path, "utf8"), {
    header: true,
    skipEmptyLines: "greedy"
  });
  const globalIssues: ConfigIssue[] = parsed.errors.map((error) => ({
    row: error.row === undefined ? undefined : error.row + 2,
    severity: "error",
    message: error.message
  }));
  const validProfiles: ProfileConfig[] = [];
  const rows = parsed.data.map((source, index) => {
    const rowNumber = index + 2;
    const candidate = csvRowToProfile(source);
    const result = ProfileSchema.safeParse(candidate);
    if (!result.success) {
      const issues = result.error.issues.map<ConfigIssue>((issue) => ({
        row: rowNumber,
        field: issue.path.join("."),
        severity: "error",
        message: issue.message
      }));
      return {
        index: rowNumber,
        name: String(candidate.name || `Row ${rowNumber}`),
        status: "invalid" as const,
        issues,
        data: maskSecrets(candidate) as Record<string, unknown>
      };
    }
    validProfiles.push(result.data);
    const issues = fingerprintWarnings(result.data, rowNumber);
    return rowFromProfile(result.data, rowNumber, issues);
  });
  const allIssues = [...globalIssues, ...rows.flatMap((row) => row.issues)];
  const valid = !allIssues.some((issue) => issue.severity === "error");
  return {
    path,
    format: "csv",
    valid,
    rowCount: rows.length,
    ...counts(rows),
    issues: allIssues,
    rows,
    normalized: valid
      ? maskSecrets(AutomationConfigSchema.parse({ dryRun: true, profiles: validProfiles })) as ReturnType<typeof AutomationConfigSchema.parse>
      : undefined
  };
}

async function validateJson(path: string): Promise<ConfigPreview> {
  const raw = JSON.parse(await readFile(path, "utf8")) as unknown;
  const result = AutomationConfigSchema.safeParse(raw);
  const sourceProfiles = typeof raw === "object" && raw !== null && "profiles" in raw && Array.isArray(raw.profiles)
    ? raw.profiles
    : [];
  const issues: ConfigIssue[] = result.success
    ? []
    : result.error.issues.map((issue) => ({
        row: issue.path[0] === "profiles" && typeof issue.path[1] === "number" ? issue.path[1] + 1 : undefined,
        field: issue.path.join("."),
        severity: "error",
        message: issue.message
      }));
  const rows = sourceProfiles.map((profile, index) => {
    const parsed = ProfileSchema.safeParse(profile);
    if (!parsed.success) {
      const rowIssues = issues.filter((issue) => issue.row === index + 1);
      return {
        index: index + 1,
        name: typeof profile === "object" && profile !== null && "name" in profile
          ? String(profile.name)
          : `Profile ${index + 1}`,
        status: "invalid" as const,
        issues: rowIssues,
        data: maskSecrets(profile) as Record<string, unknown>
      };
    }
    const rowIssues = [...issues.filter((issue) => issue.row === index + 1), ...fingerprintWarnings(parsed.data, index + 1)];
    return rowFromProfile(parsed.data, index + 1, rowIssues);
  });
  const allIssues = [...issues, ...rows.flatMap((row) => row.issues.filter((issue) => issue.severity === "warning"))];
  return {
    path,
    format: "json",
    valid: result.success,
    rowCount: rows.length,
    ...counts(rows),
    issues: allIssues,
    rows,
    normalized: result.success ? maskSecrets(result.data) as typeof result.data : undefined
  };
}

export async function validateConfigFile(inputPath: string): Promise<ConfigPreview> {
  const path = resolve(inputPath);
  const extension = extname(path).toLowerCase();
  if (extension === ".csv") return validateCsv(path);
  if (extension === ".json") return validateJson(path);
  throw new Error("Only CSV and JSON configuration files are supported.");
}

export async function loadValidatedAutomationConfig(path: string) {
  const preview = await validateConfigFile(path);
  if (!preview.valid) throw new Error("Configuration contains validation errors.");
  return loadAutomationConfig(path);
}

export { maskSecrets };
