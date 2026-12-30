import { readFile } from "node:fs/promises";
import { parse } from "csv-parse/sync";
import { AutomationConfigSchema, type AutomationConfig } from "./schema.js";

export type CsvRow = Record<string, string>;

export function splitList(value?: string): string[] {
  return value ? value.split(/[|;\n]/).map((item) => item.trim()).filter(Boolean) : [];
}

export function csvRowToProfile(row: CsvRow) {
  return {
    name: row.name,
    folder: row.folder || undefined,
    tags: splitList(row.tags),
    os: row.os || undefined,
    proxy: row.proxy_host
      ? {
          type: (row.proxy_type || "http").toLowerCase(),
          host: row.proxy_host,
          port: row.proxy_port,
          username: row.proxy_username || undefined,
          password: row.proxy_password || undefined
        }
      : undefined,
    timezone: row.timezone || undefined,
    language: row.language || undefined,
    resolution: row.resolution || undefined,
    startUrl: row.start_url || undefined,
    notes: row.notes || undefined,
    advanced: {
      userAgent: row.user_agent || undefined,
      acceptLanguage: row.accept_language || undefined,
      platform: row.platform || undefined,
      timezone: row.timezone || undefined,
      language: row.language || undefined,
      resolution: row.resolution || undefined,
      startUrl: row.start_url || undefined,
      launchArgs: splitList(row.launch_args),
      dns: row.dns || undefined,
      webrtc: row.webrtc || undefined,
      geolocation: row.geolocation || undefined,
      canvas: row.canvas || undefined,
      clientRects: row.client_rects || undefined,
      webglImage: row.webgl_image || undefined,
      webglMetadata: row.webgl_metadata || undefined,
      cpuThreads: row.cpu_threads || undefined,
      ramGb: row.ram_gb || undefined
    }
  };
}

export async function readCsvConfig(path: string): Promise<AutomationConfig> {
  const rows = parse(await readFile(path, "utf8"), {
    columns: true,
    skip_empty_lines: true,
    trim: true
  }) as CsvRow[];

  return AutomationConfigSchema.parse({
    dryRun: true,
    profiles: rows.map(csvRowToProfile)
  });
}
