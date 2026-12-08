import type { WindowArrangeResult } from "./types.js";

export function profileWindowSignature(result: Pick<WindowArrangeResult, "windows">): string {
  return result.windows
    .map((window) => `${window.hwnd.toUpperCase()}:${window.pid}`)
    .sort()
    .join("|");
}
