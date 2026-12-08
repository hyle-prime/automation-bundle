import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Page } from "playwright";
import { atomicWriteFile } from "./atomicFile.js";
import { enforceRetention } from "./retention.js";

function safeName(value: string): string {
  return value.replace(/[^a-z0-9_-]+/gi, "-").replace(/^-|-$/g, "").slice(0, 80) || "capture";
}

let screenshotRoot = resolve("artifacts", "screenshots");

export function setScreenshotRoot(path: string): void {
  screenshotRoot = resolve(path);
}

export async function capturePage(
  page: Page,
  label: string,
  root = screenshotRoot
): Promise<{ screenshotPath?: string; snapshotPath: string }> {
  const directory = resolve(root);
  await mkdir(directory, { recursive: true });
  await enforceRetention(directory, {
    maxAgeMs: 14 * 24 * 60 * 60_000,
    maxBytes: 250 * 1024 * 1024
  });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const base = `${stamp}-${safeName(label)}`;
  const screenshotPath = join(directory, `${base}.png`);
  const snapshotPath = join(directory, `${base}.json`);

  let screenshot: string | undefined;
  try {
    await page.screenshot({ path: screenshotPath, animations: "disabled", timeout: 15000 });
    screenshot = screenshotPath;
  } catch {
    screenshot = undefined;
  }

  const snapshot = await page.evaluate(() => ({
    url: location.href,
    title: document.title,
    headings: [...document.querySelectorAll("h1,h2,h3,h4,h5,h6")]
      .filter((element) => {
        const item = element as HTMLElement;
        return Boolean(item.offsetWidth || item.offsetHeight || item.getClientRects().length);
      })
      .map((element) => (element.textContent || "").trim().slice(0, 200))
      .filter(Boolean)
      .slice(0, 100),
    controls: [...document.querySelectorAll("button,input,textarea,[role=button],[role=tab]")]
      .filter((element) => {
        const item = element as HTMLElement;
        return Boolean(item.offsetWidth || item.offsetHeight || item.getClientRects().length);
      })
      .slice(0, 250)
      .map((element) => {
        const input = element as HTMLInputElement;
        const isFormControl = element.tagName === "INPUT" || element.tagName === "TEXTAREA";
        return {
          tag: element.tagName,
          role: element.getAttribute("role"),
          text: isFormControl
            ? ""
            : (element.textContent || element.getAttribute("aria-label") || "").trim().slice(0, 200),
          placeholder: element.getAttribute("placeholder"),
          type: input.type,
          value: input.type === "number" ? (input.value || "").slice(0, 20) : undefined
        };
      })
  }));
  await atomicWriteFile(snapshotPath, JSON.stringify(snapshot, null, 2));
  return { screenshotPath: screenshot, snapshotPath };
}
