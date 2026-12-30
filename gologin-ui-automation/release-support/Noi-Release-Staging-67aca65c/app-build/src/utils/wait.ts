import type { Locator, Page } from "playwright";
import { abortableDelay } from "./retry.js";
import { UiTimeoutError } from "../core/automationErrors.js";

export async function waitForEnabled(locator: Locator, timeoutMs: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  await raceWithAbort(locator.waitFor({ state: "visible", timeout: timeoutMs }), signal).catch((error) => {
    if (signal?.aborted) throw error;
    throw new UiTimeoutError("Control did not become visible before timeout.", { cause: error });
  });
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    if (await locator.isEnabled()) return;
    await abortableDelay(100, signal);
  }
  throw new UiTimeoutError("Control remained disabled before timeout.");
}

export async function waitForUiSettled(page: Page, timeoutMs = 5000, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  await raceWithAbort(page.waitForFunction(
    () => document.readyState === "complete" && !document.body.innerText.includes("loading..."),
    undefined,
    { timeout: timeoutMs }
  ), signal).catch((error) => {
    if (signal?.aborted) throw error;
    throw new UiTimeoutError("GoLogin UI did not settle before timeout.", { cause: error });
  });
}

function raceWithAbort<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return operation;
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new Error("Operation aborted."));
      return;
    }
    const onAbort = () => reject(signal.reason ?? new Error("Operation aborted."));
    signal.addEventListener("abort", onAbort, { once: true });
    operation.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}
