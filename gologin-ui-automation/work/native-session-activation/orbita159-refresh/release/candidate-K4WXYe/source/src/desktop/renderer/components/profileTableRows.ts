import type { ProfileResult } from "../store/appStore.js";

interface TableInput {
  index: number;
  name: string;
  status: string;
}

export function profileTableRows(config: readonly TableInput[] | undefined, results: readonly ProfileResult[]) {
  if (!config) {
    return results.map((result, index) => ({ index: index + 1, name: result.name, invalid: false, result }));
  }

  // Avoid building an index for small tables. Keep the first match across providers, like find().
  const byName = config.length > 16 && results.length > 16 ? new Map<string, ProfileResult>() : undefined;
  if (byName) {
    for (const result of results) {
      if (!byName.has(result.name)) byName.set(result.name, result);
    }
  }
  return config.map((row) => ({
    index: row.index,
    name: row.name,
    invalid: row.status === "invalid",
    result: byName ? byName.get(row.name) : results.find((profile) => profile.name === row.name)
  }));
}
