import { win32 } from "node:path";

/** Restore Windows' known roaming folder when a parent omits APPDATA. */
export function ensureWindowsAppData(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  getAppData: () => string
): void {
  if (platform !== "win32" || env.APPDATA?.trim()) return;
  const directory = getAppData();
  if (!win32.isAbsolute(directory)) throw new Error("WINDOWS_APPDATA_UNAVAILABLE");
  env.APPDATA = directory;
}
