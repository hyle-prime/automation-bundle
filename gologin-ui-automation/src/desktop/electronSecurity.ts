export function normalizeTrustedRendererUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol === "file:") return url.href;
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Electron renderer URL must use file, http, or https.");
  }
  if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") {
    throw new Error("Electron development renderer must use an exact loopback URL.");
  }
  return url.href;
}

export function isTrustedRendererUrl(actual: string, expected: string): boolean {
  try {
    return new URL(actual).href === new URL(expected).href;
  } catch {
    return false;
  }
}
