import { chromium, type Browser, type Page } from "playwright";
import { retry } from "../utils/retry.js";

export interface GoLoginConnection {
  browser: Browser;
  page: Page;
}

export async function connectToGoLogin(
  endpoint: string,
  timeoutMs = 15000,
  retryCount = 3,
  signal?: AbortSignal
): Promise<GoLoginConnection> {
  const browser = await retry(
    () => chromium.connectOverCDP(endpoint, { timeout: timeoutMs }),
    {
      attempts: retryCount,
      delayMs: 250,
      maxElapsedMs: timeoutMs,
      signal,
      shouldRetry: (error) => error instanceof Error && /timeout|refused|closed|connect/i.test(error.message)
    }
  );
  const page = await retry(async () => {
    const pages = browser.contexts().flatMap((context) => context.pages());
    const candidate = pages.find((item) => /127\.0\.0\.1:7654/.test(item.url())) ?? pages[0];
    if (!candidate) throw new Error("No GoLogin renderer page was exposed over CDP");
    return candidate;
  }, { attempts: 10, delayMs: 300, maxElapsedMs: timeoutMs, signal });
  page.setDefaultTimeout(timeoutMs);
  return { browser, page };
}
