import Papa from "papaparse";
import { atomicWriteFile } from "../utils/atomicFile.js";

export async function writeReportAtomically(filePath: string, content: string): Promise<void> {
  await atomicWriteFile(filePath, content);
}

function reportRows(data: unknown): Record<string, unknown>[] {
  if (Array.isArray(data)) {
    return data.map((item) =>
      typeof item === "object" && item !== null ? item as Record<string, unknown> : { value: item }
    );
  }
  if (typeof data === "object" && data !== null) return [data as Record<string, unknown>];
  return [{ value: data }];
}

export function reportCsv(data: unknown): string {
  const rows = reportRows(data);
  const columns = [...new Set(rows.flatMap(row => Object.keys(row)))];
  if (!columns.length) return "";
  return Papa.unparse({ fields: columns, data: rows.map(row =>
    columns.map(key => Object.hasOwn(row, key) ? row[key] : undefined)) });
}
