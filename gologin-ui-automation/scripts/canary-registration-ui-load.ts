import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { chromium, type Browser } from "playwright";
import { createServer } from "vite";

const projectRoot = resolve(import.meta.dirname, "..");
const rendererRoot = resolve(projectRoot, "src/desktop/renderer");
const retainedLogCount = 1_200;
const streamedLogCount = 90;
const profileCount = 9;

const server = await createServer({
  configFile: false,
  root: rendererRoot,
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@": rendererRoot,
      "@core": resolve(projectRoot, "src/core")
    }
  },
  server: {
    host: "127.0.0.1",
    port: 0,
    strictPort: false
  }
});

let browser: Browser | undefined;
try {
  await server.listen();
  const address = server.httpServer?.address();
  if (!address || typeof address === "string") throw new Error("Load canary Vite server has no TCP address.");

  browser = await chromium.launch({ channel: "chrome", headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));

  await page.addInitScript({
    content: String.raw`
      (() => {
        // tsx keeps function names through an esbuild helper; Playwright serializes
        // only the callback body, so provide the harmless helper in page scope.
        globalThis.__name = globalThis.__name || (target => target);
        const settings = {
          debugHost: "127.0.0.1",
          debugPort: 9223,
          screenshotFolder: "artifacts/screenshots",
          logFolder: "logs",
          timeoutMs: 15000,
          retryCount: 3,
          stopOnError: false,
          batchSize: "auto",
          restartIfNeeded: true,
          autoArrangeEnabled: true,
          novProxy: {
            startingPort: 443,
            state: "Random",
            city: "Random",
            protocol: "socks5",
            recentlyUsedCountries: []
          },
          cliproxy: {
            startingPort: 443,
            protocol: "socks5",
            recentlyUsedCountries: []
          }
        };
        let singleEventListener;
        let eventBatchListener;
        Object.defineProperty(window, "__emitJobEvents", {
          value: events => {
            if (eventBatchListener) {
              eventBatchListener(events);
              return;
            }
            for (const event of events) singleEventListener?.(event);
          }
        });
        Object.defineProperty(window, "gologin", {
          value: {
            getSettings: async () => settings,
            getFingerprintRegistry: async () => ({ version: 1, entries: [] }),
            getAutoArrangeStatus: async () => ({
              enabled: true,
              monitorActive: false,
              arranging: false,
              activeAutomaticArranges: 0
            }),
            onJobEvent: listener => {
              singleEventListener = listener;
              return () => { singleEventListener = undefined; };
            },
            onJobEvents: listener => {
              eventBatchListener = listener;
              return () => { eventBatchListener = undefined; };
            },
            getRunningProfiles: async () => [],
            listRegistrationProfiles: async () => [],
            listRegistrationEmailServices: async () => ({ configured: true, source: "canary", services: [] }),
            listOtpGmailServices: async () => ({ configured: true, source: "canary", services: [] }),
            getPathForFile: () => "",
            runJob: async () => { throw new Error("The read-only load canary must not dispatch a real job."); }
          }
        });
      })();
    `
  });

  await page.goto(`http://127.0.0.1:${address.port}`, { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "Register", exact: true }).click();
  await page.getByRole("heading", { name: "Register ChatGPT", exact: true }).waitFor();

  const metrics = await page.evaluate(async ({ profileCount, retainedLogCount, streamedLogCount }) => {
    const emit = (window as unknown as { __emitJobEvents(events: unknown[]): void }).__emitJobEvents;
    emit([{ type: "job", jobId: "load-canary", status: "running", command: "register-chatgpt" }]);
    const detailPayload = "x".repeat(320);
    const prefill: unknown[] = [];
    for (let index = 0; index < retainedLogCount; index += 1) {
      const profile = `load-profile-${(index % profileCount) + 1}`;
      const record = {
        timestamp: new Date(Date.now() + index).toISOString(),
        command: "register-chatgpt",
        action: "registration:input-telemetry",
        status: "started",
        profile,
        message: `prefill-${index}`,
        details: { payload: detailPayload }
      };
      prefill.push(
        { type: "log", jobId: "load-canary", record },
        {
          type: "profile",
          jobId: "load-canary",
          profile,
          status: "running",
          action: record.action,
          message: record.message
        }
      );
    }
    const prefillStartedAt = performance.now();
    emit(prefill);
    const prefillDispatchMs = performance.now() - prefillStartedAt;
    await new Promise((resolvePromise) => window.setTimeout(resolvePromise, 1_200));

    const frameGaps: number[] = [];
    let previousFrameAt = performance.now();
    let observeFrames = true;
    const recordFrame = (now: number) => {
      frameGaps.push(now - previousFrameAt);
      previousFrameAt = now;
      if (observeFrames) window.requestAnimationFrame(recordFrame);
    };
    window.requestAnimationFrame(recordFrame);
    const streamStartedAt = performance.now();
    await new Promise<void>((resolvePromise) => {
      let index = 0;
      const timer = window.setInterval(() => {
        const profile = `load-profile-${(index % profileCount) + 1}`;
        const record = {
          timestamp: new Date().toISOString(),
          command: "register-chatgpt",
          action: "registration:input-telemetry",
          status: "started",
          profile,
          message: `stream-${index}`,
          details: { payload: detailPayload }
        };
        emit([
          { type: "log", jobId: "load-canary", record },
          {
            type: "profile",
            jobId: "load-canary",
            profile,
            status: "running",
            action: record.action,
            message: record.message
          }
        ]);
        index += 1;
        if (index === streamedLogCount) {
          window.clearInterval(timer);
          resolvePromise();
        }
      }, 33);
    });
    await new Promise((resolvePromise) => window.setTimeout(resolvePromise, 500));
    observeFrames = false;
    return {
      phase: "registration-ui-load",
      elapsedMs: performance.now() - streamStartedAt,
      prefillDispatchMs,
      maxFrameGapMs: Math.max(...frameGaps),
      over50msFrames: frameGaps.filter((gap) => gap > 50).length,
      over100msFrames: frameGaps.filter((gap) => gap > 100).length,
      observedFrames: frameGaps.length,
      eventBatchSize: 2,
      cacheStatus: "not-applicable",
      skipReason: null
    };
  }, { profileCount, retainedLogCount, streamedLogCount });

  const eventLabel = await page.locator("text=/\\d+ events/").last().textContent();
  const renderedRows = await page.locator('[data-log-row="true"]').count();
  const profileRows = await page.getByRole("heading", { name: "Profile progress", exact: true })
    .locator("xpath=ancestor::section[1]")
    .locator(".surface-card")
    .count();
  const interactionStartedAt = Date.now();
  await page.getByRole("button", { name: "Dashboard", exact: true }).click({ timeout: 5_000 });
  await page.getByRole("heading", { name: "Automation control room", exact: true }).waitFor({ timeout: 5_000 });
  const interactionMs = Date.now() - interactionStartedAt;
  const result = {
    ...metrics,
    eventLabel,
    renderedRows,
    profileRows,
    interactionMs,
    pageErrors
  };
  process.stdout.write(`${JSON.stringify(result)}\n`);

  if (pageErrors.length) throw new Error(`Registration UI load canary saw page errors: ${pageErrors.join(" | ")}`);
  if (eventLabel !== `${retainedLogCount} events · latest 250 shown`) {
    throw new Error(`Unexpected retained log label: ${eventLabel ?? "missing"}.`);
  }
  if (renderedRows !== 250) throw new Error(`Expected 250 rendered log rows, found ${renderedRows}.`);
  if (profileRows !== profileCount) throw new Error(`Expected ${profileCount} profile rows, found ${profileRows}.`);
  if (metrics.elapsedMs > 5_000) throw new Error(`Stream processing took ${metrics.elapsedMs.toFixed(1)}ms.`);
  if (metrics.maxFrameGapMs > 100) throw new Error(`Maximum frame gap was ${metrics.maxFrameGapMs.toFixed(1)}ms.`);
  if (metrics.over100msFrames > 0) throw new Error(`Observed ${metrics.over100msFrames} frame gaps over 100ms.`);
  if (interactionMs > 1_000) throw new Error(`Dashboard interaction took ${interactionMs}ms.`);
} finally {
  await browser?.close();
  await server.close();
}
